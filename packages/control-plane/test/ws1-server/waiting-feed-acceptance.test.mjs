/**
 * M1 acceptance tests — Waiting feed and scope-gap card.
 *
 * WS1: one API lists every stream and epic waiting on the owner (scope gaps,
 * rejected reviews at the repair limit, launch failures, awaiting merge,
 * proposed plans), each with its park reason, age and the action that clears it.
 * Acceptance: every waiting_human stream and unapproved plan appears exactly
 * once with the right reason.
 *
 * WS2: a scope-gap card lists the requested paths with one Widen and resume
 * action; when another stream holds a requested file it names that stream and
 * lets the owner share the file with it. Acceptance: widening from the card is
 * audited with a reason; a lock held by another stream is shown, not silently
 * refused.
 *
 * WS1 copy of the stream-D acceptance tests: identical assertions, with
 * installWaitingSupport(store) applied to the fixture store (the wiring stream
 * calls it from createV2Router) and every AC-001 case enabled.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withEnv } from "../v2/fixtures/m1.mjs";
import { installWaitingSupport } from "../../src/ws1-server/index.mjs";
import {
  FEED_ACTION_PATTERNS,
  FEED_REASONS,
  actionTextOf,
  assertFeedAge,
  assertFeedEnvelope,
  assertFeedItem,
  assertSingleFeedItemForPlan,
  assertSingleFeedItemForWorkstream,
  auditRowsMentioning,
  createOtherTenantStore,
  feedItemsForPlan,
  feedItemsForWorkstream,
  reasonOf,
  scopeAuditRows,
  createWaitingFixture as createBaseWaitingFixture,
} from "../v2/fixtures/m1-waiting.mjs";

async function createWaitingFixture(t) {
  const w = await createBaseWaitingFixture(t);
  installWaitingSupport(w.store);
  return w;
}

// Runs today: proves the feed oracle fails on missing fields, wrong reasons and
// duplicates, so the skipped AC-001 assertions cannot pass vacuously.
test("AC-001 checks: the feed oracle rejects an unknown reason, missing age/action and duplicate rows", () => {
  const now = new Date();
  const parkedAt = new Date(now.getTime() - 60_000).toISOString();
  const item = {
    id: "ws:a",
    kind: "scope",
    workstreamId: "ws-a",
    reason: FEED_REASONS.scope,
    summary: "needs the shared types",
    since: parkedAt,
    ageSeconds: 60,
    action: { kind: "widen_and_resume", method: "POST", path: "/v1/workstreams/ws-a/scope-decision" },
  };
  const feed = { asOf: now.toISOString(), count: 1, items: [item] };
  assertFeedEnvelope(feed);
  assertFeedItem(item, {
    kind: "scope",
    reason: FEED_REASONS.scope,
    actionPattern: FEED_ACTION_PATTERNS.scope,
  });
  assertFeedAge(item, feed);
  assert.equal(reasonOf(item), "scope_gap");
  assert.match(actionTextOf(item), /scope-decision/);
  assert.equal(assertSingleFeedItemForWorkstream(feed, "ws-a").id, "ws:a");

  assert.throws(
    () => assertFeedItem(item, { reason: "paused" }),
    assert.AssertionError,
    "a wrong park reason must fail"
  );
  assert.throws(
    () => assertFeedItem({ ...item, action: undefined }),
    assert.AssertionError,
    "a row without its clearing action must fail"
  );
  assert.throws(
    () => assertFeedItem({ ...item, ageSeconds: undefined }),
    assert.AssertionError,
    "a row without its age must fail"
  );
  const duplicated = { ...feed, count: 2, items: [item, { ...item }] };
  assert.throws(
    () => assertFeedEnvelope(duplicated),
    assert.AssertionError,
    "the same row twice must fail"
  );
  assert.throws(
    () => assertSingleFeedItemForWorkstream(duplicated, "ws-a"),
    assert.AssertionError,
    "asking for one row per stream must catch duplicates"
  );
});

for (const [label, mutation] of [
  ["resume only", { action: "resume" }],
  ["wrong target", { action: { kind: "widen_and_resume", method: "POST", path: "/v1/workstreams/ws-b/scope-decision" } }],
  ["reset age", { ageSeconds: 0, since: "2026-01-01T00:01:00.000Z" }],
]) {
  test(`AC-001 F-001: the scope feed oracle rejects ${label}`, () => {
    const parkedAt = "2026-01-01T00:00:00.000Z";
    const feed = { asOf: "2026-01-01T00:01:00.000Z" };
    const item = {
      workstreamId: "ws-a",
      kind: "scope",
      reason: "scope_gap",
      summary: "needs shared types",
      since: parkedAt,
      ageSeconds: 60,
      action: { kind: "widen_and_resume", method: "POST", path: "/v1/workstreams/ws-a/scope-decision" },
    };
    function check(row) {
      assertFeedItem(row, { reason: FEED_REASONS.scope, actionPattern: FEED_ACTION_PATTERNS.scope });
      assertFeedAge(row, feed, "scope", parkedAt);
    }
    check(item);
    assert.throws(() => check({ ...item, ...mutation }), assert.AssertionError);
  });
}

test(
  "AC-001: the feed lists every waiting_human stream and unapproved plan exactly once with its park reason, age and action",
  async (t) => {
    const w = await createWaitingFixture(t);
    const seeded = await w.seedEpic({
      title: "Waiting states",
      workstreams: [
        { key: "A", title: "Scope gap", role: "implementer", scopeGlobs: ["pkg/**"] },
        { key: "B", title: "Review at repair limit", role: "implementer", scopeGlobs: ["src/b/**"] },
        { key: "C", title: "Launch failures", role: "implementer", scopeGlobs: ["src/c/**"] },
        { key: "D", title: "Paused stream", role: "implementer", scopeGlobs: ["src/d/**"] },
        { key: "E", title: "Awaiting merge", role: "implementer", scopeGlobs: ["src/e/**"] },
        { key: "F", title: "Environment failure", role: "implementer", scopeGlobs: ["src/f/**"] },
        { key: "G", title: "Ready, not waiting", role: "implementer", scopeGlobs: ["src/g/**"] },
        { key: "H", title: "Completed, not waiting", role: "implementer", scopeGlobs: ["src/h/**"] },
      ],
    });
    const { A, B, C, D, E, F, G, H } = seeded.byKey;

    await w.parkScopeGap(A, { paths: ["lib/types.ts"], reason: "needs the shared types" });
    w.parkAtRepairLimit(B);
    await w.parkByLaunchFailures(C, { failures: 3 });
    const paused = await w.pause(D.id, { actor: "owner", reason: "hold while I review" });
    assert.equal(paused.status, 200, JSON.stringify(paused.json));
    w.parkAwaitingMerge(E);
    await w.parkVerificationEnv(F);
    w.finishCompleted(H);
    assert.equal((await w.getWorkstream(H.id)).state, "completed");

    const proposed = await w.seedProposedPlan({
      title: "Proposed plan waiting for approval",
      workstreams: [
        { key: "Z", title: "Planned stream", role: "implementer", scopeGlobs: ["z/**"] },
      ],
    });
    const draft = await w.createDraftEpic({ title: "Draft epic with no plan" });
    const approvedIdle = await w.seedEpic({
      title: "Approved plan with nothing waiting",
      workstreams: [
        { key: "Y", title: "Idle stream", role: "implementer", scopeGlobs: ["y/**"] },
      ],
    });

    const feed = await w.feed();
    assertFeedEnvelope(feed);

    const expectedStreams = [
      { ws: A, kind: "scope", reason: FEED_REASONS.scope, action: FEED_ACTION_PATTERNS.scope },
      { ws: B, kind: "review", reason: FEED_REASONS.review, action: FEED_ACTION_PATTERNS.review },
      { ws: C, kind: "parked", reason: FEED_REASONS.launchFailures, action: FEED_ACTION_PATTERNS.resume },
      { ws: D, kind: "paused", reason: FEED_REASONS.paused, action: FEED_ACTION_PATTERNS.resume },
      { ws: E, kind: "merge", reason: FEED_REASONS.awaitingMerge, action: FEED_ACTION_PATTERNS.merge },
      { ws: F, kind: "parked", reason: FEED_REASONS.verificationEnv, action: FEED_ACTION_PATTERNS.resume },
    ];
    for (const expected of expectedStreams) {
      const item = assertSingleFeedItemForWorkstream(feed, expected.ws.id, expected.ws.title);
      assertFeedItem(item, {
        kind: expected.kind,
        reason: expected.reason,
        actionPattern: expected.action,
      });
      assertFeedAge(item, feed);
      assert.equal(item.epicId, seeded.epicId);
      assert.equal(item.workstreamId, expected.ws.id);
    }

    const planItem = assertSingleFeedItemForPlan(feed, proposed.epicId, proposed.epic.title);
    assertFeedItem(planItem, {
      kind: "plan",
      reason: FEED_REASONS.plan,
      actionPattern: FEED_ACTION_PATTERNS.plan,
    });
    assertFeedAge(planItem, feed);
    assert.equal(planItem.epicId, proposed.epicId);

    assert.equal(feedItemsForPlan(feed, draft.epicId).length, 0, "a draft epic is not waiting");
    assert.equal(
      feedItemsForPlan(feed, approvedIdle.epicId).length,
      0,
      "an approved plan is not waiting for approval"
    );
    assert.equal(feedItemsForWorkstream(feed, G.id).length, 0, "a ready stream is not waiting");
    assert.equal(feedItemsForWorkstream(feed, H.id).length, 0, "a completed stream is not waiting");
    assert.equal(
      feed.items.some((item) => item.epicId === draft.epicId),
      false,
      "no item may point at a draft epic"
    );

    const expectedWorkstreamIds = new Set(expectedStreams.map((e) => e.ws.id));
    for (const item of feed.items) {
      if (item.workstreamId) {
        assert.ok(
          expectedWorkstreamIds.has(item.workstreamId),
          `unexpected stream in the feed: ${item.id} (${item.kind}/${reasonOf(item)})`
        );
      }
    }
    assert.equal(
      feed.count,
      expectedStreams.length + 1,
      `feed must contain exactly the waiting streams and the proposed plan: ${JSON.stringify(
        feed.items.map((i) => ({ id: i.id, kind: i.kind, reason: reasonOf(i) }))
      )}`
    );
  }
);

test(
  "AC-001: the feed matches workstream states for every combination of unapproved plans and parked streams (property)",
  async (t) => {
    // Exhaustive property over all four subsets of two streams, each present or
    // not waiting, crossed with a proposed plan or no plan.
    const parkers = [
      {
        name: "scope_gap",
        kind: "scope",
        reason: FEED_REASONS.scope,
        action: FEED_ACTION_PATTERNS.scope,
        park: async (w, ws) =>
          w.parkScopeGap(ws, { paths: ["lib/shared/state.ts"], reason: "needs shared state" }),
      },
      {
        name: "review_rejected",
        kind: "review",
        reason: FEED_REASONS.review,
        action: FEED_ACTION_PATTERNS.review,
        park: async (w, ws) => w.parkAtRepairLimit(ws),
      },
      {
        name: "launch_failures",
        kind: "parked",
        reason: FEED_REASONS.launchFailures,
        action: FEED_ACTION_PATTERNS.resume,
        park: async (w, ws) => w.parkByLaunchFailures(ws, { failures: 3 }),
      },
      {
        name: "paused",
        kind: "paused",
        reason: FEED_REASONS.paused,
        action: FEED_ACTION_PATTERNS.resume,
        park: async (w, ws) => {
          const res = await w.pause(ws.id, { actor: "owner", reason: "hold" });
          assert.equal(res.status, 200, JSON.stringify(res.json));
        },
      },
      {
        name: "awaiting_merge",
        kind: "merge",
        reason: FEED_REASONS.awaitingMerge,
        action: FEED_ACTION_PATTERNS.merge,
        park: async (w, ws) => w.parkAwaitingMerge(ws),
      },
    ];

    let caseIndex = 0;
    for (const planPending of [false, true]) {
      for (let mask = 0; mask < 4; mask += 1) {
        const chosen = [0, 1].filter((i) => mask & (1 << i));
        const w = await createWaitingFixture(t);
        const streams = [0, 1].map((i) => ({
          key: String.fromCharCode(65 + i),
          title: `Stream ${i}`,
          role: "implementer",
          scopeGlobs: [`src/s${i}/**`],
        }));
        const seeded = await w.seedEpic({
          title: `Feed matrix ${caseIndex}`,
          workstreams: streams,
        });
        const expected = new Map();
        for (const i of chosen) {
          const ws = seeded.byKey[streams[i].key];
          const parker = parkers[(caseIndex + i) % parkers.length];
          await parker.park(w, ws);
          expected.set(ws.id, parker);
        }
        let pendingPlan = null;
        if (planPending) {
          pendingPlan = await w.seedProposedPlan({
            title: `Matrix pending plan ${caseIndex}`,
            workstreams: [
              { key: "Z", title: "Planned stream", role: "implementer", scopeGlobs: ["z/**"] },
            ],
          });
        }

        const feed = await w.feed();
        assertFeedEnvelope(feed, `matrix case ${caseIndex}`);
        for (const stream of streams) {
          const ws = seeded.byKey[stream.key];
          const items = feedItemsForWorkstream(feed, ws.id);
          if (expected.has(ws.id)) {
            const parker = expected.get(ws.id);
            const item = assertSingleFeedItemForWorkstream(
              feed,
              ws.id,
              `case ${caseIndex} ${ws.key}`
            );
            assertFeedItem(item, {
              kind: parker.kind,
              reason: parker.reason,
              actionPattern: parker.action,
            });
            assertFeedAge(item, feed);
          } else {
            assert.equal(
              items.length,
              0,
              `case ${caseIndex}: non-waiting stream ${ws.key} must not appear`
            );
          }
        }
        if (pendingPlan) {
          const item = assertSingleFeedItemForPlan(
            feed,
            pendingPlan.epicId,
            `case ${caseIndex} pending plan`
          );
          assertFeedItem(item, {
            kind: "plan",
            reason: FEED_REASONS.plan,
            actionPattern: FEED_ACTION_PATTERNS.plan,
          });
        } else {
          assert.equal(
            feed.items.some((item) => item.kind === "plan" && item.epicId === seeded.epicId),
            false,
            `case ${caseIndex}: an approved plan must not appear as pending`
          );
        }
        assert.equal(
          feed.count,
          expected.size + (pendingPlan ? 1 : 0),
          `case ${caseIndex}: feed must contain exactly the waiting rows once each`
        );
        caseIndex += 1;
      }
    }
  }
);

test(
  "AC-001: a scope-gap card lists the requested paths and Widen and resume widens, resumes, and audits the reason",
  async (t) => {
    const w = await createWaitingFixture(t);
    const seeded = await w.seedEpic({
      title: "Scope gap card",
      workstreams: [
        { key: "A", title: "Needs shared types", role: "implementer", scopeGlobs: ["pkg/**"] },
      ],
    });
    const ws = seeded.byKey.A;
    const parkedAt = new Date();
    t.mock.timers.enable({ apis: ["Date"], now: parkedAt });
    await w.parkScopeGap(ws, {
      paths: ["lib/types.ts", "pkg/covered.ts", "lib/extra/**"],
      reason: "needs shared types",
    });

    t.mock.timers.tick(60_000);
    const feedBefore = await w.feed();
    assertFeedEnvelope(feedBefore);
    const card = assertSingleFeedItemForWorkstream(feedBefore, ws.id, "scope-gap stream");
    assertFeedItem(card, {
      kind: "scope",
      reason: FEED_REASONS.scope,
      actionPattern: FEED_ACTION_PATTERNS.scope,
    });
    assertFeedAge(card, feedBefore, "scope-gap stream", parkedAt);
    assert.equal(card.ageSeconds, 60);
    assert.deepEqual([...card.scope.current].sort(), ["pkg/**"]);
    assert.deepEqual(
      [...card.scope.asked].sort(),
      ["lib/extra/**", "lib/types.ts"],
      "the card lists the requested paths not already covered by the current scope"
    );
    assert.deepEqual(card.scope.locks || [], [], "no other stream holds the requested paths");
    assert.equal(scopeAuditRows(w.store, ws.id).length, 0, "nothing audited before the decision");

    const reason = "Owner approved the shared types from the card";
    const decision = await w.call(card.action.method, card.action.path, {
      actor: "owner",
      reason,
      globs: card.scope.asked,
    });
    assert.equal(decision.status, 200, `scope-decision failed: ${JSON.stringify(decision.json)}`);
    assert.deepEqual(
      [...decision.json.added].sort(),
      ["lib/extra/**", "lib/types.ts"],
      "the decision adds exactly the requested paths"
    );

    const row = await w.getWorkstream(ws.id);
    assert.equal(row.state, "ready", "the widened stream resumes");
    assert.deepEqual(
      [...row.scopeGlobs].sort(),
      ["lib/extra/**", "lib/types.ts", "pkg/**"],
      "widening is add-only"
    );

    const feedAfter = await w.feed();
    assertFeedEnvelope(feedAfter);
    assert.equal(
      feedItemsForWorkstream(feedAfter, ws.id).length,
      0,
      "a widened and resumed stream leaves the feed"
    );

    const audit = scopeAuditRows(w.store, ws.id);
    assert.equal(audit.length, 1, "widening from the card writes exactly one audit entry");
    assert.equal(audit[0].actor, "owner");
    assert.match(String(audit[0].action), /scope|widen/i);
    const details = JSON.stringify(audit[0].details);
    assert.ok(details.includes(reason), `audit details must record the reason: ${details}`);
    assert.ok(details.includes(ws.id), `audit details must name the stream: ${details}`);
    for (const path of ["lib/types.ts", "lib/extra/**"]) {
      assert.ok(details.includes(path), `audit details must record widened path ${path}: ${details}`);
    }
  }
);

test(
  "AC-001: a review scope-gap card lists paths named by the review and widens with an audited reason before the fix round",
  async (t) => {
    const w = await createWaitingFixture(t);
    const seeded = await w.seedEpic({
      title: "Review scope gap card",
      workstreams: [
        { key: "F", title: "Review needs scope", role: "implementer", scopeGlobs: ["src/timer/**"] },
      ],
    });
    const ws = seeded.byKey.F;
    w.parkScopeGapReview(ws);

    const feedBefore = await w.feed();
    assertFeedEnvelope(feedBefore);
    const card = assertSingleFeedItemForWorkstream(feedBefore, ws.id, "review scope-gap stream");
    assertFeedItem(card, {
      kind: "scope",
      reason: FEED_REASONS.scope,
      actionPattern: FEED_ACTION_PATTERNS.scope,
    });
    assert.deepEqual(
      [...card.scope.asked].sort(),
      ["src/lib/contracts.ts", "src/lib/state.ts"],
      "the card lists the paths the review named, excluding covered paths and .seos notes"
    );

    const reason = "Review needs shared state before the fix round";
    const decision = await w.call(card.action.method, card.action.path, {
      actor: "owner",
      reason,
      globs: card.scope.asked,
    });
    assert.equal(decision.status, 200, `scope-decision failed: ${JSON.stringify(decision.json)}`);
    assert.deepEqual(
      [...decision.json.added].sort(),
      ["src/lib/contracts.ts", "src/lib/state.ts"]
    );
    const row = await w.getWorkstream(ws.id);
    assert.equal(row.state, "changes_requested", "a review scope gap gets its fix round");
    assert.deepEqual(
      [...row.scopeGlobs].sort(),
      ["src/lib/contracts.ts", "src/lib/state.ts", "src/timer/**"]
    );
    assert.equal(
      feedItemsForWorkstream(await w.feed(), ws.id).length,
      0,
      "the review scope-gap card leaves the feed once decided"
    );

    const audit = scopeAuditRows(w.store, ws.id);
    assert.equal(audit.length, 1, "the widening decision is audited once");
    assert.equal(audit[0].actor, "owner");
    const details = JSON.stringify(audit[0].details);
    assert.ok(details.includes(reason), `audit details must record the reason: ${details}`);
    assert.ok(details.includes(ws.id), `audit details must name the stream: ${details}`);
  }
);

test(
  "AC-001: a requested file held by another stream is named on the card, refused with nothing changed, then shared before widening",
  async (t) => {
    const w = await createWaitingFixture(t);
    const seeded = await w.seedEpic({
      title: "Held path card",
      workstreams: [
        { key: "A", title: "Needs shared types", role: "implementer", scopeGlobs: ["pkg/**"] },
        {
          key: "B",
          title: "Holds shared types",
          role: "implementer",
          scopeGlobs: ["lib/types.ts", "lib/b/**"],
        },
      ],
    });
    const { A, B } = seeded.byKey;
    w.claim(B.id, "m1-waiting-holder");
    await w.parkScopeGap(A, {
      paths: ["lib/types.ts", "lib/free.ts"],
      reason: "needs the shared types",
    });

    let feed = await w.feed();
    assertFeedEnvelope(feed);
    let card = assertSingleFeedItemForWorkstream(feed, A.id, "scope-gap stream");
    assertFeedItem(card, {
      kind: "scope",
      reason: FEED_REASONS.scope,
      actionPattern: FEED_ACTION_PATTERNS.scope,
    });
    assert.deepEqual(
      [...card.scope.asked].sort(),
      ["lib/free.ts", "lib/types.ts"],
      "the held path stays listed rather than being silently dropped"
    );
    assert.equal(card.scope.locks.length, 1, "the card shows the lock held by another stream");
    const lock = card.scope.locks[0];
    assert.equal(lock.glob, "lib/types.ts");
    assert.equal(lock.workstreamId, B.id);
    assert.equal(lock.key, "B");
    assert.equal(lock.running, true, "the holder is running");

    // The single Widen and resume action with the held path is refused without
    // partially widening the free path or resuming the stream.
    const refused = await w.call(card.action.method, card.action.path, {
      actor: "owner",
      reason: "try widening both paths",
      globs: card.scope.asked,
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, "E03");
    let rowA = await w.getWorkstream(A.id);
    assert.equal(rowA.state, "waiting_human", "the stream stays parked");
    assert.deepEqual(rowA.scopeGlobs, ["pkg/**"], "no requested path may be added on refusal");
    assert.equal(scopeAuditRows(w.store, A.id).length, 0, "a refused decision is not audited");
    feed = await w.feed();
    assert.equal(
      feedItemsForWorkstream(feed, A.id).length,
      1,
      "the card remains waiting after the refusal"
    );

    // Sharing a running stream's file is refused too; the holder keeps it.
    const shareRefused = await w.transferScope(A.id, {
      actor: "owner",
      glob: "lib/types.ts",
      reason: "share while B runs",
    });
    assert.equal(shareRefused.status, 409, JSON.stringify(shareRefused.json));
    assert.equal(shareRefused.json.code, "E03");
    let rowB = await w.getWorkstream(B.id);
    assert.ok(rowB.scopeGlobs.includes("lib/types.ts"), "running holder keeps the path");

    // Pausing the holder keeps its lock but makes the path shareable; the card
    // still names B and now shows it is not running.
    const paused = await w.pause(B.id, { actor: "owner", reason: "free the shared file" });
    assert.equal(paused.status, 200, JSON.stringify(paused.json));
    feed = await w.feed();
    card = assertSingleFeedItemForWorkstream(feed, A.id, "scope-gap stream after pause");
    assert.equal(card.scope.locks.length, 1);
    assert.equal(card.scope.locks[0].key, "B");
    assert.equal(card.scope.locks[0].running, false);

    const shareReason = "Share lib/types.ts with A";
    const shared = await w.transferScope(A.id, {
      actor: "owner",
      glob: "lib/types.ts",
      reason: shareReason,
    });
    assert.equal(shared.status, 200, `share failed: ${JSON.stringify(shared.json)}`);
    assert.deepEqual(shared.json.added, ["lib/types.ts"]);
    rowA = await w.getWorkstream(A.id);
    rowB = await w.getWorkstream(B.id);
    assert.ok(rowA.scopeGlobs.includes("lib/types.ts"), "requester gains the shared path");
    assert.equal(rowB.scopeGlobs.includes("lib/types.ts"), false, "holder gives up the shared path");
    assert.ok(rowB.scopeGlobs.includes("lib/b/**"), "holder keeps its other paths");

    const reason = "Widen from the card after sharing the held file";
    const decision = await w.call(card.action.method, card.action.path, {
      actor: "owner",
      reason,
      globs: ["lib/types.ts", "lib/free.ts"],
    });
    assert.equal(decision.status, 200, `scope-decision failed: ${JSON.stringify(decision.json)}`);
    assert.deepEqual(decision.json.added, ["lib/free.ts"]);
    rowA = await w.getWorkstream(A.id);
    assert.equal(rowA.state, "ready", "the stream resumes after widening");
    assert.deepEqual(
      [...rowA.scopeGlobs].sort(),
      ["lib/free.ts", "lib/types.ts", "pkg/**"]
    );
    const audit = scopeAuditRows(w.store, A.id);
    assert.ok(
      audit.some((entry) => JSON.stringify(entry.details).includes(reason)),
      "the widening from the card is audited with its reason"
    );

    feed = await w.feed();
    assertFeedEnvelope(feed);
    assert.equal(
      feedItemsForWorkstream(feed, A.id).length,
      0,
      "the widened and resumed stream leaves the feed"
    );
    const pausedB = assertSingleFeedItemForWorkstream(feed, B.id, "paused holder");
    assertFeedItem(pausedB, {
      kind: "paused",
      reason: FEED_REASONS.paused,
      actionPattern: FEED_ACTION_PATTERNS.resume,
    });
  }
);

test(
  "AC-001: sharing a held path is refused when the holder starts running between the card and the action",
  async (t) => {
    const w = await createWaitingFixture(t);
    const seeded = await w.seedEpic({
      title: "Changed holder",
      workstreams: [
        { key: "A", title: "Needs shared types", role: "implementer", scopeGlobs: ["pkg/**"] },
        { key: "B", title: "Holds shared types", role: "implementer", scopeGlobs: ["lib/types.ts"] },
      ],
    });
    const { A, B } = seeded.byKey;

    w.claim(B.id, "m1-waiting-holder");
    const pausedB = await w.pause(B.id, { actor: "owner", reason: "park the holder" });
    assert.equal(pausedB.status, 200, JSON.stringify(pausedB.json));
    await w.parkScopeGap(A, { paths: ["lib/types.ts"], reason: "needs shared types" });

    let feed = await w.feed();
    const card = assertSingleFeedItemForWorkstream(feed, A.id, "scope-gap stream");
    assert.equal(card.scope.locks.length, 1);
    assert.equal(card.scope.locks[0].key, "B");
    assert.equal(card.scope.locks[0].running, false, "card shows the holder is parked");

    // The holder resumes and claims before the owner clicks share.
    const resumed = await w.resume(B.id, { actor: "owner", reason: "back to work" });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    await w.claim(B.id, "m1-waiting-holder");

    const refused = await w.transferScope(A.id, {
      actor: "owner",
      glob: "lib/types.ts",
      reason: "share from a stale card",
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, "E03");
    assert.match(String(refused.json.error || ""), /B|scope locked|running/i);

    const rowA = await w.getWorkstream(A.id);
    assert.equal(rowA.state, "waiting_human", "the requester stays parked");
    assert.deepEqual(rowA.scopeGlobs, ["pkg/**"], "no partial widen happened");
    const rowB = await w.getWorkstream(B.id);
    assert.ok(rowB.scopeGlobs.includes("lib/types.ts"), "the now-running holder keeps its path");
    assert.equal(scopeAuditRows(w.store, A.id).length, 0, "a refused share is not audited");

    feed = await w.feed();
    const refreshed = assertSingleFeedItemForWorkstream(feed, A.id, "scope-gap stream refreshed");
    assert.equal(refreshed.scope.locks[0].key, "B");
    assert.equal(refreshed.scope.locks[0].running, true, "the card refreshes the holder state");
  }
);

test(
  "AC-001: scope decisions are owner-only, tenant-scoped, retry-safe and reject stale or invalid cards",
  async (t) => {
    const w = await createWaitingFixture(t);
    const seeded = await w.seedEpic({
      title: "Tenant A",
      repoFullName: "acme/tenant-a",
      workstreams: [
        { key: "A", title: "Tenant A stream", role: "implementer", scopeGlobs: ["pkg/a/**"] },
        { key: "C", title: "Tenant A retry stream", role: "implementer", scopeGlobs: ["pkg/c/**"] },
      ],
    });
    const { A, C } = seeded.byKey;
    await w.parkScopeGap(A, { paths: ["lib/a.ts"], reason: "needs a" });
    await w.parkScopeGap(C, { paths: ["lib/c.ts"], reason: "needs c" });

    await withEnv({ SEOS_V2_STEWARD_ACTORS: "agent:steward" }, async () => {
      for (const actor of ["agent:bot", "agent:steward", "Agent:Steward"]) {
        const denied = await w.scopeDecision(A.id, {
          actor,
          reason: "agent attempt",
          globs: ["lib/a.ts"],
        });
        assert.equal(denied.status, 403, `${actor}: ${JSON.stringify(denied.json)}`);
        assert.equal(denied.json.code, "E08");
        const deniedShare = await w.transferScope(A.id, {
          actor,
          glob: "lib/a.ts",
          reason: "agent attempt",
        });
        assert.equal(deniedShare.status, 403, `${actor}: ${JSON.stringify(deniedShare.json)}`);
        assert.equal(deniedShare.json.code, "E08");
      }
    });
    let rowA = await w.getWorkstream(A.id);
    assert.equal(rowA.state, "waiting_human", "agents may not decide scope");
    assert.deepEqual(rowA.scopeGlobs, ["pkg/a/**"]);
    assert.equal(scopeAuditRows(w.store, A.id).length, 0, "refused agents leave no audit");

    const invalid = await w.scopeDecision(A.id, {
      actor: "owner",
      reason: "path escapes the repo",
      globs: ["../outside.ts"],
    });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
    assert.equal((await w.getWorkstream(A.id)).state, "waiting_human");
    assert.deepEqual((await w.getWorkstream(A.id)).scopeGlobs, ["pkg/a/**"]);
    assert.equal(scopeAuditRows(w.store, A.id).length, 0, "invalid glob writes no audit");

    // A second tenant sharing the database never leaks into this feed and its
    // ids cannot be driven through this tenant's routes.
    const other = createOtherTenantStore(t, w, "org_m1_other");
    const otherEpic = other.createEpic({
      title: "Other tenant secret plan",
      objective: "secret",
      repoFullName: "acme/other",
    });
    other.proposePlan(otherEpic.id, {
      objective: "secret",
      workstreams: [
        { key: "Z", title: "Other tenant stream", role: "implementer", scopeGlobs: ["z/**"] },
      ],
      dependencies: [],
    });
    other.approvePlan(otherEpic.id, { actor: "owner" });
    const otherWs = other.listWorkstreams({ epicId: otherEpic.id })[0];
    other.parkScopeGap(otherWs.id, { paths: ["lib/z.ts"], reason: "tenant z gap" });
    const otherPending = other.createEpic({
      title: "Other tenant pending plan",
      objective: "pending",
      repoFullName: "acme/other",
    });
    other.proposePlan(otherPending.id, {
      objective: "pending",
      workstreams: [
        { key: "Y", title: "Other pending stream", role: "implementer", scopeGlobs: ["y/**"] },
      ],
      dependencies: [],
    });

    const feed = await w.feed();
    assertFeedEnvelope(feed);
    assert.equal(
      feedItemsForWorkstream(feed, otherWs.id).length,
      0,
      "another tenant's waiting stream must not appear"
    );
    assert.equal(
      feedItemsForPlan(feed, otherPending.id).length,
      0,
      "another tenant's pending plan must not appear"
    );

    const tenantDecision = await w.scopeDecision(otherWs.id, {
      actor: "owner",
      reason: "cross-tenant decision",
      globs: ["lib/z.ts"],
    });
    assert.equal(tenantDecision.status, 404, JSON.stringify(tenantDecision.json));
    const tenantTransfer = await w.transferScope(otherWs.id, {
      actor: "owner",
      glob: "lib/z.ts",
      reason: "cross-tenant share",
    });
    assert.equal(tenantTransfer.status, 404, JSON.stringify(tenantTransfer.json));
    const otherRow = other.getWorkstream(otherWs.id);
    assert.equal(otherRow.state, "waiting_human", "another tenant's stream is untouched");
    assert.deepEqual(otherRow.scopeGlobs, ["z/**"]);
    assert.equal(
      auditRowsMentioning(w.store, otherWs.id).length,
      0,
      "no audit row may mention another tenant's stream"
    );

    // First decision succeeds and is audited once.
    const reason = "Owner approved scope for A";
    const first = await w.scopeDecision(A.id, {
      actor: "owner",
      reason,
      globs: ["lib/a.ts"],
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    rowA = await w.getWorkstream(A.id);
    assert.equal(rowA.state, "ready");
    assert.deepEqual([...rowA.scopeGlobs].sort(), ["lib/a.ts", "pkg/a/**"]);
    assert.equal(scopeAuditRows(w.store, A.id).length, 1);
    assert.equal(JSON.stringify(scopeAuditRows(w.store, A.id)[0].details).includes(reason), true);

    // Replaying the stale card is refused and does not duplicate the audit.
    const replay = await w.scopeDecision(A.id, {
      actor: "owner",
      reason: "stale replay",
      globs: ["lib/a.ts"],
    });
    assert.equal(replay.status, 409, JSON.stringify(replay.json));
    rowA = await w.getWorkstream(A.id);
    assert.equal(rowA.state, "ready");
    assert.deepEqual([...rowA.scopeGlobs].sort(), ["lib/a.ts", "pkg/a/**"]);
    assert.equal(scopeAuditRows(w.store, A.id).length, 1, "a stale replay writes no audit");

    // Concurrent duplicate decisions on C: one wins, one is refused, one audit.
    const attempts = await Promise.all([
      w.scopeDecision(C.id, { actor: "owner", reason: "first concurrent", globs: ["lib/c.ts"] }),
      w.scopeDecision(C.id, { actor: "owner", reason: "second concurrent", globs: ["lib/c.ts"] }),
    ]);
    assert.deepEqual(
      attempts.map((res) => res.status).sort((x, y) => x - y),
      [200, 409],
      "exactly one concurrent decision may win"
    );
    assert.equal(scopeAuditRows(w.store, C.id).length, 1, "concurrent retries write one audit");
    const rowC = await w.getWorkstream(C.id);
    assert.equal(rowC.state, "ready");
    assert.deepEqual([...rowC.scopeGlobs].sort(), ["lib/c.ts", "pkg/c/**"]);

    const finalFeed = await w.feed();
    assertFeedEnvelope(finalFeed);
    assert.equal(feedItemsForWorkstream(finalFeed, A.id).length, 0);
    assert.equal(feedItemsForWorkstream(finalFeed, C.id).length, 0);
  }
);

test(
  "AC-001: a scope-gap card lists exactly the requested paths not already covered for every generated case (property)",
  async (t) => {
    const w = await createWaitingFixture(t);
    const currentSets = [[], ["src/**"], ["docs/**", "lib/types.ts"], ["pkg/**", "src/a.ts"]];
    const requestedSets = [
      ["src/a.ts"],
      ["src/a.ts", "src/lib/b.ts", "docs/readme.md"],
      ["src/lib/b.ts", "src/lib/b.ts", "pkg/x/**", "lib/types.ts"],
    ];
    // Independent coverage rule: exact match, or a `dir/**` glob prefix.
    const covers = (current, path) =>
      current.some(
        (glob) => glob === path || (glob.endsWith("/**") && path.startsWith(glob.slice(0, -2)))
      );

    const cases = [];
    let index = 0;
    for (const current of currentSets) {
      for (const requested of requestedSets) {
        const title = `Scope card property ${index}`;
        const seeded = await w.seedEpic({
          title,
          objective: title,
          repoFullName: `acme/scope-property-${index}`,
          workstreams: [
            {
              key: "A",
              title,
              role: "implementer",
              scopeGlobs: current,
            },
          ],
        });
        const ws = seeded.byKey.A;
        await w.parkScopeGap(ws, { paths: requested, reason: `case ${index}` });
        const expectedAsked = [
          ...new Set(requested.map((p) => p.trim()).filter(Boolean)),
        ]
          .filter((path) => !covers(current, path))
          .sort();
        cases.push({ index, ws, current, requested, expectedAsked });
        index += 1;
      }
    }

    const feed = await w.feed();
    assertFeedEnvelope(feed);
    for (const entry of cases) {
      const item = assertSingleFeedItemForWorkstream(
        feed,
        entry.ws.id,
        `scope property case ${entry.index}`
      );
      assertFeedItem(item, {
        kind: "scope",
        reason: FEED_REASONS.scope,
        actionPattern: FEED_ACTION_PATTERNS.scope,
      });
      assert.deepEqual(
        [...item.scope.asked].sort(),
        entry.expectedAsked,
        `case ${entry.index}: requested ${JSON.stringify(entry.requested)} with current ${JSON.stringify(entry.current)}`
      );
      assert.deepEqual(
        [...item.scope.current].sort(),
        [...new Set(entry.current)].sort(),
        `case ${entry.index}: card reports the current scope`
      );
    }
  }
);
