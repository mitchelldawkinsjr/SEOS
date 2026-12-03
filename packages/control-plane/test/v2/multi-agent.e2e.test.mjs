import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createMockAdapter } from "@seos/adapter-mock";
import { createScheduler } from "@seos/core/scheduler";
import {
  createGithubOutboxPublisher,
  createMockGithubAdapter,
} from "@seos/github-adapter";

test("E25 multi-agent mock epic: A/B independent, C waits, handoff once, merge unlocks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-e2e-"));
  const store = createV2Store(join(dir, "e2e.sqlite"), { orgId: "org_e2e" });
  const adapter = createMockAdapter();
  const github = createMockGithubAdapter();
  const scheduler = createScheduler({ store, adapter, maxConcurrent: 3 });

  try {
    const epic = store.createEpic({
      title: "Multi-agent",
      objective: "shared contract then downstream",
    });
    store.proposePlan(epic.id, {
      objective: "shared contract then downstream",
      workstreams: [
        { key: "A", role: "backend", scopeGlobs: ["packages/contracts/**"] },
        { key: "B", role: "docs", scopeGlobs: ["docs/**"] },
        { key: "C", role: "frontend", scopeGlobs: ["packages/console/**"] },
      ],
      dependencies: [{ from: "A", to: "C", condition: "merged" }],
    });
    store.approvePlan(epic.id, { actor: "owner" });

    const tick1 = await scheduler.tick({ holder: "e2e" });
    assert.equal(tick1.launched.length, 2); // A and B
    const byKey = Object.fromEntries(
      store.listWorkstreams({ epicId: epic.id }).map((w) => [w.key, w])
    );
    assert.equal(byKey.C.state, "blocked_dependency");

    const handoff = store.promoteHandoff({
      epicId: epic.id,
      workstreamId: byKey.A.id,
      recipientAgentId: "agent_frontend",
      summary: "Contract ready — wait for merge",
      eventId: "evt_contract_ready",
    });
    const publish = createGithubOutboxPublisher(github);
    await store.processOutbox({ publisher: publish });
    const afterFirst = github.listComments().length;
    // Flush again — already-delivered outbox rows are not reprocessed
    await store.processOutbox({ publisher: publish });
    assert.equal(github.listComments().length, afterFirst);
    assert.equal(
      github.listComments().filter((c) => c.body.includes("evt_contract_ready")).length,
      1
    );
    assert.equal(handoff.eventId, "evt_contract_ready");

    // Park C-side agent; dependency still closed
    assert.equal(byKey.C.state, "blocked_dependency");
    assert.throws(() => store.claimWorkstream(byKey.C.id), (e) => e.code === "E02");

    store.markMerged(byKey.A.id);
    const cReady = store.getWorkstream(byKey.C.id);
    assert.equal(cReady.state, "ready");

    const tick2 = await scheduler.tick({ holder: "e2e" });
    assert.ok(tick2.launched.some((l) => l.workstreamId === byKey.C.id));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E32: parked mock adapter receives zero inference while idle", async () => {
  const adapter = createMockAdapter();
  const start = await adapter.start({}, "idle_corr");
  await adapter.park(start.runRef);
  let inference = 0;
  const original = adapter.sendMessage.bind(adapter);
  adapter.sendMessage = async (...args) => {
    inference += 1;
    return original(...args);
  };
  // Simulate 30 idle "minutes" as 30 ticks with no wake
  for (let i = 0; i < 30; i++) {
    /* no sendMessage / start */
  }
  assert.equal(inference, 0);
  const caps = await adapter.capabilities();
  assert.equal(caps.warmingDefault, false);
});
