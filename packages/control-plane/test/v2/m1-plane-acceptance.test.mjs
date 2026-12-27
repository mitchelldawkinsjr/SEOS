/**
 * M1 acceptance tests for one repo's SEOS epics synced one-way to Plane.
 *
 * These are verification-first and stay skipped until WS1 implements the routes.
 * They exercise public entry points only: the control-plane HTTP routes and the
 * Plane integration route handler, with an independent fake Plane provider.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GH_TOKEN,
  PLANE_KEY,
  PLANE_WORKSPACE,
  REPO,
  OTHER_REPO,
  WAITING_LABEL,
  assertEpicIdentities,
  assertEpicLabels,
  assertWaitingLabels,
  createFakePlane,
  createPlaneHarness,
  startFakePlaneHttpServer,
  waitForServerRun,
} from "./fixtures/m1-plane.mjs";
import { M1_TOKEN, sleep, startM1Server, waitFor } from "./fixtures/m1.mjs";

const accepted = (status) => [200, 201, 202].includes(status);
const describe = (res) => `status ${res.status}: ${JSON.stringify(res.data ?? res.json ?? res)}`;
const runFailed = (run) => ["partial", "failed"].includes(run?.status);

// These two run today: they prove the AC-001 assertions below reject a wrong sync, which the
// skipped tests cannot show until WS1 lands.
const EPICS = ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5"].map((id) => ({ id }));

function syncedPlane({ labelName = WAITING_LABEL, ids = EPICS.map((epic) => epic.id) } = {}) {
  const fake = createFakePlane();
  fake.db.labels.push({ id: "label-1", name: labelName });
  ids.forEach((id, index) =>
    fake.db.items.push({
      id: `item-${index}`,
      name: "Same title",
      external_source: "seos",
      external_id: id,
      label_ids: index < 2 ? ["label-1"] : [],
    })
  );
  return fake;
}

test("AC-001 checks: one epic exported twice in place of another fails the identity check", () => {
  assertEpicIdentities(syncedPlane().db.items, EPICS);
  for (const ids of [
    ["ep-1", "ep-2", "ep-3", "ep-3-copy", "ep-5"], // second identity for ep-3, ep-4 omitted
    ["ep-1", "ep-2", "ep-3", "ep-3", "ep-5"],
    ["ep-1", "ep-2", "ep-3", "ep-5"],
  ]) {
    assert.throws(() => assertEpicIdentities(syncedPlane({ ids }).db.items, EPICS), assert.AssertionError);
  }
});

test("AC-001 checks: a waiting label with another name, or on the wrong epics, fails", () => {
  const waiting = EPICS.slice(0, 2);
  assertWaitingLabels(syncedPlane(), waiting);
  for (const labelName of ["Not waiting", "Waiting", "awaiting review"]) {
    const fake = syncedPlane({ labelName });
    assert.throws(() => assertWaitingLabels(fake, waiting), assert.AssertionError);
    assert.equal(fake.waitingLabels(fake.db.items[0]).length, 0, `${labelName} is not the waiting label`);
  }
  assert.throws(() => assertWaitingLabels(syncedPlane(), EPICS.slice(0, 1)), assert.AssertionError);
  assert.throws(() => assertWaitingLabels(syncedPlane(), EPICS.slice(0, 3)), assert.AssertionError);
});

test(
  "AC-001: one repo's epics appear in Plane once each with the waiting label",
  async (t) => {
    const h = await createPlaneHarness(t);
    await h.enroll(REPO);

    const waitingPlan = await h.seedEpic({
      title: "Plan waiting on owner",
      state: "awaiting_approval",
    });
    const waitingPaused = await h.seedEpic({
      title: "Paused stream epic",
      state: "paused",
    });
    const activeOne = await h.seedEpic({ title: "Active epic", state: "approved" });
    const activeTwo = await h.seedEpic({ title: "Active epic", state: "approved" });
    const draft = await h.seedEpic({ title: "Draft epic", state: "draft" });
    await h.seedEpic({
      title: "Other repo epic",
      repo: OTHER_REPO,
      state: "awaiting_approval",
    });
    h.createOtherOrgEpic({ title: "Other tenant epic", repo: REPO });

    const first = await h.runEpicSync(REPO);
    assert.ok(accepted(first.status), `sync must succeed: ${describe(first)}`);
    assert.equal(runFailed(first.run), false, `run failed: ${JSON.stringify(first.run)}`);

    const items = h.fake.db.items;
    assert.deepEqual(
      items.map((item) => item.name).sort(),
      ["Active epic", "Active epic", "Draft epic", "Paused stream epic", "Plan waiting on owner"].sort(),
      "only this repo's epics, one Plane item per epic, including separate epics with the same title"
    );

    // No per-stream items, no other repo, no other tenant.
    for (const item of items) {
      assert.doesNotMatch(item.name, / stream$/, "workstream items must not be written to Plane");
      assert.notEqual(item.name, "Other repo epic");
      assert.notEqual(item.name, "Other tenant epic");
    }
    assert.equal(activeOne.epic.repo, REPO);

    // Each epic under its own identity: one epic exported twice cannot stand in for another.
    assertEpicIdentities(
      items,
      [waitingPlan, waitingPaused, activeOne, activeTwo, draft].map((seeded) => seeded.epic)
    );

    // Each one is a regular work item labelled "epic".
    assertEpicLabels(h.fake);

    // Waiting label: exactly one, applied only to epics with something waiting on the owner.
    assertWaitingLabels(h.fake, [waitingPlan.epic, waitingPaused.epic]);

    // Rerunning the same sync changes nothing and performs no writes.
    const snapshot = h.fake.snapshot();
    const writesBefore = h.fake.writes.length;
    const second = await h.runEpicSync(REPO);
    assert.ok(accepted(second.status), `second sync must succeed: ${describe(second)}`);
    assert.equal(runFailed(second.run), false, `second run failed: ${JSON.stringify(second.run)}`);
    assert.equal(h.fake.writes.length, writesBefore, "second identical sync must write nothing to Plane");
    assert.deepEqual(h.fake.db, snapshot, "second sync must not change any Plane record");
    if (second.run?.counts) {
      assert.equal(second.run.counts.created, 0, "rerun creates nothing");
      assert.equal(second.run.counts.updated, 0, "rerun updates nothing");
    }

    // Sanity: all seeded epics still belong to the seeded repo/tenant.
    assert.equal(draft.epic.state, "draft");
  }
);

test(
  "AC-001: editing a SEOS-owned field in Plane is corrected on sync and never copied back",
  async (t) => {
    const h = await createPlaneHarness(t);
    await h.enroll(REPO);
    const waiting = await h.seedEpic({
      title: "Owned by SEOS",
      state: "awaiting_approval",
    });
    const stable = await h.seedEpic({ title: "Stable epic", state: "approved" });

    const first = await h.runEpicSync(REPO);
    assert.ok(accepted(first.status), `initial sync must succeed: ${describe(first)}`);
    const original = h.fake.itemsNamed("Owned by SEOS")[0];
    assert.ok(original, "epic must be present before tampering");
    assert.ok(original.description_html, "initial create should carry a description");
    const originalId = original.id;
    const managedIds = new Set(h.fake.labelsFor(original).map((label) => label.id));
    assert.equal(managedIds.size, 2, "a waiting epic carries both managed labels");
    const projectId = original.project || h.fake.db.projects[0].id;

    // Simulate a Plane user editing SEOS-owned fields and a Plane-owned field.
    h.fake.db.labels.push({
      id: "plane-only-priority",
      project: projectId,
      name: "priority-high",
      color: "#123456",
    });
    original.name = "Renamed in Plane";
    original.label_ids = [
      ...(original.label_ids || []).filter((id) => !managedIds.has(id)),
      "plane-only-priority",
    ];
    original.description_html = "<p>Plane-owned notes</p>";

    const repaired = await h.runEpicSync(REPO);
    assert.ok(accepted(repaired.status), `repair sync must succeed: ${describe(repaired)}`);
    assert.equal(runFailed(repaired.run), false, `repair run failed: ${JSON.stringify(repaired.run)}`);

    const restored = h.fake.itemsNamed("Owned by SEOS")[0];
    assert.ok(restored, "SEOS-owned title must be restored in Plane");
    assert.equal(restored.id, originalId, "repair updates the existing Plane item");
    assertEpicLabels(h.fake);
    assert.equal(h.fake.itemsNamed("Renamed in Plane").length, 0, "no duplicate created for the old name");
    assert.equal(h.fake.waitingLabels(restored).length, 1, "SEOS-owned waiting label is restored");
    assert.equal(
      restored.description_html,
      "<p>Plane-owned notes</p>",
      "Plane-owned description is not overwritten"
    );
    assert.ok(
      restored.label_ids.includes("plane-only-priority"),
      "a label added in Plane stays on the item"
    );

    // The edit in Plane is not copied back into SEOS, and other epics are untouched.
    assert.equal(h.store.getEpic(waiting.epic.id).title, "Owned by SEOS");
    assert.equal(h.store.getEpic(stable.epic.id).title, "Stable epic");
    assert.equal(h.fake.itemsNamed("Stable epic").length, 1);

    // After repair a clean rerun writes nothing.
    const writesBefore = h.fake.writes.length;
    const clean = await h.runEpicSync(REPO);
    assert.ok(accepted(clean.status), `clean rerun must succeed: ${describe(clean)}`);
    assert.equal(h.fake.writes.length, writesBefore, "clean rerun writes nothing");
  }
);

test(
  "AC-001: waiting label follows owner-waiting across plan approval, pause and resume",
  async (t) => {
    const h = await createPlaneHarness(t);
    await h.enroll(REPO);
    const seeded = await h.seedEpic({
      title: "Waiting lifecycle",
      state: "awaiting_approval",
    });
    const epicItem = () => h.fake.itemsNamed("Waiting lifecycle")[0];

    await h.runEpicSync(REPO);
    assert.equal(
      h.fake.waitingLabels(epicItem()).length,
      1,
      "an unapproved plan is waiting on the owner"
    );

    // Approve the plan: nothing waits on the owner anymore.
    const approved = await h.call("POST", `/v1/epics/${seeded.epic.id}/approve`, {
      actor: "owner",
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    await h.runEpicSync(REPO);
    assert.equal(
      h.fake.waitingLabels(epicItem()).length,
      0,
      "after plan approval the waiting label is removed"
    );

    // Pause a stream: the epic is waiting on the owner again.
    await h.pauseWorkstream(seeded.workstreams[0].id, "waiting on owner");
    await h.runEpicSync(REPO);
    assert.equal(
      h.fake.waitingLabels(epicItem()).length,
      1,
      "a paused stream adds the waiting label"
    );

    // Resume it: the waiting label comes back off.
    await h.resumeWorkstream(seeded.workstreams[0].id, "owner resumed");
    await h.runEpicSync(REPO);
    assert.equal(
      h.fake.waitingLabels(epicItem()).length,
      0,
      "resuming the stream removes the waiting label"
    );

    // A draft epic is synced but never marked waiting.
    await h.seedEpic({ title: "Draft lifecycle", state: "draft" });
    await h.runEpicSync(REPO);
    assert.equal(h.fake.itemsNamed("Draft lifecycle").length, 1);
    assert.equal(
      h.fake.waitingLabels(h.fake.itemsNamed("Draft lifecycle")[0]).length,
      0,
      "a draft epic is not waiting on the owner"
    );
  }
);

test(
  "AC-001: waiting label is applied iff the epic has a plan awaiting approval or a stream waiting_human",
  async (t) => {
    // Exhaustive property over the reachable owner-waiting inputs:
    // draft, unapproved plan, and approved plans with every subset of two streams paused.
    const h = await createPlaneHarness(t);
    await h.enroll(REPO);
    const twoStreams = [
      { key: "A", title: "Matrix stream A", role: "implementer", scopeGlobs: ["src/a/**"] },
      { key: "B", title: "Matrix stream B", role: "implementer", scopeGlobs: ["src/b/**"] },
    ];
    const scenarios = [
      { title: "Matrix draft", state: "draft", expected: false },
      { title: "Matrix plan approval", state: "awaiting_approval", expected: true },
    ];
    for (let mask = 0; mask < 4; mask++) {
      const paused = [0, 1].filter((index) => mask & (1 << index));
      scenarios.push({
        title: `Matrix approved paused-${mask}`,
        state: "approved",
        workstreams: twoStreams,
        paused,
        expected: paused.length > 0,
      });
    }

    for (const scenario of scenarios) {
      const seeded = await h.seedEpic({
        title: scenario.title,
        state: scenario.state,
        workstreams: scenario.workstreams,
      });
      for (const index of scenario.paused || []) {
        await h.pauseWorkstream(seeded.workstreams[index].id, `paused ${index}`);
      }
    }

    const res = await h.runEpicSync(REPO);
    assert.ok(accepted(res.status), `matrix sync must succeed: ${describe(res)}`);
    assert.equal(runFailed(res.run), false, `matrix run failed: ${JSON.stringify(res.run)}`);
    assert.equal(h.fake.db.items.length, scenarios.length, "one Plane item per matrix epic");
    for (const scenario of scenarios) {
      const item = h.fake.itemsNamed(scenario.title)[0];
      assert.ok(item, `${scenario.title} must be synced`);
      assert.equal(
        h.fake.waitingLabels(item).length,
        scenario.expected ? 1 : 0,
        `${scenario.title}: expected waiting=${scenario.expected}`
      );
    }
  }
);

test(
  "AC-001: a partial sync leaves no duplicates and a retry fills the missing epic exactly once",
  async (t) => {
    const h = await createPlaneHarness(t);
    await h.enroll(REPO);
    await h.seedEpic({ title: "Alpha epic", state: "approved" });
    await h.seedEpic({ title: "Beta waiting epic", state: "awaiting_approval" });

    // One item fails with an error that echoes both configured secrets.
    h.fake.failNext({
      match: (path, body) =>
        path.endsWith("/work-items/upsert/") && body?.name === "Beta waiting epic",
      status: 400,
      body: { detail: `rejected key ${PLANE_KEY} with token ${GH_TOKEN}` },
    });

    const first = await h.runEpicSync(REPO);
    assert.ok(accepted(first.status), `partial sync should still report a run: ${describe(first)}`);
    assert.equal(h.fake.itemsNamed("Alpha epic").length, 1, "the other epic was still written");
    assert.equal(h.fake.itemsNamed("Beta waiting epic").length, 0, "the failed epic is absent");

    const transcript = JSON.stringify({ first, status: h.integration.status(), logs: h.logs });
    assert.ok(!transcript.includes(PLANE_KEY), "Plane key must be redacted from errors and logs");
    assert.ok(!transcript.includes(GH_TOKEN), "GitHub token must be redacted from errors and logs");
    assert.ok(transcript.includes("[redacted]"), "failure report should carry the redacted marker");

    // Retry after the partial write completes the missing epic without duplicating Alpha.
    const retry = await h.runEpicSync(REPO);
    assert.ok(accepted(retry.status), `retry must succeed: ${describe(retry)}`);
    assert.equal(runFailed(retry.run), false, `retry run failed: ${JSON.stringify(retry.run)}`);
    assert.equal(h.fake.itemsNamed("Alpha epic").length, 1);
    assert.equal(h.fake.itemsNamed("Beta waiting epic").length, 1);
    assert.equal(h.fake.db.items.length, 2);
    assert.equal(
      h.fake.waitingLabels(h.fake.itemsNamed("Beta waiting epic")[0]).length,
      1,
      "retried waiting epic gets its waiting label"
    );

    const writesBefore = h.fake.writes.length;
    const third = await h.runEpicSync(REPO);
    assert.ok(accepted(third.status), `third sync must succeed: ${describe(third)}`);
    assert.equal(h.fake.writes.length, writesBefore, "rerun after recovery writes nothing");
  }
);

test(
  "AC-001: concurrent sync retries for one repo keep the durable lock and never duplicate epics",
  async (t) => {
    const h = await createPlaneHarness(t);
    await h.enroll(REPO);
    await h.seedEpic({ title: "Serialized epic", state: "awaiting_approval" });

    const gate = h.fake.blockNextWrite(
      (path, body) =>
        path.endsWith("/work-items/upsert/") && body?.name === "Serialized epic"
    );

    const firstPromise = h.startEpicSync(REPO);
    await gate.reached;
    const second = await h.startEpicSync(REPO);
    assert.equal(
      second.status,
      409,
      `a second sync while one is running must be refused: ${describe(second)}`
    );
    assert.equal(
      h.fake.itemsNamed("Serialized epic").length,
      0,
      "the refused call must not write anything"
    );

    gate.release();
    const first = await firstPromise;
    assert.ok(accepted(first.status), `first sync must succeed: ${describe(first)}`);
    const run = await h.finishSync(first);
    assert.equal(runFailed(run), false, `first run failed: ${JSON.stringify(run)}`);
    assert.equal(h.fake.itemsNamed("Serialized epic").length, 1, "exactly one item after the race");
    assert.equal(
      h.fake.waitingLabels(h.fake.itemsNamed("Serialized epic")[0]).length,
      1,
      "waiting label is present after the race"
    );
  }
);

test(
  "AC-001: epic sync requires the control-plane token and unauthorized calls never touch Plane",
  async (t) => {
    const fake = createFakePlane();
    const planeServer = await startFakePlaneHttpServer(t, fake);
    const server = await startM1Server(t, {
      env: {
        PLANE_API_KEY: PLANE_KEY,
        PLANE_WORKSPACE_SLUG: PLANE_WORKSPACE,
        PLANE_API_BASE_URL: planeServer.url,
        GITHUB_API_URL: planeServer.url,
        GITHUB_TOKEN: GH_TOKEN,
        SEOS_V2_PLANE_SYNC: "0",
      },
    });

    const created = await server.request("POST", "/v1/epics", {
      title: "Authenticated epic",
      objective: "### M1\n- [ ] AC-001",
      repoFullName: REPO,
    });
    assert.equal(created.status, 201, created.text);

    const noToken = await server.request(
      "POST",
      "/v1/integrations/plane/epics/sync",
      { repo: REPO },
      { token: null }
    );
    assert.equal(noToken.status, 401, noToken.text);
    const badToken = await server.request(
      "POST",
      "/v1/integrations/plane/epics/sync",
      { repo: REPO },
      { token: "not-the-owner-token" }
    );
    assert.equal(badToken.status, 401, badToken.text);
    assert.equal(fake.writes.length, 0, "unauthorized sync must not call Plane");

    const enrolled = await server.request("POST", "/v1/integrations/plane/repos", {
      repo: REPO,
      confirmExport: true,
    });
    assert.equal(enrolled.status, 200, enrolled.text);

    const sync = await server.request("POST", "/v1/integrations/plane/epics/sync", {
      repo: REPO,
    });
    assert.ok(accepted(sync.status), `authorized sync failed: ${sync.text}`);
    if (sync.status === 202 && sync.json.runId !== undefined) {
      const run = await waitForServerRun(server, sync.json.runId);
      assert.equal(runFailed(run), false, JSON.stringify(run));
    }
    await waitFor(() => fake.db.items.length === 1, {
      timeoutMs: 5_000,
      message: "authorized epic did not reach Plane",
    });
    assert.equal(fake.db.items[0].name, "Authenticated epic");
    assert.ok(
      fake.requests.every((request) => request.path.startsWith("/api/v2/")),
      "Plane requests use the configured workspace API"
    );

    const transcript = [
      ...server.logs,
      created.text,
      noToken.text,
      badToken.text,
      sync.text,
    ].join("\n");
    assert.ok(!transcript.includes(M1_TOKEN), "control-plane token must not leak");
    assert.ok(!transcript.includes(PLANE_KEY), "Plane key must not leak");
    assert.ok(!transcript.includes(GH_TOKEN), "GitHub token must not leak");
  }
);

for (const order of [["runGithubImport", "runEpicSync"], ["runEpicSync", "runGithubImport"]]) {
  test(`AC-001: ${order.join(" then ")} share one Plane project and rerun without writes`, async (t) => {
    const h = await createPlaneHarness(t);
    await h.enroll(REPO, { identifier: "WDG" });
    const seeded = await h.seedEpic({ title: "Shared project epic", state: "awaiting_approval" });

    for (const sync of order) {
      const { run } = await h[sync](REPO);
      assert.equal(run.status, "ok", `${sync}: ${JSON.stringify(run)}`);
    }
    const { projects, items } = h.fake.db;
    assert.equal(projects.length, 1, "one Plane project per repo");
    assert.equal(projects[0].identifier, "WDG", "the enrolled identifier is honored");
    assert.deepEqual(items.map((item) => item.project), [projects[0].id, projects[0].id]);
    assertEpicIdentities(items.filter((item) => item.external_source === "seos"), [seeded.epic]);

    // The repo's own GitHub label "waiting" and the managed one are one label, not a name clash.
    const epicItem = h.fake.itemsNamed("Shared project epic")[0];
    const issueItem = h.fake.itemsNamed("GitHub issue")[0];
    assert.equal(h.fake.waitingLabels(epicItem).length, 1);
    assert.equal(h.fake.waitingLabels(issueItem).length, 1);
    assertEpicLabels(h.fake); // GitHub issues are not tagged as epics

    const snapshot = h.fake.snapshot();
    const writesBefore = h.fake.writes.length;
    for (const sync of order) assert.equal((await h[sync](REPO)).run.status, "ok");
    assert.equal(h.fake.writes.length, writesBefore, "reruns of both syncs write nothing");
    assert.deepEqual(h.fake.db, snapshot);

    // Clearing the wait touches the epic only; the issue keeps its GitHub label.
    const approved = await h.call("POST", `/v1/epics/${seeded.epic.id}/approve`, { actor: "owner" });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    for (const sync of order) assert.equal((await h[sync](REPO)).run.status, "ok");
    assert.equal(h.fake.waitingLabels(epicItem).length, 0);
    assert.equal(h.fake.waitingLabels(issueItem).length, 1);
  });
}

test("AC-001: a workspace without work item types gets regular items, and hand-imported items stay as they are", async (t) => {
  const h = await createPlaneHarness(t);
  await h.enroll(REPO);
  assert.equal((await h.runGithubImport(REPO)).run.status, "ok");
  const project = h.fake.db.projects[0].id;
  h.fake.db.items.push({ id: "by-hand", project, name: "Made in Plane", label_ids: [], module_ids: [], parent_id: null });
  const others = structuredClone(h.fake.db.items);

  await h.seedEpic({ title: "Regular item", state: "awaiting_approval" });
  for (const created of [1, 0]) {
    const { run } = await h.runEpicSync(REPO);
    assert.equal(run.status, "ok", JSON.stringify(run));
    assert.equal(h.fake.itemsNamed("Regular item").length, 1);
    if (!created) assert.equal(run.counts.created + run.counts.updated, 0, "the second run writes nothing");
  }
  assertEpicLabels(h.fake);
  assert.deepEqual(h.fake.db.items.filter((item) => item.external_source !== "seos"), others);
  assert.ok(!h.fake.requests.some((r) => /work-item-types/.test(r.path) || r.body?.type_id), "no paid-plan call");
});

test("AC-001: a draft that repeats an epic under way is left out and reported", async (t) => {
  const h = await createPlaneHarness(t);
  await h.enroll(REPO);
  const live = await h.seedEpic({ title: "Epic: E1 — Stream controls", state: "approved" });
  const repeat = await h.seedEpic({ title: "epic: E1 —  Stream controls ", state: "draft" });
  const only = await h.seedEpic({ title: "Epic: E7 — Not started", state: "draft" });

  const { run } = await h.runEpicSync(REPO);
  assert.equal(run.status, "ok", JSON.stringify(run));
  assertEpicIdentities(h.fake.db.items, [live.epic, only.epic]);
  assert.equal(run.counts.skipped, 1);
  assert.equal(run.warnings.length, 1);
  assert.ok(run.warnings[0].startsWith(repeat.epic.id));
});

test("AC-001: epic sync never contacts Plane when the repo's GitHub identity cannot be read", async (t) => {
  const h = await createPlaneHarness(t, { ghToken: "ghp_not_accepted_by_github" });
  await h.enroll(REPO);
  await h.seedEpic({ title: "Unidentified repo", state: "approved" });
  const { run } = await h.runEpicSync(REPO);
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.equal(h.fake.requests.length, 0);
});

for (const includeBodies of [false, true]) {
  test(`AC-001: epic objective is ${includeBodies ? "" : "not "}sent to Plane with includeBodies ${includeBodies}`, async (t) => {
    const marker = "OBJECTIVE-MARKER-41c7";
    const h = await createPlaneHarness(t);
    await h.enroll(REPO, { includeBodies });
    const epic = await h.createEpic({ title: "Private objective", objective: `Plan ${marker}` });
    for (let i = 0; i < 2; i++) assert.equal((await h.runEpicSync(REPO)).run.status, "ok");
    const item = h.fake.itemsNamed("Private objective")[0];
    assert.ok(item.description_html.includes(epic.id));
    assert.equal(JSON.stringify(h.fake.requests).includes(marker), includeBodies);
  });
}

test(
  "AC-001: Plane and GitHub secrets never appear in logs, API responses or the run ledger",
  async (t) => {
    const fake = createFakePlane();
    const planeServer = await startFakePlaneHttpServer(t, fake);
    const server = await startM1Server(t, {
      env: {
        PLANE_API_KEY: PLANE_KEY,
        PLANE_WORKSPACE_SLUG: PLANE_WORKSPACE,
        PLANE_API_BASE_URL: planeServer.url,
        GITHUB_API_URL: planeServer.url,
        GITHUB_TOKEN: GH_TOKEN,
        SEOS_V2_PLANE_SYNC: "0",
      },
    });

    const created = await server.request("POST", "/v1/epics", {
      title: "Leaky failure epic",
      objective: "### M1\n- [ ] AC-001",
      repoFullName: REPO,
    });
    assert.equal(created.status, 201, created.text);
    const enrolled = await server.request("POST", "/v1/integrations/plane/repos", {
      repo: REPO,
      confirmExport: true,
    });
    assert.equal(enrolled.status, 200, enrolled.text);

    fake.failNext({
      match: (path) => path.endsWith("/work-items/upsert/"),
      status: 400,
      body: { detail: `upstream rejected key ${PLANE_KEY} and token ${GH_TOKEN}` },
    });

    const res = await server.request("POST", "/v1/integrations/plane/epics/sync", {
      repo: REPO,
    });
    let run = null;
    if (res.status === 202 && res.json.runId !== undefined) {
      run = await waitForServerRun(server, res.json.runId);
    }
    const statusRes = await server.request("GET", "/v1/integrations/plane");
    await sleep(50);

    const transcript = [
      res.text,
      JSON.stringify(run),
      statusRes.text,
      ...server.logs,
    ].join("\n");
    assert.ok(!transcript.includes(PLANE_KEY), "Plane key must never appear in logs or responses");
    assert.ok(!transcript.includes(GH_TOKEN), "GitHub token must never appear in logs or responses");
    assert.ok(
      transcript.includes("[redacted]"),
      "the echoed-secret failure should be reported with the redacted marker"
    );
  }
);
