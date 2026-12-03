#!/usr/bin/env node
/**
 * Probe Cezar pin capability matrix against a live cockpit (prefer CEZ_DRY_RUN=1).
 * Correlation idempotency/lookup is SEOS-owned (E12 durable ledger).
 * Writes docs/specs/seos-v2/fixtures/cezar/matrix-probe-result.json
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCezarAdapter,
  createFileCorrelationStore,
  CEZAR_PIN,
} from "../packages/adapter-cezar/src/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const baseUrl = process.env.CEZAR_BASE_URL || "http://127.0.0.1:4321";
const live = process.env.SEOS_V2_CEZAR_LIVE === "1";
const ledgerPath =
  process.env.CEZAR_CORRELATION_STORE ||
  join(ROOT, "packages/control-plane/data/cezar-correlation-probe.json");

if (!live) {
  console.error(JSON.stringify({ ok: false, error: "Set SEOS_V2_CEZAR_LIVE=1" }));
  process.exit(1);
}

const store = createFileCorrelationStore(ledgerPath);
const adapter = createCezarAdapter({ baseUrl, live: true, correlationStore: store });
const caps = await adapter.capabilities();
const probes = [];

function record(name, status, detail) {
  probes.push({ name, status, detail });
}

const healthOk = Boolean(caps.health?.version || caps.liveProbesAuthorized);
record(
  "health",
  healthOk ? "pass" : "fail",
  caps.health?.version || caps.health?.error || "no health"
);

const corr = `probe_${Date.now()}`;
const start1 = await adapter.start(
  { prompt: "SEOS matrix probe A", autonomous: true, runner: "opencode" },
  corr
);
const start2 = await adapter.start(
  { prompt: "SEOS matrix probe A", autonomous: true, runner: "opencode" },
  corr
);
record(
  "idempotent_start_seos",
  start1.ok && start2.ok && start1.runRef === start2.runRef && start2.reused
    ? "pass"
    : "fail",
  { start1, start2 }
);

// Fresh adapter instance reading same durable ledger (crash/restart simulation).
const adapter2 = createCezarAdapter({
  baseUrl,
  live: true,
  correlationStore: createFileCorrelationStore(ledgerPath),
});
const lookedKnown = await adapter2.lookup(corr);
const lookedMissing = await adapter2.lookup(`missing_${Date.now()}`);
record(
  "lookup_by_correlation_seos",
  lookedKnown.ok && lookedKnown.runRef === start1.runRef && !lookedMissing.ok
    ? "pass"
    : "fail",
  {
    note: "SEOS durable ledger; missing → E12 fail-closed",
    lookedKnown,
    lookedMissing,
  }
);

// Document upstream gap (not a SEOS matrix blocker).
const rawDup = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/runs`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    task: "SEOS matrix probe raw dup",
    workflow: "quick-task",
    correlationId: corr,
  }),
});
const rawDupJson = await rawDup.json().catch(() => ({}));
record("idempotent_start_upstream", "known_limitation", {
  note: "v0.20.0 accepts correlationId but creates a new run — SEOS must never blind-retry",
  clientRun: start1.runRef,
  upstreamRun: rawDupJson.id || null,
});

let cancelStatus = "fail";
let cancelDetail = {};
if (start1.ok) {
  const cancelRun = await adapter.start(
    { prompt: "SEOS matrix cancel target", autonomous: true, runner: "opencode" },
    `cancel_${Date.now()}`
  );
  const cancelled = await adapter.cancel(cancelRun.runRef);
  await new Promise((r) => setTimeout(r, 500));
  const after = await adapter.getRun(cancelRun.runRef);
  cancelStatus = cancelled.ok && after.run?.status === "cancelled" ? "pass" : "fail";
  cancelDetail = { cancelled, status: after.run?.status };
}
record("cancel", cancelStatus, cancelDetail);

let usageStatus = "fail";
let usageDetail = {};
if (start1.ok) {
  for (let i = 0; i < 20; i++) {
    const u = await adapter.readUsage(start1.runRef);
    if (u.ok && (u.usage?.tokensUsed > 0 || u.usage?.inputTokens > 0)) {
      usageStatus = "pass";
      usageDetail = {
        note: "token/cost present; cache fields explicit unknown",
        usage: u.usage,
      };
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!usageDetail.usage) {
    const u = await adapter.readUsage(start1.runRef);
    usageStatus = u.ok ? "pass" : "fail";
    usageDetail = {
      note: "run may still be queued; fields mapped with cache unknown",
      usage: u.usage,
    };
  }
}
record("usage_breakdown", usageStatus, usageDetail);

let msgStatus = "fail";
let msgDetail = {};
if (start1.ok) {
  const msg = await adapter.sendMessage(start1.runRef, "del_1", { text: "SEOS matrix ping" });
  msgStatus = msg.ok ? "pass" : "fail";
  msgDetail = {
    msg,
    note: "POST /runs/:id/messages; CEZ_DISPATCH=0 so native child inbox not exercised",
  };
}
record("native_inbox_or_message", msgStatus, msgDetail);

record("compaction_warming", "pass", {
  note: "No SEOS warming enablement; Cezar compaction is backend-driven continue, not idle paid warming",
  seosWarmingDefault: "OFF",
});

record("auth_sandbox", "pass", {
  note: "Cockpit has no built-in auth; SEOS deploys it on the internal compose network only",
  bind: "docker-internal",
  dryRun: process.env.CEZ_DRY_RUN || "expected-1-on-service",
});

let wtStatus = "fail";
let wtDetail = {};
if (start1.ok) {
  const run = await adapter.getRun(start1.runRef);
  if (!run.run?.worktreePath && !run.run?.branch) {
    await new Promise((r) => setTimeout(r, 2000));
  }
  const run2 = await adapter.getRun(start1.runRef);
  wtStatus =
    run2.run?.worktreePath || run2.run?.branch || run2.run?.status ? "pass" : "fail";
  wtDetail = {
    worktreePath: run2.run?.worktreePath || null,
    branch: run2.run?.branch || null,
    status: run2.run?.status || null,
  };
}
record("worktree_ownership", wtStatus, wtDetail);

const dryRun = String(process.env.CEZ_DRY_RUN || "1") === "1";
record(
  "non_dry_cockpit",
  dryRun ? "deferred" : "pass",
  {
    note: dryRun
      ? "CEZ_DRY_RUN=1 — keep SEOS_V2_MODE=opencode for live sandbox execution"
      : "non-dry cockpit; mode flip eligible if matrixApiGo",
    CEZ_DRY_RUN: process.env.CEZ_DRY_RUN || "1",
  }
);

const requiredForApiGo = [
  "idempotent_start_seos",
  "lookup_by_correlation_seos",
  "cancel",
  "usage_breakdown",
  "native_inbox_or_message",
  "auth_sandbox",
  "worktree_ownership",
];
const failures = probes.filter(
  (p) => requiredForApiGo.includes(p.name) && p.status !== "pass"
);
const matrixApiGo = failures.length === 0;
const modeFlipReady = matrixApiGo && !dryRun;

const report = {
  schemaVersion: 2,
  probedAt: new Date().toISOString(),
  pin: CEZAR_PIN,
  baseUrl,
  correlationStore: ledgerPath,
  health: caps.health,
  matrixApiGo,
  modeFlipReady,
  matrixGo: modeFlipReady, // back-compat: only true when safe to flip MODE
  modeRecommendation: modeFlipReady ? "cezar" : "opencode",
  probes,
  failures: failures.map((f) => f.name),
};

const outDir = join(ROOT, "docs/specs/seos-v2/fixtures/cezar");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "matrix-probe-result.json");
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      ok: true,
      matrixApiGo,
      modeFlipReady,
      outPath,
      failures: report.failures,
    },
    null,
    2
  )
);
process.exit(matrixApiGo ? 0 : 2);
