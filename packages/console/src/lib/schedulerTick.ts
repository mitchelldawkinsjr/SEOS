import type { Workstream } from "../api/types";

type TickLaunch = {
  workstreamId?: string;
  workstreamKey?: string | null;
  ok?: boolean;
  model?: string | null;
  error?: string;
  code?: string;
  released?: boolean;
};

type TickDeferred = {
  workstreamId?: string;
  workstreamKey?: string | null;
  reason?: string;
  code?: string;
  decision?: string;
};

export type TickPayload = {
  launched?: unknown[];
  deferred?: unknown[];
  mode?: string;
};

function labelFor(item: { workstreamKey?: string | null; workstreamId?: string }) {
  return item.workstreamKey || item.workstreamId || "?";
}

function shortModel(model?: string | null) {
  if (!model) return null;
  const parts = String(model).split("/");
  return parts[parts.length - 1] || model;
}

/** Operator-facing summary of a scheduler tick, using current workstream posture when idle. */
export function formatSchedulerTickNote(
  payload: TickPayload | null | undefined,
  workstreams: Workstream[],
  { prefix = "" }: { prefix?: string } = {},
): string {
  const launched = (Array.isArray(payload?.launched) ? payload!.launched : []) as TickLaunch[];
  const deferred = (Array.isArray(payload?.deferred) ? payload!.deferred : []) as TickDeferred[];
  const ok = launched.filter((l) => l && l.ok !== false && !l.error && l.code !== "E12");
  const failed = launched.filter((l) => l && (l.ok === false || l.error || l.code === "E12"));

  const parts: string[] = [];
  if (prefix) parts.push(prefix);

  if (ok.length) {
    parts.push(
      `Launched ${ok
        .map((l) => {
          const model = shortModel(l.model);
          return model ? `${labelFor(l)} (${model})` : labelFor(l);
        })
        .join(", ")}.`,
    );
  }
  if (failed.length) {
    parts.push(
      `Failed ${failed
        .map((l) => `${labelFor(l)}: ${l.error || l.code || "launch failed"}`)
        .join("; ")}.`,
    );
  }
  if (deferred.length) {
    parts.push(
      `Deferred ${deferred
        .map((d) => `${labelFor(d)}${d.reason || d.code ? ` (${d.reason || d.code})` : ""}`)
        .join(", ")}.`,
    );
  }

  if (ok.length || failed.length || deferred.length) {
    return parts.join(" ");
  }

  const ready = workstreams.filter((w) => w.status === "ready");
  const running = workstreams.filter((w) =>
    ["running", "leased", "validating", "review"].includes(String(w.status)),
  );
  const blocked = workstreams.filter((w) =>
    String(w.status).startsWith("blocked") || w.status === "blocked_dependency",
  );
  const recovery = workstreams.filter((w) => w.status === "recovery_required");

  if (running.length) {
    const detail = running
      .map((w) => {
        const key = w.key || w.title || w.id;
        const model = shortModel(w.checkpoint?.model);
        const attempt = w.attempt?.state;
        const bits = [key];
        if (model) bits.push(model);
        if (attempt) bits.push(`attempt ${attempt}`);
        return bits.join(" · ");
      })
      .join("; ");
    parts.push(
      `Nothing new to claim — already active: ${detail}. Tick only admits ready workstreams.`,
    );
  } else if (ready.length) {
    parts.push(
      `${ready.length} ready but none launched (check concurrency, route policy, or leases).`,
    );
  } else if (recovery.length) {
    parts.push(
      `No ready workstreams — ${recovery.map((w) => w.key || w.id).join(", ")} need recovery.`,
    );
  } else if (blocked.length && workstreams.length) {
    parts.push(
      `No ready workstreams — ${blocked.length} blocked on dependencies.`,
    );
  } else if (!workstreams.length) {
    parts.push("No workstreams on this epic yet.");
  } else {
    parts.push("No ready workstreams to launch.");
  }

  return parts.join(" ");
}

export function summarizeWorkstreamPosture(workstreams: Workstream[]) {
  const counts = {
    ready: 0,
    running: 0,
    blocked: 0,
    other: 0,
  };
  for (const w of workstreams) {
    const s = String(w.status || "");
    if (s === "ready") counts.ready += 1;
    else if (["running", "leased", "validating", "review"].includes(s)) counts.running += 1;
    else if (s.startsWith("blocked") || s === "blocked_dependency") counts.blocked += 1;
    else counts.other += 1;
  }
  return counts;
}

export function workstreamStatePill(status: string): string {
  const s = String(status || "").toLowerCase();
  if (s === "running" || s === "leased" || s === "validating") return "pill pill-teal tight";
  if (s === "ready") return "pill pill-amber tight";
  if (s.startsWith("blocked") || s === "recovery_required" || s === "cancelled") {
    return "pill pill-danger tight";
  }
  return "pill tight";
}

export function workstreamStateLabel(status: string): string {
  const s = String(status || "");
  if (s === "blocked_dependency") return "blocked (dependency)";
  if (s === "recovery_required") return "recovery required";
  if (s === "ready") return "ready";
  return s || "—";
}
