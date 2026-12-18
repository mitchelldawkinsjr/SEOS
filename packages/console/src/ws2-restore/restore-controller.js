export function canRestoreWorkstream(workstream) {
  const status = String(workstream?.status ?? workstream?.state ?? "")
    .trim()
    .toLowerCase();
  return status === "cancelled";
}

export function buildRestoreRequest(workstreamId, reason, config = {}) {
  const id = String(workstreamId ?? "").trim();
  if (!id) throw new Error("Workstream id is required to restore.");
  const trimmedReason = String(reason ?? "").trim();
  if (!trimmedReason) {
    throw new Error("A reason is required to restore a cancelled stream.");
  }
  const apiUrl = String(config?.apiUrl ?? "").replace(/\/+$/, "");
  const token = String(config?.token ?? "");
  return {
    url: `${apiUrl}/v1/workstreams/${encodeURIComponent(id)}/restore`,
    init: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ actor: "owner", reason: trimmedReason }),
    },
  };
}

export async function requestRestoreWorkstream({
  workstreamId,
  reason,
  config = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const { url, init } = buildRestoreRequest(workstreamId, reason, config);
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is not available");
  }
  const res = await fetchImpl(url, init);
  let payload = {};
  const text = typeof res?.text === "function" ? await res.text() : "";
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { message: text };
    }
  }
  if (!res?.ok) {
    const err = new Error(
      payload?.message || payload?.error || `Restore failed (${res?.status ?? "unknown"})`
    );
    err.status = res?.status;
    err.body = payload;
    throw err;
  }
  return payload;
}

/**
 * Shared click flow for the Restore button: prompt for a reason, refuse blank
 * or cancelled prompts without calling the API, then notify after success.
 */
export async function promptAndRestoreWorkstream({
  workstream,
  promptImpl,
  requestImpl = requestRestoreWorkstream,
  onRestored,
  config = {},
  fetchImpl,
} = {}) {
  if (!canRestoreWorkstream(workstream)) return { status: "not-cancelled" };
  if (typeof promptImpl !== "function") {
    throw new Error("prompt is not available");
  }
  const value = promptImpl("Why are you restoring this cancelled stream?", "");
  if (value === null || value === undefined) return { status: "cancelled" };
  const reason = String(value).trim();
  if (!reason) return { status: "missing-reason" };
  const data = await requestImpl({
    workstreamId: workstream.id,
    reason,
    config,
    fetchImpl,
  });
  if (typeof onRestored === "function") await onRestored(data);
  return { status: "restored", reason, data };
}
