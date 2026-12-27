/**
 * Playwright fixture wiring for the WS2 review.
 *
 * Reuses the shared M1 fixture from test/fixtures/m1-console-fixture.mjs (its
 * documented public entry points) and intercepts the console's API calls in the
 * browser, so the review never contacts a live control plane or the sentinel
 * URLs injected through VITE_API_URL / CONTROL_PLANE_URL.
 */
import {
  M1_EPIC_ID,
  VIEWPORTS,
  buildConsoleFixture,
} from "../../test/fixtures/m1-console-fixture.mjs";

export { M1_EPIC_ID, VIEWPORTS, buildConsoleFixture };

export const FIXTURE_TOKEN = "m1-fixture-token";

export function buildReviewFixture(options = {}) {
  return buildConsoleFixture(options);
}

/**
 * Install same-origin API routing and fixture auth on a Playwright context.
 * `window.__SEOS__` points the console client at the page's own origin so the
 * intercepted /v1/** requests need no CORS preflight and never leave the page.
 */
export async function installFixtureRoutes(context, { fixture = buildReviewFixture() } = {}) {
  await context.addInitScript(
    ({ token }) => {
      window.__SEOS__ = { apiUrl: window.location.origin, token };
    },
    { token: FIXTURE_TOKEN },
  );

  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const result = fixture.resolveFixtureRequest({
      method: request.method(),
      pathname: url.pathname,
      search: url.search,
    });
    await route.fulfill({
      status: result.status,
      contentType: "application/json",
      body: JSON.stringify(result.body),
    });
  });

  // The console links Google Fonts in index.html; keep the review deterministic
  // and offline-safe by serving an empty stylesheet instead of waiting on it.
  await context.route("https://fonts.googleapis.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
  await context.route("https://fonts.gstatic.com/**", (route) => route.abort());

  return fixture;
}
