import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { proposeLessons, proposeChecks, MAX_PROSE_RULES } from "../../src/v2/learning.mjs";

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
    assert.equal(store.decideLesson(id, { decision: "approve" }).duplicate, true, "same decision twice is a no-op");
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

test("P8 checks: a finding repeated across streams becomes a check plan, never prompt text", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-chk-"));
  const store = createV2Store(join(dir, "c.sqlite"), { orgId: "org_c" });
  try {
    const epic = store.createEpic({ title: "E", objective: "x", repoFullName: "acme/web" });
    store.proposePlan(epic.id, { objective: "x", workstreams: [{ key: "A", role: "implementer", scopeGlobs: ["a/**"] }, { key: "B", role: "implementer", scopeGlobs: ["b/**"] }], dependencies: [] });
    store.approvePlan(epic.id, { actor: "owner" });
    const hint = { kind: "ban", detail: "No useEffect in product code" };
    for (const w of store.listWorkstreams({ epicId: epic.id })) {
      store.db.prepare(
        `INSERT INTO events(id, org_id, epic_id, workstream_id, type, sequence, visibility, payload_json, created_at)
         VALUES (?, 'org_c', ?, ?, 'review_verdict', ?, 'internal', ?, datetime('now'))`
      ).run(`evt_${w.key}`, epic.id, w.id, w.key === "A" ? 900 : 901, JSON.stringify({ accepted: false, findings: [{ id: "F-001", blocking: true, checkHint: hint }] }));
    }
    const hints = store.recurringCheckHints();
    assert.deepEqual(hints, [{ kind: "ban", detail: hint.detail, repo: "acme/web", count: 2, streams: 2 }]);
    assert.deepEqual(proposeChecks(hints.map((h) => ({ ...h, streams: 1 }))), [], "one stream is not a pattern yet");
    const [p] = proposeChecks(hints, { orgId: "org_c" });
    assert.equal(proposeChecks(hints, { orgId: "org_c" })[0].id, p.id, "stable id");
    store.recordLessonProposals([p]);

    const decided = store.decideLesson(p.id, { decision: "approve" });
    assert.ok(decided.checkEpicId);
    const draft = store.getEpic(decided.checkEpicId);
    assert.equal(draft.repo, "acme/web");
    const plan = (draft.plans || [])[0]?.plan;
    assert.deepEqual(plan.workstreams.map((w) => [w.key, w.role]), [["CHK", "implementer"], ["CHK-R", "reviewer"]]);
    assert.match(plan.workstreams[0].task, /useEffect[\s\S]*\.seos\/bans\.json/);
    assert.equal((draft.plans || [])[0].approved, false, "the owner still approves the check plan");
    assert.deepEqual(store.activeRules(), [], "an approved check never reaches prompts");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P8: at most MAX_PROSE_RULES prose rules reach prompts, newest first", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-cap-"));
  const store = createV2Store(join(dir, "p.sqlite"), { orgId: "org_p" });
  try {
    const ids = [];
    for (let i = 0; i < MAX_PROSE_RULES + 2; i += 1) {
      const id = `les_p_${i}`;
      store.recordLessonProposals([{ id, summary: `rule ${i}`, ruleVersion: "t", evidence: { kind: "prose", target: "implementer" } }]);
      store.decideLesson(id, { decision: "approve" });
      ids.push(id);
    }
    const active = store.activeRules();
    assert.equal(active.length, MAX_PROSE_RULES);
    assert.equal(active[0].proposalId, ids.at(-1));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
