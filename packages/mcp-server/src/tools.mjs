import { createHash } from "node:crypto";
import {
  countByState,
  findNeedsReview,
  findStuck,
  groupEventsByWorkstream,
  summarizeWorkstream,
} from "./analysis.mjs";

const DONE_STATES = new Set(["merged", "cancelled"]);
const RUNNING_STATES = new Set(["leased", "running"]);

export class ToolError extends Error {}

/**
 * Build the tool list. Read tools are always present. Action tools exist only when
 * enableActions is true, always act as `actor` (an agent name the control plane must
 * list in SEOS_V2_STEWARD_ACTORS), and need a preview + confirm round trip.
 */
export function buildTools({ client, actor = "agent:steward", enableActions = false, now = () => Date.now() } = {}) {
  if (enableActions && !/^agent:[a-z0-9._-]+$/i.test(String(actor || ""))) {
    throw new Error(`SEOS_MCP_ACTOR must be an agent name like agent:steward (got "${actor}")`);
  }

  async function loadEvents(workstreams) {
    const epicIds = [...new Set(workstreams.filter((w) => !DONE_STATES.has(w.state)).map((w) => w.epicId).filter(Boolean))];
    const timelines = await Promise.all(epicIds.map((id) => client.getTimeline(id)));
    return groupEventsByWorkstream(timelines.flat());
  }

  async function getWorkstream(id) {
    if (!id) throw new ToolError("workstreamId is required");
    const all = await client.listWorkstreams();
    let ws = all.find((w) => w.id === id);
    if (!ws) {
      const byKey = all.filter((w) => w.key === id && !DONE_STATES.has(w.state));
      if (byKey.length > 1) throw new ToolError(`key ${id} matches ${byKey.length} open streams; pass the id`);
      ws = byKey[0];
    }
    if (!ws) throw new ToolError(`work stream ${id} not found`);
    return { ws };
  }

  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const epicIdProp = { type: "string", description: "Limit to one epic (optional)." };

  const tools = [
    {
      name: "seos_overview",
      title: "SEOS overview",
      description:
        "Snapshot of SEOS v2: epics, work streams by state, how many are stuck or need another review, and live workers. Start here.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: read,
      async handler() {
        const [epics, workstreams, agents] = await Promise.all([
          client.listEpics(),
          client.listWorkstreams(),
          client.getAgents().catch((err) => ({ error: err.message })),
        ]);
        const events = await loadEvents(workstreams);
        const stuck = findStuck(workstreams, events, { now: now() });
        const needsReview = findNeedsReview(workstreams, events, { now: now() });
        return {
          epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, repo: e.repo || e.repoFullName || null })),
          workstreamsByState: countByState(workstreams),
          stuck: stuck.map((s) => ({ id: s.id, key: s.key, kind: s.kind, state: s.state })),
          needsReview: needsReview.map((s) => ({ id: s.id, key: s.key, reviewer: s.reviewer?.key || null })),
          workers: Array.isArray(agents?.agents)
            ? agents.agents.map((a) => ({ name: a.displayName, status: a.status, assignment: a.currentAssignment }))
            : agents,
          actionsEnabled: enableActions,
        };
      },
    },
    {
      name: "seos_list_workstreams",
      title: "List work streams",
      description: "List SEOS work streams, newest first, optionally filtered by epic, state or role.",
      inputSchema: {
        type: "object",
        properties: {
          epicId: epicIdProp,
          state: { type: "string", description: "e.g. running, waiting_human, review, awaiting_merge" },
          role: { type: "string", description: "e.g. implementer, reviewer" },
          includeDone: { type: "boolean", description: "Include merged and cancelled streams (default false)." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." },
        },
        additionalProperties: false,
      },
      annotations: read,
      async handler({ epicId, state, role, includeDone = false, limit = 50 } = {}) {
        let list = await client.listWorkstreams({ epicId });
        if (!includeDone) list = list.filter((w) => !DONE_STATES.has(w.state));
        if (state) list = list.filter((w) => w.state === state);
        if (role) list = list.filter((w) => String(w.role || "").toLowerCase() === role.toLowerCase());
        return { count: list.length, workstreams: list.slice(0, limit).map(summarizeWorkstream) };
      },
    },
    {
      name: "seos_get_workstream",
      title: "Work stream detail",
      description: "One work stream with its recent timeline events (reviews, blockers, fixups). Accepts the id or the stream key.",
      inputSchema: {
        type: "object",
        properties: {
          workstreamId: { type: "string" },
          events: { type: "integer", minimum: 1, maximum: 100, description: "Recent events to include (default 20)." },
        },
        required: ["workstreamId"],
        additionalProperties: false,
      },
      annotations: read,
      async handler({ workstreamId, events = 20 } = {}) {
        const { ws } = await getWorkstream(workstreamId);
        const timeline = ws.epicId ? await client.getTimeline(ws.epicId) : [];
        const mine = timeline.filter((e) => e.workstreamId === ws.id).slice(-events);
        return {
          workstream: { ...summarizeWorkstream(ws), checkpoint: ws.checkpoint || null, session: ws.session || null },
          events: mine.map((e) => ({ at: e.createdAt, type: e.type, summary: e.payload?.summary || null, code: e.payload?.code || null })),
        };
      },
    },
    {
      name: "seos_find_stuck",
      title: "Find stuck work streams",
      description:
        "Work streams that need a decision (parked waiting_human, failed, recovery_required, waiting on quota) or look frozen (active but silent). Each comes with the reason and a suggested next step.",
      inputSchema: {
        type: "object",
        properties: {
          epicId: epicIdProp,
          staleMinutes: { type: "integer", minimum: 5, description: "Silence before an active stream counts as frozen (default 120)." },
        },
        additionalProperties: false,
      },
      annotations: read,
      async handler({ epicId, staleMinutes = 120 } = {}) {
        const list = await client.listWorkstreams({ epicId });
        const items = findStuck(list, await loadEvents(list), { now: now(), staleMinutes });
        return { count: items.length, items };
      },
    },
    {
      name: "seos_find_needs_review",
      title: "Find streams needing another review",
      description:
        "Implementer streams whose last review asked for changes, that have finished a fixup since, with no newer review and no reviewer queued or running.",
      inputSchema: {
        type: "object",
        properties: {
          epicId: epicIdProp,
          graceMinutes: { type: "integer", minimum: 0, description: "Wait this long after a fixup before flagging (default 15)." },
        },
        additionalProperties: false,
      },
      annotations: read,
      async handler({ epicId, graceMinutes = 15 } = {}) {
        const list = await client.listWorkstreams({ epicId });
        const items = findNeedsReview(list, await loadEvents(list), { now: now(), graceMinutes });
        return { count: items.length, items };
      },
    },
  ];

  if (!enableActions) return tools;

  const confirmProp = {
    type: "string",
    description:
      "Leave empty to get a preview and a confirm token. Show the preview to the person; only after they say yes, call again with the token.",
  };
  const reasonProp = { type: "string", minLength: 3, description: "Why, in a sentence. Recorded in the SEOS audit trail." };
  const act = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

  function confirmToken(action, ws, args) {
    const basis = JSON.stringify([action, ws.id, ws.state, ws.version ?? null, ws.updatedAt ?? null, args]);
    return createHash("sha256").update(basis).digest("hex").slice(0, 16);
  }

  /** Shared preview/confirm wrapper; `check` throws ToolError when the action cannot apply. */
  function actionTool({ name, title, description, extraProps = {}, required = [], check, describe, call, argsOf }) {
    return {
      name,
      title,
      description: `${description} Acts as ${actor}; the control plane allows it only if that name is a configured steward. Two steps: preview, then confirm.`,
      inputSchema: {
        type: "object",
        properties: { workstreamId: { type: "string" }, reason: reasonProp, ...extraProps, confirm: confirmProp },
        required: ["workstreamId", "reason", ...required],
        additionalProperties: false,
      },
      annotations: act,
      async handler(input = {}) {
        const reason = String(input.reason || "").trim();
        if (reason.length < 3) throw new ToolError("reason is required");
        const args = argsOf ? argsOf(input) : {};
        const { ws } = await getWorkstream(input.workstreamId);
        check(ws, args);
        const token = confirmToken(name, ws, { ...args, reason });
        if (!input.confirm) {
          return {
            preview: true,
            action: name,
            actor,
            workstream: summarizeWorkstream(ws),
            change: describe(ws, args),
            reason,
            confirmToken: token,
            next: "Show this to the person. Call again with the same arguments and confirm set to confirmToken only after they say yes.",
          };
        }
        if (input.confirm !== token) {
          throw new ToolError("The work stream changed since the preview, or the arguments differ. Preview again before confirming.");
        }
        const result = await call(ws, { ...args, actor, reason });
        const after = result?.workstream || result;
        return {
          done: true,
          action: name,
          actor,
          workstream: after?.id ? summarizeWorkstream(after) : summarizeWorkstream(ws),
          result: after?.id ? undefined : result,
        };
      },
    };
  }

  function notRunning(ws) {
    if (DONE_STATES.has(ws.state)) throw new ToolError(`${ws.key} is ${ws.state}; nothing to do`);
    if (RUNNING_STATES.has(ws.state)) throw new ToolError(`${ws.key} is ${ws.state}; wait for the run to finish`);
  }

  tools.push(
    actionTool({
      name: "seos_resume",
      title: "Resume a parked work stream",
      description: "Resume a work stream parked in waiting_human (for example after launch failures).",
      check(ws) {
        if (ws.state !== "waiting_human") throw new ToolError(`${ws.key} is ${ws.state}, not waiting_human`);
      },
      describe: (ws) => `Move ${ws.key} out of waiting_human so the scheduler can launch it again.`,
      call: (ws, body) => client.resume(ws.id, body),
    }),
    actionTool({
      name: "seos_allow_fixup",
      title: "Allow one more fixup",
      description: "Grant one more repair attempt to a stream that hit the repair limit after a rejected review.",
      check(ws) {
        notRunning(ws);
      },
      describe: (ws) => `Grant ${ws.key} one more fixup attempt past the repair limit.`,
      call: (ws, body) => client.allowFixup(ws.id, body),
    }),
    actionTool({
      name: "seos_rerun",
      title: "Re-run a reviewer or failed stream",
      description:
        "Re-run a completed reviewer stream (a fresh review of the latest commits) or a failed stream. Pass the reviewer's id, as seos_find_needs_review suggests.",
      check(ws) {
        const role = String(ws.role || "").toLowerCase();
        const ok =
          ws.state === "failed" ||
          (ws.state === "completed" && role === "reviewer") ||
          (ws.state === "completed" && ["implementer", "verification-author"].includes(role) && !ws.prRef);
        if (!ok) {
          const hint =
            role === "implementer"
              ? " To re-review an implementer, re-run its reviewer stream (see seos_find_needs_review)."
              : "";
          throw new ToolError(`cannot re-run ${ws.key} in state ${ws.state}.${hint}`);
        }
      },
      describe: (ws) =>
        String(ws.role).toLowerCase() === "reviewer"
          ? `Queue reviewer ${ws.key} to review again.`
          : `Queue ${ws.key} to run again.`,
      call: (ws, body) => client.rerun(ws.id, body),
    }),
    actionTool({
      name: "seos_widen_scope",
      title: "Widen a work stream's scope",
      description:
        "Add file globs to a stream's allowed scope (add-only), for when a review says the fix needs files outside scope. Repo-relative globs only.",
      extraProps: {
        globs: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: "e.g. apps/api/src/ws39-brand/**" },
      },
      required: ["globs"],
      argsOf: (input) => ({ globs: [...new Set((input.globs || []).map((g) => String(g).trim()).filter(Boolean))].sort() }),
      check(ws, { globs }) {
        notRunning(ws);
        if (!globs.length) throw new ToolError("globs is required");
        const bad = globs.filter((g) => g.startsWith("/") || g.includes("..") || /^[*/]+$/.test(g));
        if (bad.length) throw new ToolError(`not repo-relative globs: ${bad.join(", ")}`);
      },
      describe: (ws, { globs }) => {
        const have = new Set(ws.scopeGlobs || []);
        const added = globs.filter((g) => !have.has(g));
        return added.length
          ? `Add to ${ws.key}'s scope: ${added.join(", ")}`
          : `${ws.key} already has all of these globs; nothing would change.`;
      },
      call: (ws, body) => client.widenScope(ws.id, body),
    })
  );

  return tools;
}
