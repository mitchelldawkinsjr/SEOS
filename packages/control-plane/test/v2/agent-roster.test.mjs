import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

test("agent roster shows each worker with the run it holds, or idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-roster-"));
  const store = createV2Store(join(dir, "r.sqlite"), { orgId: "org_roster" });
  try {
    const epic = store.createEpic({ title: "R", objective: "r" });
    store.proposePlan(epic.id, { objective: "r", workstreams: [{ key: "M", title: "Templates", role: "implementer", scopeGlobs: ["a/**"] }], dependencies: [] });
    store.approvePlan(epic.id, { actor: "owner" });
    store.upsertWorkerHeartbeat({ id: "mac-host-1", busy: false, meta: { v2: true, hostname: "host", runtime: "opencode" } });
    store.upsertWorkerHeartbeat({ id: "mac-host-2", busy: false, meta: { v2: true, hostname: "host", runtime: "opencode" } });
    store.upsertWorkerHeartbeat({ id: "legacy", busy: false, meta: { v2: false } });
    await createScheduler({ store, adapter: createMockAdapter(), execution: "remote" }).tick({ holder: "t" });
    store.claimRemoteLaunch("mac-host-1");

    const roster = store.agentRoster();
    assert.deepEqual(roster.map((a) => a.id).sort(), ["mac-host-1", "mac-host-2"], "v2 workers only");
    const busy = roster.find((a) => a.id === "mac-host-1");
    assert.equal(busy.status, "running");
    assert.equal(busy.displayName, "host-1");
    assert.match(busy.currentAssignment, /^M — /);
    assert.equal(busy.epicId, epic.id);
    assert.ok(busy.since);
    const idle = roster.find((a) => a.id === "mac-host-2");
    assert.deepEqual([idle.status, idle.currentAssignment, idle.modelAlias], ["idle", null, null]);

    store.upsertWorkerHeartbeat({
      id: "mac-host-3",
      busy: false,
      meta: { v2: true, hostname: "host", runtime: "opencode" },
    });
    store.upsertWorkerHeartbeat({
      id: "mac-host-3",
      busy: false,
      meta: { hostname: "host" },
      mergeMeta: true,
    });
    assert.equal(store.agentRoster().some((a) => a.id === "mac-host-3"), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
