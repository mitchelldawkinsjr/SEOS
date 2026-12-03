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
  assert.equal(impl.length, 4);
  assert.equal(rev.length, 4);
  assert.equal(impl[0].key, "E");
  assert.ok(plan.dependencies.some((d) => d.from === "E" && d.to === "F"));
  assert.ok(plan.dependencies.some((d) => d.from === "E" && d.to === rev[0].key));
  assert.ok(plan.workstreams[0].scopeGlobs.includes("src/**"));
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
  assert.equal(plan.workstreams.length, 2);
  assert.equal(plan.workstreams[0].key, "A");
  assert.deepEqual(
    plan.dependencies.map((d) => `${d.from}->${d.to}`),
    ["A->B"]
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
