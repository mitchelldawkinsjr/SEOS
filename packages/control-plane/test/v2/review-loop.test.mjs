import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { boardStatus, createBoardSync } from "../../src/v2/board-sync.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";
import { buildLaunchIntent, createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

const PR = "https://github.com/o/r/pull/13";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seos-review-"));
  const store = createV2Store(join(dir, "r.sqlite"), { orgId: "org_review" });
  const epic = store.createEpic({ title: "Review loop", objective: "review" });
  store.proposePlan(epic.id, {
    objective: "review",
    workstreams: [
      { key: "F", role: "implementer", scopeGlobs: ["src/**"] },
      { key: "J", role: "reviewer", scopeGlobs: ["src/**"], reviewsKey: "F" },
    ],
    dependencies: [{ from: "F", to: "J" }],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
  const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
  const key = (k) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === k);
  async function runNext(result) {
    await scheduler.tick({ holder: "t" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.ok(launch, "a launch was queued");
    store.completeRemoteLaunch(launch.id, { ok: true, runRef: `r_${launch.id}`, state: "terminal", ...result(launch) }, { workerId: "mac-1" });
    return launch;
  }
  return { store, key, runNext, cleanup: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("reviewer reviews the PR, requests a fixup, then approves", async (t) => {
  const previousCursorLive = process.env.SEOS_V2_CURSOR_LIVE;
  delete process.env.SEOS_V2_CURSOR_LIVE;
  t.after(() => {
    if (previousCursorLive === undefined) delete process.env.SEOS_V2_CURSOR_LIVE;
    else process.env.SEOS_V2_CURSOR_LIVE = previousCursorLive;
  });
  const { store, key, runNext, cleanup } = setup();
  try {
    const f1 = await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    assert.equal(f1.intent.workstreamKey, "F");
    assert.equal(f1.intent.label, "DeepSeek Flash");
    assert.match(f1.intent.prompt, /check the diff against each explicit requirement/);
    assert.equal(key("F").state, "completed");

    const j1 = await runNext((l) => ({
      review: {
        verdict: "request_changes", summary: "The test needs to cover the normal entry point.", headSha: "abc",
        findings: [
          { id: "F-001", path: "src/a.ts", line: 3, severity: "P2", issue: "no test", fix: "add one", verification: "run npm test", checkHint: { kind: "test", detail: "Observe the callback count" } },
          { id: "F-002", severity: "P1", issue: "already fixed", status: "verified" },
          { id: "F-003", severity: "P3", issue: "optional rename", blocking: false },
        ],
        structured: { criteria: [{ id: "AC-001", status: "not_verified" }, { id: "AC-002", status: "passed" }] },
      },
    }));
    assert.equal(j1.intent.workstreamKey, "J");
    assert.equal(j1.intent.label, "GPT-6.2 Sol");
    assert.deepEqual(
      { prRef: j1.intent.reviewTarget.prRef, branch: j1.intent.reviewTarget.branch, key: j1.intent.reviewTarget.key },
      { prRef: PR, branch: "seos/F-x", key: "F" }
    );
    assert.match(j1.intent.prompt, /review\.json/);
    assert.equal(key("F").state, "changes_requested");
    assert.equal(key("J").state, "blocked_dependency");
    assert.equal(boardStatus(key("F")), "In Progress");

    const f2 = await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    assert.equal(f2.intent.workstreamKey, "F");
    assert.equal(f2.intent.branch, "seos/F-x");
    assert.equal(f2.intent.label, "GLM 5.3");
    assert.equal(f2.intent.repair, true);
    assert.match(f2.intent.prompt, /FIXUP/);
    assert.match(f2.intent.prompt, /F-001 \[P2\] src\/a\.ts:3 no test — Expected: add one — Verify: run npm test/);
    assert.match(f2.intent.prompt, /The test needs to cover the normal entry point/);
    assert.match(f2.intent.prompt, /Observe the callback count/);
    assert.match(f2.intent.prompt, /assert the side effect did not run/);
    assert.match(f2.intent.prompt, /AC-001 \(not_verified\)/);
    assert.doesNotMatch(f2.intent.prompt, /F-002|F-003|AC-002/);
    assert.equal(key("J").state, "ready");

    await runNext(() => ({ review: { verdict: "approve", summary: "LGTM", findings: [], headSha: "def" } }));
    assert.equal(key("F").state, "awaiting_merge");
    assert.equal(boardStatus(key("F")), "Review");
    assert.equal(store.latestReviewVerdict(key("F").id).accepted, true);
  } finally {
    cleanup();
  }
});

test("a review that needs a scope change waits for the owner and does not spend a repair", async () => {
  const { store, key, runNext, cleanup } = setup();
  try {
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({
      review: {
        verdict: "request_changes",
        summary: "The owner or planner must widen the scope. Rework inside the current client-only scope cannot close this.",
        findings: [{ id: "F-001", severity: "P1", issue: "server route missing", fix: "scope expansion or a dedicated server workstream" }],
        headSha: "a",
      },
    }));
    assert.equal(key("F").state, "waiting_human");
    assert.equal(key("J").state, "blocked_dependency");
    const verdict = store.latestReviewVerdict(key("F").id);
    assert.equal(verdict.scopeGap, true);
    assert.equal(verdict.repairDisposition, "owner_action_required");
    assert.equal(verdict.repairsUsed, undefined);
  } finally {
    cleanup();
  }
});

test("an attempt that reports a scope gap parks for the owner", async () => {
  const { key, runNext, cleanup } = setup();
  try {
    await runNext(() => ({ prRef: PR, branch: "seos/F-x", scopeGap: { paths: ["apps/api/src/invites/accept.ts"], reason: "server half is outside scope" } }));
    assert.equal(key("F").state, "waiting_human");
    assert.equal(key("J").state, "blocked_dependency");
  } finally {
    cleanup();
  }
});

test("second rejection hits the repair limit and waits for a human", async () => {
  const { store, key, runNext, cleanup } = setup();
  try {
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "request_changes", findings: [], headSha: "a" } }));
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "request_changes", findings: [], headSha: "b" } }));
    assert.equal(key("F").state, "waiting_human");
    const verdict = store.latestReviewVerdict(key("F").id);
    assert.equal(verdict.repairDisposition, "owner_action_required");
    assert.equal(verdict.repairLimit, 1);
    assert.equal(verdict.repairsUsed, 1);
    assert.equal(key("J").state, "completed");
  } finally {
    cleanup();
  }
});

test("reviewer verdict skip leaves the target alone; rerun re-queues a completed reviewer", async () => {
  const { store, key, runNext, cleanup } = setup();
  try {
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "skip" } }));
    assert.equal(key("F").state, "completed");
    assert.equal(key("J").state, "completed");
    assert.equal(store.rerunWorkstream(key("J").id).state, "ready");
    assert.throws(() => store.rerunWorkstream(key("F").id), (e) => e.status === 409);
  } finally {
    cleanup();
  }
});

test("approved PR that starts conflicting is sent back for a merge fixup, then re-reviewed", async () => {
  const { store, key, runNext, cleanup } = setup();
  const github = createMockGithubAdapter();
  const sync = createBoardSync({ store, github, enabled: true, log: { log() {}, error() {} } });
  try {
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "approve", summary: "ok", findings: [], headSha: "a" } }));
    assert.equal(key("F").state, "awaiting_merge");

    github.setPullRequestState(PR, { state: "open", merged: false, mergeable: null });
    await sync.runOnce();
    assert.equal(key("F").state, "awaiting_merge", "unknown mergeability is left alone");

    github.setPullRequestState(PR, { state: "open", merged: false, mergeable: false });
    await sync.runOnce();
    assert.equal(key("F").state, "changes_requested");
    assert.equal(key("J").state, "blocked_dependency");

    const f2 = await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    assert.match(f2.intent.prompt, /merge origin\/main/);
    assert.match(f2.intent.prompt, /- F-001 \[blocker\]/, "conflict finding carries a valid id");
    github.setPullRequestState(PR, { state: "open", merged: false, mergeable: true });
    await runNext(() => ({ review: { verdict: "approve", summary: "ok", findings: [], headSha: "b" } }));
    assert.equal(key("F").state, "awaiting_merge");

    // Conflicts never use up the review repair budget (max 1): a real rejection still gets its fixup.
    github.setPullRequestState(PR, { state: "open", merged: false, mergeable: false });
    await sync.runOnce();
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "request_changes", summary: "bug", findings: [], headSha: "c" } }));
    assert.equal(key("F").state, "changes_requested");
  } finally {
    cleanup();
  }
});

test("approved PR is linked on the workstream issue once; merge flips the line", async () => {
  const { store, key, runNext, cleanup } = setup();
  const github = createMockGithubAdapter();
  const sync = createBoardSync({ store, github, enabled: true, log: { log() {}, error() {} } });
  const writes = [];
  const update = github.updateIssueBody.bind(github);
  github.updateIssueBody = async (a) => (writes.push(a), github.setIssue(a.githubIssueRef, { title: "F", body: a.body }), update(a));
  try {
    store.bindWorkstreamGithub(key("F").id, { githubIssueRef: "o/r#18" });
    github.setIssue("o/r#18", { title: "F", body: "## Work thread — F" });
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await sync.runOnce();
    assert.equal(github.listComments().length, 0, "nothing before approval");

    await runNext(() => ({ review: { verdict: "approve", summary: "Solid change.", findings: [], headSha: "abcdef123" } }));
    await sync.runOnce();
    await sync.runOnce();
    const comments = github.listComments();
    assert.equal(comments.length, 1, "one comment, not one per sync");
    assert.match(comments[0].body, /\[F\] approved — ready to merge/);
    assert.match(comments[0].body, new RegExp(PR.replace(/[/.]/g, "\\$&")));
    assert.match(comments[0].body, /Review by \[J\] at `abcdef1`: Solid change\./);
    assert.match(writes.at(-1).body, /^<!-- seos:pr -->\n\*\*Pull request:\*\* .*pull\/13 — approved, ready to merge\n<!-- \/seos:pr -->\n\n## Work thread — F$/);

    store.markMerged(key("F").id, { actor: "owner" });
    await sync.runOnce();
    assert.match(writes.at(-1).body, /pull\/13 — merged/);
    assert.equal((writes.at(-1).body.match(/<!-- seos:pr -->/g) || []).length, 1, "line replaced, not duplicated");
    assert.equal(github.listComments().length, 1);
  } finally {
    cleanup();
  }
});

test("owner can grant one more fixup after the repair limit parks a stream", async () => {
  const { store, key, runNext, cleanup } = setup();
  try {
    const reject = () => ({ review: { verdict: "request_changes", summary: "still broken", findings: [{ path: "src/a.ts", severity: "major", issue: "claims not scanned", fix: "scan them" }], headSha: "x" } });
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(reject); // 1st rejection → fixup
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(reject); // 2nd rejection → limit reached
    assert.equal(key("F").state, "waiting_human");
    assert.throws(() => store.allowFixup(key("F").id, { actor: "agent:opencode" }), /only a human/);

    store.allowFixup(key("F").id, { actor: "owner" });
    assert.equal(key("F").state, "changes_requested");
    assert.equal(key("J").state, "blocked_dependency", "reviewer will review again");
    const f3 = await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    assert.match(f3.intent.prompt, /FIXUP[\s\S]*claims not scanned/);
    assert.equal(key("J").state, "ready");

    await runNext(reject); // a grant buys exactly one attempt
    assert.equal(key("F").state, "waiting_human");
    store.allowFixup(key("F").id, { actor: "owner" });
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "approve", summary: "ok", findings: [], headSha: "y" } }));
    assert.equal(key("F").state, "awaiting_merge");
    assert.throws(() => store.allowFixup(key("F").id), /not waiting on a rejected review/);
  } finally {
    cleanup();
  }
});

test("a fix round whose run fails is retried with the same review findings", async () => {
  const { store, key, runNext, cleanup } = setup();
  try {
    const reject = () => ({ review: { verdict: "request_changes", summary: "still broken", findings: [{ id: "F-001", path: "src/a.ts", severity: "P1", issue: "claims not scanned", fix: "scan them" }], headSha: "x" } });
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(reject);
    const lost = await runNext(() => ({ ok: false, code: "timeout", message: "provider timed out" }));
    assert.equal(lost.intent.repair, true);
    assert.equal(key("F").state, "ready", "the failed launch goes back in the queue");

    const retry = await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    assert.equal(retry.intent.workstreamKey, "F");
    assert.equal(retry.intent.repair, true);
    assert.match(retry.intent.prompt, /FIXUP: the reviewer requested changes[\s\S]*claims not scanned/);
    assert.equal(key("F").state, "completed");
    assert.equal(key("J").state, "ready");
  } finally {
    cleanup();
  }
});

test("a parked fix round keeps its findings after a resume, and an approval clears them", async () => {
  const { store, key, runNext, cleanup } = setup();
  try {
    await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    await runNext(() => ({ review: { verdict: "request_changes", summary: "still broken", findings: [{ id: "F-001", severity: "P1", issue: "claims not scanned" }], headSha: "x" } }));
    for (let i = 0; i < 3; i++) await runNext(() => ({ ok: false, code: "launch_failed", message: "provider down" }));
    assert.equal(key("F").state, "waiting_human", "three failed launches park the stream");

    store.resumeWorkstream(key("F").id, { actor: "owner" });
    assert.equal(key("F").state, "ready");
    const resumed = await runNext(() => ({ prRef: PR, branch: "seos/F-x" }));
    assert.equal(resumed.intent.repair, true);
    assert.match(resumed.intent.prompt, /claims not scanned/);

    await runNext(() => ({ review: { verdict: "approve", summary: "ok", findings: [], headSha: "y" } }));
    const after = buildLaunchIntent(store, { ...key("F"), state: "ready" }, { role: "Daily implementation", label: "Composer", provider: "Cursor Pro+" });
    assert.equal(after.repair, false);
    assert.doesNotMatch(after.prompt, /FIXUP|claims not scanned/);
  } finally {
    cleanup();
  }
});
