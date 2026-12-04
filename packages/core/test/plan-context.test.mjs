import { test } from "node:test";
import assert from "node:assert/strict";
import { planContext } from "../src/scheduler.mjs";

const OBJ = `## Vision
lots of vision text
### M1 — Leads
- [x] done
### M2 — Website generation
- [ ] Verify public facts, hours, services and contact details; omit unknowns. No fake reviews or unlicensed imagery.
- [ ] Acceptance: three templates pass
### M3 — Preview
- [ ] later
`;
const storeWith = (workstreams) => ({
  getApprovedPlan: () => ({ plan: { seed: { milestone: "M2" }, workstreams } }),
});

test("planContext gives the full bullet and only that milestone's section", () => {
  const full = "Verify public facts, hours, services and contact details; omit unknowns. No fake reviews or unlicensed imagery.";
  const ws = { key: "N", epicId: "e", title: "Verify public facts, hours, services…" };
  const viaTask = planContext(storeWith([{ key: "N", task: full }]), ws, { objective: OBJ });
  assert.equal(viaTask.task, full);
  assert.match(viaTask.brief, /^### M2 — Website generation/);
  assert.match(viaTask.brief, /Acceptance: three templates pass/);
  assert.doesNotMatch(viaTask.brief, /M3|Vision|done/);
  // Older plans without `task`: matched back from the truncated title.
  assert.equal(planContext(storeWith([{ key: "N" }]), ws, { objective: OBJ }).task, full);
  // No plan: nothing invented.
  assert.deepEqual(planContext({}, ws, { objective: OBJ }), { task: null, brief: null, milestone: null, deliverable: null, acceptance: [], acceptanceChecks: [], tier: null });
});
