import assert from "node:assert/strict";
import { test } from "node:test";
import { startControlPlane } from "../helpers/control-plane.mjs";

const ISO = /^\d{4}-\d{2}-\d{2}T/;

// Literal values a fresh mock control plane reports; never read from the server under test.
const ORG_ID = "org_local";
const BUDGET = { meteredRemainingUsd: 50, unknownExposureUsd: 0, freshness: "local" };
const CAPABILITIES = {
  mode: "mock",
  contractVersion: "2.0.0-0",
  autoMerge: false,
  autoScope: false,
  meteredEnabled: false,
  warmingEnabled: false,
  adapters: { runtime: "mock", github: "mock" },
};

/** Every expected field must be there with its value; new fields are allowed. */
function assertFields(actual, expected, label) {
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(actual?.[key], value, `${label} must keep ${key}`);
  }
}

/** What /v1/portfolio has always returned. Checked on its own, so an alias that drops fields fails. */
function assertLegacyContract(body, created, label) {
  assert.equal(body?.orgId, ORG_ID, `${label} must keep orgId`);

  assert.deepEqual(
    body.epics.map((epic) => epic.id).sort(),
    created.map((epic) => epic.id).sort(),
    `${label} must list each created epic once`,
  );
  for (const input of created) {
    const epic = body.epics.find((row) => row.id === input.id);
    const context = `${label} epic ${input.title}`;
    assertFields(
      epic,
      {
        orgId: ORG_ID,
        repo: "local/sandbox",
        title: input.title,
        objective: input.objective,
        state: "draft",
        githubIssueRef: input.githubIssueRef,
      },
      context,
    );
    assert.match(epic.repoId, /^repo_/, `${context} must keep repoId`);
    assert.match(epic.createdAt, ISO, `${context} must keep createdAt`);
    assert.match(epic.updatedAt, ISO, `${context} must keep updatedAt`);
  }

  assertFields(body.budget, BUDGET, `${label} budget`);
  assert.match(body.budget.observedAt, ISO, `${label} budget must keep observedAt`);

  assertFields(body.capabilities, CAPABILITIES, `${label} capabilities`);
  // Their contents follow the environment and catalogs, so only their presence is pinned.
  for (const key of ["cezar", "opencode", "subscriptions", "ownerBudget", "notes"]) {
    assert.ok(body.capabilities[key], `${label} capabilities must keep ${key}`);
  }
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
        {
          title: "AC-001 first epic",
          objective: "exercises both summary endpoints",
          githubIssueRef: "local/sandbox#7",
        },
        {
          title: "AC-001 second epic",
          objective: "keeps the legacy epic list populated",
          githubIssueRef: null,
        },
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
