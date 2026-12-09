import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { directory, githubAPI, pages, readBlob } from "./receive-template.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const marker = "<!-- geefox-template-result-v1 -->\n";
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const refPattern = /^geefox-review-([a-f0-9]{64})$/;
const shaPattern = /^[a-f0-9]{40}$/;
const forkPattern = /^([a-z\d][a-z\d-]{0,38})\/[a-z\d_.-]+$/i;
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const json = (str) => { try { return JSON.parse(str); } catch { return null; } };

export function trustedReceipt(comment) {
  if (comment.user?.id !== 41898282 || comment.user.login !== "github-actions[bot]" ||
      typeof comment.body !== "string" || !comment.body.startsWith(marker)) return null;
  return json(comment.body.slice(marker.length));
}

export function isOriginalReviewReceipt(receipt, number, prAuthorId, issueNumber) {
  return receipt?.source == null && receipt?.state === "created" && receipt.prNumber === number &&
    receipt.prAuthorId === prAuthorId && positive(issueNumber) && receipt.winnerIssue === issueNumber;
}

async function optional(request, path) {
  try { return await request(path); }
  catch (error) { if (error.status !== 404) throw error; return null; }
}

function claimFor(message, digest) {
  const prefix = "GeeFox template claim " + digest + "\n\n";
  const claim = message?.startsWith(prefix) && json(message.slice(prefix.length));
  const forkOwner = forkPattern.exec(claim?.fork)?.[1];
  return positive(claim?.winnerIssue) && claim.prSource === "community" && same(claim.owner, forkOwner) &&
    shaPattern.test(claim.commit) ? claim : null;
}

const isUserIssue = (issue, number) => issue?.number === number && !issue.pull_request &&
  issue.user?.type === "User" && positive(issue.user.id);

async function historicalOwner(request, repo, pull, digest) {
  const issuePath = repo + "/issues/";
  const original = (receipt, number) => isOriginalReviewReceipt(receipt, pull.number, pull.user.id, number) &&
    (receipt.fingerprint === undefined || receipt.fingerprint === digest);
  const head = await optional(request, repo + "/git/commits/" + pull.head.sha);
  let hint = claimFor(head?.message, digest);
  if (!hint) {
    for await (const item of pages(request, repo + "/pulls/" + pull.number + "/commits")) {
      hint = claimFor(item.commit?.message, digest);
      if (hint) break;
    }
  }
  if (hint) {
    const issue = await optional(request, issuePath + hint.winnerIssue);
    if (isUserIssue(issue, hint.winnerIssue)) {
      for await (const comment of pages(request, issuePath + issue.number + "/comments")) {
        if (original(trustedReceipt(comment), issue.number)) return issue;
      }
    }
  }
  // A force-push can also remove the original PR commit. Verify the bot's receipt belongs to its own issue thread.
  const query = new URLSearchParams({ sort: "created", direction: "desc" });
  const openedAt = Date.parse(pull.created_at);
  if (Number.isFinite(openedAt)) query.set("since", new Date(openedAt - 1000).toISOString());
  for await (const comment of pages(request, repo + "/issues/comments?" + query)) {
    const receipt = trustedReceipt(comment);
    const number = receipt?.winnerIssue;
    if (!original(receipt, number) || comment.issue_url !== "https://api.github.com" + issuePath + number) continue;
    const issue = await optional(request, issuePath + number);
    if (isUserIssue(issue, number)) return issue;
  }
}

async function validateHead(request, repo, claimSha, headSha, digest) {
  if (claimSha === headSha) return true; // The receiver validated these bytes before making the claim.
  const commit = await request(repo + "/git/commits/" + headSha);
  const files = await directory(request, repo, commit.tree.sha, ["templates", "template-" + digest]);
  const flow = files.find((file) => file.path === "workflow.gflow.json");
  if (!flow || flow.mode !== "100644" || flow.type !== "blob" || flow.size > 2 * 1024 * 1024) return false;
  const data = json((await readBlob(request, repo, flow, 2 * 1024 * 1024)).toString("utf8"));
  return data?.version === "1.0" && Array.isArray(data.nodes) && Array.isArray(data.edges) &&
    workflowFingerprint(data) === digest;
}

export async function syncTemplateReview(request, repoName, number, wait = sleep) {
  const repo = "/repos/" + repoName;
  const root = await request(repo);
  const pullPath = repo + "/pulls/" + number;
  const first = await request(pullPath);
  const digest = refPattern.exec(first.head?.ref ?? "")?.[1];
  const matchesPull = (pull) => positive(root.id) && pull.number === number && pull.user?.type === "Bot" &&
    positive(pull.user.id) && pull.user.id === first.user.id && pull.base?.repo?.id === root.id &&
    pull.head?.repo?.id === root.id && pull.base.ref === root.default_branch &&
    pull.head.ref === first.head.ref && shaPattern.test(pull.head.sha);
  if (!digest || !matchesPull(first) || first.user.id === 41898282) return;

  const ref = await optional(request, repo + "/git/ref/heads/geefox-community-" + digest);
  const claimSha = ref?.object?.sha;
  let issue;
  if (ref) {
    if (!shaPattern.test(claimSha)) return;
    const claim = claimFor((await request(repo + "/git/commits/" + claimSha)).message, digest);
    if (!claim) return;
    issue = await request(repo + "/issues/" + claim.winnerIssue);
    const submission = json(issue.body);
    if (!isUserIssue(issue, claim.winnerIssue) || !same(issue.user.login, claim.owner) ||
        issue.title !== "GeeFox template submission: " + digest || submission?.protocol !== "geefox-template-submission-v1" ||
        submission.fingerprint !== digest || !same(submission.fork, claim.fork) || submission.commit !== claim.commit) return;
  } else {
    issue = await historicalOwner(request, repo, first, digest);
    if (!issue) return;
  }
  const issuePath = repo + "/issues/" + issue.number;

  // A reviewer can close a PR before its creation receipt has reached the original issue.
  let ownerReceipt;
  let latestReceipt;
  let seenAt = Date.parse(issue.updated_at) || 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    for await (const comment of pages(request, issuePath + "/comments")) {
      seenAt = Math.max(seenAt, Date.parse(comment.updated_at ?? comment.created_at) || 0);
      const receipt = trustedReceipt(comment);
      if (!receipt) continue;
      latestReceipt = receipt;
      if (isOriginalReviewReceipt(receipt, number, first.user.id, issue.number) &&
          (receipt.fingerprint === undefined || receipt.fingerprint === digest)) ownerReceipt = receipt;
    }
    if (ownerReceipt) break;
    if (latestReceipt?.source !== "review-sync" && latestReceipt?.state === "created" &&
        (latestReceipt.prNumber !== number || latestReceipt.prAuthorId !== first.user.id || latestReceipt.winnerIssue !== issue.number)) return;
    if (attempt === 11) {
      if (latestReceipt) return;
      throw new Error("Original submission receipt is not available yet. Rerun after the submission workflow completes.");
    }
    await wait(5000);
  }

  // The desktop's issue cursor has one-second precision. Make a fast transition visible on the next refresh.
  if (Date.now() - seenAt < 1000) await wait(1100);
  const current = await request(pullPath);
  if (!matchesPull(current)) return;
  const reviewState = current.merged_at ? "merged" : current.state === "closed" ? "closed" : current.state === "open" ? "open" : null;
  if (!reviewState || (latestReceipt?.state === "created" && latestReceipt.prNumber === number &&
      latestReceipt.prAuthorId === current.user.id && latestReceipt.winnerIssue === issue.number &&
      latestReceipt.reviewState === reviewState)) return;
  const attestedSha = shaPattern.test(ownerReceipt.claimSha) ? ownerReceipt.claimSha : claimSha;
  if (!await validateHead(request, repo, attestedSha, current.head.sha, digest)) return;

  // Old desktops interpret "published"/"closed" as somebody else's earlier submission.
  // Keeping "created" makes them fetch this PR's live status when the issue changes.
  const receipt = {
    state: "created", prNumber: number, url: "https://github.com/" + repoName + "/pull/" + number,
    winnerIssue: issue.number, prAuthorId: current.user.id, reviewState, source: "review-sync",
  };
  await request(issuePath + "/comments", "POST", { body: marker + JSON.stringify(receipt) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const number = Number(process.env.PULL_NUMBER);
  const repo = process.env.GITHUB_REPOSITORY;
  if (!positive(number) || !forkPattern.test(repo)) throw new Error("Invalid repository or pull number");
  await syncTemplateReview(githubAPI(process.env.GITHUB_TOKEN), repo, number);
}
