/**
 * Deep links into local It (https://itcan.do) — operator scratchpad on this machine.
 * Not a control-plane surface; pages live at /p/<slug> on the It site.
 */

const SLUG_RE = /[^a-z0-9-]+/g;

function sanitize(value: string, max = 48): string {
  const raw = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_/.\s]+/g, "-")
    .replace(SLUG_RE, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (raw || "unknown").slice(0, max);
}

export function getItBaseUrl(): string {
  const fromWindow =
    typeof window !== "undefined" &&
    (window as Window & { __SEOS__?: { itBaseUrl?: string } }).__SEOS__?.itBaseUrl;
  const env = import.meta.env.VITE_IT_BASE_URL;
  return String(fromWindow || env || "http://127.0.0.1:4700").replace(/\/$/, "");
}

export function itSiteUrl(): string {
  return getItBaseUrl();
}

export function itPageUrl(slug: string): string {
  return `${getItBaseUrl()}/p/${sanitize(slug, 80)}`;
}

export function launchItUrl(launchId: string): string {
  return itPageUrl(`seos-launch-${sanitize(launchId, 40)}`);
}

export function epicItUrl(epicId: string): string {
  return itPageUrl(`seos-epic-${sanitize(epicId, 40)}`);
}

export function workstreamItUrl(workstreamId: string): string {
  return itPageUrl(`seos-ws-${sanitize(workstreamId, 40)}`);
}

export function workerItUrl(workerId: string): string {
  return itPageUrl(`seos-worker-${sanitize(workerId, 48)}`);
}
