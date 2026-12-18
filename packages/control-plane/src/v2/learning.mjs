/**
 * P8 learning analyst (No LLM). Fix the code, not the prompt: recurring review findings become
 * proposals for deterministic checks (a ban, a boundary, a deprecated path, a verify command, a
 * type or a test). Approving one drafts a workstream that adds the check to the repository.
 * Prose rules are the last resort for things that need judgment: capped, and the only kind
 * that reaches prompts. Nothing changes until the owner decides.
 */
import { createHash } from "node:crypto";

export const RULE_VERSION = "learning-2";
/** Prose rules in prompts at once; more is noise agents learn to ignore. */
export const MAX_PROSE_RULES = 5;
export const CHECK_KINDS = ["ban", "boundary", "deprecated", "verify_command", "type", "test"];

const RULES = {
  implementation_defect: {
    target: "implementer",
    summary: "Before you finish, run every command in the repository's .seos/verify.json and any acceptance check, and fix failures in the code (never the checks).",
  },
  review_changes: {
    target: "implementer",
    summary: "Before you finish, compare your diff against each acceptance criterion and the scope list, and include the commands you ran with their output as evidence.",
  },
  integration: {
    target: "implementer",
    summary: "Before you finish, merge origin/main into your branch, resolve conflicts keeping both sides, and re-run the checks.",
  },
  no_change: {
    target: "implementer",
    summary: "Always commit a concrete change for the requirement; if it is already satisfied, say exactly where in your summary.",
  },
  environment: {
    target: "owner",
    summary: "Worker environment failures recur: install the missing tools on the worker or add a setup step to .seos/verify.json.",
  },
  specification: {
    target: "owner",
    summary: "Plans keep failing on scope: declare runtime roots with a `Scope:` line in the epic before seeding.",
  },
  allowance: {
    target: "owner",
    summary: "Runs keep hitting subscription limits: lower concurrency or move routine work to the cheaper matrix rows.",
  },
};

/** Proposals for reasons seen at least `minCount` times and making up at least `minShare` of repeats. */
export function proposeLessons(intel, { orgId = "org", minCount = 3, minShare = 0.25 } = {}) {
  return (intel?.repeatReasons || [])
    .filter((r) => RULES[r.key] && r.count >= minCount && (r.share ?? 0) >= minShare)
    .map((r) => ({
      id: `les_auto_${orgId}_${r.key}`, // stable: one proposal per reason, never re-proposed after a decision
      summary: RULES[r.key].summary,
      ruleVersion: RULE_VERSION,
      evidence: { kind: RULES[r.key].target === "owner" ? "owner" : "prose", target: RULES[r.key].target, reason: r.key, count: r.count, share: r.share, source: "engineering-intelligence" },
    }));
}

/**
 * Check proposals from blocking findings whose reviewer named a deterministic check, raised on
 * at least `minStreams` different streams of the same repo.
 * @param {Array<{ kind, detail, repo, count, streams }>} hints from store.recurringCheckHints()
 */
export function proposeChecks(hints = [], { orgId = "org", minStreams = 2 } = {}) {
  return hints
    .filter((h) => CHECK_KINDS.includes(h.kind) && h.streams >= minStreams)
    .map((h) => ({
      id: `les_check_${createHash("sha256").update(`${orgId}|${h.repo}|${h.kind}|${h.detail}`).digest("hex").slice(0, 16)}`,
      summary: `Add a ${h.kind.replace("_", " ")} check to ${h.repo}: ${h.detail}`,
      ruleVersion: RULE_VERSION,
      evidence: { kind: h.kind, target: "repository", repo: h.repo, detail: h.detail, count: h.count, streams: h.streams, source: "review-findings" },
    }));
}

/** The one-stream plan that turns an approved check proposal into code in the repository. */
export function checkPlan(evidence) {
  const where = {
    ban: "`.seos/bans.json` (or the repo's linter config)",
    boundary: "`.seos/bans.json` imports (or the repo's dependency checker)",
    deprecated: "`.seos/deprecated.json`",
    verify_command: "`.seos/verify.json` plus the script it runs",
    type: "the shared types, so the mistake no longer compiles",
    test: "a test that fails on the mistake",
  }[evidence.kind];
  const task = [
    `Make this mistake impossible to merge: ${evidence.detail}`,
    `Reviewers flagged it on ${evidence.streams} workstreams. Encode it as a deterministic check in ${where}; do not add instructions or comments instead.`,
    "Include a test or fixture showing the check fails on the bad pattern and passes on current code; fix existing occurrences only if they are few, otherwise list them.",
  ].join("\n");
  const scope = [".seos/**", "scripts/**", "test/**", "tests/**", "eslint.config.*", ".eslintrc*", "package.json", "src/**/*.d.ts", "packages/*/src/**/types*"];
  return {
    objective: task,
    workstreams: [
      { key: "CHK", title: `Check: ${String(evidence.detail).slice(0, 60)}`, role: "implementer", scopeGlobs: scope, task, tier: "routine" },
      { key: "CHK-R", title: "Review check", role: "reviewer", scopeGlobs: scope, reviewsKey: "CHK" },
    ],
    dependencies: [{ from: "CHK", to: "CHK-R", condition: "merged" }], // same edge shape the seeder uses for reviewers
  };
}
