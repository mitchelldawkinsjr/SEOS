import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildEpicRows,
  countWorkstreamsByState,
  describeNeedsYouItem,
  formatMilestone,
  loadEpicRows,
  pickCurrentMilestone,
  stateEntries,
} from "../../src/ws2-one/epic-rows.js";

test("WS2 one row: milestone HTTP 500 leaves the current milestone unavailable", async () => {
  const [row] = await loadEpicRows({
    epics: [{ id: "alpha", objective: "### M1 — Done\n- [x] Ship\n### M2 — Open\n- [ ] Review" }],
    fetchImpl: async (url) => url.endsWith("/milestones")
      ? new Response(null, { status: 500 })
      : new Response("[]"),
  });
  assert.equal(row.milestoneLabel, "Unavailable");
  assert.equal(row.currentMilestone, null);
});

test("WS2 one row: counts match stream states and ignore other epics", () => {
  const workstreams = [
    { id: "ws-1", epicId: "epic-a", state: "waiting_human" },
    { id: "ws-2", epicId: "epic-a", state: "blocked_dependency" },
    { id: "ws-3", epicId: "epic-a", state: "blocked_dependency" },
    { id: "ws-4", epicId: "epic-b", state: "awaiting_approval" },
  ];
  assert.deepEqual(countWorkstreamsByState(workstreams), {
    waiting_human: 1,
    blocked_dependency: 2,
    awaiting_approval: 1,
  });
  assert.deepEqual(stateEntries({ waiting_human: 1, blocked_dependency: 2 }), [
    { state: "waiting_human", count: 1 },
    { state: "blocked_dependency", count: 2 },
  ]);
});

test("WS2 one row: current milestone prefers running, draft, next open, then last", () => {
  assert.deepEqual(
    pickCurrentMilestone([
      { id: "M0", title: "Scaffold", status: "done" },
      { id: "M1", title: "Release", status: "running" },
      { id: "M2", title: "Later", status: "not_started" },
    ]),
    { id: "M1", title: "Release", status: "running" },
  );
  assert.deepEqual(
    pickCurrentMilestone([
      { id: "M0", title: "Scaffold", status: "done" },
      { id: "M1", title: "Release", status: "draft" },
    ]),
    { id: "M1", title: "Release", status: "draft" },
  );
  assert.deepEqual(
    pickCurrentMilestone([
      { id: "M0", title: "Scaffold", status: "done" },
      { id: "M1", title: "Release", status: "not_started", next: true },
    ]),
    { id: "M1", title: "Release", status: "not_started" },
  );
  assert.deepEqual(
    pickCurrentMilestone([
      { id: "M0", title: "Scaffold", status: "done" },
      { id: "M1", title: "Release", status: "done" },
    ]),
    { id: "M1", title: "Release", status: "done" },
  );
  assert.equal(pickCurrentMilestone([]), null);
  assert.equal(formatMilestone(null), "");
  assert.equal(formatMilestone({ id: "M1", title: "Release" }), "M1 — Release");
});

test("WS2 one row: owner attention labels plan approval and paused streams", () => {
  assert.deepEqual(
    describeNeedsYouItem({
      id: "plan:epic-a",
      kind: "plan",
      epicId: "epic-a",
      epicTitle: "Epic A",
      title: "Epic A",
    }),
    {
      id: "plan:epic-a",
      kind: "plan",
      label: "plan approval",
      detail: "awaiting approval",
      text: "plan approval — awaiting approval",
    },
  );
  const paused = describeNeedsYouItem({
    id: "ws:ws-1",
    kind: "paused",
    epicId: "epic-a",
    epicTitle: "Epic A",
    title: "First task",
    summary: "Owner must confirm release",
  });
  assert.equal(paused.label, "paused");
  assert.equal(paused.text, "paused — Owner must confirm release");
});

test("WS2 one row: duplicate epic ids collapse and each row links its workspace", () => {
  const rows = buildEpicRows({
    epics: [
      {
        id: "epic-a",
        title: "Epic Alpha",
        repo: "fixture/alpha",
        state: "active",
      },
      {
        id: "epic-a",
        title: "Epic Alpha duplicate",
        repo: "fixture/alpha",
        state: "active",
      },
      { id: "epic-b", title: "Epic Beta", repo: "fixture/beta", state: "awaiting_approval" },
    ],
    workstreams: [
      { id: "ws-1", epicId: "epic-a", state: "waiting_human" },
      { id: "ws-2", epicId: "epic-a", state: "blocked_dependency" },
      { id: "ws-3", epicId: "epic-b", state: "awaiting_approval" },
    ],
    needsYou: {
      items: [
        {
          id: "ws:ws-1",
          kind: "paused",
          epicId: "epic-a",
          epicTitle: "Epic Alpha",
          summary: "Owner must confirm release",
        },
        { id: "plan:epic-b", kind: "plan", epicId: "epic-b", epicTitle: "Epic Beta" },
      ],
    },
    milestonesByEpic: {
      "epic-a": [{ id: "M1", title: "Release", status: "running" }],
      "epic-b": [{ id: "M2", title: "Release", status: "draft" }],
    },
  });

  assert.equal(rows.length, 2, "every epic appears once");
  assert.deepEqual(
    rows.map((row) => row.id),
    ["epic-a", "epic-b"],
  );
  const [alpha, beta] = rows;
  assert.equal(alpha.title, "Epic Alpha");
  assert.equal(alpha.repo, "fixture/alpha");
  assert.equal(alpha.workspaceHref, "/epics/epic-a");
  assert.equal(alpha.milestoneLabel, "M1 — Release");
  assert.deepEqual(alpha.streamCounts, { waiting_human: 1, blocked_dependency: 1 });
  assert.deepEqual(alpha.attention.map((item) => item.text), [
    "paused — Owner must confirm release",
  ]);

  assert.equal(beta.workspaceHref, "/epics/epic-b");
  assert.equal(beta.milestoneLabel, "M2 — Release");
  assert.deepEqual(beta.streamCounts, { awaiting_approval: 1 });
  assert.deepEqual(beta.attention.map((item) => item.text), ["plan approval — awaiting approval"]);
});
