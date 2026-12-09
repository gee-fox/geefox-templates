import assert from "node:assert/strict";
import { test } from "node:test";
import { syncTemplateReview } from "./sync-template-review.mjs";

const name = "owner/templates", repo = "/repos/" + name;
const digest = "a".repeat(64), claimSha = "b".repeat(40), sourceSha = "c".repeat(40);
const marker = "<!-- geefox-template-result-v1 -->\n";
const actions = { id: 41898282, login: "github-actions[bot]", type: "Bot" };
const author = { id: 59, login: "author", type: "User" };
const app = { id: 777, login: "some-installed-app[bot]", type: "Bot" };
const original = { state: "created", prNumber: 91, prAuthorId: app.id, winnerIssue: 21, reviewState: "open" };
function signed(receipt, user = actions) {
  return { user, body: marker + JSON.stringify(receipt) };
}
function fixture() {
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
    if (path === repo + "/git/ref/heads/geefox-community-" + digest) return { object: { sha: claimSha } };
    if (path === repo + "/git/commits/" + claimSha) return { message: "GeeFox template claim " + digest + "\n\n" + JSON.stringify(claim) };
    if (path === repo + "/issues/21") return issue;
    if (resource === repo + "/issues/21/comments") return comments;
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
