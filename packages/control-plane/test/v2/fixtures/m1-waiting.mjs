/**
 * Shared fixtures and builders for the M1 waiting-feed and scope-gap-card
 * acceptance tests.
 *
 * Public entry points used by these tests:
 * - the HTTP routes on createV2Router (epics, plans, needs-you, scope-decision,
 *   scope/transfer, pause, resume, claim, launch complete)
 * - exported store operations (`createV2Store`) only for scenario setup that
 *   has no route today (park a scope gap, apply a reviewer verdict, mark a
 *   stream awaiting merge)
 *
 * The feed contract these helpers pin (the feature streams implement it):
 * - GET /v1/needs-you returns { items, count, asOf }
 * - every item carries `id`, `kind`, a park reason (`reason` or `code`),
 *   a non-empty `summary`, an ISO `since`, numeric `ageSeconds`, and `action`
 *   naming the operation that clears it (string or object).
 * - reason codes: plan_approval, scope_gap, review_rejected, launch_failures,
 *   paused, verification_env, awaiting_merge (plus existing blocker codes).
 *
 * The oracle helpers (assertFeedEnvelope, assertFeedItem, assertFeedAge,
 * assertSingle... ) are independent of implementation internals so a missing,
 * duplicated or mislabelled row fails loudly.
 */
import assert from "node:assert/strict";
import { createV2Store } from "../../../src/v2/store.mjs";
import {
  DEFAULT_WORKER_ID,
  createM1Router,
  readAuditLog,
  withEnv,
} from "./m1.mjs";

export const FEED_REASONS = Object.freeze({
  plan: "plan_approval",
  scope: "scope_gap",
  review: "review_rejected",
  launchFailures: "launch_failures",
  paused: "paused",
  verificationEnv: "verification_env",
  awaitingMerge: "awaiting_merge",
});

export const FEED_ACTION_PATTERNS = Object.freeze({
  plan: /approve/i,
  scope: /widen_and_resume/,
  review: /fixup/i,
  resume: /resume/i,
  merge: /merge/i,
});

/** The park reason an item carries, whether the server names it `reason` or `code`. */
export function reasonOf(item) {
  return item?.reason ?? item?.code ?? null;
}

/** The action an item carries as searchable text (string or structured object). */
export function actionTextOf(item) {
  if (!item?.action) return "";
  if (typeof item.action === "string") return item.action;
  try {
    return JSON.stringify(item.action);
  } catch {
    return String(item.action);
  }
}

export function feedItemsForWorkstream(feed, workstreamId) {
  return (feed?.items || []).filter((item) => item.workstreamId === workstreamId);
}

export function feedItemsForPlan(feed, epicId) {
  return (feed?.items || []).filter((item) => item.kind === "plan" && item.epicId === epicId);
}

export function assertFeedEnvelope(feed, label = "feed") {
  assert.ok(feed && typeof feed === "object", `${label} must return a JSON object`);
  assert.ok(Array.isArray(feed.items), `${label}.items must be an array`);
  assert.equal(feed.count, feed.items.length, `${label}.count must equal the number of items`);
  assert.ok(
    Number.isFinite(Date.parse(feed.asOf)),
    `${label}.asOf must be an ISO timestamp`
  );
  const ids = feed.items.map((item) => item.id);
  assert.ok(
    ids.every((id) => typeof id === "string" && id.length > 0),
    `${label}: every item must have a stable id`
  );
  assert.equal(new Set(ids).size, ids.length, `${label}: item ids must be unique`);
}

export function assertFeedAge(item, feed, label = item?.id || "item", parkedAt = item.since) {
  assert.ok(
    Number.isFinite(item?.ageSeconds) && item.ageSeconds >= 0,
    `${label} must carry a non-negative ageSeconds`
  );
  assert.ok(
    item.since && Number.isFinite(Date.parse(item.since)),
    `${label} must carry an ISO since timestamp`
  );
  assert.equal(Date.parse(item.since), Date.parse(parkedAt), `${label}: since must match the park time`);
  const expected = (Date.parse(feed.asOf) - Date.parse(parkedAt)) / 1000;
  assert.ok(
    Math.abs(item.ageSeconds - expected) <= 5,
    `${label}: ageSeconds (${item.ageSeconds}) must match asOf - since (~${expected.toFixed(1)}s)`
  );
}

export function assertFeedItem(
  item,
  { label = item?.id || "item", kind, reason, actionPattern, summaryPattern, minAgeSeconds = 0 } = {}
) {
  assert.ok(item, `${label} must be present in the feed`);
  if (kind) {
    assert.equal(item.kind, kind, `${label} must be kind ${kind} (got ${item.kind})`);
  }
  const reasonValue = reasonOf(item);
  assert.ok(
    typeof reasonValue === "string" && reasonValue.length > 0,
    `${label} must carry a park reason (reason/code)`
  );
  if (reason) {
    assert.equal(reasonValue, reason, `${label} must carry reason ${reason} (got ${reasonValue})`);
  }
  assert.ok(
    typeof item.summary === "string" && item.summary.trim().length > 0,
    `${label} must carry a non-empty summary`
  );
  if (summaryPattern) {
    assert.match(item.summary, summaryPattern, `${label} summary must match ${summaryPattern}`);
  }
  assert.ok(
    item.since && Number.isFinite(Date.parse(item.since)),
    `${label} must carry an ISO since timestamp`
  );
  assert.ok(
    Number.isFinite(item.ageSeconds) && item.ageSeconds >= 0,
    `${label} must carry a non-negative ageSeconds`
  );
  const action = actionTextOf(item);
  assert.ok(action.length > 0, `${label} must carry the action that clears it`);
  if (reasonValue === FEED_REASONS.scope) {
    assert.equal(item.action.kind, "widen_and_resume");
    assert.equal(item.action.method, "POST");
    assert.equal(item.action.path, `/v1/workstreams/${encodeURIComponent(item.workstreamId)}/scope-decision`);
  }
  if (actionPattern) {
    assert.match(action, actionPattern, `${label} action must match ${actionPattern}: ${action}`);
  }
  if (minAgeSeconds > 0) {
    assert.ok(
      Number.isFinite(item.ageSeconds) && item.ageSeconds >= minAgeSeconds,
      `${label}: ageSeconds must be at least ${minAgeSeconds}`
    );
  }
}

export function assertSingleFeedItemForWorkstream(feed, workstreamId, label = workstreamId) {
  const items = feedItemsForWorkstream(feed, workstreamId);
  assert.equal(
    items.length,
    1,
    `${label} must appear exactly once in the feed (got ${items.length}: ${items.map((i) => i.id).join(", ")})`
  );
  return items[0];
}

export function assertSingleFeedItemForPlan(feed, epicId, label = epicId) {
  const items = feedItemsForPlan(feed, epicId);
  assert.equal(
    items.length,
    1,
    `${label} must appear exactly once in the feed (got ${items.length}: ${items.map((i) => i.id).join(", ")})`
  );
  return items[0];
}

/** Audit rows that mention `workstreamId` as a scope/widen/share/transfer action. */
export function scopeAuditRows(store, workstreamId) {
  return readAuditLog(store).filter(
    (row) =>
      /scope|widen|share|transfer/i.test(String(row.action || "")) &&
      JSON.stringify(row.details || {}).includes(workstreamId)
  );
}

export function auditRowsMentioning(store, text) {
  return readAuditLog(store).filter((row) =>
    JSON.stringify(row.details || {}).includes(text)
  );
}

/**
 * Another tenant's store on the same database, for isolation checks.
 * The schema seeds fixed agent ids per org, so free those seeded rows first to
 * let a second org exist in the same database for the isolation test.
 */
export function createOtherTenantStore(t, fixtureOrDbPath, orgId = "org_m1_other") {
  const fixture =
    typeof fixtureOrDbPath === "string" ? { dbPath: fixtureOrDbPath } : fixtureOrDbPath;
  if (fixture.store?.db) {
    fixture.store.db.prepare("DELETE FROM agents").run();
  }
  const store = createV2Store(fixture.dbPath, { orgId });
  t.after(() => {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  });
  return store;
}

export async function createWaitingFixture(t) {
  const fixture = await createM1Router(t);
  const { call, store, dbPath } = fixture;

  async function createDraftEpic({
    title = "M1 waiting epic",
    objective = "M1 waiting feed objective",
    repoFullName = "acme/widgets",
  } = {}) {
    const res = await call("POST", "/v1/epics", { title, objective, repoFullName });
    assert.equal(res.status, 201, `createEpic failed: ${JSON.stringify(res.json)}`);
    return { epicId: res.json.epic.id, epic: res.json.epic };
  }

  async function proposePlan(
    epicId,
    {
      objective = "M1 waiting feed objective",
      workstreams = [
        { key: "A", title: "Stream A", role: "implementer", scopeGlobs: ["src/a/**"] },
      ],
      dependencies = [],
    } = {}
  ) {
    const res = await call("POST", `/v1/epics/${encodeURIComponent(epicId)}/plan`, {
      plan: { objective, workstreams, dependencies },
    });
    assert.equal(res.status, 200, `proposePlan failed: ${JSON.stringify(res.json)}`);
    return res.json.epic;
  }

  async function approvePlan(epicId) {
    const res = await call("POST", `/v1/epics/${encodeURIComponent(epicId)}/approve`, {
      actor: "owner",
    });
    assert.equal(res.status, 200, `approvePlan failed: ${JSON.stringify(res.json)}`);
    return res.json.epic;
  }

  async function listWorkstreams(epicId) {
    const query = epicId ? `?epicId=${encodeURIComponent(epicId)}` : "";
    const res = await call("GET", `/v1/workstreams${query}`);
    assert.equal(res.status, 200, `listWorkstreams failed: ${JSON.stringify(res.json)}`);
    return res.json.workstreams || [];
  }

  async function getWorkstream(workstreamId) {
    const rows = await listWorkstreams();
    return rows.find((row) => row.id === workstreamId) || null;
  }

  async function seedEpic({
    title = "M1 waiting epic",
    objective = "M1 waiting feed objective",
    repoFullName = "acme/widgets",
    workstreams,
    dependencies = [],
    approve = true,
  } = {}) {
    const streams = workstreams || [
      { key: "A", title: "Stream A", role: "implementer", scopeGlobs: ["src/a/**"] },
    ];
    const created = await createDraftEpic({ title, objective, repoFullName });
    await proposePlan(created.epicId, { objective, workstreams: streams, dependencies });
    if (approve) await approvePlan(created.epicId);
    const rows = await listWorkstreams(created.epicId);
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
    return {
      ...created,
      workstreams: rows,
      byKey,
      ws: byKey.A || rows[0],
      repoFullName,
    };
  }

  async function feed() {
    const res = await call("GET", "/v1/needs-you");
    assert.equal(res.status, 200, `GET /v1/needs-you failed: ${JSON.stringify(res.json)}`);
    return res.json;
  }

  async function scopeDecision(workstreamId, body) {
    return call(
      "POST",
      `/v1/workstreams/${encodeURIComponent(workstreamId)}/scope-decision`,
      body
    );
  }

  async function transferScope(workstreamId, body) {
    return call(
      "POST",
      `/v1/workstreams/${encodeURIComponent(workstreamId)}/scope/transfer`,
      body
    );
  }

  async function pause(workstreamId, { actor = "owner", reason = "paused for test" } = {}) {
    return call("POST", `/v1/workstreams/${encodeURIComponent(workstreamId)}/pause`, {
      actor,
      reason,
    });
  }

  async function resume(workstreamId, { actor = "owner", reason = "resumed for test" } = {}) {
    return call("POST", `/v1/workstreams/${encodeURIComponent(workstreamId)}/resume`, {
      actor,
      reason,
    });
  }

  async function claim(workstreamId, holder = "m1-waiting-holder") {
    const res = await call("POST", `/v1/workstreams/${encodeURIComponent(workstreamId)}/claim`, {
      holder,
    });
    assert.equal(res.status, 200, `claim ${workstreamId} failed: ${JSON.stringify(res.json)}`);
    return res.json;
  }

  /** Park a ready stream as a scope gap (store operation; no HTTP route exists for the agent path). */
  function parkScopeGap(ws, { paths, reason = "requirement needs files outside the approved scope" }) {
    return store.parkScopeGap(ws.id, { paths, reason });
  }

  /** Complete a stream once (as its launch would) so a reviewer verdict can apply to it. */
  function finishCompleted(ws, { prRef, branch } = {}) {
    const pr = prRef || `https://github.com/acme/widgets/pull/${String(ws.id).slice(-4)}`;
    const br = branch || `seos/${ws.key}-${String(ws.id).slice(-6)}`;
    store.claimWorkstream(ws.id, { holder: "m1-waiting-setup" });
    store.finishTerminalAttempt(ws.id, {
      runRef: `run_${ws.id}`,
      actor: "m1-waiting-setup",
      prRef: pr,
      branch: br,
    });
    return { prRef: pr, branch: br };
  }

  function parkAtRepairLimit(ws) {
    const { prRef, branch } = finishCompleted(ws);
    store.applyReviewVerdict({
      targetWorkstreamId: ws.id,
      verdict: "request_changes",
      summary: "Tests still fail on the normal entry point.",
      findings: [{ id: "F-001", severity: "P1", issue: "no test" }],
      headSha: "a".repeat(40),
      prRef,
    });
    store.finishTerminalAttempt(ws.id, {
      runRef: `run_fixup_${ws.id}`,
      actor: "m1-waiting-setup",
      prRef,
      branch,
    });
    const out = store.applyReviewVerdict({
      targetWorkstreamId: ws.id,
      verdict: "request_changes",
      summary: "Still missing the regression test.",
      findings: [{ id: "F-002", severity: "P1", issue: "still no test" }],
      headSha: "b".repeat(40),
      prRef,
    });
    assert.equal(out.targetState, "waiting_human", "repair limit must park the stream");
    return out;
  }

  function parkAwaitingMerge(ws) {
    const { prRef, branch } = finishCompleted(ws);
    const out = store.applyReviewVerdict({
      targetWorkstreamId: ws.id,
      verdict: "approve",
      summary: "LGTM",
      findings: [],
      headSha: "c".repeat(40),
      prRef,
    });
    assert.equal(out.targetState, "awaiting_merge", "approved review must await human merge");
    return { ...out, prRef, branch };
  }

  function parkScopeGapReview(ws) {
    const { prRef, branch } = finishCompleted(ws);
    const out = store.applyReviewVerdict({
      targetWorkstreamId: ws.id,
      verdict: "request_changes",
      summary: "The fix needs files outside the approved scope; widen it.",
      findings: [
        {
          id: "F-001",
          severity: "P1",
          issue: "shared state is outside this scope.",
          fix: "Owner widens the scope to src/lib/state.ts and src/lib/contracts.ts.",
        },
      ],
      headSha: "d".repeat(40),
      prRef,
    });
    assert.equal(out.targetState, "waiting_human", "scope-gap review must park the stream");
    return { ...out, prRef, branch };
  }

  async function parkByLaunchFailures(ws, { failures = 3 } = {}) {
    await withEnv({ SEOS_V2_MAX_LAUNCH_FAILURES: String(failures) }, async () => {
      for (let i = 0; i < failures; i += 1) {
        const { launch } = await fixture.queueRemoteLaunch(ws, {
          workerId: DEFAULT_WORKER_ID,
          intent: { repo: "acme/widgets" },
        });
        const done = await call(
          "POST",
          `/v1/workers/v2/launches/${encodeURIComponent(launch.id)}/complete`,
          {
            workerId: DEFAULT_WORKER_ID,
            result: {
              ok: false,
              code: "launch_failed",
              message: `worker exited ${i + 1}`,
            },
          }
        );
        assert.equal(done.status, 200, `launch fail ${i + 1} failed: ${JSON.stringify(done.json)}`);
      }
    });
    const row = store.getWorkstream(ws.id);
    assert.equal(row.state, "waiting_human", "launch failure streak must park the stream");
    return row;
  }

  async function parkVerificationEnv(ws, { message = "node is missing on the worker" } = {}) {
    const { launch } = await fixture.queueRemoteLaunch(ws, {
      workerId: DEFAULT_WORKER_ID,
      intent: { repo: "acme/widgets" },
    });
    const done = await call(
      "POST",
      `/v1/workers/v2/launches/${encodeURIComponent(launch.id)}/complete`,
      {
        workerId: DEFAULT_WORKER_ID,
        result: { ok: false, code: "verification_env", message },
      }
    );
    assert.equal(done.status, 200, `verification_env fail failed: ${JSON.stringify(done.json)}`);
    const row = store.getWorkstream(ws.id);
    assert.equal(row.state, "waiting_human", "environment failure must park the stream");
    return row;
  }

  async function completeAndMerge(ws) {
    finishCompleted(ws);
    return store.markMerged(ws.id, { actor: "owner" });
  }

  return {
    ...fixture,
    createDraftEpic,
    proposePlan,
    approvePlan,
    listWorkstreams,
    getWorkstream,
    seedEpic,
    seedApprovedEpic: seedEpic,
    seedProposedPlan: (opts = {}) => seedEpic({ ...opts, approve: false }),
    feed,
    scopeDecision,
    transferScope,
    pause,
    resume,
    claim,
    parkScopeGap,
    finishCompleted,
    parkAtRepairLimit,
    parkAwaitingMerge,
    parkScopeGapReview,
    parkByLaunchFailures,
    parkVerificationEnv,
    completeAndMerge,
  };
}
