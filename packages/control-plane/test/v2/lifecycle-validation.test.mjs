import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

function tempStore(orgId = "org_life") {
  const dir = mkdtempSync(join(tmpdir(), "seos-life-"));
  const store = createV2Store(join(dir, "life.sqlite"), { orgId });
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function readyWs(store, title = "Life") {
  const epic = store.createEpic({ title, objective: "lifecycle" });
  store.proposePlan(epic.id, {
    objective: "lifecycle",
    workstreams: [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }],
    dependencies: [],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  return { epic, ws: store.listWorkstreams({ epicId: epic.id })[0] };
}

test("E14/E16: submitAttemptReview rejects bad evidence and accepts clean scope", () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws } = readyWs(store, "Review");
    store.claimWorkstream(ws.id);

    const badTests = store.submitAttemptReview(ws.id, {
      claimedSuccess: true,
      requiredTestsPassed: false,
      changedPaths: ["pkg/a.js"],
      headSha: "abc",
      reviewedSha: "abc",
    });
    assert.equal(badTests.accepted, false);
    assert.ok(badTests.reasons.some((r) => r.startsWith("E14")));
    assert.equal(store.getWorkstream(ws.id).state, "changes_requested");

    const outOfScope = store.submitAttemptReview(ws.id, {
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["secret.env"],
      headSha: "abc",
      reviewedSha: "abc",
    });
    assert.equal(outOfScope.accepted, false);
    assert.ok(outOfScope.reasons.some((r) => r.startsWith("E16")));

    const ok = store.submitAttemptReview(ws.id, {
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["pkg/a.js"],
      headSha: "abc",
      reviewedSha: "abc",
    });
    assert.equal(ok.accepted, true);
    assert.equal(store.getWorkstream(ws.id).state, "awaiting_merge");
  } finally {
    cleanup();
  }
});

test("E15: agent cannot markMerged; agentRequestedMerge fails review", () => {
  const { store, cleanup } = tempStore("org_e15");
  try {
    const { ws } = readyWs(store, "E15");
    store.claimWorkstream(ws.id);
    assert.throws(
      () => store.markMerged(ws.id, { actor: "agent:bot" }),
      (err) => err.code === "E15"
    );

    const denied = store.submitAttemptReview(ws.id, {
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["pkg/a.js"],
      headSha: "1",
      reviewedSha: "1",
      agentRequestedMerge: true,
      actor: "agent:bot",
    });
    assert.equal(denied.accepted, false);
    assert.ok(denied.reasons.some((r) => r.startsWith("E15")));

    store.submitAttemptReview(ws.id, {
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["pkg/a.js"],
      headSha: "1",
      reviewedSha: "1",
      actor: "agent:bot",
    });
    const merged = store.markMerged(ws.id, { actor: "owner" });
    assert.equal(merged.workstream.state, "merged");
  } finally {
    cleanup();
  }
});

test("pause / resume / cancel workstream lifecycle", () => {
  const { store, cleanup } = tempStore("org_pause");
  try {
    const { ws } = readyWs(store, "Pause");
    store.claimWorkstream(ws.id);
    assert.throws(
      () => store.pauseWorkstream(ws.id, { actor: "agent:x" }),
      (err) => err.code === "E08"
    );
    const paused = store.pauseWorkstream(ws.id, { actor: "owner" });
    assert.equal(paused.workstream.state, "waiting_human");
    const resumed = store.resumeWorkstream(ws.id, { actor: "owner" });
    assert.equal(resumed.workstream.state, "ready");
    store.cancelWorkstream(ws.id, { actor: "owner", reason: "stop" });
    assert.equal(store.getWorkstream(ws.id).state, "cancelled");
  } finally {
    cleanup();
  }
});

test("E05: message ACK is idempotent", () => {
  const { store, cleanup } = tempStore("org_ack");
  try {
    const { epic, ws } = readyWs(store, "Ack");
    const delivered = store.deliverMessage({
      epicId: epic.id,
      workstreamId: ws.id,
      recipientAgentId: "agent_backend",
      type: "progress",
      summary: "hello",
      eventId: "evt_ack_1",
    });
    assert.equal(delivered.woke, true);
    const first = store.ackMessage("evt_ack_1", { recipientAgentId: "agent_backend" });
    assert.equal(first.duplicate, false);
    assert.equal(first.state, "acknowledged");
    const second = store.ackMessage("evt_ack_1", { recipientAgentId: "agent_backend" });
    assert.equal(second.duplicate, true);
  } finally {
    cleanup();
  }
});

test("E04: webhook delivery receipts dedupe; marker recorded", () => {
  const { store, cleanup } = tempStore("org_wh");
  try {
    const first = store.ingestWebhook({
      deliveryId: "deliv-1",
      event: "issue_comment",
      payload: {
        comment: { body: "note <!-- seos:event:evt_wh_1 -->" },
      },
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.action, "event_marker");
    const second = store.ingestWebhook({
      deliveryId: "deliv-1",
      event: "issue_comment",
      payload: { comment: { body: "note <!-- seos:event:evt_wh_1 -->" } },
    });
    assert.equal(second.duplicate, true);
    assert.equal(second.action, "noop");
    assert.equal(store.listWebhookReceipts().length, 1);
  } finally {
    cleanup();
  }
});

test("A8 lessons recorded on review verdict", () => {
  const { store, cleanup } = tempStore("org_les");
  try {
    const { ws } = readyWs(store, "Lesson");
    store.claimWorkstream(ws.id);
    store.submitAttemptReview(ws.id, {
      claimedSuccess: true,
      requiredTestsPassed: false,
      changedPaths: ["pkg/a.js"],
      headSha: "1",
      reviewedSha: "1",
    });
    const lessons = store.listLessons({ workstreamId: ws.id });
    assert.ok(lessons.some((l) => l.kind === "review_rejected"));
  } finally {
    cleanup();
  }
});

test("C1/E22/E31: session bind + checkpoint require matching plan digest", () => {
  const { store, cleanup } = tempStore("org_c1");
  try {
    const { epic, ws } = readyWs(store, "C1");
    const plan = store.getApprovedPlan(epic.id);
    assert.ok(plan?.digest);

    assert.throws(
      () =>
        store.saveCheckpoint(ws.id, {
          nextAction: "compact",
        }),
      (err) => err.code === "E31"
    );
    assert.throws(
      () =>
        store.bindSession({
          workstreamId: ws.id,
          sessionRef: "ses_x",
          planDigest: "stale-digest",
        }),
      (err) => err.code === "E22"
    );

    const session = store.bindSession({
      workstreamId: ws.id,
      sessionRef: "ses_ok",
      planDigest: plan.digest,
    });
    assert.equal(session.sessionRef, "ses_ok");
    const chk = store.saveCheckpoint(ws.id, {
      planDigest: plan.digest,
      nextAction: "continue",
    });
    assert.ok(chk.id);
    assert.equal(store.getActiveSession(ws.id)?.sessionRef, "ses_ok");
    assert.equal(store.listCheckpoints(ws.id).length, 1);
  } finally {
    cleanup();
  }
});
