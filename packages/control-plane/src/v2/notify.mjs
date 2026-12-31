/**
 * Slack notifier: posts only what needs the owner — a PR ready to merge, a stream
 * waiting on a human, a failed run, a worker gone silent while holding a run, a
 * drafted milestone plan, sync/usage errors.
 *
 * Level-triggered like board sync: every interval it derives the current
 * attention items from SEOS state, drops ones already sent (durable notice keys
 * in the event log, so restarts never repost), and sends the rest as ONE message.
 * Keys are recorded only after Slack accepts the post, so a failed send retries.
 */

import { heldReason, listPaths } from "./scope-request.mjs";
import { milestoneStatus } from "./seed-plan.mjs";

export const NOTIFY_KINDS = ["ready", "human", "failed", "stalled", "milestone", "errors"];

const RECENT_MS = 30 * 60_000; // failures/errors older than this predate the notifier
const STALL_MS = 3 * 60_000; // claimed run with no heartbeat for this long
const MAX_LINES = 15;

const issueUrl = (ref) => (ref ? `https://github.com/${String(ref).replace("#", "/issues/")}` : null);
const link = (url, text) => (url ? `<${url}|${text}>` : text);
const recent = (iso, now) => iso && now - Date.parse(iso) < RECENT_MS;

/**
 * Attention items from current state: [{ key, kind, text }]. Pure (no I/O beyond
 * store reads) so it can be tested without Slack.
 */
export function collectAttention({ store, boardErrors = [], consoleUrl = "", now = Date.now() }) {
  const items = [];
  const epicLink = (epicId, text) => link(consoleUrl && epicId ? `${consoleUrl}/epics/${encodeURIComponent(epicId)}` : null, text);

  const workstreams = store.listWorkstreams();
  for (const ws of workstreams) {
    const role = String(ws.role || "").toLowerCase();
    if (ws.state === "awaiting_merge" && ws.prRef && role === "implementer") {
      const v = store.latestReviewVerdict?.(ws.id);
      const reviewer = v?.reviewerWorkstreamId ? store.getWorkstream(v.reviewerWorkstreamId)?.key : null;
      items.push({
        key: `slack:ready:${ws.id}:${ws.prRef}`,
        kind: "ready",
        text: `:white_check_mark: *[${ws.key}] ready to merge* — ${link(ws.prRef, `PR #${ws.prRef.split("/").pop()}`)}${reviewer ? ` (approved by [${reviewer}])` : ""} · ${link(issueUrl(ws.githubIssueRef), "issue")}`,
      });
    }
    if (ws.state === "waiting_human") {
      const v = store.latestReviewVerdict?.(ws.id);
      const scope = store.openScopeRequest?.(ws.id);
      const why = scope
        ? scope.asked.length
          ? `needs your OK to change ${listPaths(scope.asked.map((f) => `\`${f}\``), 10)}`
          : scope.alreadyAllowed?.length
            ? `named files are already in scope (${listPaths(scope.alreadyAllowed.map((f) => `\`${f}\``), 10)}); confirm any unnamed files or approve an in-scope ${scope.parkedBy === "review" ? "fix round" : "resume"}`
            : `needs a scope change: ${heldReason(scope)}`
        : v?.accepted === false
          ? "review rejected again — repair limit reached"
          : "needs a decision";
      items.push({
        // updatedAt: each new parking is a new notice; staying parked is not
        key: `slack:human:${ws.id}:${ws.updatedAt || ""}`,
        kind: "human",
        text: `:raising_hand: *[${ws.key}] waiting on you* — ${why}. ${epicLink(ws.epicId, "Open epic")}${ws.prRef ? ` · ${link(ws.prRef, `PR #${ws.prRef.split("/").pop()}`)}` : ""}`,
      });
    }
  }

  const byId = new Map(workstreams.map((w) => [w.id, w]));
  for (const l of store.listRemoteLaunches({ state: "failed", limit: 50 })) {
    if (!recent(l.updatedAt, now)) continue;
    const ws = byId.get(l.workstreamId);
    const r = l.result || {};
    items.push({
      key: `slack:failed:${l.id}`,
      kind: "failed",
      text: `:x: *[${ws?.key || l.intent?.workstreamKey || "?"}] run failed* — \`${r.code || "error"}\`${r.message ? `: ${String(r.message).slice(0, 160)}` : ""} · ${epicLink(l.epicId, "Open epic")}`,
    });
  }

  for (const l of store.listRemoteLaunches({ state: "claimed", limit: 50 })) {
    const beat = l.heartbeatAt || l.claimedAt;
    if (!beat || now - Date.parse(beat) < STALL_MS) continue;
    const ws = byId.get(l.workstreamId);
    items.push({
      key: `slack:stalled:${l.id}`,
      kind: "stalled",
      text: `:warning: *Worker \`${l.claimedBy}\` went silent* holding [${ws?.key || "?"}] (last heartbeat ${beat.slice(11, 16)} UTC). It is reclaimed after the stale window; check the Mac if it does not come back.`,
    });
  }

  for (const epic of store.listEpics()) {
    if (epic.state === "cancelled" || epic.state === "completed") continue;
    const full = store.getEpic(epic.id);
    const { draft } = milestoneStatus(full, workstreams.filter((w) => w.epicId === epic.id));
    if (draft?.milestone) {
      items.push({
        key: `slack:milestone:${epic.id}:${draft.digest}`,
        kind: "milestone",
        text: `:memo: *${draft.milestone} plan drafted* for ${epicLink(epic.id, epic.title || "epic")} — review scopes and order, then approve.`,
      });
    }
  }

  for (const e of boardErrors) {
    const hour = new Date(now).toISOString().slice(0, 13);
    items.push({
      key: `slack:errors:board:${e.code}:${e.label || ""}:${hour}`,
      kind: "errors",
      text: `:rotating_light: *GitHub sync error* \`${e.code}\`${e.label ? ` on [${e.label}]` : ""}${e.message ? `: ${String(e.message).slice(0, 160)}` : ""}`,
    });
  }
  for (const ev of store.listEventsByType?.("usage_rejected", { sinceMs: RECENT_MS, now }) || []) {
    items.push({
      key: `slack:errors:usage:${ev.id}`,
      kind: "errors",
      text: `:rotating_light: *Usage not recorded* — ${String(ev.payload?.summary || "").slice(0, 200)}`,
    });
  }
  return items;
}

/** One Slack message for a batch of items (grouped so a burst is one ping). */
export function formatSlackMessage(items) {
  const shown = items.slice(0, MAX_LINES).map((i) => `• ${i.text}`);
  if (items.length > MAX_LINES) shown.push(`…and ${items.length - MAX_LINES} more in the console.`);
  const n = items.length;
  return { text: `SEOS: ${n} item${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} attention\n${shown.join("\n")}` };
}

export function createNotifier({
  store,
  boardSync = null,
  webhookUrl = process.env.SEOS_SLACK_WEBHOOK_URL || "",
  consoleUrl = (process.env.SEOS_V2_CONSOLE_URL || "").replace(/\/$/, ""),
  kinds = (process.env.SEOS_V2_SLACK_EVENTS || NOTIFY_KINDS.join(","))
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean),
  intervalMs = Number(process.env.SEOS_V2_SLACK_NOTIFY_MS || 60_000),
  enabled = Boolean(webhookUrl) && process.env.SEOS_V2_SLACK_NOTIFY !== "0",
  fetchImpl = globalThis.fetch,
  log = console,
} = {}) {
  const allowed = new Set(kinds);
  let timer = null;
  let inFlight = false;
  let last = { at: null, ok: null, sent: 0, error: null };

  async function post(body) {
    const res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Slack webhook returned ${res.status}`);
  }

  async function runOnce() {
    if (!enabled) return { skipped: true, reason: "disabled" };
    if (inFlight) return { skipped: true, reason: "in_flight" };
    inFlight = true;
    try {
      const boardErrors = boardSync?.status?.().last?.errors || [];
      const fresh = collectAttention({ store, boardErrors, consoleUrl })
        .filter((i) => allowed.has(i.kind))
        .filter((i) => !store.hasNotice(i.key));
      if (fresh.length) {
        await post(formatSlackMessage(fresh));
        for (const i of fresh) store.recordNotice(i.key, i.kind);
        log.log(`[notify] sent ${fresh.length} item(s) to Slack`);
      }
      last = { at: new Date().toISOString(), ok: true, sent: fresh.length, error: null };
      return last;
    } catch (err) {
      last = { at: new Date().toISOString(), ok: false, sent: 0, error: err.message };
      log.error?.(`[notify] ${err.message}`);
      return last;
    } finally {
      inFlight = false;
    }
  }

  /** Owner-triggered check that the webhook works (does not record anything). */
  async function sendTest() {
    if (!webhookUrl) return { ok: false, error: "SEOS_SLACK_WEBHOOK_URL is not set on the control plane" };
    try {
      await post({ text: ":wave: SEOS notifications are connected. You will hear about PRs ready to merge, streams waiting on you, failed runs and stalled workers." });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  function start() {
    if (!enabled || timer) return status();
    const ms = Math.max(15_000, Number(intervalMs) || 60_000);
    log.log(`[notify] Slack enabled interval=${ms}ms kinds=${[...allowed].join(",")}`);
    setTimeout(() => void runOnce(), 10_000);
    timer = setInterval(() => void runOnce(), ms);
    if (typeof timer.unref === "function") timer.unref();
    return status();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    return status();
  }

  function status() {
    // Never expose the webhook URL: it is a credential.
    return { enabled, configured: Boolean(webhookUrl), kinds: [...allowed], intervalMs, last };
  }

  return { start, stop, status, runOnce, sendTest };
}
