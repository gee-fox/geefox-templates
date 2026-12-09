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

function trustedReceipt(comment) {
  if (comment.user?.id !== 41898282 || comment.user.login !== "github-actions[bot]" ||
      !comment.body?.startsWith(marker)) return null;
  return json(comment.body.slice(marker.length));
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

  const ref = await request(repo + "/git/ref/heads/geefox-community-" + digest);
  if (!shaPattern.test(ref.object?.sha)) return;
  const claimSha = ref.object.sha;
  const commit = await request(repo + "/git/commits/" + claimSha);
  const prefix = "GeeFox template claim " + digest + "\n\n";
  if (!commit.message?.startsWith(prefix)) return;
  const claim = json(commit.message.slice(prefix.length));
  const forkOwner = forkPattern.exec(claim?.fork)?.[1];
  if (!positive(claim?.winnerIssue) || claim.prSource !== "community" || !same(claim.owner, forkOwner) ||
      !shaPattern.test(claim.commit)) return;
  // Only the immutable upstream claim selects an issue. PR bodies and event text are editable.
  const issuePath = repo + "/issues/" + claim.winnerIssue;
  const issue = await request(issuePath);
  const submission = json(issue.body);
  if (issue.number !== claim.winnerIssue || issue.pull_request || issue.user?.type !== "User" || !positive(issue.user.id) ||
      !same(issue.user.login, claim.owner) || issue.title !== "GeeFox template submission: " + digest ||
      submission?.protocol !== "geefox-template-submission-v1" || submission.fingerprint !== digest ||
      !same(submission.fork, claim.fork) || submission.commit !== claim.commit) return;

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
      if (receipt.source !== "review-sync" && receipt.state === "created" && receipt.prNumber === number && receipt.prAuthorId === first.user.id &&
          receipt.winnerIssue === issue.number) ownerReceipt = receipt;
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
  if (!matchesPull(current) || !await validateHead(request, repo, claimSha, current.head.sha, digest)) return;
  const reviewState = current.merged_at ? "merged" : current.state === "closed" ? "closed" : current.state === "open" ? "open" : null;
  if (!reviewState || (latestReceipt?.state === "created" && latestReceipt.prNumber === number &&
      latestReceipt.prAuthorId === current.user.id && latestReceipt.winnerIssue === issue.number &&
      latestReceipt.reviewState === reviewState)) return;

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
