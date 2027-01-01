import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { seedPlanFromEpic } from "../../src/v2/seed-plan.mjs";
import {
  claimCloudLaunch,
  cloudBranch,
  cloudPriority,
  completeCloudLaunch,
  heartbeatCloudLaunch,
  improvementProposal,
  agentOf,
} from "../../src/v2/cloud-worker.mjs";
import { createV2Router } from "../../src/v2/routes.mjs";
import { improvementSettings } from "../../src/v2/cloud-improvement.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";

const W = "cloud-claude-code-s1";
const ENV_KEYS = ["SEOS_V2_STEWARD_ACTORS", "SEOS_V2_CLOUD_STEWARD_ACTOR"];

function fixture(t, env = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  const dir = mkdtempSync(join(tmpdir(), "seos-cloud-"));
  const store = createV2Store(join(dir, "db.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  // One epic per stream, each with its own folder, so the streams can run side by side.
  const epics = ["a", "b", "c"].map((name) => {
    const e = store.createEpic({ title: `Cloud ${name}`, objective: `Scope: apps/${name}/**\n### M1 — Build\n- [ ] One`, repoFullName: name === "a" ? "o/r" : `o/r${name}` });
    store.proposePlan(e.id, seedPlanFromEpic(e, { milestone: "M1", includeReviewers: false }));
    store.approvePlan(e.id, { actor: "owner" });
    return e;
  });
  const ready = () =>
    epics.flatMap((e) => store.listWorkstreams({ epicId: e.id }).filter((w) => w.state === "ready" && w.role === "implementer"));
  return { store, epic: { id: null }, ready, github: createMockGithubAdapter() };
}

function queue(store, epic, ws, intent = {}) {
  const claim = store.claimWorkstream(ws.id, { holder: "test" });
  store.enqueueRemoteLaunch({
    workstreamId: ws.id,
    epicId: ws.epicId,
    correlationId: claim.correlationId,
    leaseId: claim.leaseId,
    attemptId: claim.attemptId,
    intent: { repo: store.getEpic(ws.epicId).repo, role: "implementer", workstreamId: ws.id, workstreamKey: ws.key, branch: `seos/${ws.key}`, scopeGlobs: ws.scopeGlobs, prompt: "Do it", ...intent },
  });
  return claim;
}

const REPOS = ["o/r", "o/rb", "o/rc"];
const claimBody = (extra = {}) => ({ agent: "claude-code", session: "s1", repos: REPOS, ...extra });

test("claim needs repos, and an empty queue says when to try again", (t) => {
  const { store } = fixture(t);
  assert.throws(() => claimCloudLaunch(store, { agent: "claude-code", session: "s1" }), /repos is required/);
  assert.throws(() => claimCloudLaunch(store, { agent: "bard", session: "s1", repos: ["o/r"] }), /agent must be one of/);
  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.workerId, W);
  assert.equal(out.launch, null);
  assert.equal(out.retryAfterSeconds, 30);
  assert.equal(store.listWorkerHeartbeats().find((w) => w.id === W)?.healthy, true);
});

test("a cloud worker skips reviews and gets a brief with branch, marker and scope", (t) => {
  const { store, epic, ready } = fixture(t);
  const [a, b] = ready();
  queue(store, epic, a, { role: "reviewer" });
  queue(store, epic, b);
  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.launch.workstreamId, b.id);
  assert.equal(out.launch.branch, `seos/${b.key}`);
  assert.match(out.brief, new RegExp(`seos:workstream:${b.id}`));
  assert.match(out.brief, /Scope globs: .*apps\/[abc]\/\*\*/);
  assert.match(out.brief, /improvement/);
  assert.equal(store.isRemoteLaunchHeld(out.launch.id, W), true);
});

test("fix rounds come before new work, the most rejected stream first", (t) => {
  const { store, epic, ready } = fixture(t);
  const [fresh, fix, failed] = ready();
  queue(store, epic, fresh);
  queue(store, epic, failed);
  queue(store, epic, fix, { repair: true });
  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.launch.workstreamId, fix.id);
  assert.equal(out.launch.repair, true);
  assert.match(out.brief, /This is a fix round/);
  assert.ok(cloudPriority({ repair: true }, { reviewRounds: 3 }) < cloudPriority({ repair: true }, { reviewRounds: 1 }));
  assert.ok(cloudPriority({}, { failedLaunches: 1 }) < cloudPriority({}, {}));
  assert.ok(cloudPriority({}, { rescuedForMe: true }) < cloudPriority({ repair: true }, { reviewRounds: 9 }));
});

test("a branch prefix renames new branches and skips fix-ups it cannot push", () => {
  const intent = { branch: "seos/A-1", workstreamKey: "A" };
  assert.equal(cloudBranch(intent, {}, "claude/"), "claude/seos-A-1");
  assert.equal(cloudBranch(intent, { prRef: "o/r#1", branch: "seos/A-1" }, "claude/"), null);
  assert.equal(cloudBranch(intent, { prRef: "o/r#1", branch: "claude/seos-A-1" }, "claude/"), "claude/seos-A-1");
  assert.equal(cloudBranch(intent, {}, ""), "seos/A-1");
});

test("heartbeat is held only for the worker that holds the launch", (t) => {
  const { store, epic, ready } = fixture(t);
  queue(store, epic, ready()[0]);
  const { launch } = claimCloudLaunch(store, claimBody());
  assert.equal(heartbeatCloudLaunch(store, { workerId: W, launchId: launch.id, note: "tests pass" }).held, true);
  assert.equal(heartbeatCloudLaunch(store, { workerId: "cloud-cursor-x", launchId: launch.id }).held, false);
});

test("complete with a pushed branch opens the draft PR, binds it and records a suggestion", async (t) => {
  const { store, epic, ready, github } = fixture(t);
  const ws = ready()[0];
  queue(store, epic, ws);
  const { launch } = claimCloudLaunch(store, claimBody());
  const out = await completeCloudLaunch(store, github, launch.id, {
    workerId: W,
    branch: launch.branch,
    summary: "- built it",
    improvement: { target: "implementer", summary: "Tell implementers to run the app's own build before they push the branch.", why: "CI failed on build" },
  });
  assert.ok(out.prRef);
  assert.equal(store.getWorkstream(ws.id).prRef, out.prRef);
  assert.equal(store.getWorkstream(ws.id).state, "completed");
  assert.equal(out.improvement.duplicate, false);
  const proposal = store.listLessons().find((l) => l.id === out.improvement.id);
  assert.equal(proposal.kind, "proposal");
  assert.equal(proposal.evidence.source, "cloud-worker");
  assert.equal(proposal.evidence.workstreamId, ws.id);
  assert.equal(store.activeRules().length, 0, "nothing reaches prompts until the owner approves");
});

test("a bad suggestion is refused before anything changes", async (t) => {
  const { store, epic, ready, github } = fixture(t);
  queue(store, epic, ready()[0]);
  const { launch } = claimCloudLaunch(store, claimBody());
  await assert.rejects(
    completeCloudLaunch(store, github, launch.id, { workerId: W, branch: launch.branch, improvement: { target: "repository", summary: "Add a check that bans the old client import everywhere." } }),
    /needs kind/
  );
  assert.equal(store.isRemoteLaunchHeld(launch.id, W), true);
  const p = improvementProposal({ target: "repository", kind: "ban", detail: "import of old-client", summary: "Ban imports of old-client in the apps folder." }, { repo: "o/r", workerId: W, launch });
  assert.equal(p.evidence.target, "repository");
  assert.equal(p.evidence.repo, "o/r");
});

test("an agent's own PR must carry the stream marker", async (t) => {
  const { store, epic, ready, github } = fixture(t);
  const ws = ready()[0];
  queue(store, epic, ws);
  const { launch } = claimCloudLaunch(store, claimBody());
  const pr = "https://github.com/o/r/pull/7";
  github.setPullRequestState(pr, { state: "open", merged: false, body: "no marker", head: "claude/x" });
  await assert.rejects(completeCloudLaunch(store, github, launch.id, { workerId: W, prRef: pr }), (e) => e.code === "pr_missing_marker");
  assert.equal(store.isRemoteLaunchHeld(launch.id, W), true);
  github.setPullRequestState(pr, { state: "open", merged: false, body: `x\nseos:workstream:${ws.id}`, head: "claude/x" });
  const out = await completeCloudLaunch(store, github, launch.id, { workerId: W, prRef: pr });
  assert.equal(out.prRef, pr);
});

test("a failed run goes back in the queue, unknown codes become cloud_agent_failed", async (t) => {
  const { store, epic, ready, github } = fixture(t);
  const ws = ready()[0];
  queue(store, epic, ws);
  const { launch } = claimCloudLaunch(store, claimBody());
  await completeCloudLaunch(store, github, launch.id, { workerId: W, ok: false, code: "rm_rf", message: "gave up" });
  assert.equal(store.getWorkstream(ws.id).state, "ready");
  assert.equal(store.getRemoteLaunch(launch.id).result?.code, "cloud_agent_failed");
});

test("a scope gap parks the stream for the owner", async (t) => {
  const { store, epic, ready, github } = fixture(t);
  const ws = ready()[0];
  queue(store, epic, ws);
  const { launch } = claimCloudLaunch(store, claimBody());
  await completeCloudLaunch(store, github, launch.id, { workerId: W, scopeGap: { paths: ["packages/x/a.mjs"], reason: "shared helper" } });
  assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
});

test("cloud claims get their own silence window before being reclaimed", (t) => {
  const { store, epic, ready } = fixture(t);
  const ws = ready()[0];
  queue(store, epic, ws);
  const { launch } = claimCloudLaunch(store, claimBody());
  assert.equal(store.reclaimStaleRemoteLaunches({ staleWorkerSeconds: 0 }).reclaimed.length, 0);
  assert.equal(store.isRemoteLaunchHeld(launch.id, W), true);
  assert.equal(store.reclaimStaleRemoteLaunches({ staleWorkerSeconds: 0, cloudSilenceSeconds: 0 }).reclaimed.some((r) => (r.launchId || r.id) === launch.id || r.workstreamId === launch.workstreamId), true);
  assert.equal(store.isRemoteLaunchHeld(launch.id, W), false);
});

function parkOnLaunchFailures(store, epic, ws) {
  store.upsertWorkerHeartbeat({ id: "mac-fail", busy: false });
  for (let i = 0; i < 3; i++) {
    queue(store, epic, ws);
    const launch = store.claimRemoteLaunch("mac-fail");
    store.completeRemoteLaunch(launch.id, { ok: false, code: "launch_failed", message: "boom" }, { workerId: "mac-fail" });
  }
  assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
}

test("rescue stays off until the owner names a cloud steward", (t) => {
  const { store, epic, ready } = fixture(t);
  const ws = ready()[0];
  parkOnLaunchFailures(store, epic, ws);
  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.rescued, undefined);
  assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
});

test("a cloud worker resumes a stream parked on launch failures, once per park, and it is held for that worker", (t) => {
  const { store, epic, ready } = fixture(t, { SEOS_V2_STEWARD_ACTORS: "agent:cloud", SEOS_V2_CLOUD_STEWARD_ACTOR: "agent:cloud" });
  const [ws, other] = ready();
  parkOnLaunchFailures(store, epic, ws);
  queue(store, epic, other); // new work waits while there is a stream to fix
  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.launch, null);
  assert.deepEqual({ key: out.rescued.key, how: out.rescued.how }, { key: ws.key, how: "resume" });
  assert.equal(store.getWorkstream(ws.id).state, "ready");
  // The scheduler queues its launch; a Mac worker cannot take it during the hold.
  queue(store, epic, ws);
  store.upsertWorkerHeartbeat({ id: "mac", busy: false });
  const mac = store.claimRemoteLaunch("mac");
  assert.equal(mac.workstreamId, other.id);
  const next = claimCloudLaunch(store, claimBody());
  assert.equal(next.launch.workstreamId, ws.id);
});

test("a cloud rescue never touches owner pauses or exhausted escalations", (t) => {
  const { store, ready } = fixture(t, { SEOS_V2_STEWARD_ACTORS: "agent:cloud", SEOS_V2_CLOUD_STEWARD_ACTOR: "agent:cloud" });
  const ws = ready()[0];
  store.escalate(ws.id, { level: "park", reason: "4 failed implementation runs" });
  assert.equal(store.rescueParkedForCloud(W, { repos: REPOS, actor: "agent:cloud" }), null);
  assert.equal(store.rescueParkedForCloud("mac", { repos: REPOS, actor: "agent:cloud" }), null);
  assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
});

test("a stream at its review repair limit gets one steward fix round for the cloud worker", async (t) => {
  const { store, epic, ready, github } = fixture(t, { SEOS_V2_STEWARD_ACTORS: "agent:cloud", SEOS_V2_CLOUD_STEWARD_ACTOR: "agent:cloud" });
  const ws = ready()[0];
  const review = async (repair) => {
    queue(store, epic, ws, repair ? { repair: true } : {});
    const { launch } = claimCloudLaunch(store, claimBody());
    await completeCloudLaunch(store, github, launch.id, { workerId: W, branch: launch.branch, summary: "- done" });
    store.applyReviewVerdict({ targetWorkstreamId: ws.id, verdict: "request_changes", summary: "Missing tests", findings: [{ id: "F-1", severity: "P1", issue: "no test" }] });
  };
  await review(false);
  assert.equal(store.getWorkstream(ws.id).state, "changes_requested");
  await review(true);
  assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.rescued.how, "fixup");
  assert.equal(out.rescued.reviewRounds, 2);
  assert.equal(store.getWorkstream(ws.id).state, "changes_requested");
  queue(store, epic, ws, { repair: true });
  const fix = claimCloudLaunch(store, claimBody());
  assert.equal(fix.launch.reviewRounds, 2);
  assert.match(fix.brief, /after 2 rejected reviews/);
  // The claim carries the open findings and the PR, not only the task text.
  assert.deepEqual(fix.launch.reviewFindings.map((f) => [f.id, f.severity, f.issue]), [["F-1", "P1", "no test"]]);
  assert.ok(fix.launch.prRef);
  assert.match(fix.brief, /F-1 \[P1\].*no test/);
});

test("the plain worker route refuses cloud ids", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "seos-cloud-route-"));
  const router = createV2Router({ dataDir: dir, github: createMockGithubAdapter() });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let out = null;
  await router.handle({ method: "POST", headers: {} }, {}, {
    pathname: "/v1/workers/v2/claim",
    readBody: async () => ({ workerId: W }),
    send: (_res, status, json) => {
      out = { status, json };
      return true;
    },
  });
  assert.equal(out.status, 400);
  assert.equal(out.json.code, "use_cloud_claim");
});

const STEWARD = { SEOS_V2_STEWARD_ACTORS: "agent:cloud", SEOS_V2_CLOUD_STEWARD_ACTOR: "agent:cloud" };
// Every stream here is key A in its own epic, so count all rescues: there must be just one.
const rescueEvents = (store) => store.listEventsByType("progress").filter((e) => e.payload?.code === "cloud_rescue").length;

test("claiming again before a rescued stream's launch arrives wakes no other parked stream (Dec 26)", (t) => {
  const { store, epic, ready } = fixture(t, STEWARD);
  const [first, second] = ready();
  parkOnLaunchFailures(store, epic, first);
  parkOnLaunchFailures(store, epic, second);

  const out = claimCloudLaunch(store, claimBody());
  const rescued = out.rescued.workstreamId === first.id ? first : second;
  const parked = rescued === first ? second : first;
  assert.equal(store.getWorkstream(rescued.id).state, "ready");

  // The scheduler has not queued the launch yet; the agent claims again, and again.
  for (let i = 0; i < 3; i++) {
    const again = claimCloudLaunch(store, claimBody());
    assert.equal(again.launch, null);
    assert.equal(again.rescued.pending, true);
    assert.equal(again.rescued.workstreamId, rescued.id);
    assert.match(again.note, /nothing else was resumed/);
  }
  assert.equal(store.getWorkstream(parked.id).state, "waiting_human");
  assert.equal(rescueEvents(store), 1);

  // Once its launch is queued the same worker gets exactly that one.
  queue(store, epic, rescued);
  const got = claimCloudLaunch(store, claimBody());
  assert.equal(got.launch.workstreamId, rescued.id);
  assert.equal(claimCloudLaunch(store, claimBody()).launch.id, got.launch.id);
  assert.equal(store.getWorkstream(parked.id).state, "waiting_human");
});

test("claiming again while a rescue waits takes no other queued fix or new work", (t) => {
  const { store, epic, ready } = fixture(t, STEWARD);
  const [parked, otherFix, fresh] = ready();
  parkOnLaunchFailures(store, epic, parked);

  const first = claimCloudLaunch(store, claimBody());
  assert.equal(first.rescued.workstreamId, parked.id);
  assert.equal(store.getWorkstream(parked.id).state, "ready");

  // Other work is queued before the rescued stream's launch arrives.
  queue(store, epic, otherFix, { repair: true });
  queue(store, epic, fresh);

  const again = claimCloudLaunch(store, claimBody());
  assert.equal(again.launch, null);
  assert.equal(again.rescued.pending, true);
  assert.equal(again.rescued.workstreamId, parked.id);
  assert.equal(again.retryAfterSeconds, 20);
  assert.match(again.note, /nothing else was resumed/);
  assert.deepEqual(
    store.listRemoteLaunches({ state: "queued" }).map((l) => l.workstreamId).sort(),
    [otherFix.id, fresh.id].sort()
  );
  assert.equal(rescueEvents(store), 1);

  queue(store, epic, parked);
  const got = claimCloudLaunch(store, claimBody());
  assert.equal(got.launch.workstreamId, parked.id);
  // The other queued work is still there for the next claim, after the rescue is held.
  const later = claimCloudLaunch(store, claimBody({ session: "s2" }));
  assert.equal(later.launch.workstreamId, otherFix.id);
});

test("a cloud claim rescues nothing while every scheduler slot is busy", (t) => {
  const { store, epic, ready } = fixture(t, STEWARD);
  const [parked, busy] = ready();
  parkOnLaunchFailures(store, epic, parked);
  store.setSetting("maxConcurrentWorkstreams", 1, { actor: "owner" });
  store.claimWorkstream(busy.id, { holder: "test" });
  assert.equal(store.activeWorkstreamCount(), 1);

  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.launch, null);
  assert.equal(out.rescued, undefined);
  assert.equal(store.getWorkstream(parked.id).state, "waiting_human");
  assert.equal(rescueEvents(store), 0);
});

test("a rescue waiting for its launch holds a slot, so a second cloud worker wakes nothing", (t) => {
  const { store, epic, ready } = fixture(t, STEWARD);
  const [one, two] = ready();
  parkOnLaunchFailures(store, epic, one);
  parkOnLaunchFailures(store, epic, two);
  store.setSetting("maxConcurrentWorkstreams", 1, { actor: "owner" });

  assert.ok(claimCloudLaunch(store, claimBody()).rescued);
  const other = claimCloudLaunch(store, claimBody({ session: "s2" }));
  assert.equal(other.rescued, undefined);
  assert.equal(other.launch, null);
  assert.equal(
    [one, two].filter((ws) => store.getWorkstream(ws.id).state === "waiting_human").length,
    1,
    "only one parked stream was woken"
  );
});

test("a claim must use an agent name that fits the app it signed in through", (t) => {
  const { store } = fixture(t);
  assert.throws(() => claimCloudLaunch(store, claimBody({ via: "chatgpt.com" })), /signed in through chatgpt.com; claim as codex or chatgpt/);
  const out = claimCloudLaunch(store, claimBody({ agent: "chatgpt", session: "g1", via: "chatgpt.com", model: "gpt-6.2" }));
  assert.equal(out.workerId, "cloud-chatgpt-g1");
  const w = store.listWorkerHeartbeats().find((x) => x.id === "cloud-chatgpt-g1");
  assert.equal(w.meta.agent, "chatgpt");
  assert.equal(w.meta.via, "chatgpt.com");
  assert.equal(agentOf("cloud-claude-code-s1"), "claude-code");
  assert.equal(agentOf("cloud-codex-x"), "codex");
});

const IMPROVE = { SEOS_V2_CLOUD_IMPROVEMENTS_REPO: "o/r" };

function withEnv(t, env) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function seedProposal(store) {
  store.recordLessonProposals([{ id: "les_p1", summary: "Run the package tests before pushing a fix round", ruleVersion: "x", evidence: { target: "implementer", count: 3 } }]);
}

test("with nothing to fix, a cloud worker gets one SEOS improvement task before new work", async (t) => {
  const { store, epic, ready, github } = fixture(t);
  withEnv(t, IMPROVE);
  seedProposal(store);
  const [fresh] = ready();
  queue(store, epic, fresh);

  const out = claimCloudLaunch(store, claimBody());
  assert.equal(out.launch.kind, "improvement");
  assert.equal(out.launch.repo, "o/r");
  assert.match(out.launch.id, /^imp_/);
  assert.match(out.brief, /Run the package tests before pushing a fix round/);
  assert.match(out.brief, /Do not merge, deploy/);
  // Claiming again returns the same task; another worker gets the new work instead.
  assert.equal(claimCloudLaunch(store, claimBody()).launch.id, out.launch.id);
  const other = claimCloudLaunch(store, claimBody({ session: "s2" }));
  assert.equal(other.launch.workstreamId, fresh.id);

  assert.equal(heartbeatCloudLaunch(store, { workerId: W, launchId: out.launch.id }).held, true);
  assert.equal(heartbeatCloudLaunch(store, { workerId: "cloud-claude-code-s2", launchId: out.launch.id }).held, false);
  const done = await completeCloudLaunch(store, github, out.launch.id, { workerId: W, branch: out.launch.branch, summary: "- Add a pre-push test rule\n- tests" });
  assert.equal(done.ok, true);
  assert.ok(done.prRef);
  const lesson = store.listLessons().find((l) => l.id === done.lessonId);
  assert.equal(lesson.evidence.source, "cloud-improvement");
  assert.equal(lesson.evidence.prRef, done.prRef);
  assert.match(lesson.summary, /Add a pre-push test rule/);

  // One a day by default: the next claim with nothing to fix gets nothing new to improve.
  const next = claimCloudLaunch(store, claimBody());
  assert.notEqual(next.launch?.kind, "improvement");
});

test("fix work still comes before an improvement task, and improvements stay off by default", (t) => {
  const { store, epic, ready } = fixture(t);
  seedProposal(store);
  const [fix] = ready();
  queue(store, epic, fix, { repair: true });
  assert.equal(claimCloudLaunch(store, claimBody({ session: "off" })).launch.workstreamId, fix.id);
  withEnv(t, IMPROVE);
  // Nothing queued now except what s-off holds; a new worker without the SEOS repo gets nothing.
  assert.equal(claimCloudLaunch(store, claimBody({ session: "x", repos: ["o/rb"] })).launch, null);
  const imp = claimCloudLaunch(store, claimBody({ session: "y" }));
  assert.equal(imp.launch.kind, "improvement");
});

test("an improvement task given back without a change frees it and waits for the next window", async (t) => {
  const { store, github } = fixture(t);
  withEnv(t, { ...IMPROVE, SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H: "0" });
  seedProposal(store);
  const out = claimCloudLaunch(store, claimBody());
  const done = await completeCloudLaunch(store, github, out.launch.id, { workerId: W, ok: false, message: "nothing worth changing" });
  assert.equal(done.ok, false);
  await assert.rejects(() => completeCloudLaunch(store, github, "imp_unknown", { workerId: W, branch: "x" }), /not found or no longer held/);
  // With the window set to 0 hours, the next claim may take a fresh one.
  assert.equal(claimCloudLaunch(store, claimBody()).launch.kind, "improvement");
});

test("a blank improvement pace, as docker-compose passes a missing setting, keeps the daily default", () => {
  assert.equal(improvementSettings({ SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H: "" }).everyHours, 24);
  assert.equal(improvementSettings({ SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H: "  " }).everyHours, 24);
  assert.equal(improvementSettings({}).everyHours, 24);
  assert.equal(improvementSettings({ SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H: "6" }).everyHours, 6);
  assert.equal(improvementSettings({ SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H: "0" }).everyHours, 0);
});

test("a Cursor sign-in may only claim as cursor, so its work is recorded under its own name", (t) => {
  const { store } = fixture(t);
  assert.throws(() => claimCloudLaunch(store, claimBody({ via: "www.cursor.com" })), /signed in through www.cursor.com; claim as cursor/);
  const out = claimCloudLaunch(store, claimBody({ agent: "cursor", session: "auto1", via: "www.cursor.com" }));
  assert.equal(out.workerId, "cloud-cursor-auto1");
  assert.equal(store.listWorkerHeartbeats().find((w) => w.id === "cloud-cursor-auto1").meta.agent, "cursor");
  assert.equal(agentOf("cloud-cursor-auto1"), "cursor");
});
