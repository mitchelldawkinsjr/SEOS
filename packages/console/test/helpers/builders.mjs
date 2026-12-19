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

/** Seed distinct running and approval-waiting epics using the public HTTP API. */
export async function seedEpicRows(control) {
  async function request(path, body) {
    const response = await control.request(path, body === undefined ? {} : { method: "POST", body });
    if (response.status !== 200) throw new Error(`${path}: ${response.status} ${JSON.stringify(response.body)}`);
    return response.body;
  }
  const fixtures = [];
  for (const [milestone, repo, approve] of [["M1", "fixture/alpha", true], ["M2", "fixture/beta", false]]) {
    const epic = await control.createEpic({
      title: `Epic ${repo}`,
      repoFullName: repo,
      objective: `Scope: src/**\n## Workstreams\n### ${milestone} — Release\n- [ ] First task\n- [ ] Second task\n`,
    });
    await request(`/v1/epics/${epic.id}/plan`, { milestone, includeReviewers: false });
    if (approve) await request(`/v1/epics/${epic.id}/approve`, { actor: "owner" });
    const path = `/v1/workstreams?epicId=${epic.id}`;
    if (approve) {
      const { workstreams } = await request(path);
      const ready = workstreams.find((stream) => stream.state === "ready");
      if (!ready) throw new Error("Expected a ready stream before pausing");
      await request(`/v1/workstreams/${ready.id}/pause`, { actor: "owner", reason: "Owner must confirm release" });
    }
    const { workstreams } = await request(path);
    const counts = {};
    for (const stream of workstreams) counts[stream.state] = (counts[stream.state] ?? 0) + 1;
    const { items } = await request("/v1/needs-you");
    const attention = items.filter((item) => item.epicId === epic.id);
    if (attention.length !== 1 || attention[0].kind !== (approve ? "paused" : "plan")) {
      throw new Error(`Unexpected owner attention for ${epic.id}: ${JSON.stringify(attention)}`);
    }
    fixtures.push({ id: epic.id, title: epic.title, repo, milestone, counts,
      ownerAttention: approve ? /paused|Owner must confirm release/i : /plan approval|awaiting approval/i });
  }
  return fixtures;
}
