import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Router } from "../../src/v2/routes.mjs";
import { claimCloudLaunch, completeCloudLaunch } from "../../src/v2/cloud-worker.mjs";
import { rosterBoard, workerBoard } from "../../src/v2/worker-board.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";

const MIN = 60_000;
const later = (minutes) => ({ nowMs: Date.now() + minutes * MIN });

function fixture(t, env = {}) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const dir = mkdtempSync(join(tmpdir(), "seos-board-"));
  const router = createV2Router({ dataDir: dir, github: createMockGithubAdapter() });
  const { store } = router;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const epic = store.createEpic({ title: "Board", objective: "b", repoFullName: "o/r" });
  store.proposePlan(epic.id, { objective: "b", workstreams: [{ key: "B", title: "Restore button", role: "implementer", scopeGlobs: ["a/**"] }], dependencies: [] });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = store.listWorkstreams({ epicId: epic.id })[0];
  const queue = () => {
    const c = store.claimWorkstream(ws.id, { holder: "test" });
    store.enqueueRemoteLaunch({
      workstreamId: ws.id, epicId: epic.id, correlationId: c.correlationId, leaseId: c.leaseId, attemptId: c.attemptId,
      intent: { repo: "o/r", role: "implementer", workstreamId: ws.id, workstreamKey: "B", branch: "seos/B", scopeGlobs: ["a/**"], prompt: "Do it" },
    });
  };
  const age = (id, minutes) => {
    // Move the clock for one worker: its last call was this long ago.
    const w = store.getWorkerHeartbeat(id);
    store.db.prepare("UPDATE worker_heartbeats SET last_seen_at = ? WHERE id = ?").run(new Date(Date.parse(w.lastSeenAt) - minutes * MIN).toISOString(), id);
  };
  return { router, store, epic, ws, queue, age };
}

const claim = (store, agent = "claude-code") => claimCloudLaunch(store, { agent, session: "s1", repos: ["o/r"] });
const find = (board, id) => board.workers.find((w) => w.id === id);

test("a cloud agent shows as working on its stream while it is quiet between calls", (t) => {
  const { store, epic, queue, age } = fixture(t);
  store.upsertWorkerHeartbeat({ id: "mac-a", busy: false, meta: { v2: true, hostname: "a" } });
  queue();
  const { workerId } = claim(store);
  age(workerId, 10); // past the 90 seconds an attached worker gets
  age("mac-a", 10);

  const board = workerBoard(store);
  const w = find(board, workerId);
  assert.deepEqual([w.cloud, w.agent, w.status, w.healthy, w.busy], [true, "claude-code", "working", true, true]);
  assert.deepEqual([w.work.key, w.work.title, w.work.epicId, w.work.fixRound], ["B", "Restore button", epic.id, false]);
  assert.equal(board.cloud.working, 1);
  assert.deepEqual([find(board, "mac-a").cloud, find(board, "mac-a").healthy, find(board, "mac-a").work], [false, false, null], "attached workers keep the 90-second rule");

  const row = rosterBoard(store).agents.find((a) => a.id === workerId);
  assert.deepEqual([row.status, row.cloud, row.agent], ["running", true, "claude-code"]);
});

test("past the cloud silence window it reads as quiet, not working", (t) => {
  const { store, queue } = fixture(t);
  queue();
  const { workerId } = claim(store, "codex");
  const w = find(workerBoard(store, later(25)), workerId);
  assert.deepEqual([w.status, w.healthy], ["quiet", false]);
});

test("without work a cloud agent waits, then leaves the list and stays in the summary", async (t) => {
  const { store, queue, age } = fixture(t);
  assert.deepEqual(workerBoard(store).cloud, { working: 0, waiting: 0, last: null }, "none ever");
  queue();
  const { workerId, launch } = claim(store, "chatgpt");
  await completeCloudLaunch(store, createMockGithubAdapter(), launch.id, { workerId, ok: false, message: "stopped" });
  const waiting = workerBoard(store);
  assert.deepEqual([find(waiting, workerId).status, find(waiting, workerId).work, waiting.cloud.working, waiting.cloud.waiting], ["waiting", null, 0, 1]);

  age(workerId, 5);
  const ended = workerBoard(store);
  assert.equal(find(ended, workerId), undefined);
  assert.deepEqual([ended.cloud.working, ended.cloud.waiting, ended.cloud.last.agent], [0, 0, "chatgpt"]);
  assert.equal(rosterBoard(store).agents.find((a) => a.id === workerId).status, "ended", "the roster keeps it for its window");
});

test("the SEOS improvement task shows as work, though it is not a launch", (t) => {
  const { store } = fixture(t, { SEOS_V2_CLOUD_IMPROVEMENTS_REPO: "o/r" });
  store.recordLessonProposals([{ id: "les_1", summary: "Give reviewers the failing check output first.", ruleVersion: "1", evidence: { kind: "prose", target: "reviewer", count: 2 } }]);
  const { workerId, launch } = claim(store);
  assert.equal(launch?.kind, "improvement");
  const w = find(workerBoard(store), workerId);
  assert.deepEqual([w.status, w.work.kind, w.work.title], ["working", "improvement", "SEOS improvement task"]);
  const row = rosterBoard(store).agents.find((a) => a.id === workerId);
  assert.deepEqual([row.status, row.currentAssignment], ["running", "SEOS improvement task"]);
});

test("the API serves the board, and the doctor does not call a quiet cloud run stale", async (t) => {
  const { router, store, queue, age } = fixture(t, { SEOS_V2_EXECUTION: "remote" });
  queue();
  const { workerId } = claim(store);
  age(workerId, 10);
  const get = async (pathname) => {
    let body;
    const send = (_res, _status, json) => {
      body = json;
      return true;
    };
    await router.handle({ method: "GET", url: pathname, headers: {} }, {}, { pathname, send, readBody: async () => ({}) });
    return body;
  };
  assert.equal((await get("/v1/workers/v2")).workers[0].status, "working");
  assert.equal((await get("/v1/scheduler/status")).workers[0].healthy, true);
  assert.equal((await get("/v1/agents")).cloud.working, 1);
  const check = (await get("/v1/doctor")).checks.find((c) => c.name === "execution_target");
  assert.equal(check.ok, true, check.detail);
});
