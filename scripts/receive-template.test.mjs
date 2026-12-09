import test from "node:test";
import assert from "node:assert/strict";
import { configuredReviewApp, githubAPI, processSubmissionIssue, receiveTemplate } from "./receive-template.mjs";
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
  const comments = new Map();
  const pullCommits = new Map();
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
    return { number: i + 1, comments: 0, user: { login, type: "User", id: i + 2 }, title: "GeeFox template submission: " + digest,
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
        return pulls.filter((entry) => (!head || head === (entry.head.label ?? entry.head.repo?.full_name?.split("/")[0] + ":" + entry.head.ref)) &&
          (u.searchParams.get("state") === "all" || entry.state === u.searchParams.get("state")));
      }
      if (endpoint === "/issues") return issues;
      if (/^\/issues\/\d+$/.test(endpoint)) return issues.find((issue) => issue.number === Number(endpoint.split("/").at(-1))) ?? missing();
      if (/^\/issues\/\d+\/comments$/.test(endpoint)) return comments.get(Number(endpoint.split("/")[2])) ?? [];
      if (/^\/pulls\/\d+\/commits$/.test(endpoint)) return pullCommits.get(Number(endpoint.split("/")[2])) ?? [];
      if (/^\/pulls\/\d+$/.test(endpoint)) return pulls.find((pull) => pull.number === Number(endpoint.split("/").at(-1))) ?? missing();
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
        const sameRepo = !body.head.includes(":");
        const [author, ref] = sameRepo ? ["org", body.head] : body.head.split(":");
        assert.ok(sameRepo || owners.includes(author));
        assert.equal(ref, (sameRepo ? "geefox-review-" : "geefox-template-") + digest);
        assert.equal(body.base, "main");
        if (pulls.some((pr) => pr.state === "open" && pr.head.ref === ref && pr.head.repo.full_name === author + "/templates")) return clash();
        const pull = { number: pulls.length + 40, title: body.title, state: "open", base: { ref: "main", repo: { full_name: repo } },
          head: { ref, sha: sameRepo ? refs.get(ref) : sourceSha, repo: { full_name: author + "/templates" } } };
        pulls.push(pull);
        return pull;
      }
    }
    throw new Error("Unexpected: " + method + " " + path);
  }
  return { repo, request, root, pulls, refs, writes, trees, commits, id, digest, issues, sourceSha, treeEntry, owners, blob, workflow,
    comments, pullCommits };
}

function saveReceipt(f, issue, result, user = { id:41898282, login:"github-actions[bot]" }) {
  const comments = f.comments.get(issue.number) ?? [];
  comments.push({ user, body:"<!-- geefox-template-result-v1 -->\n" + JSON.stringify(result) });
  f.comments.set(issue.number, comments);
  issue.comments = comments.length;
}

test("closed, merged and reopened app PRs keep the winner and reject another account after cleanup and a changed head/body", async () => {
  const f = fixture();
  const appUser = { id:711, login:"review[bot]", type:"Bot" };
  const app = { slug:"review", createPull: async (body) => {
    const pull = await f.request(f.root + "/pulls", "POST", body);
    pull.user = appUser;
    return pull;
  } };
  const first = await receiveTemplate(f.request, f.repo, f.issues[0], { reviewApp:app });
  saveReceipt(f, f.issues[0], first);
  saveReceipt(f, f.issues[1], { ...first, winnerIssue:f.issues[1].number }, { id:74, login:"github-actions[bot]" });
  f.refs.clear();
  f.commits.delete(first.claimSha);
  const pr = f.pulls[0];
  pr.head.sha = "f".repeat(40);
  pr.body = "GeeFox template submission #" + f.issues[1].number;
  const writes = f.writes.length;
  for (const [reviewState, duplicateState] of [["closed","closed"], ["merged","published"], ["open","duplicate"]]) {
    pr.merged_at = reviewState === "merged" ? "2026-12-09" : null;
    pr.state = reviewState === "open" ? "open" : "closed";
    assert.deepEqual(await receiveTemplate(f.request, f.repo, f.issues[0]), { ...first, reviewState });
    assert.deepEqual(await receiveTemplate(f.request, f.repo, f.issues[1]), {
      state:duplicateState, prNumber:pr.number, url:first.url,
    });
    assert.equal(f.writes.length, writes);
    assert.equal(f.refs.size, 0);
  }
});

test("old personal fork claims survive a deleted fork and a newer PR head without trusting its edited body", async () => {
  const f = fixture();
  const claim = await receiveTemplate(f.request, f.repo, f.issues[0], { automaticPR:false });
  const { claimSha, fingerprint, ...oldReceipt } = claim;
  saveReceipt(f, f.issues[0], oldReceipt);
  f.refs.clear();
  f.commits.delete(claimSha);
  const pr = {number:6, state:"closed", merged_at:"2026-12-09", user:f.issues[0].user,
    body:"GeeFox template submission #2",
    base:{ref:"main",repo:{full_name:f.repo}},head:{ref:"geefox-template-" + f.digest,
      label:"ann:geefox-template-" + f.digest, repo:null, sha:"8".repeat(40)} };
  f.pulls.push(pr);
  f.pullCommits.set(pr.number, [{sha:f.sourceSha}, {sha:pr.head.sha}]);
  const writes = f.writes.length;
  const owned = await receiveTemplate(f.request, f.repo, f.issues[0]);
  assert.deepEqual(owned, {state:"published", prNumber:6, url:"https://github.com/org/templates/pull/6", winnerIssue:1, fingerprint});
  const other = await receiveTemplate(f.request, f.repo, f.issues[1]);
  assert.equal(other.prNumber, 6);
  assert.equal(other.winnerIssue, undefined);
  assert.equal(f.writes.length, writes);
});

test("old bot-created review PR receipts work without new proof fields and an unrelated closure cannot claim ownership", async () => {
  const f = fixture();
  const first = await receiveTemplate(f.request, f.repo, f.issues[0]);
  const old = {state:"created", prNumber:first.prNumber, url:first.url};
  saveReceipt(f, f.issues[0], old);
  saveReceipt(f, f.issues[1], {state:"closed", prNumber:first.prNumber, url:first.url});
  f.pulls[0].state = "closed";
  f.pulls[0].body = "GeeFox template submission #2";
  f.pulls[0].head.sha = "e".repeat(40);
  f.refs.clear();
  const writes = f.writes.length;
  const own = await receiveTemplate(f.request, f.repo, f.issues[0]);
  assert.equal(own.winnerIssue,1);
  assert.equal(own.claimSha,undefined);
  assert.equal(own.state,"closed");
  assert.equal((await receiveTemplate(f.request, f.repo, f.issues[1])).winnerIssue, undefined);
  assert.equal(f.writes.length,writes);
});

test("a retry that read a claim just before cleanup still resolves the original terminal PR", async () => {
  const f = fixture();
  const first = await receiveTemplate(f.request, f.repo, f.issues[0]);
  f.pulls[0].state = "closed";
  let cleaned = false;
  const request = async (path, method, body) => {
    if (!cleaned && path === f.root + "/git/ref/heads/geefox-community-" + f.digest) {
      const response = await f.request(path, method, body);
      saveReceipt(f, f.issues[0], first);
      f.refs.clear(); f.commits.delete(first.claimSha); cleaned = true;
      return response;
    }
    return f.request(path, method, body);
  };
  const writes = f.writes.length;
  assert.deepEqual(await receiveTemplate(request, f.repo, f.issues[0]), { ...first, state:"closed" });
  assert.equal(f.writes.length, writes);
});

test("a prior fork PR finalized between scanning and claim creation removes only this caller's losing claim SHA", async () => {
  const f = fixture();
  const branch = "geefox-community-" + f.digest;
  const request = async (path, method, body) => {
    if (method === "POST" && path === f.root + "/git/refs" && body.ref === "refs/heads/" + branch) {
      f.pulls.push({number:22, state:"closed", base:{ref:"main",repo:{full_name:f.repo}},
        head:{ref:"geefox-template-" + f.digest, sha:f.sourceSha, repo:{full_name:"ann/templates"}}});
    }
    return f.request(path, method, body);
  };
  let deletions = 0;
  const discardClaim = async (repo, refs) => {
    assert.equal(repo, f.repo);
    assert.deepEqual(refs, [{ref:"refs/heads/" + branch, sha:f.refs.get(branch)}]);
    assert.equal(f.refs.delete(branch), true);
    deletions++;
  };
  const result = await receiveTemplate(request, f.repo, f.issues[1], {discardClaim});
  assert.equal(result.prNumber,22);
  assert.equal(result.winnerIssue,undefined);
  assert.equal(deletions,1);
  assert.equal(f.pulls.length,1);
  assert.equal(f.refs.size,0);
});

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
  assert.equal(f.pulls[0].head.repo.full_name, f.repo);
  const claim = f.refs.get("geefox-community-" + f.digest);
  assert.equal(f.refs.get("geefox-review-" + f.digest), claim);
  const winningAuthor = f.issues[results.findIndex((r) => r.state === "created")].user.login;
  assert.ok(f.writes.find((w) => w.path.endsWith("/pulls")).body.body.includes("Submitted by @" + winningAuthor));
  for (const { body } of f.writes.filter((w) => w.path.endsWith("/git/trees"))) {
    assert.equal(body.base_tree, "main-root");
    assert.deepEqual(body.tree.map(e => e.path.split("/").pop()).sort(), ["README.md", "manifest.json", "workflow.gflow.json"]);
    assert.ok(body.tree.every(e => e.mode === "100644"));
  }
  // A maintainer can update the review branch while the immutable claim still resolves.
  f.refs.set("geefox-review-" + f.digest, "f".repeat(40));
  assert.deepEqual(await Promise.all(f.issues.map(i => receiveTemplate(f.request, f.repo, i))), results);
});

test("older claims continue to use the winning user's fork after upgrading the receiver", async () => {
  const f = fixture();
  const blocked = async (path, method, body) => {
    if (method === "POST" && path.endsWith("/pulls")) throw Object.assign(new Error("Permission denied"), { status: 403 });
    return f.request(path, method, body);
  };
  await receiveTemplate(f.request, f.repo, f.issues[0], { automaticPR: false });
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

test("a failed repository PR is retried without the desktop or access to the source fork", async () => {
  const f = fixture();
  const denied = async (path, method, body) => {
    if (method === "POST" && path.endsWith("/pulls")) throw Object.assign(new Error("Denied"), { status: 403 });
    return f.request(path, method, body);
  };
  await assert.rejects(receiveTemplate(denied, f.repo, f.issues[0]), { status: 403 });
  const upstreamOnly = (path, method, body) => {
    assert.ok(path.startsWith(f.root + "/") || path === f.root, "unexpected access to the author's fork");
    return f.request(path, method, body);
  };
  const outcome = await receiveTemplate(upstreamOnly, f.repo, f.issues[0]);
  assert.equal(outcome.state, "created");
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

test("a legacy closed PR must contain the requested workflow even if its branch name matches", async () => {
  for (const sameFlow of [true, false]) {
    const f = fixture();
    f.pulls.push({ number: 33, state: "closed", head: {
      ref: "geefox-template-" + f.digest, sha: f.sourceSha, repo: { full_name: "ann/templates" },
    } });
    if (!sameFlow) {
      f.trees.get("ann")[1] = f.blob("workflow.gflow.json", JSON.stringify({ ...f.workflow, nodes: [{ id: "different" }] }));
    }
    const result = await receiveTemplate(f.request, f.repo, f.issues[1]);
    if (sameFlow) {
      assert.deepEqual(result, { state: "closed", prNumber: 33, url: "https://github.com/org/templates/pull/33" });
      assert.equal(f.writes.length, 0);
    } else {
      assert.equal(result.state, "created");
      assert.notEqual(result.prNumber, 33);
    }
  }
});

test("a waiting claim returns a template submitted manually in the meantime without opening another PR", async () => {
  for (const state of ["published", "duplicate"]) {
    const f = fixture();
    await receiveTemplate(f.request, f.repo, f.issues[0], { automaticPR: false });
    if (state === "published") f.trees.set("main-templates", [f.treeEntry("legacy-id", "bob")]);
    f.pulls.push({ number: 34, state: state === "published" ? "closed" : "open", merged_at: state === "published" ? "2026-01-01" : null,
      base: { ref: "main", repo: { full_name: f.repo } },
      head: { ref: "manual-fix", sha: f.sourceSha, repo: { full_name: "bob/templates" } } });
    const writes = f.writes.length;
    assert.deepEqual(await receiveTemplate(f.request, f.repo, f.issues[0]),
      { state, prNumber: 34, url: "https://github.com/org/templates/pull/34" });
    assert.equal(f.writes.length, writes);
  }
});

test("reading an exact winner's PR created during a history scan preserves the winner's receipt", async () => {
  const f = fixture();
  await receiveTemplate(f.request, f.repo, f.issues[0], { automaticPR: false });
  let raced = false;
  const request = async (path, method, body) => {
    if (!raced && path.includes("/pulls?head=")) {
      raced = true;
      await f.request(f.root + "/pulls", "POST", { head: "ann:geefox-template-" + f.digest, base: "main" });
      return [];
    }
    return f.request(path, method, body);
  };
  assert.deepEqual(await receiveTemplate(request, f.repo, f.issues[0]),
    { state: "created", prNumber: 40, url: "https://github.com/org/templates/pull/40", fingerprint: f.digest,
      winnerIssue: 1, claimSha: f.refs.get("geefox-community-" + f.digest) });
  assert.equal(f.pulls.length, 1);
});

test("the same issue retried during initial discovery still owns the PR", async () => {
  const f = fixture();
  let raced = false;
  const request = async (path, method, body) => {
    if (!raced && path === f.root + "/git/ref/heads/geefox-community-" + f.digest) {
      raced = true;
      await receiveTemplate(f.request, f.repo, f.issues[0]);
      throw Object.assign(new Error("First lookup predates claim"), { status: 404 });
    }
    return f.request(path, method, body);
  };
  assert.equal((await receiveTemplate(request, f.repo, f.issues[0])).state, "created");
  assert.equal((await receiveTemplate(f.request, f.repo, f.issues[1])).state, "duplicate");
  assert.equal(f.pulls.length, 1);
});

test("only the same-repository review PR POST uses the dedicated app; winner receipts keep their identity across PR state changes", async () => {
  const f = fixture();
  const slug = "example-template-review";
  const user = { id: 741, type: "Bot", login: slug + "[bot]" };
  const appCalls = [];
  const defaultRequest = (path, method, body) => {
    assert.ok(!(path === f.root + "/pulls" && method === "POST"), "review PR must use the app token");
    return f.request(path, method, body);
  };
  const reviewApp = { slug, createPull: async (body) => {
    appCalls.push(body);
    const pr = await f.request(f.root + "/pulls", "POST", body);
    pr.user = user;
    return pr;
  } };
  const winner = await receiveTemplate(defaultRequest, f.repo, f.issues[0], { reviewApp });
  assert.deepEqual(winner, { state:"created", prNumber:40, url:"https://github.com/org/templates/pull/40",
    winnerIssue:1, prAuthorId:741, reviewState:"open", fingerprint:f.digest, claimSha:f.refs.get("geefox-community-" + f.digest) });
  assert.equal(appCalls[0].head, "geefox-review-" + f.digest);
  assert.equal((await receiveTemplate(defaultRequest, f.repo, f.issues[1], { reviewApp })).state, "duplicate");
  f.pulls[0].state = "closed";
  assert.deepEqual(await receiveTemplate(defaultRequest, f.repo, f.issues[0]), { ...winner, reviewState:"closed" });
  f.pulls[0].merged_at = "2026-12-09";
  assert.deepEqual(await receiveTemplate(defaultRequest, f.repo, f.issues[0]), { ...winner, reviewState:"merged" });
  assert.equal((await receiveTemplate(defaultRequest, f.repo, f.issues[1])).state, "published");
  assert.equal(appCalls.length, 1);
});

test("a configured app with missing or denied credentials never takes the repository token fallback", async () => {
  const f = fixture();
  assert.equal(configuredReviewApp(f.repo, "", "", ""), undefined);
  assert.throws(() => configuredReviewApp(f.repo, "42", "example-app", ""), { status:403 });
  assert.throws(() => configuredReviewApp(f.repo, "42", "", "fixture"), { status:403 });
  const reviewApp = { slug:"example-app", createPull: async () => { throw Object.assign(new Error("Denied"), {status:403}); } };
  await assert.rejects(receiveTemplate(f.request, f.repo, f.issues[0], { reviewApp }), {status:403});
  assert.equal(f.pulls.length, 0);
  assert.ok(!f.writes.some((write) => write.path === f.root + "/pulls"));
});

test("upgrading to a review app leaves older fork claims on the original authorization path", async () => {
  const f = fixture();
  await receiveTemplate(f.request, f.repo, f.issues[0], { automaticPR:false });
  const reviewApp = { slug:"example-app", createPull: () => assert.fail("fork PR must not use review app credentials") };
  const result = await receiveTemplate(f.request, f.repo, f.issues[0], { reviewApp });
  assert.equal(result.state, "created");
  assert.equal(result.prAuthorId, undefined);
  assert.equal(f.pulls[0].head.repo.full_name, "ann/templates");
});

test("mint failures publish a signed permission receipt only on a real template submission issue", async () => {
  const f = fixture();
  const issue = f.issues[0];
  const calls = [];
  const path = f.root + "/issues/" + issue.number;
  const request = async (endpoint, method = "GET", body) => {
    calls.push([method, endpoint, body]);
    if (method === "GET") return issue;
    return {};
  };
  assert.deepEqual(await processSubmissionIssue(request, f.repo, issue.number, { appId:"42" }),
    { state:"error", code:"github_permission" });
  assert.deepEqual(calls.slice(1), [
    ["POST", path + "/comments", { body:'<!-- geefox-template-result-v1 -->\n{"state":"error","code":"github_permission"}' }],
    ["PATCH", path, {state:"closed"}],
  ]);
  for (const wrongTarget of [{ pull_request:{} }, { title:"Feature request" }]) {
    const writes = [];
    await assert.rejects(processSubmissionIssue(async (endpoint, method) => {
      if (method) writes.push([endpoint, method]);
      return { ...issue, ...wrongTarget };
    }, f.repo, issue.number, {}), { code:"invalid_submission" });
    assert.deepEqual(writes, []);
  }
});
