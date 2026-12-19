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
      for (const path of ["/v1/epics-summary", "/v1/portfolio"]) {
        for (const authToken of [null, "not-the-control-plane-token"]) {
          const refused = await server.request(path, { authToken });
          assert.equal(refused.status, 401, `${path} must refuse invalid authentication`);
          assert.equal(refused.body?.epics, undefined, `${path} must not disclose epic data`);
        }
      }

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
