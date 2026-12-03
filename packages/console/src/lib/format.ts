import type { MoneyMicros } from "../api/types";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: tz,
  }).format(d);
}

/** Nullish money is unknown — never render as $0.00. */
export function formatMoney(micros: MoneyMicros | undefined): {
  label: string;
  unknown: boolean;
  estimated?: boolean;
} {
  if (micros === null || micros === undefined) {
    return { label: "unknown", unknown: true };
  }
  const dollars = micros / 1_000_000;
  return {
    label: new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    }).format(dollars),
    unknown: false,
  };
}

export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return "unknown";
  return new Intl.NumberFormat(undefined).format(n);
}

/** True only for mock runtime — metered/Bedrock OFF is not mock. */
export function isMockMode(caps: {
  mockMode?: boolean;
  mode?: string;
  capabilities?: { mockMode?: boolean; spendEnabled?: boolean };
}): boolean {
  if (caps.mockMode === true) return true;
  if (caps.capabilities?.mockMode === true) return true;
  if (typeof caps.mode === "string" && /^mock$/i.test(caps.mode.trim())) {
    return true;
  }
  return false;
}

/** Operator posture: live subscription runtimes vs mock vs Bedrock/metered. */
export function describeRuntimePosture(caps: {
  mode?: string;
  mockMode?: boolean;
  capabilities?: {
    mockMode?: boolean;
    spendEnabled?: boolean;
    subscriptionsLive?: boolean;
    bedrockEnabled?: boolean;
  };
}): {
  mock: boolean;
  label: string;
  detail: string;
  spendChip: string;
  warning: boolean;
} {
  const mock = isMockMode(caps);
  const metered = caps.capabilities?.spendEnabled === true;
  const bedrock = caps.capabilities?.bedrockEnabled === true;
  const subs = caps.capabilities?.subscriptionsLive === true;
  const mode = caps.mode || (mock ? "mock" : "live");

  if (mock) {
    return {
      mock: true,
      label: "Mock / no-spend",
      detail: "Default V2 mode — no live provider spend until budgets are authorized.",
      spendChip: "SPEND: DISABLED ($0.00 / $0.00)",
      warning: true,
    };
  }

  return {
    mock: false,
    label: `${mode} live`,
    detail: bedrock || metered
      ? "Live runtime with metered/Bedrock routes authorized."
      : "Live runtime on OpenCode / Claude Pro / ChatGPT Plus — Bedrock and metered reserve remain OFF.",
    spendChip: `SUBSCRIPTIONS: ${subs ? "LIVE" : "PARTIAL"} · BEDROCK/METERED: OFF`,
    warning: false,
  };
}
