import { pages } from "./receive-template.mjs";

const positive = (value) => Number.isSafeInteger(value) && value > 0;
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const receiptMarker = "<!-- geefox-template-result-v1 -->\n";
export const isActions = (user) => user?.id === 41898282 && user.login === "github-actions[bot]";
export function signedActionsClaim(commit, prefix) {
  if (!isActions(commit.author) || commit.commit?.verification?.verified !== true ||
      !(isActions(commit.committer) || commit.committer?.login === "web-flow") || !commit.commit.message.startsWith(prefix)) return null;
  try { return JSON.parse(commit.commit.message.slice(prefix.length)); } catch { return null; }
}

async function firstContributor(request, repo, root, id, pull) {
  if (!pull.merged_at || pull.base?.repo?.id !== root.id || pull.base.ref !== root.default_branch) return null;
  let added = false;
  for await (const file of pages(request, repo + "/pulls/" + pull.number + "/files")) {
    if (file.filename === "templates/" + id + "/manifest.json" && file.status === "added") { added = true; break; }
  }
  if (!added) return null;
  // For direct contributions GitHub records the account that opened the original merged PR.
  if (pull.user?.type === "User" && positive(pull.user.id)) return pull.user.id;
  if (pull.user?.type !== "Bot" || pull.head?.repo?.id !== root.id || !/^template-[a-f0-9]{64}$/.test(id)) return null;
  const digest = id.slice("template-".length);
  if (pull.head.ref !== "geefox-review-" + digest) return null;
  for await (const commit of pages(request, repo + "/pulls/" + pull.number + "/commits")) {
    const claim = signedActionsClaim(commit, "GeeFox template claim " + digest + "\n\n");
    if (claim?.prSource !== "community" || !positive(claim.winnerIssue) || !same(claim.fork?.split("/")[0], claim.owner)) continue;
    const issuePath = repo + "/issues/" + claim.winnerIssue;
    const issue = await request(issuePath);
    if (issue.pull_request || issue.number !== claim.winnerIssue || issue.user?.type !== "User" || !positive(issue.user.id)) continue;
    // The immutable claim designates this issue. Both the issue creator's numeric ID and
    // the bot receipt survive account renames and edits to PR or issue descriptions.
    for await (const comment of pages(request, issuePath + "/comments")) {
      if (!isActions(comment.user) || !comment.body?.startsWith(receiptMarker)) continue;
      let receipt;
      try { receipt = JSON.parse(comment.body.slice(receiptMarker.length)); } catch { continue; }
      if (receipt?.state === "created" && !receipt.source && receipt.prNumber === pull.number &&
          (isActions(pull.user) || receipt.winnerIssue === issue.number && receipt.prAuthorId === pull.user.id)) return issue.user.id;
    }
  }
  return null;
}

export async function resolveTemplateOwner(request, repoName, root, id, mainSha = root.default_branch, firstPublicationSha) {
  if (!/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id)) return null;
  const repo = "/repos/" + repoName;
  let first = firstPublicationSha;
  if (!first) {
    const query = new URLSearchParams({ sha: mainSha, path: "templates/" + id + "/manifest.json" });
    for await (const entry of pages(request, repo + "/commits?" + query)) first = entry.sha;
  }
  if (!first || !/^[a-f0-9]{40}$/.test(first)) return null;
  for await (const pull of pages(request, repo + "/commits/" + first + "/pulls")) {
    const owner = await firstContributor(request, repo, root, id, pull);
    if (owner) return owner;
  }
  return null;
}
