import { pathToFileURL } from "node:url";
import { directory, githubAPI, matchingOpenPR, pages, publishedTemplate, readBlob } from "./receive-template.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const workflowFile = /^templates\/([a-z\d][a-z\d_-]{0,95})\/workflow\.gflow\.json$/i;
const templateFile = /^templates\/([a-z\d][a-z\d_-]{0,95})\/(?:manifest\.json|workflow\.gflow\.json|README\.md|icon\.(?:png|webp))$/i;
const marker = "<!-- geefox-manual-template-duplicates:v1 -->";

async function candidateFingerprint(request, headRepo, treeSha, id, file) {
  try {
    const entries = await directory(request, headRepo, treeSha, ["templates", id]);
    const blob = entries.find((entry) => entry.path === "workflow.gflow.json" && entry.sha === file.sha);
    if (!blob) return null;
    const workflow = JSON.parse((await readBlob(request, headRepo, blob, 2 * 1024 * 1024)).toString("utf8"));
    return workflow?.version === "1.0" && Array.isArray(workflow.nodes) && Array.isArray(workflow.edges)
      ? workflowFingerprint(workflow) : null;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "invalid_submission") return null;
    throw error;
  }
}

export async function reviewManualPR(request, repoName, number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid pull request number");
  const repo = "/repos/" + repoName;
  const pullPath = repo + "/pulls/" + number;
  const pull = await request(pullPath);
  if (pull.state !== "open" || !pull.head?.repo || pull.base.ref !== "main") return;
  const headRepo = "/repos/" + pull.head.repo.full_name;
  const files = [];
  for await (const file of pages(request, pullPath + "/files")) files.push(file);
  const candidates = files.filter((file) => file.status !== "removed" && workflowFile.test(file.filename));
  if (!candidates.length) return;

  const head = await request(headRepo + "/git/commits/" + pull.head.sha);
  const base = await request(repo + "/commits/main");
  const removed = new Set();
  for (const file of files) {
    const previous = file.status === "removed" ? file.filename : file.previous_filename;
    const id = previous && workflowFile.exec(previous)?.[1];
    if (id) removed.add(id);
  }
  const duplicates = new Map();
  const withinPull = new Map();
  for (const file of candidates) {
    const [, id] = workflowFile.exec(file.filename);
    const fingerprint = await candidateFingerprint(request, headRepo, head.tree.sha, id, file);
    if (!fingerprint) continue;
    const exclude = new Set(removed);
    if (file.status === "modified") exclude.add(id);
    const published = await publishedTemplate(request, repoName, { default_branch: "main" }, base.commit.tree.sha, fingerprint, exclude);
    if (published) {
      duplicates.set(id, published.prNumber ? `[已上架模板的 PR #${published.prNumber}](${published.url})` : `[已上架模板](${published.url})`);
      continue;
    }
    const older = await matchingOpenPR(request, repoName, "main", fingerprint, number);
    if (older) duplicates.set(id, `[已有 PR #${older.number}](https://github.com/${repoName}/pull/${older.number})`);
    else if (withinPull.has(fingerprint)) duplicates.set(id, `本次投稿中的 \`${withinPull.get(fingerprint)}\``);
    else withinPull.set(fingerprint, id);
  }
  if (!duplicates.size) return;

  const onlyDuplicates = files.length === pull.changed_files && files.every((file) =>
    file.status === "added" && duplicates.has(templateFile.exec(file.filename)?.[1]));
  const body = [marker, `提交 \`${pull.head.sha.slice(0, 8)}\` 包含已提交过的流程模板。`, "",
    ...Array.from(duplicates, ([id, match]) => `- \`${id}\` 对应 ${match}`), "",
    onlyDuplicates ? "重复分享已拒绝。" : "请移除重复的模板文件，并保留其余变更供审核。"].join("\n");
  const stillCurrent = async () => {
    const latest = await request(pullPath);
    return latest.state === "open" && latest.head.sha === pull.head.sha;
  };
  const issue = repo + "/issues/" + number;
  let notice;
  for await (const comment of pages(request, issue + "/comments")) {
    if (comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(marker)) {
      notice = comment;
      break;
    }
  }
  if (!await stillCurrent()) return;
  if (!notice) await request(issue + "/comments", "POST", { body });
  else if (notice.body !== body) await request(repo + "/issues/comments/" + notice.id, "PATCH", { body });
  if (onlyDuplicates && await stillCurrent()) await request(pullPath, "PATCH", { state: "closed" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reviewManualPR(githubAPI(process.env.GITHUB_TOKEN), process.env.GITHUB_REPOSITORY, Number(process.env.PULL_NUMBER));
}
