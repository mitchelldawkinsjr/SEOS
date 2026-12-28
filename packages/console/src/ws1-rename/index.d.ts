export const EPICS_PAGE_TITLE: "Epics";
export const EPICS_ROUTE_NAME: "epics";
export const EPICS_ROUTE_PATH: "/epics";

export const LEGACY_PORTFOLIO_ROUTE_NAME: "portfolio";
export const LEGACY_PORTFOLIO_ROUTE_PATH: "/portfolio";

export const EPICS_NAV_ITEM: Readonly<{
  to: "/epics";
  label: "Epics";
  icon: "folder_managed";
}>;

export const LEGACY_PORTFOLIO_ROUTE: Readonly<{
  path: "portfolio";
  redirect: "/epics";
  replace: true;
}>;

export const EPICS_SUMMARY_PATH: "/v1/epics-summary";
export const LEGACY_PORTFOLIO_SUMMARY_PATH: "/v1/portfolio";
export const EPICS_SUMMARY_PATHS: readonly ["/v1/epics-summary", "/v1/portfolio"];

export function isLegacyPortfolioPath(pathname: string | null | undefined): boolean;
export function legacyPortfolioRedirectTarget(pathname: string | null | undefined): string | null;
export function isEpicsSummaryPath(pathname: string | null | undefined): boolean;
export function epicsSummaryRequestPath(): "/v1/epics-summary";
