import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConsoleApp } from "../helpers/console-app.mjs";

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

test.skip(
  "AC-001: the console Epics page renders at /epics with Epics navigation and no Portfolio copy",
  async () => {
    const app = await loadConsoleApp();
    try {
      const html = app.renderPath("/epics");
      const text = visibleText(html);

      assert.match(
        html,
        /<h1[^>]*>\s*Epics\s*<\/h1>/,
        "the /epics route must render the Epics page title",
      );

      const primaryNav =
        html.match(/<nav[^>]*aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/i)?.[1] ?? "";
      assert.ok(primaryNav, "primary navigation must render");
      assert.match(
        primaryNav,
        /href="\/epics"/,
        "primary navigation must link to /epics",
      );
      assert.doesNotMatch(
        primaryNav,
        /portfolio/i,
        "primary navigation must not still label a Portfolio destination",
      );
      assert.doesNotMatch(
        text,
        /portfolio/i,
        "no visible copy on the Epics page may still say Portfolio",
      );
    } finally {
      app.dispose();
    }
  },
);

test.skip(
  "AC-001: /portfolio redirects to /epics and /epics renders the Epics page",
  async () => {
    const app = await loadConsoleApp();
    try {
      const routes = app.routes();
      const portfolio = routes.find((route) => route.path === "portfolio");
      assert.ok(portfolio, "the legacy /portfolio route must remain registered");
      assert.equal(
        portfolio.redirect,
        "/epics",
        "/portfolio must redirect old links to /epics",
      );
      assert.equal(
        portfolio.replace,
        true,
        "the /portfolio redirect must replace history so Back does not bounce",
      );

      const epics = routes.find((route) => route.path === "epics");
      assert.ok(epics, "the /epics route must be registered");
      assert.equal(
        epics.component,
        "EpicsPage",
        "/epics must render the Epics page",
      );
    } finally {
      app.dispose();
    }
  },
);
