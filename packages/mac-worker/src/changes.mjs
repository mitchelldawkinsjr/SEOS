/**
 * What an agent has changed in its worktree, as unified diffs, while the work is still uncommitted.
 *
 * After every finished tool call the tracker writes the worktree into a throwaway git tree (own
 * index file, own object folder, so the agent's index and the repository stay untouched) and diffs it:
 *   - against the previous tree: the edit that just happened, whichever agent or command made it
 *   - against the merge base with origin/<base>: what a PR opened now would show
 * `git add -A` decides what is in it, so ignored files never leave this machine. Files that look like
 * secrets are listed without their contents.
 */
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Limits for one edit in the transcript (the plane keeps up to 20,000 characters of it). */
export const EDIT_LIMITS = { files: 20, fileLines: 400, chars: 16_000 };
/** Limits for the whole-branch diff. */
export const BRANCH_LIMITS = { files: 300, fileLines: 1_500, chars: 400_000 };
const LINE_MAX = 500;
const GIT_TIMEOUT_MS = 30_000;
const MAX_FAILURES = 3;

/** One-line notes inside a patch. A real patch line never starts with a backslash and a capital, except git's own "No newline". */
const NOTE_HIDDEN = "\\ Hidden: this file can hold secrets, so its contents stay on the worker";
const NOTE_TOO_BIG = "\\ Cut: this file's diff is too large to show";

const SECRET_FILE =
  /(^|\/)(\.env(\.[^/]*)?|[^/]+\.env|\.dev\.vars|\.npmrc|\.netrc|\.pgpass|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.[^/]+)?|secrets?\.[^/]+|service-?account[^/]*\.json|[^/]+\.(pem|key|p12|pfx|jks|keystore|tfstate|tfvars))$/i;
const SECRET_FILE_OK = /\.(example|sample|template|dist|md|mdx|[cm]?[jt]sx?|py|rb|go|rs)$/i;
const SECRET_TEXT =
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?:sk|rk|whsec)_(?:live_|test_)?[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

export const isSecretFile = (path) => SECRET_FILE.test(path) && !SECRET_FILE_OK.test(path);

/** `git diff --raw --numstat -z`: one record per file, in the same order as the patches. */
function parseFileList(out) {
  const tokens = out.split("\0");
  const files = [];
  const counts = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith(":")) {
      const letter = t.split(" ")[4][0];
      const moved = letter === "R" || letter === "C";
      const first = tokens[(i += 1)];
      files.push({
        path: moved ? tokens[(i += 1)] : first,
        oldPath: moved ? first : null,
        status: { A: "added", D: "deleted", R: "renamed", C: "copied" }[letter] || "modified",
      });
    } else if (t) {
      const [added, removed, path] = t.split("\t");
      if (!path) i += 2;
      counts.push({ added: Number(added) || 0, removed: Number(removed) || 0 });
    }
  }
  return files.map((f, i) => ({ ...f, ...(counts[i] || { added: 0, removed: 0 }) }));
}

/** One file's patch cut to `maxLines` / `maxChars`, on a line border and with a note saying so. */
function boundPatch(patch, maxLines, maxChars) {
  const lines = patch.replace(/\n$/, "").split("\n");
  const out = [];
  let used = 0;
  let inKey = false;
  for (const raw of lines) {
    let line = raw.replace(SECRET_TEXT, "[hidden]");
    if (line.length > LINE_MAX) line = `${line.slice(0, LINE_MAX)}…`;
    // A pasted private key: keep its markers, drop its body.
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) inKey = !/-----END /.test(line);
    else if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line) || line.startsWith("@@")) inKey = false;
    else if (inKey) line = `${line[0] || " "}[hidden]`;
    if (out.length >= maxLines || used + line.length + 1 > maxChars) {
      out.push(`\\ Cut: ${lines.length - out.length} more lines not shown`);
      return out.join("\n");
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join("\n");
}

/** Pair the file list with its patches and apply the limits. */
function boundFiles(files, patches, limits) {
  const kept = [];
  let chars = 0;
  for (const [i, f] of files.slice(0, limits.files).entries()) {
    const room = limits.chars - chars;
    if (room < 400) break;
    const raw = patches?.[i];
    const header = `diff --git a/${f.oldPath || f.path} b/${f.path}`;
    let patch;
    if (isSecretFile(f.path) || (f.oldPath && isSecretFile(f.oldPath))) patch = `${header}\n${NOTE_HIDDEN}`;
    else if (!raw) patch = `${header}\n${NOTE_TOO_BIG}`;
    else patch = boundPatch(raw, limits.fileLines, room - 60);
    kept.push({ ...f, patch });
    chars += patch.length + 1;
  }
  return { files: kept, moreFiles: files.length - kept.length };
}

/**
 * @param {object} o
 * @param {string} o.worktree
 * @param {string} [o.base] base branch name
 * @param {(text: string) => void} [o.onEdit] unified diff of one edit, bounded
 * @param {(changes: object) => void} [o.onChanges] everything on the branch so far, bounded
 * @param {(message: string) => void} [o.onError] called once, when tracking stops
 */
export function createChangeTracker({ worktree, base = "main", onEdit, onChanges, onError, minGapMs = 4_000 }) {
  let dir = null;
  let index = null;
  let env = null;
  let realIndex = null;
  let baseRef = null;
  let lastTree = null;
  let sentKey = null;
  let sentAt = 0;
  let failures = 0;
  let stopped = false;
  let wanted = false;
  let running = null;
  let later = null;

  const git = async (args, { maxBuffer = 8 * 1024 * 1024 } = {}) =>
    (
      await execFileAsync(
        "git",
        ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", ...args],
        { cwd: worktree, env: env || process.env, maxBuffer, timeout: GIT_TIMEOUT_MS }
      )
    ).stdout;
  const gitPath = async (name) => resolve(worktree, (await git(["rev-parse", "--git-path", name])).trim());

  // Runs inside the first look, so a full or read-only temp folder ends the tracking and never the launch.
  async function init() {
    const shared = await gitPath("objects");
    dir ??= mkdtempSync(join(tmpdir(), "seos-changes-"));
    index = join(dir, "index");
    const objects = join(dir, "objects");
    mkdirSync(objects, { recursive: true });
    realIndex = await gitPath("index");
    baseRef = await git(["rev-parse", "--verify", "--quiet", `origin/${base}`]).then(() => `origin/${base}`, () => base);
    env = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: shared,
      GIT_OPTIONAL_LOCKS: "0",
    };
  }

  /** The worktree as a tree id. A fresh copy of the agent's index each time keeps .gitignore edits honest. */
  async function snapshot() {
    rmSync(`${index}.lock`, { force: true });
    if (existsSync(realIndex)) {
      const { atime, mtimeMs } = statSync(realIndex);
      copyFileSync(realIndex, index);
      // Git trusts a cached entry that is older than its index file, so a copy that looked newer than
      // the original would hide an edit of the same size made in the same second.
      utimesSync(index, atime, Math.floor(mtimeMs) / 1000);
    }
    await git(["add", "-A"]);
    return (await git(["write-tree"])).trim();
  }

  async function diff(from, to, limits) {
    const range = ["--no-ext-diff", "--no-textconv", "--no-color", "-M", from, to];
    const files = parseFileList(await git(["diff", "--raw", "--numstat", "-z", ...range], { maxBuffer: 32 * 1024 * 1024 }));
    if (!files.length) return { files: [], moreFiles: 0, totals: { files: 0, added: 0, removed: 0 } };
    let patches = null;
    try {
      const text = await git(["diff", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", ...range], { maxBuffer: 32 * 1024 * 1024 });
      // Content lines carry a prefix, so "diff --git" at a line start is always a file header.
      patches = text.split(/^(?=diff --git )/m).filter(Boolean);
      if (patches.length !== files.length) patches = null;
    } catch (err) {
      if (err?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw err;
    }
    const totals = files.reduce((t, f) => ({ files: t.files + 1, added: t.added + f.added, removed: t.removed + f.removed }), { files: 0, added: 0, removed: 0 });
    return { ...boundFiles(files, patches, limits), totals };
  }

  /** What a PR would compare against, also while a merge of the base is still being resolved. */
  async function comparedCommit() {
    const tips = ["HEAD"];
    if (await git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).then(() => true, () => false)) tips.push("MERGE_HEAD");
    return (await git(["merge-base", baseRef, ...tips])).trim();
  }

  async function sendBranch(tree, { force = false } = {}) {
    if (!onChanges) return;
    const wait = sentAt + minGapMs - Date.now();
    if (!force && wait > 0) {
      // An agent can think for minutes after an edit, so the held-back update goes out by itself.
      later ??= setTimeout(() => {
        later = null;
        poke();
      }, wait);
      return;
    }
    const from = await comparedCommit();
    const key = `${from}:${tree}`;
    if (key === sentKey) return;
    onChanges({ base, baseSha: from, ...(await diff(from, tree, BRANCH_LIMITS)) });
    sentKey = key;
    sentAt = Date.now();
  }

  async function pass({ final = false } = {}) {
    if (!env) await init();
    const tree = await snapshot();
    if (lastTree && tree !== lastTree && onEdit) {
      const { files, moreFiles } = await diff(lastTree, tree, EDIT_LIMITS);
      const text = files.map((f) => f.patch).join("\n");
      if (text) onEdit(moreFiles ? `${text}\n\\ Cut: ${moreFiles} more files not shown` : text);
    }
    const first = lastTree === null;
    lastTree = tree;
    await sendBranch(tree, { force: final || first });
  }

  function run(opts) {
    if (running) return running;
    running = (async () => {
      do {
        wanted = false;
        try {
          await pass(opts);
          failures = 0;
        } catch (err) {
          failures += 1;
          if (failures >= MAX_FAILURES) {
            stopped = true;
            onError?.(String(err?.stderr || err?.message || err).trim().split("\n")[0].slice(0, 200));
          }
        }
      } while (wanted && !stopped);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  function poke() {
    if (stopped) return;
    wanted = true;
    void run();
  }

  return {
    /** A tool call just finished. Calls that arrive during a pass share the next one. */
    poke,
    /** Wait for what is under way, then take one last look. */
    async flush() {
      await running;
      if (!stopped) await run({ final: true });
    },
    async close() {
      stopped = true;
      clearTimeout(later);
      await running;
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Posts only the newest value: one request at a time, and a value that a newer one replaced is
 * skipped. A plane without the endpoint answers 404, and then nothing more is sent.
 */
export function createLatestSender(post) {
  let next = null;
  let sending = null;
  let off = false;
  const loop = async () => {
    while (next && !off) {
      const value = next;
      next = null;
      try {
        await post(value);
      } catch (err) {
        if (err?.status === 404) off = true;
        console.warn("launch changes post:", err?.message || err);
      }
    }
    sending = null;
  };
  return {
    push(value) {
      next = value;
      if (!off) sending ??= loop();
    },
    async flush() {
      await sending;
    },
  };
}
