import { isDeepStrictEqual } from "node:util";
import { claimResult, directory, matchingOpenPR, pages, publishedTemplate, readBlob } from "./receive-template.mjs";
import { resolveTemplateOwner, signedActionsClaim } from "./template-owners.mjs";
import { deleteFromRepository } from "./template-ref-leases.mjs";
import { trustedReceipt } from "./sync-template-review.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const idPattern = /^[a-z\d][a-z\d_-]{0,95}$/i;
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const forkPattern = /^([a-z\d][a-z\d-]{0,38})\/[a-z\d_.-]+$/i;
const marker = "<!-- geefox-template-result-v1 -->\n";
const flowName = "workflow.gflow.json";
const limits = { [flowName]: 2 * 1024 * 1024, "README.md": 48 * 1024, "manifest.json": 8192, "icon.webp": 256 * 1024, "icon.png": 256 * 1024 };
const mutableFields = new Set(["title", "description", "category", "icon", "minimumGeeFoxVersion"]);
const assignedFields = new Set(["id", "author", "version", "fingerprint", "ownerId"]);
export const updateErrorCodes = new Set(["update_forbidden", "update_stale", "update_unchanged", "update_branch_changed"]);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const json = (value) => { try { return JSON.parse(value); } catch { return null; } };
const branchFor = (id) => "geefox-update-" + id;
const claimBranch = (digest) => "geefox-community-" + digest;
const refName = (branch) => "refs/heads/" + branch;
const reviewState = (pull) => pull.merged_at ? "merged" : pull.state;

function requireValue(condition, code = "invalid_submission") {
  if (!condition) throw Object.assign(new Error(code), { code });
}

export function isUpdateHead(ref) {
  return typeof ref === "string" && ref.startsWith("geefox-update-") && idPattern.test(ref.slice("geefox-update-".length));
}

function updateInput(issue) {
  const body = json(issue.body);
  requireValue(!issue.pull_request && issue.user?.type === "User" && positive(issue.user.id) && positive(issue.number) &&
    body?.protocol === "geefox-template-update-v1" && typeof body.templateId === "string" && idPattern.test(body.templateId) &&
    issue.title === "GeeFox template update: " + body.templateId && shaPattern.test(body.baseTree) &&
    digestPattern.test(body.fingerprint) && typeof body.fork === "string" && same(forkPattern.exec(body.fork)?.[1], issue.user.login) &&
    shaPattern.test(body.commit) && (body.sourceTree === undefined || shaPattern.test(body.sourceTree)));
  return body;
}

function assertIssue(claim, issue) {
  // The repository's signed revision captured the approved bytes; issue body and username can change later.
  requireValue(!issue.pull_request && issue.number === claim.winnerIssue && issue.user?.type === "User" && issue.user.id === claim.ownerId);
}

async function optional(request, path) {
  try { return await request(path); } catch (error) { if (error.status === 404) return null; throw error; }
}

async function refSha(request, repo, branch) {
  const ref = await optional(request, repo + "/git/ref/heads/" + encodeURIComponent(branch));
  return ref?.object?.sha;
}

async function reserve(request, repo, branch, sha) {
  try {
    await request(repo + "/git/refs", "POST", { ref: refName(branch), sha });
    return sha;
  } catch (error) {
    const other = await refSha(request, repo, branch);
    if (other) return other;
    throw error;
  }
}

async function targetTree(request, repo, rootTree, id) {
  const entry = (await directory(request, repo, rootTree, ["templates"])).find((item) => item.path === id);
  return entry?.type === "tree" && entry.mode === "040000" ? entry.sha : null;
}

async function releaseClaim(request, repoName, names, sha, discard) {
  const repo = "/repos/" + repoName, refs = [];
  for (const name of names) if (await refSha(request, repo, name) === sha) refs.push({ ref: refName(name), sha });
  if (!refs.length) return;
  try { await discard(repoName, refs); }
  catch (error) {
    for (const name of names) if (await refSha(request, repo, name) === sha) throw error;
  }
}

function patchVersion(previous) {
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(previous);
  requireValue(parts && Number.isSafeInteger(Number(parts[3]) + 1));
  return parts[1] + "." + parts[2] + "." + (Number(parts[3]) + 1);
}

async function readUpdateFiles(request, repoName, root, base, input, issue) {
  const repo = "/repos/" + repoName, fork = "/repos/" + input.fork, id = input.templateId;
  const personal = await request(fork);
  requireValue(personal.fork && !personal.private && personal.owner?.id === issue.user.id &&
    (personal.parent?.id === root.id || personal.source?.id === root.id));
  const commit = await request(fork + "/git/commits/" + input.commit);
  requireValue(commit.parents?.length === 1);
  const sourceTree = await targetTree(request, fork, commit.tree.sha, id);
  requireValue(shaPattern.test(sourceTree) && (!input.sourceTree || input.sourceTree === sourceTree));
  const [original, proposed] = await Promise.all([directory(request, repo, input.baseTree), directory(request, fork, sourceTree)]);
  requireValue(proposed.length >= 3 && proposed.length <= 4 && original.every((entry) => Object.hasOwn(limits, entry.path)));
  const prefix = "templates/" + id + "/";
  const sourceHead = issue.user.login + ":geefox-update-source-" + sourceTree;
  const diff = await request(repo + "/compare/" + base.sha + "..." + encodeURIComponent(sourceHead) + "?per_page=1");
  requireValue(diff.ahead_by === 1 && diff.commits?.[0]?.sha === input.commit &&
    Array.isArray(diff.files) && diff.files.length > 0 && diff.files.length <= 6 && diff.files.every((item) =>
      ["modified", "added", "removed", "renamed"].includes(item.status) && item.filename.startsWith(prefix) &&
      Object.hasOwn(limits, item.filename.slice(prefix.length)) && (item.status !== "renamed" ||
        item.previous_filename?.startsWith(prefix) && Object.hasOwn(limits, item.previous_filename.slice(prefix.length)))));
  const files = new Map();
  for (const entry of proposed) {
    requireValue(Object.hasOwn(limits, entry.path));
    files.set(entry.path, await readBlob(request, fork, entry, limits[entry.path]));
  }
  requireValue(files.has("manifest.json") && files.has(flowName) && files.has("README.md"));
  const originalFile = (name) => original.find((item) => item.path === name);
  const [oldManifestBytes, oldFlowBytes] = await Promise.all(["manifest.json", flowName].map((name) =>
    readBlob(request, repo, originalFile(name), limits[name])));
  const oldManifest = json(oldManifestBytes), oldFlow = json(oldFlowBytes);
  const manifest = json(files.get("manifest.json")), flow = json(files.get(flowName));
  const version = patchVersion(oldManifest?.version);
  requireValue(oldManifest.id === id && manifest?.id === id && same(manifest.author, issue.user.login) && manifest.version === version &&
    typeof manifest.title === "string" && !!manifest.title.trim() && manifest.title.length <= 100 &&
    typeof manifest.description === "string" && !!manifest.description.trim() && manifest.description.length <= 300 &&
    ["web-scraping", "browser-automation", "data-processing", "other"].includes(manifest.category) &&
    (manifest.minimumGeeFoxVersion === undefined || typeof manifest.minimumGeeFoxVersion === "string" && /^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?$/i.test(manifest.minimumGeeFoxVersion)) &&
    (manifest.fingerprint === undefined || manifest.fingerprint === input.fingerprint) &&
    (manifest.ownerId === undefined || manifest.ownerId === issue.user.id));
  for (const key of new Set([...Object.keys(manifest), ...Object.keys(oldManifest)])) {
    if (!mutableFields.has(key) && !assignedFields.has(key)) requireValue(isDeepStrictEqual(manifest[key], oldManifest[key]));
  }
  requireValue(flow?.version === "1.0" && (flow.id === oldFlow?.id || flow.id === "wf_" + input.fingerprint) &&
    Array.isArray(flow.nodes) && flow.nodes.length && Array.isArray(flow.edges) && workflowFingerprint(flow) === input.fingerprint);
  const icons = [...files.keys()].filter((name) => name.startsWith("icon."));
  requireValue(icons.length <= 1 && manifest.icon === icons[0]);
  if (manifest.icon === "icon.png") requireValue(originalFile("icon.png")?.sha === proposed.find((f) => f.path === "icon.png").sha);
  if (manifest.icon === "icon.webp") {
    const bytes = files.get(manifest.icon);
    requireValue(bytes.length >= 16 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.toString("ascii", 8, 12) === "WEBP");
  }
  const changedWorkflow = workflowFingerprint(oldFlow) !== input.fingerprint;
  const changed = changedWorkflow || [...mutableFields].some((key) => !isDeepStrictEqual(manifest[key], oldManifest[key])) ||
    proposed.some((entry) => !["manifest.json", flowName].includes(entry.path) && originalFile(entry.path)?.sha !== entry.sha);
  requireValue(changed, "update_unchanged");
  // The update author and content hash are established by the receiver. Index ownership is derived from the original submission.
  delete manifest.ownerId;
  manifest.author = issue.user.login;
  manifest.fingerprint = input.fingerprint;
  files.set("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
  const removed = original.filter((item) => !files.has(item.path)).map((item) => item.path);
  return { files, removed, changedWorkflow, version, title: manifest.title.trim().replace(/\s+/g, " "), sourceTree };
}

export function signedUpdateClaim(commit) {
  if (commit?.parents?.length !== 1 || !shaPattern.test(commit.sha)) return null;
  const match = /^(GeeFox template update ([a-z\d][a-z\d_-]{0,95})\n\n)/i.exec(commit.commit?.message ?? "");
  const c = match && signedActionsClaim(commit, match[1]);
  if (!c || c.templateId !== match[2] || !positive(c.winnerIssue) || !positive(c.ownerId) || !shaPattern.test(c.baseTree) ||
    !shaPattern.test(c.commit) || !shaPattern.test(c.sourceTree) || !digestPattern.test(c.fingerprint) ||
    typeof c.title !== "string" || !forkPattern.test(c.fork) || typeof c.version !== "string" || typeof c.changedWorkflow !== "boolean") return null;
  return { ...c, sha: commit.sha };
}

function matchesReview(pull, root, claim) {
  const creator = claim.appSlug ? claim.appSlug + "[bot]" : "github-actions[bot]";
  return pull.head?.repo?.id === root.id && pull.head.ref === branchFor(claim.templateId) && pull.base?.repo?.id === root.id &&
    pull.base.ref === root.default_branch && pull.user?.type === "Bot" && positive(pull.user.id) && pull.user.login === creator;
}

function updateReceipt(repoName, pull, claim) {
  return { state: "created", operation: "update", prNumber: pull.number, prAuthorId: pull.user.id, winnerIssue: claim.winnerIssue,
    reviewState: reviewState(pull), templateId: claim.templateId, version: claim.version, fingerprint: claim.fingerprint,
    claimSha: claim.sha, url: "https://github.com/" + repoName + "/pull/" + pull.number };
}

function conflictingPR(repoName, pull, code) {
  return { state: pull.merged_at ? "published" : pull.state === "closed" ? "closed" : "duplicate", operation: "update", code,
    prNumber: pull.number, url: "https://github.com/" + repoName + "/pull/" + pull.number };
}

function listPulls(request, repo, repoName, root, id, state) {
  const params = new URLSearchParams({ head: repoName.split("/")[0] + ":" + branchFor(id), base: root.default_branch, state });
  return pages(request, repo + "/pulls?" + params);
}

export async function pendingTemplateUpdate(request, repoName, root, id, ownerId, beforeNumber = Infinity) {
  const repo = "/repos/" + repoName, prefix = "templates/" + id + "/";
  for await (const pull of pages(request, repo + "/pulls?state=open&sort=created&direction=asc&base=" + encodeURIComponent(root.default_branch))) {
    if (pull.number >= beforeNumber || pull.base?.repo?.id !== root.id || pull.base.ref !== root.default_branch) continue;
    if (pull.user?.type === "Bot" && pull.head?.ref === branchFor(id)) {
      if ((await proofForPull(request, repo, root, pull))?.ownerId === ownerId) return pull;
    } else if (pull.user?.type === "User" && pull.user.id === ownerId) {
      let update = false, removesTemplate = false;
      for await (const file of pages(request, repo + "/pulls/" + pull.number + "/files")) {
        if (file.filename === prefix + "manifest.json" && file.status === "removed") removesTemplate = true;
        if (file.filename.startsWith(prefix) && Object.hasOwn(limits, file.filename.slice(prefix.length))) update = true;
      }
      if (update && !removesTemplate) return pull;
    }
  }
}

async function proofForPull(request, repo, root, pull) {
  if (!isUpdateHead(pull.head?.ref) || pull.user?.type !== "Bot" || pull.base?.repo?.id !== root.id || pull.head.repo?.id !== root.id) return null;
  const inspect = async (sha) => {
    const commit = await optional(request, repo + "/commits/" + sha);
    if (Date.parse(commit?.commit?.committer?.date) > Date.parse(pull.created_at)) return null;
    const claim = signedUpdateClaim(commit);
    return claim && matchesReview(pull, root, claim) ? claim : null;
  };
  const head = await inspect(pull.head.sha);
  if (head) return head;
  for await (const item of pages(request, repo + "/pulls/" + pull.number + "/commits")) {
    if (item.commit?.message?.startsWith("GeeFox template update ")) {
      const claim = await inspect(item.sha);
      if (claim) return claim;
    }
  }
  return null;
}

async function openOrResume(request, repoName, root, claim, options) {
  const repo = "/repos/" + repoName, branch = branchFor(claim.templateId);
  const lookup = async () => {
    for await (const pull of listPulls(request, repo, repoName, root, claim.templateId, "all")) {
      if (matchesReview(pull, root, claim) && (pull.head.sha === claim.sha ||
        (pull.state === "open" && (await proofForPull(request, repo, root, pull))?.sha === claim.sha))) return pull;
    }
  };
  let pull = await lookup();
  if (pull) return updateReceipt(repoName, pull, claim);
  requireValue(await refSha(request, repo, branch) === claim.sha);
  const winner = await request(repo + "/issues/" + claim.winnerIssue);
  assertIssue(claim, winner);
  if (claim.changedWorkflow) {
    const fingerprintRef = claimBranch(claim.fingerprint);
    const reserved = await reserve(request, repo, fingerprintRef, claim.sha);
    if (reserved !== claim.sha) {
      // Do not keep an unreviewable head for the losing update. The source remains in the author's fork.
      await releaseClaim(request, repoName, [branch], claim.sha, options.discardClaim);
      const existing = await claimResult(request, repoName, root, claim.fingerprint, reserved, claim.winnerIssue,
        { reviewApp: options.reviewApp, automaticPR: true });
      return existing;
    }
  }
  const mainSha = await refSha(request, repo, root.default_branch);
  const main = await request(repo + "/git/commits/" + mainSha);
  const leases = [branch, ...(claim.changedWorkflow ? [claimBranch(claim.fingerprint)] : [])];
  if (await targetTree(request, repo, main.tree.sha, claim.templateId) !== claim.baseTree) {
    pull = await lookup();
    if (pull) return updateReceipt(repoName, pull, claim);
    await releaseClaim(request, repoName, leases, claim.sha, options.discardClaim);
    requireValue(false, "update_stale");
  }
  if (claim.changedWorkflow) {
    // Another review may have merged and released its fingerprint between preflight and reserve.
    const published = await publishedTemplate(request, repoName, root, main.tree.sha, claim.fingerprint, new Set([claim.templateId]));
    const open = !published && await matchingOpenPR(request, repoName, root.default_branch, claim.fingerprint);
    if (published || open) {
      pull = await lookup();
      if (pull) return updateReceipt(repoName, pull, claim);
      await releaseClaim(request, repoName, leases, claim.sha, options.discardClaim);
      return published ?? conflictingPR(repoName, open, "duplicate_workflow");
    }
  }
  const body = { head: branch, base: root.default_branch, title: "Update template: " + claim.title + " · " + claim.version,
    body: "GeeFox template update #" + claim.winnerIssue + "\n\nSubmitted by @" + winner.user.login + "\n\nTemplate ID: " + claim.templateId +
      "\n\nVersion: " + claim.version };
  try {
    if (claim.appSlug && options.reviewApp?.slug !== claim.appSlug) throw Object.assign(new Error("Review app unavailable"), { status: 403 });
    pull = claim.appSlug ? await options.reviewApp.createPull(body) : await request(repo + "/pulls", "POST", body);
  } catch (error) {
    pull = await lookup();
    if (!pull) throw error;
  }
  requireValue(matchesReview(pull, root, claim));
  return updateReceipt(repoName, pull, claim);
}

export async function resolveCompetingUpdate(request, repoName, root, digest, sha, reviewApp) {
  const repo = "/repos/" + repoName;
  const claim = signedUpdateClaim(await request(repo + "/commits/" + sha));
  requireValue(claim?.fingerprint === digest && claim.changedWorkflow);
  // This caller only helps finish an already-validated winner, with its exact fingerprint/branch leases.
  const result = await openOrResume(request, repoName, root, claim, { reviewApp, discardClaim: deleteFromRepository });
  return { state: result.reviewState === "merged" || result.state === "published" ? "published" :
    result.reviewState === "closed" || result.state === "closed" ? "closed" : "duplicate",
    prNumber: result.prNumber, url: result.url };
}

export async function receiveTemplateUpdate(request, repoName, issue, options) {
  const input = updateInput(issue), id = input.templateId, repo = "/repos/" + repoName;
  const root = await request(repo), mainSha = await refSha(request, repo, root.default_branch);
  const owner = await (options.resolveOwner ?? resolveTemplateOwner)(request, repoName, root, id, mainSha);
  requireValue(owner === issue.user.id, "update_forbidden");
  // A durable receipt identifies this update even after its reusable head has been removed or reused.
  if (issue.comments > 0) {
    for await (const comment of pages(request, repo + "/issues/" + issue.number + "/comments")) {
      const receipt = trustedReceipt(comment);
      if (receipt?.operation !== "update" || receipt.winnerIssue !== issue.number || receipt.templateId !== id ||
        !positive(receipt.prNumber) || !shaPattern.test(receipt.claimSha)) continue;
      const claim = signedUpdateClaim(await optional(request, repo + "/commits/" + receipt.claimSha));
      const pull = await optional(request, repo + "/pulls/" + receipt.prNumber);
      if (claim && pull && claim.winnerIssue === issue.number && matchesReview(pull, root, claim)) {
        assertIssue(claim, issue); return updateReceipt(repoName, pull, claim);
      }
    }
  }
  const prior = listPulls(request, repo, repoName, root, id, "all");
  for await (const pull of prior) {
    if (pull.state !== "open" && Date.parse(pull.created_at) < Date.parse(issue.created_at)) continue;
    const claim = await proofForPull(request, repo, root, pull);
    if (claim?.winnerIssue === issue.number) { assertIssue(claim, issue); return updateReceipt(repoName, pull, claim); }
    if (pull.state === "open" && pull.head?.repo?.id === root.id && pull.head.ref === branchFor(id))
      return conflictingPR(repoName, pull, "update_pending");
  }
  const base = await request(repo + "/git/commits/" + mainSha);
  requireValue(await targetTree(request, repo, base.tree.sha, id) === input.baseTree, "update_stale");
  const pendingUpdate = await pendingTemplateUpdate(request, repoName, root, id, owner);
  if (pendingUpdate) return conflictingPR(repoName, pendingUpdate, "update_pending");
  const submission = await readUpdateFiles(request, repoName, root, base, input, issue);
  if (submission.changedWorkflow) {
    const published = await publishedTemplate(request, repoName, root, base.tree.sha, input.fingerprint, new Set([id]));
    if (published) return { ...published, operation: "update" };
    const pending = await matchingOpenPR(request, repoName, root.default_branch, input.fingerprint);
    if (pending) return conflictingPR(repoName, pending, "duplicate_workflow");
  }
  const prefix = "templates/" + id + "/", tree = [];
  for (const [name, bytes] of submission.files) {
    const blob = await request(repo + "/git/blobs", "POST", { encoding: "base64", content: bytes.toString("base64") });
    tree.push({ path: prefix + name, mode: "100644", type: "blob", sha: blob.sha });
  }
  for (const name of submission.removed) tree.push({ path: prefix + name, mode: "100644", type: "blob", sha: null });
  const snapshot = await request(repo + "/git/trees", "POST", { base_tree: base.tree.sha, tree });
  const claim = { templateId: id, ownerId: issue.user.id, winnerIssue: issue.number, baseTree: input.baseTree,
    fingerprint: input.fingerprint, commit: input.commit, fork: input.fork, sourceTree: submission.sourceTree,
    changedWorkflow: submission.changedWorkflow, version: submission.version, title: submission.title,
    ...(options.reviewApp && { appSlug: options.reviewApp.slug }) };
  const revision = await request(repo + "/git/commits", "POST", { message: "GeeFox template update " + id + "\n\n" + JSON.stringify(claim),
    parents: [mainSha], tree: snapshot.sha });
  const branch = branchFor(id);
  let lease = await reserve(request, repo, branch, revision.sha);
  let closedReview;
  if (lease !== revision.sha) {
    // A PR closed without merging can leave its head until the event or scheduled cleanup runs.
    for await (const closed of listPulls(request, repo, repoName, root, id, "closed")) {
      closedReview ??= closed;
      if (closed.head.sha !== lease) continue;
      closedReview = closed;
      const outcome = await reconcileUpdateReview(request, repoName, root, closed, { dryRun: false, remove: (refs) => options.discardClaim(repoName, refs) });
      if (outcome.action === "deleted") lease = await reserve(request, repo, branch, revision.sha);
      break;
    }
  }
  const winner = lease === revision.sha ? { ...claim, sha: revision.sha } : signedUpdateClaim(await request(repo + "/commits/" + lease));
  if (!winner || winner.templateId !== id) return { state: "error", operation: "update", code: "update_branch_changed",
    ...(closedReview && { prNumber: closedReview.number, url: "https://github.com/" + repoName + "/pull/" + closedReview.number }) };
  requireValue(winner?.templateId === id && winner.ownerId === owner);
  const result = await openOrResume(request, repoName, root, winner, options);
  return result.state === "created" && winner.winnerIssue !== issue.number ?
    { state: "duplicate", operation: "update", code: "update_pending", prNumber: result.prNumber, url: result.url } : result;
}

// GitHub's "Update branch" merges main into the review. Prove both the merge parents and
// its final tree; maintainer commits and unrelated conflict-resolution edits stay intact.
async function onlyMergedMain(request, repo, root, claim, headSha) {
  const currentMain = await refSha(request, repo, root.default_branch), seen = new Set();
  let cursor = headSha, lastMerge, lastBase;
  while (cursor !== claim.sha) {
    if (!shaPattern.test(cursor) || seen.has(cursor)) return false;
    seen.add(cursor);
    const commit = await request(repo + "/git/commits/" + cursor);
    if (commit.parents?.length !== 2 || !shaPattern.test(commit.parents[1].sha)) return false;
    const merged = commit.parents[1].sha;
    if (merged !== currentMain) {
      const relation = await optional(request, repo + "/compare/" + merged + "..." + currentMain + "?per_page=1");
      if (!relation || relation.merge_base_commit?.sha !== merged) return false;
    }
    lastMerge ??= commit.tree.sha;
    lastBase ??= merged;
    cursor = commit.parents[0].sha;
  }
  const accepted = await request(repo + "/git/commits/" + claim.sha);
  const base = await request(repo + "/git/commits/" + lastBase);
  const approvedTree = await targetTree(request, repo, accepted.tree.sha, claim.templateId);
  let proposed = lastMerge, synced = base.tree.sha;
  for (const part of ["templates", claim.templateId]) {
    const [left, right] = await Promise.all([directory(request, repo, proposed), directory(request, repo, synced)]);
    const siblings = (entries) => entries.filter((item) => item.path !== part).map(({ path, type, mode, sha }) =>
      [path, type, mode, sha]).sort((a, b) => a[0].localeCompare(b[0]));
    if (!isDeepStrictEqual(siblings(left), siblings(right))) return false;
    const child = (entries) => entries.find((item) => item.path === part && item.type === "tree" && item.mode === "040000")?.sha;
    proposed = child(left); synced = child(right);
    if (!proposed || !synced) return false;
  }
  return proposed === approvedTree;
}

export async function reconcileUpdateReview(request, repoName, root, pull, { dryRun, remove }) {
  const repo = "/repos/" + repoName, number = pull.number;
  const kept = (reason) => ({ number, action: "kept", reason, refs: [] });
  const claim = await proofForPull(request, repo, root, pull);
  if (!claim) return kept("update does not have an original Actions-signed revision");
  const issuePath = repo + "/issues/" + claim.winnerIssue;
  const issue = await request(issuePath);
  assertIssue(claim, issue);
  const fresh = await request(repo + "/pulls/" + number);
  if (!matchesReview(fresh, root, claim) || fresh.head.sha !== pull.head.sha || reviewState(fresh) !== reviewState(pull))
    return kept("update review changed during verification");
  let latest;
  for await (const comment of pages(request, issuePath + "/comments")) {
    const receipt = trustedReceipt(comment);
    if (receipt?.operation === "update" && receipt.claimSha === claim.sha && receipt.state === "created" &&
      receipt.winnerIssue === claim.winnerIssue && receipt.prNumber !== number) return kept("revision belongs to another update PR");
    if (receipt) latest = receipt;
  }
  const next = updateReceipt(repoName, fresh, claim);
  if (!dryRun && (latest?.claimSha !== claim.sha || latest?.prNumber !== number || latest?.reviewState !== next.reviewState)) {
    await request(issuePath + "/comments", "POST", { body: marker + JSON.stringify({ ...next, source: "review-sync" }) });
  }
  if (fresh.state !== "closed") return kept("update PR is open");
  const names = [branchFor(claim.templateId), ...(claim.changedWorkflow ? [claimBranch(claim.fingerprint)] : [])];
  const refs = [];
  for (const branch of names) {
    const tip = await refSha(request, repo, branch);
    if (tip === claim.sha || (branch === branchFor(claim.templateId) && tip === fresh.head.sha &&
      await onlyMergedMain(request, repo, root, claim, tip))) refs.push({ ref: refName(branch), sha: tip });
  }
  if (!refs.length) return kept("update branches are absent or have new commits");
  const active = new Set(refs.map((r) => r.ref.slice("refs/heads/".length)));
  for await (const open of pages(request, repo + "/pulls?state=open")) {
    if (open.head?.repo?.id === root.id && active.has(open.head.ref) || open.base?.repo?.id === root.id && active.has(open.base.ref))
      return kept("branch is used by open PR #" + open.number);
  }
  const confirmed = await request(repo + "/pulls/" + number);
  if (reviewState(confirmed) !== next.reviewState || confirmed.head.sha !== fresh.head.sha || !matchesReview(confirmed, root, claim))
    return kept("update PR changed before branch cleanup");
  if (!dryRun) await remove(refs);
  return { number, action: dryRun ? "would delete" : "deleted", reason: "verified terminal template update", refs };
}
