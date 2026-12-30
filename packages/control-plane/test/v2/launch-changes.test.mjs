import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { cleanChanges, launchChangesView } from "../../src/v2/launch-changes.mjs";

function withLaunch({ role = "implementer", worker = "mac-1", intent = {} } = {}, run) {
  const dir = mkdtempSync(join(tmpdir(), "seos-changes-"));
  const store = createV2Store(join(dir, "db.sqlite"), { orgId: "org_changes" });
  try {
    const epic = store.createEpic({ title: "Changes", objective: "changes" });
    store.proposePlan(epic.id, {
      objective: "changes",
      workstreams: [{ key: "S", role: "implementer", scopeGlobs: ["docs/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    const at = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO remote_launches(id, workstream_id, epic_id, correlation_id, state, intent_json, claimed_by, claimed_at, created_at, updated_at)
         VALUES ('rl_1', ?, ?, 'corr_1', 'claimed', ?, ?, ?, ?, ?)`
      )
      .run(ws.id, epic.id, JSON.stringify({ role, repo: "acme/shop", branch: "seos/S-1", ...intent }), worker, at, at, at);
    return run(store, ws);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const file = (path, over = {}) => ({ path, status: "modified", added: 2, removed: 1, patch: `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-a\n+b`, ...over });

test("a newer diff replaces the last one, and the transcript poll carries only its counts", () => {
  withLaunch({}, (store) => {
    assert.equal(launchChangesView(store, "rl_1").changes, null, "an older worker sends none");
    assert.equal(store.listRemoteLaunchStream("rl_1").changes, null);
    store.saveRemoteLaunchChanges("rl_1", cleanChanges({ base: "main", files: [file("a.ts")] }), { workerId: "mac-1" });
    const saved = store.saveRemoteLaunchChanges("rl_1", cleanChanges({ base: "main", files: [file("a.ts"), file("b.ts")] }), { workerId: "mac-1" });
    assert.equal(saved.rev, 2);
    const view = launchChangesView(store, "rl_1");
    assert.deepEqual(view.changes.files.map((f) => f.path), ["a.ts", "b.ts"]);
    assert.equal(view.source, "worker");
    const { files, added, removed, rev } = store.listRemoteLaunchStream("rl_1").changes;
    assert.deepEqual({ files, added, removed, rev }, { files: 2, added: 4, removed: 2, rev: 2 });
  });
});

test("only the worker that holds the launch may write its changes", () => {
  withLaunch({}, (store) => {
    assert.throws(() => store.saveRemoteLaunchChanges("rl_1", cleanChanges({}), { workerId: "mac-2" }), /held by/);
    assert.throws(() => store.saveRemoteLaunchChanges("rl_none", cleanChanges({}), { workerId: "mac-1" }), /not found/);
    assert.throws(() => launchChangesView(store, "rl_none"), /not found/);
  });
});

test("a payload past the limits keeps the files that fit and counts the rest", () => {
  const big = "x".repeat(250_000);
  const c = cleanChanges({ files: [file("a", { patch: big }), file("b", { patch: big }), file("c", { patch: big })], moreFiles: 4, totals: { files: 7, added: 90, removed: 3 } });
  assert.deepEqual(c.files.map((f) => f.path), ["a", "b"]);
  assert.equal(c.moreFiles, 5);
  assert.deepEqual(c.totals, { files: 7, added: 90, removed: 3 });
  assert.deepEqual(cleanChanges("nonsense").files, []);
  assert.equal(cleanChanges({ files: [file("a", { status: "<b>", added: -4 })] }).files[0].status, "modified");
});

test("a cloud launch points at GitHub, and a reviewer says it changes nothing", () => {
  withLaunch({ worker: "cloud-claude-code-1" }, (store, ws) => {
    const view = launchChangesView(store, "rl_1");
    assert.equal(view.source, "cloud");
    assert.deepEqual(view.link, { kind: "branch", url: "https://github.com/acme/shop/compare/main...seos/S-1" });
    store.db.prepare("UPDATE workstreams SET pr_ref = ? WHERE id = ?").run("https://github.com/acme/shop/pull/12", ws.id);
    assert.deepEqual(launchChangesView(store, "rl_1").link, { kind: "pull_request", url: "https://github.com/acme/shop/pull/12/files" });
  });
  withLaunch({ worker: "cloud-x", intent: { repo: "javascript:alert(1)" } }, (store) => assert.equal(launchChangesView(store, "rl_1").link, undefined));
  withLaunch({ role: "reviewer" }, (store) => assert.equal(launchChangesView(store, "rl_1").source, "reviewer"));
});

test("a transcript diff keeps its length, other lines keep the 2,000 character cap", () => {
  withLaunch({}, (store) => {
    store.appendRemoteLaunchStream("rl_1", [{ kind: "diff", text: "d".repeat(30_000) }, { kind: "out.full", text: "o".repeat(30_000) }], { workerId: "mac-1" });
    assert.deepEqual(store.listRemoteLaunchStream("rl_1").events.map((e) => e.text.length), [20_000, 2000]);
  });
});
