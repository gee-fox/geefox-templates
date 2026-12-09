import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { directory, githubAPI, pages } from "./receive-template.mjs";
import { resolveTemplateOwner, signedActionsClaim } from "./template-owners.mjs";
import { pendingTemplateUpdate } from "./template-updates.mjs";

const sha = /^[0-9a-f]{40}$/;
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 5 * 1024 * 1024 }).trim();
const treeAt = (rev, dir) => {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", rev + ":" + dir], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
};

export function verifyRevision(before, after) {
  const a = version.exec(before.version), b = version.exec(after.version);
  if (!a || !b) throw new Error("Template versions must use major.minor.patch.");
  const delta = b.slice(1).map((n, i) => BigInt(n) - BigInt(a[i + 1])).find((d) => d !== 0n);
  if (delta === undefined || delta < 0n) throw new Error("Increase the template version before submitting an update.");
  if (before.id !== after.id || before.ownerId !== after.ownerId) throw new Error("A template update must retain its identity.");
}

export async function authorizedUpdate(request, repoName, root, pull, change, ownerId) {
  if (!ownerId || pull.base.repo?.id !== root.id || pull.base.ref !== root.default_branch) return false;
  if (pull.user?.type === "User") return pull.user.id === ownerId;
  const { id, beforeTree, afterTree } = change;
  if (pull.user?.type !== "Bot" || pull.head?.repo?.id !== root.id || pull.head.ref !== "geefox-update-" + id) return false;
  const repo = "/repos/" + repoName;
  for await (const commit of pages(request, repo + "/pulls/" + pull.number + "/commits")) {
    const claim = signedActionsClaim(commit, "GeeFox template update " + id + "\n\n");
    if (!claim || claim.templateId !== id || claim.ownerId !== ownerId || claim.baseTree !== beforeTree ||
        !Number.isSafeInteger(claim.winnerIssue) || claim.winnerIssue <= 0 || !sha.test(claim.commit)) continue;
    const issue = await request(repo + "/issues/" + claim.winnerIssue);
    if (issue.pull_request || issue.number !== claim.winnerIssue || issue.user?.type !== "User" || issue.user.id !== ownerId ||
        issue.title !== "GeeFox template update: " + id) continue;
    let input;
    try { input = JSON.parse(issue.body); } catch { continue; }
    if (input?.protocol !== "geefox-template-update-v1" || input.templateId !== id || input.baseTree !== beforeTree ||
        input.fingerprint !== claim.fingerprint || input.fork !== claim.fork || input.commit !== claim.commit) continue;
    const directories = await directory(request, repo, commit.commit.tree.sha, ["templates"]);
    if (directories.some((dir) => dir.path === id && dir.mode === "040000" && dir.sha === afterTree)) return true;
  }
  return false;
}

async function check(candidate, base, number, repoName) {
  if (!sha.test(candidate) || !sha.test(base) || !Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid PR revision");
  const paths = git("diff", "--no-renames", "--name-only", "-z", base, candidate).split("\0").filter(Boolean);
  const ids = new Set(paths.map((p) => /^templates\/([a-z0-9][a-z0-9_-]{0,95})\//i.exec(p)?.[1]).filter(Boolean));
  const changes = [];
  for (const id of ids) {
    const dir = "templates/" + id, beforeTree = treeAt(base, dir), afterTree = treeAt(candidate, dir);
    if (!beforeTree || !afterTree) continue; // Creation and removal use the existing contribution and moderation processes.
    const before = JSON.parse(git("show", base + ":" + dir + "/manifest.json"));
    const after = JSON.parse(git("show", candidate + ":" + dir + "/manifest.json"));
    verifyRevision(before, after);
    changes.push({ id, beforeTree, afterTree, before, after });
  }
  if (!changes.length && !process.env.PULL_HEAD?.startsWith("geefox-update-")) return;
  const request = githubAPI(process.env.GITHUB_TOKEN, { repository: repoName });
  const repo = "/repos/" + repoName;
  const [root, pull] = await Promise.all([request(repo), request(repo + "/pulls/" + number)]);
  if (pull.user?.type === "Bot" && (changes.length !== 1 || paths.some((path) => !path.startsWith("templates/" + changes[0].id + "/"))))
    throw new Error("Automated template updates must affect only the selected template.");
  for (const change of changes) {
    const owner = await resolveTemplateOwner(request, repoName, root, change.id, base);
    if (!await authorizedUpdate(request, repoName, root, pull, change, owner)) throw new Error("Could not verify the author's update of " + change.id);
    const earlier = await pendingTemplateUpdate(request, repoName, root, change.id, owner, pull.number);
    if (earlier) throw new Error("An earlier update is still open: https://github.com/" + repoName + "/pull/" + earlier.number);
    if (change.before.author !== change.after.author) {
      if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(change.after.author)) throw new Error("Invalid update author.");
      const user = await request("/users/" + change.after.author);
      if (user.id !== owner) throw new Error("Invalid update author.");
    }
    console.log("Verified author and version for " + change.id + " at " + change.after.version);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await check(process.argv[2], process.argv[3], Number(process.env.PULL_NUMBER), process.env.GITHUB_REPOSITORY);
