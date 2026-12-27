/**
 * SEOS epics → Plane work items, one way. One Plane item per epic, never per stream.
 * Identity is (external_source="seos", external_id=epic.id); the only managed label is "waiting".
 * Field ownership: SEOS owns title, state, the waiting label and the initial description.
 * Plane owns priority/other labels and edits to the description after create.
 */
import { reconcile } from "./reconcile.mjs";
import { deriveIdentifier } from "./import.mjs";

export const EPIC_SOURCE = "seos";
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

/** Initial description, written only when the Plane item is created; later edits belong to Plane. */
export function describeEpic(epic) {
  const parts = [`<p>Synced from SEOS epic <code>${escapeHtml(epic.id)}</code></p>`];
  if (epic.objective) parts.push(`<pre>${escapeHtml(epic.objective)}</pre>`);
  return parts.join("");
}

/** Build the canonical reconcile spec for one repo's SEOS epics. */
export function epicSpec({ repo, epics }) {
  const repoName = String(repo).split("/").pop() || String(repo);
  return {
    source: EPIC_SOURCE,
    project: {
      key: repo,
      name: repoName,
      identifier: deriveIdentifier(repoName),
      description: `SEOS epics for ${repo}`,
    },
    labels: [{ key: WAITING_LABEL, name: WAITING_LABEL, color: "#f59e0b" }],
    modules: [],
    items: epics.map((epic) => ({
      key: epic.id,
      label: epic.id,
      name: planeName(epic.title),
      stateGroup: epicStateGroup(epic.state),
      labelKeys: epicIsWaiting(epic) ? [WAITING_LABEL] : [],
      description_html: describeEpic(epic),
    })),
  };
}

/** One-way reconcile of a repo's epics into Plane. Reruns write only what changed. */
export function syncEpics({ plane, repo, epics, apply = true, log }) {
  return reconcile({ plane, spec: epicSpec({ repo, epics }), apply, log });
}
