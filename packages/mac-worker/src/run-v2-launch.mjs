import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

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
    if (tryGit(path, ["rev-parse", "--abbrev-ref", "HEAD"]) === branch) return path;
    throw new Error(`worktree path occupied by another checkout: ${path}`);
  }
  tryGit(repoCwd, ["worktree", "prune"]);
  mkdirSync(dirname(path), { recursive: true });
  tryGit(repoCwd, ["fetch", "--quiet", "origin"]);
  const has = (ref) => tryGit(repoCwd, ["rev-parse", "--verify", "--quiet", ref]) !== null;
  if (has(`refs/heads/${branch}`)) {
    git(repoCwd, ["worktree", "add", path, branch]);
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

/** Files touched by an in-progress merge that still hold conflict markers. */
export function leftoverConflicts(worktree) {
  const u = unmergedPaths(worktree);
  if (u.length) return u;
  if (tryGit(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]) === null) return [];
  const changed = (tryGit(worktree, ["diff", "--name-only", "HEAD"]) || "").split("\n").filter(Boolean);
  return changed.filter((f) => {
    try {
      return /^(<<<<<<<|>>>>>>>)( |$)/m.test(readFileSync(join(worktree, f), "utf8"));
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

/** Commit anything the agent left uncommitted, then push. Never pushes conflict markers. */
export function commitAndPushBranch(worktree, branch, message) {
  if (leftoverConflicts(worktree).length) return false;
  if (tryGit(worktree, ["status", "--porcelain"])) {
    tryGit(worktree, ["add", "-A"]);
    tryGit(worktree, ["commit", "--quiet", "-m", message]);
  }
  return tryGit(worktree, ["push", "--quiet", "-u", "origin", branch]) !== null;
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

/** Reviewer verdict file written by the agent; null when missing or malformed. */
export function readReviewVerdict(worktree) {
  try {
    const raw = JSON.parse(readFileSync(join(worktree, ".seos", "review.json"), "utf8"));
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

/**
 * Run a V2 remote launch on this machine using the matrix/OpenCode adapters.
 * @param {object} [opts]
 * @param {(ev: { kind?: string, text: string }) => void} [opts.onLog] live tee → CP/Runtime
 */
export async function runV2Launch(launch, env = process.env, opts = {}) {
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
    } else {
      intent.cwd = prepareWorktree(repoCwd, branch, intent.baseBranch || "main", env);
      const conflicts = syncWithBase(intent.cwd, intent.baseBranch || "main");
      if (conflicts.length) {
        intent.prompt = [
          `MERGE FIRST: origin/${intent.baseBranch || "main"} was merged into this branch and left conflicts in: ${conflicts.join(", ")}.`,
          "Resolve every conflict marker keeping both sides' additions (sibling workstreams add their own checks and docs entries), run the repo checks, then `git add` and `git commit --no-edit`. Do not rebase or force-push.",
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
  const where = { cwd: intent.cwd, repoCwd, worktree: intent.cwd, branch, disposable: reviewer };
  // Dashboard-sized streams often need >10m on Go models; default 20m.
  intent.timeoutMs = Number(env.SEOS_WORKER_TIMEOUT_MS || 1_200_000);

  const { createRuntimeAdapter } = await import("@seos/core/runtime");
  let runners = null;
  if (onLog) {
    const {
      createOpenCodeStreamingRunner,
      createExecFileStreamingRunner,
    } = await import("./stream-runner.mjs");
    runners = {
      opencode: createOpenCodeStreamingRunner(onLog),
      claude: createExecFileStreamingRunner(onLog),
      codex: createExecFileStreamingRunner(onLog),
    };
    onLog({ kind: "status", text: `start · ${intent.role || "agent"} · ${intent.label || intent.provider || "matrix"}` });
  }
  const adapter = await createRuntimeAdapter({
    mode: env.SEOS_V2_MODE || "opencode",
    live: env.SEOS_V2_OPENCODE_LIVE !== "0",
    runners,
  });

  const started = await adapter.start(intent, launch.correlationId);
  if (started && started.ok === false) {
    return {
      ok: false,
      code: started.code || "launch_failed",
      message: started.message || started.code || "launch failed",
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
  let review;
  if (reviewer) {
    const v = readReviewVerdict(intent.cwd);
    if (!v) {
      return {
        ok: false,
        code: "no_verdict",
        message: "reviewer did not write a valid .seos/review.json",
        ...where,
      };
    }
    review = { ...v, headSha, prRef: target.prRef, targetWorkstreamId: target.workstreamId };
  }
  return {
    ok: true,
    ...(review ? { review } : {}),
    runRef: started.runRef,
    sessionRef: started.sessionRef || null,
    model: started.model || null,
    usage: started.usage || null,
    // OpenCode/Claude/Codex one-shot runs are terminal; omit only if adapter keeps a live session.
    state: started.state || "terminal",
    finished: started.state === "terminal" || started.state == null,
    ...where,
  };
}
