/**
 * Repository policy checks (No LLM), run by the pre-review gate on the lines a change ADDS, so
 * existing code is not blocked but new weeds are. Policy files are read from the base branch,
 * never the agent's copy:
 *   .seos/bans.json       banned patterns, import boundaries, comment policy
 *   .seos/deprecated.json paths and symbols that must not gain new references
 * Schema: docs/specs/seos-v2/contracts/repo-policy.schema.json
 */
import { execFileSync } from "node:child_process";
import { posix } from "node:path";

/** Comments that defend a workaround instead of fixing it, or silence a check. */
export const JUSTIFICATION =
  /\b(hack|hacky|workaround|work around|temporary fix|temp fix|todo|fixme|xxx)\b|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|noqa/i;
const CODE_EXT = /\.(m?[jt]sx?|cjs|cts|mts|py|rb|go|rs|java|kt|swift|sh|css|scss)$/;
const HASH_COMMENT_EXT = /\.(py|rb|sh)$/;

export function baseRef(worktree, base = "main") {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `origin/${base}`], { cwd: worktree, stdio: "ignore" });
    return `origin/${base}`;
  } catch {
    return base;
  }
}

/** JSON file from the base branch; null when absent, { invalid } when unparseable. */
export function readBaseJson(worktree, base, file) {
  let raw;
  try {
    raw = execFileSync("git", ["show", `${baseRef(worktree, base)}:${file}`], {
      cwd: worktree,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    return { invalid: `${file}: ${err.message}` };
  }
}

export function loadPolicy(worktree, base = "main") {
  const bans = readBaseJson(worktree, base, ".seos/bans.json");
  const deprecated = readBaseJson(worktree, base, ".seos/deprecated.json");
  if (!bans && !deprecated) return null;
  const invalid = [bans?.invalid, deprecated?.invalid].filter(Boolean);
  for (const [f, p] of [["bans.json", bans], ["deprecated.json", deprecated]]) {
    if (p && !p.invalid && p.schema_version !== 1) invalid.push(`.seos/${f}: schema_version must be 1`);
  }
  for (const r of bans?.patterns || []) {
    try {
      new RegExp(r.regex);
    } catch (err) {
      invalid.push(`.seos/bans.json pattern ${r.id || r.regex}: ${err.message}`);
    }
  }
  return { bans: bans?.invalid ? null : bans, deprecated: deprecated?.invalid ? null : deprecated, invalid };
}

/** `*` stays within a folder, `**` crosses folders, `dir/**` also matches `dir` itself. */
export function globMatch(glob, path) {
  const g = String(glob);
  if (g.endsWith("/**") && (path === g.slice(0, -3) || path.startsWith(g.slice(0, -2)))) {
    if (!g.slice(0, -3).includes("*")) return true;
  }
  const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const re = g
    .split("**")
    .map((part) => part.split("*").map(esc).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${re}$`).test(path);
}

const anyMatch = (globs, path) => (globs || []).some((g) => globMatch(g, path));

/** Lines added by HEAD relative to its merge base with the base branch: [{ path, line, text, newFile }]. */
export function addedLines(worktree, base = "main") {
  const out = execFileSync(
    "git",
    ["diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", `${baseRef(worktree, base)}...HEAD`],
    { cwd: worktree, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
  const lines = [];
  let path = null;
  let newFile = false;
  let n = 0;
  for (const l of out.split("\n")) {
    if (l.startsWith("diff --git")) {
      path = null;
      newFile = false;
    } else if (l.startsWith("new file mode")) newFile = true;
    else if (l.startsWith("+++ ")) path = l === "+++ /dev/null" ? null : l.slice(6);
    else if (l.startsWith("@@")) n = Number(/\+(\d+)/.exec(l)?.[1] || 0);
    else if (path && l.startsWith("+")) {
      lines.push({ path, line: n, text: l.slice(1), newFile });
      n += 1;
    }
  }
  return lines;
}

/** Module specifiers on one line: import/export … from, require(), import(). */
function specifiers(text) {
  const out = [];
  for (const re of [/\bfrom\s+["']([^"']+)["']/g, /\brequire\(\s*["']([^"']+)["']\s*\)/g, /\bimport\(\s*["']([^"']+)["']\s*\)/g, /^\s*import\s+["']([^"']+)["']/g]) {
    for (const m of text.matchAll(re)) out.push(m[1]);
  }
  return out;
}

/** Repo-relative target for relative specifiers; package names are compared as written. */
function resolveSpec(fromPath, spec) {
  return spec.startsWith(".") ? posix.normalize(posix.join(posix.dirname(fromPath), spec)) : spec;
}

function commentText(path, text) {
  if (!CODE_EXT.test(path)) return null;
  if (HASH_COMMENT_EXT.test(path)) {
    const m = /(^|\s)#\s?(.*)$/.exec(text);
    return m ? m[2] : null;
  }
  const m = /(^|\s)(\/\/|\/\*|\*)\s?(.*)$/.exec(text);
  return m && (m[2] !== "*" || /^\s*\*/.test(text)) ? m[3] : null;
}

/**
 * @returns {Array<{ rule, path, line, message, text }>} violations on added lines only
 */
export function checkPolicy({ bans, deprecated }, added) {
  const v = [];
  const hit = (rule, a, message) => v.push({ rule, path: a.path, line: a.line, message, text: a.text.trim().slice(0, 200) });
  const patterns = (bans?.patterns || []).map((p) => ({ ...p, re: new RegExp(p.regex) }));
  const depPaths = deprecated?.paths || [];
  const depSymbols = (deprecated?.symbols || []).map((s) => ({ ...s, re: new RegExp(`\\b${s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`) }));
  const commentRe = bans?.comments?.enabled ? (bans.comments.regex ? new RegExp(bans.comments.regex, "i") : JUSTIFICATION) : null;
  const newFilesSeen = new Set();

  for (const a of added) {
    for (const p of patterns) {
      if ((p.paths && !anyMatch(p.paths, a.path)) || anyMatch(p.exclude, a.path)) continue;
      if (p.re.test(a.text)) hit(`ban:${p.id || p.regex}`, a, p.message || `banned pattern ${p.regex}`);
    }
    const specs = specifiers(a.text);
    for (const rule of bans?.imports || []) {
      if (!globMatch(rule.from, a.path)) continue;
      for (const s of specs) {
        const target = resolveSpec(a.path, s);
        if (anyMatch(rule.deny, target) || anyMatch(rule.deny, s)) {
          hit(`boundary:${rule.id || rule.from}`, a, rule.message || `${rule.from} may not import ${s}`);
        }
      }
    }
    for (const d of depPaths) {
      if (anyMatch(d.allow_from, a.path)) continue;
      if (a.newFile && globMatch(d.path, a.path) && !newFilesSeen.has(a.path)) {
        newFilesSeen.add(a.path);
        hit(`deprecated:${d.path}`, a, d.message || `${d.path} is deprecated: add new code elsewhere`);
      }
      for (const s of specs) {
        if (!globMatch(d.path, a.path) && globMatch(d.path, resolveSpec(a.path, s))) {
          hit(`deprecated:${d.path}`, a, d.message || `${d.path} is deprecated: do not add new imports of it`);
        }
      }
    }
    for (const s of depSymbols) {
      if (anyMatch(s.allow_from, a.path)) continue;
      if (s.re.test(a.text)) hit(`deprecated:${s.name}`, a, s.message || `${s.name} is deprecated: do not add new uses`);
    }
    if (commentRe) {
      const c = commentText(a.path, a.text);
      if (c != null && commentRe.test(c) && !anyMatch(bans.comments.exclude, a.path)) {
        hit(
          "comment",
          a,
          bans.comments.message ||
            "This comment defends a workaround or silences a check. Fix the root cause instead, or change the check if it is wrong."
        );
      }
    }
  }
  return v;
}

/** Docs, contracts, fixtures and tests: none of these make a runtime requirement run. */
export const NOT_RUNTIME = /\.(md|mdx|txt|rst)$|(^|\/)(docs?|contracts|fixtures|tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|-check\.[cm]?js$/;

/**
 * A runtime stream must add code where things run: added lines in `paths` (the repo's
 * bans.json `runtime.paths`, else the stream's own scope) outside docs/contracts/fixtures/tests.
 * Blocks the "contract + fixture + offline check" shape for work that has to run.
 */
export function runtimeChange(worktree, base = "main", { scopeGlobs = [], bans = null } = {}) {
  const paths = bans?.runtime?.paths?.length ? bans.runtime.paths : scopeGlobs;
  if (!paths?.length) return null;
  const t0 = Date.now();
  const entry = (cls, tail) => ({ name: "runtime-change", command: `added code in ${paths.join(", ")}`, exitCode: cls === "passed" ? 0 : 1, durationMs: Date.now() - t0, class: cls, tail });
  let added;
  try {
    added = addedLines(worktree, base);
  } catch (err) {
    return { ...entry("environment", `cannot diff against ${base}: ${String(err.message || err).slice(0, 300)}`), exitCode: null };
  }
  const code = added.filter((a) => a.text.trim() && !NOT_RUNTIME.test(a.path) && anyMatch(paths, a.path));
  // A stream scoped to enable an acceptance test must also add the runtime code that test proves.
  const acceptanceRoots = [...new Set(
    scopeGlobs
      .filter((g) => /\.acceptance\.test\.[cm]?[jt]sx?$/.test(g))
      .map((g) => String(g).split("/").slice(0, 2).join("/"))
      .filter((r) => r.includes("/"))
  )];
  const missing = acceptanceRoots.filter(
    (root) => !added.some((a) => a.text.trim() && !NOT_RUNTIME.test(a.path) && a.path.startsWith(`${root}/`) && anyMatch(scopeGlobs, a.path))
  );
  if (missing.length) {
    return entry("defect", `Acceptance tests need runtime code under ${missing.map((r) => `${r}/src`).join(", ")}.\nChanged: ${[...new Set(added.map((a) => a.path))].slice(0, 15).join(", ") || "nothing"}`);
  }
  if (code.length) return entry("passed", `${code.length} added lines of runtime code in ${new Set(code.map((a) => a.path)).size} files`);
  const touched = [...new Set(added.map((a) => a.path))].slice(0, 15);
  return entry(
    "defect",
    (bans?.runtime?.message ||
      "This requirement must run, but the change adds no runtime code. Build the working code in your scope (not only docs, contracts, fixtures or tests) and show it running.") +
      `\nRuntime paths: ${paths.join(", ")}\nChanged: ${touched.join(", ") || "nothing"}`
  );
}

/** Gate entry for the policy: passed / defect (violations) / environment (unreadable policy or diff). */
export function runPolicy(worktree, base = "main") {
  const policy = loadPolicy(worktree, base);
  if (!policy) return null;
  const t0 = Date.now();
  const entry = (cls, tail, exitCode) => ({
    name: "policy",
    command: ".seos/bans.json + .seos/deprecated.json (added lines)",
    exitCode,
    durationMs: Date.now() - t0,
    class: cls,
    tail,
  });
  if (policy.invalid.length) return entry("environment", policy.invalid.join("\n"), null);
  let added;
  try {
    added = addedLines(worktree, base);
  } catch (err) {
    return entry("environment", `cannot diff against ${base}: ${String(err.message || err).slice(0, 500)}`, null);
  }
  const violations = checkPolicy(policy, added);
  if (!violations.length) return entry("passed", `${added.length} added lines checked`, 0);
  const tail = violations
    .slice(0, 50)
    .map((x) => `${x.path}:${x.line} [${x.rule}] ${x.message}\n  > ${x.text}`)
    .join("\n");
  return { ...entry("defect", `${violations.length} policy violation(s) on added lines:\n${tail}`, 1), violations: violations.slice(0, 50) };
}
