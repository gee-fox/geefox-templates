import test from "node:test";
import assert from "node:assert/strict";
import { githubAPI, receiveTemplate } from "./receive-template.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

function fixture() {
  const repo = "org/templates";
  const root = "/repos/" + repo;
  const sourceSha = "1".repeat(40);
  const upstreamSha = "2".repeat(40);
  const workflow = { version: "1.0", inputs: [], stateSchema: [], nodes: [{ id: "a" }], edges: [] };
  const digest = workflowFingerprint(workflow);
  const id = "template-" + digest;
  workflow.id = "wf_" + digest;
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map([[upstreamSha, { sha: upstreamSha, tree: { sha: "main-root" } }]]);
  const owners = ["ann", "bob"];
  const refs = new Map();
  const pulls = [];
  const writes = [];
  const treeEntry = (name, sha) => ({ path: name, sha, mode: "040000", type: "tree" });
  function blob(name, content) {
    const data = Buffer.from(content);
    const sha = "blob" + blobs.size;
    blobs.set(sha, { sha, size: data.length, encoding: "base64", content: data.toString("base64") });
    return { path: name, sha, mode: "100644", type: "blob", size: data.length };
  }
  const issues = owners.map((login, i) => {
    const manifest = { id, author: login, title: "Template by " + login, description: "Collect a listing", version: "1.0.0",
      minimumGeeFoxVersion: "0.0.6", category: "web-scraping" };
    trees.set(login, [blob("manifest.json", JSON.stringify(manifest)), blob("workflow.gflow.json", JSON.stringify(workflow)), blob("README.md", login)]);
    trees.set(login + "-root", [treeEntry(".github", "untrusted-source"), treeEntry("templates", login + "-templates")]);
    trees.set(login + "-templates", [treeEntry(id, login)]);
    return { number: i + 1, user: { login, type: "User", id: i + 2 }, title: "GeeFox template submission: " + digest,
      body: JSON.stringify({ protocol: "geefox-template-submission-v1", fingerprint: digest, commit: sourceSha, fork: login + "/templates" }) };
  });
  trees.set("main-root", [treeEntry("templates", "main-templates")]);
  trees.set("main-templates", []);
  let nextCommit = 10;
  async function request(path, method = "GET", body) {
    await new Promise((resolve) => setImmediate(resolve));
    const u = new URL("https://api.github.com" + path);
    const match = /^\/repos\/([^/]+)\/templates(.*)$/.exec(u.pathname);
    assert.ok(match, path);
    const [, user, endpoint] = match;
    const missing = () => { throw Object.assign(new Error("Missing " + path), { status: 404 }); };
    const clash = () => { throw Object.assign(new Error("Already exists"), { status: 422 }); };
    if (method === "GET") {
      if (!endpoint) return user === "org" ? { id: 1, default_branch: "main" } :
        { fork: true, private: false, owner: { id: owners.indexOf(user) + 2 }, parent: { id: 1 } };
      if (endpoint === "/git/ref/heads/main") return { object: { sha: upstreamSha } };
      if (endpoint.startsWith("/git/ref/heads/")) {
        const name = endpoint.split("/").at(-1);
        if (owners.includes(user) && name === "geefox-template-" + digest) return { object: { sha: sourceSha } };
        return refs.has(name) ? { object: { sha: refs.get(name) } } : missing();
      }
      if (endpoint.startsWith("/git/commits/")) {
        const sha = endpoint.split("/").at(-1);
        if (sha === sourceSha) return { sha, tree: { sha: user + "-root" } };
        return commits.get(sha) ?? missing();
      }
      if (endpoint.startsWith("/git/trees/")) return { tree: trees.get(endpoint.split("/").at(-1)) ?? missing() };
      if (endpoint.startsWith("/git/blobs/")) return blobs.get(endpoint.split("/").at(-1)) ?? missing();
      if (endpoint.startsWith("/compare/")) {
        const user = decodeURIComponent(endpoint.split("...")[1]).split(":")[0];
        return { ahead_by: 1, commits: [{ sha: sourceSha }], files: trees.get(user).map((entry) =>
          ({ status: "added", filename: "templates/" + id + "/" + entry.path })) };
      }
      if (endpoint === "/pulls") {
        const head = u.searchParams.get("head");
        return pulls.filter((entry) => (!head || head === entry.head.repo.full_name.split("/")[0] + ":" + entry.head.ref) &&
          (u.searchParams.get("state") === "all" || entry.state === u.searchParams.get("state")));
      }
      if (/^\/pulls\/\d+\/files$/.test(endpoint)) return [{ filename: "templates/" + id + "/workflow.gflow.json", status: "added" }];
      if (endpoint === "/commits") return [{ sha: upstreamSha }];
      if (endpoint === "/commits/" + upstreamSha + "/pulls") return pulls.filter((pr) => pr.merged_at);
    }
    if (method === "POST") {
      assert.equal(user, "org");
      writes.push({ path, body });
      if (endpoint === "/git/blobs") return blob("", Buffer.from(body.content, "base64"));
      if (endpoint === "/git/trees") {
        assert.equal(body.base_tree, "main-root");
        const section = "section-" + trees.size;
        const entries = body.tree.map((entry) => {
          assert.ok(entry.path.startsWith("templates/" + id + "/"));
          return { ...entry, path: entry.path.split("/").at(-1), size: blobs.get(entry.sha).size };
        });
        trees.set(section, entries);
        trees.set(section + "-templates", [treeEntry(id, section)]);
        trees.set(section + "-root", [treeEntry("templates", section + "-templates")]);
        return { sha: section + "-root" };
      }
      if (endpoint === "/git/commits") {
        const sha = (nextCommit++).toString(16).padStart(40, "0");
        commits.set(sha, { ...body, sha, tree: { sha: body.tree } });
        return { sha };
      }
      if (endpoint === "/git/refs") {
        const name = body.ref.slice("refs/heads/".length);
        if (refs.has(name)) return clash();
        refs.set(name, body.sha);
        return {};
      }
      if (endpoint === "/pulls") {
        const [author, ref] = body.head.split(":");
        assert.ok(owners.includes(author));
        assert.equal(ref, "geefox-template-" + digest);
        assert.equal(body.base, "main");
        if (pulls.some((pr) => pr.state === "open" && pr.head.ref === ref && pr.head.repo.full_name === author + "/templates")) return clash();
        const pull = { number: pulls.length + 40, title: body.title, state: "open", base: { ref: "main", repo: { full_name: repo } },
          head: { ref, sha: sourceSha, repo: { full_name: author + "/templates" } } };
        pulls.push(pull);
        return pull;
      }
    }
    throw new Error("Unexpected: " + method + " " + path);
  }
  return { repo, request, root, pulls, refs, writes, trees, commits, id, digest, issues, sourceSha, treeEntry, owners, blob, workflow };
}

test("masked public fork reads can retry anonymously, including upstream cross-fork comparisons", async () => {
  const sha = "a".repeat(40);
  const id = "b".repeat(64);
  for (const path of [
    "/repos/ann/templates", "/repos/ann/templates/git/ref/heads/geefox-template-" + id,
    ...["trees", "commits", "blobs"].map((type) => "/repos/ann/templates/git/" + type + "/" + sha),
    "/repos/org/templates/compare/" + sha + "...ann%3Ageefox-template-" + id + "?per_page=1",
  ]) {
    const auth = [];
    const api = githubAPI("test", { repository: "org/templates", fetchRequest: async (_, options) => {
      assert.equal(options.method, "GET");
      auth.push(options.headers.Authorization);
      return auth.length === 1 ? new Response(null, { status: 404 }) : Response.json({ ok: true });
    } });
    assert.deepEqual(await api(path), { ok: true });
    assert.deepEqual(auth, ["Bearer test", undefined]);
  }
});

test("failed writes, upstream objects and unrelated endpoints never trigger an anonymous request", async () => {
  for (const [method, path] of [["POST", "/repos/ann/templates"], ["PATCH", "/repos/org/templates/issues/11"],
    ["GET", "/repos/org/templates"], ["GET", "/repos/ann/templates/issues"], ["GET", "/user"]]) {
    let count = 0;
    const api = githubAPI("test", { repository: "org/templates", fetchRequest: async (_, options) => {
      count++;
      assert.equal(options.headers.Authorization, "Bearer test");
      return new Response(null, { status: 403 });
    } });
    await assert.rejects(api(path, method), { status: 403 });
    assert.equal(count, 1);
  }
});

test("two authors racing receive the same immutable claim, followed by one author PR and a duplicate link", async () => {
  const f = fixture();
  const claims = await Promise.all(f.issues.map((issue) => receiveTemplate(f.request, f.repo, issue, { automaticPR: false })));
  assert.equal(f.refs.size, 1);
  assert.deepEqual(claims[0], claims[1]);
  assert.equal(claims[0].state, "claimed");
  assert.equal(claims[0].commit, f.sourceSha);
  assert.equal(f.writes.some((w) => w.path.endsWith("/pulls")), false);
  // Only the winning issue's author gets to submit from the attested branch.
  for (const [i, claim] of claims.entries()) {
    if (claim.winnerIssue !== f.issues[i].number || claim.owner !== f.issues[i].user.login) continue;
    f.pulls.push({ number: 40, state: "open", base: { ref: "main", repo: { full_name: f.repo } },
      head: { ref: "geefox-template-" + f.digest, sha: claim.commit, repo: { full_name: claim.owner + "/templates" } } });
  }
  assert.equal(f.pulls.length, 1);
  const outcomes = await Promise.all(f.issues.map((issue) => receiveTemplate(f.request, f.repo, issue)));
  assert.deepEqual(outcomes.map((r) => r.state).sort(), ["created", "duplicate"]);
  for (const result of outcomes) assert.deepEqual([result.prNumber, result.url], [40, "https://github.com/org/templates/pull/40"]);
  const again = await Promise.all(f.issues.map((issue) => receiveTemplate(f.request, f.repo, issue)));
  assert.deepEqual(again, outcomes);
  f.pulls[0].state = "closed";
  assert.equal((await receiveTemplate(f.request, f.repo, f.issues[0])).state, "closed");
  f.pulls[0].merged_at = "2026-01-01";
  assert.equal((await receiveTemplate(f.request, f.repo, f.issues[0])).state, "published");
});

test("bot finishes both authors with the same PR URL before publishing the result", async () => {
  const f = fixture();
  const results = await Promise.all(f.issues.map((issue) => receiveTemplate(f.request, f.repo, issue)));
  assert.equal(f.pulls.length, 1);
  assert.deepEqual(results.map((result) => result.state).sort(), ["created", "duplicate"]);
  assert.equal(results[0].prNumber, results[1].prNumber);
});

test("when Actions cannot open a PR the winner creates the exact same PR; bot reuses it on a concurrent 422", async () => {
  const f = fixture();
  const blocked = async (path, method, body) => {
    if (method === "POST" && path.endsWith("/pulls")) throw Object.assign(new Error("Permission denied"), { status: 403 });
    return f.request(path, method, body);
  };
  const claim = await receiveTemplate(blocked, f.repo, f.issues[0]);
  assert.equal(claim.state, "claimed");
  const race = async (path, method, body) => {
    if (method === "POST" && path.endsWith("/pulls")) {
      assert.equal(body.head, claim.owner + ":geefox-template-" + f.digest);
      await f.request(path, method, body); // The author submits between the bot's GET and POST.
    }
    return f.request(path, method, body);
  };
  const duplicate = await receiveTemplate(race, f.repo, f.issues[1]);
  assert.deepEqual(duplicate, { state: "duplicate", prNumber: 40, url: "https://github.com/org/templates/pull/40" });
  assert.equal(f.pulls.length, 1);
});

test("validates the author, actual graph fingerprint, and all file modes before doing any writes", async () => {
  for (const cause of ["fork", "graph", "symlink", "extra"]) {
    const f = fixture();
    const issue = f.issues[0];
    const entries = f.trees.get("ann");
    if (cause === "fork") issue.user.id = 7;
    if (cause === "graph") entries[1] = f.blob("workflow.gflow.json", JSON.stringify({ ...f.workflow, nodes: [{ id: "b" }] }));
    if (cause === "symlink") entries[2].mode = "120000";
    if (cause === "extra") entries.push(f.blob("unwanted.js", ""));
    await assert.rejects(receiveTemplate(f.request, f.repo, issue), { code: "invalid_submission" });
    assert.equal(f.writes.length, 0, cause);
  }
});

test("rejects unrelated files in the proposed fork PR, including files outside the template directory", async () => {
  const f = fixture();
  async function request(path, ...args) {
    const response = await f.request(path, ...args);
    if (path.includes("/compare/")) response.files.push({ filename: ".github/workflows/other.yml", status: "added" });
    return response;
  }
  await assert.rejects(receiveTemplate(request, f.repo, f.issues[0]), { code: "invalid_submission" });
  assert.equal(f.writes.length, 0);
});

test("returns the historical PR for a published UUID template", async () => {
  const f = fixture();
  f.trees.set("main-templates", [f.treeEntry("template-old", "ann")]);
  f.pulls.push({ number: 7, state: "closed", merged_at: "2026-01-01", base: { ref:"main", repo: { full_name: f.repo } },
    head: { ref: "geefox-template-old", repo: { full_name: "ann/templates" } } });
  assert.deepEqual(await receiveTemplate(f.request, f.repo, f.issues[1]),
    { state: "published", prNumber: 7, url: "https://github.com/org/templates/pull/7" });
  assert.equal(f.writes.length, 0);
});

test("returns another author's open PR on an arbitrary legacy branch", async () => {
  const f = fixture();
  f.pulls.push({ number: 9, state: "open", head: { ref: "manual-template", sha: f.sourceSha, repo: { full_name: "ann/templates" } } });
  assert.deepEqual(await receiveTemplate(f.request, f.repo, f.issues[1]),
    { state: "duplicate", prNumber: 9, url: "https://github.com/org/templates/pull/9" });
  assert.equal(f.writes.length, 0);
});
