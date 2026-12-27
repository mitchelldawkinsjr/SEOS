/**
 * SEOS epics → Plane epics (work items of type "Epic"), one way. One per epic, never per stream.
 * Identity is (external_source="seos", external_id=epic.id); the only managed label is "waiting".
 * They live in the repo's one Plane project, which the GitHub import also uses (repoProject).
 * Field ownership: SEOS owns title, type, state, the waiting label and the initial description.
 * Plane owns priority/other labels and edits to the description after create.
 */
import { reconcile } from "./reconcile.mjs";
import { repoProject } from "./import.mjs";

export const EPIC_SOURCE = "seos";
export const EPIC_TYPE = "Epic";
export const WAITING_LABEL = "waiting";

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const planeName = (s) => String(s ?? "").slice(0, 255).trim();

/** An epic is waiting on the owner while its plan awaits approval or any stream is waiting_human. */
export function epicIsWaiting(epic) {
  if (epic?.state === "awaiting_approval") return true;
  return (epic?.workstreams || []).some((ws) => ws.state === "waiting_human");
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
    itemType: EPIC_TYPE,
    labels: [{ key: WAITING_LABEL, name: WAITING_LABEL, color: "#f59e0b" }],
    modules: [],
    items: epics.map((epic) => ({
      key: epic.id,
      label: epic.id,
      name: planeName(epic.title),
      stateGroup: epicStateGroup(epic.state),
      labelKeys: epicIsWaiting(epic) ? [WAITING_LABEL] : [],
      description_html: describeEpic(epic, includeBodies),
    })),
  };
}

/** One-way reconcile of a repo's epics into Plane. Reruns write only what changed. */
export async function syncEpics({ github, plane, repo: fullName, epics, includeBodies = false, identifier, apply = true, log }) {
  const repo = await github.getRepo(fullName);
  return reconcile({ plane, spec: epicSpec({ repo, epics, includeBodies }), apply, identifierOverride: identifier, log });
}
