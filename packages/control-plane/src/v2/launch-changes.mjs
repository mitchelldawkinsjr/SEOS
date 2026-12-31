/**
 * The Changes tab: one unified diff of everything a launch has changed so far, before a PR exists.
 * The Mac worker sends it already bounded; the limits here only keep a wrong payload out of the db.
 */
import { isCloudWorkerId } from "./store.mjs";

const MAX_FILES = 300;
const MAX_CHARS = 600_000;
const STATUSES = ["added", "deleted", "renamed", "copied", "modified"];

const count = (v) => Math.max(0, Math.trunc(Number(v)) || 0);

/** The stored shape, from whatever a worker posted. */
export function cleanChanges(raw = {}) {
  const files = [];
  let chars = 0;
  const list = Array.isArray(raw?.files) ? raw.files : [];
  for (const f of list.slice(0, MAX_FILES)) {
    const path = String(f?.path || "").slice(0, 1000);
    const patch = String(f?.patch || "");
    if (!path || chars + patch.length > MAX_CHARS) break;
    chars += patch.length;
    files.push({
      path,
      oldPath: f.oldPath ? String(f.oldPath).slice(0, 1000) : null,
      status: STATUSES.includes(f.status) ? f.status : "modified",
      added: count(f.added),
      removed: count(f.removed),
      patch,
    });
  }
  const total = (key) => files.reduce((n, f) => n + f[key], 0);
  return {
    base: String(raw?.base || "main").slice(0, 200),
    baseSha: /^[0-9a-f]{7,64}$/i.test(raw?.baseSha || "") ? raw.baseSha : null,
    files,
    moreFiles: count(raw?.moreFiles) + (list.length - files.length),
    totals: {
      files: count(raw?.totals?.files) || files.length,
      added: count(raw?.totals?.added) || total("added"),
      removed: count(raw?.totals?.removed) || total("removed"),
    },
  };
}

/**
 * The Changes tab's answer for one launch. `source` says why there may be no diff:
 * `cloud` (no Mac worktree; the work shows on GitHub once pushed), `reviewer` (changes nothing),
 * or `worker` (a Mac worker, which sends its first update as the run starts).
 */
export function launchChangesView(store, launchId) {
  const launch = store.getRemoteLaunch(launchId);
  if (!launch) throw Object.assign(new Error("not found"), { status: 404 });
  const intent = launch.intent || {};
  const saved = store.getRemoteLaunchChanges(launchId);
  const reviewer = String(intent.role || "").toLowerCase() === "reviewer";
  const source = isCloudWorkerId(launch.claimedBy) ? "cloud" : reviewer ? "reviewer" : "worker";
  const link = source === "cloud" ? githubLink(store, launch) : null;
  return {
    launchId: launch.id,
    state: launch.state,
    source,
    rev: saved?.rev || 0,
    at: saved?.at || null,
    changes: saved?.changes || null,
    ...(link ? { link } : {}),
  };
}

/** Where a cloud agent's pushed work can be read: its PR, or the branch compared with its base. */
function githubLink(store, launch) {
  const ws = store.getWorkstream(launch.workstreamId);
  const pr = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.exec(String(ws?.prRef || ""));
  if (pr) return { kind: "pull_request", url: `${pr[0]}/files` };
  const repo = String(launch.intent?.repo || "");
  const branch = launch.intent?.branch;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !branch) return null;
  const ref = (name) => String(name).split("/").map(encodeURIComponent).join("/");
  return { kind: "branch", url: `https://github.com/${repo}/compare/${ref(launch.intent.baseBranch || "main")}...${ref(branch)}` };
}
