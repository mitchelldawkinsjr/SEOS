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
  return { epics: [{ id: epicId, title: "M1", state: "running", repo: "owner/studio" }], workstreams, events };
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
