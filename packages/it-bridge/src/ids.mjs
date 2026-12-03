/**
 * Stable It page slugs for SEOS entities.
 * It page URLs are http://127.0.0.1:4700/p/<slug>
 */

const SLUG_RE = /[^a-z0-9-]+/g;

export function sanitizeSlugPart(value, { max = 48 } = {}) {
  const raw = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_/.\s]+/g, "-")
    .replace(SLUG_RE, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!raw) return "unknown";
  return raw.slice(0, max);
}

export function launchPageId(launchId) {
  return `seos-launch-${sanitizeSlugPart(launchId, { max: 40 })}`;
}

export function epicPageId(epicId) {
  return `seos-epic-${sanitizeSlugPart(epicId, { max: 40 })}`;
}

export function workstreamPageId(workstreamId) {
  return `seos-ws-${sanitizeSlugPart(workstreamId, { max: 40 })}`;
}

export function workerPageId(workerId) {
  return `seos-worker-${sanitizeSlugPart(workerId, { max: 48 })}`;
}

/**
 * Build a page URL for a slug. Defaults to local It site port 4700.
 */
export function itPageUrl(slug, baseUrl = process.env.SEOS_IT_BASE_URL || "http://127.0.0.1:4700") {
  const base = String(baseUrl || "http://127.0.0.1:4700").replace(/\/$/, "");
  const id = sanitizeSlugPart(slug, { max: 80 });
  return `${base}/p/${id}`;
}

export function itSiteUrl(baseUrl = process.env.SEOS_IT_BASE_URL || "http://127.0.0.1:4700") {
  return String(baseUrl || "http://127.0.0.1:4700").replace(/\/$/, "");
}
