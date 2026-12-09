import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const RESULT_MARKER = "<!-- geefox-template-result-v1 -->";
const DIGEST = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const TEMPLATE_ID = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const FORK = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]+$/i;
const workflowFile = "workflow.gflow.json";
const limits = {
  "workflow.gflow.json": 2 * 1024 * 1024,
  "manifest.json": 8192,
  "README.md": 48 * 1024,
  "icon.webp": 256 * 1024,
};

function requireValid(condition) {
  if (!condition) throw Object.assign(new Error("Invalid template submission"), { code: "invalid_submission" });
}

function parse(raw) {
  try { return JSON.parse(raw); }
  catch { requireValid(false); }
}

function parseSubmission(issue) {
  requireValid(!issue.pull_request && issue.user?.type === "User" && Number.isSafeInteger(issue.user.id));
  const input = parse(issue.body);
  requireValid(input?.protocol === "geefox-template-submission-v1" && DIGEST.test(input.fingerprint) &&
    issue.title === "GeeFox template submission: " + input.fingerprint &&
    typeof input.fork === "string" && FORK.test(input.fork) &&
    input.fork.split("/")[0].toLowerCase() === issue.user.login.toLowerCase() &&
    COMMIT.test(input.commit));
  return input;
}

export async function* pages(request, path) {
  const start = path.includes("?") ? "&" : "?";
  for (let page = 1; ; page++) {
    const items = await request(path + start + "per_page=100&page=" + page);
    yield* items;
    if (items.length < 100) return;
  }
}

async function maybe(request, path) {
  try { return await request(path); }
  catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

export async function directory(request, repo, tree, parts = []) {
  for (const part of parts) {
    const result = await request(repo + "/git/trees/" + tree);
    requireValid(!result.truncated);
    const child = result.tree.find((entry) => entry.path === part);
    if (!child) return [];
    requireValid(child.type === "tree" && child.mode === "040000");
    tree = child.sha;
  }
  const result = await request(repo + "/git/trees/" + tree);
  requireValid(!result.truncated);
  return result.tree;
}

export async function readBlob(request, repo, entry, limit) {
  requireValid(entry?.type === "blob" && entry.mode === "100644" &&
    Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= limit);
  const blob = await request(repo + "/git/blobs/" + entry.sha);
  requireValid(blob.encoding === "base64" && blob.size === entry.size && typeof blob.content === "string");
  const data = Buffer.from(blob.content, "base64");
  requireValid(data.length === entry.size);
  return data;
}

async function validateSubmissionFiles(request, repo, root, base, input, issue) {
  const path = "/repos/" + input.fork;
  const fork = await request(path);
  requireValid(fork.fork && !fork.private && fork.owner?.id === issue.user.id &&
    (fork.parent?.id === root.id || fork.source?.id === root.id));
  const commit = await request(path + "/git/commits/" + input.commit);
  const id = "template-" + input.fingerprint;
  const entries = await directory(request, path, commit.tree.sha, ["templates", id]);
  requireValid(entries.length === 3 || entries.length === 4);
  const files = new Map();
  for (const entry of entries) {
    requireValid(Object.hasOwn(limits, entry.path));
    files.set(entry.path, await readBlob(request, path, entry, limits[entry.path]));
  }
  requireValid(files.has("manifest.json") && files.has("README.md") && files.has(workflowFile));
  const manifest = parse(files.get("manifest.json").toString("utf8"));
  const workflow = parse(files.get(workflowFile).toString("utf8"));
  requireValid(manifest?.id === id && typeof manifest.author === "string" && manifest.author.toLowerCase() === issue.user.login.toLowerCase() &&
    typeof manifest.title === "string" && manifest.title.trim() && manifest.title.length <= 100 &&
    typeof manifest.description === "string" && manifest.description.trim() && manifest.description.length <= 300 &&
    ["web-scraping", "browser-automation", "data-processing", "other"].includes(manifest.category) &&
    manifest.version === "1.0.0" && typeof manifest.minimumGeeFoxVersion === "string" &&
    ((!files.has("icon.webp") && manifest.icon === undefined) || (files.has("icon.webp") && manifest.icon === "icon.webp")));
  requireValid(workflow?.version === "1.0" && workflow.id === "wf_" + input.fingerprint &&
    Array.isArray(workflow.nodes) && workflow.nodes.length > 0 && Array.isArray(workflow.edges) &&
    workflowFingerprint(workflow) === input.fingerprint);
  const icon = files.get("icon.webp");
  if (icon) requireValid(icon.length >= 16 && icon.toString("ascii", 0, 4) === "RIFF" &&
    icon.readUInt32LE(4) === icon.length - 8 && icon.toString("ascii", 8, 12) === "WEBP");
  // Validate the entire submitted diff before copying any data to the repository.
  const head = issue.user.login + ":geefox-template-" + input.fingerprint;
  const diff = await request(repo + "/compare/" + base.sha + "..." + encodeURIComponent(head) + "?per_page=1");
  const prefix = "templates/" + id + "/";
  requireValid(diff.ahead_by === 1 && diff.commits?.[0]?.sha === input.commit &&
    Array.isArray(diff.files) && diff.files.length === files.size && diff.files.every((file) =>
      file.status === "added" && file.filename.startsWith(prefix) && files.has(file.filename.slice(prefix.length))));
  return { title: manifest.title.replace(/\s+/g, " "), files };
}

function resultForPR(repoName, pr, state) {
  return { state, prNumber: pr.number, url: "https://github.com/" + repoName + "/pull/" + pr.number };
}

function prState(pr) {
  return pr.merged_at ? "published" : pr.state === "closed" ? "closed" : "duplicate";
}

export async function publishedTemplate(request, repoName, root, tree, fingerprint, excludedIds = new Set()) {
  const repo = "/repos/" + repoName;
  const dirs = await directory(request, repo, tree, ["templates"]);
  for (const entry of dirs) {
    if (entry.type !== "tree" || !TEMPLATE_ID.test(entry.path) || excludedIds.has(entry.path)) continue;
    if (entry.path !== "template-" + fingerprint) {
      if (/^template-[a-f0-9]{64}$/.test(entry.path)) continue;
      const files = await directory(request, repo, entry.sha);
      const flow = files.find((item) => item.path === workflowFile);
      if (!flow) continue;
      const parsed = parse((await readBlob(request, repo, flow, limits[workflowFile])).toString("utf8"));
      if (workflowFingerprint(parsed) !== fingerprint) continue;
    }
    const file = "templates/" + entry.path + "/" + workflowFile;
    const query = new URLSearchParams({ sha: root.default_branch, path: file });
    for await (const commit of pages(request, repo + "/commits?" + query)) {
      for await (const pull of pages(request, repo + "/commits/" + commit.sha + "/pulls")) {
        if (pull.merged_at && pull.base.ref === root.default_branch && pull.base.repo.full_name.toLowerCase() === repoName.toLowerCase()) {
          return resultForPR(repoName, pull, "published");
        }
      }
    }
    return { state: "published", prNumber: null, url: "https://github.com/" + repoName + "/tree/" +
      encodeURIComponent(root.default_branch) + "/templates/" + entry.path };
  }
  return null;
}

async function pullContainsWorkflow(request, repo, pull, fingerprint) {
  if (!COMMIT.test(pull.head?.sha)) return false;
  let path = pull.head.repo?.full_name ? "/repos/" + pull.head.repo.full_name : repo;
  let commit;
  for await (const file of pages(request, repo + "/pulls/" + pull.number + "/files")) {
    const match = /^templates\/([a-z\d][a-z\d_-]{0,95})\/workflow\.gflow\.json$/i.exec(file.filename);
    if (!match || file.status === "removed") continue;
    if (!commit) {
      commit = await maybe(request, path + "/git/commits/" + pull.head.sha);
      if (!commit && path !== repo) {
        path = repo;
        commit = await maybe(request, repo + "/git/commits/" + pull.head.sha);
      }
      if (!commit) return false;
    }
    let workflow;
    try {
      const files = await directory(request, path, commit.tree.sha, ["templates", match[1]]);
      const flow = files.find((entry) => entry.path === workflowFile && entry.mode === "100644" && entry.size <= limits[workflowFile]);
      if (!flow) continue;
      workflow = JSON.parse((await readBlob(request, path, flow, limits[workflowFile])).toString("utf8"));
    }
    catch (error) { if (error instanceof SyntaxError || error.code === "invalid_submission") continue; throw error; }
    if (workflow?.version === "1.0" && Array.isArray(workflow.nodes) && Array.isArray(workflow.edges) &&
        workflowFingerprint(workflow) === fingerprint) return true;
  }
  return false;
}

export async function matchingOpenPR(request, repoName, branch, fingerprint, beforeNumber = Infinity) {
  const repo = "/repos/" + repoName;
  for await (const pull of pages(request, repo + "/pulls?state=open&sort=created&direction=asc&base=" + encodeURIComponent(branch))) {
    if (pull.number < beforeNumber && await pullContainsWorkflow(request, repo, pull, fingerprint)) return pull;
  }
  return null;
}

async function claimBranch(request, repo, branch, base, input, issue, submission, automaticPR, reviewApp) {
  const refPath = repo + "/git/ref/heads/" + branch;
  const existing = await maybe(request, refPath);
  if (existing) return existing.object.sha;
  const receipt = { winnerIssue: issue.number, owner: issue.user.login, fork: input.fork, commit: input.commit, title: submission.title };
  let tree = base.tree.sha;
  if (automaticPR) {
    // Rebuild on the upstream tree using only allowlisted, validated bytes. The
    // fork's tree, executables, symlinks and workflow definitions never enter this branch.
    const entries = await Promise.all([...submission.files].map(async ([name, bytes]) => {
      const blob = await request(repo + "/git/blobs", "POST", { encoding: "base64", content: bytes.toString("base64") });
      return { path: "templates/template-" + input.fingerprint + "/" + name, mode: "100644", type: "blob", sha: blob.sha };
    }));
    tree = (await request(repo + "/git/trees", "POST", { base_tree: tree, tree: entries })).sha;
    receipt.prSource = "community";
    if (reviewApp) receipt.reviewAppSlug = reviewApp.slug;
  }
  const commit = await request(repo + "/git/commits", "POST", {
    message: "GeeFox template claim " + input.fingerprint + "\n\n" + JSON.stringify(receipt),
    tree, parents: [base.sha],
  });
  try {
    await request(repo + "/git/refs", "POST", { ref: "refs/heads/" + branch, sha: commit.sha });
    return commit.sha;
  } catch (error) {
    for (let i = 0; i < 4; i++) {
      const winner = await maybe(request, refPath);
      if (winner) return winner.object.sha;
      if (error.status !== 409 && error.status !== 422) break;
      await sleep(500 * (i + 1));
    }
    throw error;
  }
}

async function historicalSubmission(request, repoName, root, base, fingerprint) {
  const repo = "/repos/" + repoName;
  const published = await publishedTemplate(request, repoName, root, base.tree.sha, fingerprint);
  if (published) return published;
  const open = await matchingOpenPR(request, repoName, root.default_branch, fingerprint);
  if (open) return resultForPR(repoName, open, "duplicate");
  // Older desktop releases used the contributor's head branch instead.
  for await (const pull of pages(request, repo + "/pulls?state=closed&base=" + encodeURIComponent(root.default_branch))) {
    if (pull.head?.ref === "geefox-template-" + fingerprint && await pullContainsWorkflow(request, repo, pull, fingerprint))
      return resultForPR(repoName, pull, prState(pull));
  }
  return null;
}

export async function receiveTemplate(request, repoName, issue, { automaticPR = true, reviewApp } = {}) {
  const input = parseSubmission(issue);
  const repo = "/repos/" + repoName;
  const root = await request(repo);
  const branch = "geefox-community-" + input.fingerprint;
  const ref = await request(repo + "/git/ref/heads/" + encodeURIComponent(root.default_branch));
  const base = await request(repo + "/git/commits/" + ref.object.sha);
  const resolveClaim = (sha, recheckBase) => claimResult(request, repoName, root, input.fingerprint, sha, issue.number,
    { automaticPR, reviewApp, recheckBase });
  const claimed = await maybe(request, repo + "/git/ref/heads/" + branch);
  if (claimed) return resolveClaim(claimed.object.sha, base);
  const previous = await historicalSubmission(request, repoName, root, base, input.fingerprint);
  if (previous) {
    if (previous.state === "duplicate") {
      // A parallel run of this same issue may have claimed and opened the PR
      // after our initial ref lookup but before we saw its workflow.
      const raced = await maybe(request, repo + "/git/ref/heads/" + branch);
      if (raced) return resolveClaim(raced.object.sha, base);
    }
    return previous;
  }
  const submission = await validateSubmissionFiles(request, repo, root, base, input, issue);
  const winner = await claimBranch(request, repo, branch, base, input, issue, submission, automaticPR, reviewApp);
  return resolveClaim(winner);
}

async function claimResult(request, repoName, root, fingerprint, sha, issueNumber, { automaticPR, reviewApp, recheckBase }) {
  const repo = "/repos/" + repoName;
  const claim = await request(repo + "/git/commits/" + sha);
  const prefix = "GeeFox template claim " + fingerprint + "\n\n";
  requireValid(claim.message.startsWith(prefix));
  const { winnerIssue, owner, commit, fork, title, prSource, reviewAppSlug } = parse(claim.message.slice(prefix.length));
  requireValid(Number.isSafeInteger(winnerIssue) && winnerIssue > 0 && FORK.test(fork) &&
    typeof owner === "string" && fork.split("/")[0].toLowerCase() === owner.toLowerCase() && COMMIT.test(commit));
  const community = prSource === "community";
  const branch = (community ? "geefox-review-" : "geefox-template-") + fingerprint;
  const head = (community ? repoName.split("/")[0] : owner) + ":" + branch;
  const query = new URLSearchParams({ head, base: root.default_branch, state: "all" });
  const existing = async () => (await request(repo + "/pulls?" + query))[0];
  let pull = await existing();
  if (!pull && recheckBase) {
    const previous = await historicalSubmission(request, repoName, root, recheckBase, fingerprint);
    if (previous) {
      // Another run can open this very claim's PR during the history lookup.
      // Preserve its ownership even when the generic open-PR scan finds it.
      pull = await existing();
      if (!pull) return previous;
    }
  }
  if (!pull && (community || automaticPR)) {
    if (community) {
      // The review ref can be updated or deleted after merging. Keep the
      // original claim ref immutable so retries still identify the winner.
      const refPath = repo + "/git/ref/heads/" + branch;
      let ref = await maybe(request, refPath);
      if (!ref) {
        try { await request(repo + "/git/refs", "POST", { ref: "refs/heads/" + branch, sha }); }
        catch (error) {
          ref = await maybe(request, refPath);
          if (ref?.object?.sha !== sha) throw error;
        }
      } else requireValid(ref.object?.sha === sha);
    } else {
      const headRef = await maybe(request, "/repos/" + fork + "/git/ref/heads/" + branch);
      requireValid(headRef?.object?.sha === commit);
    }
    try {
      const payload = {
        title: "Add template: " + (title || fingerprint),
        body: "GeeFox template submission #" + winnerIssue + "\n\nSubmitted by @" + owner + "\n\nTemplate ID: template-" + fingerprint,
        head: community ? branch : head, base: root.default_branch,
      };
      pull = community && reviewApp ? await reviewApp.createPull(payload) : await request(repo + "/pulls", "POST", payload);
    } catch (error) {
      pull = await existing();
      if (!pull && error.status === 422) {
        await sleep(750);
        pull = await existing();
      }
      // Only older claims can fall back to the submitting user's fork. A new
      // claim always retries the same repository-owned head.
      if (!pull && (community || ![403, 404, 422].includes(error.status))) throw error;
    }
  }
  if (pull) {
    const state = prState(pull);
    const appAuthor = community && pull.user?.type === "Bot" && Number.isSafeInteger(pull.user.id) && pull.user.id > 0 &&
      [reviewAppSlug, reviewApp?.slug].some((slug) => slug && pull.user.login === slug + "[bot]");
    if (appAuthor && winnerIssue === issueNumber) {
      // v1 clients use 'created' to recognize their own submission, then read the real PR state.
      return { ...resultForPR(repoName, pull, "created"), winnerIssue, prAuthorId: pull.user.id,
        reviewState: pull.merged_at ? "merged" : pull.state };
    }
    return resultForPR(repoName, pull, state === "duplicate" && winnerIssue === issueNumber ? "created" : state);
  }
  return { state: "claimed", winnerIssue, owner, commit };
}

function canReadPublicly(path, repository) {
  const match = /^\/repos\/([a-z\d-]+\/[a-z\d_.-]+)(\/[^?]*)?(?:\?.*)?$/i.exec(path);
  if (!match || !repository) return false;
  const endpoint = match[2] ?? "";
  if (match[1].toLowerCase() === repository.toLowerCase()) {
    return /^\/compare\/[a-f0-9]{40}\.\.\.[a-z\d-]+(?:%3a|:)geefox-template-[a-f0-9]{64}$/i.test(endpoint);
  }
  return endpoint === "" || /^\/git\/(?:trees|blobs|commits)\/[a-f0-9]{40}$/i.test(endpoint) ||
    /^\/git\/ref\/heads\/geefox-template-[a-f0-9]{64}$/i.test(endpoint);
}

export function githubAPI(token, { repository = process.env.GITHUB_REPOSITORY, fetchRequest = globalThis.fetch } = {}) {
  return async (path, method = "GET", body) => {
    const send = (authenticated) => fetchRequest("https://api.github.com" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(25000),
      headers: { ...(authenticated && { Authorization: "Bearer " + token }), Accept: "application/vnd.github+json",
        "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "GeeFox-Templates" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let response = await send(true);
    if (method === "GET" && [403, 404].includes(response.status) && canReadPublicly(path, repository)) {
      // A repository-scoped installation token may mask otherwise public fork objects.
      await response.body?.cancel();
      response = await send(false);
    }
    if (!response.ok) throw Object.assign(new Error("GitHub " + method + " " + path.split("?")[0] + " returned " + response.status),
      { status: response.status });
    return response.json();
  };
}

export function configuredReviewApp(repo, id, slug, token) {
  if (!id) return undefined;
  if (!/^[1-9]\d*$/.test(id) || !token || typeof slug !== "string" || !/^[a-z\d][a-z\d-]*$/i.test(slug))
    throw Object.assign(new Error("Review app installation token unavailable"), { status: 403 });
  const appRequest = githubAPI(token, { repository: repo });
  return { slug, createPull: (body) => appRequest("/repos/" + repo + "/pulls", "POST", body) };
}

export async function processSubmissionIssue(request, repo, number, { automaticPR, appId, appSlug, appToken }) {
  requireValid(Number.isSafeInteger(number) && number > 0 && FORK.test(repo));
  const issuePath = "/repos/" + repo + "/issues/" + number;
  const issue = await request(issuePath);
  requireValid(issue.number === number && !issue.pull_request && /^GeeFox template submission: [a-f0-9]{64}$/.test(issue.title));
  let result;
  try {
    const reviewApp = configuredReviewApp(repo, appId, appSlug, appToken);
    result = await receiveTemplate(request, repo, issue, { automaticPR, reviewApp });
  }
  catch (error) {
    console.error(error.message);
    result = { state: "error", code: error.code === "invalid_submission" ? error.code :
      [401, 403].includes(error.status) ? "github_permission" : "github_failed" };
  }
  await request(issuePath + "/comments", "POST", { body: RESULT_MARKER + "\n" + JSON.stringify(result) });
  await request(issuePath, "PATCH", { state: "closed" });
  return result;
}

async function main() {
  const result = await processSubmissionIssue(githubAPI(process.env.GITHUB_TOKEN), process.env.GITHUB_REPOSITORY,
    Number(process.env.SUBMISSION_ISSUE), { automaticPR: process.env.AUTOMATIC_TEMPLATE_PRS !== "false",
      appId: process.env.REVIEW_APP_ID, appSlug: process.env.REVIEW_APP_SLUG, appToken: process.env.REVIEW_APP_TOKEN });
  if (result.state === "error") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
