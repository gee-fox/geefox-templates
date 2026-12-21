import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";
import { githubAPI } from "./receive-template.mjs";
import { resolveTemplateOwner } from "./template-owners.mjs";

const ID = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const RELEASE_TAG = /^community-([a-z0-9][a-z0-9_-]{0,95})--[a-f0-9]{64}$/i;
const WORKFLOW_FILE = "workflow.gflow.json";
const REQUIRED_MANIFEST_FIELDS = ["id", "title", "description", "category", "author", "version"];

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function readFile(path) {
  const file = lstatSync(path);
  if (!file.isFile() || file.size > 2 * 1024 * 1024) throw new Error(`Invalid template file ${path}`);
  return readFileSync(path);
}

function readTemplates() {
  if (!existsSync("templates")) return [];
  if (!lstatSync("templates").isDirectory()) throw new Error("Invalid templates directory");
  return readdirSync("templates", { withFileTypes: true })
    .filter((directory) => directory.isDirectory())
    .map(({ name: id }) => {
      if (!ID.test(id)) throw new Error(`Invalid template directory ${id}`);
      const directory = `templates/${id}`;
      const manifestPath = `${directory}/manifest.json`;
      const source = JSON.parse(readFile(manifestPath).toString("utf8"));
      if (source?.id !== id || !REQUIRED_MANIFEST_FIELDS.every((key) => typeof source[key] === "string" && source[key].trim())) {
        throw new Error(`Invalid template metadata in ${manifestPath}`);
      }
      const manifest = Object.fromEntries(REQUIRED_MANIFEST_FIELDS.map((key) => [key, source[key]]));
      if (typeof source.minimumGeeFoxVersion === "string") manifest.minimumGeeFoxVersion = source.minimumGeeFoxVersion;
      const names = source.icon === "icon.webp" ? ["icon.webp", "icon.png"] : ["icon.png", "icon.webp"];
      const icon = names.find((file) => existsSync(`${directory}/${file}`));
      if (icon) {
        readFile(`${directory}/${icon}`);
        manifest.icon = icon;
      }
      const workflow = readFile(`${directory}/${WORKFLOW_FILE}`);
      const parsed = JSON.parse(workflow.toString("utf8"));
      if (parsed?.version !== "1.0" || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
        throw new Error(`Invalid workflow in ${directory}`);
      }
      const publication = git("log", "--first-parent", "--diff-merges=first-parent", "--diff-filter=A",
        "--no-patch", "--format=%H %cI", "--", manifestPath).split("\n").at(-1)?.trim();
      const [firstCommit, publishedAt] = (publication ?? "").split(" ");
      if (!publishedAt || !Number.isFinite(Date.parse(publishedAt))) {
        throw new Error(`Could not find the first publication of ${id}. Check out the full Git history.`);
      }
      const digest = createHash("sha256").update(workflow).digest("hex");
      return {
        manifest: { ...manifest, publishedAt,
          updatedAt: git("log", "-1", "--first-parent", "--diff-merges=first-parent", "--format=%cI", "--", directory),
          baseTree: git("rev-parse", "HEAD:" + directory), fingerprint: workflowFingerprint(parsed) },
        firstCommit,
        workflow,
        digest,
        tag: `community-${id}--${digest}`,
      };
    });
}

async function githubRequest(url, token, method = "GET", body, contentType = "application/json") {
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body === undefined ? {} : { "Content-Type": contentType }),
    },
    body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`GitHub ${method} ${new URL(url).pathname} returned ${response.status}`);
  return response.json();
}

async function publishDownloadAssets(templates, repository, token, commit) {
  const endpoint = `https://api.github.com/repos/${repository}/releases`;
  const request = (path, method, body) => githubRequest(endpoint + path, token, method, body);
  const releases = new Map();
  for (let page = 1; ; page++) {
    const batch = await request(`?per_page=100&page=${page}`);
    for (const release of batch) {
      if (RELEASE_TAG.test(release.tag_name)) releases.set(release.tag_name, release);
    }
    if (batch.length < 100) break;
  }

  for (const { manifest, workflow, digest, tag } of templates) {
    let release = releases.get(tag);
    if (!release) {
      release = await request("", "POST", {
        tag_name: tag, target_commitish: commit, name: `${manifest.title} · ${manifest.version}`,
        body: "Workflow asset used by the GeeFox template community.", draft: true, prerelease: true,
      });
    }
    let asset = release.assets?.find(({ name }) => name === WORKFLOW_FILE);
    if (!asset && release.draft) {
      const upload = `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets?name=${WORKFLOW_FILE}`;
      asset = await githubRequest(upload, token, "POST", workflow, "application/json");
    }
    if (asset?.state !== "uploaded" || asset.size !== workflow.length || (asset.digest && asset.digest !== `sha256:${digest}`)) {
      throw new Error(`The release asset for ${manifest.id} does not match the workflow.`);
    }
    if (release.draft) {
      release = await request(`/${release.id}`, "PATCH", { draft: false });
      releases.set(tag, { ...release, assets: [asset] });
    }
  }

  const totals = new Map();
  for (const [tag, release] of releases) {
    if (release.draft) continue;
    const id = RELEASE_TAG.exec(tag)[1];
    const downloads = release.assets?.find(({ name }) => name === WORKFLOW_FILE)?.download_count ?? 0;
    totals.set(id, (totals.get(id) ?? 0) + downloads);
  }
  return totals;
}

const metadataOnly = process.argv[2] === "--metadata-only";
if (git("status", "--porcelain", "--", "templates")) throw new Error("Commit template changes before generating the catalog.");
const commit = git("rev-parse", "HEAD");
const templates = readTemplates();
const repository = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
if (!metadataOnly && (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !token)) {
  throw new Error("Set GITHUB_REPOSITORY and GITHUB_TOKEN or use --metadata-only.");
}
const totals = metadataOnly ? null : await publishDownloadAssets(templates, repository, token, commit);
if (!metadataOnly) {
  const request = githubAPI(token, { repository });
  const root = await request("/repos/" + repository);
  const cachePath = ".catalog-owners.json";
  const owners = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};
  for (const { manifest, firstCommit } of templates) {
    const cached = owners[manifest.id];
    const id = cached?.firstCommit === firstCommit && Number.isSafeInteger(cached.ownerId) && cached.ownerId > 0
      ? cached.ownerId : await resolveTemplateOwner(request, repository, root, manifest.id, commit, firstCommit);
    if (id) {
      manifest.ownerId = id;
      owners[manifest.id] = { firstCommit, ownerId: id };
    }
  }
  writeFileSync(cachePath, JSON.stringify(owners));
}
function readCommunityMeta() {
  if (!existsSync("community.json")) return undefined;
  try {
    const file = lstatSync("community.json");
    if (!file.isFile() || file.size > 16 * 1024) return undefined;
    const raw = JSON.parse(readFileSync("community.json", "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const meta = {};
    if (typeof raw.name === "string" && raw.name.trim()) meta.name = raw.name.trim().slice(0, 80);
    if (typeof raw.description === "string" && raw.description.trim()) meta.description = raw.description.trim().slice(0, 300);
    if (typeof raw.homepage === "string" && /^https?:\/\//i.test(raw.homepage.trim())) {
      meta.homepage = raw.homepage.trim().slice(0, 300);
    }
    if (raw.defaultPublishMode === "pr" || raw.defaultPublishMode === "direct") {
      meta.defaultPublishMode = raw.defaultPublishMode;
    }
    return Object.keys(meta).length ? meta : undefined;
  } catch {
    return undefined;
  }
}

const catalog = templates.map(({ manifest, digest }) => ({
  ...manifest,
  ...(totals && { downloadCount: totals.get(manifest.id) ?? 0, workflowSha256: digest }),
})).sort((first, second) => Date.parse(second.publishedAt) - Date.parse(first.publishedAt) || first.id.localeCompare(second.id));
const meta = readCommunityMeta();
mkdirSync("_site", { recursive: true });
writeFileSync("_site/index.json", JSON.stringify({ schemaVersion: 1, commit, ...(meta && { meta }), templates: catalog }) + "\n");
console.log(`Generated the index for ${catalog.length} templates at ${commit}.`);
