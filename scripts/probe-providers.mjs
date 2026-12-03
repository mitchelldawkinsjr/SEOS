#!/usr/bin/env node
/**
 * Provider capability probe — no paid Bedrock invoke.
 * Records OpenCode pin + Bedrock discovery into fixtures/capability-registry.json notes.
 */
import { writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { probeOpenCode } from "../packages/adapter-opencode/src/index.mjs";
import { loadCapabilityRegistry } from "../packages/economics/src/capability-registry.mjs";

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "docs/specs/seos-v2/fixtures/capability-registry.json");

async function awsJson(args) {
  try {
    const { stdout } = await execFileAsync(
      process.env.SEOS_AWS_BIN || `${process.env.HOME}/.local/bin/aws`,
      args,
      { env: process.env, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }
    );
    return { ok: true, data: JSON.parse(stdout) };
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err) };
  }
}

const registry = loadCapabilityRegistry();
const now = new Date().toISOString();
registry.observedAt = now;

const oc = await probeOpenCode();
const ocRoute = registry.routes.find((r) => r.routeId === "opencode/big-pickle");
if (ocRoute) {
  ocRoute.verificationStatus = oc.ok ? "probed" : "failed";
  ocRoute.notes = oc.ok
    ? `Pinned ${oc.version}; ${oc.modelCount} models visible; freeModels=${(oc.freeModels || []).length}.`
    : `Probe failed: ${oc.error}`;
}

const identity = await awsJson([
  "sts",
  "get-caller-identity",
  "--profile",
  "bedrock",
  "--output",
  "json",
]);
if (identity.ok) {
  registry.account.awsAccountId = String(identity.data.Account);
}

// Discovery only — never InvokeModel/Converse here (ADR 0001 spend gate).
const listed = await awsJson([
  "bedrock",
  "list-foundation-models",
  "--region",
  "us-east-1",
  "--profile",
  "bedrock",
  "--output",
  "json",
]);
const nova = registry.routes.find((r) => r.routeId === "bedrock/amazon.nova-micro-v1:0");
const haiku = registry.routes.find(
  (r) => r.routeId === "bedrock/anthropic.claude-haiku-4-5-20251001-v1:0"
);
if (listed.ok) {
  const ids = new Set((listed.data.modelSummaries || []).map((m) => m.modelId));
  if (nova) {
    nova.verificationStatus = ids.has("amazon.nova-micro-v1:0")
      ? registry.account.verificationStatus === "pending_account_verification"
        ? "blocked_account_verification"
        : "discovered_not_enabled"
      : "missing";
    nova.notes =
      "Listed via list-foundation-models; no Converse/Invoke in this probe. Prior check: account verification required before invoke.";
  }
  if (haiku) {
    haiku.verificationStatus = ids.has("anthropic.claude-haiku-4-5-20251001-v1:0")
      ? "discovered_not_enabled"
      : "missing";
  }
} else if (nova) {
  nova.verificationStatus = "failed";
  nova.notes = listed.error.slice(0, 280);
}

writeFileSync(OUT, `${JSON.stringify(registry, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      ok: true,
      wrote: OUT,
      opencode: oc.ok ? oc.version : oc.error,
      bedrockNova: nova?.verificationStatus,
      accountVerification: registry.account.verificationStatus,
      enabledRoutes: registry.routes.filter((r) => r.enabled).map((r) => r.routeId),
    },
    null,
    2
  )
);
