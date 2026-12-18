import assert from "node:assert/strict";
import { test } from "node:test";
import { startControlPlane } from "../helpers/control-plane.mjs";

function epicIds(body) {
  return (body?.epics ?? []).map((epic) => epic.id);
}

test.skip(
  "AC-001: /v1/epics-summary serves the epic overview and /v1/portfolio remains an equal alias",
  async () => {
    const server = await startControlPlane();
    try {
      const unauthenticated = await server.request("/v1/epics-summary", {
        authToken: null,
      });
      assert.equal(
        unauthenticated.status,
        401,
        "unauthenticated callers must be refused on the new summary route",
      );
      const wrongToken = await server.request("/v1/portfolio", {
        authToken: "not-the-control-plane-token",
      });
      assert.equal(
        wrongToken.status,
        401,
        "a wrong bearer token must be refused on the legacy alias",
      );

      const first = await server.createEpic({
        title: "AC-001 first epic",
        objective: "exercises both summary endpoints",
      });
      const second = await server.createEpic({
        title: "AC-001 second epic",
        objective: "keeps the legacy epic list populated",
      });

      const summary = await server.request("/v1/epics-summary");
      const legacy = await server.request("/v1/portfolio");

      assert.equal(summary.status, 200, JSON.stringify(summary.body));
      assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
      assert.deepEqual(
        summary.body,
        legacy.body,
        "/v1/portfolio must stay an alias returning the same data as /v1/epics-summary",
      );

      const ids = epicIds(summary.body);
      assert.ok(ids.includes(first.id), "created epic missing from /v1/epics-summary");
      assert.ok(ids.includes(second.id), "created epic missing from the legacy alias");
      assert.equal(ids.length, 2, "each created epic appears once");
    } finally {
      await server.stop();
    }
  },
);
