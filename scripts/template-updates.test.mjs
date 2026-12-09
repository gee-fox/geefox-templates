import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { receiveTemplateUpdate, resolveCompetingUpdate } from "./template-updates.mjs";
import { cleanupReview } from "./cleanup-template-review.mjs";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const hash = (name) => createHash("sha1").update(name).digest("hex");
const repoName = "org/community", repo = "/repos/" + repoName, forkName = "alice/community", fork = "/repos/" + forkName;
const user = { id: 98, login: "Alice", type: "User" };
const actions = { id: 41898282, type: "Bot", login: "github-actions[bot]" };
const app = { id: 199, type: "Bot", login: "reviews[bot]" };
const root = { id: 120, owner: { login: "org" }, full_name: repoName, default_branch: "main" };
const flowName = "workflow.gflow.json";
const marker = "<!-- geefox-template-result-v1 -->\n";
const remoteError = (status) => Object.assign(new Error(String(status)), { status });
const graph = (name, action) => ({ version: "1.0", id: "local-" + name, nodes: [{ id: "n", type: action }], edges: [] });

function setup() {
  const blobs = new Map(), trees = new Map(), commits = new Map(), refs = new Map(), publicCommits = new Map();
  const pulls = [], sources = new Map(), issues = new Map(), comments = new Map(), writes = [];
  const original = new Map(), directories = [];
  let seq = 0, corruptDiff = false;
  const addBlob = (path, bytes) => {
    const value = Buffer.isBuffer(bytes) ? bytes : Buffer.from(typeof bytes === "string" ? bytes : JSON.stringify(bytes, null, 2) + "\n");
    const sha = hash(value);
    blobs.set(sha, value);
    return { path, sha, type: "blob", mode: "100644", size: value.length };
  };
  const tree = (path, entries) => {
    const sha = hash(JSON.stringify(entries));
    trees.set(sha, entries);
    return { path, sha, type: "tree", mode: "040000" };
  };
  for (const id of ["template-first", "template-second"]) {
    const m = { id, title: id, category: "other", description: "Original description", minimumGeeFoxVersion: "0.0.6", version: "1.0.0", author: "Alice" };
    const workflow = graph(id, id);
    const files = [addBlob("manifest.json", m), addBlob(flowName, workflow), addBlob("README.md", "Initial instructions")];
    const t = tree(id, files);
    directories.push(t); original.set(id, { m, workflow, sha: t.sha, files });
  }
  const mainTree = tree("root", [tree("templates", directories)]).sha, mainSha = hash("main");
  refs.set("main", mainSha); commits.set(mainSha, { sha: mainSha, tree: { sha: mainTree } });

  function draft(number, { id = "template-first", action, text = "Updated instructions", owner = user } = {}) {
    const record = original.get(id), workflow = action ? graph(id, action) : record.workflow;
    const fingerprint = workflowFingerprint(workflow);
    const m = { ...record.m, version: "1.0.1", fingerprint };
    const files = [addBlob("manifest.json", m), addBlob(flowName, workflow), addBlob("README.md", text)];
    const sourceTree = tree(id, files);
    const commit = hash("source" + sourceTree.sha), branch = "geefox-update-source-" + sourceTree.sha;
    sources.set(branch, { commit, id, files: files.filter((e) => record.files.find((f) => e.path === f.path)?.sha !== e.sha) });
    commits.set(commit, { sha: commit, parents: [{ sha: mainSha }], tree: { sha: tree("root", [tree("templates", [sourceTree])]).sha } });
    const issue = { number, title: "GeeFox template update: " + id, user: owner, created_at: "2026-01-20T00:00:00Z", comments: 0,
      body: JSON.stringify({ protocol: "geefox-template-update-v1", templateId: id, fingerprint, baseTree: record.sha, sourceTree: sourceTree.sha, fork: forkName, commit }) };
    issues.set(number, issue); comments.set(number, []);
    return issue;
  }

  async function request(path, method = "GET", body) {
    await new Promise((resolve) => setImmediate(resolve));
    if (method !== "GET") writes.push([method, path]);
    const u = new URL("https://api.github.com" + path);
    const remote = u.pathname.startsWith(repo) ? repo : u.pathname.startsWith(fork) ? fork : undefined;
    assert.ok(remote, path);
    const p = decodeURIComponent(u.pathname.slice(remote.length));
    const tail = p.slice(p.lastIndexOf("/") + 1);
    if (method === "GET") {
      if (!p) return remote === repo ? root : { fork: true, private: false, owner: user, parent: root };
      if (p.startsWith("/git/ref/heads/")) {
        if (!refs.has(tail)) throw remoteError(404);
        return { object: { sha: refs.get(tail) } };
      }
      if (p.startsWith("/git/commits/")) return commits.get(tail);
      if (p.startsWith("/git/trees/")) return { truncated: false, tree: trees.get(tail) };
      if (p.startsWith("/git/blobs/")) return { encoding: "base64", size: blobs.get(tail).length, content: blobs.get(tail).toString("base64") };
      if (p.startsWith("/compare/")) {
        const snapshot = sources.get(p.split(":").at(-1));
        return { ahead_by: 1, commits: [{ sha: snapshot.commit }], files: corruptDiff ? [{ status: "added", filename: ".github/workflows/other.yml" }] :
          snapshot.files.map((f) => ({ filename: "templates/" + snapshot.id + "/" + f.path, status: "modified" })) };
      }
      if (p === "/pulls") {
        const head = u.searchParams.get("head")?.split(":").pop(), state = u.searchParams.get("state");
        return pulls.filter((item) => (!head || item.head.ref === head) && (state === "all" || item.state === state));
      }
      if (/^\/pulls\/\d+$/.test(p)) return pulls.find((item) => item.number === Number(tail));
      if (/^\/pulls\/\d+\/files$/.test(p)) {
        const item = pulls.find((entry) => entry.number === Number(p.split("/")[2]));
        return item.files ?? [{ status: "modified", filename: "templates/" + item.head.ref.slice("geefox-update-".length) + "/" + flowName }];
      }
      if (/^\/pulls\/\d+\/commits$/.test(p)) {
        const pull = pulls.find((item) => item.number === Number(p.split("/")[2]));
        return pull.commits.map((sha) => publicCommits.get(sha));
      }
      if (/^\/issues\/\d+$/.test(p)) return issues.get(Number(tail));
      if (/^\/issues\/\d+\/comments$/.test(p)) return comments.get(Number(p.split("/")[2]));
      if (p === "/commits") return [];
      if (p.startsWith("/commits/")) {
        if (!publicCommits.has(tail)) throw remoteError(404);
        return publicCommits.get(tail);
      }
    }
    if (method === "POST") {
      if (p === "/git/blobs") return addBlob("", Buffer.from(body.content, "base64"));
      if (p === "/git/trees") {
        const id = body.tree[0].path.split("/")[1];
        const names = new Map(original.get(id).files.map((file) => [file.path, file]));
        for (const entry of body.tree) {
          const name = entry.path.split("/")[2];
          if (entry.sha) names.set(name, { ...entry, path: name, size: blobs.get(entry.sha).length }); else names.delete(name);
        }
        return tree("root", [tree("templates", directories.map((entry) => entry.path === id ? tree(id, [...names.values()]) : entry))]);
      }
      if (p === "/git/commits") {
        const sha = hash(body.message + ++seq);
        commits.set(sha, { sha, ...body, tree: { sha: body.tree } });
        publicCommits.set(sha, { sha, parents: body.parents.map((sha) => ({ sha })), author: actions, committer: actions,
          commit: { verification: { verified: true }, committer: { date: "2026-01-20T00:00:01Z" }, message: body.message } });
        return { sha };
      }
      if (p === "/git/refs") {
        const branch = body.ref.slice("refs/heads/".length);
        if (refs.has(branch)) throw remoteError(422);
        refs.set(branch, body.sha); return {};
      }
      if (p === "/pulls") {
        if (pulls.some((item) => item.state === "open" && item.head.ref === body.head)) throw remoteError(422);
        const sha = refs.get(body.head);
        assert.ok(sha);
        const result = { number: 20 + pulls.length, state: "open", created_at: "2026-01-20T00:00:04Z", body: body.body, user: app,
          head: { ref: body.head, sha, repo: root }, base: { ref: "main", repo: root }, commits: [sha] };
        pulls.push(result); return result;
      }
      if (/^\/issues\/\d+\/comments$/.test(p)) { const number = Number(p.split("/")[2]);comments.get(number).push({ user: actions, body: body.body });issues.get(number).comments++;return {}; }
    }
    assert.fail(method + " " + path);
  }
  const discardClaim = async (name, entries) => {
    assert.equal(name, repoName);
    for (const item of entries) assert.equal(refs.get(item.ref.slice("refs/heads/".length)), item.sha);
    for (const item of entries) refs.delete(item.ref.slice("refs/heads/".length));
  };
  const options = { reviewApp: { slug: "reviews", createPull: (body) => request(repo + "/pulls", "POST", body) }, discardClaim,
    resolveOwner: () => user.id };
  const send = (issue) => receiveTemplateUpdate(request, repoName, issue, options);
  const save = async (issue, result) => request(repo + "/issues/" + issue.number + "/comments", "POST", { body: marker + JSON.stringify(result) });
  const reconcile = (number, dryRun = false) => cleanupReview(request, repoName, number, { dryRun, remove: (refs) => discardClaim(repoName, refs) });
  function advance(pull, mode) {
    const initial = pull.head.sha, upstream = hash("upstream"), tip = hash("advanced " + mode);
    const note = addBlob("community.md", "Main branch edits");
    const snapshot = tree("root", [...trees.get(mainTree),note]);
    commits.set(upstream, {sha:upstream,parents:[{sha:mainSha}],tree:{sha:snapshot.sha}}); refs.set("main",upstream);
    const acceptedRoot = commits.get(initial).tree.sha;
    const head = tree("root", [...trees.get(acceptedRoot),mode==="conflict" ? addBlob("community.md","Conflict resolution edit") : note]);
    const parents= mode==="manual" ? [{sha:initial}] : [{sha:initial},{sha:upstream}];
    commits.set(tip,{sha:tip,parents,tree:{sha:head.sha}});
    publicCommits.set(tip,{sha:tip,parents,author:user,committer:user,commit:{message:"Merge main",verification:{verified:false}}});
    pull.head.sha=tip;pull.commits.push(tip);refs.set(pull.head.ref,tip);
  }
  return { draft, send, request, save, reconcile, advance, pulls, refs, issues, comments, options, writes, original, publicCommits,
    corrupt: () => { corruptDiff = true; } };
}

test("metadata-only update uses one PR, keeps the template ID and version, retries recover after closed branch cleanup", async () => {
  const f = setup(), first = f.draft(1), second = f.draft(2, { text: "Different update" });
  const [a, b] = await Promise.all([f.send(first), f.send(second)]);
  const [created, duplicate] = a.state === "created" ? [a,b] : [b,a];
  assert.equal(created.state,"created"); assert.equal(duplicate.code,"update_pending");
  assert.equal(a.prNumber,b.prNumber); assert.equal(f.pulls.length,1); assert.equal(created.version,"1.0.1");
  assert.equal([...f.refs.keys()].filter((name)=>name.startsWith("geefox-community-")).length,0);
  await f.save(f.issues.get(created.winnerIssue),created);
  f.pulls[0].state="closed";
  assert.equal((await f.reconcile(20)).action,"deleted"); assert.deepEqual([...f.refs.keys()],["main"]);
  const retry = await f.send(f.issues.get(created.winnerIssue));
  assert.equal(retry.prNumber,20); assert.equal(retry.reviewState,"closed");
  const fresh = await f.send(f.draft(3,{text:"Further correction"}));
  assert.equal(fresh.prNumber,21);
  await f.reconcile(20);
  assert.equal(f.refs.get("geefox-update-template-first"),fresh.claimSha);
});

test("changes to a workflow arbitrate against updates of different templates and new submissions using the same fingerprint", async () => {
  const f = setup(), one = f.draft(1,{action:"revised"}), two = f.draft(2,{id:"template-second",action:"revised"});
  const [a,b] = await Promise.all([f.send(one), f.send(two)]);
  assert.equal(f.pulls.length,1); assert.equal(a.prNumber,b.prNumber);
  const winner = a.state==="created"?a:b;
  assert.equal(winner.state,"created");
  const digest = JSON.parse(one.body).fingerprint, lock = "geefox-community-"+digest;
  assert.equal(f.refs.get(lock),winner.claimSha);
  assert.equal([...f.refs.keys()].filter((name)=>name.startsWith("geefox-update-")).length,1);
  const conflict = await resolveCompetingUpdate(f.request,repoName,root,digest,winner.claimSha,f.options.reviewApp);
  assert.equal(conflict.state,"duplicate"); assert.equal(conflict.prNumber,winner.prNumber);
  f.pulls[0].state="closed"; f.pulls[0].merged_at="2026-01-20T00:01:00Z";
  f.refs.delete(f.pulls[0].head.ref); // GitHub already deleted the PR head on merge.
  assert.equal((await f.reconcile(winner.prNumber)).action,"deleted");
  assert.deepEqual([...f.refs.keys()],["main"]);
  assert.equal(JSON.parse(f.comments.get(winner.winnerIssue).at(-1).body.slice(marker.length)).reviewState,"merged");
});

test("unknown owner, stale version, empty update and unexpected diff fail before repository writes", async () => {
  const f = setup(), outsider = f.draft(1,{owner:{...user,id:77}}), stale = f.draft(2), unchanged = f.draft(3,{text:"Initial instructions"});
  stale.body = JSON.stringify({...JSON.parse(stale.body),baseTree:hash("outdated")});
  for(const [issue,code] of [[outsider,"update_forbidden"],[stale,"update_stale"],[unchanged,"update_unchanged"]])
    await assert.rejects(f.send(issue), {code});
  f.corrupt(); await assert.rejects(f.send(f.draft(4)),{code:"invalid_submission"});
  assert.deepEqual(f.writes,[]);
});

test("a finished update which merged only main frees its reusable head; a new issue can submit the identical snapshot", async () => {
  const f=setup(), first=f.draft(1);
  const result=await f.send(first);
  await f.save(first,result);
  f.advance(f.pulls[0],"merge"); f.pulls[0].state="closed";
  const repeated=f.draft(2);
  assert.equal(JSON.parse(repeated.body).sourceTree,JSON.parse(first.body).sourceTree);
  const next=await f.send(repeated);
  assert.equal(next.prNumber,21); assert.equal(next.winnerIssue,2);
  await f.reconcile(20);
  assert.equal(f.refs.get(f.pulls[1].head.ref),next.claimSha);
});

test("a closed review containing maintainer commits or extra resolution edits is preserved with its PR link", async () => {
  for(const mode of ["manual","conflict"]) {
    const f=setup(), first=f.draft(1);
    await f.save(first,await f.send(first)); f.advance(f.pulls[0],mode); f.pulls[0].state="closed";
    const modified=f.pulls[0].head.sha;
    assert.equal((await f.reconcile(20)).action,"kept");
    const next=await f.send(f.draft(2,{text:"Another update"}));
    assert.equal(next.code,"update_branch_changed");assert.equal(next.prNumber,20);assert.equal(next.url,"https://github.com/"+repoName+"/pull/20");
    assert.equal(f.pulls.length,1);assert.equal(f.refs.get(f.pulls[0].head.ref),modified);
  }
});

test("an owner's manual update and an automated update share the same pending review", async () => {
  const f = setup(), issue = f.draft(1);
  const make = (number, userId) => ({ number, state: "open", user: { type: "User", id: userId }, head: { ref: "manual-"+number },
    base: { repo: root, ref: "main" }, files: [{ status: "modified", filename: "templates/template-first/README.md" }] });
  f.pulls.push(make(4,77),make(5,user.id));
  const result = await f.send(issue);
  assert.equal(result.code,"update_pending");
  assert.equal(result.prNumber,5);
  assert.deepEqual(f.writes,[]);
});
