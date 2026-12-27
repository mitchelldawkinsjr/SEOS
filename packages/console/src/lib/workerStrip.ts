import type { BoardWorker, CloudSummary } from "../api/types";

const AGENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  chatgpt: "ChatGPT",
  cursor: "Cursor",
};

export function cloudAgentName(agent: string | null | undefined): string {
  return AGENT_NAMES[String(agent || "")] || "Cloud agent";
}

export function ago(iso: string | undefined, nowMs: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export function workerLabel(w: BoardWorker): string {
  return w.cloud ? cloudAgentName(w.agent) : String(w.meta?.hostname || w.id);
}

export function workerStatus(w: BoardWorker): string {
  if (w.cloud) return w.status === "quiet" ? "no word" : w.status || "waiting";
  return w.healthy === false ? "offline" : w.busy ? "busy" : "idle";
}

export function workerTone(w: BoardWorker): "danger" | "warn" | "ok" {
  if (w.claudeLogin?.needed) return "danger";
  return w.healthy === false ? "warn" : "ok";
}

/** What the worker holds, e.g. "B: Restore button (fix round)"; null when it holds nothing. */
export function workText(w: BoardWorker): string | null {
  if (!w.work) return null;
  const text = [w.work.key, w.work.title].filter(Boolean).join(": ") || "a work stream";
  return w.work.fixRound ? `${text} (fix round)` : text;
}

/** One line for attached workers, most urgent first: "1 needs login · 3 busy · 1 idle". */
export function attachedSummary(workers: BoardWorker[]): string {
  const attached = workers.filter((w) => !w.cloud);
  if (!attached.length) return "No workers";
  const login = attached.filter((w) => w.claudeLogin?.needed).length;
  const count = (status: string) => attached.filter((w) => workerStatus(w) === status).length;
  return [
    login ? `${login} ${login === 1 ? "needs" : "need"} login` : null,
    ...["busy", "idle", "offline"].map((s) => (count(s) ? `${count(s)} ${s}` : null)),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Cloud agents in a few words, for the compact strip. */
export function cloudShort(cloud: CloudSummary | undefined): string {
  if (cloud?.working) return `${cloud.working} cloud working`;
  if (cloud?.waiting) return `${cloud.waiting} cloud waiting`;
  return "no cloud agents";
}

/** Cloud agents in a sentence; when none is working it says so and when one was last here. */
export function cloudSentence(cloud: CloudSummary | undefined, nowMs: number): string {
  const agents = (n: number) => `${n} cloud ${n === 1 ? "agent" : "agents"}`;
  if (cloud?.working) return `${agents(cloud.working)} working`;
  if (cloud?.waiting) return `${agents(cloud.waiting)} waiting for work`;
  if (!cloud?.last) return "No cloud agents working";
  return `No cloud agents working · last was ${cloudAgentName(cloud.last.agent)}, ${ago(cloud.last.lastSeenAt, nowMs)}`;
}

export function stripTone(workers: BoardWorker[]): "danger" | "warn" | "ok" {
  const tones = workers.map(workerTone);
  return tones.includes("danger") ? "danger" : tones.includes("warn") ? "warn" : "ok";
}
