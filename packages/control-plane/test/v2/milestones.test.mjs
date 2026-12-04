import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createBoardSync } from "../../src/v2/board-sync.mjs";
import { milestoneStatus, seedPlanFromEpic } from "../../src/v2/seed-plan.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";

const OBJECTIVE = `Scope: apps/**
## Workstreams
### M0 — Contracts
- [x] Write contracts
### M1 — Lead platform
- [ ] Schema
- [ ] Dashboard
- [ ] Acceptance: it works
### M2 — Generation
${Array.from({ length: 6 }, (_, i) => `- [ ] Gen bullet ${i + 1}`).join("\n")}
- [ ] Acceptance: three templates pass
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seos-ms-"));
  const store = createV2Store(join(dir, "m.sqlite"), { orgId: "org_ms" });
  const epic = store.createEpic({ title: "Epic", objective: OBJECTIVE, repoFullName: "o/r" });
  const status = () => milestoneStatus(store.getEpic(epic.id), store.listWorkstreams({ epicId: epic.id }));
  return { dir, store, epic, status, cleanup: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("milestone status walks not_started → draft → running → done, and flags next", () => {
  const { store, epic, status, cleanup } = setup();
  try {
    let s = status();
    assert.deepEqual(s.milestones.map((m) => [m.id, m.status, Boolean(m.next)]), [
      ["M0", "done", false],
      ["M1", "not_started", true],
      ["M2", "not_started", false],
    ]);
    assert.equal(s.draft, null);

    store.proposePlan(epic.id, seedPlanFromEpic(store.getEpic(epic.id), { milestone: "M1" }));
    s = status();
    assert.equal(s.milestones[1].status, "draft");
    assert.equal(s.draft.milestone, "M1");
    assert.deepEqual(s.draft.plan.workstreams.filter((w) => w.role !== "reviewer").length, 4, "acceptance is not a stream; 2 bullets + acceptance tests + wiring");

    store.approvePlan(epic.id, { actor: "owner" });
    s = status();
    assert.equal(s.milestones[1].status, "running");
    assert.deepEqual(s.milestones[1].progress, { merged: 0, total: 4 });
    assert.equal(s.draft, null);

    for (const w of store.listWorkstreams({ epicId: epic.id }).filter((w) => w.role !== "reviewer")) {
      store.markMerged(w.id, { actor: "owner" });
    }
    s = status();
    assert.equal(s.milestones[1].status, "merged_unaccepted", "merged PRs are not acceptance");
    assert.deepEqual(s.milestones[1].progress.unaccepted, ["Acceptance: it works"]);
    assert.equal(s.milestones[2].next, undefined, "the next milestone is not offered until M1 is accepted");

    store.refreshEpicFromIssue(epic.id, { objective: OBJECTIVE.replace("- [ ] Acceptance: it works", "- [x] Acceptance: it works") });
    s = status();
    assert.equal(s.milestones[1].status, "done");
    assert.equal(s.milestones[2].next, true);
  } finally {
    cleanup();
  }
});

test("seed keeps every implementation bullet (M2 has 6) plus the wiring stream", () => {
  const plan = seedPlanFromEpic({ objective: OBJECTIVE, repo: "o/r" }, { milestone: "M2" });
  assert.equal(plan.workstreams.filter((w) => w.role === "implementer").length, 7);
});

test("a merge found by board-sync polling triggers the milestone hook", async () => {
  const { store, epic, cleanup } = setup();
  const github = createMockGithubAdapter();
  const calls = [];
  const sync = createBoardSync({
    store, github, enabled: true, log: { log() {}, error() {} },
    onMerged: async (r) => calls.push(r.milestoneComplete.milestone),
  });
  try {
    store.proposePlan(epic.id, seedPlanFromEpic(store.getEpic(epic.id), { milestone: "M1", includeReviewers: false }));
    store.approvePlan(epic.id, { actor: "owner" });
    const impl = store.listWorkstreams({ epicId: epic.id });
    impl.forEach((w, i) => {
      store.bindWorkstreamGithub(w.id, { prRef: `https://github.com/o/r/pull/${i + 1}` });
      store.finishTerminalAttempt(w.id, { runRef: `r${i}` });
    });
    github.setPullRequestState("https://github.com/o/r/pull/1", { state: "closed", merged: true });
    await sync.runOnce();
    assert.deepEqual(calls, [], "milestone not complete yet");
    github.setPullRequestState("https://github.com/o/r/pull/2", { state: "closed", merged: true });
    await sync.runOnce();
    assert.deepEqual(calls, [], "wiring stream still open");
    // The owner ticks M1's acceptance line, so the last merge completes the milestone.
    store.refreshEpicFromIssue(epic.id, { objective: OBJECTIVE.replace("- [ ] Acceptance: it works", "- [x] Acceptance: it works") });
    github.setPullRequestState("https://github.com/o/r/pull/3", { state: "closed", merged: true });
    await sync.runOnce();
    assert.deepEqual(calls, [], "one stream still open");
    github.setPullRequestState("https://github.com/o/r/pull/4", { state: "closed", merged: true });
    await sync.runOnce();
    assert.deepEqual(calls, ["M1"]);
  } finally {
    cleanup();
  }
});

test("all PRs merged with an unticked acceptance line never rolls forward", async () => {
  const { store, epic, cleanup } = setup();
  const github = createMockGithubAdapter();
  const calls = [];
  const sync = createBoardSync({
    store, github, enabled: true, log: { log() {}, error() {} },
    onMerged: async (r) => calls.push(r.milestoneComplete.milestone),
  });
  try {
    store.proposePlan(epic.id, seedPlanFromEpic(store.getEpic(epic.id), { milestone: "M1", includeReviewers: false }));
    store.approvePlan(epic.id, { actor: "owner" });
    const impl = store.listWorkstreams({ epicId: epic.id });
    impl.forEach((w, i) => {
      store.bindWorkstreamGithub(w.id, { prRef: `https://github.com/o/r/pull/${i + 1}` });
      store.finishTerminalAttempt(w.id, { runRef: `r${i}` });
    });
    for (let i = 1; i <= impl.length; i += 1) {
      github.setPullRequestState(`https://github.com/o/r/pull/${i}`, { state: "closed", merged: true });
      await sync.runOnce();
    }
    assert.ok(store.listWorkstreams({ epicId: epic.id }).every((w) => w.state === "merged"));
    assert.deepEqual(calls, [], "merged is not accepted");
  } finally {
    cleanup();
  }
});

test("streams that finish without a PR count as done", () => {
  const epic = {
    objective: "### M0 — Research\n- [ ] Look into it\n### M1 — Build\n- [ ] Build it\n",
    plans: [{ revision: 1, approved: true, digest: "d", plan: { seed: { milestone: "M0" }, workstreams: [{ key: "A", role: "researcher" }] } }],
  };
  const s = milestoneStatus(epic, [{ key: "A", state: "completed", prRef: null }]);
  assert.equal(s.milestones[0].status, "done");
  assert.equal(s.milestones[1].next, true);
  const open = milestoneStatus(epic, [{ key: "A", state: "completed", prRef: "https://github.com/o/r/pull/1" }]);
  assert.equal(open.milestones[0].status, "running", "an unmerged PR is not done");
});

test("an Acceptance line with a verify command is proven by the gate at merge, no manual tick", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-ms-"));
  const store = createV2Store(join(dir, "m.sqlite"), { orgId: "org_ac" });
  try {
    const objective = OBJECTIVE.replace("- [ ] Acceptance: it works", "- [ ] Acceptance: it works (verify: `npm run smoke`)");
    const epic = store.createEpic({ title: "Epic", objective, repoFullName: "o/r" });
    const plan = seedPlanFromEpic(store.getEpic(epic.id), { milestone: "M1", includeReviewers: false });
    assert.deepEqual(plan.acceptance[0], { id: "AC-001", requirement: "it works", verification: { type: "command", command: "npm run smoke" }, blocking: true });
    const ownerKey = plan.workstreams.find((w) => w.acceptance?.length).key;
    assert.deepEqual(plan.workstreams.find((w) => w.key === ownerKey).acceptanceChecks, [{ id: "AC-001", command: "npm run smoke" }]);
    store.proposePlan(epic.id, plan);
    store.approvePlan(epic.id, { actor: "owner" });
    const all = store.listWorkstreams({ epicId: epic.id });
    const owner = all.find((w) => w.key === ownerKey);

    // Dependencies merge first; then the owner stream runs through a remote launch whose gate passed AC-001.
    for (const w of all.filter((w) => w.id !== owner.id)) store.markMerged(w.id, { actor: "owner" });
    store.db.prepare("UPDATE workstreams SET state = 'ready' WHERE id = ?").run(owner.id);
    store.bindWorkstreamGithub(owner.id, { prRef: "https://github.com/o/r/pull/9" }); // has a PR to merge
    const claim = store.claimWorkstream(owner.id, { holder: "t" });
    store.enqueueRemoteLaunch({ workstreamId: owner.id, epicId: epic.id, correlationId: claim.correlationId, leaseId: claim.leaseId, attemptId: claim.attemptId, intent: { role: "implementer", label: "GLM 5.3" } });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const launch = store.claimRemoteLaunch("mac-1");
    store.completeRemoteLaunch(
      launch.id,
      { ok: true, runRef: "run_1", sessionRef: "s1", verification: { status: "passed", headSha: "c".repeat(40), results: [], criteria: [{ id: "AC-001", status: "passed", exitCode: 0 }] } },
      { workerId: "mac-1" }
    );
    const status = () => milestoneStatus(store.getEpic(epic.id), store.listWorkstreams({ epicId: epic.id }), store.provenCriteria(epic.id));
    assert.equal(status().milestones[1].status, "running", "owner not merged yet");
    store.markMerged(owner.id, { actor: "owner" });
    assert.equal(status().milestones[1].status, "done", "gate evidence proves the criterion");
    assert.equal(milestoneStatus(store.getEpic(epic.id), store.listWorkstreams({ epicId: epic.id })).milestones[1].status, "merged_unaccepted", "without evidence it stays open");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
