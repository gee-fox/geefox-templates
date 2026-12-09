import assert from "node:assert/strict";
import { test } from "node:test";
import { syncTemplateReview } from "./sync-template-review.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const name = "owner/templates", repo = "/repos/" + name;
const workflow = { version: "1.0", nodes: [{ id: "first" }], edges: [] };
const digest = workflowFingerprint(workflow), claimSha = "b".repeat(40), sourceSha = "c".repeat(40);
const marker = "<!-- geefox-template-result-v1 -->\n";
const actions = { id: 41898282, login: "github-actions[bot]", type: "Bot" };
const author = { id: 59, login: "author", type: "User" };
const app = { id: 777, login: "some-installed-app[bot]", type: "Bot" };
const original = { state: "created", prNumber: 91, prAuthorId: app.id, winnerIssue: 21, reviewState: "open" };
function signed(receipt, user = actions) {
  return { user, body: marker + JSON.stringify(receipt) };
}
function fixture(options = {}) {
  const claim = { owner: author.login, fork: "author/templates", commit: sourceSha, winnerIssue: 21, prSource: "community" };
  const pull = { number: 91, user: app, state: "closed", merged_at: "2026-12-09T01:00:00Z",
    head: { repo: { id: 8 }, ref: "geefox-review-" + digest, sha: claimSha }, base: { ref: "main", repo: { id: 8 } } };
  const issue = { number: 21, user: author, title: "GeeFox template submission: " + digest,
    body: JSON.stringify({ protocol: "geefox-template-submission-v1", fingerprint: digest, fork: claim.fork, commit: sourceSha }) };
  const comments = [signed(original)];
  const writes = [];
  const paths = [];
  async function request(path, method = "GET", body) {
    const resource = path.split("?")[0];
    paths.push(resource);
    if (method === "POST") {
      assert.equal(resource, repo + "/issues/21/comments");
      writes.push(JSON.parse(body.body.slice(marker.length)));
      comments.push({ user: actions, body: body.body });
      return {};
    }
    if (path === repo) return { id: 8, default_branch: "main" };
    if (path === repo + "/pulls/91") return structuredClone(pull);
    const message = "GeeFox template claim " + digest + "\n\n" + JSON.stringify(claim);
    if (path === repo + "/git/ref/heads/geefox-community-" + digest) {
      if (options.cleaned) throw Object.assign(new Error("deleted"), { status: 404 });
      return { object: { sha: claimSha } };
    }
    if (path === repo + "/git/commits/" + claimSha) return { message, tree: { sha: "root" } };
    if (path.startsWith(repo + "/git/commits/")) return { message: "updated review", tree: { sha: "root" } };
    if (resource === repo + "/pulls/91/commits") return options.rebased ? [] : [{ commit: { message } }];
    if (resource === repo + "/issues/comments") return options.allComments ?? comments.map(c =>
      ({ ...c, issue_url: "https://api.github.com" + repo + "/issues/21" }));
    if (path === repo + "/issues/21") return issue;
    if (resource === repo + "/issues/21/comments") return comments;
    if (path === repo + "/git/trees/root") return { tree: [{ mode: "040000", type: "tree", path: "templates", sha: "templates" }] };
    if (path === repo + "/git/trees/templates") return { tree: [{ mode: "040000", type: "tree", path: "template-" + digest, sha: "directory" }] };
    const contents = Buffer.from(JSON.stringify(options.workflow ?? workflow));
    if (path === repo + "/git/trees/directory") return { tree: [{ mode: "100644", type: "blob", path: "workflow.gflow.json", sha: "blob", size: contents.length }] };
    if (path === repo + "/git/blobs/blob") return { encoding: "base64", size: contents.length, content: contents.toString("base64") };
    throw new Error("Unexpected request " + path);
  }
  const run = (wait = async () => {}) => syncTemplateReview(request, name, 91, wait);
  return { claim, pull, issue, comments, paths, writes, run };
}

test("reports merge once and keeps the creator receipt compatible with existing desktops", async () => {
  const f = fixture();
  await f.run();
  await f.run();
  assert.deepEqual(f.writes.map(({state, reviewState, prNumber}) => [state, reviewState, prNumber]), [["created","merged",91]]);
});

test("reopening then closing sends one update per transition", async () => {
  const f = fixture();
  f.pull.merged_at = null;
  await f.run();
  f.pull.state = "open";
  await f.run();
  await f.run();
  f.pull.state = "closed";
  await f.run();
  assert.deepEqual(f.writes.map((receipt) => receipt.reviewState), ["closed","open","closed"]);
});

test("a late creation receipt and a stale event use the current PR state", async () => {
  const f = fixture();
  f.comments.length = 0;
  await f.run(async () => {
    f.comments.push(signed(original));
    f.pull.state = "open";
    f.pull.merged_at = null;
  });
  assert.deepEqual(f.writes, []);
});

test("a forged receipt, a different PR, a different app, and a previous status notification cannot establish ownership", async () => {
  for (const comment of [
    signed(original, { id: 22, login: "github-actions[bot]" }),
    signed({ ...original, prNumber: 92 }), signed({ ...original, prAuthorId: 888 }),
    signed({ ...original, winnerIssue: 33 }), signed({ ...original, source: "review-sync" }),
  ]) {
    const f = fixture();
    f.comments.splice(0, 1, comment);
    try { await f.run(); }
    catch (error) { assert.match(error.message, /not available yet/); }
    assert.deepEqual(f.writes, []);
  }
});

test("validates the repository, head digest, owner and source commit, and ignores links in edited PR bodies", async () => {
  for (const change of [
    (f) => { f.pull.base.repo.id = 4; }, (f) => { f.pull.head.repo.id = 4; },
    (f) => { f.pull.head.ref = "unrelated"; }, (f) => { f.issue.user = { ...author, login: "other" }; },
    (f) => { f.issue.body = f.issue.body.replace(sourceSha, "d".repeat(40)); },
  ]) {
    const f = fixture();
    change(f);
    await f.run();
    assert.deepEqual(f.writes, []);
  }
  const f = fixture();
  f.pull.body = "GeeFox template submission #666";
  await f.run();
  assert.equal(f.writes.length, 1);
  assert.equal(f.paths.some((path) => path.includes("666")), false);
});

test("after claim cleanup, old app receipts resync repeated reopen/close events using the PR contents", async () => {
  for (const head of [claimSha, "d".repeat(40)]) {
    const f = fixture({ cleaned: true });
    f.pull.head.sha = head;
    f.issue.body = "edited to refer to #999";
    f.pull.body = "GeeFox template submission #999";
    f.pull.merged_at = null;
    await f.run();
    f.pull.state = "open";
    await f.run();
    f.pull.state = "closed";
    await f.run();
    await f.run();
    assert.deepEqual(f.writes.map(r => [r.winnerIssue, r.state, r.reviewState]), [
      [21, "created", "closed"], [21, "created", "open"], [21, "created", "closed"],
    ]);
    assert.ok(f.paths.includes(repo + "/git/blobs/blob"));
    assert.ok(!f.paths.includes(repo + "/issues/comments"));
  }
});

test("a creation receipt attesting the exact initial head avoids rehashing after cleanup", async () => {
  const f = fixture({ cleaned: true });
  f.comments[0] = signed({ ...original, claimSha, fingerprint: digest });
  await f.run();
  assert.equal(f.writes[0].reviewState, "merged");
  assert.ok(!f.paths.includes(repo + "/git/blobs/blob"));
});

test("when a force-push removes the claim commit, lookup binds the original receipt to the GitHub issue thread", async () => {
  const f = fixture({ cleaned: true, rebased: true });
  f.pull.head.sha = "d".repeat(40);
  await f.run();
  assert.equal(f.writes[0].winnerIssue, 21);
  assert.ok(f.paths.includes(repo + "/issues/comments"));
  for (const row of [
    { ...signed(original), issue_url: "https://api.github.com" + repo + "/issues/22" },
    { ...signed(original, author), issue_url: "https://api.github.com" + repo + "/issues/21" },
    { ...signed({ ...original, source: "review-sync" }), issue_url: "https://api.github.com" + repo + "/issues/21" },
    { ...signed({ ...original, prAuthorId: 19 }), issue_url: "https://api.github.com" + repo + "/issues/21" },
    { ...signed({ ...original, fingerprint: "1".repeat(64) }), issue_url: "https://api.github.com" + repo + "/issues/21" },
  ]) {
    const bad = fixture({ cleaned: true, rebased: true, allComments: [row] });
    bad.pull.head.sha = "d".repeat(40);
    await bad.run();
    assert.deepEqual(bad.writes, []);
  }
});

test("a claim-looking commit on a replaced branch cannot vouch for changed workflow contents", async () => {
  const f = fixture({ cleaned: true, workflow: { ...workflow, nodes: [] } });
  await f.run();
  assert.deepEqual(f.writes, []);
});
