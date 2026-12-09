import assert from "node:assert/strict";
import test from "node:test";
import { authorizedUpdate, verifyRevision } from "./check-template-updates.mjs";
import { resolveTemplateOwner } from "./template-owners.mjs";

const base = "a".repeat(40), content = "b".repeat(40), source = "c".repeat(40);
const digest = "d".repeat(64), id = "template-" + digest;
const name = "org/templates", root = { id: 10, default_branch: "main" };
const author = { id: 125, login: "renamed-author", type: "User" };
const bot = { id: 31, login: "reviews[bot]", type: "Bot" };
const actions = { id: 41898282, login: "github-actions[bot]" };
const claim = { templateId: id, winnerIssue: 7, ownerId: author.id, owner: "original-login", fork: "original-login/templates",
  prSource: "community", baseTree: base, commit: source, fingerprint: digest };
const pull = { number: 8, merged_at: "2026-12-09T10:00:00Z", base: { repo: root, ref: "main" },
  user: bot, head: { repo: root, ref: "geefox-review-" + digest } };
function mock(p, update = false) {
  const prefix = update ? "GeeFox template update " + id : "GeeFox template claim " + digest;
  const issue = { number: 7, user: author, title: "GeeFox template update: " + id,
    body: JSON.stringify({ ...claim, protocol: "geefox-template-update-v1" }) };
  const entries = new Map(Object.entries({
    "/commits": [{ sha: base }], ["/commits/" + base + "/pulls"]: [p],
    "/pulls/8/files": [{ filename: "templates/" + id + "/manifest.json", status: "added" }],
    "/pulls/8/commits": [{ author: actions, committer: { login: "web-flow" }, commit: { verification: { verified: true },
      message: prefix + "\n\n" + JSON.stringify(claim), tree: { sha: "root" } } }],
    "/git/trees/root": { tree: [{ path: "templates", type: "tree", mode: "040000", sha: "templates" }] },
    "/git/trees/templates": { tree: [{ path: id, type: "tree", mode: "040000", sha: content }] },
    "/issues/7": issue, "/issues/7/comments": [{ user: actions, body: "<!-- geefox-template-result-v1 -->\n" +
      JSON.stringify({ state: "created", winnerIssue: 7, prAuthorId: bot.id, prNumber: 8 }) }],
  }));
  const request = async (path) => {
    const key = path.slice(("/repos/" + name).length).split("?")[0];
    assert.ok(entries.has(key), key);
    return entries.get(key);
  };
  return { request, entries };
}
test("first merged PR identifies a human contributor or a bot's original issue creator, including after a rename", async () => {
  assert.equal(await resolveTemplateOwner(mock({ ...pull, user: author }).request, name, root, id), author.id);
  const { request, entries } = mock(pull);
  assert.equal(await resolveTemplateOwner(request, name, root, id), author.id);
  entries.get("/issues/7/comments")[0].user = author;
  assert.equal(await resolveTemplateOwner(request, name, root, id), null);
});
test("an update requires the original author or an attested snapshot of the exact target tree", async () => {
  const p = { ...pull, head: { repo: root, ref: "geefox-update-" + id } };
  const change = { id, beforeTree: base, afterTree: content };
  const { request, entries } = mock(p, true);
  assert.equal(await authorizedUpdate(request, name, root, { ...p, user: author }, change, author.id), true);
  assert.equal(await authorizedUpdate(request, name, root, { ...p, user: { ...author, id: 55 } }, change, author.id), false);
  assert.equal(await authorizedUpdate(request, name, root, p, change, author.id), true);
  assert.equal(await authorizedUpdate(request, name, root, p, { ...change, beforeTree: source }, author.id), false);
  assert.equal(await authorizedUpdate(request, name, root, p, { ...change, afterTree: source }, author.id), false);
  entries.get("/pulls/8/commits")[0].commit.verification.verified = false;
  assert.equal(await authorizedUpdate(request, name, root, p, change, author.id), false);
});
test("metadata-only and workflow updates must advance the same template version", () => {
  const before = { id, version: "1.0.9" };
  assert.doesNotThrow(() => verifyRevision(before, { ...before, version: "1.0.10" }));
  assert.throws(() => verifyRevision(before, before));
  assert.throws(() => verifyRevision(before, { id: "another", version: "1.0.10" }));
  assert.throws(() => verifyRevision(before, { ...before, version: "0.0.10" }));
});
