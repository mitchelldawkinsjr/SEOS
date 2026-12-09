import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createBoardSync } from "../../src/v2/board-sync.mjs";
import { milestoneStatus, seedPlanFromEpic } from "../../src/v2/seed-plan.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-merge-race-"));
  const store = createV2Store(join(dir, "db.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const epic = store.createEpic({ title: "Race", objective: "Scope: apps/**\n### M1 — Build\n- [ ] One\n- [ ] Two\n### M2 — Next\n- [ ] Next", repoFullName: "o/r" });
  const plan = seedPlanFromEpic(epic, { milestone: "M1", includeReviewers: false });
  store.proposePlan(epic.id, plan);
  store.approvePlan(epic.id, { actor: "owner" });
  return { store, epic, plan };
}
function launch(store, epic, ws, worker = "mac") {
  const claim = store.claimWorkstream(ws.id, { holder: "test" });
  store.enqueueRemoteLaunch({ workstreamId: ws.id, epicId: epic.id, correlationId: claim.correlationId, leaseId: claim.leaseId, attemptId: claim.attemptId, intent: { repo: "o/r" } });
  store.upsertWorkerHeartbeat({ id: worker, busy: false });
  return { claim, remote: store.claimRemoteLaunch(worker) };
}
test("merge fences a held worker and late success/failure cannot resurrect it", (t) => {
  const { store, epic } = fixture(t);
  const ws = store.listWorkstreams({ epicId: epic.id }).find(w => w.state === "ready");
  const { claim, remote } = launch(store, epic, ws);
  const prRef = "https://github.com/o/r/pull/1";
  store.bindWorkstreamGithub(ws.id, { prRef });
  const merged = store.ingestWebhook({ deliveryId: "merge-1", event: "pull_request", payload: { action: "closed", pull_request: { merged: true, html_url: prRef, body: "seos:workstream:" + ws.id } } });
  assert.equal(merged.action, "merged");
  assert.equal(store.isRemoteLaunchHeld(remote.id, "mac"), false);
  assert.equal(store.heartbeatRemoteLaunch(remote.id, "mac"), false);
  assert.equal(store.completeRemoteLaunch(remote.id, { ok: true, runRef: "late", prRef: "https://github.com/o/r/pull/2" }, { workerId: "mac" }).duplicate, true);
  assert.equal(store.failLaunch(claim.correlationId).stale, true);
  assert.equal(store.reconcileLaunch(claim.correlationId, { discoveredRunRef: "late" }).status, "stale");
  assert.throws(() => store.claimWorkstream(ws.id), /not claimable/);
  assert.throws(() => store.bindWorkstreamGithub(ws.id, { prRef: "https://github.com/o/r/pull/2" }), /immutable/);
  assert.equal(store.getWorkstream(ws.id).state, "merged");
  assert.equal(store.getWorkstream(ws.id).prRef, prRef);
  assert.equal(store.claimRemoteLaunch("mac"), null);
});
test("missed webhook: board polling reconciles a merged PR while repair is in flight", async (t) => {
  const { store, epic } = fixture(t);
  const ws = store.listWorkstreams({ epicId: epic.id }).find(w => w.state === "ready");
  const { remote } = launch(store, epic, ws);
  const prRef = "https://github.com/o/r/pull/1";
  store.bindWorkstreamGithub(ws.id, { prRef });
  const github = createMockGithubAdapter();
  github.setPullRequestState(prRef, { state: "closed", merged: true });
  const sync = createBoardSync({ store, github, enabled: true, log: { log() {}, error() {} } });
  await sync.runOnce();
  assert.equal(store.getWorkstream(ws.id).state, "merged");
  assert.equal(store.isRemoteLaunchHeld(remote.id, "mac"), false);
});
test("missed webhook: PR polling reconciles merges without a GitHub Project", async (t) => {
  const { store, epic } = fixture(t);
  const ws = store.listWorkstreams({ epicId: epic.id }).find(w => w.state === "ready");
  const { remote } = launch(store, epic, ws);
  const prRef = "https://github.com/o/r/pull/1";
  store.bindWorkstreamGithub(ws.id, { prRef, githubIssueRef: "o/r#2" });
  const github = createMockGithubAdapter();
  github.projectConfigured = false;
  github.setPullRequestState(prRef, { state: "closed", merged: true });
  const sync = createBoardSync({ store, github, log: { log() {}, error() {} } });
  t.after(() => sync.stop());
  const status = sync.start();
  assert.equal(status.enabled, false);
  assert.equal(status.reconciliationEnabled, true);
  assert.equal(status.running, true);
  const result = await sync.runOnce();
  assert.equal(result.ok, true);
  assert.equal(store.getWorkstream(ws.id).state, "merged");
  assert.equal(store.isRemoteLaunchHeld(remote.id, "mac"), false);
  assert.deepEqual(github.statusWrites, []);
});
test("unfinished integration cannot be skipped by manually seeding the next milestone", (t) => {
  const { store, epic } = fixture(t);
  const all = store.listWorkstreams({ epicId: epic.id });
  const wiring = all.find(w => /wire/i.test(w.title));
  assert.ok(wiring);
  for (const ws of all.filter(w => w.id !== wiring.id)) store.markMerged(ws.id, { actor: "owner" });
  store.finishTerminalAttempt(wiring.id, { runRef: "no-pr" });
  const status = milestoneStatus(store.getEpic(epic.id), store.listWorkstreams({ epicId: epic.id }));
  assert.equal(status.milestones[0].status, "running");
  const next = seedPlanFromEpic(store.getEpic(epic.id), { milestone: "M2", usedKeys: store.listUsedWorkstreamKeys(epic.id) });
  assert.throws(() => store.proposePlan(epic.id, next), /M1 is running/);
  store.markMerged(wiring.id, { actor: "owner" });
  assert.doesNotThrow(() => store.proposePlan(epic.id, next));
});

test("a reviewer of an already merged target is retired without a fake approval", (t) => {
  const { store } = fixture(t);
  const epic = store.createEpic({ title: "Reviewer cleanup", objective: "Review", repoFullName: "o/r" });
  store.proposePlan(epic.id, { objective: "Review", workstreams: [
    { key: "F", role: "implementer", scopeGlobs: ["src/**"] },
    { key: "J", role: "reviewer", reviewsKey: "F", scopeGlobs: ["src/**"] }
  ], dependencies: [{ from: "F", to: "J" }] });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = key => store.listWorkstreams({ epicId: epic.id }).find(w => w.key === key);
  store.markMerged(ws("F").id, { actor: "owner" });
  const reviewer = ws("J");
  const { remote } = launch(store, epic, reviewer);
  assert.deepEqual(store.retireMergedReviewers(), [reviewer.id]);
  assert.equal(ws("J").state, "cancelled");
  assert.equal(store.isRemoteLaunchHeld(remote.id, "mac"), false);
  assert.equal(store.latestReviewVerdict(ws("F").id), null);
  assert.deepEqual(store.retireMergedReviewers(), []);
});

test("a verification-author without a merged PR cannot unblock runtime or later milestones", (t) => {
  const { store } = fixture(t);
  const epic = store.createEpic({ title: "Verification first", objective: "### M1 — Tests\n- [ ] Tests\n### M2 — Build\n- [ ] Build", repoFullName: "o/r" });
  store.proposePlan(epic.id, { objective: "Tests", seed: { milestone: "M1" }, workstreams: [
    { key: "A", role: "verification-author", scopeGlobs: ["tests/**"] },
    { key: "B", role: "implementer", scopeGlobs: ["src/**"] }
  ], dependencies: [{ from: "A", to: "B", condition: "merged" }] });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = key => store.listWorkstreams({ epicId: epic.id }).find(w => w.key === key);
  store.finishTerminalAttempt(ws("A").id, { runRef: "no-pr" });
  assert.equal(ws("B").state, "blocked_dependency");
  assert.throws(() => store.claimWorkstream(ws("B").id), /blocked on dependency/);
  assert.equal(milestoneStatus(store.getEpic(epic.id), store.listWorkstreams({ epicId: epic.id })).milestones[0].progress.merged, 0);
  assert.equal(store.rerunWorkstream(ws("A").id).state, "ready");
  store.markMerged(ws("A").id, { actor: "owner" });
  assert.equal(ws("B").state, "ready");
});
