/** Marking an epic completed and undoing it, through the HTTP routes the console uses. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createM1Router, withEnv } from "./fixtures/m1.mjs";
import { REPO, createPlaneHarness } from "./fixtures/m1-plane.mjs";
import { collectAttention } from "../../src/v2/notify.mjs";

const OBJECTIVE = "Scope: src/**\n### M1 — Build\n- [ ] One\n### M2 — Polish\n- [ ] Two\n";
const stream = (key, role = "implementer") => ({ key, title: `Stream ${key}`, role, scopeGlobs: [`src/${key}/**`] });

/** A is merged; B is ready; C waits for B; D is a finished reviewer. */
async function seed(t) {
  const m1 = await createM1Router(t);
  const { store } = m1;
  const request = async (method, path, body = {}) => {
    const { status, json } = await m1.call(method, path, body);
    return { status, data: json };
  };
  const epicId = (await request("POST", "/v1/epics", { title: "Finish me", objective: OBJECTIVE, repoFullName: REPO })).data.epic.id;
  const plan = {
    objective: OBJECTIVE,
    seed: { milestone: "M1" },
    workstreams: [stream("A"), stream("B"), stream("C"), stream("D", "reviewer")],
    dependencies: [{ from: "B", to: "C", condition: "merged" }],
  };
  assert.equal((await request("POST", `/v1/epics/${epicId}/plan`, { plan })).status, 200);
  assert.equal((await request("POST", `/v1/epics/${epicId}/approve`, { actor: "owner" })).status, 200);
  const ws = (key) => store.listWorkstreams({ epicId }).find((w) => w.key === key);
  const setState = (key, state) => store.db.prepare("UPDATE workstreams SET state = ? WHERE id = ?").run(state, ws(key).id);
  store.markMerged(ws("A").id, { actor: "owner" });
  setState("D", "completed");
  const complete = (body = {}) => request("POST", `/v1/epics/${epicId}/complete`, body);
  const reopen = (body = {}) => request("POST", `/v1/epics/${epicId}/reopen`, body);
  const states = () => Object.fromEntries(store.listWorkstreams({ epicId }).map((w) => [w.key, w.state]));
  return { ...m1, request, epicId, ws, setState, complete, reopen, states, epicState: () => store.getEpic(epicId).state };
}

test("completing an epic with everything landed needs no confirmation and is recorded", async (t) => {
  const h = await seed(t);
  h.store.markMerged(h.ws("B").id, { actor: "owner" });
  h.store.markMerged(h.ws("C").id, { actor: "owner" });
  const res = await h.complete({ reason: "shipped" });
  assert.equal(res.status, 200);
  assert.equal(res.data.epic.state, "completed");
  assert.deepEqual(res.data.cancelled, []);
  const { completion } = (await h.request("GET", `/v1/epics/${h.epicId}`)).data.epic;
  assert.equal(completion.actor, "owner");
  assert.equal(completion.reason, "shipped");
  assert.equal(completion.previousState, "active");
  const last = h.store.getTimeline(h.epicId).at(-1);
  assert.equal(last.type, "epic_completed");
  assert.match(last.payload.summary, /marked completed by owner: shipped/);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'epic.complete'").get().n, 1);
  // Doing it twice changes nothing.
  assert.equal((await h.complete()).data.changed, false);
  assert.equal(h.store.getTimeline(h.epicId).filter((e) => e.type === "epic_completed").length, 1);
});

test("open streams are listed and never dropped unless each one is named", async (t) => {
  const h = await seed(t);
  const preview = await h.complete({ dryRun: true });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data.open.map((w) => [w.key, w.state]), [["B", "ready"], ["C", "blocked_dependency"]]);
  assert.equal(preview.data.merged, 1);
  assert.deepEqual(preview.data.unfinishedMilestones.map((m) => m.id), ["M1", "M2"]);
  assert.equal(h.epicState(), "active", "a preview changes nothing");

  for (const cancelStreams of [undefined, [], [h.ws("B").id]]) {
    const refused = await h.complete({ cancelStreams });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.code, "open_streams");
    assert.deepEqual(refused.data.open.map((w) => w.key), ["B", "C"]);
    assert.equal(h.epicState(), "active");
    assert.equal(h.states().B, "ready");
  }

  const done = await h.complete({ cancelStreams: [h.ws("B").id, h.ws("C").id] });
  assert.equal(done.status, 200);
  assert.deepEqual(h.states(), { A: "merged", B: "cancelled", C: "cancelled", D: "completed" });
  assert.deepEqual(done.data.epic.completion.cancelled.map((w) => [w.key, w.state]), [["B", "ready"], ["C", "blocked_dependency"]]);
});

test("a finished run whose PR isn't merged counts as open; one with nothing to merge doesn't", async (t) => {
  const h = await seed(t);
  h.setState("B", "completed");
  h.setState("C", "completed");
  h.store.bindWorkstreamGithub(h.ws("B").id, { prRef: `https://github.com/${REPO}/pull/7` });
  const { data } = await h.complete({ dryRun: true });
  assert.deepEqual(data.open.map((w) => w.key), ["B"]);
});

test("completing stops a running stream, and a late result can't bring it back", async (t) => {
  const h = await seed(t);
  const { store } = h;
  const b = h.ws("B");
  const claim = store.claimWorkstream(b.id, { holder: "test" });
  store.enqueueRemoteLaunch({ workstreamId: b.id, epicId: h.epicId, correlationId: claim.correlationId, leaseId: claim.leaseId, attemptId: claim.attemptId, intent: { repo: REPO } });
  store.upsertWorkerHeartbeat({ id: "mac", busy: false });
  const launch = store.claimRemoteLaunch("mac");
  assert.equal((await h.complete({ cancelStreams: [b.id, h.ws("C").id] })).status, 200);
  assert.equal(store.heartbeatRemoteLaunch(launch.id, "mac"), false);
  assert.equal(store.completeRemoteLaunch(launch.id, { ok: true, prRef: "x" }, { workerId: "mac" }).duplicate, true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM scope_locks WHERE workstream_id = ?").get(b.id).n, 0);
  // After an undo the old launch stays dead: the stream waits for the owner.
  assert.equal((await h.reopen()).status, 200);
  assert.equal(h.states().B, "waiting_human");
  assert.equal(store.claimRemoteLaunch("mac"), null);
});

test("nothing starts in a completed epic until it is reopened", async (t) => {
  const h = await seed(t);
  const b = h.ws("B").id;
  await h.complete({ cancelStreams: [b, h.ws("C").id] });
  const refused = async (res) => {
    const { status, data } = await res;
    assert.equal(status, 409, JSON.stringify(data));
    return data;
  };
  assert.match((await refused(h.request("POST", `/v1/workstreams/${h.ws("D").id}/rerun`, {}))).error, /marked completed/);
  assert.match((await refused(h.request("POST", `/v1/workstreams/${b}/restore`, { actor: "owner", reason: "again" }))).error, /marked completed/);
  h.setState("B", "waiting_human");
  assert.match((await refused(h.request("POST", `/v1/workstreams/${b}/resume`, {}))).error, /marked completed/);
  assert.match((await refused(h.request("POST", `/v1/workstreams/${b}/allow-fixup`, {}))).error, /marked completed/);
  h.setState("B", "ready");
  assert.match((await refused(h.request("POST", `/v1/workstreams/${b}/claim`, {}))).error, /marked completed/);
  await refused(h.request("POST", `/v1/epics/${h.epicId}/plan`, { milestone: "M2" }));
});

test("a merge after completing records the merge but drafts no next milestone", async (t) => {
  const h = await seed(t);
  const text = OBJECTIVE.replace("- [ ] One", "- [x] One");
  h.store.refreshEpicFromIssue(h.epicId, { objective: text });
  h.store.markMerged(h.ws("C").id, { actor: "owner" });
  const b = h.ws("B").id;
  await h.complete({ cancelStreams: [b] });
  const merged = await h.request("POST", `/v1/workstreams/${b}/merged`, { actor: "owner" });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.milestoneComplete.complete, true);
  assert.deepEqual(merged.data.rollForward, { rolled: false, reason: "epic_completed" });
  assert.equal(h.epicState(), "completed");
  assert.equal(h.states().B, "merged");
  // An undo leaves the merged stream merged.
  assert.deepEqual((await h.reopen()).data.restored, []);
  assert.equal(h.states().B, "merged");
});

test("reopening puts the epic and exactly its cancelled streams back, with nothing started", async (t) => {
  const h = await seed(t);
  const [b, c] = [h.ws("B").id, h.ws("C").id];
  await h.complete({ cancelStreams: [b, c] });
  const res = await h.reopen({ reason: "not done after all" });
  assert.equal(res.status, 200);
  assert.equal(res.data.epic.state, "active");
  assert.equal(res.data.epic.completion, undefined);
  // B could have started, so it waits; C still waits for B, as before.
  assert.deepEqual(h.states(), { A: "merged", B: "waiting_human", C: "blocked_dependency", D: "completed" });
  const needs = h.store.listNeedsYou().items.filter((i) => i.epicId === h.epicId);
  assert.deepEqual(needs.map((i) => [i.key, i.code]), [["B", "epic_reopened"]]);
  assert.equal((await h.request("POST", `/v1/workstreams/${b}/resume`, {})).status, 200);
  assert.equal(h.states().B, "ready");
  h.store.markMerged(b, { actor: "owner" });
  assert.equal(h.states().C, "ready");
  assert.equal((await h.reopen()).status, 409, "only a completed epic can be reopened");
});

test("a stream cancelled before completing stays cancelled after an undo", async (t) => {
  const h = await seed(t);
  h.store.cancelWorkstream(h.ws("C").id, {});
  await h.complete({ cancelStreams: [h.ws("B").id] });
  await h.reopen();
  assert.equal(h.states().C, "cancelled");
});

test("a drafted plan survives completing and reopening, and can't be approved in between", async (t) => {
  const h = await seed(t);
  h.store.markMerged(h.ws("B").id, { actor: "owner" });
  h.store.markMerged(h.ws("C").id, { actor: "owner" });
  h.store.refreshEpicFromIssue(h.epicId, { objective: OBJECTIVE.replace("- [ ] One", "- [x] One") });
  const drafted = await h.request("POST", `/v1/epics/${h.epicId}/plan`, { milestone: "M2", includeReviewers: false });
  assert.equal(drafted.status, 200, JSON.stringify(drafted.data));
  assert.equal(h.epicState(), "awaiting_approval");
  const { open } = (await h.complete({ dryRun: true })).data;
  assert.ok(open.length && open.every((w) => w.state === "awaiting_approval"));
  assert.equal(collectAttention({ store: h.store }).filter((n) => n.kind === "milestone").length, 1);
  await h.complete({ cancelStreams: open.map((w) => w.id) });
  assert.equal(collectAttention({ store: h.store }).filter((n) => n.kind === "milestone").length, 0);
  assert.equal((await h.request("POST", `/v1/epics/${h.epicId}/approve`, { actor: "owner" })).status, 409);
  await h.reopen();
  assert.equal(h.epicState(), "awaiting_approval");
  for (const w of open) assert.equal(h.store.getWorkstream(w.id).state, "awaiting_approval");
  assert.equal((await h.request("POST", `/v1/epics/${h.epicId}/approve`, { actor: "owner" })).status, 200);
  assert.equal(h.epicState(), "active");
});

test("a draft is closed, not completed: it leaves the open epics, starts nothing, and can be reopened", async (t) => {
  const h = await seed(t);
  const { id } = h.store.createEpic({ title: "Superseded", objective: OBJECTIVE, repoFullName: REPO, githubIssueRef: `${REPO}#9` });
  const post = (what, body = {}) => h.request("POST", `/v1/epics/${id}/${what}`, body);
  const preview = await post("complete", { dryRun: true });
  assert.deepEqual([preview.data.outcome, preview.data.open], ["cancelled", []]);
  assert.equal(h.store.getEpic(id).state, "draft", "a preview changes nothing");

  const closed = await post("complete", { reason: "folded into another epic" });
  assert.equal(closed.status, 200);
  assert.equal(closed.data.epic.state, "cancelled");
  assert.deepEqual([closed.data.epic.completion.previousState, closed.data.epic.completion.reason], ["draft", "folded into another epic"]);
  assert.equal(h.store.getTimeline(id).at(-1).type, "epic_closed");
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'epic.close'").get().n, 1);
  assert.equal((await post("complete")).data.changed, false);
  assert.equal((await post("plan", { milestone: "M1" })).status, 409);

  assert.equal((await post("reopen")).data.epic.state, "draft");
  assert.equal((await post("plan", { milestone: "M1", includeReviewers: false })).status, 200);
});

test("an epic whose plan was drafted but never approved is closed, and only with its streams named", async (t) => {
  const h = await seed(t);
  const { id } = h.store.createEpic({ title: "Planned only", objective: OBJECTIVE, repoFullName: REPO });
  const post = (what, body = {}) => h.request("POST", `/v1/epics/${id}/${what}`, body);
  await post("plan", { milestone: "M1", includeReviewers: false });
  const refused = await post("complete");
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /to close the epic/);
  const closed = await post("complete", { cancelStreams: refused.data.open.map((w) => w.id) });
  assert.equal(closed.data.epic.state, "cancelled");
  // The plan it had can't be approved until the epic is back.
  const approve = await post("approve", { actor: "owner" });
  assert.deepEqual([approve.status, approve.data.code], [409, "epic_closed"]);
  await post("reopen");
  assert.equal(h.store.getEpic(id).state, "awaiting_approval");
  assert.equal((await post("approve", { actor: "owner" })).status, 200);
});

test("agents can't complete, close or reopen; unknown epics are 404", async (t) => {
  const h = await seed(t);
  await withEnv({ SEOS_V2_STEWARD_ACTORS: "agent:steward" }, async () => {
    for (const actor of ["agent:x", "agent:steward"]) {
      const res = await h.complete({ actor });
      assert.equal(res.status, 403);
      assert.equal(res.data.code, "E08");
      assert.equal((await h.reopen({ actor })).status, 403);
    }
  });
  const draft = h.store.createEpic({ title: "Never started", objective: OBJECTIVE, repoFullName: REPO });
  assert.equal((await h.request("POST", `/v1/epics/${draft.id}/complete`, { actor: "agent:x" })).status, 403);
  assert.equal(h.store.getEpic(draft.id).state, "draft");
  assert.equal((await h.request("POST", "/v1/epics/epic_nope/complete", { dryRun: true })).status, 404);
  assert.equal((await h.request("POST", "/v1/epics/epic_nope/reopen", {})).status, 404);
});

test("Plane shows a completed epic as completed, without the waiting label, and as started again after an undo", async (t) => {
  const h = await createPlaneHarness(t);
  await h.enroll(REPO);
  const { epic } = await h.seedEpic({ title: "Paused stream epic", state: "paused" });
  const group = () => {
    const item = h.fake.itemsNamed(epic.title)[0];
    return h.fake.db.states.find((s) => s.id === item.state_id).group;
  };
  const waiting = () => h.fake.waitingLabels(h.fake.itemsNamed(epic.title)[0]).length;
  await h.runEpicSync(REPO);
  assert.deepEqual([group(), waiting()], ["started", 1]);

  const open = h.store.epicCompletionPreview(epic.id).open.map((w) => w.id);
  h.store.completeEpic(epic.id, { cancelStreams: open });
  await h.runEpicSync(REPO);
  assert.deepEqual([group(), waiting()], ["completed", 0]);
  assert.equal(h.fake.itemsNamed(epic.title).length, 1);

  h.store.reopenEpic(epic.id);
  await h.runEpicSync(REPO);
  assert.deepEqual([group(), waiting()], ["started", 1]);
});
