import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { proposeLessons } from "../../src/v2/learning.mjs";

test("P8: proposals need a recurring reason; nothing is active until the owner approves", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-learn-"));
  const store = createV2Store(join(dir, "l.sqlite"), { orgId: "org_l" });
  try {
    const intel = { repeatReasons: [{ key: "implementation_defect", count: 4, share: 0.5 }, { key: "integration", count: 1, share: 0.1 }, { key: "environment", count: 3, share: 0.4 }] };
    const proposals = proposeLessons(intel, { orgId: "org_l" });
    assert.deepEqual(proposals.map((p) => p.evidence.reason), ["implementation_defect", "environment"]);
    assert.deepEqual(store.recordLessonProposals(proposals).created.length, 2);
    assert.deepEqual(store.recordLessonProposals(proposals).created, [], "idempotent");
    assert.deepEqual(store.activeRules(), []);

    const id = proposals[0].id;
    store.decideLesson(id, { decision: "approve" });
    assert.deepEqual(store.activeRules().map((r) => [r.proposalId, r.target]), [[id, "implementer"]]);
    store.decideLesson(id, { decision: "retire" });
    assert.deepEqual(store.activeRules(), []);

    // The generic lessons route cannot mint rules that reach prompts.
    assert.throws(() => store.recordLesson({ kind: "approved_rule", summary: "x" }), /reserved/);
    assert.throws(() => store.decideLesson(id, { decision: "maybe" }), /approve or retire/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P5: a parked escalation is recorded once per budget and stops agent runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-esc-"));
  const store = createV2Store(join(dir, "e.sqlite"), { orgId: "org_e" });
  try {
    const epic = store.createEpic({ title: "E", objective: "x" });
    store.proposePlan(epic.id, { objective: "x", workstreams: [{ key: "A", role: "implementer", scopeGlobs: ["src/**"] }], dependencies: [] });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    assert.equal(store.escalate(ws.id, { level: 1, reason: "2 failed", label: "Sonnet 5.5", nonce: 0 }).escalated, true);
    assert.equal(store.escalate(ws.id, { level: 1, reason: "2 failed", label: "Sonnet 5.5", nonce: 0 }).duplicate, true);
    store.escalate(ws.id, { level: "park", reason: "4 failed", nonce: 0 });
    assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
    assert.deepEqual(store.workstreamHistory(ws.id).map((e) => e.payload.code || e.type), ["escalation", "escalation_exhausted"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
