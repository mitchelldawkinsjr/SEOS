import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { boardStatus, epicBoardStatus, createBoardSync } from "../../src/v2/board-sync.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

test("boardStatus maps SEOS state + PR to swimlanes", () => {
  assert.equal(boardStatus({ state: "ready" }), "Todo");
  assert.equal(boardStatus({ state: "blocked_dependency" }), "Todo");
  assert.equal(boardStatus({ state: "failed" }), "Todo");
  assert.equal(boardStatus({ state: "leased" }), "In Progress");
  assert.equal(boardStatus({ state: "running" }), "In Progress");
  assert.equal(boardStatus({ state: "completed", prRef: "u" }, { state: "open" }), "Review");
  assert.equal(boardStatus({ state: "completed", prRef: "u" }, null), "Review");
  assert.equal(boardStatus({ state: "completed", prRef: "u" }, { state: "closed", merged: true }), "Done");
  assert.equal(boardStatus({ state: "completed", prRef: "u" }, { state: "closed", merged: false }), "Todo");
  assert.equal(boardStatus({ state: "completed" }), "Done"); // reviewer / no-change run
  assert.equal(boardStatus({ state: "merged" }), "Done");
});

test("epicBoardStatus follows children", () => {
  assert.equal(epicBoardStatus(["Todo", "Todo"]), "Todo");
  assert.equal(epicBoardStatus(["Done", "In Progress"]), "In Progress");
  assert.equal(epicBoardStatus(["Done", "Review"]), "Review");
  assert.equal(epicBoardStatus(["Done", "Todo"]), "In Progress");
  assert.equal(epicBoardStatus(["Done", "Done"]), "Done");
});

test("board sync moves cards through the lifecycle and reconciles merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-board-"));
  const store = createV2Store(join(dir, "b.sqlite"), { orgId: "org_board" });
  const github = createMockGithubAdapter();
  const sync = createBoardSync({ store, github, enabled: true, log: { log() {}, error() {} } });
  try {
    const epic = store.createEpic({ title: "Board", objective: "lanes", githubIssueRef: "o/r#1" });
    store.proposePlan(epic.id, {
      objective: "lanes",
      workstreams: [{ key: "A", role: "implementer", scopeGlobs: ["docs/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    store.bindWorkstreamGithub(ws.id, { githubIssueRef: "o/r#2" });
    const lane = (ref) => [...github.statusWrites].reverse().find((w) => w.githubIssueRef === ref)?.status;

    await sync.runOnce();
    assert.equal(lane("o/r#2"), "Todo");
    assert.equal(lane("o/r#1"), "Todo");

    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    await createScheduler({ store, adapter: createMockAdapter(), execution: "remote" }).tick({ holder: "t" });
    await sync.runOnce();
    assert.equal(lane("o/r#2"), "In Progress");
    assert.equal(lane("o/r#1"), "In Progress");

    const writes = github.statusWrites.length;
    await sync.runOnce();
    assert.equal(github.statusWrites.length, writes, "unchanged lanes are not rewritten");

    const launch = store.claimRemoteLaunch("mac-1");
    store.completeRemoteLaunch(
      launch.id,
      { ok: true, runRef: "r", state: "terminal", prRef: "https://github.com/o/r/pull/9", branch: "b" },
      { workerId: "mac-1" }
    );
    await sync.runOnce();
    assert.equal(lane("o/r#2"), "Review");
    assert.equal(lane("o/r#1"), "Review");

    github.setPullRequestState("https://github.com/o/r/pull/9", { state: "closed", merged: true });
    await sync.runOnce();
    assert.equal(lane("o/r#2"), "Done");
    assert.equal(lane("o/r#1"), "Done");
    assert.equal(store.getWorkstream(ws.id).state, "merged");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("board sync binds a PR opened outside the worker via its workstream marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-board-disc-"));
  const store = createV2Store(join(dir, "d.sqlite"), { orgId: "org_disc" });
  const github = createMockGithubAdapter();
  const sync = createBoardSync({ store, github, enabled: true, log: { log() {}, error() {} } });
  try {
    const epic = store.createEpic({ title: "Disc", objective: "x", repoFullName: "o/r" });
    store.proposePlan(epic.id, {
      objective: "x",
      workstreams: [{ key: "E", role: "implementer", scopeGlobs: ["docs/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    store.bindWorkstreamGithub(ws.id, { githubIssueRef: "o/r#3" });
    store.finishTerminalAttempt(ws.id, { runRef: "r" });
    github.setWorkstreamPullRequest(ws.id, { url: "https://github.com/o/r/pull/11", head: "m1/lead-store-schema", state: "open" });
    await sync.runOnce();
    const bound = store.getWorkstream(ws.id);
    assert.equal(bound.prRef, "https://github.com/o/r/pull/11");
    assert.equal(bound.branch, "m1/lead-store-schema");
    assert.equal([...github.statusWrites].reverse().find((w) => w.githubIssueRef === "o/r#3").status, "Review");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("board sync never adopts improvement PR carrying a malicious workstream marker",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"seos-board-improvement-"));
  const store=createV2Store(join(dir,"d.sqlite"),{orgId:"org_improvement_disc"});
  const github=createMockGithubAdapter();
  const sync=createBoardSync({store,github,enabled:true,log:{log(){},error(){}}});
  try{
    const epic=store.createEpic({title:"Unrelated",objective:"x",repoFullName:"o/r"});
    store.proposePlan(epic.id,{objective:"x",workstreams:[{key:"E",role:"implementer",scopeGlobs:["docs/**"]}],dependencies:[]});
    store.approvePlan(epic.id,{actor:"owner"});
    const ws=store.listWorkstreams({epicId:epic.id})[0];
    store.bindWorkstreamGithub(ws.id,{githubIssueRef:"o/r#3"});
    store.finishTerminalAttempt(ws.id,{runRef:"r"});
    github.setWorkstreamPullRequest(ws.id,{url:"https://github.com/o/r/pull/88",head:"seos-improve/directed-"+"a".repeat(24),state:"closed",merged:true,body:"seos:workstream:"+ws.id+" seos:improvement:imp_123"});
    await sync.runOnce();
    assert.equal(store.getWorkstream(ws.id).prRef,null);
    assert.notEqual(store.getWorkstream(ws.id).state,"merged");
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
