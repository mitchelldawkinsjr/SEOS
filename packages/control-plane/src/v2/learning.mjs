/**
 * P8 learning analyst (No LLM): turns recurring repeat reasons from the Engineering
 * Intelligence metrics into proposed rules. A proposal changes nothing until the owner
 * approves it; approved implementer/reviewer rules are added to those prompts.
 */

export const RULE_VERSION = "learning-1";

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
      evidence: { target: RULES[r.key].target, reason: r.key, count: r.count, share: r.share, source: "engineering-intelligence" },
    }));
}
