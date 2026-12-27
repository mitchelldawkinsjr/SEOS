import assert from "node:assert/strict";
import { test } from "node:test";
import { startControlPlane } from "../helpers/control-plane.mjs";
import { seedEpicRows } from "../helpers/builders.mjs";
import { loadEpicRows } from "../../src/ws2-one/epic-rows.js";

test("WS2 one row: live control-plane loader returns one accurate row per epic", async (t) => {
  const control = await startControlPlane({ env: { SEOS_V2_ENABLED: "1" } });
  t.after(() => control.stop());
  const fixtures = await seedEpicRows(control);

  const rows = await loadEpicRows({
    config: { apiUrl: control.baseUrl, token: control.token },
  });

  assert.equal(rows.length, fixtures.length, "every active epic appears exactly once");
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, "no epic is duplicated");

  const liveWorkstreams = await control.request("/v1/workstreams");
  assert.equal(liveWorkstreams.status, 200);
  for (const fixture of fixtures) {
    const matching = rows.filter((row) => row.id === fixture.id);
    assert.equal(matching.length, 1, `${fixture.title} must appear once`);
    const row = matching[0];
    assert.equal(row.title, fixture.title);
    assert.equal(row.repo, fixture.repo);
    assert.equal(row.workspaceHref, `/epics/${fixture.id}`);
    assert.equal(row.currentMilestone?.id, fixture.milestone);
    assert.match(row.milestoneLabel, new RegExp(`\\b${fixture.milestone}\\b`));

    const expectedCounts = {};
    for (const stream of liveWorkstreams.body.workstreams.filter(
      (item) => item.epicId === fixture.id,
    )) {
      const state = stream.state ?? stream.status;
      expectedCounts[state] = (expectedCounts[state] ?? 0) + 1;
    }
    assert.deepEqual(row.streamCounts, expectedCounts, "counts match the workstream API");
    assert.deepEqual(row.streamCounts, fixture.counts);

    const attentionText = row.attention.map((item) => item.text).join(" ");
    assert.match(attentionText, fixture.ownerAttention, "row says what waits on the owner");
  }
});

test("WS2 one row: live control-plane refuses an invalid token before reading other APIs", async (t) => {
  const control = await startControlPlane({ env: { SEOS_V2_ENABLED: "1" } });
  t.after(() => control.stop());
  await control.createEpic({ title: "Private epic", objective: "must not leak" });

  const calls = [];
  await assert.rejects(
    () =>
      loadEpicRows({
        config: { apiUrl: control.baseUrl, token: "not-the-control-plane-token" },
        fetchImpl: (url, init) => {
          calls.push(new URL(url).pathname);
          return fetch(url, init);
        },
      }),
    (error) => error.status === 401,
  );
  assert.deepEqual(calls, ["/v1/epics-summary"]);
});

test("WS2 one row: a non-404 summary failure is surfaced instead of silently falling back", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(new URL(url).pathname);
    return {
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ error: "db unavailable" }),
    };
  };
  await assert.rejects(
    () =>
      loadEpicRows({
        config: { apiUrl: "http://127.0.0.1:1", token: "token" },
        fetchImpl,
      }),
    /db unavailable/,
  );
  assert.deepEqual(calls, ["/v1/epics-summary"]);
});
