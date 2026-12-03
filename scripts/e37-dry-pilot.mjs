#!/usr/bin/env node
/**
 * E37 dry-run pilot harness — matched task protocol without provider spend.
 * Records baseline vs optimized structural comparison using fixtures only.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockAdapter } from "../packages/adapter-mock/src/index.mjs";
import { buildManifest } from "../packages/context-intelligence/src/index.mjs";
import { planDigest, sha256Hex } from "../packages/execution-contracts/src/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const baseline = JSON.parse(
  readFileSync(join(ROOT, "docs/specs/seos-v2/fixtures/baseline.json"), "utf8")
);

const adapter = createMockAdapter();
const plan = {
  objective: "E37 dry matched task",
  workstreams: [{ key: "fix", scopeGlobs: ["packages/validation/**"] }],
};
const digest = planDigest(plan);

const baselineSession = await adapter.start(
  { mode: "baseline", planDigest: digest },
  "e37_baseline"
);
await adapter.park(baselineSession.runRef);

const optimizedManifest = buildManifest({
  orgId: "org_pilot",
  repoId: "sandbox",
  baseCommit: sha256Hex("pinned-sha").slice(0, 12),
  planDigest: digest,
  roleVersion: "implementer@1",
  segments: [
    { kind: "S0", content: "safety" },
    { kind: "S3", content: "assignment" },
    { kind: "D3", content: "fix bug" },
  ],
  createdAt: "2026-12-01T00:00:00Z",
});
const optimizedSession = await adapter.start(
  { mode: "optimized", manifestDigest: optimizedManifest.manifestDigest },
  "e37_optimized"
);
await adapter.park(optimizedSession.runRef);

const report = {
  schemaVersion: 1,
  kind: "e37-dry-pilot",
  spend: false,
  pinnedNote: "No live provider calls; structural protocol only",
  baselineAggregate: {
    total: baseline.total,
    uncachedInput: baseline.uncachedInput,
    cacheRead: baseline.cacheRead,
    output: baseline.output,
    numericChargesUsd: baseline.numericChargesUsd,
  },
  matchedTasks: [
    {
      id: "pair-1",
      baseline: {
        correlationId: "e37_baseline",
        runRef: baselineSession.runRef,
        context: "unscoped session",
      },
      optimized: {
        correlationId: "e37_optimized",
        runRef: optimizedSession.runRef,
        manifestDigest: optimizedManifest.manifestDigest,
        context: "deterministic scoped manifest",
      },
      outcome: "dry-run-recorded",
      failures: [],
      uncertainty: "No quality/cost delta measurable without live spend (ADR 0001).",
    },
  ],
  nextGate: "Owner must authorize pinned Cezar release + small spend budget before live E37.",
};

const outDir = join(ROOT, "packages/control-plane/data");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "e37-dry-pilot.json");
writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, path: outPath, spend: false }, null, 2));
