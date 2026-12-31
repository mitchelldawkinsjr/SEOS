import { createHash } from "node:crypto";
import {
  countByState,
  eventFiles,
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
export function buildTools({ client, actor = "agent:steward", enableActions = false, enableWorker = false, now = () => Date.now() } = {}) {
  if (enableActions && !/^agent:[a-z0-9._-]+$/i.test(String(actor || ""))) {
    throw new Error(`SEOS_MCP_ACTOR must be an agent name like agent:steward (got "${actor}")`);
  }

  async function loadEvents(workstreams) {
    const epicIds = [...new Set(workstreams.filter((w) => !DONE_STATES.has(w.state)).map((w) => w.epicId).filter(Boolean))];
    const timelines = await Promise.all(epicIds.map((id) => client.getTimeline(id)));
    return groupEventsByWorkstream(timelines.flat());
  }

  /** Files parked streams need the owner's OK for; empty when the control plane can't say. */
  async function loadScopeRequests() {
    return client.getScopeRequests().catch(() => new Map());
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
        const [events, scopeRequests] = await Promise.all([loadEvents(workstreams), loadScopeRequests()]);
        const stuck = findStuck(workstreams, events, { now: now(), scopeRequests });
        const needsReview = findNeedsReview(workstreams, events, { now: now() });
        return {
          epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, repo: e.repo || e.repoFullName || null })),
          workstreamsByState: countByState(workstreams),
          stuck: stuck.map((s) => ({
            id: s.id,
            key: s.key,
            kind: s.kind,
            state: s.state,
            ...(s.needsScope ? { filesNeedingOk: s.needsScope.files } : {}),
          })),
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
        const [timeline, scopeRequests] = await Promise.all([ws.epicId ? client.getTimeline(ws.epicId) : [], loadScopeRequests()]);
        const mine = timeline.filter((e) => e.workstreamId === ws.id).slice(-events);
        const parked = findStuck([ws], new Map([[ws.id, mine]]), { now: now(), scopeRequests })[0];
        return {
          ...(parked?.needsScope ? { needsScope: parked.needsScope } : {}),
          ...(parked?.suggested ? { suggested: parked.suggested } : {}),
          workstream: { ...summarizeWorkstream(ws), checkpoint: ws.checkpoint || null, session: ws.session || null },
          events: mine.map((e) => ({ at: e.createdAt, type: e.type, summary: e.payload?.summary || null, code: e.payload?.code || null, ...(eventFiles(e) ? { files: eventFiles(e) } : {}) })),
        };
      },
    },
    {
      name: "seos_find_stuck",
      title: "Find stuck work streams",
      description:
        "Work streams that need a decision (parked waiting_human, failed, recovery_required, waiting on quota) or look frozen (active but silent). Each comes with the reason and a suggested next step; a stream that needs a scope change lists the files waiting for the owner's OK (needsScope.files). Always show the owner that list.",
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
        const [events, scopeRequests] = await Promise.all([loadEvents(list), loadScopeRequests()]);
        const items = findStuck(list, events, { now: now(), staleMinutes, scopeRequests });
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
    {
      name: "seos_get_milestones",
      title: "Epic milestones and the plan waiting for approval",
      description:
        "An epic's milestones (Mn sections of its GitHub issue) with their status and checklist, the milestone picked to plan next, the drafted plan waiting for approval if any, and whether the owner has turned on agent approvals.",
      inputSchema: {
        type: "object",
        properties: { epicId: { type: "string", description: "The epic's id (see seos_overview)." } },
        required: ["epicId"],
        additionalProperties: false,
      },
      annotations: read,
      async handler(input = {}) {
        if (!input.epicId) throw new ToolError("epicId is required");
        const [ms, agentApprovals] = await Promise.all([client.getMilestones(input.epicId), agentApprovalsOn()]);
        return { ...milestoneView(ms), agentApprovals };
      },
    },
  ];

  async function agentApprovalsOn() {
    try {
      const row = (await client.getSettings()).find((r) => r.key === "agentApprovals");
      return row ? Boolean(row.value) : null;
    } catch {
      return null;
    }
  }

  function milestoneView(ms = {}) {
    const draft = ms.draft
      ? {
          milestone: ms.draft.milestone,
          revision: ms.draft.revision,
          digest: ms.draft.digest,
          workstreams: (ms.draft.plan?.workstreams || []).map((w) => ({
            key: w.key,
            role: w.role,
            title: w.title || null,
            scopeGlobs: w.scopeGlobs || [],
          })),
          dependencies: (ms.draft.plan?.dependencies || []).map((d) => `${d.from} > ${d.to}`),
        }
      : null;
    return {
      epicId: ms.epicId,
      digest: ms.digest || null,
      nextPicked: ms.nextPicked || null,
      milestones: (ms.milestones || []).map((m) => ({
        id: m.id,
        title: m.title,
        status: m.status,
        next: Boolean(m.next),
        checklist: (m.bullets || []).map((b) => `${b.checked ? "[x]" : "[ ]"} ${b.text}`),
      })),
      draft,
    };
  }

  if (enableWorker) tools.push(...workerTools(client));
  tools.push({
    name: "seos_list_cloud_improvements",
    title: "Owner-directed cloud improvement queue",
    description: "Read the configured improvement repository, cadence and directed queue with exact task scope, dependencies, lease, PR and verified merge status. Does not mutate or approve.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: read,
    handler: () => client.listDirectedImprovements(),
  });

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

  /**
   * Shared preview/confirm wrapper; `check` throws ToolError when the action cannot apply.
   * `runsAgain` marks actions that start another run: while files the stream named are still
   * outside its scope they give no confirm token unless inScope says to go on without them.
   */
  function actionTool({ name, title, description, extraProps = {}, required = [], runsAgain = false, check, describe, call, argsOf }) {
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
        const args = { ...(argsOf ? argsOf(input) : {}), ...(runsAgain && input.inScope === true ? { inScope: true } : {}) };
        const { ws } = await getWorkstream(input.workstreamId);
        check(ws, args);
        const token = confirmToken(name, ws, { ...args, reason });
        const scope = input.confirm ? null : (await loadScopeRequests()).get(ws.id);
        const outside = scope?.asked || [];
        const left = args.globs ? outside.filter((f) => !args.globs.some((g) => covers(g, f))) : outside;
        if (runsAgain && left.length && !args.inScope) {
          return {
            preview: true,
            action: name,
            actor,
            workstream: summarizeWorkstream(ws),
            blockedBy: "scope",
            filesOutsideScope: left,
            warning: `${ws.key} still needs files outside its scope: ${left.join(", ")}. Another round without them will most likely park again.`,
            next: "Show the owner these files. If they allow them, use seos_widen_scope first. If they want a round without them, preview this again with inScope true.",
          };
        }
        if (name === "seos_allow_fixup" && scope?.requiresInScopeDecision && !args.inScope) {
          return {
            preview: true,
            action: name,
            actor,
            workstream: summarizeWorkstream(ws),
            blockedBy: "scope",
            filesOutsideScope: [],
            ...(scope.alreadyAllowed?.length ? { alreadyAllowed: scope.alreadyAllowed } : {}),
            warning: `${ws.key} has a scope-gap review but no named file left to add. This is not proof that its scope request is complete.`,
            next: "Check the review for unnamed files. If the owner confirms an in-scope-only fix round, preview again with inScope true; otherwise identify the missing files and widen only with approval.",
          };
        }
        if (!input.confirm) {
          return {
            preview: true,
            action: name,
            actor,
            workstream: summarizeWorkstream(ws),
            change: describe(ws, args),
            ...(left.length ? { filesOutsideScope: left, warning: `These files the stream asked for stay outside its scope: ${left.join(", ")}.` } : {}),
            ...(scope?.requiresInScopeDecision && args.inScope ? { warning: "This grants an in-scope-only fix round, without widening the scope or assuming unnamed files are approved." } : {}),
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

  function covers(glob, file) {
    return glob === file || (glob.endsWith("/**") && file.startsWith(glob.slice(0, -2)));
  }

  const inScopeProp = {
    inScope: {
      type: "boolean",
      description: "Only after the owner says to go on without the files listed in filesOutsideScope: run again without widening the scope.",
    },
  };

  function notRunning(ws) {
    if (DONE_STATES.has(ws.state)) throw new ToolError(`${ws.key} is ${ws.state}; nothing to do`);
    if (RUNNING_STATES.has(ws.state)) throw new ToolError(`${ws.key} is ${ws.state}; wait for the run to finish`);
  }

  tools.push(
    actionTool({
      name: "seos_resume",
      title: "Resume a parked work stream",
      description: "Resume a work stream parked in waiting_human (for example after launch failures). Refused while files it asked for are still outside its scope.",
      extraProps: inScopeProp,
      runsAgain: true,
      check(ws) {
        if (ws.state !== "waiting_human") throw new ToolError(`${ws.key} is ${ws.state}, not waiting_human`);
      },
      describe: (ws) => `Move ${ws.key} out of waiting_human so the scheduler can launch it again.`,
      call: (ws, body) => client.resume(ws.id, body),
    }),
    actionTool({
      name: "seos_allow_fixup",
      title: "Allow one more fixup",
      description: "Grant one more repair attempt to a stream that hit the repair limit after a rejected review. Refused while files it asked for are still outside its scope.",
      extraProps: inScopeProp,
      runsAgain: true,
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

  // Plan item 9, option A: approve a plan or change milestones in the owner's name. The control
  // plane allows it only for a configured steward, with the owner's Agent approvals switch on,
  // pinned to the plan digest or milestones digest the person was shown.
  const epicIdRequired = { type: "string", description: "The epic's id (see seos_overview)." };
  const forOwner = "Acts in the owner's name, recorded as owner via MCP. The owner must have Agent approvals on in Settings.";

  function epicToken(parts) {
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
  }

  async function requireAgentApprovals() {
    const on = await agentApprovalsOn();
    if (on === false) {
      throw new ToolError("Agent approvals are off. The owner can turn them on in the Command Center's Settings page; until then they approve in the Command Center.");
    }
  }

  tools.push(
    {
      name: "seos_approve_plan",
      title: "Approve an epic's drafted plan",
      description: `Approve the plan waiting for approval on an epic, so its streams can start. ${forOwner} Two steps: preview (shows the plan), then confirm after the person says yes to that exact plan.`,
      inputSchema: {
        type: "object",
        properties: { epicId: epicIdRequired, reason: reasonProp, confirm: confirmProp },
        required: ["epicId", "reason"],
        additionalProperties: false,
      },
      annotations: act,
      async handler(input = {}) {
        const reason = String(input.reason || "").trim();
        if (reason.length < 3) throw new ToolError("reason is required");
        if (!input.epicId) throw new ToolError("epicId is required");
        await requireAgentApprovals();
        const view = milestoneView(await client.getMilestones(input.epicId));
        if (!view.draft) throw new ToolError("No plan is waiting for approval on this epic.");
        const token = epicToken(["seos_approve_plan", input.epicId, view.draft.digest, reason]);
        if (!input.confirm) {
          return {
            preview: true,
            action: "seos_approve_plan",
            actor,
            actingFor: "owner",
            epicId: input.epicId,
            plan: view.draft,
            change: `Approve the ${view.draft.milestone || "drafted"} plan (${view.draft.workstreams.length} streams). Its streams become ready to run.`,
            reason,
            confirmToken: token,
            next: "Show this plan to the person. Call again with the same arguments and confirm set to confirmToken only after they say yes.",
          };
        }
        if (input.confirm !== token) {
          throw new ToolError("The plan changed since the preview, or the arguments differ. Preview again before confirming.");
        }
        await client.approvePlan(input.epicId, { digest: view.draft.digest, actor, onBehalfOf: "owner", reason });
        const after = milestoneView(await client.getMilestones(input.epicId));
        return {
          done: true,
          action: "seos_approve_plan",
          actor,
          approvedBy: `owner via MCP (${actor})`,
          epicId: input.epicId,
          approvedDigest: view.draft.digest,
          milestones: after.milestones,
        };
      },
    },
    {
      name: "seos_edit_milestones",
      title: "Change an epic's milestones",
      description: `Add, rename or reorder an epic's milestones, rewrite a milestone's checklist, or pick which milestone the next plan is built from. Changes are written to the epic's GitHub issue. Milestones that have started keep their checklist and place. ${forOwner} Two steps: preview (before and after), then confirm after the person says yes.`,
      inputSchema: {
        type: "object",
        properties: {
          epicId: epicIdRequired,
          changes: {
            type: "array",
            maxItems: 20,
            description: "Applied in order. Leave empty to only pick the next milestone.",
            items: {
              type: "object",
              properties: {
                op: { type: "string", enum: ["add", "rename", "setBullets", "move"] },
                id: { type: "string", description: "Milestone id, e.g. M2 (not for add)." },
                title: { type: "string", description: "For add and rename." },
                bullets: { type: "array", items: { type: "string" }, maxItems: 30, description: "Checklist lines, for add and setBullets." },
                before: { type: "string", description: "For move: put it before this milestone." },
                after: { type: "string", description: "For move or add: put it after this milestone." },
              },
              required: ["op"],
              additionalProperties: false,
            },
          },
          next: { type: ["string", "null"], description: "Milestone id the next plan is built from, or null to clear the pick." },
          reason: reasonProp,
          confirm: confirmProp,
        },
        required: ["epicId", "reason"],
        additionalProperties: false,
      },
      annotations: act,
      async handler(input = {}) {
        const reason = String(input.reason || "").trim();
        if (reason.length < 3) throw new ToolError("reason is required");
        if (!input.epicId) throw new ToolError("epicId is required");
        const changes = Array.isArray(input.changes) ? input.changes : [];
        if (!changes.length && input.next === undefined) throw new ToolError("give changes, next, or both");
        await requireAgentApprovals();
        const current = await client.getMilestones(input.epicId);
        const body = {
          changes,
          ...(input.next !== undefined ? { next: input.next } : {}),
          expectedDigest: current.digest,
          actor,
          onBehalfOf: "owner",
          reason,
        };
        const token = epicToken(["seos_edit_milestones", input.epicId, current.digest, changes, input.next ?? "(keep)", reason]);
        const list = (ms) => (ms || []).map((m) => `${m.id} — ${m.title}${m.bullets?.length ? ` (${m.bullets.length} items)` : ""}`);
        if (!input.confirm) {
          const dry = await client.editMilestones(input.epicId, { ...body, dryRun: true });
          return {
            preview: true,
            action: "seos_edit_milestones",
            actor,
            actingFor: "owner",
            epicId: input.epicId,
            before: list(dry.before),
            after: list(dry.after),
            checklists: Object.fromEntries((dry.after || []).map((m) => [m.id, (m.bullets || []).map((b) => `${b.checked ? "[x]" : "[ ]"} ${b.text}`)])),
            nextToPlan: dry.next || null,
            reason,
            confirmToken: token,
            next: "Show the before and after to the person. Call again with the same arguments and confirm set to confirmToken only after they say yes.",
          };
        }
        if (input.confirm !== token) {
          throw new ToolError("The milestones changed since the preview, or the arguments differ. Preview again before confirming.");
        }
        const saved = await client.editMilestones(input.epicId, body);
        return {
          done: true,
          action: "seos_edit_milestones",
          actor,
          changedBy: saved.recordedBy || `owner via MCP (${actor})`,
          epicId: input.epicId,
          issueUpdated: Boolean(saved.issueUpdated),
          milestones: list(saved.milestones),
          nextToPlan: saved.nextPicked || null,
        };
      },
    }
  );

  // Owner-directed work uses a server-issued one-use token, identity and queue-version bound.
  // The worker token alone cannot queue tasks as the owner.
  tools.push({
    name: "seos_directed_cloud_improvement",
    title: "Preview or confirm a directed cloud improvement",
    description: "Queue or edit an owner-authorized directed improvement, prioritize, pause, resume or cancel pending tasks. Existing PRs must be exact same-repo open drafts; the worker scope is explicit. " + forOwner + " Preview first; show the exact before/after, then call with confirm token only after the owner approves. No merge or deploy.",
    inputSchema: {
      type:"object",
      properties:{
        reason:reasonProp,
        confirm:confirmProp,
        operation:{
          type:"object",
          properties:{
            action:{type:"string",enum:["create","update","repin","pause","resume","cancel"]},
            taskId:{type:"string",description:"Queue item id for pending mutations."},
            task:{type:"object",properties:{
              title:{type:"string"},brief:{type:"string"},repo:{type:"string"},headSha:{type:"string",description:"For repin only: owner-verified exact new head of the same open draft PR."},
              priority:{type:"integer",minimum:0,maximum:1000,description:"Lower runs first."},
              scopeGlobs:{type:"array",items:{type:"string"},maxItems:30},
              acceptance:{type:"array",items:{type:"string"},maxItems:20},
              dependencies:{type:"array",items:{type:"string"},maxItems:30,description:"Existing queue task ids whose exact PR merges must be verified."},
              target:{type:"object",properties:{
                kind:{type:"string",enum:["new","existing"]},
                prRef:{type:"string",description:"Existing open draft PR in the configured repo."},
                branch:{type:"string",description:"Optional expected existing branch; actual is pinned in preview."},
                headSha:{type:"string",description:"Optional expected existing head; actual is pinned in preview."},
              },required:["kind"],additionalProperties:false},
            },additionalProperties:false},
          },required:["action"],additionalProperties:false,
        },
      },additionalProperties:false,
    },
    annotations:act,
    async handler(input={}){
      await requireAgentApprovals();
      if(input.confirm){
        if(input.operation||input.reason)throw new ToolError("Confirm only the server-issued token you showed the owner; preview changes again.");
        return client.confirmDirectedImprovement({token:input.confirm,actor,onBehalfOf:"owner"});
      }
      if(!input.operation||typeof input.reason!=="string"||input.reason.trim().length<3)throw new ToolError("operation and reason required for preview");
      const preview=await client.previewDirectedImprovement({operation:input.operation,reason:input.reason,actor,onBehalfOf:"owner"});
      return {...preview,confirmToken:preview.token,next:"Show the exact before/after and reason to the person; confirm only after explicit approval."};
    },
  });

  return tools;
}

/**
 * Cloud worker tools (SEOS_MCP_ENABLE_WORKER=1): a cloud agent takes a SEOS launch, reports
 * that it is alive, and hands back a pushed branch. No preview step: these are the worker
 * protocol, not owner decisions. The plane decides what the agent gets (fix work first) and
 * checks every result (holder, branch, PR marker) before binding it.
 */
function workerTools(client) {
  const work = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const workerId = { type: "string", description: "The workerId seos_worker_claim returned." };
  return [
    {
      name: "seos_worker_claim",
      title: "Take a SEOS work stream",
      description:
        "Take the next SEOS work this session can do. Fix work comes first: fix rounds after rejected reviews (most rounds first), streams whose runs failed, and parked streams SEOS lets you unstick. " +
        "Then, when the owner turned it on, one task that improves SEOS itself (launch.kind is improvement); new work only after that. " +
        "Returns the launch and a brief to follow step by step. If launch is null, wait retryAfterSeconds and claim again. Calling it again while you hold a launch returns that launch.",
      inputSchema: {
        type: "object",
        properties: {
          agent: {
            type: "string",
            enum: ["claude-code", "codex", "chatgpt", "cursor", "other"],
            description: "Which cloud agent you are: claude-code, codex (a Codex cloud task), chatgpt (ChatGPT's agent), cursor, or other.",
          },
          model: { type: "string", description: "The model you run on, if you know it (recorded for model performance)." },
          session: { type: "string", description: "A short id that stays the same for this agent session." },
          repos: { type: "array", items: { type: "string" }, minItems: 1, description: "owner/repo names this session can push to." },
          branchPrefix: { type: "string", description: 'Set when you can only push branches with a prefix, e.g. "claude/".' },
        },
        required: ["agent", "session", "repos"],
        additionalProperties: false,
      },
      annotations: work,
      handler: (input = {}, ctx = {}) =>
        client.cloudClaim({ ...pick(input, ["agent", "session", "repos", "branchPrefix", "model"]), ...(ctx.via ? { via: ctx.via } : {}) }),
    },
    {
      name: "seos_worker_heartbeat",
      title: "Report progress on a SEOS launch",
      description: "Tell SEOS you are still working, as often as the claim's heartbeatEverySeconds says and right before you push. If held is false, SEOS took the launch back: stop and push nothing.",
      inputSchema: {
        type: "object",
        properties: { workerId, launchId: { type: "string" }, note: { type: "string", description: "One line on where you are (optional)." } },
        required: ["workerId", "launchId"],
        additionalProperties: false,
      },
      annotations: work,
      handler: (input = {}) => client.cloudHeartbeat(pick(input, ["workerId", "launchId", "note"])),
    },
    {
      name: "seos_worker_complete",
      title: "Finish a SEOS launch",
      description:
        "Hand the launch back. After pushing, pass branch (SEOS opens the draft PR) or prRef (a PR you opened, whose body has the seos:workstream line). " +
        "For a directed improvement, supply its assigned branch and exact pushed headSha; include prRef only for its existing assigned draft PR. SEOS verifies the full path delta before binding/creating the draft. " +
        "If the work needs files outside the scope, pass scopeGap. If you could not finish, pass ok false with a short message. " +
        "If SEOS itself caused the failure or the review rounds, add improvement: one concrete change for the owner to decide on.",
      inputSchema: {
        type: "object",
        properties: {
          workerId,
          launchId: { type: "string" },
          ok: { type: "boolean", description: "false when you could not finish." },
          branch: { type: "string" },
          headSha: { type: "string", description: "Exact pushed SHA required for a successful directed improvement." },
          prRef: { type: "string" },
          summary: { type: "string", description: "3 to 6 bullets: what changed, files, tests." },
          code: { type: "string", enum: ["no_changes", "verification_failed", "verification_env", "worker_shutdown", "cloud_agent_failed"] },
          message: { type: "string" },
          model: { type: "string" },
          scopeGap: {
            type: "object",
            properties: { paths: { type: "array", items: { type: "string" } }, reason: { type: "string" } },
            required: ["paths", "reason"],
            additionalProperties: false,
          },
          improvement: {
            type: "object",
            properties: {
              target: { type: "string", enum: ["implementer", "reviewer", "owner", "repository"] },
              summary: { type: "string", description: "The change, in one or two sentences." },
              why: { type: "string", description: "What went wrong that it would prevent." },
              kind: { type: "string", enum: ["ban", "boundary", "deprecated", "verify_command", "type", "test"], description: "Repository target only." },
              detail: { type: "string", description: "Repository target only: what the check catches." },
            },
            required: ["target", "summary"],
            additionalProperties: false,
          },
        },
        required: ["workerId", "launchId"],
        additionalProperties: false,
      },
      annotations: work,
      handler(input = {}) {
        if (!input.launchId) throw new ToolError("launchId is required");
        const body = pick(input, ["workerId", "ok", "branch", "headSha", "prRef", "summary", "code", "message", "model", "scopeGap", "improvement"]);
        return client.cloudComplete(input.launchId, body);
      },
    },
  ];
}

function pick(obj, keys) {
  return Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
}
