import { test } from "node:test";
import assert from "node:assert/strict";
import { escalationFor, escalateIntent, buildLaunchIntent, mapRoleToMatrixIntent } from "../src/scheduler.mjs";

const fail = { type: "blocker", payload: { code: "verification_failed" } };
const reject = (ids) => ({ type: "review_verdict", payload: { accepted: false, findings: ids.map((id) => ({ id, blocking: true })) } });

test("P5: one failed check, environment failures, and reviewer runs do not escalate", () => {
  assert.equal(escalationFor([fail]).level, 0);
  assert.equal(escalationFor([{ type: "blocker", payload: { code: "verification_env" } }, { type: "blocker", payload: { code: "rate_limited" } }]).level, 0);
  assert.equal(escalationFor([fail, fail, fail, fail], "reviewer").level, 0);
  assert.equal(escalationFor([{ type: "review_verdict", payload: { accepted: false, kind: "conflict" } }, fail]).level, 0, "merge conflicts are not defects");
});

test("P5: the first rejected review steps up; the budget parks and an owner resume resets it", () => {
  assert.equal(escalationFor([fail, reject(["F-001"])]).level, 1);
  assert.equal(escalationFor([reject(["F-001"])]).level, 1);
  const repeated = escalationFor([reject(["F-001"]), reject(["F-001"])]);
  assert.equal(repeated.level, 1);
  assert.match(repeated.reason, /same blocking finding/);
  assert.equal(escalationFor([fail, fail, fail]).level, 2);
  const parked = escalationFor([fail, fail, fail, fail]);
  assert.equal(parked.park, true);
  const resumed = escalationFor([fail, fail, fail, fail, { type: "blocker", payload: { code: "escalation_exhausted" } }, fail]);
  assert.deepEqual([resumed.level, resumed.parks], [0, 1]);
});

test("with Cursor live, Composer replaces GLM: Flash → Composer → Sonnet, and for higher-risk starts", () => {
  const prev = process.env.SEOS_V2_CURSOR_LIVE;
  try {
    process.env.SEOS_V2_CURSOR_LIVE = "1";
    const step1 = escalateIntent(mapRoleToMatrixIntent("implementer", { tier: "routine" }));
    assert.deepEqual([step1.label, step1.provider, step1.escalationStage], ["Composer", "Cursor Pro+", 1]);
    assert.equal(escalateIntent(step1).label, "Sonnet 5.5");
    assert.equal(mapRoleToMatrixIntent("implementer", { tier: "complex" }).label, "Composer");
    assert.equal(mapRoleToMatrixIntent("verification author", { tier: "complex" }).label, "Composer");
    assert.equal(mapRoleToMatrixIntent("implementer", { tier: "routine", risk: "complex" }).label, "DeepSeek Flash", "inferred complex risk starts cheap");
    delete process.env.SEOS_V2_CURSOR_LIVE; // not enabled here: Composer rows keep GLM
    const off = escalateIntent(mapRoleToMatrixIntent("implementer", { tier: "routine" }));
    assert.deepEqual([off.label, off.provider, off.fallbackFrom], ["GLM 5.3", "OpenCode Go", "Composer"]);
  } finally {
    if (prev === undefined) delete process.env.SEOS_V2_CURSOR_LIVE;
    else process.env.SEOS_V2_CURSOR_LIVE = prev;
  }
});

test("P5: escalation path DeepSeek Flash → GLM 5.3 → Sonnet 5.5; reviewers unchanged", () => {
  const routine = mapRoleToMatrixIntent("implementer", { tier: "routine" });
  const daily = escalateIntent(routine);
  assert.equal(daily.label, "GLM 5.3");
  assert.equal(escalateIntent(daily).label, "Sonnet 5.5");
  const rev = mapRoleToMatrixIntent("reviewer");
  assert.equal(escalateIntent(rev), rev);
  const prev = process.env.SEOS_V2_REVIEWER_FALLBACK;
  try {
    process.env.SEOS_V2_REVIEWER_FALLBACK = "codex"; // Claude exhausted: escalate to the stand-in
    assert.equal(escalateIntent(daily).label, "GPT-6.2 Sol");
    process.env.SEOS_V2_REVIEWER_FALLBACK = "glm";
    assert.equal(escalateIntent(daily), daily, "no stronger model available");
  } finally {
    if (prev === undefined) delete process.env.SEOS_V2_REVIEWER_FALLBACK;
    else process.env.SEOS_V2_REVIEWER_FALLBACK = prev;
  }
});

function storeStub({ session = null, verification = null, rules = [], entry = {} } = {}) {
  return {
    orgId: "org_t",
    getEpic: () => ({ id: "e", repo: "acme/x", objective: "" }),
    getApprovedPlan: () => ({ digest: "a".repeat(64), plan: { workstreams: [{ key: "A", ...entry }] } }),
    latestSession: () => session,
    latestVerification: () => verification,
    latestReviewVerdict: () => null,
    activeRules: () => rules,
  };
}
const ws = { id: "ws_1", key: "A", epicId: "e", role: "implementer", state: "ready", title: "A" };
const daily = { role: "Daily implementation", label: "GLM 5.3", provider: "OpenCode Go" };
const failedV = { status: "failed", headSha: "b".repeat(40), results: [{ class: "defect", command: "npm test", exitCode: 1, tail: "boom" }] };

test("P4: fix-up resumes the session only when the model is unchanged, sending the delta", () => {
  const i = buildLaunchIntent(storeStub({ session: { sessionRef: "s1", label: "GLM 5.3", workerId: "mac-1" }, verification: failedV }), ws, daily);
  assert.deepEqual(i.resumeSession, { sessionRef: "s1", workerId: "mac-1" });
  assert.match(i.resumePrompt, /^FIXUP/);
  assert.ok(i.resumePrompt.length < i.prompt.length);
  const escalated = buildLaunchIntent(storeStub({ session: { sessionRef: "s1", label: "GLM 5.3" }, verification: failedV }), ws, { ...daily, label: "Sonnet 5.5" });
  assert.equal(escalated.resumeSession, undefined, "a different model starts cold");
  assert.equal(buildLaunchIntent(storeStub({ session: { sessionRef: "s1", label: "GLM 5.3" } }), ws, daily).resumeSession, undefined, "no fix-up, no resume");
});

test("P6 + P8 + AC: manifest by segment, approved rules first, acceptance checks carried", () => {
  const rules = [{ summary: "Run the checks first.", target: "implementer" }, { summary: "Owner note", target: "owner" }];
  const i = buildLaunchIntent(storeStub({ rules, verification: failedV, entry: { acceptanceChecks: [{ id: "AC-001", command: "npm run smoke" }] } }), ws, daily);
  assert.match(i.prompt, /^Owner-approved lessons[^\n]*\n- Run the checks first\./);
  assert.doesNotMatch(i.prompt, /Owner note/);
  assert.deepEqual(i.contextManifest.segments.map((s) => s.kind), ["S0", "S1", "D1"]);
  assert.match(i.contextManifest.manifestDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(i.acceptanceChecks, [{ id: "AC-001", command: "npm run smoke" }]);
  const again = buildLaunchIntent(storeStub({ rules }), ws, daily);
  assert.equal(again.contextManifest.segments[1].digest, i.contextManifest.segments[1].digest, "stable prefix unchanged between attempts");
});

test("Phase C: runtime intent asks for proof; reviewers get proof links before the diff", () => {
  const impl = buildLaunchIntent(storeStub({ entry: { deliverable: "runtime" } }), ws, daily);
  assert.equal(impl.deliverable, "runtime");
  const store = {
    ...storeStub(),
    getEpic: () => ({ id: "e", repo: "o/r", objective: "" }),
    getApprovedPlan: () => ({ digest: "a".repeat(64), plan: { workstreams: [{ key: "A" }, { key: "R", reviewsKey: "A" }] } }),
    listWorkstreams: () => [{ id: "t", key: "A", title: "Inbox", prRef: "https://github.com/o/r/pull/1", branch: "seos/A-1", scopeGlobs: [] }],
    latestVerification: () => ({ status: "passed", headSha: "b".repeat(40), results: [], artifacts: [{ path: "screens/FT-inbox.png", feature: "FT-inbox" }], proofRef: { commit: "c".repeat(40) } }),
  };
  const rev = buildLaunchIntent(store, { id: "r", key: "R", epicId: "e", role: "reviewer", state: "ready" }, mapRoleToMatrixIntent("reviewer"));
  assert.match(rev.prompt, /PROOF FIRST[\s\S]*FT-inbox: https:\/\/github\.com\/o\/r\/blob\/c{40}\/proof\/screens\/FT-inbox\.png/);
});

test("Phase D: verification authors start Flash-first and escalate like implementers", () => {
  const v = mapRoleToMatrixIntent("verification-author");
  assert.deepEqual([v.role, v.label], ["Verification author", "DeepSeek Flash"]);
  assert.equal(escalateIntent(v).label, "GLM 5.3");
  assert.equal(escalateIntent(escalateIntent(v)).role, "Complex implementation");
  assert.equal(mapRoleToMatrixIntent("verification-author", { tier: "complex" }).label, "GLM 5.3");
});

test("SEOS_V2_OPENCODE_FALLBACK moves every OpenCode Go row while Go is spent", () => {
  const prev = process.env.SEOS_V2_OPENCODE_FALLBACK;
  try {
    delete process.env.SEOS_V2_OPENCODE_FALLBACK;
    assert.equal(mapRoleToMatrixIntent("verification-author").provider, "OpenCode Go");
    process.env.SEOS_V2_OPENCODE_FALLBACK = "codex";
    const v = mapRoleToMatrixIntent("verification-author");
    assert.deepEqual([v.role, v.label, v.provider, v.fallbackFrom], ["Verification author", "GPT-6.2 Sol", "ChatGPT Plus", "DeepSeek Flash"]);
    assert.equal(mapRoleToMatrixIntent("reviewer", { tier: "complex" }).label, "Sonnet 5.5", "non-OpenCode rows unchanged");
    const routine = mapRoleToMatrixIntent("implementer", { tier: "routine" });
    assert.equal(routine.provider, "ChatGPT Plus");
    const up = escalateIntent(routine);
    assert.equal(up.provider, "ChatGPT Plus", "escalation never routes back to the spent provider");
    assert.ok(up.escalated);
    process.env.SEOS_V2_OPENCODE_FALLBACK = "claude";
    assert.equal(mapRoleToMatrixIntent("verification-author").label, "Sonnet 5.5");
  } finally {
    if (prev === undefined) delete process.env.SEOS_V2_OPENCODE_FALLBACK;
    else process.env.SEOS_V2_OPENCODE_FALLBACK = prev;
  }
});

test("A/B split: a stable share of Flash-first streams starts on Composer, only when enabled", async () => {
  const { abBucket, abStartingIntent } = await import("../src/scheduler.mjs");
  const flash = { role: "Daily implementation", label: "DeepSeek Flash", provider: "OpenCode Go" };
  const on = { SEOS_V2_AB_COMPOSER_SHARE: "0.5", SEOS_V2_CURSOR_LIVE: "1" };
  assert.equal(abBucket("ws_1"), abBucket("ws_1"));
  const ids = Array.from({ length: 200 }, (_, i) => `ws_${i}`);
  const composer = ids.filter((id) => abStartingIntent({ id }, flash, on).label === "Composer").length;
  assert.ok(composer > 70 && composer < 130, `about half: ${composer}`);
  const arm = abStartingIntent({ id: "ws_7" }, flash, on);
  assert.equal(abStartingIntent({ id: "ws_7" }, flash, on).abArm, arm.abArm, "retries stay in their arm");
  assert.equal(abStartingIntent({ id: "ws_7" }, flash, { SEOS_V2_AB_COMPOSER_SHARE: "0.5" }), flash, "Cursor off: no split");
  assert.equal(abStartingIntent({ id: "ws_7" }, flash, {}), flash, "share unset: no split");
  const sonnet = { role: "Complex implementation", label: "Sonnet 5.5", provider: "Claude Pro" };
  assert.equal(abStartingIntent({ id: "ws_7" }, sonnet, on), sonnet, "only Flash-first streams");
});

test("SEOS_V2_CODEX_FALLBACK moves every ChatGPT Plus row while ChatGPT is spent", () => {
  const keys = ["SEOS_V2_CODEX_FALLBACK", "SEOS_V2_OPENCODE_FALLBACK", "SEOS_V2_REVIEWER_FALLBACK"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    assert.equal(mapRoleToMatrixIntent("reviewer", { tier: "routine" }).provider, "ChatGPT Plus");
    process.env.SEOS_V2_CODEX_FALLBACK = "claude";
    const r = mapRoleToMatrixIntent("reviewer", { tier: "routine" });
    assert.deepEqual([r.role, r.label, r.provider, r.fallbackFrom], ["Routine reviewer", "Sonnet 5.5", "Claude Pro", "GPT-6.2 Sol"]);
    assert.equal(mapRoleToMatrixIntent("verification-author").label, "DeepSeek Flash", "non-ChatGPT rows unchanged");
    const floor = mapRoleToMatrixIntent("implementer", { tier: "routine", risk: "critical" });
    assert.deepEqual([floor.label, floor.provider], ["Sonnet 5.5", "Claude Pro"], "critical floor moves off ChatGPT too");
    process.env.SEOS_V2_CODEX_FALLBACK = "opencode";
    assert.equal(mapRoleToMatrixIntent("reviewer", { tier: "routine" }).label, "GLM 5.3");
    // Stand-ins routed to Sol by the other fallbacks also move off a spent ChatGPT.
    process.env.SEOS_V2_CODEX_FALLBACK = "claude";
    process.env.SEOS_V2_OPENCODE_FALLBACK = "codex";
    const v = mapRoleToMatrixIntent("verification-author");
    assert.deepEqual([v.label, v.provider, v.fallbackFrom], ["Sonnet 5.5", "Claude Pro", "DeepSeek Flash"]);
    process.env.SEOS_V2_REVIEWER_FALLBACK = "codex";
    const up = escalateIntent({ role: "Daily implementation", label: "GLM 5.3", provider: "OpenCode Go" });
    assert.notEqual(up.provider, "ChatGPT Plus", "escalation never routes to the spent provider");
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
});

test("launch intent records the model a fallback stood in for", () => {
  const fell = buildLaunchIntent(storeStub(), ws, { ...daily, fallbackFrom: "Composer" });
  assert.equal(fell.label, "GLM 5.3");
  assert.equal(fell.fallbackFrom, "Composer");
  assert.equal("fallbackFrom" in buildLaunchIntent(storeStub(), ws, daily), false);
});
