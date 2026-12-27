import assert from "node:assert/strict";
import { test } from "node:test";
import { startControlPlane } from "../helpers/control-plane.mjs";

const ISO = /^\d{4}-\d{2}-\d{2}T/;

/** What /v1/portfolio has always returned. Checked on its own, so an alias that drops fields fails. */
function assertLegacyContract(body, created, label) {
  assert.equal(typeof body?.orgId, "string", `${label} must keep orgId`);
  assert.ok(body.orgId, `${label} must keep orgId`);

  assert.deepEqual(
    body.epics.map((epic) => epic.id).sort(),
    created.map((epic) => epic.id).sort(),
    `${label} must list each created epic once`,
  );
  for (const input of created) {
    const epic = body.epics.find((row) => row.id === input.id);
    const context = `${label} epic ${input.title}`;
    assert.equal(epic.orgId, body.orgId, `${context} must keep orgId`);
    assert.equal(typeof epic.repoId, "string", `${context} must keep repoId`);
    assert.equal(epic.repo, "local/sandbox", `${context} must keep repo`);
    assert.equal(epic.title, input.title, `${context} must keep title`);
    assert.equal(epic.objective, input.objective, `${context} must keep objective`);
    assert.equal(epic.state, "draft", `${context} must keep state`);
    assert.ok("githubIssueRef" in epic, `${context} must keep githubIssueRef`);
    assert.match(epic.createdAt, ISO, `${context} must keep createdAt`);
    assert.match(epic.updatedAt, ISO, `${context} must keep updatedAt`);
  }

  assert.equal(typeof body.budget?.meteredRemainingUsd, "number", `${label} must keep the budget left`);
  assert.equal(typeof body.budget.unknownExposureUsd, "number", `${label} must keep unknown exposure`);
  assert.equal(body.budget.freshness, "local", `${label} must keep budget freshness`);
  assert.ok("observedAt" in body.budget, `${label} must keep the budget time`);

  assert.equal(body.capabilities?.mode, "mock", `${label} must keep the running mode`);
  assert.equal(typeof body.capabilities.contractVersion, "string", `${label} must keep the contract version`);
  assert.equal(typeof body.capabilities.autoMerge, "boolean", `${label} must keep autoMerge`);
  assert.equal(body.capabilities.adapters?.runtime, "mock", `${label} must keep the adapters`);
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

      const created = [];
      for (const input of [
        { title: "AC-001 first epic", objective: "exercises both summary endpoints" },
        { title: "AC-001 second epic", objective: "keeps the legacy epic list populated" },
      ]) {
        created.push({ ...input, id: (await server.createEpic(input)).id });
      }

      const summary = await server.request("/v1/epics-summary");
      const legacy = await server.request("/v1/portfolio");

      assert.equal(summary.status, 200, JSON.stringify(summary.body));
      assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
      assertLegacyContract(legacy.body, created, "/v1/portfolio");
      assertLegacyContract(summary.body, created, "/v1/epics-summary");
      assert.deepEqual(
        summary.body,
        legacy.body,
        "/v1/portfolio must stay an alias returning the same data as /v1/epics-summary",
      );
    } finally {
      await server.stop();
    }
  },
);
