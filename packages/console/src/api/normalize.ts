import type {
  AttentionItem,
  Budget,
  BudgetsResponse,
  CapabilitiesResponse,
  EpicDetail,
  PlanDigest,
  EpicSummary,
  EpicsOverview,
  TimelineEvent,
  TimelineResponse,
  UsageResponse,
  UsageSlice,
  Workstream,
  WorkstreamsResponse,
} from "./types";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function usdToMicros(usd: unknown): number | null {
  if (usd === null || usd === undefined) return null;
  const n = Number(usd);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 1_000_000);
}

export function unwrapEpic(payload: unknown): EpicDetail {
  const root = asRecord(payload);
  const epic = asRecord(root.epic && typeof root.epic === "object" ? root.epic : root);
  const state = String(epic.state ?? epic.status ?? "draft");
  const plans = Array.isArray(epic.plans) ? epic.plans : [];
  const latest = plans[0] ? asRecord(plans[0]) : null;
  const approved = plans.find((p) => asRecord(p).approved) || null;
  const plan: PlanDigest | null = latest
    ? {
        revisionId: String(latest.revision ?? latest.id ?? ""),
        digest: latest.digest ? String(latest.digest) : undefined,
        summary: latest.plan
          ? String(asRecord(latest.plan).objective || "")
          : undefined,
        createdAt: latest.createdAt ? String(latest.createdAt) : null,
        workstreams: Array.isArray(asRecord(latest.plan).workstreams)
          ? (asRecord(latest.plan).workstreams as PlanDigest["workstreams"])
          : undefined,
      }
    : null;

  return {
    id: String(epic.id || ""),
    title: String(epic.title || "Untitled"),
    status: state,
    state,
    objective: epic.objective != null ? String(epic.objective) : null,
    repo: epic.repo != null ? String(epic.repo) : null,
    githubIssueUrl: epic.githubIssueRef != null ? String(epic.githubIssueRef) : null,
    updatedAt: epic.updatedAt != null ? String(epic.updatedAt) : null,
    awaitingApproval: state === "awaiting_approval",
    blocked: state === "blocked",
    completion: epic.completion && typeof epic.completion === "object" ? epic.completion : null,
    plan,
    planRevision: plan,
    approvedDigest: approved ? String(asRecord(approved).digest || "") : null,
    workstreams: Array.isArray(epic.workstreams)
      ? (epic.workstreams as Workstream[]).map(normalizeWorkstream)
      : undefined,
    dependencies: Array.isArray(epic.dependencies)
      ? epic.dependencies.map((raw) => {
          const d = asRecord(raw);
          return {
            from: String(d.from || ""),
            to: String(d.to || ""),
            condition: d.condition != null ? String(d.condition) : null,
          };
        })
      : undefined,
  } as EpicDetail & { state?: string; workstreams?: Workstream[] };
}

export function normalizeEpicSummary(raw: unknown): EpicSummary {
  const e = asRecord(raw);
  const state = String(e.state ?? e.status ?? "draft");
  return {
    id: String(e.id || ""),
    title: String(e.title || "Untitled"),
    status: state,
    repo: e.repo != null ? String(e.repo) : null,
    updatedAt: e.updatedAt != null ? String(e.updatedAt) : null,
    awaitingApproval: state === "awaiting_approval" || Boolean(e.awaitingApproval),
    blocked: state === "blocked" || Boolean(e.blocked),
    budgetMicros: (e.budgetMicros as number | null | undefined) ?? null,
    actualCostMicros: (e.actualCostMicros as number | null | undefined) ?? null,
    estimatedCostMicros: (e.estimatedCostMicros as number | null | undefined) ?? null,
  };
}

export function normalizeEpicsOverview(payload: unknown): EpicsOverview {
  const root = asRecord(payload);
  const epicsRaw = Array.isArray(root.epics)
    ? root.epics
    : Array.isArray(root.items)
      ? root.items
      : [];
  return {
    epics: epicsRaw.map(normalizeEpicSummary),
    asOf: root.budget
      ? String(asRecord(root.budget).observedAt || "")
      : undefined,
    stale: Boolean(root.stale),
  };
}

export function normalizeWorkstream(raw: unknown): Workstream {
  const w = asRecord(raw);
  const state = String(w.state ?? w.status ?? "planned");
  const lease = w.lease && typeof w.lease === "object" ? asRecord(w.lease) : null;
  const attempt = w.attempt && typeof w.attempt === "object" ? asRecord(w.attempt) : null;
  const session = w.session && typeof w.session === "object" ? asRecord(w.session) : null;
  const checkpoint =
    w.checkpoint && typeof w.checkpoint === "object" ? asRecord(w.checkpoint) : null;
  return {
    id: String(w.id || ""),
    epicId: w.epicId != null ? String(w.epicId) : null,
    key: w.key != null ? String(w.key) : null,
    title: String(w.title || w.key || w.id || "workstream"),
    status: state,
    role: w.role != null ? String(w.role) : null,
    agentId: w.agentId != null ? String(w.agentId) : null,
    branch: w.branch != null ? String(w.branch) : null,
    prUrl: w.prRef != null ? String(w.prRef) : w.prUrl != null ? String(w.prUrl) : null,
    githubIssueRef: w.githubIssueRef != null ? String(w.githubIssueRef) : null,
    githubIssueUrl: w.githubIssueUrl != null ? String(w.githubIssueUrl) : null,
    updatedAt: w.updatedAt != null ? String(w.updatedAt) : null,
    scopeGlobs: Array.isArray(w.scopeGlobs) ? w.scopeGlobs.map(String) : [],
    blockedReason:
      state === "blocked_dependency"
        ? "waiting on dependency"
        : w.blockedReason != null
          ? String(w.blockedReason)
          : null,
    lease: lease
      ? {
          id: String(lease.id || ""),
          holder: lease.holder != null ? String(lease.holder) : null,
          expiresAt: lease.expiresAt != null ? String(lease.expiresAt) : null,
          fenceToken:
            lease.fenceToken != null && Number.isFinite(Number(lease.fenceToken))
              ? Number(lease.fenceToken)
              : null,
        }
      : null,
    attempt: attempt
      ? {
          id: String(attempt.id || ""),
          state: attempt.state != null ? String(attempt.state) : null,
          correlationId:
            attempt.correlationId != null ? String(attempt.correlationId) : null,
          runRef: attempt.runRef != null ? String(attempt.runRef) : null,
          updatedAt: attempt.updatedAt != null ? String(attempt.updatedAt) : null,
        }
      : null,
    session: session
      ? {
          id: String(session.id || ""),
          sessionRef: session.sessionRef != null ? String(session.sessionRef) : null,
          agentId: session.agentId != null ? String(session.agentId) : null,
          status: session.status != null ? String(session.status) : null,
        }
      : null,
    checkpoint: checkpoint
      ? {
          model: checkpoint.model != null ? String(checkpoint.model) : null,
          runRef: checkpoint.runRef != null ? String(checkpoint.runRef) : null,
          sessionRef:
            checkpoint.sessionRef != null ? String(checkpoint.sessionRef) : null,
          nextAction:
            checkpoint.nextAction != null ? String(checkpoint.nextAction) : null,
          savedAt: checkpoint.savedAt != null ? String(checkpoint.savedAt) : null,
        }
      : null,
  };
}

export function normalizeWorkstreams(payload: unknown): WorkstreamsResponse {
  const root = asRecord(payload);
  const list = Array.isArray(root.workstreams)
    ? root.workstreams
    : Array.isArray(root.items)
      ? root.items
      : [];
  return { workstreams: list.map(normalizeWorkstream) };
}

export function normalizeTimeline(payload: unknown): TimelineResponse {
  const root = asRecord(payload);
  const list = Array.isArray(root.events)
    ? root.events
    : Array.isArray(root.items)
      ? root.items
      : [];
  const events: TimelineEvent[] = list.map((raw) => {
    const e = asRecord(raw);
    const payloadObj = asRecord(e.payload);
    return {
      id: String(e.id || ""),
      type: String(e.type || "event"),
      at: String(e.createdAt || e.at || ""),
      summary: String(payloadObj.summary || e.summary || e.type || ""),
      workstreamId: e.workstreamId != null ? String(e.workstreamId) : null,
      agentId: payloadObj.actor != null ? String(payloadObj.actor) : null,
      publicationStatus: e.publication != null ? String(e.publication) : null,
    };
  });
  return { events };
}

export function normalizeCapabilities(payload: unknown): CapabilitiesResponse {
  const root = asRecord(payload);
  const adaptersObj = asRecord(root.adapters);
  const adapters = Array.isArray(root.adapters)
    ? (root.adapters as CapabilitiesResponse["adapters"])
    : Object.entries(adaptersObj).map(([id, status]) => ({
        id,
        name: id,
        status: String(status),
        supported: status !== "unknown" && status !== "unsupported",
      }));
  const cezar = asRecord(root.cezar);
  const opencode = asRecord(root.opencode);
  const subscriptions = asRecord(root.subscriptions);
  const claudePro = asRecord(subscriptions.claudePro);
  const chatGptPlus = asRecord(subscriptions.chatGptPlus);
  const githubStatus = String(adaptersObj.github || "");
  const runtimeStatus = String(adaptersObj.runtime || root.mode || "");
  const probes = Object.entries(cezar)
    .filter(([name]) => !["modeFlipBlockedOn", "usageBreakdown", "auth", "correlation", "nativeInbox"].includes(name))
    .map(([name, status]) => ({
      name: `cezar.${name}`,
      ok:
        status === "verified" ||
        status === true ||
        status === "pinned" ||
        (name === "pin" && Boolean(status)),
      detail: Array.isArray(status) ? status.join(",") : String(status),
    }));
  const mode = root.mode != null ? String(root.mode) : undefined;
  const mockMode = mode === "mock";
  const subscriptionsLive =
    Boolean(opencode.live) || Boolean(claudePro.live) || Boolean(chatGptPlus.live);
  const autoMerge = Boolean(root.autoMerge);
  return {
    mode,
    mockMode,
    autoMerge,
    capabilities: {
      mockMode,
      spendEnabled: Boolean(root.meteredEnabled),
      bedrockEnabled: Boolean(opencode.bedrockRoutesAuthorized) || Boolean(root.bedrockEnabled),
      subscriptionsLive,
      githubConnected: /live/i.test(githubStatus),
      cezarConnected: Boolean(cezar.live) || runtimeStatus === "cezar",
      opencodeLive: Boolean(opencode.live),
      claudeProLive: Boolean(claudePro.live),
      chatGptPlusLive: Boolean(chatGptPlus.live),
      autoMerge,
    },
    adapters,
    probes,
    notes: Array.isArray(root.notes)
      ? root.notes.map(String)
      : root.notes != null
        ? String(root.notes)
        : undefined,
  };
}

export function normalizeBudgets(payload: unknown): BudgetsResponse {
  const root = asRecord(payload);
  if (Array.isArray(root.budgets) || Array.isArray(root.items)) {
    return {
      budgets: (Array.isArray(root.budgets) ? root.budgets : root.items) as Budget[],
    };
  }
  const policy = asRecord(root.policy);
  const remaining = usdToMicros(root.meteredRemainingUsd);
  const unknown = usdToMicros(root.unknownExposureUsd);
  const cap = usdToMicros(policy.monthlyMeteredCapUsd);
  const budget: Budget = {
    id: "org-metered",
    name: "Org metered cap",
    period: "monthly",
    capMicros: cap,
    reservedMicros: null,
    spentMicros:
      cap != null && remaining != null ? Math.max(0, cap - remaining) : null,
    currency: "USD",
    status: policy.meteredEnabled ? "metered" : "mock-disabled",
  };
  const unknownBudget: Budget = {
    id: "unknown-exposure",
    name: "Unknown exposure",
    period: "cumulative",
    capMicros: null,
    reservedMicros: null,
    spentMicros: unknown,
    currency: "USD",
    status: "unknown",
  };
  return {
    budgets: [budget, unknownBudget],
    asOf: root.observedAt != null ? String(root.observedAt) : undefined,
  };
}

function sumFinite(values: Array<number | null | undefined>): number | null {
  let sum = 0;
  let any = false;
  for (const v of values) {
    if (v == null || !Number.isFinite(Number(v))) continue;
    sum += Number(v);
    any = true;
  }
  return any ? sum : null;
}

export function normalizeUsage(payload: unknown): UsageResponse {
  const root = asRecord(payload);
  let slices: UsageSlice[];
  if (Array.isArray(root.slices) || Array.isArray(root.items)) {
    slices = (Array.isArray(root.slices) ? root.slices : root.items) as UsageSlice[];
  } else {
    const observations = Array.isArray(root.observations) ? root.observations : [];
    slices = observations.map((raw, i) => {
      const o = asRecord(raw);
      const cacheWrite = asRecord(o.cacheWriteByTtl);
      const writeSum = Object.values(cacheWrite).reduce<number | null>((acc, v) => {
        if (v == null) return acc;
        const n = Number(v);
        if (!Number.isFinite(n)) return acc;
        return (acc || 0) + n;
      }, null);
      const estimatedRaw = o.estimatedChargeMicros as number | null;
      return {
        id: String(o.externalEventId || o.launchId || `obs-${i}`),
        modelId: o.modelId != null ? String(o.modelId) : null,
        provider:
          o.provider != null
            ? String(o.provider)
            : o.accountRef != null
              ? String(o.accountRef)
              : null,
        epicId: o.epicId != null ? String(o.epicId) : null,
        workstreamId: o.workstreamId != null ? String(o.workstreamId) : null,
        workstreamKey: o.workstreamKey != null ? String(o.workstreamKey) : null,
        role: o.role != null ? String(o.role) : null,
        usageClass: o.usageClass != null ? String(o.usageClass) : null,
        outcome: o.outcome != null ? String(o.outcome) : null,
        confidence: o.confidence != null ? String(o.confidence) : null,
        inputTokens: o.inputTotal as number | null,
        cacheReadTokens: o.cacheRead as number | null,
        cacheWriteTokens: writeSum,
        outputTokens: o.output as number | null,
        // Keep literal 0 as null for estimates — subscription $0 is not a useful figure.
        actualCostMicros: o.actualChargeMicros as number | null,
        estimatedCostMicros:
          estimatedRaw === 0 ? null : (estimatedRaw as number | null),
        provenance: o.provenance != null ? String(o.provenance) : null,
        billingMode: o.billingMode != null ? String(o.billingMode) : null,
        asOf: o.observedAt != null ? String(o.observedAt) : null,
      };
    });
  }

  const givenTotals = root.totals as UsageResponse["totals"] | undefined;
  const totals =
    givenTotals ||
    ({
      runs: slices.length,
      inputTokens: sumFinite(slices.map((s) => s.inputTokens)),
      cacheReadTokens: sumFinite(slices.map((s) => s.cacheReadTokens)),
      cacheWriteTokens: sumFinite(slices.map((s) => s.cacheWriteTokens)),
      outputTokens: sumFinite(slices.map((s) => s.outputTokens)),
      actualCostMicros: sumFinite(slices.map((s) => s.actualCostMicros)),
      estimatedCostMicros: sumFinite(slices.map((s) => s.estimatedCostMicros)),
    } satisfies NonNullable<UsageResponse["totals"]>);

  return { slices, totals };
}

export function normalizeApprovalsFromEpics(overview: EpicsOverview): {
  items: AttentionItem[];
} {
  const epics = overview.epics || [];
  return {
    items: epics
      .filter((e) => e.awaitingApproval || e.status === "awaiting_approval")
      .map((e) => ({
        id: `plan:${e.id}`,
        kind: "plan" as const,
        title: e.title,
        epicId: e.id,
        status: "pending" as const,
        createdAt: e.updatedAt ?? null,
      })),
  };
}

/**
 * Empty body → control plane seeds from epic.objective (M0-aware).
 * Prefer posting `{}` so CP is the single seed source.
 */
export function defaultPlanBody(_objective = "Managed V2 workstream plan") {
  return {};
}
