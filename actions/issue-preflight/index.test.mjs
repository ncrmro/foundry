import test from "node:test";
import assert from "node:assert/strict";
import {chooseBranch, preflight, render} from "./index.mjs";

function fixture(defaultBranch = "main", stateBranch = "foundry-state") {
  const issue = {number: 42, title: "docs: Fix API links", html_url: "https://example.com/org/repo/issues/42",
    state: "open", assignees: [], labels: []};
  const files = new Map();
  const branchPaths = [];
  const branches = new Map([[defaultBranch, {commit:{id:"a".repeat(40)}}], [stateBranch, {}]]);
  async function api(method, path, data) {
    if (path === "") return {default_branch: defaultBranch};
    if (path === "issues/42") return issue;
    if (path.startsWith("branches/")) {
      branchPaths.push(path);
      return branches.get(decodeURIComponent(path.slice(9)));
    }
    if (path === "branches") {
      assert(!branches.has(data.new_branch_name));
      const ref = {commit:{id:data.old_ref_name}};
      branches.set(data.new_branch_name, ref);
      return ref;
    }
    assert(path.startsWith("contents/issues/42/"));
    if (method === "GET") return files.get(path.split("?")[0]);
    if (files.has(path)) throw Error("duplicate");
    files.set(path, data);
  }
  /** @param {boolean | "start"} [consume] */
  const run = (action, id, consume = false) => preflight({api, event:{issue, action}, run:id, consume: consume === true, start: consume === "start", state: stateBranch,
    reserveBranch: async receipt => {
      branches.set(receipt.branch, {commit:{id:receipt.base}});
      files.set("contents/issues/42/receipt.json",{content:Buffer.from(JSON.stringify(receipt)).toString("base64")});
    }, policy:{dispatch:true}});
  return {issue, branches, branchPaths, files, run};
}
test("branch lookups preserve slashes and escape reserved characters within segments", async () => {
  const {branchPaths, run} = fixture("release/stable#1%", "foundry/state#1%");
  await run("opened", 1);
  assert.deepEqual(branchPaths, [
    "branches/foundry/state%231%25",
    "branches/release/stable%231%25",
    "branches/doc/issue-42-fix-api-links",
    "branches/doc/issue-42-fix-api-links",
  ]);
});

test("stable receipt, no open claim, one assigned claim", async () => {
  const {issue,branches,run} = fixture();
  const first = await run("opened", 1);
  assert.equal(first.claimed,false);
  assert.equal(first.packet.branch,"doc/issue-42-fix-api-links");
  issue.title = "fix: renamed";
  issue.assignees = [{login:"foundry"}];
  const second = await run("assigned",2);
  assert.equal(second.pending,true);
  // Lose the first output. A replay still offers the same pending work.
  assert.equal((await run("assigned",3)).pending,true);
  assert.equal((await run("assigned",4,true)).claimed,true);
  assert.equal((await run("assigned",5,true)).claimed,false);
  assert.equal(second.packet.branch,first.packet.branch);
  assert.match(render(second.packet), /Assigned: foundry/);
  assert.equal((await run("assigned",3)).claimed,false);
  assert.equal(branches.size,3);
});
test("trusted labels, fallback, slug bounds", () => {
  assert.equal(chooseBranch({number:1,title:"fix: !",labels:[{name:"type: docs"}]}).branch,"doc/issue-1-task");
  assert.equal(chooseBranch({number:1,title:"中文"}).branch,"chore/issue-1-task");
  assert.equal(chooseBranch({number:1,title:"x".repeat(100)}).branch,"chore/issue-1-"+"x".repeat(60));
});
test("unowned branch, missing ref, hold", async () => {
  const {issue,branches,run} = fixture();
  const {branch} = chooseBranch(issue);
  branches.set(branch,{});
  await assert.rejects(run("opened",1),/Unowned/);
  branches.delete(branch);
  issue.labels = [{name:"hold"}];
  issue.assignees = [{login:"foundry"}];
  assert.equal((await run("assigned",2)).claimed,false);
  branches.delete(branch);
  await assert.rejects(run("opened",3),/Missing/);
});
test("unassignment refreshes without creating a ref or authorizing stale events", async () => {
  const {issue,branches,run} = fixture();
  assert.equal((await run("unassigned",1)).claimed,false);
  assert.equal(branches.size,2);
  issue.assignees = [{login:"developer"}];
  const first = await run("opened",2);
  issue.assignees = [];
  const refreshed = await run("unassigned",3);
  assert.deepEqual(refreshed.packet.assignees,[]);
  assert.equal(refreshed.packet.base, first.packet.base);
  assert.equal((await run("assigned",4)).claimed,false);
});

import {authorize} from "./research.mjs";
import {createHash} from "node:crypto";
test("only approved sanitized research reaches static planning", () => {
  const dir = "questions/RQ-0042-example";
  const boundary = "sanitized-external-ok";
  const p = {version:1, directory:dir, question:"Which methods work?", areas:["methods","limits"],
    data_boundary:boundary, pii:false, private_sources:false, publish:true};
  function check(overrides, grant={}) {
    const raw = JSON.stringify({...p,...overrides});
    const sha256 = createHash("sha256").update(raw).digest("hex");
    return authorize(raw,dir,{[dir]:{sha256,model:"model-a",paid:false,...grant}},boundary);
  }
  assert.equal(check({}).items,JSON.stringify(p.areas));
  for (const invalid of [{pii:true},{private_sources:true},{publish:false},{data_boundary:null},{areas:[]}])
    assert.throws(() => check(invalid));
  assert.throws(() => check({}, {paid:true}));
  assert.throws(() => check({}, {sha256:"stale"}));
});

import {reserve} from "./reserve.mjs";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
test("atomic reservation survives lost response and failed push cannot orphan a branch", t => {
  const remote = mkdtempSync(join(tmpdir(),"preflight-test-"));
  t.after(() => rmSync(remote,{recursive:true,force:true}));
  const git = (...args) => execFileSync("git",args,{cwd:remote,encoding:"utf8"}).trim();
  git("init","-q","-b","main");
  git("-c","user.name=Test","-c","user.email=test@example.com","commit","--allow-empty","-qm","initial");
  git("branch","foundry-state");
  const receipt = {branch:"fix/issue-42-title",issue:42,base:git("rev-parse","HEAD")};
  git("config","receive.advertiseAtomic","false");
  assert.throws(() => reserve(remote,"",receipt,"foundry-state"));
  assert.equal(git("branch","--list",receipt.branch),"");
  assert.equal(git("rev-parse","foundry-state"),receipt.base);
  git("config","receive.advertiseAtomic","true");
  reserve(remote,"",receipt,"foundry-state");
  assert.equal(git("rev-parse",receipt.branch),receipt.base);
  assert.deepEqual(JSON.parse(git("show","foundry-state:issues/42/receipt.json")),receipt);
  assert.throws(() => reserve(remote,"",receipt,"foundry-state"),/Concurrent/);
});

test("lost claim response can be recovered by its run only and starts once", async () => {
  const {issue,run} = fixture();
  issue.assignees = [{login:"foundry"}];
  await run("assigned",1);
  await run("assigned",2,true); // discard acknowledgement
  assert.equal((await run("assigned",3,true)).claimed,false);
  assert.equal((await run("assigned",2,true)).claimed,true);
  assert.equal((await run("assigned",3,"start")).started,false);
  assert.equal((await run("assigned",2,"start")).started,true);
  assert.equal((await run("assigned",2,"start")).started,false);
  assert.equal((await run("assigned",2,true)).claimed,false);
});
test("same-run recovery escalates after two attempts", async () => {
  const {issue,run} = fixture();
  issue.assignees = [{login:"foundry"}];
  await run("assigned",1);
  for (let i=0; i<3; i++) await run("assigned",2,true);
  await assert.rejects(run("assigned",2,true), /exhausted/);
});
