import { createHash } from "node:crypto";
import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function pickState(states, group) {
  const inGroup = states.filter((s) => s.group === group);
  return (inGroup.find((s) => s.is_default) || inGroup.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))[0])?.id;
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// shortcut: the body is escaped plain text (safe, no Markdown rendering); render Markdown when bodies are commonly exported.
export function describeIssue(issue, includeBodies) {
  let html = `<p>Imported from <a href="${escapeHtml(issue.html_url)}">GitHub #${issue.number}</a></p>`;
  if (includeBodies && issue.body) html += `<pre>${escapeHtml(issue.body)}</pre>`;
  return html;
}

const ids = (v) => (v || []).map((x) => (typeof x === "string" ? x : x.id)).sort();
const isMine = (r, extId) => r.external_source === SOURCE && String(r.external_id) === String(extId);

/**
 * Import one GitHub repo into Plane. Without `apply` nothing is written. GitHub owns
 * names, state and GitHub labels; other Plane labels and the description (after create) are kept.
 */
export async function importRepo({ github, plane, repo: fullName, apply = false, includeBodies = false, identifier, log = () => {} }) {
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  const warnings = [];
  const errors = [];
  const [repo, ghLabels, issues] = await Promise.all([
    github.getRepo(fullName),
    github.listLabels(fullName),
    github.listIssues(fullName),
  ]);

  const tally = async (kind, key, existing, desired, same, write) => {
    if (existing && same) return counts.unchanged++, existing;
    const action = existing ? "update" : "create";
    if (!apply) {
      counts[action === "create" ? "created" : "updated"]++;
      log(`would ${action} ${kind} ${key}`);
      return existing;
    }
    try {
      const { data, outcome } = await write(desired);
      counts[outcome === "created" ? "created" : "updated"]++;
      return data;
    } catch (err) {
      counts.failed++;
      errors.push(`${kind} ${key}: ${err.message}`);
      return existing;
    }
  };

  // Project: matched only by external id, never by name.
  const projects = await plane.listProjects();
  let project = projects.find((p) => isMine(p, repo.id));
  const ident = project?.identifier || identifier || deriveIdentifier(repo.name);
  const clash = !project && projects.find((p) => p.identifier?.toUpperCase() === ident.toUpperCase());
  if (clash) throw new Error(`identifier ${ident} is already used by Plane project "${clash.name}"; pass --identifier`);
  const projectBody = {
    name: repo.name,
    identifier: ident,
    external_source: SOURCE,
    external_id: String(repo.id),
    ...(project ? {} : { network: 0, description: `Imported from ${repo.html_url}` }),
  };
  project = await tally("project", repo.full_name, project, projectBody, project?.name === repo.name, (b) =>
    plane.upsertProject(b)
  );
  if (!project) {
    counts.skipped += ghLabels.length + issues.length;
    log(`dry run: project does not exist yet, so ${ghLabels.length} labels and ${issues.length} issues would be created`);
    return { counts, warnings, errors, repo: repo.full_name, identifier: ident, private: repo.private };
  }

  const pid = project.id;
  const [states, planeLabels, items] = await Promise.all([
    plane.listStates(pid),
    plane.listLabels(pid),
    plane.listWorkItems(pid),
  ]);

  const labelIdByGh = new Map();
  for (const l of ghLabels) {
    const existing = planeLabels.find((p) => isMine(p, l.id));
    const body = { name: l.name, color: `#${l.color}`, external_source: SOURCE, external_id: String(l.id) };
    const same = existing && existing.name === l.name && existing.color?.toLowerCase() === body.color.toLowerCase();
    const got = await tally("label", l.name, existing, body, same, (b) => plane.upsertLabel(pid, b));
    if (got?.id) labelIdByGh.set(l.id, got.id);
  }
  const managedLabelIds = new Set([
    ...labelIdByGh.values(),
    ...planeLabels.filter((p) => p.external_source === SOURCE).map((p) => p.id),
  ]);

  for (const issue of issues) {
    const key = `#${issue.number}`;
    const group = stateGroupFor(issue);
    let stateId = pickState(states, group);
    if (!stateId && group === "cancelled") stateId = pickState(states, "completed");
    if (!stateId) {
      warnings.push(`${key}: no "${group}" state in project; left on the project default`);
    }
    const existing = items.find((w) => isMine(w, issue.id));
    const unmanaged = ids(existing?.label_ids ?? existing?.labels).filter((id) => !managedLabelIds.has(id));
    const labelIds = [
      ...unmanaged,
      ...issue.labels.map((l) => labelIdByGh.get(l.id)).filter(Boolean),
    ].sort();
    const body = {
      name: issue.title.slice(0, 255),
      external_source: SOURCE,
      external_id: String(issue.id),
      label_ids: labelIds,
      ...(stateId ? { state_id: stateId } : {}),
      ...(existing ? {} : { description_html: describeIssue(issue, includeBodies) }),
    };
    const same =
      existing &&
      existing.name === body.name &&
      (!stateId || (existing.state_id ?? existing.state) === stateId) &&
      ids(existing.label_ids ?? existing.labels).join() === labelIds.join();
    await tally("issue", key, existing, body, same, (b) => plane.upsertWorkItem(pid, b));
  }

  return {
    counts,
    warnings,
    errors,
    repo: repo.full_name,
    identifier: project.identifier,
    private: repo.private,
    url: plane.projectUrl(pid),
  };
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
