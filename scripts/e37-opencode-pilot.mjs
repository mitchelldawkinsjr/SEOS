#!/usr/bin/env node
/**
 * E37 OpenCode Go live pilot — matched pair on $0 Go subscription (not Bedrock).
 * Baseline: GLM 5.3 unscoped prompt
 * Optimized: DeepSeek Flash with deterministic scoped manifest digest in prompt
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenCodeAdapter } from "../packages/adapter-opencode/src/index.mjs";
import { buildManifest } from "../packages/context-intelligence/src/index.mjs";
import { planDigest, sha256Hex } from "../packages/execution-contracts/src/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const live = process.env.SEOS_V2_OPENCODE_LIVE === "1";

if (!live) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "Set SEOS_V2_OPENCODE_LIVE=1 to run the OpenCode Go pilot",
    })
  );
  process.exit(1);
}

const adapter = createOpenCodeAdapter({ live: true });
const plan = {
  objective: "E37 OpenCode Go matched task",
  workstreams: [{ key: "fix", scopeGlobs: ["packages/validation/**"] }],
};
const digest = planDigest(plan);

const optimizedManifest = buildManifest({
  orgId: "org_pilot",
  repoId: "sandbox",
  baseCommit: sha256Hex("pinned-sha").slice(0, 12),
  planDigest: digest,
  roleVersion: "implementer@1",
  segments: [
    { kind: "S0", content: "safety" },
    { kind: "S3", content: "assignment" },
    { kind: "D3", content: "fix bug in packages/validation" },
  ],
  createdAt: "2026-12-01T00:00:00Z",
});

const prompt =
  "In one short sentence, confirm you can help fix a validation package bug. Reply only with that sentence.";

const baseline = await adapter.start(
  {
    label: "GLM 5.3",
    role: "Daily implementation",
    prompt,
  },
  `e37_oc_baseline_${Date.now()}`
);

const optimized = await adapter.start(
  {
    label: "DeepSeek Flash",
    role: "Coordinator",
    prompt: `${prompt}\n\nScoped manifestDigest=${optimizedManifest.manifestDigest}\nscope=packages/validation/**`,
  },
  `e37_oc_optimized_${Date.now()}`
);

const baselineSource = baseline.modelResolve?.source || null;
const optimizedSource = optimized.modelResolve?.source || null;
const usedPreferred =
  baselineSource === "preferred" && optimizedSource === "preferred";
const usedFallback =
  baselineSource === "fallback_free" || optimizedSource === "fallback_free";

const report = {
  schemaVersion: 1,
  kind: "e37-opencode-pilot",
  spendUsd: 0,
  funding: "OpenCode Go",
  bedrock: false,
  pinned: {
    harness: "opencode",
    models: {
      baseline: baseline.model,
      optimized: optimized.model,
    },
    resolve: {
      baseline: baselineSource,
      optimized: optimizedSource,
      preferredPair: usedPreferred,
      fallbackUsed: usedFallback,
    },
  },
  matchedTasks: [
    {
      id: "pair-opencode-1",
      baseline: {
        ok: baseline.ok,
        model: baseline.model,
        source: baselineSource,
        routeId: baseline.modelResolve?.routeId || null,
        runRef: baseline.runRef,
        sessionRef: baseline.sessionRef,
        usage: baseline.usage,
        context: "unscoped GLM 5.3",
      },
      optimized: {
        ok: optimized.ok,
        model: optimized.model,
        source: optimizedSource,
        routeId: optimized.modelResolve?.routeId || null,
        runRef: optimized.runRef,
        sessionRef: optimized.sessionRef,
        usage: optimized.usage,
        manifestDigest: optimizedManifest.manifestDigest,
        context: "scoped DeepSeek Flash + manifest digest",
      },
      outcome:
        baseline.ok && optimized.ok
          ? usedPreferred
            ? "live-pair-preferred"
            : usedFallback
              ? "live-pair-fallback-free"
              : "live-pair-recorded"
          : "partial-failure",
      failures: [
        !baseline.ok ? baseline.message || baseline.code : null,
        !optimized.ok ? optimized.message || optimized.code : null,
      ].filter(Boolean),
      uncertainty:
        "Quality/acceptance not judged; token deltas are observational only. Not a savings claim.",
    },
  ],
  nextGate: "Bedrock/Ergo still blocked; paid E37 slice ≤$5 after AWS model access.",
};

const outDir = join(ROOT, "packages/control-plane/data");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "e37-opencode-pilot.json");
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      ok: baseline.ok && optimized.ok,
      path: outPath,
      spendUsd: 0,
      baselineModel: baseline.model,
      optimizedModel: optimized.model,
      baselineSource,
      optimizedSource,
      preferredPair: usedPreferred,
      fallbackUsed: usedFallback,
      baselineUsage: baseline.usage,
      optimizedUsage: optimized.usage,
    },
    null,
    2
  )
);
if (!(baseline.ok && optimized.ok)) process.exit(1);
