/**
 * Review report builder + JSON/Markdown writers.
 *
 * JSON shape matches the M1 acceptance harness contract:
 *   reviewed: [{ page, size, ... }]
 *   findings: [{ page, size, severity, detail, ... }]
 *   axe:      [{ page, size, engine, version, violations: [{ rule, ... }] }]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  REVIEW_CHECKLIST,
  REVIEW_NOT_AUTOMATED,
  REVIEW_PAGES,
  REVIEW_VIEWPORTS,
  SEVERITIES,
} from "./constants.mjs";
import { sortFindings } from "./checks.mjs";

const clean = (value) => String(value == null ? "" : value).replace(/\s+/g, " ").trim();

export function buildReviewReport({ reviewed = [], findings = [], axe = [] } = {}) {
  const pageOrder = [...REVIEW_PAGES];
  const sizeOrder = REVIEW_VIEWPORTS.map((viewport) => viewport.name);

  const pageIndex = (page) => (pageOrder.includes(page) ? pageOrder.indexOf(page) : pageOrder.length);
  const sizeIndex = (size) => (sizeOrder.includes(size) ? sizeOrder.indexOf(size) : sizeOrder.length);

  const sortedAxe = [...axe]
    .map((run) => ({
      page: run.page,
      size: run.size,
      engine: run.engine || "axe-core",
      version: run.version || null,
      violations: [...(run.violations || [])].sort((a, b) =>
        a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0,
      ),
    }))
    .sort((a, b) => {
      const byPage = pageIndex(a.page) - pageIndex(b.page);
      if (byPage) return byPage;
      const bySize = sizeIndex(a.size) - sizeIndex(b.size);
      if (bySize) return bySize;
      return 0;
    });

  const sortedFindings = sortFindings(findings, pageOrder, sizeOrder);
  const dedupedReviewed = [];
  const seenReviewed = new Set();
  for (const entry of reviewed) {
    const key = `${entry.page}:${entry.size}`;
    if (seenReviewed.has(key)) continue;
    seenReviewed.add(key);
    dedupedReviewed.push({
      page: entry.page,
      size: entry.size,
      path: entry.path || null,
      viewport: entry.viewport || null,
      screenshot: entry.screenshot || null,
    });
  }
  dedupedReviewed.sort((a, b) => {
    const byPage = pageIndex(a.page) - pageIndex(b.page);
    if (byPage) return byPage;
    return sizeIndex(a.size) - sizeIndex(b.size);
  });

  const axeRules = sortedAxe.flatMap((run) =>
    run.violations.map((violation) => ({
      page: run.page,
      size: run.size,
      rule: violation.rule,
      impact: violation.impact || null,
      help: violation.help || "",
      nodes: Array.isArray(violation.nodes) ? violation.nodes.length : 0,
    })),
  );

  const checklist = REVIEW_CHECKLIST.map((check) => {
    const matches =
      check.id === "axe-core"
        ? sortedFindings.filter((finding) => finding.category === "accessibility")
        : sortedFindings.filter((finding) => finding.check === check.id);
    return {
      id: check.id,
      title: check.title,
      source: check.source,
      severity: check.severity,
      status: matches.length ? "failed" : "passed",
      findings: matches.length,
    };
  });

  const severityCounts = Object.fromEntries(
    SEVERITIES.map((severity) => [
      severity,
      sortedFindings.filter((finding) => finding.severity === severity).length,
    ]),
  );

  return {
    schemaVersion: 1,
    reviewer: "WS2 two-page review (Runtime and epic workspace)",
    scopePages: [...REVIEW_PAGES],
    viewports: REVIEW_VIEWPORTS.map((viewport) => ({ ...viewport })),
    reviewed: dedupedReviewed,
    findings: sortedFindings,
    axe: sortedAxe,
    axeRules,
    checklist,
    notAutomated: REVIEW_NOT_AUTOMATED.map((entry) => ({ ...entry })),
    summary: {
      pagesReviewed: dedupedReviewed.length,
      findings: sortedFindings.length,
      bySeverity: severityCounts,
      axeViolations: axeRules.length,
      axeRules: [...new Set(axeRules.map((entry) => entry.rule))].sort(),
    },
  };
}

export function renderMarkdownReport(report) {
  const lines = [];
  lines.push("# WS2 review — Runtime and the epic workspace");
  lines.push("");
  lines.push(
    `Reviewed ${report.reviewed.map((entry) => `${entry.page}@${entry.size}`).join(", ")}.`,
  );
  lines.push("");
  lines.push(
    `Findings: ${report.summary.findings} (${SEVERITIES.map(
      (severity) => `${severity} ${report.summary.bySeverity[severity] || 0}`,
    ).join(", ")}). axe-core violations: ${report.summary.axeViolations}.`,
  );
  lines.push("");

  for (const page of REVIEW_PAGES) {
    const pageFindings = report.findings.filter((finding) => finding.page === page);
    if (!pageFindings.length) continue;
    lines.push(`## ${page === "runtime" ? "Runtime" : "Epic workspace"}`);
    lines.push("");
    for (const finding of pageFindings) {
      const rule = finding.rule ? ` [axe rule: ${finding.rule}]` : "";
      lines.push(
        `- **${finding.severity}** · ${finding.size} · ${finding.panel}: ${finding.detail}${rule} Fix: ${finding.fix}`,
      );
    }
    lines.push("");
  }

  lines.push("## axe-core violations by rule");
  lines.push("");
  if (!report.axeRules.length) {
    lines.push("No axe-core violations were reported.");
  } else {
    for (const entry of report.axeRules) {
      lines.push(
        `- ${entry.page} · ${entry.size} · \`${entry.rule}\` (${entry.impact || "unknown"}): ${entry.help} (${entry.nodes} node${
          entry.nodes === 1 ? "" : "s"
        })`,
      );
    }
  }
  lines.push("");

  lines.push("## Checks");
  lines.push("");
  lines.push("| Check | Status | Findings | Source |");
  lines.push("| --- | --- | --- | --- |");
  for (const check of report.checklist) {
    lines.push(
      `| ${check.title} (\`${check.id}\`) | ${check.status} | ${check.findings} | ${check.source} |`,
    );
  }
  lines.push("");

  lines.push("## Not automated");
  lines.push("");
  for (const entry of report.notAutomated) {
    lines.push(`- \`${entry.id}\`: ${entry.detail}`);
  }
  lines.push("");

  return `${lines.join("\n").trim()}\n`;
}

export function writeReviewReport(report, { reportPath, markdownPath } = {}) {
  if (reportPath) {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (markdownPath) {
    mkdirSync(dirname(markdownPath), { recursive: true });
    writeFileSync(markdownPath, renderMarkdownReport(report));
  }
  return report;
}

export { clean };
