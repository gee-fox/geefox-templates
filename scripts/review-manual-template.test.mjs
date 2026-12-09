import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewManualPR } from "./review-manual-template.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const repository = "gee-fox/geefox-templates";
const upstream = "/repos/" + repository;
const fork = "/repos/author/fork";
const pullPath = upstream + "/pulls/20";
const earlierHead = "a".repeat(40);
const head = "b".repeat(40);
const workflow = { version: "1.0", nodes: [{ id: "a", slug: "a", config: {} }], edges: [] };
const digest = workflowFingerprint(workflow);
const contents = Buffer.from(JSON.stringify(workflow));
const workflowFile = { status: "added", filename: "templates/foo/workflow.gflow.json", sha: "blob" };
const tree = (path, sha) => ({ type: "tree", mode: "040000", path, sha });

async function review({ mixed, published, moved, existingNotice, unique } = {}) {
  const writes = [];
  const changes = [{ status: "added", filename: "templates/foo/README.md" }, workflowFile];
  if (mixed) changes.push({ status: "modified", filename: "README.md" });
  const pull = {
    number: 20,
    state: "open",
    changed_files: changes.length,
    head: { sha: head, repo: { full_name: "author/fork" } },
    base: { ref: "main" },
  };
  const earlierPull = { ...pull, number: 7, head: { ...pull.head, sha: earlierHead } };
  const mergedPull = { number: 4, merged_at: "2026-01-01", base: { ref: "main", repo: { full_name: repository } } };
  const blob = { type: "blob", mode: "100644", path: "workflow.gflow.json", sha: "blob", size: contents.length };
  const responses = new Map([
    [pullPath + "/files", changes],
    [upstream + "/pulls", unique ? [pull] : [earlierPull, pull]],
    [upstream + "/pulls/7/files", [workflowFile]],
    [upstream + "/issues/20/comments", existingNotice ? [
      { id: 42, user: { login: "github-actions[bot]" }, body: existingNotice },
    ] : []],
    [upstream + "/commits/main", { commit: { tree: { sha: "base" } } }],
    [upstream + "/git/trees/base", { tree: [tree("templates", "templates")] }],
    [upstream + "/git/trees/templates", { tree: published ? [tree("template-" + digest, "content")] : [] }],
    [upstream + "/git/trees/content", { tree: [blob] }],
    [upstream + "/git/blobs/blob", { size: contents.length, encoding: "base64", content: contents.toString("base64") }],
    [upstream + "/commits", [{ sha: earlierHead }]],
    [upstream + "/commits/" + earlierHead + "/pulls", [mergedPull]],
    [fork + "/git/commits/" + head, { tree: { sha: "root" } }],
    [fork + "/git/commits/" + earlierHead, { tree: { sha: "root" } }],
    [fork + "/git/trees/root", { tree: [tree("templates", "templates")] }],
    [fork + "/git/trees/templates", { tree: [tree("foo", "foo")] }],
    [fork + "/git/trees/foo", { tree: [blob] }],
    [fork + "/git/blobs/blob", { size: contents.length, encoding: "base64", content: contents.toString("base64") }],
  ]);
  let pullReads = 0;
  async function request(resource, method = "GET", body) {
    const { pathname } = new URL(resource, "https://api.github.com");
    if (method !== "GET") {
      writes.push({ pathname, method, body });
      return {};
    }
    if (pathname === pullPath) {
      pullReads += 1;
      return moved && pullReads > 1 ? { ...pull, head: { ...pull.head, sha: earlierHead } } : pull;
    }
    assert.ok(responses.has(pathname), "Unexpected GitHub API read: " + pathname);
    return responses.get(pathname);
  }
  await reviewManualPR(request, repository, 20);
  return writes;
}

test("rejects a pure duplicate and links the earlier open PR", async () => {
  const writes = await review();
  assert.deepEqual(writes.map(({ method }) => method), ["POST", "PATCH"]);
  assert.match(writes[0].body.body, /已有 PR #7/);
  assert.ok(writes[0].body.body.includes("https://github.com/" + repository + "/pull/7"));
  assert.equal(writes[1].pathname, pullPath);
  assert.equal(writes[1].body.state, "closed");
});

test("links the merged PR and preserves unrelated changes", async () => {
  const writes = await review({ mixed: true, published: true });
  assert.equal(writes.length, 1);
  assert.match(writes[0].body.body, /已上架模板的 PR #4/);
  assert.ok(writes[0].body.body.includes("https://github.com/" + repository + "/pull/4"));
  assert.match(writes[0].body.body, /请移除/);
});

test("leaves a new workflow open without a duplicate comment", async () => {
  assert.deepEqual(await review({ unique: true }), []);
});

test("discards an outdated review when the PR head changes", async () => {
  assert.deepEqual(await review({ moved: true }), []);
});

test("reuses the existing rejection comment when a close must be retried", async () => {
  const first = await review();
  const retry = await review({ existingNotice: first[0].body.body });
  assert.deepEqual(retry, [{ pathname: pullPath, method: "PATCH", body: { state: "closed" } }]);
});
