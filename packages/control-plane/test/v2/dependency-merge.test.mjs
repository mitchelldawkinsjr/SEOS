import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

test("implementer edges wait for merge; reviewers start on finish; PR-less upstream unblocks", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-deps-"));
  const store = createV2Store(join(dir, "d.sqlite"), { orgId: "org_deps" });
  try {
    const epic = store.createEpic({ title: "D", objective: "d" });
    store.proposePlan(epic.id, {
      objective: "d",
      workstreams: [
        { key: "M", role: "implementer", scopeGlobs: ["a/**"] },
        { key: "O", role: "implementer", scopeGlobs: ["b/**"] },
        { key: "S", role: "reviewer", scopeGlobs: ["a/**"], reviewsKey: "M" },
        { key: "R", role: "researcher", scopeGlobs: ["c/**"] },
        { key: "Z", role: "implementer", scopeGlobs: ["d/**"] },
      ],
      dependencies: [
        { from: "M", to: "O", condition: "merged" },
        { from: "M", to: "S", condition: "merged" },
        { from: "R", to: "Z", condition: "merged" },
      ],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = (k) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === k);

    store.bindWorkstreamGithub(ws("M").id, { prRef: "https://github.com/o/r/pull/1" });
    store.finishTerminalAttempt(ws("M").id, { runRef: "r1" });
    assert.equal(ws("S").state, "ready", "reviewer starts when M's run finishes");
    assert.equal(ws("O").state, "blocked_dependency", "O must not build on an unmerged M");

    store.markMerged(ws("M").id, { actor: "owner" });
    assert.equal(ws("O").state, "ready");

    store.finishTerminalAttempt(ws("R").id, { runRef: "r2" }); // research: no PR
    assert.equal(ws("Z").state, "ready", "nothing to merge counts as met");

    // An implementer that finishes without a PR does not unblock the next implementer.
    const epic2 = store.createEpic({ title: "D2", objective: "d" });
    store.proposePlan(epic2.id, {
      objective: "d",
      workstreams: [
        { key: "A", role: "implementer", scopeGlobs: ["x/**"] },
        { key: "B", role: "implementer", scopeGlobs: ["y/**"] },
      ],
      dependencies: [{ from: "A", to: "B", condition: "merged" }],
    });
    store.approvePlan(epic2.id, { actor: "owner" });
    const ws2 = (k) => store.listWorkstreams({ epicId: epic2.id }).find((w) => w.key === k);
    store.finishTerminalAttempt(ws2("A").id, { runRef: "r3" });
    assert.equal(ws2("B").state, "blocked_dependency", "no PR from an implementer is not a merge");
    assert.equal(store.rerunWorkstream(ws2("A").id).state, "ready", "PR-less implementer can be re-run");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
