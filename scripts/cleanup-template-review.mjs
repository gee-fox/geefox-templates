import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { githubAPI, pages } from "./receive-template.mjs";
import { syncTemplateReview, trustedReceipt } from "./sync-template-review.mjs";
import { deleteFromRepository } from "./template-ref-leases.mjs";
import { isUpdateHead, reconcileUpdateReview, signedUpdateClaim } from "./template-updates.mjs";
export { leasedDeleteArgs } from "./template-ref-leases.mjs";

const headPattern = /^geefox-(review|template)-([a-f0-9]{64})$/;
const claimPattern = /^refs\/heads\/geefox-community-([a-f0-9]{64})$/;
const sha = /^[a-f0-9]{40}$/;
const repoPattern = /^([a-z\d][a-z\d-]{0,38})\/[a-z\d_.-]+$/i;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const actions = (user) => user?.id === 41898282 && user.login === "github-actions[bot]";
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

async function maybe(request, path) {
  try { return await request(path); }
  catch (error) { if (error.status === 404) return null; throw error; }
}

function claimFrom(commit, digest) {
  const prefix = "GeeFox template claim " + digest + "\n\n";
  const data = commit?.commit;
  if (!actions(commit?.author) || data?.verification?.verified !== true || commit.parents?.length !== 1 ||
      !data.message?.startsWith(prefix)) return;
  const claim = parse(data.message.slice(prefix.length));
  if (positive(claim?.winnerIssue) && sha.test(claim.commit) && same(repoPattern.exec(claim.fork)?.[1], claim.owner)) return claim;
}

function matchesIssue(issue, claim, digest) {
  const body = parse(issue?.body);
  return issue?.number === claim.winnerIssue && !issue.pull_request && issue.user?.type === "User" &&
    positive(issue.user.id) && same(issue.user.login, claim.owner) && body?.protocol === "geefox-template-submission-v1" &&
    issue.title === "GeeFox template submission: " + digest && body.fingerprint === digest &&
    same(body.fork, claim.fork) && body.commit === claim.commit;
}

async function receiptProof(request, repo, context) {
  const { pull, claim, issue, digest, claimSha, community } = context;
  let original = false, latest;
  for await (const comment of pages(request, repo + "/issues/" + issue.number + "/comments")) {
    const receipt = trustedReceipt(comment);
    if (!receipt) continue;
    latest = receipt;
    if ((receipt.claimSha !== undefined && receipt.claimSha !== claimSha) ||
        (receipt.fingerprint !== undefined && receipt.fingerprint !== digest) ||
        (receipt.winnerIssue !== undefined && receipt.winnerIssue !== issue.number)) continue;
    if (receipt.source === "review-sync") continue;
    if (receipt.state === "created" && receipt.prNumber === pull.number &&
        (!community || actions(pull.user) || (receipt.prAuthorId === pull.user.id && receipt.winnerIssue === issue.number))) original = true;
    if (!community && receipt.state === "claimed" && receipt.winnerIssue === issue.number &&
        receipt.commit === claim.commit && same(receipt.owner, claim.owner)) original = true;
  }
  const reported = !community || actions(pull.user) || (latest?.state === "created" &&
    latest.prNumber === pull.number && latest.prAuthorId === pull.user.id && latest.winnerIssue === issue.number &&
    latest.reviewState === (pull.merged_at ? "merged" : "closed"));
  return { original, reported };
}

async function legacyMatches(request, repo, pull, issue, claim, commit) {
  if (claim.prSource !== undefined || pull.user?.id !== issue.user.id && !actions(pull.user) ||
      !same(pull.head.repo?.full_name, claim.fork) || pull.head.repo?.owner?.id !== issue.user.id ||
      Number(/^GeeFox template submission #([1-9]\d*)\s*$/m.exec(pull.body ?? "")?.[1]) !== issue.number) return false;
  const parent = await request(repo + "/git/commits/" + commit.parents[0].sha);
  if (parent.tree?.sha !== commit.commit.tree.sha) return false; // Legacy claims were empty commits on the original upstream tree.
  if (pull.head.sha !== claim.commit) {
    let includesOriginal = false;
    for await (const entry of pages(request, repo + "/pulls/" + pull.number + "/commits")) {
      if (entry.sha === claim.commit) { includesOriginal = true; break; }
    }
    if (!includesOriginal) return false;
  }
  const params = new URLSearchParams({ state: "all", head: claim.owner + ":" + pull.head.ref, base: pull.base.ref });
  const numbers = [];
  for await (const other of pages(request, repo + "/pulls?" + params)) {
    if (other.head?.repo?.id === pull.head.repo.id && other.head.ref === pull.head.ref) numbers.push(other.number);
  }
  return numbers.length === 1 && numbers[0] === pull.number;
}

export async function cleanupReview(request, repoName, number, { dryRun, remove }) {
  const repo = "/repos/" + repoName, pullPath = repo + "/pulls/" + number;
  const skipped = (reason) => ({ number, action: "kept", reason, refs: [] });
  const root = await request(repo);
  const pull = await request(pullPath);
  if (pull.number === number && isUpdateHead(pull.head?.ref)) {
    return reconcileUpdateReview(request, repoName, root, pull, { dryRun, remove });
  }
  const head = headPattern.exec(pull.head?.ref ?? "");
  if (!head || !positive(root.id) || pull.number !== number || pull.base?.repo?.id !== root.id || pull.base.ref !== root.default_branch ||
      !sha.test(pull.head.sha)) return skipped("not a managed template PR for the default branch");
  if (pull.state !== "closed") return skipped("PR is still open");
  const [, kind, digest] = head;
  const community = kind === "review";
  if (community && (pull.head.repo?.id !== root.id || pull.user?.type !== "Bot") ||
      !community && (!pull.head.repo?.id || pull.head.repo.id === root.id)) return skipped("head repository or author is not eligible");
  const claimRef = "refs/heads/geefox-community-" + digest;
  const reviewRef = "refs/heads/geefox-review-" + digest;
  const readRef = (ref) => maybe(request, repo + "/git/ref/" + ref.slice("refs/".length));
  const claimObject = await readRef(claimRef);
  const reviewObject = community ? await readRef(reviewRef) : null;
  if (!claimObject && !reviewObject) return skipped("managed branches already absent");
  const claimSha = claimObject?.object?.sha ?? reviewObject?.object?.sha;
  if (!sha.test(claimSha) || (community && (pull.head.sha !== claimSha || reviewObject && reviewObject.object.sha !== claimSha)))
    return skipped("managed ref SHA changed");
  const commit = await request(repo + "/commits/" + claimSha);
  const claim = claimFrom(commit, digest);
  if (!claim || commit.sha !== claimSha || !(Date.parse(commit.commit.committer.date) <= Date.parse(pull.created_at)))
    return skipped("original Actions-signed claim not verified");
  const issue = await request(repo + "/issues/" + claim.winnerIssue);
  if (!matchesIssue(issue, claim, digest)) return skipped("winning submission identity or content does not match");
  if (community ? claim.prSource !== "community" : !await legacyMatches(request, repo, pull, issue, claim, commit))
    return skipped("PR ownership, source commit or claim tree does not match");
  const proof = await receiptProof(request, repo, { pull, claim, issue, digest, claimSha, community });
  if (!proof.original) return skipped("no matching original Actions receipt");

  const refs = [reviewObject && { ref: reviewRef, sha: claimSha }, claimObject && { ref: claimRef, sha: claimSha }].filter(Boolean);
  const branchNames = new Set([claimRef, ...(community ? [reviewRef] : [])].map((ref) => ref.slice("refs/heads/".length)));
  for await (const open of pages(request, repo + "/pulls?state=open")) {
    if ((open.head?.repo?.id === root.id && branchNames.has(open.head.ref)) ||
        (open.base?.repo?.id === root.id && branchNames.has(open.base.ref)) ||
        (!community && open.head?.repo?.id === pull.head.repo.id && open.head.ref === pull.head.ref))
      return skipped("branch in use by open PR #" + open.number);
  }
  const current = await request(pullPath);
  if (current.state !== "closed" || current.head?.sha !== pull.head.sha || current.head.ref !== pull.head.ref ||
      current.head.repo?.id !== pull.head.repo.id || current.base?.repo?.id !== root.id || current.base.ref !== root.default_branch ||
      Boolean(current.merged_at) !== Boolean(pull.merged_at)) return skipped("PR changed during verification");
  if (!proof.reported && !dryRun) return skipped("terminal status has not reached the winning issue");
  if (!dryRun) await remove(refs);
  return { number, action: dryRun ? "would delete" : "deleted",
    reason: proof.reported ? "verified completed template PR" : "after syncing the terminal status", refs };
}

async function enabledSince(request, repo) {
  const workflow = await request(repo + "/actions/workflows/template-review-event.yml");
  const enabledFrom = Date.parse(workflow.created_at);
  if (!Number.isFinite(enabledFrom)) throw new Error("Cannot establish the automation start date; no historical cleanup performed");
  return enabledFrom;
}

export async function* unfinishedClaims(request, repoName) {
  const repo = "/repos/" + repoName, root = await request(repo);
  const enabledFrom = await enabledSince(request, repo);
  const claims = await request(repo + "/git/matching-refs/heads/geefox-community-");
  for (const ref of claims) {
    const digest = claimPattern.exec(ref.ref)?.[1];
    if (!digest || !sha.test(ref.object?.sha)) continue;
    const commit = await request(repo + "/commits/" + ref.object.sha);
    const update = signedUpdateClaim(commit);
    const claim = update ?? claimFrom(commit, digest);
    if (!claim) continue;
    const community = claim.prSource === "community";
    const head = update ? root.owner.login + ":geefox-update-" + update.templateId :
      community ? root.owner.login + ":geefox-review-" + digest : claim.owner + ":geefox-template-" + digest;
    const query = new URLSearchParams({ state: "closed", base: root.default_branch, head });
    for await (const pull of pages(request, repo + "/pulls?" + query)) {
      if (positive(pull.number) && Date.parse(pull.closed_at) >= enabledFrom) yield pull.number;
    }
  }
}

async function* pendingReconciliation(request, repoName) {
  yield* unfinishedClaims(request, repoName);
  const repo = "/repos/" + repoName;
  // GitHub itself can delete a merged update head before the review notification is delivered.
  const recent = Date.now() - 48 * 3600 * 1000;
  for await (const pull of pages(request, repo + "/pulls?state=closed&sort=updated&direction=desc")) {
    if (Date.parse(pull.updated_at) < recent) break;
    if (isUpdateHead(pull.head?.ref)) yield pull.number;
  }
  // Recover closed, unmerged metadata-only updates even after a longer Actions outage.
  const root = await request(repo);
  for (const ref of await request(repo + "/git/matching-refs/heads/geefox-update-")) {
    const head = ref.ref.slice("refs/heads/".length);
    if (!isUpdateHead(head)) continue;
    const query = new URLSearchParams({ state: "closed", head: root.owner.login + ":" + head, base: root.default_branch });
    for await (const pull of pages(request, repo + "/pulls?" + query)) {
      if (pull.head?.sha === ref.object?.sha) yield pull.number;
    }
  }
}

export function eventCandidates(event) {
  const ids = (event.workflow_run?.pull_requests ?? []).map((item) => item.number).filter(positive);
  if (ids.length) return [...new Set(ids)];
  // A fork's notification sometimes lacks pull_requests. This title only nominates a number for full API verification.
  const number = Number(/^GeeFox review event PR ([1-9]\d*)$/.exec(event.workflow_run?.display_title ?? "")?.[1]);
  return positive(number) ? [number] : [];
}

export function matchesEventPull(run, pull, enabledFrom) {
  if (run?.event !== "pull_request" || run.repository?.id !== pull.base?.repo?.id ||
      (pull.state === "closed" && !(Date.parse(pull.closed_at) >= enabledFrom))) return false;
  if (run.pull_requests?.some((item) => item.number === pull.number)) return true;
  // Fork runs can omit the PR list. A display-title candidate must also match GitHub's own head/merge data.
  return (run.head_repository?.id === pull.head?.repo?.id && run.head_branch === pull.head.ref &&
      run.head_sha === pull.head.sha) ||
    (run.head_repository?.id === pull.base.repo.id && sha.test(pull.merge_commit_sha) && run.head_sha === pull.merge_commit_sha);
}

function report(result) {
  const entries = result.refs.map(({ ref, sha }) => ref + " @ " + sha);
  return "- PR #" + result.number + " — " + result.action + " (" + result.reason + ")" + (entries.length ? ": " + entries.join(", ") : "");
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repoPattern.test(repo)) throw new Error("Invalid repository");
  const flag = process.env.DRY_RUN;
  if (flag && !["true", "false"].includes(flag)) throw new Error("DRY_RUN must be true or false");
  const dryRun = flag === "true" || !flag && !process.env.GITHUB_EVENT_NAME;
  const token = process.env.GITHUB_TOKEN;
  if (!token && !dryRun) throw new Error("A repository token is required for cleanup");
  const request = githubAPI(token, { repository: repo, fetchRequest: token ? fetch : (url, options) => {
    if (options.method !== "GET") throw new Error("Anonymous dry-run is read-only");
    const headers = new Headers(options.headers);
    headers.delete("Authorization");
    return fetch(url, { ...options, headers });
  } });
  let ids, notification, enabledFrom;
  if (process.env.PULL_NUMBER) {
    const number = Number(process.env.PULL_NUMBER);
    if (!positive(number)) throw new Error("Invalid PR number");
    ids = [number];
  } else if (process.env.GITHUB_EVENT_NAME === "schedule") {
    ids = pendingReconciliation(request, repo);
  } else {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
    ids = eventCandidates(event);
    notification = event.workflow_run;
    if (ids.length) enabledFrom = await enabledSince(request, "/repos/" + repo);
  }
  const seen = new Set(), failures = [];
  for await (const number of ids) {
    if (seen.has(number)) continue;
    seen.add(number);
    let summary;
    try {
      if (notification && !matchesEventPull(notification, await request("/repos/" + repo + "/pulls/" + number), enabledFrom)) {
        summary = report({ number, action: "kept", reason: "unmatched event or PR completed before automation started", refs: [] });
      } else {
        if (!dryRun) await syncTemplateReview(request, repo, number);
        summary = report(await cleanupReview(request, repo, number, { dryRun, remove: (refs) => deleteFromRepository(repo, refs) }));
      }
    } catch (error) {
      failures.push(number);
      summary = "- PR #" + number + " — verification or leased deletion failed: " + error.message;
    }
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  }
  if (!seen.size) console.log("No eligible template PRs identified.");
  if (failures.length) throw new Error("Retry failed PR numbers: " + failures.join(", "));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
