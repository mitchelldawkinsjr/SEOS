import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Router } from "../../src/v2/routes.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";

const BODY = "Intro\n\n### M1 — Build\n\n- [ ] Schema in packages/api/src/schema.mjs\n\n### M2 — Ship\n\n- [ ] Deploy in packages/api/src/deploy.mjs\n";

async function call(router, method, pathname, body = {}, headers = {}) {
  let out = null;
  await router.handle({ method, headers }, {}, {
    pathname,
    readBody: async () => body,
    send: (_res, status, json) => {
      out = { status, json };
      return true;
    },
  });
  return out;
}

function setup({ steward = "agent:steward" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seos-agent-approve-"));
  const prev = process.env.SEOS_V2_STEWARD_ACTORS;
  process.env.SEOS_V2_STEWARD_ACTORS = steward;
  const github = createMockGithubAdapter();
  const writes = [];
  const update = github.updateIssueBody.bind(github);
  github.updateIssueBody = async (args) => {
    writes.push(args);
    github.setIssue(args.githubIssueRef, { title: "Epic", body: args.body });
    return update(args);
  };
  const router = createV2Router({ dataDir: dir, github });
  const epic = router.store.createEpic({ title: "Epic", objective: BODY, repoFullName: "o/r", githubIssueRef: "o/r#1" });
  github.setIssue("o/r#1", { title: "Epic", body: BODY });
  return {
    router,
    store: router.store,
    epic,
    github,
    writes,
    cleanup: () => {
      if (prev === undefined) delete process.env.SEOS_V2_STEWARD_ACTORS;
      else process.env.SEOS_V2_STEWARD_ACTORS = prev;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const plan = {
  objective: "build",
  workstreams: [{ key: "A", role: "implementer", tier: "standard", scopeGlobs: ["packages/api/**"] }],
  dependencies: [],
};

test("a steward approves in the owner's name only with the switch on and the exact digest", async () => {
  const { router, store, epic, cleanup } = setup();
  try {
    const proposed = store.proposePlan(epic.id, plan);
    const digest = proposed.plans[0].digest;
    const approve = (body) => call(router, "POST", `/v1/epics/${epic.id}/approve`, body);

    // Agents acting as themselves are still refused.
    assert.equal((await approve({ actor: "agent:steward", digest })).json.code, "E08");
    // In the owner's name, but the switch is off.
    let r = await approve({ actor: "agent:steward", onBehalfOf: "owner", digest });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /Agent approvals are off/);

    // An agent can't turn the switch on for itself.
    assert.throws(() => store.setSetting("agentApprovals", true, { actor: "agent:steward" }), (e) => e.status === 403);
    store.setSetting("agentApprovals", true, { actor: "owner", env: {} });

    // Not a configured steward.
    assert.equal((await approve({ actor: "agent:other", onBehalfOf: "owner", digest })).json.code, "E08");
    // No digest, or a stale one.
    assert.equal((await approve({ actor: "agent:steward", onBehalfOf: "owner" })).json.code, "E_DIGEST");
    assert.equal((await approve({ actor: "agent:steward", onBehalfOf: "owner", digest: "0".repeat(64) })).status, 409);

    r = await approve({ actor: "agent:steward", onBehalfOf: "owner", digest, reason: "Mitchell said yes" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const approved = store.getEpic(epic.id).plans.find((p) => p.approved);
    assert.equal(approved.approvedBy || approved.approved_by, "owner via MCP (agent:steward)");
    const ev = store.getTimeline(epic.id).find((e) => e.type === "decision_approved");
    assert.equal(ev.payload.actor, "owner via MCP (agent:steward)");
    assert.equal(ev.payload.agent, "agent:steward");
    assert.equal(ev.payload.reason, "Mitchell said yes");
  } finally {
    cleanup();
  }
});

test("the owner edits milestones; the change goes to the GitHub issue and the next pick seeds the plan", async () => {
  const { router, store, epic, writes, cleanup } = setup();
  try {
    const ms = (await call(router, "GET", `/v1/epics/${epic.id}/milestones`)).json;
    assert.deepEqual(ms.milestones.map((m) => m.id), ["M1", "M2"]);
    const edit = (body) => call(router, "POST", `/v1/epics/${epic.id}/milestones`, body);

    // Preview saves nothing.
    const dry = await edit({ dryRun: true, changes: [{ op: "add", title: "Grow", bullets: ["Pilot in packages/api/src/pilot.mjs"] }] });
    assert.equal(dry.status, 200, JSON.stringify(dry.json));
    assert.deepEqual(dry.json.after.map((m) => m.id), ["M1", "M2", "M3"]);
    assert.equal(writes.length, 0);
    assert.equal(store.getEpic(epic.id).objective, BODY);

    const r = await edit({
      expectedDigest: ms.digest,
      changes: [
        { op: "add", title: "Grow", bullets: ["Pilot in packages/api/src/pilot.mjs"] },
        { op: "move", id: "M3", before: "M1" },
        { op: "rename", id: "M1", title: "Build the base" },
      ],
      next: "M3",
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.issueUpdated, true);
    assert.equal(writes.length, 1);
    assert.deepEqual(r.json.milestones.map((m) => [m.id, m.title]), [["M3", "Grow"], ["M1", "Build the base"], ["M2", "Ship"]]);
    assert.equal(r.json.nextPicked, "M3");
    assert.equal(store.getEpic(epic.id).objective, writes[0].body);
    assert.ok(store.getTimeline(epic.id).some((e) => e.type === "milestones_edited" && e.payload.actor === "owner"));

    // The old digest no longer matches.
    assert.equal((await edit({ expectedDigest: ms.digest, changes: [{ op: "rename", id: "M2", title: "x" }] })).status, 409);

    // The next plan is seeded from the picked milestone, and the pick clears once approved.
    const planned = await call(router, "POST", `/v1/epics/${epic.id}/plan`, {});
    assert.equal(planned.status, 200, JSON.stringify(planned.json));
    assert.equal(planned.json.milestone, "M3");
    // Picking a milestone behind an unfinished one is refused with how to fix it.
    const behind = await edit({ next: "M2" });
    assert.equal(behind.status, 409);
    assert.match(behind.json.error, /move M2 ahead/);
    store.approvePlan(epic.id, { actor: "owner" });
    assert.equal(store.getNextMilestone(epic.id), null);
  } finally {
    cleanup();
  }
});

test("a steward changes milestones in the owner's name only with the switch on and a pinned digest", async () => {
  const { router, store, epic, cleanup } = setup();
  try {
    const { digest } = (await call(router, "GET", `/v1/epics/${epic.id}/milestones`)).json;
    const edit = (body) => call(router, "POST", `/v1/epics/${epic.id}/milestones`, body);
    const change = { changes: [{ op: "rename", id: "M2", title: "Ship it" }] };

    assert.equal((await edit({ actor: "agent:steward", ...change, expectedDigest: digest })).json.code, "E08");
    assert.equal((await edit({ actor: "agent:steward", onBehalfOf: "owner", ...change, expectedDigest: digest })).status, 403);
    store.setSetting("agentApprovals", true, { actor: "owner", env: {} });
    assert.equal((await edit({ actor: "agent:steward", onBehalfOf: "owner", ...change })).json.code, "E_DIGEST");

    const r = await edit({ actor: "agent:steward", onBehalfOf: "owner", ...change, expectedDigest: digest, reason: "asked in chat" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.recordedBy, "owner via MCP (agent:steward)");
    const ev = store.getTimeline(epic.id).find((e) => e.type === "milestones_edited");
    assert.equal(ev.payload.actor, "owner via MCP (agent:steward)");
    assert.equal(ev.payload.reason, "asked in chat");
  } finally {
    cleanup();
  }
});

test("started milestones keep their checklist and place", async () => {
  const { router, store, epic, cleanup } = setup();
  try {
    const planned = await call(router, "POST", `/v1/epics/${epic.id}/plan`, { milestone: "M1" });
    assert.equal(planned.status, 200, JSON.stringify(planned.json));
    store.approvePlan(epic.id, { actor: "owner" });
    const edit = (body) => call(router, "POST", `/v1/epics/${epic.id}/milestones`, body);
    assert.equal((await edit({ changes: [{ op: "setBullets", id: "M1", bullets: ["New"] }] })).status, 409);
    const ahead = await edit({ changes: [{ op: "move", id: "M2", before: "M1" }] });
    assert.equal(ahead.status, 409);
    assert.match(ahead.json.error, /can't move ahead of M1/);
    assert.equal((await edit({ changes: [{ op: "move", id: "M1", after: "M2" }] })).status, 409);
    // Next to a started milestone is fine, as long as it stays behind it.
    assert.equal((await edit({ changes: [{ op: "add", title: "Grow" }] })).status, 200);
    const beside = await edit({ changes: [{ op: "move", id: "M3", after: "M1" }] });
    assert.equal(beside.status, 200, JSON.stringify(beside.json));
    assert.deepEqual(beside.json.milestones.map((m) => m.id), ["M1", "M3", "M2"]);
    assert.equal((await edit({ changes: [{ op: "add", title: "Early", after: "M0" }] })).status, 400);
    assert.equal((await edit({ changes: [{ op: "rename", id: "M1", title: "Build v1" }] })).status, 200);
    assert.equal((await edit({ changes: [{ op: "launch", id: "M1" }] })).status, 400);
  } finally {
    cleanup();
  }
});
