/**
 * Deep links into the private Cezar cockpit (loopback / SSH tunnel).
 * Spec: use Cezar for live session UI — do not clone the IDE in Command Center.
 */

type SeosWindow = Window & {
  __SEOS__?: { cezarBaseUrl?: string; cezarUrl?: string };
};

export function getCezarBaseUrl(): string {
  const fromWindow =
    typeof window !== "undefined"
      ? (window as SeosWindow).__SEOS__?.cezarBaseUrl ||
        (window as SeosWindow).__SEOS__?.cezarUrl
      : undefined;
  const env = import.meta.env.VITE_CEZAR_BASE_URL;
  return String(fromWindow || env || "http://127.0.0.1:4321").replace(/\/$/, "");
}

export function cezarCockpitUrl(): string {
  // Cezar 0.20 serves the project cockpit under /p/<projectId>/
  return `${getCezarBaseUrl()}/p/repo/`;
}

/** Best-effort run deep link — cockpit is private; open via SSH tunnel to VPS :4321. */
export function cezarRunUrl(runRef?: string | null): string {
  const base = cezarCockpitUrl().replace(/\/$/, "");
  if (!runRef) return `${base}/`;
  return `${base}/?run=${encodeURIComponent(String(runRef))}`;
}
