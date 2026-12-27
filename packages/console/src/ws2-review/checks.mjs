/**
 * Pure checklist evaluator for one reviewed page/size.
 *
 * Every finding has page, size, severity (blocker | should | nice), check,
 * panel, detail and fix. Details contain only deterministic page facts (no
 * dates, ports or timings) so re-running the review reproduces the same rows.
 */
import { SEVERITIES, SEVERITY_RANK } from "./constants.mjs";

const clean = (value) => String(value == null ? "" : value).replace(/\s+/g, " ").trim();

const unique = (values) => {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
};

const asciiSort = (values) => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const AMBER_ALLOWED =
  /(waiting[_\s-]?human|human[_\s-]?(?:gate|approval)|approval|mock|no[-\s]?spend|budget|threshold|parked)/i;
const NUMERIC_HEADER =
  /^(progress|count|total|tokens?|cost|spent|spend|usd|budget|runs?|prs?|number|seconds?|ms)$/i;
const INTERNAL_ID = /^(?:launch|epic|ws|run|ses|session|attempt|evt|event|job|task)-[a-z0-9][a-z0-9-]*$/i;

function makeFinding(base, id, severity, panel, detail, fix) {
  if (!SEVERITIES.includes(severity)) {
    throw new Error(`Invalid severity "${severity}" for ${id}`);
  }
  return {
    page: base.page,
    size: base.size,
    severity,
    check: id,
    category: id.split("-")[0],
    panel,
    detail,
    fix,
  };
}

export function evaluateSnapshot({ page, size, snapshot }) {
  const base = { page, size };
  const findings = [];
  const layout = snapshot?.layout || {};
  const text = snapshot?.text || {};
  const controls = snapshot?.controls || {};
  const design = snapshot?.design || {};
  const tables = Array.isArray(snapshot?.tables) ? snapshot.tables : [];

  const push = (id, severity, panel, detail, fix) =>
    findings.push(makeFinding(base, id, severity, panel, detail, fix));

  // —— Words / data display ——
  const placeholders = unique(text.rawPlaceholders || []);
  if (placeholders.length) {
    push(
      "data-raw-placeholder",
      "blocker",
      "Page text",
      `Visible text contains raw placeholder values: ${placeholders.join(", ")}.`,
      `Render missing or malformed values as "unknown" or "—" instead of raw values.`,
    );
  }

  const iso = unique(text.rawIsoTimestamps || []);
  if (iso.length) {
    push(
      "data-raw-iso-timestamp",
      "should",
      "Page text",
      `Timestamps are shown as raw ISO strings: ${iso.join(", ")}.`,
      `Format timestamps with the shared when formatter (for example "Dec 26, 2026, 2:59 PM").`,
    );
  }

  const clocks = unique(text.rawClockTimes || []);
  if (clocks.length) {
    push(
      "data-raw-clock-time",
      "should",
      "Page text",
      `Visible times use raw 24-hour clock slices: ${clocks.join(", ")}.`,
      "Format event times with the shared timestamp formatter or show their relative age.",
    );
  }

  // —— Controls ——
  const buttons = Array.isArray(controls.buttons) ? controls.buttons : [];
  const unnamed = buttons.filter((button) => {
    const label = clean(button.ariaLabel) || clean(button.source) || clean(button.text) || clean(button.title);
    return !label;
  });
  if (unnamed.length) {
    const descriptors = unique(
      unnamed.map((button) => {
        const cls = clean(button.className).split(/\s+/).filter(Boolean)[0];
        return `${button.tag || "button"}${cls ? `.${cls}` : ""}`;
      }),
    );
    push(
      "controls-unnamed-button",
      "blocker",
      "Controls",
      `${unnamed.length} visible button(s) have no readable name: ${descriptors.join("; ")}.`,
      "Add visible text or an aria-label that says what the button does.",
    );
  }

  const duplicateCounts = new Map();
  for (const button of buttons) {
    if (button.tag !== "button" || button.inMain === false) continue;
    const name = clean(button.ariaLabel) || clean(button.source) || clean(button.text) || clean(button.title);
    if (!name) continue;
    duplicateCounts.set(name, (duplicateCounts.get(name) || 0) + 1);
  }
  const duplicates = [...duplicateCounts.entries()]
    .filter(([, count]) => count > 1)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (duplicates.length) {
    push(
      "controls-duplicate-button-name",
      "should",
      "Controls",
      `Repeated row actions share the same accessible name without context: ${duplicates
        .map(([name, count]) => `"${name}" ×${count}`)
        .join(", ")}.`,
      `Include the target row in each button's name (for example "Attach launch A" or "Pause stream C").`,
    );
  }

  const primaries = unique(controls.primaryButtons || []);
  if (primaries.length > 1) {
    push(
      "controls-primary-action-count",
      "should",
      "Page actions",
      `Multiple primary buttons compete for the main action: ${primaries.join(", ")}.`,
      "Keep one primary action per view and make the competing action secondary.",
    );
  }

  // —— DESIGN.md typography / colour ——
  if (design.postureVisible === false) {
    push(
      "design-runtime-posture",
      "should",
      "Command bar",
      "The runtime mode is missing or outside the initial viewport.",
      "Keep the runtime mode visible without scrolling.",
    );
  }
  const actionLabels = Array.isArray(controls.actionLabels) ? controls.actionLabels : [];
  const tableHeaders = Array.isArray(controls.tableHeaders) ? controls.tableHeaders : [];
  const uppercaseActions = actionLabels.filter(
    (label) => /[a-z]/.test(label.source) && String(label.transform).toLowerCase() === "uppercase",
  );
  const uppercaseHeaders = tableHeaders.filter(
    (header) => /[a-z]/.test(header.source) && String(header.transform).toLowerCase() === "uppercase",
  );
  if (uppercaseActions.length || uppercaseHeaders.length) {
    const examples = unique([...uppercaseActions, ...uppercaseHeaders].map((item) => item.source)).slice(0, 6);
    push(
      "design-casing",
      "should",
      "Typography",
      `${uppercaseActions.length} action label(s) and ${uppercaseHeaders.length} table header(s) render in all capitals via text-transform (e.g. ${examples.join(", ")}); DESIGN.md asks for sentence case outside compact telemetry keys.`,
      "Drop text-transform: uppercase from action buttons and table headers; keep uppercase for compact telemetry keys only.",
    );
  }

  const amberPills = Array.isArray(design.amberPills) ? design.amberPills : [];
  const misusedAmber = [];
  const seenAmber = new Set();
  for (const pill of amberPills) {
    const label = clean(pill.text);
    if (!label || AMBER_ALLOWED.test(label)) continue;
    const entry = `${clean(pill.panel) || "Page"}: "${label}"`;
    if (seenAmber.has(entry)) continue;
    seenAmber.add(entry);
    misusedAmber.push(entry);
  }
  if (misusedAmber.length) {
    push(
      "design-amber-reserved",
      "should",
      "Status pills",
      `Amber pills highlight non-gate states (${misusedAmber.join("; ")}); DESIGN.md reserves amber for mock/no-spend posture, budget thresholds, and waiting-on-human gates.`,
      "Use neutral or emerald pills for informational states and keep amber for mock/no-spend, budget thresholds and human gates.",
    );
  }

  // —— Layout / data display ——
  const overflow = Number(layout.horizontalOverflow || 0);
  if (overflow > 1) {
    const panels = unique(layout.overflowingPanels || []);
    push(
      "layout-horizontal-overflow",
      "blocker",
      panels.length === 1 ? panels[0] : "Layout",
      `Page content is wider than the ${layout.viewportWidth || "phone"}px viewport and scrolls sideways; overflowing regions: ${
        panels.length ? panels.join(", ") : "page body"
      }.`,
      "Constrain long values and wrap wide tables in a horizontal scroll container or switch them to cards at phone width.",
    );
  }

  const numericIssues = [];
  const figureIssues = [];
  const internalIdIssues = [];
  for (const table of tables) {
    const panel = clean(table.panel) || "Table";
    const columns = Array.isArray(table.columns) ? table.columns : [];
    for (const column of columns) {
      const header = clean(column.header);
      if (column.missingTabularFigures && (NUMERIC_HEADER.test(header) || /^when$/i.test(header))) {
        figureIssues.push(`${panel}: "${header}"`);
      }
      if (!NUMERIC_HEADER.test(header)) continue;
      const aligns = unique(column.aligns || []);
      const misaligned = aligns.filter((align) => !/^(right|end)$/i.test(String(align)));
      if (aligns.length && misaligned.length) {
        numericIssues.push(`${panel}: "${header}" (${misaligned.join("/")})`);
      }
    }
    const ids = unique(
      (Array.isArray(table.firstColumn) ? table.firstColumn : []).filter((value) =>
        INTERNAL_ID.test(clean(value)),
      ),
    );
    if (ids.length) {
      const header = clean((table.headers || [])[0]) || "first column";
      internalIdIssues.push(`${panel} "${header}" (${ids.slice(0, 3).join(", ")})`);
    }
  }
  if (figureIssues.length) {
    push(
      "layout-tabular-figures",
      "nice",
      "Tables",
      `Numeric or timestamp cells lack tabular-nums: ${figureIssues.join("; ")}.`,
      "Apply font-variant-numeric: tabular-nums to these cells.",
    );
  }
  if (numericIssues.length) {
    push(
      "layout-numeric-alignment",
      "nice",
      "Tables",
      `Numeric table columns are not right-aligned: ${numericIssues.join("; ")}.`,
      "Right-align numeric columns and keep tabular figures.",
    );
  }
  if (internalIdIssues.length) {
    push(
      "words-internal-id-label",
      "should",
      "Tables",
      `Table rows lead with internal IDs instead of plain-language labels: ${internalIdIssues.join("; ")}.`,
      "Lead each row with the workstream or human title and keep internal IDs in small monospace metadata.",
    );
  }

  return sortFindings(findings);
}

export function sortFindings(findings, pageOrder = ["runtime", "epic-workspace"], sizeOrder = ["desktop", "phone"]) {
  const pageIndex = (page) => (pageOrder.includes(page) ? pageOrder.indexOf(page) : pageOrder.length);
  const sizeIndex = (size) => (sizeOrder.includes(size) ? sizeOrder.indexOf(size) : sizeOrder.length);
  return [...findings].sort((a, b) => {
    const byPage = pageIndex(a.page) - pageIndex(b.page);
    if (byPage) return byPage;
    const bySize = sizeIndex(a.size) - sizeIndex(b.size);
    if (bySize) return bySize;
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity) return bySeverity;
    const aKey = `${a.check}|${a.panel}|${a.detail}|${a.rule || ""}`;
    const bKey = `${b.check}|${b.panel}|${b.detail}|${b.rule || ""}`;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });
}

export { asciiSort };
