/**
 * JSON over fetch with bounded retries: 429 honours Retry-After / X-RateLimit-Reset,
 * 5xx and network errors back off exponentially with jitter. Other 4xx never retry.
 */
export class HttpError extends Error {
  constructor(status, body, method, path) {
    const detail = body?.detail || body?.message || body?.code || "";
    super(`${method} ${path} → ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.body = body;
  }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitMs(res, attempt, now) {
  const retryAfter = Number(res?.headers.get("retry-after"));
  if (retryAfter >= 0 && res?.headers.has("retry-after")) return retryAfter * 1000;
  const reset = Number(res?.headers.get("x-ratelimit-reset"));
  if (res?.status === 429 && reset) return Math.max(0, reset * 1000 - now());
  return Math.min(30_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
}

export function createHttp({
  baseUrl,
  headers = {},
  fetch: fetchImpl = globalThis.fetch,
  sleep = realSleep,
  now = Date.now,
  maxAttempts = 5,
}) {
  return async function request(method, path, body) {
    const url = /^https?:/.test(path) ? path : baseUrl.replace(/\/$/, "") + path;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...headers },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        if (attempt + 1 >= maxAttempts) throw err;
        await sleep(waitMs(null, attempt, now));
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt + 1 < maxAttempts) {
        await sleep(waitMs(res, attempt, now));
        continue;
      }
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { detail: text.slice(0, 200) };
      }
      if (!res.ok) throw new HttpError(res.status, data, method, path.replace(/\?.*/, ""));
      return { data, headers: res.headers, status: res.status };
    }
  };
}
