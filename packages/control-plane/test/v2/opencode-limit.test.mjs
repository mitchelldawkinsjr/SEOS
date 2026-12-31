import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createScheduler, opencodeLimitFallback } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

const MESSAGE =
  "Your OpenCode Go limit is used up. Use balance is on, but your balance is empty. Add balance at https://opencode.ai/console/org_X/billing?credits=1 to keep going, or wait until the limit resets.";
const LIMIT = { ok: false, code: "rate_limited", message: MESSAGE };
/** What a worker on older code reports: a launch failure with the raw event stream. */
const RAW = {
  ok: false,
  code: "launch_failed",
  message: [
    '{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}',
    JSON.stringify({ type: "error", sessionID: "ses_1", error: { type: "provider.quota", message: MESSAGE, status: 402 } }),
  ].join("\n"),
};
const ENV = ["SEOS_V2_OPENCODE_FALLBACK", "SEOS_V2_CODEX_FALLBACK", "SEOS_V2_REVIEWER_FALLBACK", "SEOS_V2_CURSOR_LIVE", "SEOS_V2_MAX_LAUNCH_FAILURES"];

/** One epic with the given streams, a worker, and a `next()` that ticks and claims. */
async function withPlane(workstreams, fn) {
  const dir = mkdtempSync(join(tmpdir(), "seos-oclimit-"));
  const store = createV2Store(join(dir, "s.sqlite"), { orgId: "org_oc" });
  const prev = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  try {
    const epic = store.createEpic({ title: "Limit", objective: "go on" });
    store.proposePlan(epic.id, { objective: "go on", workstreams, dependencies: [] });
    store.approvePlan(epic.id, { actor: "owner" });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    const next = async () => {
      await scheduler.tick({ holder: "test" });
      return store.claimRemoteLaunch("mac-1");
    };
    const finish = (launch, result) => store.completeRemoteLaunch(launch.id, result, { workerId: "mac-1" });
    const timeline = (id) =>
      store.db.prepare("SELECT payload_json FROM events WHERE workstream_id = ? ORDER BY sequence").all(id).map((e) => JSON.parse(e.payload_json));
    /** Pretend the wait is over. */
    const expire = () => store.setMeta("opencode_limit", JSON.stringify({ ...store.opencodeLimit(), until: Date.now() - 1 }));
    await fn({ store, epic, next, finish, timeline, expire });
  } finally {
    for (const k of ENV) prev[k] === undefined ? delete process.env[k] : (process.env[k] = prev[k]);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const one = [{ key: "A", role: "implementer", scopeGlobs: ["src/**"] }];

for (const [name, result] of [["an updated worker", LIMIT], ["a worker on older code", RAW]]) {
  test(`a used-up OpenCode Go limit moves the stream to Sonnet 5.5 by itself, reported by ${name}`, async () => {
    await withPlane(one, async ({ store, next, finish, timeline }) => {
      const first = await next();
      assert.equal(first.intent.provider, "OpenCode Go");
      finish(first, result);
      assert.equal(store.getWorkstream(first.workstreamId).state, "ready");
      const second = await next();
      assert.deepEqual([second.intent.label, second.intent.provider, second.intent.fallbackFrom], ["Sonnet 5.5", "Claude Pro", "DeepSeek Flash"]);

      const events = timeline(first.workstreamId);
      assert.ok(events.some((e) => e.code === "rate_limited" && e.summary.includes("OpenCode Go limit is used up")));
      assert.ok(events.some((e) => /tries OpenCode again at \d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(e.summary || "")));
      assert.ok(events.some((e) => /on Sonnet 5\.5 in place of DeepSeek Flash/.test(e.summary || "")));
      const note = store.getSettings().settings.find((s) => s.key === "opencodeFallback");
      assert.equal(note.value, "off", "nothing was switched for the owner");
      assert.match(note.notes, /used up now; SEOS tries OpenCode again at/);
    });
  });
}

test("other failures still park after three, and limit hits between them don't count", async () => {
  await withPlane(one, async ({ store, next, finish, expire }) => {
    const fail = { ok: false, code: "launch_failed", message: "socket hang up" };
    const state = async (r) => {
      const l = await next();
      assert.ok(l, "the stream is still being launched");
      finish(l, r);
      return store.getWorkstream(l.workstreamId).state;
    };
    assert.equal(await state(fail), "ready");
    for (let i = 0; i < 4; i += 1) {
      assert.equal(await state(LIMIT), "ready", `limit hit ${i + 1}`);
      expire();
    }
    assert.equal(Object.values(store.countRecentRemoteLaunchFailures())[0], 1, "no cooldown for a limit");
    assert.equal(await state(fail), "ready");
    assert.equal(await state(fail), "waiting_human");
    assert.equal(await next(), null, "an ordinary park is not released");
  });
});

test("when the wait is over OpenCode is tried again: a hit waits again, a run that gets through ends it", async () => {
  await withPlane(one, async ({ store, next, finish, timeline, expire }) => {
    finish(await next(), LIMIT);
    expire();
    const retry = await next();
    assert.equal(retry.intent.provider, "OpenCode Go");
    assert.ok(timeline(retry.workstreamId).some((e) => /trying OpenCode Go again/.test(e.summary || "")));
    finish(retry, LIMIT);
    assert.ok(store.opencodeLimitedUntil() > Date.now() + 50 * 60_000, "waits another hour");
    expire();
    const through = await next();
    assert.equal(through.intent.provider, "OpenCode Go");
    // Claimed in the same millisecond as the hit in a test; a real launch starts later.
    store.db.prepare("UPDATE remote_launches SET claimed_at = ? WHERE id = ?").run(new Date(Date.now() + 1000).toISOString(), through.id);
    finish(through, { ok: true, runRef: "run_1", sessionRef: "ses_1", state: "terminal", model: "opencode-go/deepseek-flash" });
    assert.equal(store.opencodeLimit(), null);
  });
});

test("a reset time from the provider is used, but a long one is still tried daily", async () => {
  await withPlane(one, async ({ store, next, finish, expire }) => {
    const inHours = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
    const hours = () => (store.opencodeLimitedUntil() - Date.now()) / 3_600_000;
    for (const [resetsAt, expected] of [[inHours(3), 3], [inHours(24 * 12), 24], ["soon", 1], [inHours(-1), 1]]) {
      finish(await next(), { ...LIMIT, resetsAt });
      assert.ok(Math.abs(hours() - expected) < 0.05, `${resetsAt} → ${hours()}`);
      expire();
    }
  });
});

test("Claude limited as well: OpenCode work goes to Sol; with Sol spent too it parks, then goes on when OpenCode is due", async () => {
  await withPlane(one, async ({ store, next, finish, expire }) => {
    finish(await next(), LIMIT);
    const onClaude = await next();
    assert.equal(onClaude.intent.provider, "Claude Pro");
    finish(onClaude, { ok: false, code: "rate_limited", message: "You've hit your 5-hour limit" });
    const onSol = await next();
    assert.deepEqual([onSol.intent.label, onSol.intent.fallbackFrom], ["GPT-6.2 Sol", "DeepSeek Flash"]);
    finish(onSol, { ok: false, code: "rate_limited", message: "You've hit your usage limit" });
    assert.equal(store.getWorkstream(onSol.workstreamId).state, "waiting_quota");
    assert.equal(await next(), null, "no bouncing between spent providers");
    expire();
    assert.equal((await next()).intent.provider, "OpenCode Go");
  });
});

test("streams parked on the limit before this fix go back in the queue", async () => {
  await withPlane(one, async ({ store, next, timeline }) => {
    // Three plain launch failures as the old control plane stored them, then the park.
    let id;
    for (let i = 0; i < 3; i += 1) {
      const l = await next();
      id = l.workstreamId;
      store.failLaunch(l.correlationId, { code: "launch_failed", message: RAW.message });
      store.db.prepare("UPDATE remote_launches SET state = 'failed', result_json = ? WHERE id = ?").run(JSON.stringify(RAW), l.id);
      store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    }
    assert.equal(store.getWorkstream(id).state, "waiting_human");
    assert.ok(await next(), "launched again");
    assert.ok(timeline(id).some((e) => /parked only because OpenCode Go's limit/.test(e.summary || "")));

    // A stream parked for another reason after the same failures is left alone.
    store.db.prepare("UPDATE workstreams SET state = 'waiting_human' WHERE id = ?").run(id);
    store.db.prepare("UPDATE remote_launches SET state = 'failed', result_json = ? WHERE workstream_id = ?").run(JSON.stringify(RAW), id);
    store.escalate(id, { level: "park", reason: "4 failed implementation runs" });
    assert.deepEqual(store.releaseOpencodeLimitParks(), []);
  });
});

test("the stand-in differs from the reviewer: Sol writes what Sonnet reviews", async () => {
  const streams = [one[0], { key: "R", role: "reviewer", tier: "complex", reviewsKey: "A", scopeGlobs: ["review/**"] }];
  await withPlane(streams, async ({ store, next, finish }) => {
    let l = await next();
    while (l && l.intent.provider !== "OpenCode Go") {
      finish(l, { ok: false, code: "launch_failed", message: "not this one" });
      l = await next();
    }
    finish(l, LIMIT);
    for (let i = 0; i < 4; i += 1) {
      const again = await next();
      if (again.workstreamId === l.workstreamId) return assert.equal(again.intent.label, "GPT-6.2 Sol");
      finish(again, { ok: false, code: "launch_failed", message: "not this one" });
    }
    assert.fail(`${l.workstreamId} was not launched again: ${store.getWorkstream(l.workstreamId).state}`);
  });
});

test("opencodeLimitFallback: only OpenCode rows, only while limited, never a provider marked spent", () => {
  const flash = { role: "Daily implementation", label: "DeepSeek Flash", provider: "OpenCode Go" };
  const now = 1000;
  const go = (opts, env = {}) => opencodeLimitFallback(flash, { until: 2000, now, env, ...opts }).label;
  assert.equal(go({}), "Sonnet 5.5");
  assert.equal(go({ until: 999 }), "DeepSeek Flash");
  assert.equal(go({ avoid: "Claude Pro" }), "GPT-6.2 Sol");
  assert.equal(go({ avoid: "ChatGPT Plus" }), "Sonnet 5.5");
  assert.equal(go({ claudeUntil: 2000, avoid: "ChatGPT Plus" }), "GPT-6.2 Sol", "the only one open, even if it also reviews");
  assert.equal(go({ avoid: "Claude Pro" }, { SEOS_V2_CODEX_FALLBACK: "claude" }), "Sonnet 5.5");
  assert.equal(go({}, { SEOS_V2_REVIEWER_FALLBACK: "codex" }), "GPT-6.2 Sol");
  const sol = { role: "Routine reviewer", label: "GPT-6.2 Sol", provider: "ChatGPT Plus" };
  assert.equal(opencodeLimitFallback(sol, { until: 2000, now }), sol);
});
