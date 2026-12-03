import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allocateKeys,
  needsPlanSeed,
  resolveMilestoneId,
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
  assert.equal(impl.length, 5); // 4 bullets + wiring stream for shared index files
  assert.equal(rev.length, 5);
  assert.equal(impl[0].key, "E");
  assert.ok(!plan.dependencies.some((d) => d.from === "E" && d.to === "F"), "no foundation fan-in: bullets run in parallel");
  assert.ok(plan.dependencies.some((d) => d.from === "E" && d.to === rev[0].key));
  assert.deepEqual(impl[0].scopeGlobs.slice(0, 1), ["src/workspace-scoped/**"]);
  assert.ok(impl.at(-1).scopeGlobs.includes("README.md"));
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
- [ ] Dashboard funnel metrics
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
  assert.match(impl[0].task, /Do not edit shared index files/);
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
  assert.ok(single.workstreams[0].scopeGlobs.includes("src/**"));
});
