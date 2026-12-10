import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "seos-stream-"));
  const store = createV2Store(join(dir, "stream.sqlite"), { orgId: "org_stream" });
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function queuedLaunch(store) {
  const epic = store.createEpic({ title: "Stream", objective: "stream test" });
  store.proposePlan(epic.id, {
    objective: "stream test",
    workstreams: [{ key: "A", role: "implementer", scopeGlobs: ["docs/**"] }],
    dependencies: [],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = store.listWorkstreams({ epicId: epic.id })[0];
  store.upsertWorkerHeartbeat({ id: "mac-stream", capabilities: ["v2-remote"], busy: false });
  const enq = store.enqueueRemoteLaunch({
    workstreamId: ws.id,
    epicId: epic.id,
    correlationId: ws.attempt?.correlationId || ws.lease?.correlationId,
    intent: { workstreamKey: "A", role: "implementer", label: "GLM 5.3" },
  });
  // Prefer scheduler path if enqueue helper differs — fall back via claim after tick fields.
  if (!enq?.id) {
    // Some stores only create via scheduler; insert minimal row through claim flow.
    const schedulerLaunch = store.listRemoteLaunches({ limit: 5 })[0];
    if (schedulerLaunch) return { epic, ws, launch: schedulerLaunch };
  }
  return { epic, ws, launch: enq };
}

test("appendRemoteLaunchStream rings and lists after seq", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "Stream", objective: "stream" });
    store.proposePlan(epic.id, {
      objective: "stream",
      workstreams: [{ key: "S", role: "implementer", scopeGlobs: ["docs/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    store.upsertWorkerHeartbeat({ id: "mac-1", capabilities: ["v2-remote"], busy: false });

    // Use public enqueue if present; else create via remote claim path used in other tests.
    let launch;
    if (typeof store.enqueueRemoteLaunch === "function") {
      launch = store.enqueueRemoteLaunch({
        workstreamId: ws.id,
        epicId: epic.id,
        correlationId: `corr_stream_${ws.id}`,
        leaseId: ws.leaseId || null,
        attemptId: ws.attempt?.id || null,
        intent: { workstreamKey: "S", role: "implementer" },
      });
    }
    if (!launch?.id) {
      // Mimic scheduler enqueue SQL through complete path: claim after inserting queued.
      store.db
        .prepare(
          `INSERT INTO remote_launches(
            id, workstream_id, epic_id, correlation_id, lease_id, attempt_id, state,
            intent_json, claimed_by, claimed_at, result_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'queued', ?, NULL, NULL, NULL, ?, ?)`
        )
        .run(
          `rl_stream_1`,
          ws.id,
          epic.id,
          `corr_stream_1`,
          JSON.stringify({ workstreamKey: "S" }),
          new Date().toISOString(),
          new Date().toISOString()
        );
      launch = store.claimRemoteLaunch("mac-1");
    } else {
      launch = store.claimRemoteLaunch("mac-1") || launch;
    }
    assert.ok(launch?.id);

    const a = store.appendRemoteLaunchStream(launch.id, [
      { kind: "status", text: "start" },
      { kind: "out", text: "step_finish · tool" },
    ], { workerId: "mac-1", keep: 50 });
    assert.equal(a.appended, 2);
    assert.equal(a.lastSeq, 2);

    const page1 = store.listRemoteLaunchStream(launch.id, { afterSeq: 0 });
    assert.equal(page1.events.length, 2);
    assert.equal(page1.events[0].text, "start");

    const page2 = store.listRemoteLaunchStream(launch.id, { afterSeq: 1 });
    assert.equal(page2.events.length, 1);
    assert.equal(page2.events[0].seq, 2);

    // Wrong worker cannot append while claimed by mac-1
    assert.throws(
      () =>
        store.appendRemoteLaunchStream(launch.id, [{ text: "nope" }], {
          workerId: "mac-other",
        }),
      /held by/
    );
  } finally {
    cleanup();
  }
});

test("listRemoteLaunches filters by workstream", () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "Filter", objective: "filter" });
    store.proposePlan(epic.id, {
      objective: "filter",
      workstreams: [
        { key: "A", role: "implementer", scopeGlobs: ["docs/a/**"] },
        { key: "B", role: "implementer", scopeGlobs: ["docs/b/**"] },
      ],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const [a, b] = store.listWorkstreams({ epicId: epic.id });
    const la = store.enqueueRemoteLaunch({ workstreamId: a.id, epicId: epic.id, correlationId: "corr-a", intent: {} });
    const lb = store.enqueueRemoteLaunch({ workstreamId: b.id, epicId: epic.id, correlationId: "corr-b", intent: {} });
    assert.deepEqual(store.listRemoteLaunches({ workstreamId: a.id }).map((l) => l.id), [la.id]);
    assert.deepEqual(store.listRemoteLaunches({ workstreamId: b.id }).map((l) => l.id), [lb.id]);
    assert.equal(store.listRemoteLaunches({ workstreamId: "ws_nope" }).length, 0);
    assert.equal(store.listRemoteLaunches({}).length, 2);
  } finally {
    cleanup();
  }
});
