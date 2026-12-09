import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupReview, eventCandidates, leasedDeleteArgs, matchesEventPull, unfinishedClaims } from "./cleanup-template-review.mjs";

const repoName = "org/templates", repo = "/repos/" + repoName;
const digest = "a".repeat(64), initial = "b".repeat(40), source = "c".repeat(40), updated = "d".repeat(40);
const claimBranch = "geefox-community-" + digest, reviewBranch = "geefox-review-" + digest;
const actions = {id:41898282, login:"github-actions[bot]",type:"Bot"}, author = {id:8,login:"Ada",type:"User"};
const app = {id:777,login:"installed-app[bot]",type:"Bot"};
function fixture({ legacy=false, withoutReview=false, withoutClaim=false, githubActions=false }={}) {
  const kind = legacy ? "geefox-template-" + digest : reviewBranch;
  const claim = { winnerIssue:9, owner:"Ada", commit:source, fork:"Ada/templates", ...(legacy ? {} : { prSource:"community" }) };
  const pull = { number:14, state:"closed", merged_at:"2026-02-06", created_at:"2026-02-04", user:legacy?author:githubActions?actions:app,
    head:{ref:kind, sha:legacy?source:initial,repo:legacy?{id:20,full_name:claim.fork,owner:author}:{id:6}},
    base:{repo:{id:6},ref:"main"}, body:"GeeFox template submission #9" };
  const issue = {number:9,user:author,title:"GeeFox template submission: "+digest,
    body:JSON.stringify({protocol:"geefox-template-submission-v1",fingerprint:digest,commit:source,fork:claim.fork})};
  const receipt = legacy ? {state:"claimed",winnerIssue:9,owner:claim.owner,commit:source} :
    githubActions ? {state:"created",prNumber:14} : {state:"created",prNumber:14,prAuthorId:777,winnerIssue:9,reviewState:"merged"};
  const open=[], refs=new Map(), receipts=[receipt], writes=[];
  if (!withoutClaim) refs.set(claimBranch,initial);
  if (!legacy && !withoutReview) refs.set(reviewBranch,initial);
  const commit={sha:initial,author:actions,parents:[{sha:"e".repeat(40)}],
    commit:{message:"GeeFox template claim "+digest+"\n\n"+JSON.stringify(claim),tree:{sha:"tree"},
      committer:{date:"2026-02-01"},verification:{verified:true}}};
  let returnPulls = 0;
  async function request(path) {
    const url=new URL(path,"https://api.github.com"), p=url.pathname;
    if (p===repo) return {id:6, default_branch:"main"};
    if (p===repo+"/pulls/14") {
      returnPulls++;
      if (returnPulls===2 && f.reopen) pull.state="open";
      return structuredClone(pull);
    }
    if (p.startsWith(repo+"/git/ref/heads/")) {
      const ref=p.split("/").at(-1);
      if (!refs.has(ref)) throw Object.assign(new Error("already removed"),{status:404});
      return {object:{sha:refs.get(ref)}};
    }
    if (p===repo+"/commits/"+initial) return commit;
    if (p===repo+"/git/commits/"+commit.parents[0].sha) return {tree:{sha:"tree"}};
    if (p===repo+"/issues/9") return issue;
    if (p===repo+"/issues/9/comments") return receipts.map(r=>({user:actions,body:"<!-- geefox-template-result-v1 -->\n"+JSON.stringify(r)}));
    if (p===repo+"/pulls/14/commits") return [{sha:source},{sha:updated}];
    if (p===repo+"/pulls") return url.searchParams.get("state")==="all"?[pull]:open;
    assert.fail("Unexpected request "+path);
  }
  const remove = async (deletes)=>{ writes.push(deletes); for(const {ref} of deletes) refs.delete(ref.split("/").at(-1)); };
  const run=(dryRun=false)=>cleanupReview(request,repoName,14,{dryRun, remove});
  const f = {run,pull,receipts,refs,open,writes,commit,issue}; return f;
}

test("verified upstream refs are reported in dry-run, deleted once and absent on retries",async()=>{
  const f=fixture();
  assert.equal((await f.run(true)).action,"would delete");
  assert.deepEqual(f.writes,[]);
  const out=await f.run();
  assert.deepEqual(out.refs,[reviewBranch,claimBranch].map(branch=>({ref:"refs/heads/"+branch,sha:initial})));
  assert.equal((await f.run()).action,"kept");
  assert.equal(f.writes.length,1);
});

test("resumes a partial cleanup or GitHub automatic head deletion, including historical Actions PRs",async()=>{
  for(const flags of [{withoutReview:true,githubActions:true},{withoutReview:true},{withoutClaim:true}]) {
    const f=fixture(flags), out=await f.run();
    assert.equal(out.action,"deleted");
    assert.equal(out.refs.length,1);
  }
});

test("a legacy fork whose head merged main can only remove its upstream claim",async()=>{
  const f=fixture({legacy:true}); f.pull.head.sha=updated;
  assert.deepEqual((await f.run()).refs,[{ref:"refs/heads/"+claimBranch,sha:initial}]);
});

test("open, reopened, advanced, unsigned, unrelated or in-use branches are preserved",async()=>{
  for(const change of [
    f=>{f.pull.state="open";}, f=>{f.reopen=true;}, f=>{f.pull.head.sha=updated;}, f=>{f.refs.set(reviewBranch,updated);},
    f=>{f.pull.head.ref="maintainer-feature";}, f=>{f.commit.commit.verification.verified=false;}, f=>{f.issue.user={...author,id:0};},
    f=>{f.receipts[0].prNumber=50;}, f=>{f.receipts[0].prAuthorId=80;}, f=>{f.receipts[0].reviewState="open";},
    f=>{f.receipts[0].claimSha=updated;}, f=>{f.open.push({number:50,base:{repo:{id:6},ref:claimBranch}});},
    f=>{f.open.push({number:50,head:{repo:{id:6},ref:reviewBranch}});},
  ]) {
    const f=fixture();change(f);assert.equal((await f.run()).action,"kept");assert.deepEqual(f.writes,[]);
  }
});

test("fork claim cleanup requires the original user and receipt; it only visits upstream refs",async()=>{
  const f=fixture({legacy:true});f.pull.user=app;assert.equal((await f.run()).action,"kept");
  const g=fixture({legacy:true});g.receipts[0].commit=updated;assert.equal((await g.run()).action,"kept");
});

test("workflow metadata is just a numeric candidate",()=>{
  assert.deepEqual(eventCandidates({workflow_run:{pull_requests:[{number:14}],display_title:"GeeFox review event PR 42"}}),[14]);
  assert.deepEqual(eventCandidates({workflow_run:{pull_requests:[],display_title:"GeeFox review event PR 14"}}),[14]);
  assert.deepEqual(eventCandidates({workflow_run:{display_title:"untrusted 14/extra"}}),[]);
});

test("fork notification titles cannot target an unrelated or historical PR",()=>{
  const f=fixture(), cutoff=Date.parse("2026-02-05"); f.pull.closed_at="2026-02-06";
  const run={event:"pull_request",repository:{id:6},pull_requests:[],head_repository:{id:6},head_branch:f.pull.head.ref,head_sha:initial};
  assert.equal(matchesEventPull(run,f.pull,cutoff),true);
  assert.equal(matchesEventPull({...run,head_sha:updated},f.pull,cutoff),false);
  assert.equal(matchesEventPull({...run,repository:{id:30}},f.pull,cutoff),false);
  assert.equal(matchesEventPull({...run,pull_requests:[{number:14}]},{...f.pull,closed_at:"2026-02-01"},cutoff),false);
});

test("scheduled reconciliation only includes claims completed after the notification workflow was enabled",async()=>{
  const f=fixture(), pulls=[{number:4,closed_at:"2026-02-01"},{number:14,closed_at:"2026-02-06"},{number:17,closed_at:null}];
  const request = async path=>{
    if (path===repo) return {owner:{login:"org"},default_branch:"main"};
    if (path===repo+"/actions/workflows/template-review-event.yml") return {created_at:"2026-02-05"};
    if (path===repo+"/git/matching-refs/heads/geefox-community-") return [{ref:"refs/heads/"+claimBranch,object:{sha:initial}}];
    if (path===repo+"/commits/"+initial) return f.commit;
    if (path.startsWith(repo+"/pulls?")) return pulls;
    assert.fail("Unexpected request "+path);
  };
  const ids=[];
  for await (const id of unfinishedClaims(request,repoName)) ids.push(id);
  assert.deepEqual(ids,[14]);
});

test("a real Git push with a stale lease cannot delete a newly advanced ref or its companion",async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),"geefox-ref-lease-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const local=join(dir,"working"), remote=join(dir,"upstream.git");
  execFileSync("git",["init","-q","--bare",remote]);execFileSync("git",["init","-q",local]);
  const git=(...args)=>execFileSync("git",args,{cwd:local,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("config","user.name","Fixture");git("config","user.email","fixture@example.test");
  git("-c","commit.gpgsign=false","commit","-qm","first","--allow-empty");
  const one=git("rev-parse","HEAD");
  const branches=[claimBranch,reviewBranch].map(name=>"refs/heads/"+name);
  git("push",remote,...branches.map(ref=>"HEAD:"+ref));
  git("-c","commit.gpgsign=false","commit","-qm","new","--allow-empty");
  git("push",remote,"HEAD:"+branches[1]);
  assert.throws(()=>git(...leasedDeleteArgs(remote,branches.map(ref=>({ref,sha:one})))));
  assert.equal(git("ls-remote",remote,...branches).split("\n").length,2);
  const two=git("rev-parse","HEAD");
  git(...leasedDeleteArgs(remote,[{ref:branches[0],sha:one},{ref:branches[1],sha:two}]));
  assert.equal(git("ls-remote",remote,...branches),"");
});
