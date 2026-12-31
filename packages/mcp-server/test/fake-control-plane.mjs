import { createServer } from "node:http";

export const NOW = Date.parse("2026-12-11T20:00:00Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

/**
 * Fixture: one epic with
 *   AK implementer   changes requested, fixup finished 40 min ago, reviewer AO completed -> needs review
 *   AL implementer   waiting_human after launch failures                                  -> stuck (resume)
 *   AM implementer   waiting_human, repair limit reached                                  -> stuck (allow fixup)
 *   AN implementer   running, silent for 5 hours                                          -> frozen
 *   AP implementer   rejected, fixup done, reviewer AQ running                             -> not flagged
 *   AO, AQ reviewers; AZ merged
 */
export function fixture() {
  const epicId = "epic_1";
  const ws = (id, key, role, state, updatedMin, extra = {}) => ({
    id,
    epicId,
    key,
    title: `${key} stream`,
    role,
    state,
    status: state,
    scopeGlobs: ["apps/api/src/thing/**"],
    prRef: null,
    branch: `seos/${key}`,
    version: 1,
    updatedAt: ago(updatedMin),
    lease: null,
    attempt: null,
    ...extra,
  });
  const workstreams = [
    ws("ws_ak", "AK", "implementer", "completed", 40, { prRef: "#228" }),
    ws("ws_ao", "AO", "reviewer", "completed", 90),
    ws("ws_al", "AL", "implementer", "waiting_human", 60),
    ws("ws_am", "AM", "implementer", "waiting_human", 30),
    ws("ws_an", "AN", "implementer", "running", 300, { lease: { holder: "mac-1", expiresAt: ago(200) } }),
    ws("ws_ap", "AP", "implementer", "completed", 50),
    ws("ws_aq", "AQ", "reviewer", "running", 5),
    ws("ws_az", "AZ", "implementer", "merged", 1000),
  ];
  let seq = 0;
  const ev = (workstreamId, type, min, payload) => ({
    id: `evt_${++seq}`,
    sequence: seq,
    type,
    workstreamId,
    createdAt: ago(min),
    payload,
  });
  const events = [
    ev("ws_ak", "review_verdict", 100, { accepted: false, verdict: "request_changes", headSha: "d7a611d", reviewerWorkstreamId: "ws_ao", summary: "AK changes requested — fixup scheduled" }),
    ev("ws_ak", "completed", 40, { summary: "AK attempt finished" }),
    ev("ws_al", "blocker", 60, { code: "launch_failures", summary: "3 launch failures in a row" }),
    ev("ws_am", "review_verdict", 30, { accepted: false, repairDisposition: "owner_action_required", summary: "AM changes requested again — repair limit reached, needs a human" }),
    ev("ws_ap", "review_verdict", 120, { accepted: false, reviewerWorkstreamId: "ws_aq" }),
    ev("ws_ap", "completed", 50, { summary: "AP attempt finished" }),
  ];
  const milestones = {
    digest: "aaaaaaaaaaaaaaaa",
    nextPicked: null,
    list: [
      { id: "M1", title: "Login", status: "done", bullets: [{ text: "sign in works", checked: true }] },
      { id: "M2", title: "Billing", status: "draft", bullets: [{ text: "invoices list", checked: false }] },
      { id: "M3", title: "Reports", status: "not_started", bullets: [] },
    ],
    draft: {
      milestone: "M2",
      revision: 2,
      digest: "plan-digest-2",
      plan: {
        workstreams: [
          { key: "BA", role: "implementer", title: "Invoices API", scopeGlobs: ["apps/api/billing/**"] },
          { key: "BB", role: "reviewer", title: "Review BA" },
        ],
        dependencies: [{ from: "BA", to: "BB" }],
      },
    },
  };
  return {
    epics: [{ id: epicId, title: "M1", state: "running", repo: "owner/studio" }],
    workstreams,
    events,
    milestones,
    needsYou: [],
    settings: [{ key: "agentApprovals", value: false, editable: true }],
  };
}

/** Minimal stand-in for the control plane's /v1 routes, with the steward rule. */
export async function startFakeControlPlane({ token = "cp-test-token", stewards = ["agent:steward"], data = fixture() } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : null;
    calls.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization || null, body: json });
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    const p = url.pathname;
    if (req.method === "GET" && p === "/v1/epics") return send(200, { epics: data.epics });
    if (req.method === "GET" && p === "/v1/workstreams") {
      const epicId = url.searchParams.get("epicId");
      return send(200, { workstreams: data.workstreams.filter((w) => !epicId || w.epicId === epicId) });
    }
    const tl = p.match(/^\/v1\/epics\/([^/]+)\/timeline$/);
    if (req.method === "GET" && tl) return send(200, { events: data.events.filter((e) => tl[1] === "epic_1") });
    if (req.method === "GET" && p === "/v1/agents") {
      return send(200, { agents: [{ displayName: "macbook", status: "running", currentAssignment: "AN — AN stream" }] });
    }
    if (req.method === "GET" && p === "/v1/needs-you") return send(200, { items: data.needsYou, count: data.needsYou.length });
    if (req.method === "GET" && p === "/v1/settings") return send(200, { settings: data.settings });
    if(req.method==="GET"&&p==="/v1/cloud-improvements")return send(200,{enabled:true,repo:"fixture/SEOS",everyHours:24,tasks:[]});
    if(req.method==="POST"&&p==="/v1/cloud-improvements/preview")return send(200,{token:"fixture-directed-token",before:null,after:json.operation.task,reason:json.reason});
    if(req.method==="POST"&&p==="/v1/cloud-improvements/confirm")return send(200,{done:json.token==="fixture-directed-token"});
    const ms = p.match(/^\/v1\/epics\/([^/]+)\/(milestones|approve)$/);
    if (ms && ms[1] === "epic_1") {
      const m = data.milestones;
      const view = () => ({ epicId: "epic_1", digest: m.digest, nextPicked: m.nextPicked, milestones: m.list, draft: m.draft });
      if (req.method === "GET" && ms[2] === "milestones") return send(200, view());
      const actor = String(json?.actor || "");
      const on = data.settings.find((r) => r.key === "agentApprovals")?.value;
      if (actor.startsWith("agent") && (!stewards.includes(actor) || json?.onBehalfOf !== "owner" || !on)) {
        return send(403, { error: "Agent approvals are off or this agent is not a steward.", code: "E08" });
      }
      if (req.method === "POST" && ms[2] === "approve") {
        if (!m.draft || json?.digest !== m.draft.digest) return send(409, { error: "plan changed", code: "E_STALE" });
        m.list = m.list.map((x) => (x.id === m.draft.milestone ? { ...x, status: "running" } : x));
        m.draft = null;
        return send(200, { epic: { id: "epic_1" } });
      }
      if (req.method === "POST" && ms[2] === "milestones") {
        if (json?.expectedDigest !== m.digest) return send(409, { error: "milestones changed", code: "E_STALE" });
        const after = m.list.map((x) => ({ ...x }));
        for (const c of json.changes || []) {
          if (c.op === "rename") after.find((x) => x.id === c.id).title = c.title;
          if (c.op === "add") after.push({ id: `M${after.length + 1}`, title: c.title, status: "not_started", bullets: (c.bullets || []).map((t) => ({ text: t, checked: false })) });
        }
        const next = json.next === undefined ? m.nextPicked : json.next;
        const recordedBy = `owner via MCP (${actor})`;
        if (json.dryRun) return send(200, { dryRun: true, before: m.list, after, next, recordedBy });
        m.list = after;
        m.nextPicked = next;
        m.digest = "bbbbbbbbbbbbbbbb";
        return send(200, { recordedBy, issueUpdated: true, ...view() });
      }
    }
    if (req.method === "POST" && p === "/v1/workers/v2/cloud/claim") {
      if (!Array.isArray(json?.repos) || !json.repos.length) return send(400, { error: "repos is required", code: "cloud_worker" });
      return send(200, {
        workerId: `cloud-${json.agent}-${json.session}`,
        launch: { id: "rl_1", workstreamId: "ws_am", workstreamKey: "AM", repair: true, reviewRounds: 2, branch: "seos/AM" },
        brief: "This is a fix round after 2 rejected reviews.",
        heartbeatEverySeconds: 900,
      });
    }
    if (req.method === "POST" && p === "/v1/workers/v2/cloud/heartbeat") return send(200, { workerId: json.workerId, launchId: json.launchId, held: json.launchId === "rl_1" });
    const done = p.match(/^\/v1\/workers\/v2\/cloud\/launches\/([^/]+)\/complete$/);
    if (req.method === "POST" && done) {
      if (done[1] !== "rl_1") return send(409, { error: "launch is not held by this worker; push nothing", code: "stale_worker" });
      return send(200, { ok: true, prRef: "https://github.com/owner/studio/pull/9", improvement: json.improvement ? { id: "les_cloud_1", duplicate: false } : null });
    }
    const act = p.match(/^\/v1\/workstreams\/([^/]+)\/(resume|allow-fixup|rerun|scope)$/);
    if (req.method === "POST" && act) {
      const ws = data.workstreams.find((w) => w.id === decodeURIComponent(act[1]));
      if (!ws) return send(404, { error: "not found" });
      const actor = String(json?.actor || "");
      const stewardAction = act[2] !== "rerun";
      if (stewardAction && actor.startsWith("agent") && !stewards.includes(actor)) {
        return send(403, { error: "only a human can do that", code: "E08" });
      }
      if (act[2] === "scope") {
        ws.scopeGlobs = [...new Set([...ws.scopeGlobs, ...json.globs])];
        ws.version += 1;
        return send(200, { workstream: ws, added: json.globs });
      }
      ws.state = "ready";
      ws.version += 1;
      return send(200, { workstream: ws });
    }
    return send(404, { error: "no route" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    calls,
    data,
    close: () => new Promise((r) => server.close(r)),
  };
}
