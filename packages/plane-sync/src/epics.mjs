/**
 * SEOS epics → regular Plane work items labelled "epic", one way. One per epic, never per stream.
 * Plane's own Epic type needs a paid plan, so no work item type is read or written.
 * Identity is (external_source="seos", external_id=epic.id); the managed labels are "epic" and "waiting".
 * They live in the repo's one Plane project, which the GitHub import also uses (repoProject).
 * Field ownership: SEOS owns title, state, its two labels and the initial description.
 * Plane owns priority/other labels and edits to the description after create.
 */
import { reconcile } from "./reconcile.mjs";
import { repoProject } from "./import.mjs";

export const EPIC_SOURCE = "seos";
export const EPIC_LABEL = "epic";
export const WAITING_LABEL = "waiting";

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const planeName = (s) => String(s ?? "").slice(0, 255).trim();

/** An epic is waiting on the owner while its plan awaits approval or any stream is waiting_human. */
export function epicIsWaiting(epic) {
  if (epic?.state === "awaiting_approval") return true;
  return (epic?.workstreams || []).some((ws) => ws.state === "waiting_human");
}

const titleKey = (epic) => String(epic.title ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Drafts that repeat the title of an epic past draft (and not cancelled) in the same repo.
 * They would show the same epic twice in Plane, so they are left out.
 */
export function supersededDrafts(epics) {
  const live = new Set(epics.filter((e) => e.state !== "draft" && e.state !== "cancelled").map(titleKey));
  return epics.filter((e) => e.state === "draft" && live.has(titleKey(e)));
}

/** Plane state group for a SEOS epic state. */
export function epicStateGroup(state) {
  switch (state) {
    case "draft":
      return "backlog";
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "active":
    case "paused":
    case "blocked":
    case "awaiting_acceptance":
      return "started";
    case "planning":
    case "awaiting_approval":
    case "approved":
    default:
      return "unstarted";
  }
}

/** Initial description, written only on create; the objective needs the repo's include-bodies consent. */
export function describeEpic(epic, includeBodies = false) {
  const parts = [`<p>Synced from SEOS epic <code>${escapeHtml(epic.id)}</code></p>`];
  if (includeBodies && epic.objective) parts.push(`<pre>${escapeHtml(epic.objective)}</pre>`);
  return parts.join("");
}

/** Build the canonical reconcile spec for one GitHub repo's SEOS epics. */
export function epicSpec({ repo, epics, includeBodies }) {
  return {
    source: EPIC_SOURCE,
    project: repoProject(repo),
    labels: [
      { key: EPIC_LABEL, name: EPIC_LABEL, color: "#7c3aed" },
      { key: WAITING_LABEL, name: WAITING_LABEL, color: "#f59e0b" },
    ],
    modules: [],
    items: epics.map((epic) => ({
      key: epic.id,
      label: epic.id,
      name: planeName(epic.title),
      stateGroup: epicStateGroup(epic.state),
      labelKeys: epicIsWaiting(epic) ? [EPIC_LABEL, WAITING_LABEL] : [EPIC_LABEL],
      description_html: describeEpic(epic, includeBodies),
    })),
  };
}

/** One-way reconcile of a repo's epics into Plane. Reruns write only what changed. */
export async function syncEpics({ github, plane, repo: fullName, epics, includeBodies = false, identifier, apply = true, log }) {
  const repo = await github.getRepo(fullName);
  const left = supersededDrafts(epics);
  const synced = epics.filter((epic) => !left.includes(epic));
  const result = await reconcile({ plane, spec: epicSpec({ repo, epics: synced, includeBodies }), apply, identifierOverride: identifier, log });
  result.counts.skipped += left.length;
  for (const epic of left) result.warnings.push(`${epic.id}: draft left out, it repeats the title of another epic in this repo`);
  return result;
}
