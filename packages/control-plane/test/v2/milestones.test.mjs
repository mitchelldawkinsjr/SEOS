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
    assert.deepEqual(s.draft.plan.workstreams.filter((w) => w.role !== "reviewer").length, 3, "acceptance is not a stream; 2 bullets + wiring");

    store.approvePlan(epic.id, { actor: "owner" });
    s = status();
    assert.equal(s.milestones[1].status, "running");
    assert.deepEqual(s.milestones[1].progress, { merged: 0, total: 3 });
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
