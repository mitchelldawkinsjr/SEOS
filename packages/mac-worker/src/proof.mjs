/**
 * Proof artifacts for review (No LLM): reviewers judge evidence, not only the diff.
 *  - `verify.json` commands may list `artifacts` globs; matching files are kept as proof.
 *  - `.seos/feature-map.json` (base branch) names user-facing features and their routes. For runtime
 *    streams the gate starts the app, opens each feature in a headless browser, saves a screenshot and
 *    fails on HTTP errors, console errors, page errors or missing expected text.
 *  - Proof files are published to refs/heads/seos-proof/<branch> (never the PR branch) and linked
 *    from the PR body and the verification event.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { globMatch } from "./policy.mjs";
import { registerDetachedProcess, unregisterDetachedProcess } from "../../control-plane/src/ws1-pause/worker.mjs";

const MAX_FILES = 40;
const MAX_BYTES = 5 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);

/** Files under `root` matching any glob (relative paths), capped. */
export function filesMatching(root, globs = []) {
  const out = [];
  for (const g of globs) {
    const fixed = String(g).split("*")[0];
    const start = fixed.includes("/") ? fixed.slice(0, fixed.lastIndexOf("/")) : "";
    const walk = (dir) => {
      if (out.length >= MAX_FILES || !existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (SKIP_DIRS.has(name)) continue;
        const abs = join(dir, name);
        const st = statSync(abs);
        if (st.isDirectory()) walk(abs);
        else {
          const rel = relative(root, abs).split("\\").join("/");
          if (globMatch(g, rel) && st.size <= MAX_BYTES && !out.includes(rel)) out.push(rel);
        }
        if (out.length >= MAX_FILES) return;
      }
    };
    walk(join(root, start));
  }
  return out;
}

export function describeArtifact(root, rel, extra = {}) {
  const buf = readFileSync(join(root, rel));
  return { path: rel, sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length, ...extra };
}

function waitForUrl(url, timeoutMs, isDead) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryOnce = async () => {
      if (isDead()) return resolve(false);
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (r.status < 500) return resolve(true);
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tryOnce, 300);
    };
    tryOnce();
  });
}

async function defaultLaunch() {
  let pw;
  try {
    pw = await import("playwright");
  } catch {
    pw = await import("@playwright/test");
  }
  return pw.chromium.launch({ headless: true });
}

/**
 * Start the app from the feature map and prove each feature in a browser.
 * @returns gate entry { name: "proof", class, tail, artifacts } — screenshots under outDir/screens.
 */
export async function runFeatureProof(worktree, { featureMap, env, launch = defaultLaunch, outDir = mkdtempSync(join(tmpdir(), "seos-proof-")) } = {}) {
  const t0 = Date.now();
  mkdirSync(join(outDir, "screens"), { recursive: true });
  const entry = (cls, tail, artifacts = []) => ({
    name: "proof",
    command: `.seos/feature-map.json (${(featureMap?.features || []).length} features)`,
    exitCode: cls === "passed" ? 0 : null,
    durationMs: Date.now() - t0,
    class: cls,
    tail,
    artifacts,
  });
  const base = String(featureMap?.start?.url || "").replace(/\/$/, "");
  if (!featureMap?.start?.run || !base || !Array.isArray(featureMap.features) || !featureMap.features.length) {
    return entry("environment", "feature-map.json needs start.run, start.url and at least one feature");
  }

  let exit = null;
  let log = "";
  const server = spawn("/bin/sh", ["-c", featureMap.start.run], { cwd: worktree, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  registerDetachedProcess(server.pid);
  const keep = (d) => {
    log = (log + d).slice(-8000);
  };
  server.stdout.on("data", keep);
  server.stderr.on("data", keep);
  server.on("exit", (code) => {
    unregisterDetachedProcess(server.pid);
    exit = code ?? -1;
  });
  const stop = () => {
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    unregisterDetachedProcess(server.pid);
  };

  let browser = null;
  try {
    const up = await waitForUrl(base, Math.min(Number(featureMap.start.ready_timeout_s) || 90, 600) * 1000, () => exit !== null);
    if (!up) {
      // Missing tool (127) is the machine's problem; an app that never serves is the change's.
      const cls = exit === 127 || exit === 126 ? "environment" : "defect";
      return entry(cls, `app did not serve ${base} (start command ${exit === null ? "still running" : `exited ${exit}`})\n${log.slice(-2000)}`);
    }
    try {
      browser = await launch();
    } catch (err) {
      return entry("environment", `browser unavailable (install with \`npx playwright install chromium\`): ${String(err.message || err).slice(0, 400)}`);
    }
    const problems = [];
    const artifacts = [];
    for (const f of featureMap.features) {
      const id = String(f.id || f.path).replace(/[^\w.-]+/g, "_");
      const page = await browser.newPage();
      const errors = [];
      page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
      page.on("pageerror", (e) => errors.push(`page error: ${e.message}`));
      let status = null;
      try {
        const resp = await page.goto(`${base}${f.path || "/"}`, { waitUntil: "load", timeout: 30_000 });
        status = resp ? resp.status() : null;
        if (f.expect_text) {
          await page.getByText(f.expect_text).first().waitFor({ timeout: 5000 }).catch(() => errors.push(`missing text "${f.expect_text}"`));
        }
      } catch (err) {
        errors.push(`navigation: ${String(err.message || err).slice(0, 200)}`);
      }
      const shot = `screens/${id}.png`;
      try {
        await page.screenshot({ path: join(outDir, shot), fullPage: true });
        artifacts.push(describeArtifact(outDir, shot, { feature: f.id || null, name: f.name || null }));
      } catch {
        /* the problems list already says why */
      }
      await page.close();
      if (status !== null && status >= 400) errors.push(`HTTP ${status}`);
      if (errors.length) problems.push(`${f.id || f.path} (${f.name || f.path}): ${errors.slice(0, 5).join("; ")}`);
    }
    const tail = problems.length
      ? `${problems.length}/${featureMap.features.length} features failed:\n${problems.join("\n")}`
      : `${featureMap.features.length} features rendered without errors`;
    return entry(problems.length ? "defect" : "passed", tail, artifacts);
  } finally {
    await browser?.close().catch(() => {});
    stop();
  }
}

/**
 * Commit proof files to refs/heads/seos-proof/<branch> with a throwaway index (the PR branch and
 * the worktree are untouched) and push. Returns { commit, ref } or null.
 * @param {Array<{ root: string, path: string }>} files
 */
export function publishProof(worktree, branch, files, { push = true } = {}) {
  if (!files.length) return null;
  const indexDir = mkdtempSync(join(tmpdir(), "seos-proof-idx-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(indexDir, "index") };
  const git = (args, opts = {}) => execFileSync("git", args, { cwd: worktree, encoding: "utf8", env, ...opts }).trim();
  try {
    for (const f of files) {
      const blob = git(["hash-object", "-w", join(f.root, f.path)]);
      git(["update-index", "--add", "--cacheinfo", `100644,${blob},proof/${f.path}`]);
    }
    const tree = git(["write-tree"]);
    const head = git(["rev-parse", "HEAD"]);
    const commit = git(["commit-tree", tree, "-m", `SEOS proof for ${branch} at ${head.slice(0, 12)}`]);
    const ref = `refs/heads/seos-proof/${branch}`;
    if (push) git(["push", "--quiet", "--force", "origin", `${commit}:${ref}`]);
    return { commit, ref };
  } catch {
    return null; // proof is evidence, never a reason to lose the change
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}

/** Remove collected files that git does not track, so they are never committed to the PR branch. */
export function dropUntracked(worktree, rels) {
  for (const rel of rels) {
    try {
      execFileSync("git", ["ls-files", "--error-unmatch", rel], { cwd: worktree, stdio: "ignore" });
    } catch {
      rmSync(join(worktree, rel), { force: true });
    }
  }
}

export function proofLink(repo, commit, path) {
  return `https://github.com/${repo}/blob/${commit}/proof/${path}`;
}

/** Markdown for the PR body: gate status, commands, and proof links (images inline). */
export function proofMarkdown(verification, repo) {
  if (!verification) return null;
  const rows = (verification.results || []).map((r) => `- ${r.class === "passed" ? "✅" : "❌"} \`${r.name}\` ${r.class}${r.exitCode != null ? ` (exit ${r.exitCode})` : ""}`);
  const crit = (verification.criteria || []).map((c) => `- ${c.status === "passed" ? "✅" : "❌"} ${c.id} ${c.status}`);
  const commit = verification.proofRef?.commit;
  const arts =
    commit && repo
      ? (verification.artifacts || []).map((a) =>
          /\.(png|jpe?g|gif|webp)$/i.test(a.path)
            ? `**${a.name || a.feature || a.path}**\n\n![${a.path}](${proofLink(repo, commit, a.path)}?raw=true)`
            : `- [${a.path}](${proofLink(repo, commit, a.path)})`
        )
      : [];
  return [
    `### Proof (No-LLM gate: ${verification.status} at \`${String(verification.headSha || "?").slice(0, 12)}\`)`,
    ...rows,
    crit.length ? "\nAcceptance checks:" : null,
    ...crit,
    arts.length ? "\nArtifacts:" : null,
    ...arts,
  ]
    .filter((l) => l !== null)
    .join("\n");
}
