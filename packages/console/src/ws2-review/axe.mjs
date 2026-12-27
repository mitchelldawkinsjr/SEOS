/**
 * axe-core runner for the WS2 review.
 *
 * The pinned axe-core 4.11.4 bundle lives in ./vendor so the review does not
 * need a shared package.json dependency change; the wiring stream can keep or
 * replace it with @axe-core/playwright without changing the report shape.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const AXE_CORE_VERSION = "4.11.4";

const VENDOR_AXE = fileURLToPath(new URL("./vendor/axe.min.js", import.meta.url));

let cachedSource = null;

export function loadAxeSource() {
  if (cachedSource == null) {
    cachedSource = readFileSync(VENDOR_AXE, "utf8");
  }
  return cachedSource;
}

const AXE_SEVERITY = {
  critical: "blocker",
  serious: "blocker",
  moderate: "should",
  minor: "nice",
};

/** Normalize axe-core's raw result into the deterministic report shape. */
export function normalizeAxeResult(raw) {
  const violations = Array.isArray(raw?.violations) ? raw.violations : [];
  return {
    version: raw?.version || AXE_CORE_VERSION,
    violations: violations.map((violation) => ({
      rule: String(violation.id),
      id: String(violation.id),
      impact: violation.impact || null,
      help: violation.help || "",
      helpUrl: violation.helpUrl || "",
      tags: Array.isArray(violation.tags) ? [...violation.tags].sort() : [],
      nodes: (Array.isArray(violation.nodes) ? violation.nodes : []).map((node) => ({
        target: Array.isArray(node.target) ? node.target.join(" ") : String(node.target || ""),
        impact: node.impact || violation.impact || null,
      })),
    })),
  };
}

/** Run axe-core against the already-loaded page; returns `{ engine, version, violations }`. */
export async function runAxe(page) {
  const source = loadAxeSource();
  await page.addScriptTag({ content: source });
  const raw = await page.evaluate(async () => {
    if (!window.axe) throw new Error("axe-core did not load");
    const result = await window.axe.run(document, { resultTypes: ["violations"] });
    return {
      version: window.axe.version,
      violations: result.violations.map((violation) => ({
        id: violation.id,
        impact: violation.impact,
        help: violation.help,
        helpUrl: violation.helpUrl,
        tags: violation.tags,
        nodes: violation.nodes.map((node) => ({
          target: node.target,
          impact: node.impact,
        })),
      })),
    };
  });
  const normalized = normalizeAxeResult(raw);
  return {
    engine: "axe-core",
    version: normalized.version,
    violations: normalized.violations,
  };
}

/** Turn each axe rule violation into a review finding carrying its rule id. */
export function axeViolationsToFindings({ page, size, axe }) {
  return (axe?.violations || []).map((violation) => ({
    page,
    size,
    severity: AXE_SEVERITY[String(violation.impact || "").toLowerCase()] || "should",
    check: `axe/${violation.rule}`,
    category: "accessibility",
    rule: violation.rule,
    panel: "Accessibility",
    detail: `axe-core rule "${violation.rule}" (${violation.impact || "unknown"}): ${violation.help}. ${
      violation.nodes.length
    } element(s): ${violation.nodes
      .slice(0, 3)
      .map((node) => node.target)
      .join("; ")}${violation.nodes.length > 3 ? `; +${violation.nodes.length - 3} more` : ""}.`,
    fix: `Resolve axe-core rule ${violation.rule}${
      violation.helpUrl ? ` (${violation.helpUrl})` : ""
    }.`,
  }));
}
