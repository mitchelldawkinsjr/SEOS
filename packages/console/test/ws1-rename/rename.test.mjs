import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConsoleFixture } from "../fixtures/m1-console-fixture.mjs";
import {
  EPICS_NAV_ITEM,
  EPICS_PAGE_TITLE,
  EPICS_ROUTE_NAME,
  EPICS_ROUTE_PATH,
  EPICS_SUMMARY_PATH,
  EPICS_SUMMARY_PATHS,
  LEGACY_PORTFOLIO_ROUTE,
  LEGACY_PORTFOLIO_ROUTE_NAME,
  LEGACY_PORTFOLIO_ROUTE_PATH,
  LEGACY_PORTFOLIO_SUMMARY_PATH,
  epicsSummaryRequestPath,
  isEpicsSummaryPath,
  isLegacyPortfolioPath,
  legacyPortfolioRedirectTarget,
} from "../../src/ws1-rename/index.js";

test("WS1 console: Epics is the canonical page title, nav item and route", () => {
  assert.equal(EPICS_PAGE_TITLE, "Epics");
  assert.equal(EPICS_ROUTE_NAME, "epics");
  assert.equal(EPICS_ROUTE_PATH, "/epics");
  assert.deepEqual(EPICS_NAV_ITEM, {
    to: "/epics",
    label: "Epics",
    icon: "folder_managed",
  });
  assert.ok(Object.isFrozen(EPICS_NAV_ITEM));
  assert.doesNotMatch(
    `${EPICS_PAGE_TITLE} ${EPICS_NAV_ITEM.label}`,
    /portfolio/i,
    "visible Epics navigation copy must not say Portfolio",
  );
});

test("WS1 console: /portfolio stays registered as a replace redirect to /epics", () => {
  assert.equal(LEGACY_PORTFOLIO_ROUTE_NAME, "portfolio");
  assert.equal(LEGACY_PORTFOLIO_ROUTE_PATH, "/portfolio");
  assert.deepEqual(LEGACY_PORTFOLIO_ROUTE, {
    path: "portfolio",
    redirect: "/epics",
    replace: true,
  });
  assert.ok(Object.isFrozen(LEGACY_PORTFOLIO_ROUTE));
});

test("WS1 console: legacy portfolio links resolve to /epics and keep their suffix", () => {
  for (const path of ["/portfolio", "/portfolio/", "/portfolio?filter=draft", "/portfolio#top"]) {
    assert.equal(isLegacyPortfolioPath(path), true, path);
  }
  assert.equal(legacyPortfolioRedirectTarget("/portfolio"), "/epics");
  assert.equal(legacyPortfolioRedirectTarget("/portfolio/"), "/epics");
  assert.equal(
    legacyPortfolioRedirectTarget("/portfolio?filter=draft#top"),
    "/epics?filter=draft#top",
  );

  for (const path of ["/epics", "/portfolio-archive", "/", "", null, undefined]) {
    assert.equal(isLegacyPortfolioPath(path), false, String(path));
    assert.equal(legacyPortfolioRedirectTarget(path), null, String(path));
  }
});

test("WS1 API: /v1/epics-summary is canonical and /v1/portfolio is an equal alias route", () => {
  assert.equal(EPICS_SUMMARY_PATH, "/v1/epics-summary");
  assert.equal(LEGACY_PORTFOLIO_SUMMARY_PATH, "/v1/portfolio");
  assert.deepEqual(EPICS_SUMMARY_PATHS, ["/v1/epics-summary", "/v1/portfolio"]);
  assert.ok(Object.isFrozen(EPICS_SUMMARY_PATHS));
  assert.equal(epicsSummaryRequestPath(), "/v1/epics-summary");

  for (const path of [
    "/v1/epics-summary",
    "/v1/epics-summary/",
    "/v1/epics-summary?org=local",
    "/v1/portfolio",
    "/v1/portfolio?fresh=true",
  ]) {
    assert.equal(isEpicsSummaryPath(path), true, path);
  }
  for (const path of [
    "/v1/epics",
    "/v1/portfolio-archive",
    "/v1/epics-summary/extra",
    "/v1/epics/123",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isEpicsSummaryPath(path), false, String(path));
  }
});

test("WS1 fixture: canonical and legacy summary paths serve the same payload", () => {
  const fixture = buildConsoleFixture();
  const canonical = fixture.resolveFixtureRequest({ pathname: "/v1/epics-summary" });
  const legacy = fixture.resolveFixtureRequest({ pathname: "/v1/portfolio" });
  assert.equal(canonical.status, 200);
  assert.equal(legacy.status, 200);
  assert.deepEqual(canonical.body, legacy.body);
  for (const path of ["/v1/epics-summary/", "/v1/portfolio/", "/v1/portfolio?fresh=true"]) {
    const response = fixture.resolveFixtureRequest({ pathname: path });
    assert.equal(response.status, 200, path);
    assert.deepEqual(response.body, legacy.body, path);
  }
});
