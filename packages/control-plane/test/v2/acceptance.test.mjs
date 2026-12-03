import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { restoreV2Db } from "../../src/v2/db.mjs";
import { createStore as createLegacyStore } from "../../src/store.mjs";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "seos-v2-"));
  const dbPath = join(dir, "test.sqlite");
  const store = createV2Store(dbPath, { orgId: "org_test" });
  let closed = false;
  return {
    dir,
    dbPath,
    store,
    cleanup() {
      if (!closed) {
        try {
          store.close();
        } catch {
          /* already closed */
        }
        closed = true;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("createEpic persists githubIssueRef from sandbox ingest", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({
      title: "Ingest",
      objective: "link issue",
      githubIssueRef: "mitchelldawkinsjr/seos-v2-sandbox#9",
    });
    assert.equal(epic.githubIssueRef, "mitchelldawkinsjr/seos-v2-sandbox#9");
    assert.equal(store.getEpic(epic.id).githubIssueRef, epic.githubIssueRef);
  } finally {
    cleanup();
  }
});

test("E01: no claim until plan digest approved", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({
      title: "E01",
      objective: "gate execution",
    });
    store.proposePlan(epic.id, {
      objective: "gate execution",
      workstreams: [{ key: "A", title: "A", scopeGlobs: ["packages/a/**"] }],
      dependencies: [],
    });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    assert.throws(() => store.claimWorkstream(ws.id), (err) => err.code === "E01");
    store.approvePlan(epic.id, { actor: "owner" });
    const claim = store.claimWorkstream(ws.id);
    assert.ok(claim.leaseId);
  } finally {
    cleanup();
  }
});

test("E02: DAG — C waits for A merge; A and B independent", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E02", objective: "dag" });
    store.proposePlan(epic.id, {
      objective: "dag",
      workstreams: [
        { key: "A", scopeGlobs: ["a/**"] },
        { key: "B", scopeGlobs: ["b/**"] },
        { key: "C", scopeGlobs: ["c/**"] },
      ],
      dependencies: [{ from: "A", to: "C", condition: "merged" }],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const byKey = Object.fromEntries(
      store.listWorkstreams({ epicId: epic.id }).map((w) => [w.key, w])
    );
    assert.equal(byKey.A.state, "ready");
    assert.equal(byKey.B.state, "ready");
    assert.equal(byKey.C.state, "blocked_dependency");
    store.claimWorkstream(byKey.A.id);
    store.claimWorkstream(byKey.B.id);
    assert.throws(() => store.claimWorkstream(byKey.C.id), (err) => err.code === "E02");
    store.markMerged(byKey.A.id);
    const c2 = store.getWorkstream(byKey.C.id);
    assert.equal(c2.state, "ready");
    assert.ok(store.claimWorkstream(byKey.C.id).leaseId);
  } finally {
    cleanup();
  }
});

test("E03/E04: overlapping scope blocks; unique lease", () => {
  const { store, cleanup } = tempStore();
  try {
    // One plan can't hold overlapping parallel writers (E_NOT_PARALLEL), so the
    // runtime lock guards two epics on the same repo.
    const [a, b] = ["A", "B"].map((key) => {
      const epic = store.createEpic({ title: `E03 ${key}`, objective: "scope" });
      store.proposePlan(epic.id, { objective: "scope", workstreams: [{ key, scopeGlobs: ["packages/shared/**"] }], dependencies: [] });
      store.approvePlan(epic.id, { actor: "owner" });
      return store.listWorkstreams({ epicId: epic.id })[0];
    });
    store.claimWorkstream(a.id);
    assert.throws(() => store.claimWorkstream(b.id), (err) => err.code === "E03");
    assert.throws(() => store.claimWorkstream(a.id), (err) => err.code === "E04");
  } finally {
    cleanup();
  }
});

test("E_NOT_PARALLEL: a plan with unordered writers sharing a scope is rejected", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "par", objective: "scope" });
    const ws = [
      { key: "A", scopeGlobs: ["packages/shared/**"] },
      { key: "B", scopeGlobs: ["packages/shared/**"] },
      { key: "R", role: "reviewer", scopeGlobs: ["packages/shared/**"] },
    ];
    assert.throws(
      () => store.proposePlan(epic.id, { objective: "scope", workstreams: ws, dependencies: [] }),
      (err) => err.code === "E_NOT_PARALLEL" && /A\+B share packages\/shared/.test(err.message)
    );
    // Ordered by a dependency, or disjoint: accepted.
    store.proposePlan(epic.id, { objective: "scope", workstreams: ws, dependencies: [{ from: "A", to: "B", condition: "merged" }] });
    store.proposePlan(epic.id, { objective: "scope", workstreams: [ws[0], { key: "B", scopeGlobs: ["packages/other/**"] }], dependencies: [] });
  } finally {
    cleanup();
  }
});

test("E08: agent approval rejected; stale digest rejected", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E08", objective: "auth" });
    const planned = store.proposePlan(epic.id, {
      objective: "auth",
      workstreams: [{ key: "A", scopeGlobs: ["x/**"] }],
      dependencies: [],
    });
    const digest = planned.plans[0].digest;
    assert.throws(
      () => store.approvePlan(epic.id, { actor: "agent:bot", digest }),
      (err) => err.status === 403
    );
    assert.throws(
      () => store.approvePlan(epic.id, { actor: "owner", digest: "0".repeat(64) }),
      (err) => err.status === 409
    );
    store.approvePlan(epic.id, { actor: "owner", digest });
  } finally {
    cleanup();
  }
});

test("E05 wake dedupe: duplicate event id wakes once", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E05", objective: "msg" });
    const first = store.deliverMessage({
      epicId: epic.id,
      recipientAgentId: "agent_frontend",
      type: "question",
      summary: "need contract?",
      eventId: "evt_dup_1",
    });
    const second = store.deliverMessage({
      epicId: epic.id,
      recipientAgentId: "agent_frontend",
      type: "question",
      summary: "need contract?",
      eventId: "evt_dup_1",
    });
    assert.equal(first.woke, true);
    assert.equal(second.duplicate, true);
  } finally {
    cleanup();
  }
});

test("E10: concurrent budget reservation admits only affordable jobs when metered", () => {
  const { store, cleanup } = tempStore();
  try {
    // Force metered mode for this store by mutating policy + ledger
    store.policy.meteredEnabled = true;
    store.db
      .prepare(
        "UPDATE budget_ledger SET metered_remaining_micros = ? WHERE org_id = ?"
      )
      .run(3_000_000, store.orgId);
    const epic = store.createEpic({ title: "E10", objective: "budget" });
    store.proposePlan(epic.id, {
      objective: "budget",
      workstreams: [
        { key: "A", scopeGlobs: ["a/**"] },
        { key: "B", scopeGlobs: ["b/**"] },
      ],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const [a, b] = store.listWorkstreams({ epicId: epic.id });
    store.claimWorkstream(a.id, { paidCapMicros: 2_000_000 });
    assert.throws(
      () => store.claimWorkstream(b.id, { paidCapMicros: 2_000_000 }),
      (err) => err.code === "E10"
    );
  } finally {
    cleanup();
  }
});

test("100 concurrent mock claims: exactly one winner", async () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "race", objective: "claims" });
    store.proposePlan(epic.id, {
      objective: "claims",
      workstreams: [{ key: "A", scopeGlobs: ["only/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) =>
        Promise.resolve().then(() => store.claimWorkstream(ws.id, { holder: `w${i}` }))
      )
    );
    const wins = results.filter((r) => r.status === "fulfilled");
    const losses = results.filter((r) => r.status === "rejected");
    assert.equal(wins.length, 1);
    assert.equal(losses.length, 99);
  } finally {
    cleanup();
  }
});

test("E07: outbox failure surfaces degraded state without dropping the event", async () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E07", objective: "degraded" });
    store.promoteHandoff({
      epicId: epic.id,
      recipientAgentId: "agent_frontend",
      summary: "will fail publish once",
      eventId: "evt_fail_1",
    });
    const failed = await store.processOutbox({
      publisher: () => {
        throw new Error("github unavailable");
      },
    });
    assert.equal(failed[0]?.state, "failed");
    const timeline = store.getTimeline(epic.id);
    assert.ok(timeline.some((e) => e.id === "evt_fail_1"));
    const pendingOrFailed = store.listOutbox().filter((o) => o.dedupeKey === "handoff:evt_fail_1");
    assert.equal(pendingOrFailed[0]?.state, "failed");
  } finally {
    cleanup();
  }
});

test("E06/E17: durable handoff publishes once; outbox retries are idempotent", async () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E06", objective: "handoff" });
    const published = [];
    const handoff = store.promoteHandoff({
      epicId: epic.id,
      recipientAgentId: "agent_frontend",
      summary: "Contract v2 ready",
      eventId: "evt_handoff_1",
    });
    assert.ok(handoff.eventId);
    const timeline = store.getTimeline(epic.id);
    assert.ok(timeline.some((e) => e.type === "handoff" && e.id === "evt_handoff_1"));

    let results = await store.processOutbox({
      publisher: (payload) => published.push(payload),
    });
    assert.equal(results.filter((r) => r.state === "delivered").length >= 1, true);
    const firstCount = published.length;

    // Re-queue same dedupe should not create a second outbox row
    store.promoteHandoff({
      epicId: epic.id,
      recipientAgentId: "agent_frontend",
      summary: "Contract v2 ready",
      eventId: "evt_handoff_1",
    });
    results = await store.processOutbox({
      publisher: (payload) => published.push(payload),
    });
    assert.equal(published.length, firstCount);
  } finally {
    cleanup();
  }
});

test("E09: quota park without paid overflow", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E09", objective: "quota" });
    store.proposePlan(epic.id, {
      objective: "quota",
      workstreams: [{ key: "A", scopeGlobs: ["q/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    store.claimWorkstream(ws.id);
    const parked = store.parkForQuota(ws.id, { reason: "unknown quota" });
    assert.equal(parked.workstream.state, "waiting_quota");
    assert.throws(
      () => store.parkForQuota(ws.id, { paidAllowed: true }),
      (err) => err.code === "E09"
    );
  } finally {
    cleanup();
  }
});

test("E12: launch reconcile by correlation — no duplicate", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E12", objective: "recover" });
    store.proposePlan(epic.id, {
      objective: "recover",
      workstreams: [{ key: "A", scopeGlobs: ["r/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    const claim = store.claimWorkstream(ws.id);
    const unknown = store.reconcileLaunch(claim.correlationId);
    assert.equal(unknown.code, "E12");
    assert.equal(unknown.action, "operator_block");
    const bound = store.reconcileLaunch(claim.correlationId, {
      discoveredRunRef: "run_found",
    });
    assert.equal(bound.action, "bound");
    assert.equal(store.getWorkstream(ws.id).state, "running");
    const reuse = store.reconcileLaunch(claim.correlationId);
    assert.equal(reuse.action, "reuse");
    assert.equal(reuse.runRef, "run_found");
  } finally {
    cleanup();
  }
});

test("E13: stale fence completion rejected", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E13", objective: "fence" });
    store.proposePlan(epic.id, {
      objective: "fence",
      workstreams: [{ key: "A", scopeGlobs: ["f/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    const claim = store.claimWorkstream(ws.id);
    const ok = store.rejectStaleCompletion(ws.id, claim.fenceToken);
    assert.equal(ok.accepted, true);
    const stale = store.rejectStaleCompletion(ws.id, claim.fenceToken - 1);
    assert.equal(stale.code, "E13");
  } finally {
    cleanup();
  }
});

test("E19: legacy JSON job store still works alongside V2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-legacy-"));
  try {
    const legacy = createLegacyStore(dir);
    const job = await legacy.createJob({
      issueNumber: 42,
      repo: "local/sandbox",
      strategy: "cursor-only",
    });
    assert.equal(job.status, "queued");
    const got = await legacy.getJob(job.id);
    assert.equal(got.issueNumber, "42");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E20: backup and restore preserves epics/events without duplicate claims", () => {
  const { store, dbPath, dir, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "E20", objective: "restore" });
    store.proposePlan(epic.id, {
      objective: "restore",
      workstreams: [{ key: "A", scopeGlobs: ["bak/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    store.claimWorkstream(ws.id);

    const backupPath = join(dir, "backup.sqlite");
    store.backupToFile(backupPath);
    store.close();

    const restoredPath = join(dir, "restored.sqlite");
    restoreV2Db(backupPath, restoredPath);
    const restored = createV2Store(restoredPath, { orgId: "org_test" });
    try {
      const epics = restored.listEpics();
      assert.equal(epics.some((e) => e.title === "E20"), true);
      const ws2 = restored.listWorkstreams({ epicId: epic.id })[0];
      assert.equal(ws2.state, "leased");
      assert.throws(
        () => restored.claimWorkstream(ws2.id),
        (err) => err.code === "E04"
      );
    } finally {
      restored.close();
    }
  } finally {
    // store already closed above
    rmSync(dir, { recursive: true, force: true });
  }
});
