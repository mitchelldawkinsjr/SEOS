import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, join, resolve } from "node:path";
import { runVerification, verificationFixPrompt } from "./verify.mjs";
import { publishProof } from "./proof.mjs";
import { validateReviewResult } from "@seos/execution-contracts";

function parseRepoMap(env) {
  const out = [];
  for (const part of String(env.SEOS_WORKER_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const idx = part.indexOf(":");
    if (idx <= 0) continue;
    out.push([part.slice(0, idx).trim(), part.slice(idx + 1).trim()]);
  }
  return out;
}

/**
 * Resolve local checkout for intent.repo via SEOS_WORKER_REPOS map
 * (owner/repo:/abs/path,other/repo:/abs/path) or SEOS_WORKER_REPO_ROOT/<name>.
 * Returns null when this worker has no checkout — never falls back to the
 * worker's own cwd (that would let an agent edit the wrong repo).
 */
export function resolveRepoCwd(repo, env = process.env) {
  if (!repo) return env.SEOS_WORKER_DEFAULT_CWD || null;
  for (const [key, path] of parseRepoMap(env)) {
    if (key === repo && path && existsSync(path)) return resolve(path);
  }
  const root = env.SEOS_WORKER_REPO_ROOT;
  if (root) {
    const candidate = resolve(root, String(repo).split("/").pop());
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Repos this worker can serve, sent with each claim ("*\/name" = any owner). */
export function workerRepos(env = process.env) {
  const repos = parseRepoMap(env)
    .filter(([, path]) => existsSync(path))
    .map(([key]) => key);
  const root = env.SEOS_WORKER_REPO_ROOT;
  if (root && existsSync(root)) {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith(".")) repos.push(`*/${d.name}`);
    }
  }
  return repos;
}

/** Plane sets intent.branch; fallback mirrors @seos/core workstreamBranch for older planes. */
export function launchBranch(launch) {
  const intent = launch.intent || {};
  if (intent.branch) return intent.branch;
  const id = String(intent.workstreamId || launch.workstreamId || "");
  const key = String(intent.workstreamKey || "ws").replace(/[^\w.-]+/g, "-");
  return id ? `seos/${key}-${id.slice(-8)}` : `seos/${key}`;
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

/**
 * Isolated checkout per launch so parallel workers on one repo never share a
 * working tree. Reuses a leftover worktree on the same branch (keeps any
 * uncommitted work from a crashed run); resumes an existing branch so retries
 * keep prior commits; otherwise branches off origin/<base>.
 */
export function prepareWorktree(repoCwd, branch, base = "main", env = process.env) {
  const root = env.SEOS_WORKTREE_ROOT || join(homedir(), ".seos", "worktrees");
  const path = join(root, basename(repoCwd), branch.replace(/[^\w.-]+/g, "-"));
  if (existsSync(path)) {
    if (tryGit(path, ["rev-parse", "--abbrev-ref", "HEAD"]) !== branch) {
      throw new Error(`worktree path occupied by another checkout: ${path}`);
    }
    tryGit(repoCwd, ["fetch", "--quiet", "origin"]);
    return catchUpRemoteBranch(path, branch);
  }
  tryGit(repoCwd, ["worktree", "prune"]);
  mkdirSync(dirname(path), { recursive: true });
  tryGit(repoCwd, ["fetch", "--quiet", "origin"]);
  const has = (ref) => tryGit(repoCwd, ["rev-parse", "--verify", "--quiet", ref]) !== null;
  if (has(`refs/heads/${branch}`)) {
    git(repoCwd, ["worktree", "add", path, branch]);
    return catchUpRemoteBranch(path, branch);
  } else if (has(`refs/remotes/origin/${branch}`)) {
    git(repoCwd, ["worktree", "add", "-b", branch, path, `origin/${branch}`]);
  } else {
    const start = has(`refs/remotes/origin/${base}`) ? `origin/${base}` : base;
    git(repoCwd, ["worktree", "add", "-b", branch, path, start]);
  }
  return path;
}

/**
 * Bring a resumed branch up to date with origin/<base> before the agent runs, so a
 * PR made stale by sibling merges is fixed in the same run. Additive index
 * conflicts go through the repo's resolver when it has one; whatever is left
 * stays marked for the agent. Returns the still-conflicted paths ([] = clean).
 */
export function syncWithBase(worktree, base = "main") {
  tryGit(worktree, ["fetch", "--quiet", "origin", base]);
  const ref = `origin/${base}`;
  if (tryGit(worktree, ["rev-parse", "--verify", "--quiet", ref]) === null) return [];
  if (tryGit(worktree, ["merge-base", "--is-ancestor", ref, "HEAD"]) !== null) return [];
  if (tryGit(worktree, ["merge", "--no-edit", "--quiet", ref]) !== null) return [];
  if (existsSync(join(worktree, "scripts", "resolve-index-conflicts.mjs"))) {
    try {
      execFileSync("node", ["scripts/resolve-index-conflicts.mjs"], { cwd: worktree, stdio: "ignore" });
    } catch {
      /* partial: the rest stay marked */
    }
  }
  const left = unmergedPaths(worktree);
  if (!left.length) tryGit(worktree, ["commit", "--no-edit", "--quiet"]);
  return left;
}

function unmergedPaths(worktree) {
  return (tryGit(worktree, ["diff", "--name-only", "--diff-filter=U"]) || "").split("\n").filter(Boolean);
}

const CONFLICT_MARKER = /^(<<<<<<<|\|\|\|\|\|\|\||>>>>>>>)( |\r?$)/m;

/**
 * Stage the conflicted files whose markers the agent has removed. The Codex sandbox only writes
 * inside the worktree, and a linked worktree's index lives in the main checkout's .git, so an agent
 * can finish a merge there but its `git add` is refused. Only files that git marked up (text, edited
 * on both sides) can show that they are resolved. Binaries, `-merge` files, delete/modify conflicts
 * and deleted files stay unmerged, because staging those would pick a side unseen.
 * Returns the paths it staged.
 */
export function stageResolvedConflicts(worktree) {
  const stages = new Map();
  for (const line of (tryGit(worktree, ["ls-files", "-u", "-z"]) || "").split("\0").filter(Boolean)) {
    const [meta, path] = line.split("\t");
    const [mode, , stage] = meta.split(" ");
    if (!stages.has(path)) stages.set(path, {});
    stages.get(path)[stage] = mode;
  }
  const staged = [];
  for (const [path, s] of stages) {
    if (!s[2]?.startsWith("100") || !s[3]?.startsWith("100")) continue;
    if (/: merge: (unset|binary)$/.test(tryGit(worktree, ["check-attr", "merge", "--", path]) || "")) continue;
    let text;
    try {
      text = readFileSync(join(worktree, path), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0") || CONFLICT_MARKER.test(text)) continue;
    if (tryGit(worktree, ["--literal-pathspecs", "add", "--", path]) !== null) staged.push(path);
  }
  return staged;
}

/** Files touched by an in-progress merge that still hold conflict markers. */
export function leftoverConflicts(worktree) {
  const u = unmergedPaths(worktree);
  if (u.length) return u;
  if (tryGit(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]) === null) return [];
  const changed = (tryGit(worktree, ["diff", "--name-only", "HEAD"]) || "").split("\n").filter(Boolean);
  return changed.filter((f) => {
    try {
      return CONFLICT_MARKER.test(readFileSync(join(worktree, f), "utf8"));
    } catch {
      return false;
    }
  });
}

/** True when the branch carries commits that origin/<base> does not have. */
export function branchHasWork(worktree, base = "main") {
  if (!worktree) return true; // unknown checkout: do not fail the run on a guess
  const ref = tryGit(worktree, ["rev-parse", "--verify", "--quiet", `origin/${base}`]) ? `origin/${base}` : base;
  const n = tryGit(worktree, ["rev-list", "--count", `${ref}..HEAD`]);
  return n === null ? true : Number(n) > 0;
}

/** Gap file and HEAD before the agent runs, so readScopeGap counts only what this attempt wrote. */
export function scopeGapBaseline(worktree) {
  if (!worktree) return null;
  const file = join(worktree, ".seos", "scope-gap.json");
  return { gap: existsSync(file) ? readFileSync(file, "utf8") : null, head: tryGit(worktree, ["rev-parse", "HEAD"]) };
}

/**
 * A requirement the agent could not deliver inside its scope. Null when the attempt stayed in scope.
 * With a baseline, a gap file or commit message that predates the attempt (inherited from base or
 * an earlier run) is ignored, so a stale gap cannot re-park a stream after its scope was widened.
 */
export function readScopeGap(worktree, base = "main", before = null) {
  if (!worktree) return null;
  const file = join(worktree, ".seos", "scope-gap.json");
  if (existsSync(file) && readFileSync(file, "utf8") !== before?.gap) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      return {
        paths: (Array.isArray(raw?.paths) ? raw.paths : []).slice(0, 20).map((p) => String(p).slice(0, 200)),
        reason: String(raw?.reason || "requirement needs files outside the approved scope").slice(0, 500),
      };
    } catch {
      return { paths: [], reason: "requirement needs files outside the approved scope" };
    }
  }
  const ref = tryGit(worktree, ["rev-parse", "--verify", "--quiet", `origin/${base}`]) ? `origin/${base}` : base;
  const since = before?.head ? [`^${before.head}`] : [];
  const log = tryGit(worktree, ["log", "HEAD", `^${ref}`, ...since, "--format=%B"]) || "";
  if (/outside[\s\S]{0,80}scope/i.test(log)) {
    return { paths: [], reason: log.replace(/\s+/g, " ").trim().slice(0, 500) };
  }
  return null;
}

/**
 * A resumed branch may have moved on GitHub (an owner merged main into it, another worker
 * pushed a fixup). Merge origin/<branch> into the local copy first, so the run builds on
 * GitHub's latest and its push fast-forwards. Never rebases or resets; on a conflict the
 * merge is aborted and the run fails, leaving the local commits untouched.
 */
export function catchUpRemoteBranch(worktree, branch) {
  const ref = `origin/${branch}`;
  if (tryGit(worktree, ["rev-parse", "--verify", "--quiet", ref]) === null) return worktree;
  if (tryGit(worktree, ["merge-base", "--is-ancestor", ref, "HEAD"]) !== null) return worktree;
  if (tryGit(worktree, ["merge", "--no-edit", "--quiet", ref]) !== null) return worktree;
  tryGit(worktree, ["merge", "--abort"]);
  throw new Error(`local ${branch} has diverged from ${ref} and they do not merge cleanly; resolve by hand`);
}

/** Commit whatever the agent left (no push), so verification evidence names a real commit. Never commits conflict markers. */
export function commitLocal(worktree, message) {
  if (leftoverConflicts(worktree).length) return false;
  if (tryGit(worktree, ["status", "--porcelain"])) {
    tryGit(worktree, ["add", "-A"]);
    tryGit(worktree, ["commit", "--quiet", "-m", message]);
  }
  return true;
}

/** Commit anything the agent left uncommitted, then push. Never pushes conflict markers. */
export function commitAndPushBranch(worktree, branch, message) {
  if (!commitLocal(worktree, message)) return false;
  return tryGit(worktree, ["push", "--quiet", "-u", "origin", branch]) !== null;
}

/**
 * PR numbers reverted on the base branch in the last 180 days, from GitHub's revert conventions:
 * `Revert "Merge pull request #N …"`, `Revert "title (#N)"`, or a body line `Reverts owner/repo#N`.
 */
export function revertedPullNumbers(worktree, base = "main") {
  const ref = tryGit(worktree, ["rev-parse", "--verify", "--quiet", `origin/${base}`]) ? `origin/${base}` : base;
  const log = tryGit(worktree, ["log", ref, "--since=180.days", "--format=%s%x1f%b%x1e"]);
  if (log === null) return null; // unknown, not zero
  const nums = new Set();
  for (const entry of log.split("\x1e")) {
    const [subject = "", body = ""] = entry.split("\x1f");
    if (!/^\s*Revert "/.test(subject) && !/^Reverts\s/m.test(body)) continue;
    for (const m of `${subject}\n${body}`.matchAll(/Merge pull request #(\d+)|\(#(\d+)\)"|^Reverts\s+[\w.-]+\/[\w.-]+#(\d+)/gm)) {
      nums.add(Number(m[1] || m[2] || m[3]));
    }
  }
  return [...nums].sort((a, b) => a - b);
}

const FIX_TITLE = /^(fix|hotfix|bugfix)(\([^)]*\))?!?:|^(fix|fixes|hotfix|bugfix)\b/i;

/**
 * PRs merged on the base branch whose files a later fix touched within `days` (No LLM).
 * A merge is a first-parent commit `Merge pull request #N …` (title on the next line) or a squash
 * `title (#N)`. A fix is a later first-parent change whose title starts with fix/hotfix/bugfix.
 * Returns { merged: N[], fixed: N[] } or null when the history can't be read.
 */
export function postMergeFixes(worktree, base = "main", { days = 14 } = {}) {
  const ref = tryGit(worktree, ["rev-parse", "--verify", "--quiet", `origin/${base}`]) ? `origin/${base}` : base;
  const log = tryGit(worktree, ["log", ref, "--first-parent", "--since=180.days", "--format=%H%x1f%ct%x1f%s%x1f%b%x1e"]);
  if (log === null) return null;
  const changes = [];
  for (const entry of log.split("\x1e")) {
    const [sha, ct, subject = "", body = ""] = entry.trim().split("\x1f");
    if (!sha) continue;
    const merge = /^Merge pull request #(\d+)/.exec(subject);
    const squash = /\(#(\d+)\)\s*$/.exec(subject);
    const title = merge ? body.trim().split("\n")[0] || "" : subject;
    changes.push({ sha, at: Number(ct), pr: merge ? Number(merge[1]) : squash ? Number(squash[1]) : null, fix: FIX_TITLE.test(title) });
  }
  const files = (sha) => new Set((tryGit(worktree, ["diff", "--name-only", `${sha}^1`, sha]) || "").split("\n").filter(Boolean));
  const fixes = changes.filter((c) => c.fix).slice(0, 300).map((c) => ({ ...c, files: files(c.sha) }));
  const merged = [];
  const fixed = [];
  for (const c of changes.filter((x) => x.pr != null).slice(0, 300)) {
    merged.push(c.pr);
    const window = fixes.filter((f) => f.sha !== c.sha && f.at > c.at && f.at - c.at <= days * 86400);
    if (!window.length) continue;
    const mine = files(c.sha);
    if (window.some((f) => [...f.files].some((p) => mine.has(p)))) fixed.push(c.pr);
  }
  return { merged: [...new Set(merged)].sort((a, b) => a - b), fixed: [...new Set(fixed)].sort((a, b) => a - b) };
}

/** Add two usage records; a field unknown in either run stays unknown (null), never 0. */
export function sumUsage(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const out = { ...a };
  for (const k of ["inputTotal", "uncachedInput", "cacheRead", "cacheWrite", "output", "reasoning", "reportedCostMicros", "actualChargeMicros"]) {
    if (!(k in a) && !(k in b)) continue;
    out[k] = a[k] == null || b[k] == null ? null : Number(a[k]) + Number(b[k]);
  }
  return out;
}

/**
 * Remove the worktree only when clean, so unpushed/uncommitted work is never lost.
 * `force` is for review checkouts, which are read-only by contract (only review.json).
 */
export function cleanupWorktree(repoCwd, worktree, { force = false } = {}) {
  if (!repoCwd || !worktree || repoCwd === worktree || !existsSync(worktree)) return false;
  if (!force && tryGit(worktree, ["status", "--porcelain"])) return false;
  return tryGit(repoCwd, ["worktree", "remove", ...(force ? ["--force"] : []), worktree]) !== null;
}

/** Fresh detached checkout of the PR head for a reviewer (never reuses a stale one). */
export function prepareReviewWorktree(repoCwd, name, targetBranch, env = process.env) {
  const root = env.SEOS_WORKTREE_ROOT || join(homedir(), ".seos", "worktrees");
  const path = join(root, basename(repoCwd), `review-${String(name).replace(/[^\w.-]+/g, "-")}`);
  tryGit(repoCwd, ["worktree", "remove", "--force", path]);
  rmSync(path, { recursive: true, force: true });
  tryGit(repoCwd, ["worktree", "prune"]);
  mkdirSync(dirname(path), { recursive: true });
  tryGit(repoCwd, ["fetch", "--quiet", "origin", targetBranch]);
  const has = (ref) => tryGit(repoCwd, ["rev-parse", "--verify", "--quiet", ref]) !== null;
  const start = has(`refs/remotes/origin/${targetBranch}`) ? `origin/${targetBranch}` : targetBranch;
  git(repoCwd, ["worktree", "add", "--detach", path, start]);
  return { path, headSha: git(path, ["rev-parse", "HEAD"]) };
}

/**
 * Roots a scaffold stream was asked to create (its scope globs, minus .github), when every one
 * already has a package.json in `cwd`; null otherwise, so a scaffold that skipped real work still fails.
 */
export function existingScaffoldRoots(cwd, scopeGlobs = []) {
  const roots = [...new Set((scopeGlobs || []).map((g) => String(g).replace(/\/\*\*$/, "")))].filter(
    (r) => r && !r.startsWith(".github") && !r.includes("*")
  );
  if (!cwd || !roots.length) return null;
  return roots.every((r) => existsSync(join(cwd, r, "package.json"))) ? roots : null;
}

/**
 * PR check results for exactly `headSha`, as a prompt line, or null when they cannot be read
 * or the PR head moved. Waits for pending checks (SEOS_REVIEW_CI_WAIT_MS, default 15 min).
 */
export async function matchingHeadCi(prRef, headSha, { cwd, env = process.env, gh, sleep } = {}) {
  if (!prRef || !headSha) return null;
  const read =
    gh ||
    (() =>
      JSON.parse(
        execFileSync("gh", ["pr", "view", String(prRef), "--json", "headRefOid,statusCheckRollup"], {
          cwd,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 30_000,
        })
      ));
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + Number(env.SEOS_REVIEW_CI_WAIT_MS ?? 15 * 60_000);
  for (;;) {
    let pr;
    try {
      pr = read();
    } catch {
      return null;
    }
    if (pr?.headRefOid !== headSha) return null;
    const checks = (pr.statusCheckRollup || []).map((c) => ({
      name: c.name || c.context || "check",
      result: c.conclusion || (c.status && c.status !== "COMPLETED" ? c.status : null) || c.state || "UNKNOWN",
    }));
    if (!checks.length) return null;
    const pending = checks.some((c) => ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"].includes(c.result));
    if (!pending || Date.now() >= deadline) {
      return [
        `Matching-head CI, read from GitHub by the SEOS worker for ${headSha} (the commit you are reviewing): ${checks.map((c) => `${c.name}=${c.result}`).join(", ")}.`,
        "Treat these results as the CI evidence for checks this sandbox cannot run (install, lint, typecheck, test, build). Do not withhold approval only because you cannot run gh or install dependencies.",
      ].join("\n");
    }
    await wait(30_000);
  }
}

/**
 * Reviewer verdict file written by the agent; null when missing or malformed.
 * schema_version 1 (P3 structured review) is validated against the PR head and the stream's
 * acceptance criteria; an invalid structured result is never an approval.
 */
export function readReviewVerdict(worktree, { headSha = null, criteria = [], requireStructured = false } = {}) {
  try {
    const text = readFileSync(join(worktree, ".seos", "review.json"), "utf8");
    const raw = JSON.parse(text);
    if (requireStructured && (raw?.schema_version !== 1 || raw.reviewed_commit !== headSha ||
      !["approve", "changes_requested"].includes(raw.verdict) || !singleVerdictKey(text) || !uniqueObjectKeys(text) ||
      !Array.isArray(raw.criteria) || !Array.isArray(raw.findings) ||
      raw.findings.some((f) => typeof f?.blocking !== "boolean"))) return null;
    if (raw?.schema_version === 1) return structuredVerdict(raw, { headSha, criteria });
    const verdict = String(raw?.verdict || "").toLowerCase().replace(/[\s-]+/g, "_");
    if (!["approve", "request_changes"].includes(verdict)) return null;
    return {
      verdict,
      summary: String(raw.summary || "").slice(0, 4000),
      findings: (Array.isArray(raw.findings) ? raw.findings : []).slice(0, 50).map((f) => ({
        path: f?.path ? String(f.path) : null,
        line: Number.isFinite(Number(f?.line)) ? Number(f.line) : null,
        severity: f?.severity ? String(f.severity) : null,
        issue: String(f?.issue || "").slice(0, 1000),
        fix: f?.fix ? String(f.fix).slice(0, 1000) : null,
      })),
    };
  } catch {
    return null;
  }
}

const STATUS_SPELLING = { pass: "passed", ok: "passed", fail: "failed", not_verified: "not_verified", unverified: "not_verified" };

/**
 * Reviewers write "pass"/"PASS"/"not verified": map them to the contract spelling. A result for an id
 * that is not a contract criterion is dropped unless it failed, so a failure is never hidden.
 */
function reviewCriteria(list, contractIds) {
  const known = new Set(contractIds);
  return list
    .map((c) => {
      const st = String(c?.status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
      return c && typeof c === "object" ? { ...c, status: STATUS_SPELLING[st] || st } : c;
    })
    .filter((c) => !c || typeof c !== "object" || /^AC-\d{3,}$/.test(String(c.id)) || known.has(c.id) || c.status === "failed");
}

function structuredVerdict(input, { headSha, criteria }) {
  // Reviewers write the legacy verdict spelling; and only P0/P1 may block, so P2/P3 blockers are demoted.
  const raw = {
    ...input,
    verdict: input.verdict === "request_changes" ? "changes_requested" : input.verdict,
    criteria: Array.isArray(input.criteria) ? reviewCriteria(input.criteria, criteria) : input.criteria,
    findings: Array.isArray(input.findings)
      ? input.findings.map((f) => (f?.blocking === true && ["P2", "P3"].includes(f.severity) ? { ...f, blocking: false } : f))
      : input.findings,
  };
  const errors = validateReviewResult(raw, { headSha, criteria });
  if (errors.length) {
    // A malformed review never approves, but a malformed rejection of this exact head is still a
    // rejection: dropping it re-runs the reviewer in a loop while the defect it found stays unfixed.
    const commit = String(raw.reviewed_commit || "");
    const sameHead = /^[0-9a-f]{7,40}$/i.test(commit) && (!headSha || String(headSha).startsWith(commit) || commit.startsWith(String(headSha)));
    // Only a rejection with something to fix: an empty one would spend the repair round on nothing.
    const findingsIn = Array.isArray(raw.findings) ? raw.findings : [];
    const actionable = (raw.criteria || []).some((c) => c?.status === "failed") ||
      findingsIn.some((f) => f?.blocking === true && String(f?.problem || f?.issue || "").trim());
    if (raw.verdict !== "changes_requested" || !sameHead || !actionable) return { invalid: errors };
    return {
      verdict: "request_changes",
      summary: String(raw.summary || "").slice(0, 4000),
      findings: (Array.isArray(raw.findings) ? raw.findings : []).slice(0, 50).map((f) => ({
        path: f?.path ? String(f.path) : null,
        line: Number.isFinite(Number(f?.line)) ? Number(f.line) : null,
        severity: f?.severity ? String(f.severity) : null,
        blocking: f?.blocking === true,
        issue: String(f?.problem || f?.issue || "").slice(0, 1000),
        fix: f?.expected || f?.fix ? String(f.expected || f.fix).slice(0, 1000) : null,
      })),
      malformed: errors.slice(0, 10),
    };
  }
  const findings = (raw.findings || []).slice(0, 50).map((f) => ({
    id: f.id,
    path: f.path ? String(f.path) : null,
    line: Number.isFinite(Number(f.line)) ? Number(f.line) : null,
    severity: f.severity,
    blocking: f.blocking === true,
    criterion: f.criterion || null,
    basis: f.basis || null,
    issue: String(f.problem || "").slice(0, 1000),
    fix: f.expected ? String(f.expected).slice(0, 1000) : null,
    verification: f.verification ? String(f.verification).slice(0, 500) : null,
    status: f.status || "open",
    checkHint: f.check_hint ? { kind: f.check_hint.kind, detail: String(f.check_hint.detail).slice(0, 300) } : null,
  }));
  const blocking = findings.filter((f) => f.blocking && !["verified", "invalidated", "deferred"].includes(f.status));
  // Optional suggestions alone never hold a compliant stream back.
  const failedCriteria = (raw.criteria || []).filter((c) => c.status !== "passed");
  let verdict = raw.verdict === "approve" ? "approve" : "request_changes";
  if (verdict === "request_changes" && !blocking.length && !failedCriteria.length) {
    const approvalErrors = validateReviewResult({ ...raw, verdict: "approve" }, { headSha, criteria });
    if (approvalErrors.length) return { invalid: approvalErrors };
    verdict = "approve";
  }
  return {
    verdict,
    summary: String(raw.summary || "").slice(0, 4000),
    findings,
    structured: {
      schemaVersion: 1,
      reviewedCommit: raw.reviewed_commit,
      contractVersion: raw.contract_version ?? null,
      coverageComplete: raw.coverage_complete,
      criteria: (raw.criteria || []).map((c) => ({ id: c.id, status: c.status })),
      suggestions: (raw.non_blocking_suggestions || []).slice(0, 20).map(String),
    },
  };
}

/** Duplicate verdict keys (including escaped spellings) are ambiguous, even if JSON.parse accepts them. */
function singleVerdictKey(text) {
  return [...text.matchAll(/"(?:[^"\\]|\\.)*"/gs)].filter((m) =>
    /^\s*:/.test(text.slice(m.index + m[0].length)) && JSON.parse(m[0]) === "verdict"
  ).length === 1;
}

/** JSON.parse accepts duplicate keys; require unambiguous evidence at every object depth. */
function uniqueObjectKeys(text) {
  const stack = [];
  // The JSON was already parsed, so its structure is balanced. Ignore structural characters
  // within strings and decode escaped member names before checking their containing object.
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    const token = match[0];
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else if (/^\s*:/.test(text.slice(match.index + token.length))) {
      const key = JSON.parse(token);
      const keys = stack.at(-1);
      if (!keys || keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}

/** Only an unambiguous, parsed top-level verdict can authorize a corrected approval. */
function writtenReview(worktree) {
  try {
    const text = readFileSync(join(worktree, ".seos", "review.json"), "utf8");
    const raw = JSON.parse(text);
    return singleVerdictKey(text) && uniqueObjectKeys(text) ? raw : null;
  } catch {
    return null;
  }
}

// The only currently supported cosmetic repair for an approval is a malformed check hint.
// All other evidence must already be valid and must survive correction unchanged.
const COSMETIC_REVIEW_ERROR = /^(F-\d{3,}): check_hint needs kind \(/;

function reviewEvidence(raw, malformedHintIds) {
  return {
    ...raw,
    findings: raw.findings.map((finding) => {
      if (!malformedHintIds.has(finding.id)) return finding;
      const { check_hint, ...evidence } = finding;
      return evidence;
    }),
  };
}

function repairableApprovalEvidence(raw, { invalid, headSha, criteria }) {
  if (!raw || raw.schema_version !== 1 || raw.verdict !== "approve" ||
      !/^[0-9a-f]{40}$/i.test(headSha || "") || raw.reviewed_commit !== headSha ||
      raw.coverage_complete !== true || !Array.isArray(raw.criteria) ||
      !Array.isArray(raw.findings) || !invalid?.length ||
      !invalid.every((error) => COSMETIC_REVIEW_ERROR.test(error))) return null;
  // Do not normalize malformed approval evidence: no duplicate or failed criterion, no inferred
  // blocker status, no invented evidence. The structured validator verifies required criteria,
  // finding IDs/status/severity and blocking proof after cosmetic hints alone are removed.
  if (raw.criteria.some((c) => !c || typeof c.id !== "string" || c.status !== "passed") ||
      new Set(raw.criteria.map((c) => c.id)).size !== raw.criteria.length ||
      raw.findings.some((f) => !f || typeof f.id !== "string" || typeof f.blocking !== "boolean")) return null;
  // Only the specific hints reported malformed may change; all valid hints and absent hints
  // are part of the original evidence. Use the raw result rather than normalized findings.
  const malformedHintIds = new Set(invalid.map((error) => error.match(COSMETIC_REVIEW_ERROR)[1]));
  const evidence = reviewEvidence(raw, malformedHintIds);
  return validateReviewResult(evidence, { headSha, criteria }).length ? null : { evidence, malformedHintIds };
}

// Not spelling mistakes: the review itself does not support an approval, or covers another commit.
const REVIEW_SUBSTANCE = /^approve (requires|with)\b|is not the PR head/;

/**
 * The reviewer finished but its verdict file is missing or malformed: ask the same session, once, to
 * correct the file, instead of paying for a whole new review. Only the format may be repaired. An
 * approval its own criteria or commit do not support is left for a fresh review, and a review that
 * was written as a rejection never comes back as an approval.
 * Returns { verdict, usage }; verdict is null when the review still cannot be used.
 */
async function repairReview({ adapter, intent, started, invalid, read, headSha, criteria, correlationId, onLog }) {
  // An adapter must explicitly attest to provider-reported session identity and
  // support continuation. A non-null run ID (or requested session ID) is not proof.
  if (!started.sessionRef || started.reviewResumeVerified !== true ||
      invalid?.some((e) => REVIEW_SUBSTANCE.test(e))) return { verdict: null, usage: null };
  const before = writtenReview(intent.cwd);
  const repair = repairableApprovalEvidence(before, { invalid, headSha, criteria });
  if (before?.verdict === "approve" && !repair) return { verdict: null, usage: null };
  onLog?.({ kind: "status", text: "review file invalid · asking the reviewer to correct it" });
  const prompt = [
    invalid
      ? `Your review is done, but .seos/review.json does not match the required structure:\n${invalid.slice(0, 20).map((e) => `- ${e}`).join("\n")}`
      : "Your review is done, but .seos/review.json is missing, is not valid JSON, or has no valid verdict.",
    `Write the file again with schema_version 1 and reviewed_commit ${headSha} (the full commit SHA), using the exact structure from your instructions. Correct only the format: keep your verdict, findings, severities and criterion results as you found them, and do not mark anything passed that you did not verify. Change no other file and do not repeat the review.`,
  ].join("\n\n");
  let again;
  try {
    again = await adapter.start({ ...intent, prompt, resumeSessionRef: started.sessionRef }, `${correlationId}:review-format`);
  } catch {
    return { verdict: null, usage: null };
  }
  const usage = again?.usage || null;
  if (!again || again.ok === false || !again.runRef ||
      again.reviewResumeVerified !== true || again.sessionRef !== started.sessionRef) return { verdict: null, usage };
  const verdict = read(true);
  if (!verdict?.structured || verdict.invalid) return { verdict: null, usage };
  // Only an already sound exact-head approval may be repaired, and only the hint may
  // change. Missing, ambiguous, rejected, or substantively edited originals never approve.
  if (verdict.verdict === "approve") {
    const after = writtenReview(intent.cwd);
    if (!repair || after?.verdict !== "approve" ||
        !Array.isArray(after.findings) ||
        !isDeepStrictEqual(repair.evidence, reviewEvidence(after, repair.malformedHintIds)))
      return { verdict: null, usage };
  }
  return { verdict, usage };
}

/**
 * Run a V2 remote launch on this machine using the matrix/OpenCode adapters.
 * @param {object} [opts]
 * @param {(ev: { kind?: string, text: string }) => void} [opts.onLog] live tee → CP/Runtime
 * @param {object} [opts.adapter] runtime adapter to use instead of the configured one (tests)
 * @param {(changes: object) => void} [opts.onChanges] the whole branch diff so far → CP
 */
export async function runV2Launch(launch, env = process.env, opts = {}) {
  const scope = {};
  try {
    return await runLaunch(launch, env, opts, scope);
  } finally {
    await scope.tracker?.flush();
    await scope.tracker?.close();
  }
}

async function runLaunch(launch, env, opts, scope) {
  const intent = { ...(launch.intent || {}) };
  const onLog = typeof opts.onLog === "function" ? opts.onLog : null;
  const repoCwd = resolveRepoCwd(intent.repo, env);
  if (!repoCwd) {
    return {
      ok: false,
      code: "repo_not_available",
      message: `No local checkout for ${intent.repo || "(no repo)"} on this worker`,
    };
  }
  const branch = launchBranch(launch);
  const reviewer = String(intent.role || "").toLowerCase() === "reviewer";
  const target = intent.reviewTarget;
  if (reviewer && (!target?.prRef || !target?.branch)) {
    // Nothing to review (implementer opened no PR): finish without spending a run.
    return {
      ok: true,
      runRef: `noop_${launch.id}`,
      state: "terminal",
      finished: true,
      review: { verdict: "skip", reason: "review target has no PR" },
    };
  }
  let headSha = null;
  try {
    if (reviewer) {
      ({ path: intent.cwd, headSha } = prepareReviewWorktree(repoCwd, branch, target.branch, env));
      // The review sandbox cannot run gh, so the worker hands it the PR's CI for this exact head.
      const ci = await matchingHeadCi(target.prRef, headSha, { cwd: repoCwd, env, gh: opts.gh, sleep: opts.sleep });
      if (ci) intent.prompt = `${intent.prompt || ""}\n\n${ci}`;
    } else {
      intent.cwd = prepareWorktree(repoCwd, branch, intent.baseBranch || "main", env);
      const conflicts = syncWithBase(intent.cwd, intent.baseBranch || "main");
      if (conflicts.length) {
        intent.prompt = [
          `MERGE FIRST: origin/${intent.baseBranch || "main"} was merged into this branch and left conflicts in: ${conflicts.join(", ")}.`,
          "Resolve every conflict marker keeping both sides' additions (sibling workstreams add their own checks and docs entries), run the repo checks, then `git add` and `git commit --no-edit`. If your sandbox refuses those git commands, leave the resolved files in place: the worker stages and commits them. Do not rebase or force-push.",
          "",
          intent.prompt || "",
        ].join("\n");
      }
    }
  } catch (err) {
    return {
      ok: false,
      code: "worktree_failed",
      message: String(err?.stderr || err?.message || err).slice(0, 500),
      repoCwd,
    };
  }
  intent.branch = branch;
  const gapBaseline = reviewer ? null : scopeGapBaseline(intent.cwd);
  // Outcome after merge (No LLM): which PRs the base branch has reverted, from the fetched history.
  const reverts = reviewer ? null : revertedPullNumbers(intent.cwd, intent.baseBranch || "main");
  const fixes = reviewer ? null : postMergeFixes(intent.cwd, intent.baseBranch || "main");
  const revertScan =
    reverts && intent.repo ? { repo: intent.repo, prNumbers: reverts, ...(fixes ? { fixedPrNumbers: fixes.fixed } : {}) } : null;
  const where = {
    ...(revertScan ? { revertScan } : {}), cwd: intent.cwd, repoCwd, worktree: intent.cwd, branch, disposable: reviewer };
  // Dashboard-sized streams often need >10m on Go models; default 20m.
  intent.timeoutMs = Number(env.SEOS_WORKER_TIMEOUT_MS || 1_200_000);

  const { createRuntimeAdapter } = await import("@seos/core/runtime");
  let runners = null;
  if (onLog) {
    const {
      createOpenCodeStreamingRunner,
      createExecFileStreamingRunner,
    } = await import("./stream-runner.mjs");
    // Reviewers only read, so there is nothing of theirs to diff.
    if (!reviewer && env.SEOS_WORKER_DIFFS !== "0") {
      const { createChangeTracker } = await import("./changes.mjs");
      scope.tracker = createChangeTracker({
        worktree: intent.cwd,
        base: intent.baseBranch || "main",
        onEdit: (text) => onLog({ kind: "diff", text }),
        onChanges: opts.onChanges,
        onError: (why) => onLog({ kind: "status", text: `code changes are no longer shown for this run: ${why}` }),
      });
      await scope.tracker.flush();
    }
    const hooks = scope.tracker ? { onToolDone: scope.tracker.poke } : {};
    runners = {
      opencode: createOpenCodeStreamingRunner(onLog, hooks),
      claude: createExecFileStreamingRunner(onLog, hooks),
      codex: createExecFileStreamingRunner(onLog, hooks),
    };
    onLog({ kind: "status", text: `start · ${intent.role || "agent"} · ${intent.label || intent.provider || "matrix"}` });
  }
  const adapter = opts.adapter || await createRuntimeAdapter({
    mode: env.SEOS_V2_MODE || "opencode",
    live: env.SEOS_V2_OPENCODE_LIVE !== "0",
    runners,
  });

  // P4: continue the session that wrote this branch when this worker holds it; otherwise (or if
  // the provider refuses the resume) start cold with the full prompt.
  const resume = intent.resumeSession;
  delete intent.resumeSession;
  const resumePrompt = intent.resumePrompt;
  delete intent.resumePrompt;
  const paused = () => ({ ...where, ok: false, code: "paused", keepWorktree: true });
  let resumed = false;
  let started = null;
  if (!reviewer && resume?.sessionRef && resumePrompt && (!resume.workerId || resume.workerId === opts.workerId)) {
    started = await adapter.start({ ...intent, prompt: resumePrompt, resumeSessionRef: resume.sessionRef }, `${launch.correlationId}:resume`);
    resumed = Boolean(started && started.ok !== false && started.runRef);
    // A rate limit would hit a cold start too: report it rather than spend a second request.
    if (!resumed && started?.code !== "rate_limited") {
      onLog?.({ kind: "status", text: `resume failed (${started?.code || "no run"}) · starting fresh` });
      started = null;
    }
  }
  if (!started) started = await adapter.start(intent, launch.correlationId);
  if (started && started.ok === false) {
    return {
      ok: false,
      code: started.code || "launch_failed",
      message: started.message || started.code || "launch failed",
      ...(started.resetsAt ? { resetsAt: started.resetsAt } : {}),
      // A failed run can still have spent provider quota: report it so it is accounted.
      usage: started.usage || null,
      model: started.model || null,
      ...where,
    };
  }
  if (!started?.runRef) {
    return {
      ok: false,
      code: "E12",
      message: "remote start returned no runRef",
      ...where,
    };
  }
  let usage = started.usage || null;
  let review;
  if (reviewer) {
    const read = (requireStructured = false) => readReviewVerdict(intent.cwd, { headSha, criteria: target.acceptance || [], requireStructured });
    let v = read();
    if (!v || v.invalid) {
      const fixed = await repairReview({ adapter, intent, started, invalid: v?.invalid, read, headSha, criteria: target.acceptance || [], correlationId: launch.correlationId, onLog });
      usage = sumUsage(usage, fixed.usage);
      v = fixed.verdict || v;
    }
    if (!v || v.invalid) {
      return {
        ok: false,
        code: "no_verdict",
        message: v?.invalid
          ? `reviewer wrote an invalid structured review (not an approval): ${v.invalid.slice(0, 5).join("; ")}`
          : "reviewer did not write a valid .seos/review.json",
        runRef: started.runRef,
        sessionRef: started.sessionRef || null,
        usage,
        model: started.model || null,
        ...where,
      };
    }
    review = { ...v, headSha, prRef: target.prRef, targetWorkstreamId: target.workstreamId };
  }
  // Finish a merge the agent resolved but could not stage, before anything checks for leftovers.
  if (!reviewer) {
    const staged = stageResolvedConflicts(intent.cwd);
    if (staged.length) onLog?.({ kind: "status", text: `staged resolved conflicts: ${staged.join(", ")}` });
  }
  // P2 gate (No LLM): repo checks must pass before a PR is opened and a reviewer dispatched.
  let verification = null;
  const base = intent.baseBranch || "main";
  // Skip when the run changed nothing (nothing to verify) or left conflict markers (the worker
  // reports unresolved_conflicts, which is the clearer failure).
  const msg = `seos(${intent.workstreamKey || "ws"}): agent changes (${launch.id})`;
  const gate =
    !reviewer &&
    env.SEOS_V2_VERIFY !== "0" &&
    !leftoverConflicts(intent.cwd).length &&
    commitLocal(intent.cwd, msg) &&
    branchHasWork(intent.cwd, base);
  if (gate) {
    const criteria = intent.acceptanceChecks || [];
    const proof = intent.deliverable === "runtime";
    const runtimeScope = proof && Array.isArray(intent.scopeGlobs) ? intent.scopeGlobs : null;
    const dropProof = (v) => v?.proofDir && rmSync(v.proofDir, { recursive: true, force: true });
    verification = await runVerification(intent.cwd, { base, env, criteria, proof, runtimeScope });
    const retries = Math.max(0, Number(env.SEOS_V2_VERIFY_RETRIES ?? 1));
    for (let i = 0; verification.status === "failed" && i < retries; i += 1) {
      onLog?.({ kind: "status", text: `verification failed · fixing in this run (${i + 1}/${retries})` });
      const again = await adapter.start(
        { ...intent, prompt: `${verificationFixPrompt(verification)}\n\n---\nOriginal task:\n${intent.prompt || ""}` },
        `${launch.correlationId}:verify${i + 1}`
      );
      if (!again || again.ok === false) break;
      usage = sumUsage(usage, again.usage || null);
      commitLocal(intent.cwd, `${msg} — verification fix ${i + 1}`);
      dropProof(verification);
      verification = await runVerification(intent.cwd, { base, env, criteria, proof, runtimeScope });
    }
    // Proof goes to its own ref (never the PR branch) and is linked from the PR and the event.
    if (verification.status === "passed" && verification.artifacts?.length && verification.proofDir) {
      if (opts.checkHeld && !(await opts.checkHeld())) {
        dropProof(verification);
        return paused();
      }
      const ref = publishProof(intent.cwd, branch, verification.artifacts.map((a) => ({ root: verification.proofDir, path: a.path })), {
        push: env.SEOS_V2_PROOF_PUSH !== "0",
      });
      if (ref) verification.proofRef = ref;
    }
    dropProof(verification);
    delete verification.proofDir;
    onLog?.({ kind: "status", text: `verification ${verification.status}` });
    if (verification.status === "failed" || verification.status === "env_failed") {
      const bad = verification.results.find((r) => r.class !== "passed");
      return {
        ok: false,
        code: verification.status === "failed" ? "verification_failed" : "verification_env",
        message: `${bad?.name || "verification"}: ${verification.status === "failed" ? "checks fail" : "environment problem"} (${bad?.command || ""}, exit ${bad?.exitCode ?? "?"})`,
        verification,
        runRef: started.runRef,
        sessionRef: started.sessionRef || null,
        resumed,
        model: started.model || null,
        usage,
        ...where,
      };
    }
  }
  const scopeGap = reviewer ? null : readScopeGap(intent.cwd, base, gapBaseline);
  return {
    ok: true,
    ...(scopeGap ? { scopeGap } : {}),
    ...(review ? { review } : {}),
    ...(verification ? { verification } : {}),
    runRef: started.runRef,
    sessionRef: started.sessionRef || null,
    resumed,
    model: started.model || null,
    usage,
    // OpenCode/Claude/Codex one-shot runs are terminal; omit only if adapter keeps a live session.
    state: started.state || "terminal",
    finished: started.state === "terminal" || started.state == null,
    ...where,
  };
}

// The attached worker gives each launch its own process group so revocation can
// terminate the agent and its tools even when process enumeration is unavailable.
if (process.send && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const orphaned = () => process.kill(-process.pid, "SIGKILL");
  process.once("disconnect", orphaned);
  const finish = (result) => {
    process.removeListener("disconnect", orphaned);
    process.send({ result }, () => process.disconnect());
  };
  process.once("message", async ({ launch, workerId }) => {
    try {
      const result = await runV2Launch(launch, process.env, {
        workerId,
        onLog: (log) => process.send({ log }),
        onChanges: (changes) => process.send({ changes }),
        checkHeld: () => new Promise((resolve) => {
          process.once("message", ({ held }) => resolve(held));
          process.send({ checkHeld: true });
        }),
      });
      finish(result);
    } catch (err) {
      finish({ ok: false, code: "worker_exception", message: err.message });
    }
  });
}
