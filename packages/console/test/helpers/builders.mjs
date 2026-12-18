import { randomUUID } from "node:crypto";

const DEFAULT_REPO = "local/sandbox";

/** Unique visible label so tests can assert on rows without relying on order. */
export function uniqueLabel(prefix = "epic") {
  return `${prefix} ${randomUUID().slice(0, 8)}`;
}

/** Body accepted by POST /v1/epics; override any field per test. */
export function makeEpicInput(overrides = {}) {
  const title = overrides.title ?? uniqueLabel("Epic");
  return {
    title,
    objective: `Acceptance fixture for ${title}`,
    repoFullName: DEFAULT_REPO,
    ...overrides,
  };
}

/** Console EpicSummary fixture for UI/unit tests that cannot boot the server. */
export function makeEpicSummary(overrides = {}) {
  const id = overrides.id ?? `epic_${randomUUID().slice(0, 8)}`;
  return {
    id,
    title: uniqueLabel("Epic"),
    status: "draft",
    repo: DEFAULT_REPO,
    githubUrl: null,
    budgetMicros: null,
    actualCostMicros: null,
    estimatedCostMicros: null,
    awaitingApproval: false,
    blocked: false,
    workstreamCount: 0,
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

/** Console Workstream fixture for UI/unit tests. */
export function makeWorkstream(overrides = {}) {
  const key = overrides.key ?? "A";
  return {
    id: overrides.id ?? `ws_${randomUUID().slice(0, 8)}`,
    epicId: "epic_fixture",
    key,
    title: `Fixture stream ${key}`,
    status: "draft",
    state: "draft",
    role: "implementer",
    branch: null,
    prUrl: null,
    scopeGlobs: [],
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

/** Payload shape served by /v1/epics-summary and the /v1/portfolio alias. */
export function makeEpicsSummary(epics = [], overrides = {}) {
  return {
    epics: epics.map((epic) => makeEpicSummary(epic)),
    asOf: "2026-12-17T00:00:00.000Z",
    stale: false,
    ...overrides,
  };
}
