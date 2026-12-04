#!/usr/bin/env node
/**
 * Runs the same repository policy the worker gate enforces (.seos/bans.json, .seos/deprecated.json)
 * on the lines this branch adds relative to the base branch. Used by CI, so human and agent changes
 * meet the same checks. Usage: node scripts/check-policy.mjs [base]
 */
import { runPolicy } from "../packages/mac-worker/src/policy.mjs";

const base = process.argv[2] || process.env.GITHUB_BASE_REF || "main";
const r = runPolicy(process.cwd(), base);
if (!r) {
  console.log("policy: no .seos/bans.json or .seos/deprecated.json on the base branch");
} else {
  console.log(`policy (${base}): ${r.class}\n${r.tail}`);
  if (r.class !== "passed") process.exit(1);
}
