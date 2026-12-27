/**
 * Thin HTTP client for the SEOS v2 control plane. The token comes from the caller
 * (the bin reads it from SEOS_CONTROL_PLANE_TOKEN); it is never logged or echoed.
 */
export class ControlPlaneError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = "ControlPlaneError";
    this.status = status;
    this.code = code;
  }
}

export function createControlPlaneClient({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  if (!baseUrl) throw new Error("control plane URL is required (SEOS_CONTROL_PLANE_URL)");
  const root = String(baseUrl).replace(/\/+$/, "");

  async function request(method, path, body) {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res;
    try {
      res = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ControlPlaneError(`control plane unreachable: ${err?.message || err}`);
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 500) };
      }
    }
    if (!res.ok) {
      const message =
        res.status === 401
          ? "control plane rejected the token (401); check SEOS_CONTROL_PLANE_TOKEN"
          : data?.error || data?.message || `control plane returned ${res.status}`;
      throw new ControlPlaneError(message, { status: res.status, code: data?.code || null });
    }
    return data ?? {};
  }

  const enc = encodeURIComponent;
  const query = (params) => {
    const pairs = Object.entries(params).filter(([, v]) => v !== undefined && v !== null);
    return pairs.length ? `?${pairs.map(([k, v]) => `${k}=${enc(v)}`).join("&")}` : "";
  };
  return {
    baseUrl: root,
    listEpics: async () => (await request("GET", "/v1/epics")).epics || [],
    listWorkstreams: async ({ epicId } = {}) =>
      (await request("GET", `/v1/workstreams${epicId ? `?epicId=${enc(epicId)}` : ""}`)).workstreams || [],
    getTimeline: async (epicId) => (await request("GET", `/v1/epics/${enc(epicId)}/timeline`)).events || [],
    getAgents: async () => request("GET", "/v1/agents"),
    getSchedulerStatus: async () => request("GET", "/v1/scheduler/status"),
    resume: (id, body) => request("POST", `/v1/workstreams/${enc(id)}/resume`, body),
    allowFixup: (id, body) => request("POST", `/v1/workstreams/${enc(id)}/allow-fixup`, body),
    rerun: (id, body) => request("POST", `/v1/workstreams/${enc(id)}/rerun`, body),
    widenScope: (id, body) => request("POST", `/v1/workstreams/${enc(id)}/scope`, body),
    getMilestones: (epicId) => request("GET", `/v1/epics/${enc(epicId)}/milestones`),
    getSettings: async () => (await request("GET", "/v1/settings")).settings || [],
    approvePlan: (epicId, body) => request("POST", `/v1/epics/${enc(epicId)}/approve`, body),
    editMilestones: (epicId, body) => request("POST", `/v1/epics/${enc(epicId)}/milestones`, body),
    getInbox: ({ via } = {}) => request("GET", `/v1/inbox${query({ via })}`),
    listMessages: ({ via, workstreamId, unread, afterSeq, limit } = {}) =>
      request("GET", `/v1/inbox/messages${query({ via, workstreamId, unread: unread ? 1 : undefined, afterSeq, limit })}`),
    sendMessage: (body) => request("POST", "/v1/inbox/messages", body),
    ackMessages: (body) => request("POST", "/v1/inbox/ack", body),
    setStreamManager: (body) => request("POST", "/v1/inbox/managers", body),
    sendWorkerMessage: (body) => request("POST", "/v1/inbox/worker", body),
    cloudClaim: (body) => request("POST", "/v1/workers/v2/cloud/claim", body),
    cloudHeartbeat: (body) => request("POST", "/v1/workers/v2/cloud/heartbeat", body),
    cloudComplete: (launchId, body) => request("POST", `/v1/workers/v2/cloud/launches/${enc(launchId)}/complete`, body),
  };
}
