/**
 * WS1 — Portfolio to Epics rename contract for the console.
 *
 * The shared console router, shell, Epics page and API client import these
 * values so the new names, the legacy /portfolio redirect and the canonical
 * /v1/epics-summary endpoint (with /v1/portfolio kept as an alias) stay in
 * one tested place. See WIRING.md for the shared-file wiring.
 */

export const EPICS_PAGE_TITLE = "Epics";
export const EPICS_ROUTE_NAME = "epics";
export const EPICS_ROUTE_PATH = "/epics";

export const LEGACY_PORTFOLIO_ROUTE_NAME = "portfolio";
export const LEGACY_PORTFOLIO_ROUTE_PATH = "/portfolio";

export const EPICS_NAV_ITEM = Object.freeze({
  to: EPICS_ROUTE_PATH,
  label: EPICS_PAGE_TITLE,
  icon: "folder_managed",
});

/** Props for the legacy route: `<Route path={...} element={<Navigate to={...} replace />} />`. */
export const LEGACY_PORTFOLIO_ROUTE = Object.freeze({
  path: LEGACY_PORTFOLIO_ROUTE_NAME,
  redirect: EPICS_ROUTE_PATH,
  replace: true,
});

export const EPICS_SUMMARY_PATH = "/v1/epics-summary";
export const LEGACY_PORTFOLIO_SUMMARY_PATH = "/v1/portfolio";
export const EPICS_SUMMARY_PATHS = Object.freeze([
  EPICS_SUMMARY_PATH,
  LEGACY_PORTFOLIO_SUMMARY_PATH,
]);

function normalizePathname(pathname) {
  const raw = String(pathname ?? "").trim();
  const withoutQuery = raw.split(/[?#]/, 1)[0] || "/";
  const trimmed = withoutQuery.replace(/\/+$/, "");
  return trimmed || "/";
}

/** True for /portfolio (with optional trailing slash, query or hash). */
export function isLegacyPortfolioPath(pathname) {
  return normalizePathname(pathname) === LEGACY_PORTFOLIO_ROUTE_PATH;
}

/**
 * Target for a legacy /portfolio URL, preserving its query/hash suffix.
 * Returns null when the pathname is not the legacy portfolio route.
 */
export function legacyPortfolioRedirectTarget(pathname) {
  if (!isLegacyPortfolioPath(pathname)) return null;
  const raw = String(pathname).trim();
  const suffixIndex = raw.search(/[?#]/);
  const suffix = suffixIndex >= 0 ? raw.slice(suffixIndex) : "";
  return `${EPICS_ROUTE_PATH}${suffix}`;
}

/** True for both GET /v1/epics-summary and its /v1/portfolio alias. */
export function isEpicsSummaryPath(pathname) {
  return EPICS_SUMMARY_PATHS.includes(normalizePathname(pathname));
}

/** Path the console API client should call for the epics overview. */
export function epicsSummaryRequestPath() {
  return EPICS_SUMMARY_PATH;
}
