import assert from "node:assert/strict";
import { test } from "node:test";
import { planDigest } from "@seos/execution-contracts";
import {
  allocateKeys,
  needsPlanSeed,
  resolveMilestoneId,
  runtimeRoots,
  seedPlanFromEpic,
} from "../../src/v2/seed-plan.mjs";

test("needsPlanSeed true for empty payloads", () => {
  assert.equal(needsPlanSeed(undefined), true);
  assert.equal(needsPlanSeed({}), true);
  assert.equal(needsPlanSeed({ objective: "x" }), true);
  assert.equal(needsPlanSeed({ workstreams: [] }), true);
  assert.equal(needsPlanSeed({ milestone: "M1" }), true);
  assert.equal(
    needsPlanSeed({ workstreams: [{ key: "A", title: "t" }] }),
    false
  );
});

test("allocateKeys skips used letters", () => {
  assert.deepEqual(allocateKeys(["A", "B", "C", "D"], 2), ["E", "F"]);
});

test("resolveMilestoneId picks first incomplete", () => {
  const objective = `### M0 — done
- [x] a
### M1 — next
- [ ] b
### M2 — later
- [ ] c
`;
  assert.equal(resolveMilestoneId(objective), "M1");
  assert.equal(resolveMilestoneId(objective, { milestone: "M2" }), "M2");
});

test("seedPlanFromEpic prefers incomplete milestone and non-colliding keys", () => {
  const plan = seedPlanFromEpic(
    {
      title: "EPIC V2",
      repo: "mitchelldawkinsjr/360web-lead-engine",
      objective: `Intro

Suggested repo layout: apps/dashboard, apps/api; packages/domain; workflows, migrations, tests, docs.

### M0 — Contracts, threat model and V1 baseline
- [x] Add AGENTS.md and V2 architecture/ADRs
- [x] Inventory existing workflow contracts
- [x] Agree with L&O on ZIP shape
- [x] Define provider-independent artifact contract
- [x] Record owner decisions on pilot budget

### M1 — Lead platform and dashboard
- [ ] Workspace-scoped D1 schema and admin API
- [ ] Preserve public contact verification
- [ ] Adapt n8n to idempotent ingest
- [ ] Support search/filter and review queues
- [ ] Acceptance: fixture migration and legacy tests

### M2 — Website generation
- [ ] Templates
`,
    },
    { usedKeys: ["A", "B", "C", "D"], includeReviewers: true }
  );

  assert.match(plan.objective, /Seeded M1/);
  assert.equal(plan.seed.milestone, "M1");
  const impl = plan.workstreams.filter((w) => w.role !== "reviewer");
  const rev = plan.workstreams.filter((w) => w.role === "reviewer");
  assert.equal(impl.length, 7); // 4 bullets + app scaffold + acceptance tests + wiring stream for shared files
  assert.equal(rev.length, 7);
  assert.equal(impl[0].key, "E");
  assert.ok(plan.dependencies.some((d) => d.from === "E" && d.to === rev[0].key));
  assert.deepEqual(impl[0].scopeGlobs, ["apps/api/src/workspace-scoped/**", "apps/api/test/workspace-scoped/**"], "the D1 schema/admin API bullet lands in the app, not src/<slug>");
  assert.ok(impl.slice(0, 4).every((w) => w.deliverable === "runtime"));
  assert.equal(impl[4].deliverable, "scaffold");
  // Verification first: the tests stream follows the scaffold and every runtime slice waits for it.
  assert.equal(impl[5].role, "verification-author");
  assert.equal(impl[5].deliverable, "tests");
  assert.match(impl[5].task, /AC-001[\s\S]*skipped[\s\S]*property-based/);
  assert.ok(plan.dependencies.some((d) => d.from === impl[4].key && d.to === impl[5].key));
  for (const s of impl.slice(0, 4)) assert.ok(plan.dependencies.some((d) => d.from === impl[5].key && d.to === s.key), s.key);
  assert.match(impl[0].task, new RegExp(`from stream ${impl[5].key}`));
  assert.ok(impl[5].scopeGlobs.every((g) => /test/.test(g)), "tests stream writes only tests");
  assert.ok(impl.at(-1).scopeGlobs.includes("README.md"));
  assert.match(impl.at(-1).task, /index, router, app config and migration files it adds or reuses[\s\S]*Confirm the links resolve[\s\S]*existing CI entry point/);
  assert.deepEqual(impl.at(-1).acceptance, ["AC-001"], "the wiring stream owns the milestone's acceptance");
});

test("seedPlanFromEpic explicit M0 with empty usedKeys", () => {
  const plan = seedPlanFromEpic(
    {
      title: "EPIC V2",
      repo: "mitchelldawkinsjr/360web-lead-engine",
      objective: `### M0 — Contracts
- [ ] Add AGENTS.md
- [ ] Inventory contracts
`,
    },
    { milestone: "M0", includeReviewers: false }
  );
  assert.equal(plan.seed.milestone, "M0");
  assert.equal(plan.workstreams.length, 3); // 2 bullets + wiring
  assert.equal(plan.workstreams[0].key, "A");
  assert.deepEqual(
    plan.dependencies.map((d) => `${d.from}->${d.to}`),
    ["A->C", "B->C"]
  );
});

test("seedPlanFromEpic falls back without milestones", () => {
  const plan = seedPlanFromEpic(
    {
      title: "Small",
      objective: "Do the thing",
      repo: "acme/app",
    },
    { includeReviewers: false }
  );
  assert.equal(plan.workstreams.length, 2);
  assert.equal(plan.seed.milestone, null);
  assert.match(plan.objective, /Seeded plan from epic/);
});

test("seedPlanFromEpic runs non-foundation milestone streams in parallel with disjoint scopes", () => {
  const plan = seedPlanFromEpic(
    {
      repo: "mitchelldawkinsjr/360web-lead-engine",
      objective: `### M5 — Revenue
- [ ] Funnel metric definitions
- [ ] Report generation costs
- [ ] Pilot target measurement
`,
    },
    { milestone: "M5", includeReviewers: true }
  );
  const impl = plan.workstreams.filter((w) => w.role !== "reviewer");
  const [wiring] = impl.slice(-1);
  const bulletKeys = impl.slice(0, -1).map((w) => w.key);
  // No bullet waits on another bullet: only the wiring stream and reviewers have inbound edges.
  const implEdges = plan.dependencies.filter((d) => bulletKeys.includes(d.to));
  assert.deepEqual(implEdges, []);
  assert.deepEqual(plan.dependencies.filter((d) => d.to === wiring.key).map((d) => d.from), bulletKeys);
  const locks = impl.flatMap((w) => w.scopeGlobs);
  assert.equal(new Set(locks).size, locks.length, "implementer scopes must not share a lock key");
  assert.match(impl[0].task, /Do not edit shared files/);
});

test("seedPlanFromEpic parallelizes any repo with disjoint scopes; single bullet keeps repo-wide scope", () => {
  for (const repo of ["acme/app", "mitchelldawkinsjr/SEOS"]) {
    const plan = seedPlanFromEpic(
      { repo, objective: "### M3 — X\n- [ ] One thing\n- [ ] Two thing\n" },
      { milestone: "M3", includeReviewers: false }
    );
    const [a, b, wiring] = plan.workstreams;
    assert.equal(plan.workstreams.length, 3, repo);
    assert.deepEqual(plan.dependencies.map((d) => `${d.from}->${d.to}`), [`${a.key}->${wiring.key}`, `${b.key}->${wiring.key}`]);
    const locks = [a, b, wiring].flatMap((w) => w.scopeGlobs);
    assert.equal(new Set(locks).size, locks.length, `${repo}: scopes must not share a lock key`);
  }
  const single = seedPlanFromEpic(
    { repo: "mitchelldawkinsjr/360web-lead-engine", objective: "### M3 — X\n- [ ] Only\n" },
    { milestone: "M3", includeReviewers: false }
  );
  assert.equal(single.workstreams.length, 1);
  assert.ok(single.workstreams[0].scopeGlobs.includes("docs/**"));
  assert.ok(!single.workstreams[0].scopeGlobs.includes("src/**"), "no hard-coded per-repo scope");
});

// The 360web-lead-engine V2 epic closed ~30 streams with no running app: every bullet was
// scoped to src/<slug>, tests/<slug>-check.mjs and docs/contracts/<SLUG>.md. These pin the fix.
const LEAD_ENGINE = `Suggested repo layout: apps/dashboard, apps/api, apps/preview; packages/domain, migrations, tests, docs.

### M0 — Contracts, threat model and V1 baseline
- [x] Inventory existing workflow contracts

### M1 — Lead platform and dashboard
- [ ] Workspace-scoped D1 schema, authenticated admin dashboard/API, lead and contact evidence
- [ ] Support search/filter, lead detail, timeline and operator review queues
- [ ] Acceptance: operator can qualify a lead without external calls; legacy tests still pass.

### M2 — Generation
- [ ] Generation API for briefs
- [ ] Approval dashboard queue

### M6 — Future standalone SaaS (design only until pilot approval)
- [ ] Evaluate agency workspaces and isolation
- [ ] Define pricing experiments
`;

test("runtimeRoots reads the epic's layout, and an explicit Scope line wins", () => {
  assert.deepEqual(runtimeRoots(LEAD_ENGINE), ["apps/dashboard", "apps/api", "apps/preview", "packages/domain"]);
  assert.deepEqual(runtimeRoots("Scope: `apps/**`, migrations/**, docs/**\nalso apps/other"), ["apps", "migrations"]);
  assert.deepEqual(runtimeRoots("see https://github.com/o/r/blob/main/src/x and docs/contracts/A.md"), []);
  assert.deepEqual(runtimeRoots("Scope: Lead Engine owns discovery, apps/api and migrations"), ["apps/api", "migrations"], "prose words are not paths");
});

test("build milestones run app slices in parallel after one scaffold, never contract-shaped", () => {
  const plan = seedPlanFromEpic({ repo: "mitchelldawkinsjr/360web-lead-engine", objective: LEAD_ENGINE }, { milestone: "M1", includeReviewers: false });
  const [schema, ui, scaffold, tests, wiring] = plan.workstreams;
  assert.equal(tests.deliverable, "tests", "acceptance tests come after the scaffold, before the slices");
  assert.deepEqual(schema.scopeGlobs, [
    "apps/dashboard/src/workspace-scoped/**", "apps/dashboard/test/workspace-scoped/**",
    "apps/api/src/workspace-scoped/**", "apps/api/test/workspace-scoped/**",
  ]);
  assert.deepEqual(ui.scopeGlobs, ["apps/dashboard/src/search-filter/**", "apps/dashboard/test/search-filter/**"], "no app named: the primary app");
  for (const w of [schema, ui]) {
    assert.equal(w.deliverable, "runtime");
    assert.ok(!w.scopeGlobs.some((g) => /^docs\/contracts\/|-check\.mjs$|^tests\/fixtures\//.test(g)), `${w.key} must not be contract-shaped`);
  }
  assert.equal(scaffold.deliverable, "scaffold");
  assert.deepEqual(scaffold.scaffolds, ["apps/dashboard", "apps/api"]);
  const edges = plan.dependencies.map((d) => `${d.from}>${d.to}`);
  assert.ok(!edges.includes(`${schema.key}>${ui.key}`) && !edges.includes(`${ui.key}>${schema.key}`), "slices run in parallel");
  assert.ok(edges.includes(`${scaffold.key}>${schema.key}`) && edges.includes(`${scaffold.key}>${ui.key}`), "the scaffold runs first");
  assert.ok(wiring.scopeGlobs.includes("apps/api/**"), "wiring owns the app's shared files");
  const locks = [schema, ui].flatMap((w) => w.scopeGlobs);
  assert.equal(new Set(locks).size, locks.length, "slices never share a lock key");
});

test("a later milestone skips the scaffold an approved plan already owns", () => {
  const first = seedPlanFromEpic({ repo: "o/r", objective: LEAD_ENGINE }, { milestone: "M1", includeReviewers: false });
  const next = seedPlanFromEpic(
    { repo: "o/r", objective: LEAD_ENGINE, plans: [{ approved: true, plan: first }] },
    { milestone: "M2", includeReviewers: false }
  );
  assert.ok(!next.workstreams.some((w) => w.deliverable === "scaffold"));
  assert.ok(!next.dependencies.some((d) => d.to === next.workstreams[0].key), "slices start immediately");
  const replan = seedPlanFromEpic(
    { repo: "o/r", objective: LEAD_ENGINE, plans: [{ approved: true, plan: first }] },
    { milestone: "M1", includeReviewers: false }
  );
  assert.ok(replan.workstreams.some((w) => w.deliverable === "scaffold"), "re-planning the same milestone keeps its scaffold");
});

test("an unsliceable root (Scope: apps/**) runs runtime streams in order", () => {
  const objective = "Scope: apps/**\n### M1 — Build\n- [ ] Lead API\n- [ ] Review dashboard\n";
  const plan = seedPlanFromEpic({ repo: "o/r", objective }, { milestone: "M1", includeReviewers: false });
  const [a, b] = plan.workstreams;
  assert.deepEqual([a.scopeGlobs, b.scopeGlobs], [["apps/**", "tests/lead-api/**"], ["apps/**", "tests/review-dashboard/**"]]);
  assert.ok(plan.dependencies.some((d) => d.from === a.key && d.to === b.key));
  assert.ok(!plan.workstreams.some((w) => w.deliverable === "scaffold"));
});

test("a build milestone with nowhere to put code is refused before approval", () => {
  assert.throws(
    () => seedPlanFromEpic({ repo: "o/r", objective: LEAD_ENGINE.split("\n").slice(1).join("\n") }, { milestone: "M1" }),
    (err) => err.code === "E_NO_RUNTIME_SCOPE" && /Scope: apps/.test(err.message)
  );
});

test("design-only milestones stay docs", () => {
  const plan = seedPlanFromEpic({ repo: "o/r", objective: LEAD_ENGINE }, { milestone: "M6", includeReviewers: false });
  assert.ok(plan.workstreams.slice(0, -1).every((w) => w.deliverable === "docs"));
});

test("Acceptance lines become blocking criteria in the plan digest", () => {
  const seed = (text) => seedPlanFromEpic({ repo: "o/r", objective: text }, { milestone: "M1", includeReviewers: false });
  const plan = seed(LEAD_ENGINE);
  assert.deepEqual(plan.acceptance, [
    { id: "AC-001", requirement: "operator can qualify a lead without external calls; legacy tests still pass.", verification: { type: "manual" }, blocking: true },
  ]);
  assert.match(plan.workstreams.at(-1).task, /AC-001: operator can qualify a lead/);
  const changed = seed(LEAD_ENGINE.replace("without external calls", "offline"));
  assert.notEqual(planDigest(plan), planDigest(changed), "changing a criterion changes what the owner approves");
});

test("a client-named bullet that needs server behavior owns both slices and the named acceptance file", () => {
  const plan = seedPlanFromEpic(
    {
      repo: "o/r",
      objective: `Scope: apps/api/**, apps/client/**, migrations/**

### M0 — Client foundation
- [ ] WS38 — Client invitations. Accept behind requireClientAccess, reject replay, bind access_sub. Target specs: \`apps/api/test/m0/invitations.acceptance.test.ts\`.
- [ ] WS29 — Client-facing dashboard and library.
`,
    },
    { milestone: "M0", includeReviewers: true }
  );
  const invites = plan.workstreams.find((w) => w.title.startsWith("WS38"));
  assert.ok(invites.scopeGlobs.includes("apps/client/src/ws38-client/**"));
  assert.ok(invites.scopeGlobs.includes("apps/api/src/ws38-client/**"));
  assert.ok(invites.scopeGlobs.includes("apps/api/test/ws38-client/**"));
  assert.ok(invites.scopeGlobs.includes("apps/api/test/m0/invitations.acceptance.test.ts"));
  const dash = plan.workstreams.find((w) => w.title.startsWith("WS29"));
  assert.deepEqual(dash.scopeGlobs, ["apps/client/src/ws29-client/**", "apps/client/test/ws29-client/**"]);
  const review = plan.workstreams.find((w) => w.reviewsKey === invites.key);
  assert.deepEqual(review.scopeGlobs, invites.scopeGlobs);
});

test("table rows become streams and declared WS dependencies become merged edges", () => {
  const objective = `Scope: onboarding/**

### M0 — Inventory and shared contracts
| Workstream | Deliverable | Dependencies |
| --- | --- | --- |
| WS1 — Baseline | Record the baseline. | None |
| WS2 — Contract | Define the manifest. | WS1 |
| WS3 — Security | Review grants. | WS1, WS2, #83 |

### M1 — Next
- [ ] WS4 — Engine: build it (Depends on: M0)
`;
  const plan = seedPlanFromEpic({ title: "t", objective, repo: "o/r" }, { milestone: "M0", includeReviewers: false });
  const impl = plan.workstreams.filter((w) => /^WS\d/.test(w.title));
  assert.deepEqual(impl.map((w) => w.title.slice(0, 3)), ["WS1", "WS2", "WS3"]);
  const [a, b, c] = impl.map((w) => w.key);
  const edges = plan.dependencies.map((d) => `${d.from}>${d.to}`);
  for (const e of [`${a}>${b}`, `${a}>${c}`, `${b}>${c}`]) assert.ok(edges.includes(e), e);
  assert.equal(new Set(edges).size, edges.length, "no duplicate edges");
  // checklist form with a cross-milestone dependency yields no edge
  const m1 = seedPlanFromEpic({ title: "t", objective, repo: "o/r" }, { milestone: "M1", includeReviewers: false });
  assert.equal(m1.dependencies.length, 0);
});
