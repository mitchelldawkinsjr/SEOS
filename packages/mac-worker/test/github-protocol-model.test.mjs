import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkMergedWorkstreamPr,
  resolveModelLabel,
  buildClaimCommentBody,
  buildDraftPrBody,
  buildReviewCommentBody,
  summarizeBranchChanges,
  formatChangeDescription,
} from "../src/github-protocol.mjs";

describe("resolveModelLabel", () => {
  it("prefers result.model over intent label", () => {
    assert.equal(
      resolveModelLabel({
        intent: { label: "GLM 5.3", provider: "OpenCode Go" },
        result: { model: "opencode-go/glm-5.3" },
      }),
      "glm-5.3"
    );
  });
  it("uses matrix label · provider when no actual model", () => {
    assert.equal(
      resolveModelLabel({ intent: { label: "GPT-6.2 Sol", provider: "ChatGPT Plus" } }),
      "GPT-6.2 Sol · ChatGPT Plus"
    );
  });
  it("uses Astra label for complex architect intent", () => {
    assert.equal(
      resolveModelLabel({ intent: { label: "GPT-6.2 Astra", provider: "ChatGPT Plus" } }),
      "GPT-6.2 Astra · ChatGPT Plus"
    );
  });
});

describe("GitHub model tagging", () => {
  it("claim comment includes Model line and seos:model marker", () => {
    const body = buildClaimCommentBody({
      key: "F",
      role: "implementer",
      branch: "ws/F",
      host: "mac",
      intent: { label: "GLM 5.3", provider: "OpenCode Go" },
    });
    assert.match(body, /Model: `GLM 5\.3 · OpenCode Go`/);
    assert.match(body, /<!-- seos:model:GLM 5\.3 · OpenCode Go -->/);
    assert.match(body, /<!-- seos:event:claim -->/);
  });

  it("draft PR body tags Sol / Astra model names", () => {
    const sol = buildDraftPrBody({
      key: "A",
      workstreamId: "ws_1",
      intent: { label: "GPT-6.2 Sol", provider: "ChatGPT Plus" },
      changeSummary: {
        task: "Add Sol routing",
        commits: ["abc1234 add sol"],
        files: ["packages/core/src/scheduler.mjs"],
        featureFiles: ["packages/core/src/scheduler.mjs"],
        testFiles: ["packages/core/test/matrix-runtime.test.mjs"],
        coverageFiles: [],
        docFiles: [],
        stat: "1 file changed, 10 insertions(+)",
        hasTests: true,
        hasCoverageArtifacts: false,
      },
    });
    assert.match(sol, /Model: `GPT-6\.2 Sol · ChatGPT Plus`/);
    assert.match(sol, /seos:model:GPT-6\.2 Sol · ChatGPT Plus/);
    assert.match(sol, /seos:workstream:ws_1/);
    assert.match(sol, /## Summary/);
    assert.match(sol, /## What changed/);
    assert.match(sol, /## Tests/);
    assert.match(sol, /matrix-runtime\.test\.mjs/);

    const astra = buildDraftPrBody({
      key: "A",
      workstreamId: "ws_2",
      intent: { label: "GPT-6.2 Astra", provider: "ChatGPT Plus" },
      changeSummary: { task: "Astra", commits: [], files: [], featureFiles: [], testFiles: [], coverageFiles: [], docFiles: [], hasTests: false, hasCoverageArtifacts: false },
    });
    assert.match(astra, /GPT-6\.2 Astra/);
  });
});

describe("PR change narrative", () => {
  it("summarizeBranchChanges classifies tests and features via injected git", () => {
    const calls = [];
    const git = (args) => {
      calls.push(args.join(" "));
      const joined = args.join(" ");
      if (joined.includes("rev-parse") && joined.includes("origin/main")) return "abc";
      if (joined.startsWith("log ")) return "deadbeef add feature\nbeadfeed add test";
      if (joined.includes("name-only")) {
        return ["src/app.mjs", "test/app.test.mjs", "docs/README.md"].join("\n");
      }
      if (joined.includes("shortstat")) return "3 files changed, 40 insertions(+), 2 deletions(-)";
      return "";
    };
    const s = summarizeBranchChanges({
      base: "main",
      intent: { task: "Ship feature X with tests" },
      result: { summary: "Implemented feature X and unit tests." },
      git,
    });
    assert.equal(s.hasTests, true);
    assert.deepEqual(s.testFiles, ["test/app.test.mjs"]);
    assert.deepEqual(s.featureFiles, ["src/app.mjs"]);
    assert.equal(s.agentSummary, "Implemented feature X and unit tests.");
    assert.match(s.stat, /3 files changed/);
  });

  it("formatChangeDescription notes missing tests and coverage", () => {
    const text = formatChangeDescription({
      task: "Docs only",
      commits: ["aaa docs"],
      files: ["docs/a.md"],
      featureFiles: [],
      testFiles: [],
      coverageFiles: [],
      docFiles: ["docs/a.md"],
      hasTests: false,
      hasCoverageArtifacts: false,
      stat: "1 file changed",
    });
    assert.match(text, /## Summary/);
    assert.match(text, /## Docs/);
    assert.match(text, /No dedicated test\/fixture files/);
    assert.match(text, /## Commits/);
  });
});

describe("merged workstream publication guard", () => {
  const opts = { repoFullName: "o/r", branch: "seos/A-1", workstreamId: "ws_1" };
  it("matches the exact branch and marker; never a prefix or unrelated PR", () => {
    const prs = [
      { url: "other", headRefName: opts.branch, body: "seos:workstream:ws_10" },
      { url: "wrong-branch", headRefName: "other", body: "seos:workstream:ws_1" },
      { url: "merged", headRefName: opts.branch, body: "Summary\nseos:workstream:ws_1\n" },
    ];
    const result = checkMergedWorkstreamPr({ ...opts, run(args) {
      assert.deepEqual(args.slice(0, 8), ["pr", "list", "--repo", "o/r", "--head", opts.branch, "--state", "merged"]);
      return { ok: true, stdout: JSON.stringify(prs) };
    } });
    assert.deepEqual(result, { ok: true, merged: true, prRef: "merged" });
  });
  it("fails closed on lookup or parse failure", () => {
    assert.equal(checkMergedWorkstreamPr({ ...opts, run: () => ({ ok: false }) }).ok, false);
    assert.equal(checkMergedWorkstreamPr({ ...opts, run: () => ({ ok: true, stdout: "{}" }) }).ok, false);
    assert.deepEqual(checkMergedWorkstreamPr({ ...opts, run: () => ({ ok: true, stdout: "[]" }) }), { ok: true, merged: false, prRef: null });
  });
});


it("publishes open review blockers with verification and does not promise a repair", () => {
  const body = buildReviewCommentBody({
    verdict: "request_changes", key: "AJ", headSha: "abc",
    findings: [
      { id: "F-001", severity: "P1", path: "sdk.mjs", line: 20, issue: "Export happens early",
        fix: "Bind the reviewed job", verification: "Check that the callback is untouched", status: "reopened" },
      { id: "F-002", issue: "Missing evidence", status: "verified" },
    ],
  });
  const [open, other] = body.split("**Other findings**");
  assert.match(open, /F-001.*Export happens early/);
  assert.match(open, /Verification — Check that the callback is untouched/);
  assert.doesNotMatch(open, /F-002|fixup scheduled/);
  assert.match(other, /F-002.*\(verified\)/);
  assert.match(body, /<!-- seos:review:request_changes:abc -->/);
});
