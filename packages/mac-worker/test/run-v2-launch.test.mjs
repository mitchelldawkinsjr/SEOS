import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveRepoCwd,
  workerRepos,
  launchBranch,
  prepareWorktree,
  cleanupWorktree,
  commitAndPushBranch,
  runV2Launch,
  prepareReviewWorktree,
  matchingHeadCi,
  existingScaffoldRoots,
  readReviewVerdict,
  syncWithBase,
  branchHasWork,
  leftoverConflicts,
  stageResolvedConflicts,
  readScopeGap,
  scopeGapBaseline,
} from "../src/run-v2-launch.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "seos-wt-"));
  const repo = join(dir, "widgets");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.test");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  return { dir, repo, env: { SEOS_WORKTREE_ROOT: join(dir, "wt") } };
}

test("resolveRepoCwd uses SEOS_WORKER_REPOS map", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-repo-"));
  try {
    const cwd = resolveRepoCwd("acme/widgets", {
      SEOS_WORKER_REPOS: `acme/widgets:${dir}`,
    });
    assert.equal(cwd, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveRepoCwd never falls back to the worker cwd", () => {
  assert.equal(resolveRepoCwd("acme/missing", {}), null);
  assert.equal(resolveRepoCwd(null, {}), null);
});

test("workerRepos lists mapped and root checkouts", () => {
  const { dir, repo } = tempRepo();
  try {
    const repos = workerRepos({
      SEOS_WORKER_REPOS: `acme/widgets:${repo},acme/gone:/nope`,
      SEOS_WORKER_REPO_ROOT: dir,
    });
    assert.deepEqual(repos, ["acme/widgets", "*/widgets"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchBranch prefers intent.branch then key", () => {
  assert.equal(launchBranch({ intent: { branch: "x" } }), "x");
  assert.equal(launchBranch({ intent: { workstreamKey: "A b" } }), "seos/A-b");
  assert.equal(
    launchBranch({ workstreamId: "ws_0123456789abcdef", intent: { workstreamKey: "A" } }),
    "seos/A-89abcdef"
  );
});

test("parallel launches get isolated worktrees; dirty ones are kept", () => {
  const { dir, repo, env } = tempRepo();
  try {
    const a = prepareWorktree(repo, "seos/A", "main", env);
    const b = prepareWorktree(repo, "seos/B", "main", env);
    assert.notEqual(a, b);
    assert.equal(git(a, "rev-parse", "--abbrev-ref", "HEAD"), "seos/A");
    assert.equal(git(b, "rev-parse", "--abbrev-ref", "HEAD"), "seos/B");
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    // Leftover worktree on the same branch is reused, not wiped.
    writeFileSync(join(a, "wip.txt"), "wip\n");
    assert.equal(prepareWorktree(repo, "seos/A", "main", env), a);
    assert.equal(existsSync(join(a, "wip.txt")), true);
    assert.equal(cleanupWorktree(repo, a), false);
    // Commit captures agent leftovers (push fails: no origin) and then cleanup succeeds.
    assert.equal(commitAndPushBranch(a, "seos/A", "wip"), false);
    assert.match(git(repo, "log", "-1", "--format=%s", "seos/A"), /wip/);
    assert.equal(cleanupWorktree(repo, a), true);
    assert.equal(existsSync(a), false);
    // Retry resumes the branch with prior commits.
    const again = prepareWorktree(repo, "seos/A", "main", env);
    assert.equal(existsSync(join(again, "wip.txt")), true);
    assert.equal(cleanupWorktree(repo, b), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runV2Launch refuses repos this worker does not have", async () => {
  const r = await runV2Launch({ intent: { repo: "acme/missing" } }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "repo_not_available");
});

test("review worktree is a fresh detached checkout of the PR branch", () => {
  const { dir, repo, env } = tempRepo();
  try {
    const impl = prepareWorktree(repo, "seos/F-1", "main", env);
    writeFileSync(join(impl, "f.txt"), "f\n");
    commitAndPushBranch(impl, "seos/F-1", "F work");
    const head = git(repo, "rev-parse", "seos/F-1");
    const { path, headSha } = prepareReviewWorktree(repo, "seos/J-1", "seos/F-1", env);
    assert.equal(headSha, head);
    assert.equal(existsSync(join(path, "f.txt")), true);
    assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD"); // detached
    // Verdict file makes it dirty; reviewer cleanup forces removal.
    mkdirSync(join(path, ".seos"));
    writeFileSync(join(path, ".seos", "review.json"), JSON.stringify({ verdict: "Request Changes", summary: "s", findings: [{ path: "f.txt", line: "1", issue: "x" }] }));
    const v = readReviewVerdict(path);
    assert.equal(v.verdict, "request_changes");
    assert.deepEqual(v.findings[0], { path: "f.txt", line: 1, severity: null, issue: "x", fix: null });
    assert.equal(cleanupWorktree(repo, path), false);
    assert.equal(cleanupWorktree(repo, path, { force: true }), true);
    // Re-preparing replaces any leftover with the current head.
    assert.equal(prepareReviewWorktree(repo, "seos/J-1", "seos/F-1", env).headSha, head);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readReviewVerdict rejects missing or unknown verdicts", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-verdict-"));
  try {
    assert.equal(readReviewVerdict(dir), null);
    mkdirSync(join(dir, ".seos"));
    writeFileSync(join(dir, ".seos", "review.json"), JSON.stringify({ verdict: "maybe" }));
    assert.equal(readReviewVerdict(dir), null);
    writeFileSync(join(dir, ".seos", "review.json"), "{not json");
    assert.equal(readReviewVerdict(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("structured verdict accepts request_changes and never blocks on P2/P3", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-verdict-"));
  const sha = "a".repeat(40);
  const finding = (id, severity) => ({
    id, severity, blocking: true, basis: "defect", path: "f.txt", line: 1,
    problem: "p", expected: "e", verification: "v", status: "open",
  });
  const write = (obj) => writeFileSync(join(dir, ".seos", "review.json"), JSON.stringify({
    schema_version: 1, reviewed_commit: sha, coverage_complete: true, summary: "s",
    criteria: [{ id: "AC-001", status: "passed", evidence: "npm test ok" }], ...obj,
  }));
  try {
    mkdirSync(join(dir, ".seos"));
    // A real P1 blocker with the legacy spelling still requests changes (not an invalid review).
    write({ verdict: "request_changes", findings: [finding("F-001", "P1"), finding("F-002", "P3")] });
    let v = readReviewVerdict(dir, { headSha: sha, criteria: ["AC-001"] });
    assert.equal(v.invalid, undefined);
    assert.equal(v.verdict, "request_changes");
    assert.deepEqual(v.findings.map((f) => [f.id, f.blocking]), [["F-001", true], ["F-002", false]]);
    // Only P2/P3 "blockers" with every criterion passed: demoted, so the review approves.
    write({ verdict: "changes_requested", findings: [finding("F-001", "P2")] });
    v = readReviewVerdict(dir, { headSha: sha, criteria: ["AC-001"] });
    assert.equal(v.verdict, "approve");
    assert.equal(v.findings[0].blocking, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("structured verdict reads reviewer spellings of criterion results and never hides a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-verdict-"));
  const sha = "b".repeat(40);
  const write = (criteria, verdict = "approve") => writeFileSync(join(dir, ".seos", "review.json"), JSON.stringify({
    schema_version: 1, reviewed_commit: sha, coverage_complete: true, summary: "s", verdict, findings: [], criteria,
  }));
  try {
    mkdirSync(join(dir, ".seos"));
    // What parked Family Hub review H: "pass", plus made-up ids beside the contract's own.
    write([{ id: "AC-001", status: "pass" }, { id: "AC-WS3", status: "passed" }, { id: "AC-WIRING", status: "not verified" }]);
    let v = readReviewVerdict(dir, { headSha: sha, criteria: ["AC-001"] });
    assert.equal(v.invalid, undefined);
    assert.equal(v.verdict, "approve");
    // A made-up id that failed is kept, so the review stays invalid and never approves.
    write([{ id: "AC-001", status: "PASS" }, { id: "AC-WIRING", status: "fail" }]);
    v = readReviewVerdict(dir, { headSha: sha, criteria: ["AC-001"] });
    assert.ok(v.invalid);
    // A contract criterion spelled "fail" is a failure, not a pass.
    write([{ id: "AC-001", status: "fail" }]);
    assert.ok(readReviewVerdict(dir, { headSha: sha, criteria: ["AC-001"] }).invalid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewer with no PR to review finishes as a skip without a run", async () => {
  const { dir, repo } = tempRepo();
  try {
    const r = await runV2Launch(
      { id: "rl_x", intent: { repo: "acme/widgets", role: "reviewer", reviewTarget: { workstreamId: "ws_1", prRef: null } } },
      { SEOS_WORKER_REPOS: `acme/widgets:${repo}` }
    );
    assert.equal(r.ok, true);
    assert.equal(r.review.verdict, "skip");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale branch is merged with base; leftover conflicts block the push", () => {
  const { dir, repo, env } = tempRepo();
  try {
    git(repo, "remote", "add", "origin", repo); // origin/main tracks local main
    writeFileSync(join(repo, "index.md"), "- one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "index");
    git(repo, "fetch", "-q", "origin");
    const wt = prepareWorktree(repo, "seos/G", "main", env);
    writeFileSync(join(wt, "index.md"), "- one\n- g\n");
    git(wt, "commit", "-qam", "g entry");
    assert.deepEqual(syncWithBase(wt, "main"), [], "already current");

    // Sibling merges a non-overlapping change: merged cleanly.
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "sibling b");
    assert.deepEqual(syncWithBase(wt, "main"), []);
    assert.equal(existsSync(join(wt, "b.txt")), true);

    // Sibling appends to the same index: conflict is handed to the agent.
    writeFileSync(join(repo, "index.md"), "- one\n- f\n");
    git(repo, "commit", "-qam", "sibling f");
    assert.deepEqual(syncWithBase(wt, "main"), ["index.md"]);
    assert.deepEqual(leftoverConflicts(wt), ["index.md"]);
    const before = git(wt, "rev-parse", "HEAD");
    assert.equal(commitAndPushBranch(wt, "seos/G", "x"), false);
    assert.equal(git(wt, "rev-parse", "HEAD"), before, "markers never committed");
    // Staged with markers still blocked; resolved is clear.
    git(wt, "add", "index.md");
    assert.deepEqual(leftoverConflicts(wt), ["index.md"]);
    writeFileSync(join(wt, "index.md"), "- one\n- f\n- g\n");
    git(wt, "add", "index.md");
    assert.deepEqual(leftoverConflicts(wt), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A worktree mid-merge: every entry of `files` was changed on both sides ([ours, theirs]; null deletes). */
function conflictedWorktree(repo, env, files, base = {}) {
  const put = (cwd, path, body) => (body === null ? rmSync(join(cwd, path)) : writeFileSync(join(cwd, path), body));
  git(repo, "remote", "add", "origin", repo);
  for (const path of Object.keys(files)) writeFileSync(join(repo, path), "base\n");
  for (const [path, body] of Object.entries(base)) writeFileSync(join(repo, path), body);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base files");
  git(repo, "fetch", "-q", "origin");
  const wt = prepareWorktree(repo, "seos/AB", "main", env);
  for (const [path, [ours]] of Object.entries(files)) put(wt, path, ours);
  git(wt, "commit", "-qam", "ours");
  for (const [path, [, theirs]] of Object.entries(files)) put(repo, path, theirs);
  git(repo, "commit", "-qam", "theirs");
  assert.deepEqual(syncWithBase(wt, "main").sort(), Object.keys(files).sort());
  return wt;
}

test("a merge the agent resolved but could not stage is staged, committed and pushed", async () => {
  const { dir, repo, env } = tempRepo();
  try {
    const wt = conflictedWorktree(repo, env, { "service one.mjs": ["ours\n", "theirs\n"] });
    // What a sandboxed agent leaves: markers gone, index still unmerged.
    writeFileSync(join(wt, "service one.mjs"), "ours\ntheirs\n");
    assert.deepEqual(leftoverConflicts(wt), ["service one.mjs"]);
    const r = await runV2Launch(
      { id: "rl_ab", correlationId: "c_ab", intent: { repo: "acme/widgets", role: "implementer", branch: "seos/AB", prompt: "x" } },
      { ...env, SEOS_WORKER_REPOS: `acme/widgets:${repo}`, SEOS_V2_MODE: "mock", SEOS_V2_VERIFY: "0" }
    );
    assert.equal(r.ok, true);
    assert.deepEqual(leftoverConflicts(wt), []);
    assert.equal(commitAndPushBranch(wt, "seos/AB", "x"), true);
    assert.equal(git(repo, "show", "seos/AB:service one.mjs"), "ours\ntheirs");
    assert.equal(git(repo, "log", "-1", "--format=%P", "seos/AB").split(" ").length, 2, "a real merge commit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conflicts that carry no proof of being resolved stay unmerged", () => {
  const { dir, repo, env } = tempRepo();
  try {
    const wt = conflictedWorktree(
      repo,
      env,
      {
        "done.md": ["ours\n", "theirs\n"],
        "marked.md": ["ours\n", "theirs\n"],
        "logo.bin": ["ours\0\n", "theirs\0\n"],
        "pinned.lock": ["ours\n", "theirs\n"],
        "deleted-here.md": [null, "theirs\n"],
        "deleted-there.md": ["ours\n", null],
        "removed.md": ["ours\n", "theirs\n"],
      },
      { ".gitattributes": "*.lock -merge\n" }
    );
    writeFileSync(join(wt, "done.md"), "ours\ntheirs\n");
    rmSync(join(wt, "removed.md"));
    assert.deepEqual(stageResolvedConflicts(wt), ["done.md"]);
    assert.deepEqual(leftoverConflicts(wt).sort(), [
      "deleted-here.md",
      "deleted-there.md",
      "logo.bin",
      "marked.md",
      "pinned.lock",
      "removed.md",
    ]);
    assert.equal(commitAndPushBranch(wt, "seos/AB", "x"), false);
    assert.deepEqual(stageResolvedConflicts(repo), [], "no merge in progress: nothing to do");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branchHasWork is false until the branch has its own commit", () => {
  const { dir, repo, env } = tempRepo();
  try {
    git(repo, "remote", "add", "origin", repo);
    git(repo, "fetch", "-q", "origin");
    const wt = prepareWorktree(repo, "seos/O", "main", env);
    assert.equal(branchHasWork(wt, "main"), false, "fresh branch off main has no work");
    writeFileSync(join(wt, "x.txt"), "x\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "work");
    assert.equal(branchHasWork(wt, "main"), true);
    assert.equal(branchHasWork(null, "main"), true, "unknown checkout never fails a run on a guess");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findMarkerPullRequest finds the PR an agent opened on its own branch", async () => {
  const { findMarkerPullRequest } = await import("../src/github-protocol.mjs");
  let argv = null;
  const run = (a) => ((argv = a), { ok: true, stdout: JSON.stringify([{ url: "https://github.com/o/r/pull/31", headRefName: "m2/portable-site-export" }]) });
  assert.deepEqual(findMarkerPullRequest("o/r", "ws_abc", { run }), { url: "https://github.com/o/r/pull/31", branch: "m2/portable-site-export" });
  assert.ok(argv.includes('"seos:workstream:ws_abc" in:body'));
  assert.equal(findMarkerPullRequest("o/r", "ws_abc", { run: () => ({ ok: true, stdout: "[]" }) }), null);
  assert.equal(findMarkerPullRequest("o/r", "ws_abc", { run: () => ({ ok: false, stdout: "" }) }), null);
  assert.equal(findMarkerPullRequest(null, "ws_abc", { run }), null);
});

test("P4: a fix-up resumes its own session only on the worker that holds it", async () => {
  const { dir, repo, env } = tempRepo();
  const intent = {
    repo: "acme/widgets",
    role: "implementer",
    prompt: "full prompt",
    resumeSession: { sessionRef: "sess_prev", workerId: "mac-1" },
    resumePrompt: "FIXUP only",
  };
  const run = (workerId, id) =>
    runV2Launch(
      { id, correlationId: `c_${id}`, intent },
      { ...env, SEOS_WORKER_REPOS: `acme/widgets:${repo}`, SEOS_V2_MODE: "mock", SEOS_V2_VERIFY: "0" },
      { workerId }
    );
  try {
    const same = await run("mac-1", "rl_a");
    assert.equal(same.resumed, true);
    assert.equal(same.sessionRef, "sess_prev");
    const other = await run("mac-2", "rl_b");
    assert.equal(other.resumed, false, "another machine has no copy of that session");
    assert.notEqual(other.sessionRef, "sess_prev");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revert scan reads GitHub revert conventions from the base branch", async () => {
  const { revertedPullNumbers } = await import("../src/run-v2-launch.mjs");
  const { dir, repo } = tempRepo();
  try {
    const commit = (msg) => git(repo, "commit", "-q", "--allow-empty", "-m", msg);
    commit('Revert "Merge pull request #12 from o/seos/A-1"\n\nThis reverts commit abc.');
    commit('Revert "feat: add scoring (#15)"');
    commit("Undo things\n\nReverts o/r#21");
    commit("Merge pull request #30 from o/seos/B-2");
    commit("fix: mention #40 but not a revert");
    assert.deepEqual(revertedPullNumbers(repo, "main"), [12, 15, 21]);
    assert.equal(revertedPullNumbers(join(dir, "nope"), "main"), null, "no repo: unknown, not zero");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-merge fixes: a fix touching a merged PR's files within 14 days marks that PR", async () => {
  const { postMergeFixes } = await import("../src/run-v2-launch.mjs");
  const { dir, repo } = tempRepo();
  let t = Math.floor(Date.now() / 1000) - 30 * 86400;
  const at = (days) => {
    t += days * 86400;
    return { ...process.env, GIT_COMMITTER_DATE: `${t} +0000`, GIT_AUTHOR_DATE: `${t} +0000` };
  };
  const run = (env, ...a) => execFileSync("git", a, { cwd: repo, env, stdio: "ignore" });
  const pr = (n, file, title, days) => {
    const env = at(days);
    run(env, "switch", "-q", "-c", `b${n}`);
    writeFileSync(join(repo, file), `${n}\n`);
    run(env, "add", "-A");
    run(env, "commit", "-qm", title);
    run(env, "switch", "-q", "main");
    run(env, "merge", "--no-ff", "-q", `b${n}`, "-m", `Merge pull request #${n} from o/b${n}`, "-m", title);
  };
  const squash = (n, file, title, days) => {
    const env = at(days);
    writeFileSync(join(repo, file), `${n}\n`);
    run(env, "add", "-A");
    run(env, "commit", "-qm", `${title} (#${n})`);
  };
  try {
    pr(5, "a.ts", "feat: add a", 1);
    pr(7, "b.ts", "feat: add b", 1);
    pr(6, "a.ts", "fix: a crashes on empty input", 3); // 2 days after #5, same file
    squash(8, "c.ts", "feat: c", 1);
    squash(9, "c.ts", "fix(c): wrong total", 20); // too late for #8
    assert.deepEqual(postMergeFixes(repo, "main"), { merged: [5, 6, 7, 8, 9], fixed: [5] });
    assert.equal(postMergeFixes(join(dir, "nope"), "main"), null, "unknown, not zero");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed rejection of the PR head still counts as a rejection; malformed approvals never pass", () => {
  const head = "1efb52c1f878f7553ec15ed12450a45be34fd3b4";
  const review = (over) => ({
    schema_version: 1,
    reviewed_commit: head,
    verdict: "changes_requested",
    coverage_complete: true,
    summary: "Server half missing.",
    // Reviewer-invented criterion ids fail the AC-### schema (seen in production, WS38 review K).
    criteria: [{ id: "AC-001", status: "failed", evidence: "no route" }, { id: "AC-WS38-unauth", status: "not_verified", evidence: "n/a" }],
    findings: [{ id: "F-001", severity: "P1", blocking: true, criterion: "AC-001", path: "apps/api/src", problem: "No accept route", expected: "Add POST /v1/client/invitations/accept" }],
    non_blocking_suggestions: [],
    ...over,
  });
  const read = (body, headSha = head) => {
    const dir = mkdtempSync(join(tmpdir(), "seos-review-"));
    mkdirSync(join(dir, ".seos"));
    writeFileSync(join(dir, ".seos", "review.json"), JSON.stringify(body));
    try { return readReviewVerdict(dir, { headSha }); } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  const rejected = read(review());
  assert.equal(rejected.verdict, "request_changes");
  assert.equal(rejected.findings[0].issue, "No accept route");
  assert.equal(rejected.findings[0].blocking, true);
  // The made-up id that did not fail is dropped; the review's other defect is still reported.
  assert.ok(rejected.malformed.length && !rejected.malformed.some((e) => e.includes("AC-WS38-unauth")));
  assert.equal(rejected.structured, undefined, "never carries a structured approval record");

  assert.ok(read(review({ verdict: "approve" })).invalid, "malformed approval stays invalid");
  assert.ok(read(review(), "0000000000000000000000000000000000000000").invalid, "rejection of another commit stays invalid");
  assert.ok(read(review({ reviewed_commit: "not-a-sha" })).invalid);
});

test("a scope gap inherited from base or an earlier attempt never re-parks the stream", () => {
  const { dir, repo, env } = tempRepo();
  try {
    // Another stream's gap file merged to main, plus an old in-branch commit that says "outside scope".
    mkdirSync(join(repo, ".seos"));
    writeFileSync(join(repo, ".seos", "scope-gap.json"), JSON.stringify({ paths: ["x/**"], reason: "old gap" }));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "other stream: needs files outside the approved scope");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const wt = prepareWorktree(repo, "seos/AN-1", "main", env);
    git(wt, "commit", "-q", "--allow-empty", "-m", "earlier attempt: work lies outside scope");
    assert.ok(readScopeGap(wt, "main"), "no baseline: legacy behaviour still reads the file");

    const before = scopeGapBaseline(wt);
    git(wt, "commit", "-q", "--allow-empty", "-m", "this attempt: in-scope work");
    assert.equal(readScopeGap(wt, "main", before), null, "stale file and old commit are ignored");

    writeFileSync(join(wt, ".seos", "scope-gap.json"), JSON.stringify({ paths: ["y/**"], reason: "new gap" }));
    assert.deepEqual(readScopeGap(wt, "main", before), { paths: ["y/**"], reason: "new gap" }, "a gap this attempt wrote counts");

    rmSync(join(wt, ".seos", "scope-gap.json"));
    git(wt, "commit", "-q", "--allow-empty", "-m", "this attempt: blocked, needs a file outside my scope");
    assert.match(readScopeGap(wt, "main", before).reason, /outside my scope/, "a commit from this attempt counts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareWorktree catches a resumed branch up with origin before the run, so its push fast-forwards", () => {
  const { dir, repo, env } = tempRepo();
  try {
    const origin = join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    // First run: work on seos/H, pushed, worktree cleaned up; the local branch stays behind.
    const first = prepareWorktree(repo, "seos/H", "main", env);
    writeFileSync(join(first, "h.txt"), "h1\n");
    assert.equal(commitAndPushBranch(first, "seos/H", "H first"), true);
    assert.equal(cleanupWorktree(repo, first), true);
    // Someone else moves the branch on GitHub (e.g. merges main into it).
    const other = join(dir, "other");
    git(dir, "clone", "-q", "-b", "seos/H", origin, other);
    git(other, "config", "user.email", "o@example.test");
    git(other, "config", "user.name", "o");
    writeFileSync(join(other, "other.txt"), "other\n");
    git(other, "add", ".");
    git(other, "commit", "-qm", "moved on origin");
    git(other, "push", "-q", "origin", "seos/H");
    const remoteHead = git(other, "rev-parse", "HEAD");
    // Fixup run resumes the local branch: it must include origin's commit and push cleanly.
    const again = prepareWorktree(repo, "seos/H", "main", env);
    git(again, "merge-base", "--is-ancestor", remoteHead, "HEAD");
    writeFileSync(join(again, "h.txt"), "h2\n");
    assert.equal(commitAndPushBranch(again, "seos/H", "H fixup"), true);
    assert.equal(git(origin, "rev-parse", "seos/H"), git(again, "rev-parse", "HEAD"));
    // Reusing a leftover worktree catches up too.
    git(other, "pull", "-q", "origin", "seos/H");
    writeFileSync(join(other, "other2.txt"), "x\n");
    git(other, "add", ".");
    git(other, "commit", "-qm", "moved again");
    git(other, "push", "-q", "origin", "seos/H");
    assert.equal(prepareWorktree(repo, "seos/H", "main", env), again);
    git(again, "merge-base", "--is-ancestor", git(other, "rev-parse", "HEAD"), "HEAD");
    // A conflicting divergence fails the run and keeps the local commits.
    writeFileSync(join(again, "h.txt"), "local\n");
    git(again, "commit", "-qam", "local edit");
    const local = git(again, "rev-parse", "HEAD");
    assert.equal(cleanupWorktree(repo, again), true);
    git(other, "pull", "-q", "origin", "seos/H");
    writeFileSync(join(other, "h.txt"), "remote\n");
    git(other, "commit", "-qam", "remote edit");
    git(other, "push", "-q", "origin", "seos/H");
    assert.throws(() => prepareWorktree(repo, "seos/H", "main", env), /diverged/);
    assert.equal(git(repo, "rev-parse", "seos/H"), local);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("matchingHeadCi hands the reviewer CI for the exact head, waiting out pending checks", async () => {
  const head = "251a47c8022a2b0defd43609f1aa7a46d3bc6f6e";
  const env = { SEOS_REVIEW_CI_WAIT_MS: "600000" };
  const rollup = (status) => ({
    headRefOid: head,
    statusCheckRollup: [
      { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "test", status, conclusion: status === "COMPLETED" ? "FAILURE" : "" },
    ],
  });
  const seen = [rollup("IN_PROGRESS"), rollup("COMPLETED")];
  let slept = 0;
  const line = await matchingHeadCi("https://github.com/a/b/pull/1", head, {
    env,
    gh: () => seen.shift(),
    sleep: async () => { slept += 1; },
  });
  assert.equal(slept, 1);
  assert.match(line, /lint=SUCCESS, test=FAILURE/);
  assert.match(line, new RegExp(head));

  assert.equal(await matchingHeadCi("u", head, { env, gh: () => ({ ...rollup("COMPLETED"), headRefOid: "other" }) }), null);
  assert.equal(await matchingHeadCi("u", head, { env, gh: () => { throw new Error("no gh"); } }), null);
  const timedOut = await matchingHeadCi("u", head, { env: { SEOS_REVIEW_CI_WAIT_MS: "0" }, gh: () => rollup("QUEUED") });
  assert.match(timedOut, /test=QUEUED/);
});

test("existingScaffoldRoots reports roots only when every one already has a package.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-scaffold-"));
  try {
    mkdirSync(join(dir, "packages", "console"), { recursive: true });
    writeFileSync(join(dir, "packages", "console", "package.json"), "{}");
    assert.deepEqual(existingScaffoldRoots(dir, ["packages/console/**", ".github/**"]), ["packages/console"]);
    assert.equal(existingScaffoldRoots(dir, ["packages/console/**", "packages/new/**"]), null);
    assert.equal(existingScaffoldRoots(dir, [".github/**"]), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Run a reviewer whose agent writes `files` to .seos/review.json, one per start (null writes nothing). */
async function runReviewer(files, {
  sessionRef = "sess_r", refuseResume = false, acceptance = [], verified = true,
  resumedSessionRef = sessionRef, resumedVerified = verified, harness = "test",
} = {}) {
  const { dir, repo, env } = tempRepo();
  try {
    git(repo, "branch", "seos/A");
    const head = git(repo, "rev-parse", "seos/A");
    const starts = [];
    const adapter = {
      async start(intent, correlationId) {
        starts.push({ prompt: intent.prompt, resume: intent.resumeSessionRef || null, correlationId });
        if (refuseResume && intent.resumeSessionRef) return { ok: false, code: "launch_failed", message: "no such session" };
        const item = files[starts.length - 1];
        const body = typeof item === "function" ? item(head) : item;
        if (body != null) {
          mkdirSync(join(intent.cwd, ".seos"), { recursive: true });
          writeFileSync(join(intent.cwd, ".seos", "review.json"), typeof body === "string" ? body : JSON.stringify({
            schema_version: 1, reviewed_commit: head, coverage_complete: true, summary: "s", criteria: [], findings: [], ...body,
          }));
        }
        return {
          ok: true, runRef: `run_${starts.length}`, sessionRef: intent.resumeSessionRef ? resumedSessionRef : sessionRef,
          reviewResumeVerified: intent.resumeSessionRef ? resumedVerified : verified, harness,
          state: "terminal", usage: { inputTotal: 100, output: 10 },
        };
      },
    };
    const target = { workstreamId: "ws_1", prRef: "https://github.com/acme/widgets/pull/1", branch: "seos/A", acceptance };
    const r = await runV2Launch(
      { id: "rl_r", correlationId: "c_r", intent: { repo: "acme/widgets", role: "reviewer", branch: "seos/R", prompt: "full review", reviewTarget: target } },
      { ...env, SEOS_WORKER_REPOS: `acme/widgets:${repo}`, SEOS_REVIEW_CI_WAIT_MS: "0" },
      { adapter, gh: async () => ({ ok: false, stdout: "" }), sleep: async () => {} }
    );
    return { r, starts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const badHint = { id: "F-001", severity: "P2", blocking: false, problem: "p", check_hint: { kind: "lint", detail: "d" } };
const blocker = { id: "F-001", severity: "P1", blocking: true, basis: "defect", problem: "p", expected: "e", verification: "v" };

test("a malformed review is corrected once in the reviewer's own session", async () => {
  const { r, starts } = await runReviewer([
    { verdict: "approve", findings: [badHint] },
    { verdict: "approve", findings: [{ ...badHint, check_hint: undefined }] },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.review.verdict, "approve");
  assert.equal(starts.length, 2);
  assert.equal(starts[1].resume, "sess_r");
  assert.match(starts[1].prompt, /check_hint needs kind/);
  assert.doesNotMatch(starts[1].prompt, /full review/, "the review is not run again");
  assert.equal(r.usage.inputTotal, 200, "both runs are accounted");
});

test("a missing or unreadable review file is asked for again; a valid one is not", async () => {
  for (const first of [null, "{not json"]) {
    const { r, starts } = await runReviewer([first, { verdict: "changes_requested", findings: [blocker] }]);
    assert.equal(r.review.verdict, "request_changes");
    assert.equal(starts.length, 2);
  }
  const { r, starts } = await runReviewer([{ verdict: "approve" }]);
  assert.equal(r.review.verdict, "approve");
  assert.equal(starts.length, 1);
});

test("correcting the format never turns a rejection into an approval", async () => {
  const rejected = { verdict: "changes_requested", findings: [badHint] };
  for (const first of [rejected, '{"verdict": "changes_requested", oops']) {
    // Rewritten as an approval, and as a rejection with nothing blocking (which SEOS reads as one).
    for (const second of [{ verdict: "approve" }, { verdict: "changes_requested" }]) {
      const { r } = await runReviewer([first, second]);
      assert.equal(r.ok, false);
      assert.equal(r.code, "no_verdict");
    }
  }
});

test("an approval its own review does not support gets a fresh review, not a rewrite", async () => {
  const unsupported = [
    { verdict: "approve", criteria: [{ id: "AC-001", status: "not_verified" }] },
    { verdict: "approve", reviewed_commit: "0000000", criteria: [{ id: "AC-001", status: "passed" }] },
    { verdict: "approve", criteria: [{ id: "AC-001", status: "passed" }], findings: [blocker] },
  ];
  for (const first of unsupported) {
    const { r, starts } = await runReviewer([first, { verdict: "approve", criteria: [{ id: "AC-001", status: "passed" }] }], { acceptance: ["AC-001"] });
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 1);
  }
});

test("missing, malformed or non-exact original commit cannot be repaired into approval", async () => {
  for (const first of [
    { reviewed_commit: "not-a-sha" },
    { reviewed_commit: undefined },
    { reviewed_commit: "0".repeat(40) },
    (head) => ({ reviewed_commit: head.slice(0, 7) }),
  ]) {
    const original = (head) => ({ verdict: "approve", findings: [badHint], ...(typeof first === "function" ? first(head) : first) });
    const { r, starts } = await runReviewer([original, { verdict: "approve" }]);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 1, "invalid original approval evidence needs a fresh review");
  }
});

test("format repair rejects malformed findings and contradictory original criteria", async () => {
  for (const original of [
    { findings: [{ ...blocker, id: "bad", blocking: "true" }] },
    { findings: [{ ...badHint, severity: "P1", blocking: "true" }] },
    { findings: [{ ...badHint, id: "bad" }] },
    { findings: [badHint], criteria: [{ id: "AC-001", status: "failed" }, { id: "AC-001", status: "passed" }] },
    { findings: [badHint], criteria: [{ id: "AC-001", status: "not_verified" }] },
  ]) {
    const { r, starts } = await runReviewer([{ verdict: "approve", ...original }, { verdict: "approve" }]);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 1);
  }
});

test("duplicate evidence keys, including escaped spellings, cannot authorize a repaired approval", async () => {
  for (const first of [
    (head) => JSON.stringify({
      schema_version: 1, reviewed_commit: head, coverage_complete: true, findings: [badHint],
      criteria: [], verdict: "approve",
    }).replace('"reviewed_commit"', '"reviewed_commit":"not-a-sha","reviewed_commit"'),
    (head) => JSON.stringify({
      schema_version: 1, reviewed_commit: head, coverage_complete: true, findings: [badHint],
      criteria: [], verdict: "approve",
    }).replace('"blocking":false', '"blocking":true,"\\u0062locking":false'),
  ]) {
    const { r } = await runReviewer([first, { verdict: "approve", findings: [{ ...badHint, check_hint: undefined }] }]);
    assert.equal(r.code, "no_verdict");
  }
});

test("cosmetic approval repair preserves exact substantive findings and criterion evidence", async () => {
  const criterion = { id: "AC-001", status: "passed" };
  const verifiedBlocker = { ...blocker, id: "F-002", status: "verified", check_hint: { kind: "test", detail: "original regression test" } };
  const first = { verdict: "approve", criteria: [criterion], findings: [badHint, verifiedBlocker] };
  const repaired = { ...first, findings: [{ ...badHint, check_hint: { kind: "test", detail: "a test" } }, verifiedBlocker] };
  const good = await runReviewer([first, repaired], { acceptance: ["AC-001"] });
  assert.equal(good.r.review.verdict, "approve");
  assert.equal(good.starts.length, 2);
  for (const changed of [
    { ...repaired, findings: [] },
    { ...repaired, findings: [verifiedBlocker] },
    { ...repaired, findings: [{ ...repaired.findings[0], problem: "changed" }, verifiedBlocker] },
    { ...repaired, findings: [repaired.findings[0], { ...verifiedBlocker, status: "invalidated" }] },
    { ...repaired, findings: [repaired.findings[0], { ...verifiedBlocker, check_hint: { kind: "test", detail: "rewritten valid hint" } }] },
    { ...repaired, findings: [repaired.findings[0], { ...verifiedBlocker, check_hint: undefined }] },
    { ...repaired, criteria: [{ ...criterion, evidence: "invented" }] },
    { ...repaired, summary: "new claims" },
  ]) {
    const { r, starts } = await runReviewer([first, changed], { acceptance: ["AC-001"] });
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 2);
    assert.equal(r.usage.inputTotal, 200);
  }
});

test("cosmetic repair may change only the individually malformed hints", async () => {
  const anotherBadHint = { ...badHint, id: "F-002" };
  const noHint = { ...badHint, id: "F-003", check_hint: undefined };
  const before = { verdict: "approve", findings: [badHint, anotherBadHint, noHint] };
  const after = { verdict: "approve", findings: [
    { ...badHint, check_hint: undefined },
    { ...anotherBadHint, check_hint: { kind: "test", detail: "corrected second hint" } },
    noHint,
  ] };
  const good = await runReviewer([before, after]);
  assert.equal(good.r.review.verdict, "approve");
  const added = await runReviewer([before, {
    ...after, findings: [after.findings[0], after.findings[1], { ...noHint, check_hint: { kind: "test", detail: "invented hint" } }],
  }]);
  assert.equal(added.r.code, "no_verdict");
  assert.equal(added.starts.length, 2);
});

test("a corrected rejection with duplicate object keys is not accepted", async () => {
  for (const second of [
    (head) => JSON.stringify({
      schema_version: 1, reviewed_commit: head, coverage_complete: true, findings: [blocker],
      criteria: [], verdict: "changes_requested",
    }).replace('"blocking":true', '"blocking":false,"\\u0062locking":true'),
    (head) => JSON.stringify({
      schema_version: 1, reviewed_commit: head, coverage_complete: true, findings: [blocker],
      criteria: [], verdict: "changes_requested",
    }).replace('"problem":"p"', '"problem":"old evidence","problem":"p"'),
  ]) {
    const { r, starts } = await runReviewer([null, second]);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 2);
    assert.equal(r.usage.inputTotal, 200);
  }
});

test("a review that cannot be corrected still fails as no_verdict, with the first reason", async () => {
  const bad = { verdict: "approve", findings: [badHint] };
  const still = await runReviewer([bad, bad, { verdict: "approve" }]);
  assert.equal(still.r.code, "no_verdict");
  assert.equal(still.starts.length, 2, "one correction only");
  const refused = await runReviewer([bad], { refuseResume: true });
  assert.equal(refused.r.code, "no_verdict");
  assert.match(refused.r.message, /check_hint needs kind/);
  const noSession = await runReviewer([bad], { sessionRef: null });
  assert.equal(noSession.r.code, "no_verdict");
  assert.equal(noSession.starts.length, 1);
});

test("format correction must return a schema-v1 result for the full PR head", async () => {
  const bad = { verdict: "approve", findings: [badHint] };
  for (const corrected of [
    '{"verdict":"approve"}',
    { verdict: "approve", schema_version: 0 },
    { verdict: "approve", reviewed_commit: "0000000000000000000000000000000000000000" },
    (head) => ({ verdict: "approve", reviewed_commit: head.slice(0, 7) }),
    { verdict: "approve", criteria: null },
    { verdict: "approve", findings: null },
    (head) => '{"verdict":"changes_requested",' + JSON.stringify({
      schema_version: 1, reviewed_commit: head, coverage_complete: true, criteria: [], findings: [], verdict: "approve",
    }).slice(1),
  ]) {
    const { r, starts } = await runReviewer([bad, corrected]);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 2);
  }
});

test("an unreadable, ambiguous or escaped rejection cannot become an approval", async () => {
  const rejected = { verdict: "changes_requested", findings: [badHint] };
  for (const first of [
    null,
    '{"verdict":"approve",oops',
    (head) => JSON.stringify({ schema_version: 1, reviewed_commit: head, coverage_complete: true,
      criteria: [], findings: [badHint], verdict: "changes_requested" }).replace('"verdict"', '"\\u0076erdict"'),
    { meta: { verdict: "approve" }, ...rejected },
    (head) => '{"verdict":"changes_requested",' + JSON.stringify({
      schema_version: 1, reviewed_commit: head, coverage_complete: true,
      criteria: [], findings: [badHint], verdict: "approve",
    }).slice(1),
  ]) {
    const { r, starts } = await runReviewer([first, { verdict: "approve" }]);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 2);
  }
});

test("format-only resume requires provider verification before and after, not merely a session ID", async () => {
  const bad = { verdict: "approve", findings: [badHint] };
  const corrected = { verdict: "approve" };
  for (const opts of [{ verified: false }, { verified: false, harness: "cursor" }]) {
    const { r, starts } = await runReviewer([bad, corrected], opts);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 1, "never launch a blind new format-only review");
  }
  for (const opts of [{ resumedSessionRef: "new_session" }, { resumedVerified: false }, { resumedSessionRef: null }]) {
    const { r, starts } = await runReviewer([bad, corrected], opts);
    assert.equal(r.code, "no_verdict");
    assert.equal(starts.length, 2);
    assert.equal(r.usage.inputTotal, 200, "even the unusable correction is accounted");
  }
});

test("a launch sends each edit as a diff and the whole branch as it grows, before any commit", async () => {
  const { dir, repo, env } = tempRepo();
  const bin = join(dir, "fake-opencode");
  const say = (o) => `console.log(JSON.stringify(${JSON.stringify(o)}));`;
  const tool = (title) => say({ type: "tool_use", part: { tool: "edit", state: { status: "completed", title, output: "ok" } } });
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.argv[2] !== "run") {
  console.log(process.argv[2] === "models" ? "opencode-go/glm-5.3\\nopencode-go/deepseek-v4.1-flash" : "1.0.0");
} else (async () => {
  writeFileSync("a.txt", "a\\nsecond\\n");
  ${tool("a.txt")}
  await wait(700);
  writeFileSync("b.txt", "new file\\n");
  ${tool("b.txt")}
  await wait(700);
  ${say({ type: "text", part: { text: "done" } })}
})();
`
  );
  chmodSync(bin, 0o755);
  const logs = [];
  const changes = [];
  // The adapter reads its CLI path when it loads, so the run gets a process of its own, as in the worker.
  const child = fork(new URL("../src/run-v2-launch.mjs", import.meta.url), [], {
    env: { ...process.env, ...env, SEOS_WORKER_REPOS: `acme/widgets:${repo}`, SEOS_V2_MODE: "opencode", SEOS_V2_OPENCODE_LIVE: "1", SEOS_OPENCODE_BIN: bin, SEOS_V2_VERIFY: "0" },
  });
  try {
    const result = await new Promise((resolve, reject) => {
      child.on("message", (m) => {
        if (m.log) logs.push(m.log);
        if (m.changes) changes.push(m.changes);
        if (m.result) resolve(m.result);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`exited ${code} without a result`)));
      child.send({ workerId: "mac-1", launch: { id: "rl_d", correlationId: "c_d", intent: { repo: "acme/widgets", role: "implementer", branch: "seos/D", prompt: "x" } } });
    });
    assert.equal(result.ok, true, result.message);
    const kinds = logs.map((l) => l.kind);
    const diffs = logs.filter((l) => l.kind === "diff").map((l) => l.text);
    assert.equal(diffs.length, 2, kinds.join(" "));
    assert.match(diffs[0], /b\/a\.txt[\s\S]*\n\+second$/);
    assert.match(diffs[1], /new file mode[\s\S]*\n\+new file$/);
    assert.ok(kinds.indexOf("diff") < logs.findIndex((l) => /b\.txt/.test(l.text)), "the first diff stands before the next step");
    assert.deepEqual(changes[0].files, []);
    assert.deepEqual(changes.at(-1).files.map((f) => f.path), ["a.txt", "b.txt"]);
    assert.equal(git(join(result.cwd), "status", "--porcelain").split("\n").length, 2, "still uncommitted");
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
