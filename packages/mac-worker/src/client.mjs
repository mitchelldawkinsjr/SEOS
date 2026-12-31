export function createControlPlaneClient({
  baseUrl,
  token,
  fetchImpl = fetch,
  retries = Number(process.env.SEOS_WORKER_HTTP_RETRIES || 4),
  retryMs = Number(process.env.SEOS_WORKER_HTTP_RETRY_MS || 1500),
  timeoutMs = Number(process.env.SEOS_WORKER_HTTP_TIMEOUT_MS || 15_000),
} = {}) {
  const root = String(baseUrl || "").replace(/\/$/, "");
  if (!root) throw new Error("CONTROL_PLANE_URL required");

  const headers = {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isRetryable(err, status) {
    if (status && [408, 425, 429, 500, 502, 503, 504].includes(status)) return true;
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return true;
    const msg = String(err?.message || err || "");
    return /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|socket|network/i.test(msg);
  }

  async function request(method, path, body) {
    let lastErr = null;
    const max = Math.max(1, Number(retries) || 1);
    for (let attempt = 1; attempt <= max; attempt++) {
      try {
        const res = await fetchImpl(`${root}${path}`, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          // Without this a half-open socket hangs the worker forever.
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 204) return null;
        const text = await res.text();
        let data;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { raw: text };
        }
        if (!res.ok) {
          const err = new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
          err.status = res.status;
          if (attempt < max && isRetryable(err, res.status)) {
            lastErr = err;
            await sleep(retryMs * attempt);
            continue;
          }
          throw err;
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (attempt < max && isRetryable(err, err?.status)) {
          await sleep(retryMs * attempt);
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error(`${method} ${path} failed`);
  }

  return {
    heartbeat(payload) {
      return request("POST", "/v1/workers/heartbeat", payload);
    },
    claim(workerId) {
      return request(
        "POST",
        `/v1/workers/${encodeURIComponent(workerId)}/claim`,
        {}
      );
    },
    postResult(jobId, result) {
      return request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/result`, result);
    },
    /** V2 remote execution (workstream launches). */
    v2Heartbeat(payload) {
      return request("POST", "/v1/workers/v2/heartbeat", payload);
    },
    v2Claim(payload) {
      return request("POST", "/v1/workers/v2/claim", payload);
    },
    v2Complete(launchId, body) {
      return request(
        "POST",
        `/v1/workers/v2/launches/${encodeURIComponent(launchId)}/complete`,
        body
      );
    },
    /** Live CLI transcript lines for Runtime attach (best-effort). */
    v2LaunchEvents(launchId, body) {
      return request(
        "POST",
        `/v1/workers/v2/launches/${encodeURIComponent(launchId)}/events`,
        body
      );
    },
    /** Everything a launch has changed so far, as one bounded diff (best-effort). */
    v2LaunchChanges(launchId, body) {
      return request(
        "POST",
        `/v1/workers/v2/launches/${encodeURIComponent(launchId)}/changes`,
        body
      );
    },
    v2BindGithub(workstreamId, body) {
      return request(
        "POST",
        `/v1/workstreams/${encodeURIComponent(workstreamId)}/github`,
        body
      );
    },
    healthz() {
      return request("GET", "/healthz");
    },
  };
}
