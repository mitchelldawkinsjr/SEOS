/**
 * WS2 review contract: the two pages, the two capture sizes, severity vocabulary
 * and the checklist checks derived from packages/console/DESIGN.md and
 * packages/console/review/CHECKLIST.md.
 *
 * Kept dependency-free so the checklist can be imported by unit tests and by the
 * wiring stream without starting a browser.
 */
export const REVIEW_PAGES = Object.freeze(["runtime", "epic-workspace"]);

export const REVIEW_VIEWPORTS = Object.freeze([
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
]);

export const SEVERITIES = Object.freeze(["blocker", "should", "nice"]);

export const SEVERITY_RANK = Object.freeze({ blocker: 0, should: 1, nice: 2 });

/** The review routes inside the console SPA; the fixture epic id is substituted for epic-workspace. */
export function reviewRoutes(epicId = "epic-m1") {
  return {
    runtime: "/runtime",
    "epic-workspace": `/epics/${encodeURIComponent(epicId)}`,
  };
}

/**
 * Checklist catalog. Every finding points at one of these check ids (or at
 * `axe/<rule>` for an axe-core violation), and the report records pass/fail per
 * check so a reader can see which checks ran.
 */
export const REVIEW_CHECKLIST = Object.freeze([
  {
    id: "data-raw-placeholder",
    title: "No undefined, null, NaN or [object Object] in visible text",
    source: "CHECKLIST.md §2 Words; DESIGN.md Voice & Content Strategy",
    severity: "blocker",
  },
  {
    id: "data-raw-iso-timestamp",
    title: "Timestamps are readable, never raw ISO strings",
    source: "CHECKLIST.md §2 Words; DESIGN.md Numbers, dates and units",
    severity: "should",
  },
  {
    id: "data-raw-clock-time",
    title: "Times read as a formatted local time or relative age, not raw clock slices",
    source: "CHECKLIST.md §2 Words",
    severity: "should",
  },
  {
    id: "controls-unnamed-button",
    title: "Every visible button has a readable name",
    source: "CHECKLIST.md §5 Controls and access",
    severity: "blocker",
  },
  {
    id: "controls-duplicate-button-name",
    title: "Repeated row actions name their target",
    source: "CHECKLIST.md §5 Controls and access",
    severity: "should",
  },
  {
    id: "controls-primary-action-count",
    title: "At most one primary action competes for attention",
    source: "CHECKLIST.md §1 First glance; DESIGN.md Colors",
    severity: "should",
  },
  {
    id: "design-casing",
    title: "Buttons, labels and table headers use sentence case",
    source: "DESIGN.md Voice & Content Strategy (capitalisation)",
    severity: "should",
  },
  {
    id: "design-amber-reserved",
    title: "Amber is reserved for mock/no-spend, budget thresholds and waiting-on-human gates",
    source: "CHECKLIST.md §3 Colour and state; DESIGN.md Colors",
    severity: "should",
  },
  {
    id: "layout-horizontal-overflow",
    title: "Phone width (390px) does not scroll sideways",
    source: "CHECKLIST.md §4 Layout",
    severity: "blocker",
  },
  {
    id: "design-runtime-posture",
    title: "Runtime mode is visible without scrolling",
    source: "CHECKLIST.md §1 First glance",
    severity: "should",
  },
  {
    id: "layout-tabular-figures",
    title: "Numeric and timestamp cells use tabular figures",
    source: "CHECKLIST.md §4 Layout; DESIGN.md Numbers, dates and units",
    severity: "nice",
  },
  {
    id: "layout-numeric-alignment",
    title: "Numeric table columns are right-aligned",
    source: "CHECKLIST.md §4 Layout; DESIGN.md Numbers, dates and units",
    severity: "nice",
  },
  {
    id: "words-internal-id-label",
    title: "Rows lead with plain-language labels, not internal ids",
    source: "CHECKLIST.md §2 Words",
    severity: "should",
  },
  {
    id: "axe-core",
    title: "axe-core accessibility violations are listed by axe rule",
    source: "CHECKLIST.md §5 Controls and access (WCAG AA); DESIGN.md Colors",
    severity: "blocker",
  },
]);

/** Checks that need human/pixel judgement and are not claimed by the script. */
export const REVIEW_NOT_AUTOMATED = Object.freeze([
  {
    id: "visual-first-glance",
    detail:
      "Subjective 5-second scan of the screenshots (which item needs Mitchell, hierarchy beyond primary-button count).",
  },
  {
    id: "visual-overlap",
    detail:
      "Pixel-level overlap between long values beyond DOM bounding-box overflow measured by the layout checks.",
  },
]);
