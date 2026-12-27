import { createHash } from "node:crypto";
import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcile } from "./reconcile.mjs";

export const SOURCE = "github";

// Open issues carrying these SEOS labels (packages/cli LABELS) are in progress; others get the default open state.
// shortcut: fixed map, make it configurable when a repo uses other workflow labels.
export const OPEN_STATE_LABELS = { "agent-working": "started", "pr-opened": "started" };

/** Deterministic project identifier: initials of a multi-part name, else the first 5 letters. */
export function deriveIdentifier(repoName) {
  const parts = repoName.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  let id = parts.length > 1 ? parts.map((p) => p[0]).join("") : parts[0] || "REPO";
  if (id.length < 2) id = parts.join("");
  if (!/^[A-Z]/.test(id)) id = `R${id}`;
  return id.slice(0, 5);
}

export function stateGroupFor(issue) {
  if (issue.state === "closed") return issue.state_reason === "not_planned" ? "cancelled" : "completed";
  for (const l of issue.labels || []) {
    const g = OPEN_STATE_LABELS[typeof l === "string" ? l : l.name];
    if (g) return g;
  }
  return "unstarted";
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// shortcut: the body is escaped plain text (safe, no Markdown rendering); render Markdown when bodies are commonly exported.
export function describeIssue(issue, includeBodies) {
  let html = `<p>Imported from <a href="${escapeHtml(issue.html_url)}">GitHub #${issue.number}</a></p>`;
  if (includeBodies && issue.body) html += `<pre>${escapeHtml(issue.body)}</pre>`;
  return html;
}

const milestoneStatus = (m) => (m.state === "closed" ? "completed" : "planned");

/** The one Plane project of a GitHub repo, shared by the issue import and the epic sync. */
export const repoProject = (repo) => ({
  source: SOURCE,
  key: repo.id,
  name: repo.name,
  identifier: deriveIdentifier(repo.name),
  description: `Imported from ${repo.html_url}`,
});

/** GitHub repo → canonical spec for reconcile(). Pure; exported for tests. */
export function githubSpec({ repo, labels, milestones, issues, includeBodies }) {
  const warnings = [];
  const byUrl = new Map(issues.map((i) => [i.url, i]));
  const items = issues.map((issue) => {
    let parentKey = null;
    if (issue.parent_issue_url) {
      const parent = byUrl.get(issue.parent_issue_url);
      if (parent) parentKey = parent.id;
      else warnings.push(`#${issue.number}: parent is in another repo (${issue.parent_issue_url}); link not set`);
    }
    return {
      key: issue.id,
      label: `#${issue.number}`,
      name: issue.title,
      stateGroup: stateGroupFor(issue),
      labelKeys: (issue.labels || []).map((l) => l.id).filter(Boolean),
      moduleKey: issue.milestone?.id ?? null,
      parentKey,
      description_html: describeIssue(issue, includeBodies),
    };
  });
  return {
    warnings,
    spec: {
      source: SOURCE,
      project: repoProject(repo),
      labels: labels.map((l) => ({ key: l.id, name: l.name, color: `#${l.color}` })),
      modules: milestones.map((m) => ({ key: m.id, name: m.title, status: milestoneStatus(m), target_date: m.due_on?.slice(0, 10) || null })),
      items,
    },
  };
}

/**
 * Import one GitHub repo into Plane: project, labels, milestones → modules, issues (PRs dropped),
 * native sub-issues → parents. Without `apply` nothing is written. Never writes to GitHub.
 */
export async function importRepo({ github, plane, repo: fullName, apply = false, includeBodies = false, identifier, log = () => {} }) {
  const [repo, labels, milestones, issues] = await Promise.all([
    github.getRepo(fullName),
    github.listLabels(fullName),
    github.listMilestones(fullName),
    github.listIssues(fullName),
  ]);
  const { spec, warnings } = githubSpec({ repo, labels, milestones, issues, includeBodies });
  const r = await reconcile({ plane, spec, apply, identifierOverride: identifier, log });
  return { ...r, warnings: [...warnings, ...r.warnings], repo: repo.full_name, private: repo.private };
}

/**
 * One import per workspace+repo at a time on this machine; a lock left by a dead process is taken over.
 * shortcut: a local file lock; the server-side scheduler (M2) needs a durable DB lock instead.
 */
export async function withRepoLock(workspace, repo, fn, dir = tmpdir()) {
  const path = join(dir, `seos-plane-${createHash("sha256").update(`${workspace}/${repo}`).digest("hex").slice(0, 16)}.lock`);
  for (let tries = 0; ; tries++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== "EEXIST" || tries > 0) throw new Error(`another Plane import of ${repo} is running`);
      const pid = Number(readFileSync(path, "utf8"));
      try {
        process.kill(pid, 0);
        throw new Error(`another Plane import of ${repo} is running (pid ${pid})`);
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
        unlinkSync(path);
      }
    }
  }
  try {
    return await fn();
  } finally {
    unlinkSync(path);
  }
}
