/**
 * WS2 scope-gap card acceptance tests (enabled copy of the skipped AC-001
 * WS2 tests from test/v2/m1-waiting-feed-acceptance.test.mjs, run against the
 * real router with installScopeCardSupport applied on the store).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FEED_ACTION_PATTERNS,
  FEED_REASONS,
  assertFeedAge,
  assertFeedEnvelope,
  assertFeedItem,
  assertSingleFeedItemForWorkstream,
  auditRowsMentioning,
  createOtherTenantStore,
  feedItemsForPlan,
  feedItemsForWorkstream,
  scopeAuditRows,
} from "./fixtures.mjs";
import { withEnv } from "../v2/fixtures/m1.mjs";
import { createWaitingFixture } from "./fixtures.mjs";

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

for (const review of [false, true]) {
  test(`AC-001 F-001: sharing the last file clears the ${review ? "review" : "worker"} gap on refresh`, async (t) => {
    const w = await createWaitingFixture(t);
    const { byKey: { A, B } } = await w.seedEpic({
      title: "Single file transfer",
      workstreams: [
        { key: "A", title: "Requester", role: "implementer", scopeGlobs: ["src/lib/contracts.ts"] },
        { key: "B", title: "Holder", role: "implementer", scopeGlobs: ["src/lib/state.ts"] },
      ],
    });
    await w.claim(B.id);
    assert.equal((await w.pause(B.id)).status, 200);
    if (review) w.parkScopeGapReview(A);
    else await w.parkScopeGap(A, { paths: ["src/lib/state.ts"], reason: "needs state" });

    const card = assertSingleFeedItemForWorkstream(await w.feed(), A.id, "requester");
    const [lock] = card.scope.locks;
    assert.deepEqual(card.scope.asked, [lock.glob]);
    assert.equal(lock.key, B.key);
    assert.equal(lock.running, false);
    const reason = "Share the final requested file";
    const shared = await w.transferScope(card.workstreamId, { actor: "owner", glob: lock.glob, reason });
    assert.equal(shared.status, 200, JSON.stringify(shared.json));
    const refreshed = feedItemsForWorkstream(await w.feed(), A.id);
    assert.equal((await w.getWorkstream(A.id)).state, review ? "changes_requested" : "ready");
    assert.deepEqual(refreshed, []);
    assert.ok(JSON.stringify(scopeAuditRows(w.store, A.id)).includes(reason));
  });
}
