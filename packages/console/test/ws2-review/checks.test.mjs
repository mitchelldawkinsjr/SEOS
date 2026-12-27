import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateSnapshot, sortFindings } from "../../src/ws2-review/checks.mjs";
import {
  AXE_CORE_VERSION,
  axeViolationsToFindings,
  loadAxeSource,
  normalizeAxeResult,
} from "../../src/ws2-review/axe.mjs";
import {
  buildReviewReport,
  renderMarkdownReport,
} from "../../src/ws2-review/report.mjs";
import { REVIEW_CHECKLIST, SEVERITIES } from "../../src/ws2-review/constants.mjs";

function snapshot(parts = {}) {
  const base = {
    layout: {
      viewportWidth: 1440,
      scrollWidth: 1440,
      horizontalOverflow: 0,
      overflowingPanels: [],
    },
    text: { rawPlaceholders: [], rawIsoTimestamps: [], rawClockTimes: [] },
    controls: { buttons: [], actionLabels: [], tableHeaders: [], primaryButtons: [] },
    design: { amberPills: [] },
    tables: [],
  };
  return {
    layout: { ...base.layout, ...(parts.layout || {}) },
    text: { ...base.text, ...(parts.text || {}) },
    controls: { ...base.controls, ...(parts.controls || {}) },
    design: { ...base.design, ...(parts.design || {}) },
    tables: parts.tables || base.tables,
  };
}

test("WS2 checks first-glance posture and tabular figures independently of alignment", () => {
  const input = {
    page: "runtime",
    size: "phone",
    snapshot: snapshot({
      design: { postureVisible: false },
      tables: [{
        panel: "Launches",
        columns: [
          { header: "When", missingTabularFigures: true },
          { header: "Cost", aligns: ["right"], missingTabularFigures: false },
        ],
      }],
    }),
  };
  const findings = evaluateSnapshot(input);
  assert.deepEqual(findings.map(({ check, severity }) => [check, severity]), [
    ["design-runtime-posture", "should"],
    ["layout-tabular-figures", "nice"],
  ]);
  assert.match(findings[1].detail, /Launches: "When"/);
  assert.deepEqual(evaluateSnapshot(input), findings);
});

test("WS2 checklist reports every violation with page, size, severity and a deterministic detail", () => {
  const bad = snapshot({
    layout: {
      viewportWidth: 390,
      scrollWidth: 657,
      horizontalOverflow: 267,
      overflowingPanels: ["Remote launch queue"],
    },
    text: {
      rawPlaceholders: ["undefined", "NaN"],
      rawIsoTimestamps: ["2026-12-26T20:00:00.000Z"],
      rawClockTimes: ["19:58:00"],
    },
    controls: {
      buttons: [
        { tag: "button", text: "", source: "", ariaLabel: "", title: "", inMain: true, className: "btn icon" },
        { tag: "button", text: "Attach", source: "Attach", ariaLabel: "", title: "", inMain: true, className: "btn" },
        { tag: "button", text: "Attach", source: "Attach", ariaLabel: "", title: "", inMain: true, className: "btn" },
      ],
      actionLabels: [{ kind: "action", source: "Approve plan", transform: "uppercase" }],
      tableHeaders: [{ kind: "table-header", source: "Progress", transform: "uppercase" }],
      primaryButtons: ["Approve plan", "Resume"],
    },
    design: {
      amberPills: [
        { text: "claimed", panel: "Remote launch queue" },
        { text: "waiting_human", panel: "Workstreams" },
      ],
    },
    tables: [
      {
        panel: "Milestones",
        headers: ["Milestone", "Progress"],
        firstColumn: ["M0 Console scaffold"],
        columns: [
          { header: "Milestone", aligns: ["left"] },
          { header: "Progress", aligns: ["left"] },
        ],
      },
      {
        panel: "Remote launch queue",
        headers: ["Launch", "State"],
        firstColumn: ["launch-m1-live"],
        columns: [
          { header: "Launch", aligns: ["left"] },
          { header: "State", aligns: ["left"] },
        ],
      },
    ],
  });

  const findings = evaluateSnapshot({ page: "runtime", size: "phone", snapshot: bad });
  assert.deepEqual(
    findings.map((finding) => finding.check).sort(),
    [
      "controls-duplicate-button-name",
      "controls-primary-action-count",
      "controls-unnamed-button",
      "data-raw-clock-time",
      "data-raw-iso-timestamp",
      "data-raw-placeholder",
      "design-amber-reserved",
      "design-casing",
      "layout-horizontal-overflow",
      "layout-numeric-alignment",
      "words-internal-id-label",
    ],
  );

  for (const finding of findings) {
    assert.equal(finding.page, "runtime");
    assert.equal(finding.size, "phone");
    assert.ok(SEVERITIES.includes(finding.severity), `bad severity ${finding.severity}`);
    assert.ok(finding.detail.length > 0, `missing detail for ${finding.check}`);
    assert.ok(finding.fix.length > 0, `missing fix for ${finding.check}`);
    assert.ok(finding.panel.length > 0, `missing panel for ${finding.check}`);
  }

  const overflow = findings.find((finding) => finding.check === "layout-horizontal-overflow");
  assert.equal(overflow.severity, "blocker");
  assert.match(overflow.detail, /Remote launch queue/);

  const amber = findings.find((finding) => finding.check === "design-amber-reserved");
  assert.match(amber.detail, /"claimed"/);
  assert.doesNotMatch(amber.detail, /waiting_human/);

  const unnamed = findings.find((finding) => finding.check === "controls-unnamed-button");
  assert.equal(unnamed.severity, "blocker");
  assert.match(unnamed.detail, /button\.btn/);

  const duplicate = findings.find((finding) => finding.check === "controls-duplicate-button-name");
  assert.match(duplicate.detail, /"Attach" ×2/);

  const numeric = findings.find((finding) => finding.check === "layout-numeric-alignment");
  assert.equal(numeric.severity, "nice");
  assert.match(numeric.detail, /Milestones: "Progress" \(left\)/);

  const internal = findings.find((finding) => finding.check === "words-internal-id-label");
  assert.match(internal.detail, /launch-m1-live/);

  // Same snapshot -> identical rows regardless of input ordering.
  assert.deepEqual(
    findings,
    sortFindings(evaluateSnapshot({ page: "runtime", size: "phone", snapshot: bad })),
  );
  assert.deepEqual(
    evaluateSnapshot({ page: "runtime", size: "desktop", snapshot: snapshot() }),
    [],
  );
});

test("WS2 amber check allows mock/no-spend, budget thresholds and human gates only", () => {
  const clean = evaluateSnapshot({
    page: "epic-workspace",
    size: "desktop",
    snapshot: snapshot({
      design: {
        amberPills: [
          { text: "mock", panel: "Command bar" },
          { text: "no-spend", panel: "Command bar" },
          { text: "budget threshold", panel: "Economics" },
          { text: "waiting_human", panel: "Workstreams" },
          { text: "waiting for human approval", panel: "Needs you" },
        ],
      },
    }),
  });
  assert.deepEqual(clean, []);

  const flagged = evaluateSnapshot({
    page: "epic-workspace",
    size: "desktop",
    snapshot: snapshot({
      design: {
        amberPills: [
          { text: "next", panel: "Milestones" },
          { text: "ready", panel: "Workstreams" },
        ],
      },
    }),
  });
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].check, "design-amber-reserved");
  assert.match(flagged[0].detail, /Milestones: "next"/);
  assert.match(flagged[0].detail, /Workstreams: "ready"/);
});

test("WS2 axe normalization keeps axe rule ids, impact and deterministic tags/nodes", () => {
  assert.equal(AXE_CORE_VERSION, "4.11.4");
  const source = loadAxeSource();
  assert.match(source, /axe/);

  const raw = {
    version: "4.11.4",
    violations: [
      {
        id: "button-name",
        impact: "serious",
        help: "Buttons must have discernible text",
        helpUrl: "https://dequeuniversity.com/rules/axe/4.11/button-name",
        tags: ["wcag2a", "cat.name-role-value"],
        nodes: [{ target: ["main > button"], impact: "serious" }],
      },
    ],
  };
  const normalized = normalizeAxeResult(raw);
  assert.deepEqual(normalized.violations[0].tags, ["cat.name-role-value", "wcag2a"]);
  assert.equal(normalized.violations[0].rule, "button-name");
  assert.deepEqual(normalized.violations[0].nodes, [
    { target: "main > button", impact: "serious" },
  ]);

  const findings = axeViolationsToFindings({
    page: "runtime",
    size: "desktop",
    axe: normalized,
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "button-name");
  assert.equal(findings[0].severity, "blocker");
  assert.equal(findings[0].page, "runtime");
  assert.equal(findings[0].size, "desktop");
  assert.match(findings[0].detail, /axe-core rule "button-name"/);
});

test("WS2 report exposes reviewed coverage, findings and axe runs by rule", () => {
  const normalizedAxe = normalizeAxeResult({
    version: "4.11.4",
    violations: [
      {
        id: "color-contrast",
        impact: "serious",
        help: "Elements must meet minimum color contrast ratio thresholds",
        helpUrl: "https://dequeuniversity.com/rules/axe/4.11/color-contrast",
        tags: ["wcag143"],
        nodes: [{ target: ["main > p"], impact: "serious" }],
      },
    ],
  });
  const axeRun = { page: "runtime", size: "desktop", engine: "axe-core", ...normalizedAxe };
  const findings = [
    ...evaluateSnapshot({
      page: "runtime",
      size: "phone",
      snapshot: snapshot({
        layout: {
          viewportWidth: 390,
          scrollWidth: 657,
          horizontalOverflow: 267,
          overflowingPanels: ["Remote launch queue"],
        },
      }),
    }),
    ...axeViolationsToFindings({ page: "runtime", size: "desktop", axe: normalizedAxe }),
  ];
  const report = buildReviewReport({
    reviewed: [
      { page: "runtime", size: "desktop", path: "/runtime" },
      { page: "runtime", size: "phone", path: "/runtime" },
      { page: "epic-workspace", size: "desktop", path: "/epics/epic-m1" },
      { page: "epic-workspace", size: "phone", path: "/epics/epic-m1" },
    ],
    findings,
    axe: [
      axeRun,
      { page: "runtime", size: "phone", engine: "axe-core", version: "4.11.4", violations: [] },
      { page: "epic-workspace", size: "desktop", engine: "axe-core", version: "4.11.4", violations: [] },
      { page: "epic-workspace", size: "phone", engine: "axe-core", version: "4.11.4", violations: [] },
    ],
  });

  assert.equal(report.reviewed.length, 4);
  assert.equal(report.findings.length, 2);
  assert.equal(report.axe.length, 4);
  assert.ok(report.axe.every((run) => Array.isArray(run.violations)));
  assert.deepEqual(report.summary.axeRules, ["color-contrast"]);
  assert.equal(
    report.checklist.find((check) => check.id === "layout-horizontal-overflow").status,
    "failed",
  );
  assert.equal(report.checklist.find((check) => check.id === "axe-core").status, "failed");
  assert.equal(
    report.checklist.find((check) => check.id === "data-raw-placeholder").status,
    "passed",
  );
  assert.equal(report.checklist.length, REVIEW_CHECKLIST.length);

  const markdown = renderMarkdownReport(report);
  assert.match(markdown, /`color-contrast`/);
  assert.match(markdown, /layout-horizontal-overflow/);
  assert.match(markdown, /Not automated/);
});
