/** A stream that needs a scope change says which files, on every park, and warns before a round without them. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";
import { createV2Store } from "../../src/v2/store.mjs";
import { namedInReview, reviewRequiresScopeChange, scopeCovers, scopePathsFromReview } from "../../src/v2/scope-request.mjs";
import { installWaitingSupport } from "../../src/ws1-server/index.mjs";
import { installScopeCardSupport } from "../../src/ws2-scope/index.mjs";
import { collectAttention } from "../../src/v2/notify.mjs";

const PR = "https://github.com/o/r/pull/7";
const LINK = ".pnpm-store/v10/projects/0123456789abcdef0123456789abcdef";
const SCOPE = ["packages/widget/src/**", "packages/widget/test/**"];

/** Two scope-gap reviews of one stream, worded the way real ones were when their files went missing. */
const REVIEW_1 = {
  summary:
    "The build passed and one check failed. The wiring stream must register the suite in docs/contracts/suites.json to satisfy tests/wiring-check.mjs. The owner must widen scope for any edits outside the approved paths.",
  findings: [
    { id: "F-001", severity: "P1", blocking: true, path: LINK, issue: "The PR tracks a generated symlink outside both approved globs.", fix: "Remove the symlink from the PR. The owner must widen scope for this exact path if this stream is to remove it." },
    { id: "F-002", severity: "P1", blocking: true, path: "packages/widget/test/widget.test.js", issue: "The suite imports another package directly.", fix: "Keep imports within the package. Moving the integration checks to tests/widget.test.js requires owner scope expansion." },
  ],
};
/** Names a file with no extension and a root dotfile only: SEOS used to say it "names no specific paths to add". */
const REVIEW_2 = {
  summary: "F-001 remains open because the generated symlink is still in the PR. The other fixes are present.",
  findings: [
    { id: "F-001", severity: "P1", blocking: true, path: LINK, issue: "The PR still adds a generated symlink outside its scope.", fix: "The owner must widen scope for the symlink path or assign its removal to wiring. Adding .pnpm-store/ to .gitignore also requires owner authorization for that shared file." },
    { id: "F-002", severity: "P1", blocking: false, path: "packages/widget/test/widget.test.js", issue: "The suite previously imported another package." },
  ],
};

function setup({ scopeGlobs = SCOPE, autoScope = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seos-scope-names-"));
  // Composed as routes.mjs does it, so the feed is the one the Command Center reads.
  const store = installScopeCardSupport(installWaitingSupport(createV2Store(join(dir, "s.sqlite"), { orgId: "org_scope_names" })));
  const epic = store.createEpic({ title: "Scope names", objective: "x" });
  store.proposePlan(epic.id, {
    objective: "x",
    workstreams: [
      { key: "A", role: "implementer", scopeGlobs },
      { key: "R", role: "reviewer", scopeGlobs, reviewsKey: "A" },
    ],
    dependencies: [{ from: "A", to: "R" }],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
  if (autoScope) store.setAutoScope(true, { actor: "owner" });
  const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
  const stream = () => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === "A");
  const round = async (result) => {
    await scheduler.tick({ holder: "t" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.ok(launch, "a launch was queued");
    store.completeRemoteLaunch(launch.id, { ok: true, runRef: `r_${launch.id}`, state: "terminal", ...result }, { workerId: "mac-1" });
    return launch;
  };
  const events = (code) =>
    store.db.prepare("SELECT type, payload_json FROM events WHERE workstream_id = ? ORDER BY sequence").all(stream().id)
      .map((r) => ({ type: r.type, ...JSON.parse(r.payload_json) }))
      .filter((p) => !code || p.code === code || p.type === code);
  return {
    store,
    stream,
    events,
    built: (extra = {}) => round({ prRef: PR, branch: "seos/A", ...extra }),
    gap: (paths, reason = "needs files outside the globs") => round({ prRef: PR, branch: "seos/A", scopeGap: { paths, reason } }),
    rejected: ({ summary, findings = [], structured }) => round({ review: { verdict: "request_changes", summary, findings, structured, headSha: "x" } }),
    approved: () => round({ review: { verdict: "approve", summary: "All good.", findings: [], headSha: "x" } }),
    card: () => store.listNeedsYou().items.find((i) => i.workstreamId === stream().id),
    idleTick: async () => {
      await scheduler.tick({ holder: "t" });
      return store.claimRemoteLaunch("mac-1");
    },
    cleanup: () => (store.close(), rmSync(dir, { recursive: true, force: true })),
  };
}

/** The 409 that names `files`. */
const outside = (files) => (e) => {
  assert.equal(e.status, 409);
  assert.equal(e.code, "scope_gap");
  assert.deepEqual(e.files, files);
  for (const f of files) assert.ok(e.message.includes(f), `the message names ${f}`);
  return true;
};

// Regression: Launch & Own #413, BE/WS25, where product-level input validation
// was mistaken for a repository scope change. The two independent findings share
// a concrete path already covered by the approved glob.
const WS25_FILE = "packages/site-spec/src/ws25-approved/brief.js";
const WS25_SCOPE = ["packages/site-spec/src/ws25-approved/**", "packages/site-spec/test/ws25-approved/**"];
const WS25 = {
  summary: "The offline adapter implements manual generation and optional AI through the existing provider. All ten changed files are in scope and matching-head CI passed. Two reproduced defects affect diagnostic privacy and WS24 compatibility.",
  findings: [
    {
      id: "F-001", severity: "P1", blocking: true, basis: "security", path: WS25_FILE, line: 104,
      issue: "Unknown brief keys are copied into error paths. A synthetic ghp_ key appeared in errors and formattedErrors, which also exposes it in CLI JSON. The same pattern occurs for module keys and adapter options.",
      fix: "Use fixed paths for unknown keys and keep caller data out of diagnostics.",
      verification: "Assert serialized errors and CLI output omit synthetic credentials used as unknown keys at all three levels.",
    },
    {
      id: "F-002", severity: "P1", blocking: true, basis: "security", path: WS25_FILE, line: 37,
      issue: "WS25 accepts about text containing 'Ask about Bearer example' and returns ok:true with the WS24 scope. WS24 review rejects that exact specJson with unsafe_content. WS25 requires a longer credential suffix than WS24.",
      fix: "Reject inputs outside the approved scope with a structured error before returning a spec. Apply the same policy to AI copy and prompt inputs.",
      verification: "Test manual and mocked AI copy containing Bearer example and check that every successful spec passes WS24 review with an authorized fixture.",
    },
  ],
  structured: { schemaVersion: 1, reviewedCommit: "x", coverageComplete: true, criteria: [{ id: "AC-001", status: "failed" }] },
};

test("WS25 replay: product validation stays a rejected review, schedules only its normal repair and preserves security escalation", async () => {
  const w = setup({ scopeGlobs: WS25_SCOPE, autoScope: true });
  try {
    await w.built();
    assert.equal(reviewRequiresScopeChange(WS25.summary, WS25.findings), true, "the previous prose-only detector parked this review");
    await w.rejected(WS25);
    assert.equal(w.stream().state, "changes_requested");
    const review = w.store.latestReviewVerdict(w.stream().id);
    assert.equal(review.accepted, false);
    assert.equal(review.scopeGap, undefined);
    assert.equal(review.scopeClassification, "in_scope_defect");
    assert.deepEqual(review.scopePathsCovered, [WS25_FILE]);
    assert.equal(review.repairDisposition, "scheduled");
    assert.equal(review.repairsUsed, 1);
    assert.deepEqual(review.findings, WS25.findings);
    assert.equal(review.reviewSummary, WS25.summary);
    assert.deepEqual(review.structured, WS25.structured);
    assert.deepEqual(w.store.sweepAutoScope(), []);
    assert.deepEqual(w.stream().scopeGlobs, WS25_SCOPE);
    assert.deepEqual(w.events("fixup_granted"), [], "automatic budget, not an owner grant");
    assert.deepEqual(w.events("scope_widened"), [], "never broaden scope");
    assert.equal(w.card(), undefined, "not waiting for a nonexistent scope change");

    const repair = await w.built();
    assert.equal(repair.intent.repair, true);
    assert.match(repair.intent.prompt, /F-001.*Unknown brief keys/);
    assert.match(repair.intent.prompt, /F-002.*WS25 accepts/);
    assert.match(w.events("escalation").at(-1).summary, /critical or blocking security defect/);

    // A repeat rejection consumes no extra automatic round. The owner sees the
    // ordinary fix-round action, not a fake scope edit, and must grant a new round.
    await w.rejected(WS25);
    assert.equal(w.stream().state, "waiting_human");
    assert.equal(w.store.latestReviewVerdict(w.stream().id).repairDisposition, "owner_action_required");
    assert.equal(w.card().kind, "review");
    assert.equal(w.card().action.kind, "allow_fixup");
    assert.equal(w.card().scope, undefined);
    assert.throws(() => w.store.allowFixup(w.stream().id, { actor: "agent:unauthorized" }), (e) => e.status === 403);
    assert.equal(w.stream().state, "waiting_human");
    assert.deepEqual(w.store.sweepAutoScope(), []);
    w.store.allowFixup(w.stream().id, { actor: "owner" });
    assert.equal(w.stream().state, "changes_requested");
    assert.equal(w.events("fixup_granted").length, 1);
  } finally {
    w.cleanup();
  }
});

test("mixed, missing, ambiguous and explicit repository scope requests retain the owner gate", async () => {
  const cases = [
    {
      label: "mixed in-scope product defect and real outside path",
      review: { ...WS25, findings: [...WS25.findings, { id: "F-003", severity: "P1", blocking: true, path: "package.json", issue: "The owner must widen scope to package.json." }] },
      asked: ["package.json"],
    },
    {
      label: "independent review: root package.json in a separate edit sentence",
      review: { ...WS25, summary: WS25.summary + " Update package.json to register the validator." },
      asked: ["package.json"],
    },
    {
      label: "independent review: root dotfile in a separate edit sentence",
      review: { ...WS25, summary: WS25.summary + " Update .gitignore to exclude generated data." },
      asked: [".gitignore"],
    },
    {
      label: "a root edit named in the covered finding's remedy",
      review: { ...WS25, findings: [WS25.findings[0], {
        ...WS25.findings[1], fix: WS25.findings[1].fix + " Update `package.json` to register the validator.",
      }] },
      asked: ["package.json"],
    },
    {
      label: "independent review: changes beyond allowed paths, no concrete name",
      review: { ...WS25, summary: WS25.summary + " The fix also requires changes beyond the allowed paths." },
      asked: [],
    },
    {
      label: "independent review: permission to change an unnamed registry",
      review: { ...WS25, summary: WS25.summary + " This requires permission to change the central registry." },
      asked: [],
    },
    {
      label: "independent review: a second unnamed file",
      review: { ...WS25, summary: WS25.summary + " A second file must change." },
      asked: [],
    },
    {
      label: "independent re-review: sibling package remedy",
      review: { ...WS25, summary: WS25.summary + " The remedy belongs in the sibling package." },
      asked: [],
    },
    {
      label: "independent re-review: sibling module solution",
      review: { ...WS25, summary: WS25.summary + " The only solution is via a sibling module." },
      asked: [],
    },
    {
      label: "independent re-review: unnamed root remedy",
      review: { ...WS25, summary: WS25.summary + " The fix belongs in the root." },
      asked: [],
    },
    {
      label: "independent re-review: cross-package fix",
      review: { ...WS25, summary: WS25.summary + " This is a cross-package fix, not local." },
      asked: [],
    },
    {
      label: "independent re-review: covered blocker with no explicit remedy",
      review: { ...WS25, findings: [...WS25.findings, {
        id: "F-003", severity: "P1", blocking: true, path: WS25_FILE, issue: "The generated identity is invalid.",
      }] },
      asked: [],
    },
    {
      label: "even unfamiliar benign-looking prose is not positive scope evidence",
      review: { ...WS25, summary: WS25.summary + " The test expects the returned field to stay unchanged." },
      asked: [],
    },
    {
      label: "missing remedy on an otherwise recognized observation",
      review: { ...WS25, findings: [{ ...WS25.findings[0], fix: "" }, WS25.findings[1]] },
      asked: [],
    },
    {
      label: "a follow-on product instruction is not a standalone remedy for another blocker",
      review: { ...WS25, findings: [{ ...WS25.findings[0], fix: "Apply the same policy to AI copy and prompt inputs." }, WS25.findings[1]] },
      asked: [],
    },
    {
      label: "a basename in a separate sentence is not proof of coverage",
      review: { ...WS25, summary: WS25.summary + " Review spec.ts." },
      asked: [],
    },
    {
      label: "an unfamiliar additional edit directive in a covered finding is not proof of scope",
      review: { ...WS25, findings: [WS25.findings[0], {
        ...WS25.findings[1], fix: WS25.findings[1].fix + " Register the validator in the central registry.",
      }] },
      asked: [],
    },
    {
      label: "missing blocking path",
      review: { ...WS25, findings: [WS25.findings[0], { ...WS25.findings[1], path: null }] },
      asked: [],
    },
    {
      label: "an unlisted additional file is needed",
      review: { ...WS25, summary: WS25.summary + " An additional file is needed, but not yet named." },
      asked: [],
    },
    {
      label: "an explicit scope ask that names an already-allowed path",
      review: { ...WS25, summary: `The owner must widen scope to ${WS25_FILE}.` },
      asked: [],
    },
    {
      label: "ambiguous product phrase without explicit validation remedy",
      review: { ...WS25, findings: [WS25.findings[0], { ...WS25.findings[1], fix: "Reject inputs outside the approved scope." }] },
      asked: [],
    },
    {
      label: "product fix appears only in an optional suggestion",
      review: { ...WS25, findings: [WS25.findings[0], { ...WS25.findings[1], blocking: false }] },
      asked: [],
    },
    {
      label: "scope request reaches an unnamed upstream module",
      review: { ...WS25, summary: WS25.summary + " An upstream module also requires edits." },
      asked: [],
    },
    {
      label: "genuine outside path mentioned only in verification",
      review: { ...WS25, findings: [WS25.findings[0], { ...WS25.findings[1], verification: "Verification requires the owner to allow package.json." }] },
      asked: ["package.json"],
    },
  ];
  for (const { label, review, asked } of cases) {
    const w = setup({ scopeGlobs: WS25_SCOPE, autoScope: true });
    try {
      await w.built();
      await w.rejected(review);
      assert.equal(w.stream().state, "waiting_human", label);
      const verdict = w.store.latestReviewVerdict(w.stream().id);
      assert.equal(verdict.scopeGap, true, label);
      assert.equal(verdict.repairDisposition, "owner_action_required", label);
      assert.deepEqual(verdict.scopePaths, asked, label);
      assert.equal(verdict.repairsUsed, undefined, label);
      assert.notEqual(verdict.scopeClassification, "in_scope_defect", label);
      assert.deepEqual(verdict.findings, review.findings, label);
      assert.equal(w.card().kind, "scope", label);
      assert.deepEqual(w.card().scope.asked, asked, label);
      assert.throws(() => w.store.allowFixup(w.stream().id, { actor: "owner" }), (e) => e.code === "scope_gap", label);
      if (!asked.length) {
        assert.equal(w.card().scope.requiresInScopeDecision, true, label);
        assert.equal(w.card().action.kind, "allow_fixup", label);
      }
      w.store.sweepAutoScope();
      assert.equal(w.stream().state, "waiting_human", label);
      assert.deepEqual(w.events("fixup_granted"), [], label);
      assert.deepEqual(w.stream().scopeGlobs, WS25_SCOPE, label);
      assert.deepEqual(w.events("scope_widened"), [], label);
      assert.equal(await w.idleTick(), null, label + ": no automatic launch");
    } finally {
      w.cleanup();
    }
  }
});

test("a separately named root file remains visible in later scope parks until explicitly covered", async () => {
  const w = setup({ scopeGlobs: WS25_SCOPE, autoScope: true });
  try {
    await w.built();
    await w.rejected({ ...WS25, summary: WS25.summary + " Update package.json to register the validator." });
    assert.deepEqual(w.card().scope.asked, ["package.json"]);
    w.store.sweepAutoScope();
    assert.deepEqual(w.stream().scopeGlobs, WS25_SCOPE);
    w.store.allowFixup(w.stream().id, { actor: "owner", inScope: true });
    await w.built();
    await w.rejected(WS25);
    assert.equal(w.stream().state, "waiting_human");
    assert.deepEqual(w.card().scope.asked, ["package.json"]);
    assert.deepEqual(w.card().scope.earlier, ["package.json"]);
    assert.throws(() => w.store.allowFixup(w.stream().id, { actor: "owner" }), outside(["package.json"]));
    assert.equal(await w.idleTick(), null);
  } finally {
    w.cleanup();
  }
});

test("an earlier outstanding scope path still blocks the WS25-style product defect", async () => {
  const w = setup({ scopeGlobs: WS25_SCOPE, autoScope: true });
  try {
    await w.gap(["package.json"]);
    w.store.resumeWorkstream(w.stream().id, { actor: "owner", inScope: true });
    await w.built();
    await w.rejected(WS25);
    assert.equal(w.stream().state, "waiting_human");
    assert.deepEqual(w.card().scope.asked, ["package.json"]);
    assert.deepEqual(w.card().scope.earlier, ["package.json"]);
    assert.throws(() => w.store.allowFixup(w.stream().id, { actor: "owner" }), outside(["package.json"]));
    assert.equal(w.store.latestReviewVerdict(w.stream().id).scopeGap, true);
    assert.deepEqual(w.events("scope_widened"), []);
  } finally {
    w.cleanup();
  }
});

test("replay: both files are named on every park, and a round without them is refused first", async () => {
  const w = setup({ autoScope: true });
  try {
    await w.built();
    await w.rejected(REVIEW_1);
    assert.ok(w.events("review_verdict").at(-1).summary.includes(LINK), "the timeline names the file");
    assert.deepEqual(w.store.sweepAutoScope().map((o) => o.added), [
      ["docs/contracts/suites.json", "tests/wiring-check.mjs", "tests/widget.test.js"],
    ]);
    assert.ok(w.events("scope_widened").at(-1).summary.includes(`still outside its scope: ${LINK}`), "a partial grant says what it left");
    assert.equal(w.stream().state, "waiting_human");
    assert.deepEqual(w.card().scope.asked, [LINK]);
    assert.deepEqual(w.events("auto_scope_skipped").at(-1).asked, [LINK]);
    assert.deepEqual(w.events("fixup_granted"), [], "auto-scope never chooses to skip the owner's files");
    assert.deepEqual(w.store.sweepAutoScope(), [], "a partial grant is logged once per park");
    // Explicit owner choice deliberately recreates the next park for the replay.
    w.store.allowFixup(w.stream().id, { actor: "owner", inScope: true });

    await w.gap([LINK, ".gitignore", "packages/player/src/encode.mjs"]);
    assert.deepEqual(w.store.sweepAutoScope().map((o) => o.added), [["packages/player/src/encode.mjs"]]);
    assert.equal(w.stream().state, "waiting_human");
    assert.deepEqual(w.card().scope.asked, [LINK, ".gitignore"]);
    assert.deepEqual(w.events("auto_scope_skipped").at(-1).asked, [LINK, ".gitignore"]);
    assert.deepEqual(w.store.sweepAutoScope(), []);
    w.store.resumeWorkstream(w.stream().id, { actor: "owner", inScope: true });

    await w.gap([LINK, ".gitignore"]);
    assert.equal(w.store.sweepAutoScope()[0].skipped, `only the owner can add ${LINK}, .gitignore`);
    assert.deepEqual(w.card().scope.asked, [LINK, ".gitignore"]);

    // The fix round that used to run without them now stops and names them.
    assert.throws(() => w.store.allowFixup(w.stream().id, { actor: "owner" }), outside([LINK, ".gitignore"]));
    assert.throws(() => w.store.resumeWorkstream(w.stream().id, { actor: "owner" }), outside([LINK, ".gitignore"]));
    assert.equal(w.stream().state, "waiting_human", "nothing changed");
    w.store.allowFixup(w.stream().id, { actor: "owner", inScope: true });
    assert.deepEqual(w.events("fixup_granted").at(-1).leftOutOfScope, [LINK, ".gitignore"], "the choice is on record");

    await w.built();
    await w.rejected(REVIEW_2);
    assert.equal(w.store.sweepAutoScope()[0].skipped, `only the owner can add ${LINK}, .gitignore`);
    const card = w.card();
    assert.equal(card.kind, "scope");
    assert.deepEqual(card.scope.asked, [LINK, ".gitignore"]);
    assert.equal(card.scope.heldBecause, `only the owner can add ${LINK}, .gitignore`);
    assert.equal(card.scope.parkedBy, "review");
    assert.equal(card.prRef, PR);

    w.store.scopeDecision(w.stream().id, { actor: "owner", globs: card.scope.asked });
    assert.equal(w.stream().state, "changes_requested");
    assert.ok(w.stream().scopeGlobs.includes(".gitignore") && w.stream().scopeGlobs.includes(LINK));
  } finally {
    w.cleanup();
  }
});

test("a later park that names nothing keeps the files named before it, until a review approves", async () => {
  const w = setup();
  try {
    await w.gap(["lib/types.ts", ".gitignore"]);
    w.store.resumeWorkstream(w.stream().id, { actor: "owner", inScope: true });
    await w.built();
    await w.rejected({ summary: "The rest needs files outside the approved scope; the owner must widen it." });
    assert.deepEqual(w.card().scope.asked, ["lib/types.ts", ".gitignore"]);
    assert.deepEqual(w.card().scope.earlier, ["lib/types.ts", ".gitignore"], "marked as named earlier");
    assert.throws(() => w.store.allowFixup(w.stream().id), outside(["lib/types.ts", ".gitignore"]));

    // The worker's note without a list (a commit message, a broken gap file) keeps them as well.
    w.store.allowFixup(w.stream().id, { inScope: true });
    await w.gap([], "the fix sits outside the approved scope");
    assert.deepEqual(w.card().scope.earlier, ["lib/types.ts", ".gitignore"]);
    assert.match(w.events("scope_gap").at(-1).summary, /named earlier and still outside its scope: lib\/types\.ts, \.gitignore/);

    // Adding one leaves the other named.
    w.store.widenScope(w.stream().id, { globs: ["lib/types.ts"], actor: "owner" });
    assert.throws(() => w.store.allowFixup(w.stream().id), outside([".gitignore"]));

    w.store.resumeWorkstream(w.stream().id, { inScope: true });
    await w.built();
    await w.approved();
    assert.equal(w.stream().state, "awaiting_merge");
    assert.equal(w.store.openScopeRequest(w.stream().id), null);
  } finally {
    w.cleanup();
  }
});

test("a plain rejection after an unanswered request still warns about the files, including cloud rescue", async (t) => {
  const previous = process.env.SEOS_V2_STEWARD_ACTORS;
  process.env.SEOS_V2_STEWARD_ACTORS = "agent:cloud";
  t.after(() => {
    if (previous === undefined) delete process.env.SEOS_V2_STEWARD_ACTORS;
    else process.env.SEOS_V2_STEWARD_ACTORS = previous;
  });
  const w = setup();
  try {
    await w.gap(["package.json"], "npm test does not run this suite");
    w.store.resumeWorkstream(w.stream().id, { actor: "owner", inScope: true });
    await w.built();
    await w.rejected({ summary: "One test is wrong.", findings: [{ id: "F-001", issue: "Off by one." }] });
    await w.built();
    await w.rejected({ summary: "Still wrong.", findings: [{ id: "F-001", issue: "Off by one." }] });
    const card = w.card();
    assert.equal(card.kind, "review");
    assert.deepEqual(card.scope.asked, ["package.json"]);
    assert.throws(() => w.store.allowFixup(w.stream().id), outside(["package.json"]));
    assert.throws(() => w.store.resumeWorkstream(w.stream().id), outside(["package.json"]));
    const rescue = () => w.store.rescueParkedForCloud("cloud-claude-code-scope-test", { repos: ["local/sandbox"], actor: "agent:cloud" });
    assert.equal(rescue(), null, "a configured cloud steward cannot bypass carried-over requests");
    assert.equal(w.stream().state, "waiting_human");
    assert.equal(w.events("cloud_rescue").length, 0);
    w.store.widenScope(w.stream().id, { globs: ["package.json"], actor: "owner" });
    assert.equal(rescue()?.how, "fixup", "ordinary cloud rescue works after the owner covers the missing path");
    assert.equal(w.stream().state, "changes_requested");
  } finally {
    w.cleanup();
  }
});

test("reviews that asked for the root package.json are named", async () => {
  for (const summary of [
    "The required root gate still excludes these tests. The owner must widen scope to package.json to fix root test discovery.",
    "The tests are not registered in npm test; if changing the root script instead, the owner must widen scope to package.json.",
    "The root test command omits the console suite. The owner must coordinate package.json with the wiring stream or widen scope to include it.",
  ]) {
    const w = setup({ autoScope: true });
    try {
      await w.built();
      await w.rejected({ summary });
      assert.equal(w.store.sweepAutoScope()[0].skipped, "only the owner can add package.json", summary);
      assert.deepEqual(w.card().scope.asked, ["package.json"]);
    } finally {
      w.cleanup();
    }
  }
});

test("a request for files the stream already has says so, instead of naming nothing", async () => {
  const w = setup({ scopeGlobs: [...SCOPE, "package.json"], autoScope: true });
  try {
    await w.gap(["package.json"]);
    assert.equal(w.store.sweepAutoScope()[0].skipped, "every file it names is already allowed: package.json");
    assert.deepEqual(w.card().scope.asked, []);
    assert.deepEqual(w.card().scope.alreadyAllowed, ["package.json"]);
    w.store.resumeWorkstream(w.stream().id, { actor: "owner" });
    assert.equal(w.stream().state, "ready");
  } finally {
    w.cleanup();
  }
});

test("a request with no file name says that, and an answer such as True is not saved as a file", async () => {
  const w = setup({ autoScope: true });
  try {
    await w.built();
    await w.rejected({ summary: "This cannot be fixed inside the approved scope; the owner must widen it." });
    assert.match(w.store.sweepAutoScope()[0].skipped, /^no file name found/);
    assert.throws(() => w.store.allowFixup(w.stream().id), (e) => e.code === "scope_gap" && /no file name found/.test(e.message));
    for (const answer of ["True", "yes", "OK"]) {
      assert.throws(() => w.store.scopeDecision(w.stream().id, { globs: [answer], actor: "owner" }), (e) => e.status === 400);
      assert.throws(() => w.store.widenScope(w.stream().id, { globs: [answer], actor: "owner" }), (e) => e.status === 400);
    }
    assert.deepEqual(w.stream().scopeGlobs, SCOPE);
  } finally {
    w.cleanup();
  }
});

test("an answer that leaves a named file out changes nothing until the owner says to go on", async () => {
  const w = setup();
  try {
    await w.gap(["lib/a.ts", "lib/b.ts"]);
    assert.throws(() => w.store.scopeDecision(w.stream().id, { globs: ["lib/a.ts"], actor: "owner" }), outside(["lib/b.ts"]));
    assert.deepEqual(w.stream().scopeGlobs, SCOPE, "rolled back");
    assert.equal(w.stream().state, "waiting_human");
    w.store.scopeDecision(w.stream().id, { globs: ["lib/a.ts"], actor: "owner", inScope: true });
    assert.deepEqual(w.stream().scopeGlobs, [...SCOPE, "lib/a.ts"]);
    assert.equal(w.stream().state, "ready");
  } finally {
    w.cleanup();
  }
});

test("naming more files never grants more: auto-scope leaves the wider reading to the owner", async () => {
  const w = setup({ autoScope: true });
  try {
    await w.built();
    await w.rejected({
      summary: "The fix needs files outside the approved scope; the owner must widen it.",
      findings: [
        { id: "F-001", blocking: true, path: "src/billing/charge.ts", issue: "This file is outside the scope.", fix: "The owner widens the scope to README.md and bin/.hooks/run." },
      ],
    });
    assert.equal(w.store.sweepAutoScope()[0].skipped, "only the owner can add src/billing/charge.ts, README.md, bin/.hooks/run");
    assert.deepEqual(w.stream().scopeGlobs, SCOPE);
    assert.equal(w.stream().state, "waiting_human");
  } finally {
    w.cleanup();
  }
});

test("Slack names the files too", async () => {
  const w = setup();
  try {
    await w.gap([".gitignore", "package.json"]);
    const text = collectAttention({ store: w.store }).find((i) => i.kind === "human").text;
    assert.match(text, /needs your OK to change `\.gitignore`, `package\.json`/);
  } finally {
    w.cleanup();
  }
});

test("reading names: whole file names, root files and dotfiles, without prose that only looks like a path", () => {
  const names = (text) => [...new Set(namedInReview({ reviewSummary: text }).map((n) => n.path))];
  assert.deepEqual(scopePathsFromReview({ reviewSummary: "Widen the scope to test/a/m1.test.mjs:110 and src/x-y.config.d.ts." }), ["test/a/m1.test.mjs", "src/x-y.config.d.ts"]);
  assert.deepEqual(
    names("The owner must widen the scope. Paths: package.json, pnpm-workspace.yaml, .gitignore, AGENTS.md, docs/adr/**, .github/workflows/ci.yml."),
    ["docs/adr/**", ".github/workflows/ci.yml", "package.json", "pnpm-workspace.yaml", ".gitignore", "AGENTS.md"]
  );
  assert.deepEqual(names("Widen the scope to `app/(shop)/[id]/page.tsx` and .husky/pre-commit"), [".husky/pre-commit", "app/(shop)/[id]/page.tsx"].reverse());
  assert.deepEqual(
    names("Outside the scope: lint/typecheck and/or CI/CD on origin/main, GET /v1/needs-you, a .js/.ts file, Workers/Hono, v1.2, e.g. Node.js, https://github.com/o/r/blob/main/a.ts, ../up.ts, .pnpm-store/, .seos/scope-gap.json"),
    []
  );
  assert.deepEqual(names("All changes are in scope. The package.json script passes."), [], "a root file counts only where scope is asked for");
  assert.ok(scopeCovers(["tests/*.mjs", "packages/*/src/**"], "tests/a.mjs") && scopeCovers(["packages/*/src/**"], "packages/x/src/a/b.ts"));
  assert.equal(scopeCovers(["tests/*.mjs"], "tests/deep/a.mjs"), false);
});
