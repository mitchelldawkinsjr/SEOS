import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seos-settings-"));
  const path = join(dir, "settings.sqlite");
  const store = createV2Store(path, { orgId: "org_settings" });
  return { store, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const row = (store, key, env) => store.getSettings({ env }).settings.find((r) => r.key === key);

test("owner can change the stream cap; the scheduler reads it; default stays 3", () => {
  const { store, cleanup } = setup();
  try {
    assert.equal(store.maxConcurrentWorkstreams(), store.policy?.maxConcurrentWorkstreams || 3);
    const env = {};
    assert.equal(row(store, "maxConcurrentWorkstreams", env).editable, true);
    store.setSetting("maxConcurrentWorkstreams", 4, { actor: "owner", env });
    assert.equal(store.maxConcurrentWorkstreams(), 4);
    const r = row(store, "maxConcurrentWorkstreams", env);
    assert.equal(r.value, 4);
    assert.equal(r.source, "owner");
    assert.equal(r.changedBy, "owner");
    assert.throws(() => store.setSetting("maxConcurrentWorkstreams", 0, { env }), /1 to 10/);
    assert.throws(() => store.setSetting("maxConcurrentWorkstreams", 2.5, { env }), /whole number/);
    store.setSetting("maxConcurrentWorkstreams", null, { env });
    assert.equal(store.maxConcurrentWorkstreams(), store.policy?.maxConcurrentWorkstreams || 3);
  } finally {
    cleanup();
  }
});

test("env-backed settings apply at once, survive a restart, and reset to the deployed value", () => {
  const { store, path, cleanup } = setup();
  try {
    const env = { SEOS_V2_CODEX_FALLBACK: "opencode" };
    store.setSetting("codexFallback", "claude", { env });
    assert.equal(env.SEOS_V2_CODEX_FALLBACK, "claude");
    store.setSetting("milestoneAutoApprove", true, { env });
    assert.equal(env.SEOS_V2_MILESTONE_AUTO_APPROVE, "1");
    store.setSetting("reviewerFallback", "off", { env });
    assert.equal("SEOS_V2_REVIEWER_FALLBACK" in env, false);

    // A fresh process: the deployed env, then the owner's saved changes on top.
    const store2 = createV2Store(path, { orgId: "org_settings" });
    const env2 = { SEOS_V2_CODEX_FALLBACK: "opencode" };
    assert.deepEqual(store2.applySettingOverrides(env2).sort(), ["codexFallback", "milestoneAutoApprove", "reviewerFallback"]);
    assert.equal(env2.SEOS_V2_CODEX_FALLBACK, "claude");
    assert.equal(row(store2, "codexFallback", env2).source, "owner");

    store2.setSetting("codexFallback", null, { env: env2 });
    assert.equal(env2.SEOS_V2_CODEX_FALLBACK, "opencode");
    assert.throws(() => store2.setSetting("codexFallback", "gpt", { env: env2 }), /one of off, claude, opencode/);
    assert.throws(() => store2.setSetting("milestoneAutoApprove", "yes", { env: env2 }), /true or false/);
  } finally {
    cleanup();
  }
});

test("only the owner changes settings, and spend settings stay read-only", () => {
  const { store, cleanup } = setup();
  try {
    const env = {};
    assert.throws(() => store.setSetting("maxConcurrentWorkstreams", 5, { actor: "agent:planner", env }), (e) => e.status === 403);
    assert.throws(() => store.setSetting("monthlyMeteredCapUsd", 999, { env }), /can't be changed here/);
    assert.throws(() => store.setSetting("autoMerge", true, { env }), /own switch/);
    assert.equal(row(store, "monthlyMeteredCapUsd", env).editable, false);
    assert.equal(store.maxConcurrentWorkstreams(), store.policy?.maxConcurrentWorkstreams || 3);
  } finally {
    cleanup();
  }
});
