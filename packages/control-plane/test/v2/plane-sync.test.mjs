import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createPlaneIntegration } from "../../src/v2/plane-sync.mjs";
import { PLANE_KEY, GH_TOKEN, json, fakePlane, fakeGithub } from "../../../plane-sync/test/fakes.mjs";

const ENV = { PLANE_API_KEY: PLANE_KEY, PLANE_WORKSPACE_SLUG: "acme", GITHUB_TOKEN: GH_TOKEN };

function setup({ env = ENV, fetch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seos-plane-"));
  const store = createV2Store(join(dir, "v2.sqlite"));
  const p = fakePlane();
  const g = fakeGithub();
  const both = fetch || ((url, init) => (url.startsWith("https://api.github.com") ? g.fetch(url, init) : p.fetch(url, init)));
  let clock = new Date("2026-12-11T10:00:00Z");
  const plane = createPlaneIntegration({ store, env, fetch: both, log: { error() {} }, now: () => clock });
  const call = async (method, pathname, body) => {
    let out;
    const send = (_res, status, data) => (out = { status, data });
    const r = await plane.handle({ method, url: pathname }, null, { pathname: pathname.replace(/\?.*/, ""), send, readBody: async () => body });
    return r === null ? null : out;
  };
  const tick = (min) => (clock = new Date(clock.getTime() + min * 60_000));
  return { store, plane, p, g, call, tick, env, cleanup: () => (store.db.close(), rmSync(dir, { recursive: true, force: true })) };
}

const waitRuns = async (plane) => {
  for (let i = 0; i < 100 && plane.status().runs.some((r) => r.status === "running"); i++) await new Promise((r) => setTimeout(r, 5));
};

test("unconfigured server reports it and refuses runs; other paths fall through", async () => {
  const t = setup({ env: {} });
  assert.equal((await t.call("GET", "/v1/integrations/plane")).data.configured, false);
  assert.equal((await t.call("POST", "/v1/integrations/plane/test", {})).status, 409);
  assert.equal(await t.call("GET", "/v1/epics"), null);
  t.cleanup();
});

test("enroll needs explicit export consent; preview writes nothing; sync runs in background into the ledger", async () => {
  const t = setup();
  assert.equal((await t.call("POST", "/v1/integrations/plane/repos", { repo: "me/family-hub" })).status, 400);
  assert.equal((await t.call("POST", "/v1/integrations/plane/repos", { repo: "../x" , confirmExport: true })).status, 400);
  assert.equal((await t.call("POST", "/v1/integrations/plane/repos", { repo: "me/family-hub", confirmExport: true })).status, 200);

  const prev = await t.call("POST", "/v1/integrations/plane/preview", { repo: "me/family-hub" });
  assert.equal(prev.status, 200);
  assert.equal(prev.data.targetVisibility, "private");
  assert.equal(t.p.writes.length, 0);

  const disc = await t.call("GET", "/v1/integrations/plane/discover?owner=me");
  assert.deepEqual(disc.data.repos.filter((r) => r.enrolled).map((r) => r.repo), ["me/family-hub"]);

  const started = await t.call("POST", "/v1/integrations/plane/sync", { repo: "me/family-hub" });
  assert.equal(started.status, 202);
  // Same repo while running → refused by the durable lock.
  assert.equal((await t.call("POST", "/v1/integrations/plane/sync", { repo: "me/family-hub" })).status, 409);
  await waitRuns(t.plane);
  const s = t.plane.status();
  assert.equal(s.repos[0].lastRun.status, "ok");
  assert.equal(s.repos[0].lastRun.counts.created, 9);
  assert.ok(s.repos[0].lastSuccessAt);
  assert.match(s.repos[0].url, /app\.plane\.so\/acme\/projects/);

  await t.call("POST", "/v1/integrations/plane/sync", { repo: "me/family-hub" });
  await waitRuns(t.plane);
  assert.equal(t.plane.status().runs[0].counts.unchanged, 9);
  assert.equal(t.p.db.projects.length, 1);
  t.cleanup();
});

test("schedule is off by default; when on it respects cadence and pause; restart releases a stuck lock", async () => {
  const t = setup();
  await t.call("POST", "/v1/integrations/plane/repos", { repo: "me/family-hub", confirmExport: true });
  assert.equal(t.plane.status().schedule.enabled, false);
  assert.deepEqual((await t.plane.tick()).ran, []);

  assert.equal((await t.call("POST", "/v1/integrations/plane/schedule", { enabled: true, intervalMin: 2 })).status, 400);
  await t.call("POST", "/v1/integrations/plane/schedule", { enabled: true, intervalMin: 15 });
  assert.equal((await t.plane.tick()).ran[0].status, "ok");
  t.tick(5);
  assert.deepEqual((await t.plane.tick()).ran, [], "not due yet");
  t.tick(11);
  await t.call("POST", "/v1/integrations/plane/pause", { repo: "me/family-hub", paused: true });
  assert.deepEqual((await t.plane.tick()).ran, [], "paused repo skipped");
  assert.equal(t.p.db.projects.length, 1, "pause keeps imported data");

  // Kill switch overrides the stored setting.
  const off = createPlaneIntegration({ store: t.store, env: { ...ENV, SEOS_V2_PLANE_SYNC: "0" } });
  assert.equal(off.status().schedule.enabled, false);

  t.store.db.prepare("INSERT INTO plane_runs(repo, trigger, status, started_at) VALUES('me/family-hub','manual','running','x')").run();
  createPlaneIntegration({ store: t.store, env: ENV });
  assert.equal(t.store.db.prepare("SELECT COUNT(*) n FROM plane_runs WHERE status='running'").get().n, 0);
  t.cleanup();
});

test("epics have their own schedule: it follows SEOS changes, copies nothing twice and never imports issues", async () => {
  const t = setup();
  const repo = "me/family-hub";
  const schedule = (body) => t.call("POST", "/v1/integrations/plane/schedule", body);
  await t.call("POST", "/v1/integrations/plane/repos", { repo, confirmExport: true });
  const epic = t.store.createEpic({ title: "E1", objective: "x", repoFullName: repo });

  assert.equal((await schedule({ kind: "other", enabled: true })).status, 400);
  assert.equal(t.plane.status().epicSchedule.enabled, false, "off by default");
  assert.equal((await schedule({ kind: "epics", enabled: true, intervalMin: 15 })).data.schedule.enabled, false, "the issue schedule stays off");

  const [first, ...rest] = (await t.plane.tick()).ran;
  assert.deepEqual([first.kind, first.trigger, first.status, rest.length], ["epics", "scheduled", "ok", 0], JSON.stringify(first));
  assert.deepEqual(t.p.db.items.map((i) => i.external_source), ["seos"], "no GitHub issue was imported");
  t.tick(5);
  assert.deepEqual((await t.plane.tick()).ran, [], "not due yet");

  t.tick(11);
  const writes = t.p.writes.length;
  assert.equal((await t.plane.tick()).ran[0].status, "ok");
  assert.equal(t.p.writes.length, writes, "nothing changed, so nothing is written");

  t.store.db.prepare("UPDATE epics SET title = 'E1 renamed' WHERE id = ?").run(epic.id);
  t.tick(15);
  await t.plane.tick();
  assert.deepEqual(t.p.db.items.map((i) => i.name), ["E1 renamed"], "the change arrives without a copy");

  await t.call("POST", "/v1/integrations/plane/sync", { repo });
  await waitRuns(t.plane);
  assert.deepEqual([t.plane.status().runs[0].kind, t.plane.status().runs[0].trigger], ["issues", "manual"]);

  await t.call("POST", "/v1/integrations/plane/pause", { repo, paused: true });
  t.tick(15);
  assert.deepEqual((await t.plane.tick()).ran, [], "paused repo skipped");
  t.cleanup();
});

test("upstream 401 becomes 502 (console keeps its token) and secrets are redacted", async () => {
  const t = setup({ fetch: async () => json({ detail: `bad key ${PLANE_KEY}` }, 401) });
  const r = await t.call("POST", "/v1/integrations/plane/test", {});
  assert.equal(r.status, 502);
  assert.ok(!r.data.error.includes(PLANE_KEY) && !r.data.error.includes(GH_TOKEN));
  t.cleanup();
});
