import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyExit, gateEnv, runVerification } from "../src/verify.mjs";
import { readReviewVerdict, sumUsage } from "../src/run-v2-launch.mjs";

function repo(profile) {
  const dir = mkdtempSync(join(tmpdir(), "seos-verify-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  if (profile) {
    mkdirSync(join(dir, ".seos"));
    writeFileSync(join(dir, ".seos", "verify.json"), JSON.stringify(profile));
  }
  writeFileSync(join(dir, "ok.txt"), "x");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { dir, git, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("no profile → not_configured (existing behavior), never passed", async () => {
  const r = repo(null);
  try {
    assert.equal((await runVerification(r.dir)).status, "not_configured");
  } finally {
    r.done();
  }
});

test("passing and failing commands; evidence names the commit", async () => {
  const r = repo({ schema_version: 1, commands: [{ name: "ok", run: "test -f ok.txt" }, { name: "lint", run: "echo bad >&2; exit 3" }] });
  try {
    const v = await runVerification(r.dir);
    assert.equal(v.status, "failed");
    assert.match(v.headSha, /^[0-9a-f]{40}$/);
    assert.deepEqual(v.results.map((x) => [x.name, x.class, x.exitCode]), [["ok", "passed", 0], ["lint", "defect", 3]]);
    assert.match(v.results[1].tail, /bad/);
  } finally {
    r.done();
  }
});

test("missing tool is an environment failure, not a defect", async () => {
  const r = repo({ schema_version: 1, commands: [{ name: "tool", run: "definitely-not-a-command-xyz" }] });
  try {
    assert.equal((await runVerification(r.dir)).status, "env_failed");
  } finally {
    r.done();
  }
  assert.equal(classifyExit({ status: 1, timedOut: true }), "environment");
  const s = repo({ schema_version: 1, commands: [{ name: "deps", run: "exit 1", setup: true }, { name: "test", run: "true" }] });
  try {
    assert.equal((await runVerification(s.dir)).status, "env_failed", "a failing setup step is environment, not a defect");
  } finally {
    s.done();
  }
  assert.equal(classifyExit({ status: 2 }), "defect");
});

test("the agent cannot weaken its own gate: the profile is read from the base branch", async () => {
  const r = repo({ schema_version: 1, commands: [{ name: "lint", run: "exit 1" }] });
  try {
    r.git("switch", "-q", "-c", "seos/A");
    writeFileSync(join(r.dir, ".seos", "verify.json"), JSON.stringify({ schema_version: 1, commands: [{ name: "lint", run: "true" }] }));
    r.git("commit", "-qam", "agent edits the gate");
    assert.equal((await runVerification(r.dir, { base: "main" })).status, "failed");
  } finally {
    r.done();
  }
});

test("a hung command times out as an environment failure and the event loop keeps running", async () => {
  const r = repo({ schema_version: 1, commands: [{ name: "hang", run: "sleep 30", timeout_s: 1 }] });
  let ticks = 0;
  const t = setInterval(() => (ticks += 1), 100); // stands in for the worker heartbeat
  try {
    const v = await runVerification(r.dir);
    assert.equal(v.status, "env_failed");
    assert.match(v.results[0].tail, /timed out/);
    assert.ok(ticks >= 5, `heartbeat timer must keep firing during the gate (ticks=${ticks})`);
  } finally {
    clearInterval(t);
    r.done();
  }
});

test("repository commands get no credentials", () => {
  const env = gateEnv({ PATH: "/bin", HOME: "/h", GH_TOKEN: "x", ANTHROPIC_API_KEY: "y", AWS_SECRET_ACCESS_KEY: "z" });
  assert.deepEqual(Object.keys(env).sort(), ["CI", "HOME", "PATH", "SEOS_VERIFY"]);
});

test("usage from a fix pass is added; unknown stays unknown", () => {
  assert.deepEqual(sumUsage({ inputTotal: 10, output: 2 }, { inputTotal: 5, output: null }), { inputTotal: 15, output: null });
  assert.equal(sumUsage(null, null), null);
});

test("structured review: valid result parsed, malformed or wrong-commit result is never an approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-review-"));
  const write = (o) => (mkdirSync(join(dir, ".seos"), { recursive: true }), writeFileSync(join(dir, ".seos", "review.json"), JSON.stringify(o)));
  const head = "abcdef1234567890";
  const base = { schema_version: 1, reviewed_commit: head, coverage_complete: true, criteria: [{ id: "AC-001", status: "passed" }], findings: [] };
  try {
    write({ ...base, verdict: "approve" });
    assert.equal(readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] }).verdict, "approve");

    write({ ...base, verdict: "approve", reviewed_commit: "a" });
    assert.ok(readReviewVerdict(dir, { headSha: head }).invalid, "a one-character prefix is not a commit");

    write({ ...base, verdict: "approve", reviewed_commit: "0000000" });
    assert.ok(readReviewVerdict(dir, { headSha: head }).invalid, "approving a different commit is invalid");

    write({ ...base, verdict: "approve", criteria: [{ id: "AC-001", status: "failed" }] });
    assert.ok(readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] }).invalid);

    write({ ...base, verdict: "changes_requested", findings: [], non_blocking_suggestions: ["rename x"] });
    assert.equal(readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] }).verdict, "approve", "suggestions alone never block");

    write({ ...base, verdict: "changes_requested", criteria: [] });
    assert.ok(readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] }).invalid, "an omitted criterion cannot become an approval");
    write({ ...base, verdict: "changes_requested", coverage_complete: false });
    assert.ok(readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] }).invalid, "incomplete coverage cannot become an approval");

    write({ ...base, verdict: "changes_requested", criteria: [{ id: "AC-001", status: "failed" }], findings: [{ id: "F-001", severity: "P1", blocking: true, criterion: "AC-001", problem: "missing", expected: "works", verification: "npm test", status: "open" }] });
    const v = readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] });
    assert.equal(v.verdict, "request_changes");
    assert.equal(v.findings[0].id, "F-001");

    const hinted = { id: "F-001", severity: "P1", blocking: true, criterion: "AC-001", problem: "p", expected: "e", verification: "v", status: "open" };
    write({ ...base, verdict: "changes_requested", criteria: [{ id: "AC-001", status: "failed" }], findings: [{ ...hinted, check_hint: { kind: "ban", detail: "no setTimeout(0) hacks" } }] });
    assert.deepEqual(readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] }).findings[0].checkHint, { kind: "ban", detail: "no setTimeout(0) hacks" });
    write({ ...base, verdict: "changes_requested", criteria: [{ id: "AC-001", status: "failed" }], findings: [{ ...hinted, check_hint: { kind: "vibes", detail: "x" } }] });
    const oddHint = readReviewVerdict(dir, { headSha: head, criteria: ["AC-001"] });
    assert.equal(oddHint.verdict, "request_changes", "unknown check kind never approves; the rejection itself still stands");
    assert.equal(oddHint.findings[0].checkHint, undefined, "the unknown hint is dropped");

    write({ ...base, verdict: "changes_requested", findings: [{ id: "F-001", severity: "P1", blocking: true }] });
    assert.ok(readReviewVerdict(dir, { headSha: head }).invalid, "a blocking finding needs problem/expected/verification and a basis");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acceptance checks from the approved plan run after the profile and report per criterion", async () => {
  const r = repo({ schema_version: 1, commands: [{ name: "test", run: "true" }] });
  try {
    const v = await runVerification(r.dir, { criteria: [{ id: "AC-001", command: "test -f ok.txt" }, { id: "AC-002", command: "exit 4" }] });
    assert.equal(v.status, "failed");
    assert.deepEqual(v.criteria, [
      { id: "AC-001", status: "passed", exitCode: 0 },
      { id: "AC-002", status: "failed", exitCode: 4 },
    ]);
    // No repo profile: acceptance checks still run.
    const bare = repo(null);
    try {
      const w = await runVerification(bare.dir, { criteria: [{ id: "AC-001", command: "true" }] });
      assert.equal(w.status, "passed");
      assert.equal(w.criteria[0].status, "passed");
    } finally {
      bare.done();
    }
  } finally {
    r.done();
  }
});
