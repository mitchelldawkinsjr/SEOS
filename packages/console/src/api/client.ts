import type {
  AgentsResponse,
  ApiErrorBody,
  ApprovalsResponse,
  BoardWorker,
  BudgetsResponse,
  CapabilitiesResponse,
  CloudSummary,
  CreateEpicBody,
  EpicDetail,
  EpicsOverview,
  TimelineResponse,
  UsageResponse,
  WorkstreamsResponse,
} from "./types";
import {
  defaultPlanBody,
  normalizeApprovalsFromEpics,
  normalizeBudgets,
  normalizeCapabilities,
  normalizeEpicsOverview,
  normalizeTimeline,
  normalizeUsage,
  normalizeWorkstreams,
  unwrapEpic,
} from "./normalize";
import { EPICS_SUMMARY_PATH } from "../ws1-rename/index.js";

type RuntimeConfig = {
  apiUrl?: string;
  token?: string;
};

declare global {
  interface Window {
    __SEOS__?: RuntimeConfig;
  }
}

function runtimeConfig(): RuntimeConfig {
  if (typeof window !== "undefined" && window.__SEOS__) {
    return window.__SEOS__;
  }
  return {};
}

function resolveApiUrl(): string {
  return (
    runtimeConfig().apiUrl ||
    import.meta.env.VITE_API_URL ||
    "http://127.0.0.1:8787"
  ).replace(/\/$/, "");
}

const TOKEN_KEY = "seos.controlPlaneToken";

/**
 * The control-plane token is entered once in this browser and kept in
 * localStorage. It is never served by the console (config.js is public).
 * VITE_API_TOKEN / "dev" only apply to local dev builds.
 */
function storedToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function hasApiToken(): boolean {
  return Boolean(storedToken() || runtimeConfig().token || import.meta.env.VITE_API_TOKEN);
}

export function setApiToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearApiToken() {
  localStorage.removeItem(TOKEN_KEY);
}

function resolveApiToken(): string {
  return storedToken() || runtimeConfig().token || import.meta.env.VITE_API_TOKEN || "dev";
}

/** Everything a launch has changed on its branch so far (the Changes tab). */
export interface LaunchChanges {
  launchId: string;
  state: string;
  /** `cloud` has no Mac worktree, `reviewer` changes nothing, `worker` is a Mac worker. */
  source: "worker" | "cloud" | "reviewer";
  rev: number;
  at: string | null;
  changes: {
    base: string;
    baseSha: string | null;
    files: Array<{
      path: string;
      oldPath: string | null;
      status: "added" | "deleted" | "renamed" | "copied" | "modified";
      added: number;
      removed: number;
      patch: string;
    }>;
    moreFiles: number;
    totals: { files: number; added: number; removed: number };
  } | null;
  link?: { kind: "pull_request" | "branch"; url: string };
}

export interface ScopeLock {
  glob: string;
  workstreamId: string;
  key: string;
  state: string;
  epicId: string;
  running: boolean;
}

/** Files a parked stream needs the owner's OK for. `asked` includes the ones in `earlier`. */
export interface ScopeRequest {
  current: string[];
  asked: string[];
  /** Named by an earlier park of this stream, not by the latest one. */
  earlier?: string[];
  /** Named by the latest park, but the stream may already change them. */
  alreadyAllowed?: string[];
  requiresInScopeDecision?: boolean;
  /** "review": a fix round follows. "worker": the stream resumes. */
  parkedBy?: "review" | "worker";
  heldBecause: string | null;
  locks: ScopeLock[];
}

export interface NeedsYouItem {
  id: string;
  kind: "plan" | "scope" | "review" | "paused" | "parked" | "login";
  epicId?: string;
  epicTitle?: string;
  workstreamId?: string;
  workerId?: string;
  key?: string;
  title: string;
  code?: string | null;
  summary?: string;
  since?: string;
  scope?: ScopeRequest;
  prRef?: string | null;
  repeat?: { count: number; code: string | null };
}

export interface NeedsYouResponse {
  items: NeedsYouItem[];
  count: number;
  asOf: string;
}

/** inScope: true runs the stream again although files it named are still outside its scope. */
export interface InScopeChoice {
  inScope?: boolean;
}

export class ApiError extends Error {
  status: number;
  body: ApiErrorBody | null;

  constructor(status: number, message: string, body: ApiErrorBody | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export function getApiConfig() {
  return { apiUrl: resolveApiUrl(), token: resolveApiToken() };
}

export type PlanStream = {
  key: string;
  title?: string;
  role: string;
  scopeGlobs: string[];
  reviewsKey?: string;
};
export type LearningState = {
  proposals: {
    id: string;
    summary: string;
    kind: string;
    target: string | null;
    reason: string | null;
    count: number | null;
    status: "proposed" | "approved" | "retired";
    checkEpicId: string | null;
  }[];
  active: { proposalId: string; summary: string; target: string }[];
};
export type EngineeringIntelligence = {
  implementerStreams: number;
  acceptedStreams: number;
  reviewedStreams: number;
  firstPassAcceptance: number | null;
  attemptsPerStream: number | null;
  repeatedBlockerRate: number | null;
  verification: { passed: number; failed: number; env_failed: number; not_configured: number; compliance: number | null };
  cacheHitRate: number | null;
  sessionReuse: number | null;
  sessionReuseEligible?: number;
  revertRate?: number | null;
  verificationTokenShare?: number | null;
  mergedPrs?: number;
  postMergeFixRate?: number | null;
  escalations?: number;
  repeatReasons: { key: string; label: string; count: number; share: number | null }[];
  acceptedPerHundredUsdApiEquivalent: number | null;
  estimatedApiEquivalentMicros: number | null;
  asOf?: string;
};
export type Milestone = {
  id: string;
  title: string;
  status: "done" | "merged_unaccepted" | "running" | "draft" | "not_started";
  next?: boolean;
  bullets: { checked: boolean; text: string }[];
  progress: { merged: number; total: number; unaccepted?: string[] } | null;
  digest: string | null;
};
export type MilestonesResponse = {
  epicId: string;
  autoApprove: boolean;
  /** Digest of the milestone sections; send it back as expectedDigest when editing. */
  digest?: string;
  /** Milestone picked to plan next, if the owner picked one. */
  nextPicked?: string | null;
  milestones: Milestone[];
  draft: {
    milestone: string | null;
    revision: number;
    digest: string;
    plan: {
      workstreams: PlanStream[];
      dependencies?: { from: string; to: string; condition?: string }[];
      [k: string]: unknown;
    };
  } | null;
};

export type MilestoneChange =
  | { op: "add"; title: string; bullets?: string[]; after?: string }
  | { op: "rename"; id: string; title: string }
  | { op: "setBullets"; id: string; bullets: { text: string; checked: boolean }[] }
  | { op: "move"; id: string; before?: string; after?: string };
export type MilestoneEditPreview = {
  epicId: string;
  digest: string;
  before: { id: string; title: string; bullets: { text: string; checked: boolean }[] }[];
  after: { id: string; title: string; bullets: { text: string; checked: boolean }[] }[];
  next: string | null;
  recordedBy: string;
};

/** What marking an epic completed would cancel, and what isn't done. */
export type EpicCompletionPreview = {
  epicId: string;
  state: string;
  /** "cancelled" when no plan was ever approved: the epic is closed, not completed. */
  outcome: "completed" | "cancelled";
  open: { id: string; key: string; title: string; role: string; state: string; prRef: string | null }[];
  merged: number;
  unfinishedMilestones: { id: string; title: string; status: Milestone["status"] }[];
};

export type PlaneCounts = { created: number; updated: number; unchanged: number; skipped: number; failed: number };
export type PlaneRun = {
  id: number;
  repo: string;
  kind: "issues" | "epics";
  trigger: "manual" | "scheduled";
  status: "running" | "ok" | "partial" | "failed" | "interrupted";
  startedAt: string;
  finishedAt: string | null;
  counts: PlaneCounts | null;
  warnings: string[];
  errors: string[];
  url: string | null;
};
export type PlaneSchedule = { enabled: boolean; intervalMin: number; lastTickAt: string | null };
export type PlaneStatus = {
  configured: boolean;
  baseUrl: string;
  workspace: string | null;
  schedule: PlaneSchedule;
  epicSchedule: PlaneSchedule;
  repos: {
    repo: string;
    includeBodies: boolean;
    identifier: string | null;
    paused: boolean;
    enrolledAt: string;
    lastRun: PlaneRun | null;
    lastSuccessAt: string | null;
    url: string | null;
  }[];
  runs: PlaneRun[];
};
export type PlaneDiscovered = { repo: string; private: boolean; fork: boolean; archived: boolean; openIssuesAndPrs: number; enrolled: boolean };
export type PlanePreview = {
  counts: PlaneCounts;
  warnings: string[];
  errors: string[];
  actions: string[];
  repo: string;
  identifier: string;
  private: boolean;
  targetVisibility: "private";
};

async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ data: T; fetchedAt: string }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${resolveApiToken()}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("Accept", "application/json");

  const res = await fetch(`${resolveApiUrl()}${path}`, { ...init, headers });
  const fetchedAt = new Date().toISOString();

  if (res.status === 204) {
    return { data: {} as T, fetchedAt };
  }

  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }

  if (res.status === 401) {
    // Wrong or rotated token: forget it and let the token gate ask again.
    clearApiToken();
    window.dispatchEvent(new Event("seos:unauthorized"));
  }

  if (!res.ok) {
    const err = (body || {}) as ApiErrorBody;
    throw new ApiError(
      res.status,
      err.message || err.error || `Request failed (${res.status})`,
      err,
    );
  }

  return { data: body as T, fetchedAt };
}

function listField<T>(
  payload: object | null | undefined,
  keys: string[],
): T[] {
  if (!payload) return [];
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

export type ModelMatrix = {
  revision: number;
  updatedAt: string | null;
  overrides: Record<string, string>;
  options: { label: string; provider: string }[];
  rows: { role: string; label: string; provider: string; defaultLabel: string; editable: boolean; notes: string }[];
  cursorLive?: boolean;
  cursorFallbackLabel?: string;
};

export interface SettingRow {
  key: string;
  group: string;
  label: string;
  value: string | number | boolean | null;
  source: "owner" | "policy" | "environment" | "default";
  envKey?: string;
  editable: boolean;
  notes: string;
  /** For an editable setting with a fixed list of values. */
  choices?: string[] | null;
  min?: number;
  max?: number;
  changedBy?: string;
  changedAt?: string;
}

export interface DirectedImprovementTask {
  id: string;
  title: string;
  repo: string;
  brief: string;
  scopeGlobs: string[];
  acceptance: string[];
  dependencies: string[];
  priority: number;
  state: "queued" | "blocked" | "paused" | "claimed" | "review_ready" | "landed" | "failed" | "cancelled";
  version: number;
  target: {kind:"new" | "existing"; prRef?: string; prNumber?: number; branch?: string; branchTemplate?: string; headSha?: string};
  lease?: {id:string;workerId:string;branch:string;startHead:string;claimedAt:string;heartbeatAt:string} | null;
  leaseExpired?: boolean;
  result?: {prRef?: string;headSha?: string;branch?: string} | null;
  mergedEvidence?: {prRef:string;headSha:string;mergeSha:string;observedAt:string};
  reconciliationEvidence?: {prRef:string;recordedHeadSha:string;recordedBranch:string;observedHeadSha:string;observedBranch:string;observedState:string;observedMerged:boolean;observedMergeSha?:string|null;observedAt:string};
  reason?: string | null;
  authorizedBy: string;
}
export interface DirectedImprovementQueue {
  enabled: boolean; repo: string | null; everyHours: number; tasks: DirectedImprovementTask[];
}
export interface DirectedImprovementPreview {
  preview: true; token: string; actor: string; before: DirectedImprovementTask | null; after: DirectedImprovementTask;
  reason: string; expiresAt: string;
}

export const api = {
  getDirectedImprovements: () => request<DirectedImprovementQueue>("/v1/cloud-improvements"),
  previewDirectedImprovement: (operation: Record<string,unknown>,reason:string) =>
    request<DirectedImprovementPreview>("/v1/cloud-improvements/preview",{method:"POST",body:JSON.stringify({operation,reason,actor:"owner"})}),
  confirmDirectedImprovement: (token:string) =>
    request<{done:boolean;task:DirectedImprovementTask}>("/v1/cloud-improvements/confirm",{method:"POST",body:JSON.stringify({token,actor:"owner"})}),
  getPlane: () => request<PlaneStatus>("/v1/integrations/plane"),
  testPlane: () =>
    request<{ ok: boolean; github: string; workspace: string; projects: number }>("/v1/integrations/plane/test", { method: "POST", body: "{}" }),
  discoverPlane: (owner: string) =>
    request<{ repos: PlaneDiscovered[] }>(`/v1/integrations/plane/discover?owner=${encodeURIComponent(owner)}`),
  previewPlane: (repo: string, includeBodies: boolean, identifier?: string) =>
    request<PlanePreview>("/v1/integrations/plane/preview", { method: "POST", body: JSON.stringify({ repo, includeBodies, identifier }) }),
  enrollPlane: (repo: string, includeBodies: boolean, identifier?: string) =>
    request<PlaneStatus>("/v1/integrations/plane/repos", {
      method: "POST",
      body: JSON.stringify({ repo, includeBodies, identifier, confirmExport: true, actor: "owner" }),
    }),
  syncPlane: (repo: string) =>
    request<{ runId: number; status: PlaneStatus }>("/v1/integrations/plane/sync", { method: "POST", body: JSON.stringify({ repo }) }),
  syncPlaneEpics: (repo: string) =>
    request<{ runId: number; status: PlaneStatus }>("/v1/integrations/plane/epics/sync", { method: "POST", body: JSON.stringify({ repo }) }),
  pausePlane: (target: { repo: string } | { all: true }, paused: boolean) =>
    request<PlaneStatus>("/v1/integrations/plane/pause", { method: "POST", body: JSON.stringify({ ...target, paused }) }),
  setPlaneSchedule: (kind: PlaneRun["kind"], enabled: boolean, intervalMin: number) =>
    request<PlaneStatus>("/v1/integrations/plane/schedule", { method: "POST", body: JSON.stringify({ kind, enabled, intervalMin }) }),
  getSettings: () => request<{ settings: SettingRow[] }>("/v1/settings"),
  /** Change one editable setting; `null` goes back to the policy file or server env. */
  setSetting: (key: string, value: string | number | boolean | null) =>
    request<{ key: string; value: unknown; reset: boolean }>(`/v1/settings/${encodeURIComponent(key)}`, {
      method: "POST",
      body: JSON.stringify({ value, actor: "owner" }),
    }),
  setAutoScope: (enabled: boolean) =>
    request<{ autoScope?: boolean; approved?: unknown[] }>("/v1/settings/auto-scope", {
      method: "POST",
      body: JSON.stringify({ enabled, actor: "owner" }),
    }),
  getModelMatrix: () => request<ModelMatrix>("/v1/settings/model-matrix"),
  setModelMatrix: (revision: number, overrides: Record<string, string>) =>
    request<ModelMatrix>("/v1/settings/model-matrix", {
      method: "POST",
      body: JSON.stringify({ revision, overrides, actor: "owner" }),
    }),
  getCapabilities: async () => {
    const res = await request<unknown>("/v1/capabilities");
    return { data: normalizeCapabilities(res.data) as CapabilitiesResponse, fetchedAt: res.fetchedAt };
  },
  setAutoMerge: (enabled: boolean) =>
    request<{ autoMerge?: boolean; swept?: unknown[] }>("/v1/settings/auto-merge", {
      method: "POST",
      body: JSON.stringify({ enabled, actor: "owner" }),
    }),
  getEpicsOverview: async () => {
    const res = await request<unknown>(EPICS_SUMMARY_PATH);
    return { data: normalizeEpicsOverview(res.data) as EpicsOverview, fetchedAt: res.fetchedAt };
  },
  getEpics: async () => {
    const res = await request<unknown>("/v1/epics");
    return { data: normalizeEpicsOverview(res.data) as EpicsOverview, fetchedAt: res.fetchedAt };
  },
  getEpic: async (id: string) => {
    const res = await request<unknown>(`/v1/epics/${encodeURIComponent(id)}`);
    return { data: unwrapEpic(res.data) as EpicDetail, fetchedAt: res.fetchedAt };
  },
  getEpicTimeline: async (id: string) => {
    const res = await request<unknown>(`/v1/epics/${encodeURIComponent(id)}/timeline`);
    return { data: normalizeTimeline(res.data) as TimelineResponse, fetchedAt: res.fetchedAt };
  },
  createEpic: async (body: CreateEpicBody) => {
    const res = await request<unknown>("/v1/epics", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return { data: unwrapEpic(res.data) as EpicDetail, fetchedAt: res.fetchedAt };
  },
  planEpic: async (id: string, body: Record<string, unknown> = {}) => {
    // Empty / no workstreams → CP seeds next incomplete milestone from epic.objective.
    const hasStreams =
      Array.isArray((body as { workstreams?: unknown }).workstreams) &&
      (body as { workstreams: unknown[] }).workstreams.length > 0;
    const payload =
      body.plan || hasStreams || body.milestone
        ? body
        : { ...defaultPlanBody(), milestone: undefined };
    const res = await request<unknown>(`/v1/epics/${encodeURIComponent(id)}/plan`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return { data: unwrapEpic(res.data) as EpicDetail, fetchedAt: res.fetchedAt };
  },
  refreshEpic: async (id: string) => {
    const res = await request<MilestonesResponse & { changed: boolean }>(
      `/v1/epics/${encodeURIComponent(id)}/refresh`,
      { method: "POST" },
    );
    return { data: res.data, fetchedAt: res.fetchedAt };
  },
  getMilestones: async (id: string) => {
    const res = await request<MilestonesResponse>(`/v1/epics/${encodeURIComponent(id)}/milestones`);
    return { data: res.data, fetchedAt: res.fetchedAt };
  },
  editMilestones: async (
    id: string,
    body: { changes: MilestoneChange[]; next?: string | null; expectedDigest?: string; dryRun?: boolean; reason?: string },
  ) => {
    const res = await request<MilestonesResponse & MilestoneEditPreview & { dryRun?: boolean; issueUpdated?: boolean }>(
      `/v1/epics/${encodeURIComponent(id)}/milestones`,
      { method: "POST", body: JSON.stringify({ actor: "owner", ...body }) },
    );
    return { data: res.data, fetchedAt: res.fetchedAt };
  },
  approveEpic: async (id: string, body: { digest?: string; actor?: string } = {}) => {
    const res = await request<unknown>(`/v1/epics/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", ...body }),
    });
    return { data: unwrapEpic(res.data) as EpicDetail, fetchedAt: res.fetchedAt };
  },
  previewEpicCompletion: (id: string) =>
    request<EpicCompletionPreview>(`/v1/epics/${encodeURIComponent(id)}/complete`, {
      method: "POST",
      body: JSON.stringify({ dryRun: true }),
    }),
  /** `cancelStreams`: every stream still open, as shown to the owner; the server refuses if one is missing. */
  completeEpic: (id: string, cancelStreams: string[]) =>
    request<{ changed: boolean }>(`/v1/epics/${encodeURIComponent(id)}/complete`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", cancelStreams }),
    }),
  reopenEpic: (id: string) =>
    request<{ restored: { id: string; key: string; state: string }[] }>(`/v1/epics/${encodeURIComponent(id)}/reopen`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner" }),
    }),
  getWorkstreams: async (epicId?: string) => {
    const q = epicId ? `?epicId=${encodeURIComponent(epicId)}` : "";
    const res = await request<unknown>(`/v1/workstreams${q}`);
    return {
      data: normalizeWorkstreams(res.data) as WorkstreamsResponse,
      fetchedAt: res.fetchedAt,
    };
  },
  pauseWorkstream: (id: string, body: { actor?: string; reason?: string } = {}) =>
    request<Record<string, unknown>>(`/v1/workstreams/${encodeURIComponent(id)}/pause`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", ...body }),
    }),
  allowFixup: (id: string, body: InScopeChoice = {}) =>
    request<Record<string, unknown>>(`/v1/workstreams/${encodeURIComponent(id)}/allow-fixup`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", ...body }),
    }),
  resumeWorkstream: (id: string, body: { actor?: string } & InScopeChoice = {}) =>
    request<Record<string, unknown>>(`/v1/workstreams/${encodeURIComponent(id)}/resume`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", ...body }),
    }),
  getNeedsYou: () => request<NeedsYouResponse>("/v1/needs-you"),
  scopeDecision: (id: string, globs: string[], body: InScopeChoice = {}) =>
    request<{ added: string[] }>(`/v1/workstreams/${encodeURIComponent(id)}/scope-decision`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", globs, ...body }),
    }),
  widenScope: (id: string, globs: string[]) =>
    request<{ added: string[] }>(`/v1/workstreams/${encodeURIComponent(id)}/scope`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", globs }),
    }),
  transferScope: (id: string, glob: string) =>
    request<{ added: string[] }>(`/v1/workstreams/${encodeURIComponent(id)}/scope/transfer`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", glob }),
    }),
  addDependency: (id: string, onWorkstreamId: string) =>
    request<Record<string, unknown>>(`/v1/workstreams/${encodeURIComponent(id)}/depends-on`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", onWorkstreamId }),
    }),
  getScopeLocks: (epicId?: string) =>
    request<{ locks: ScopeLock[] }>(`/v1/scope-locks${epicId ? `?epicId=${encodeURIComponent(epicId)}` : ""}`),
  cancelWorkstream: (id: string, body: { actor?: string; reason?: string } = {}) =>
    request<Record<string, unknown>>(`/v1/workstreams/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", ...body }),
    }),
  reviewWorkstream: (id: string, body: Record<string, unknown>) =>
    request<Record<string, unknown>>(`/v1/workstreams/${encodeURIComponent(id)}/review`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  ackMessage: (eventId: string, body: { recipientAgentId: string }) =>
    request<Record<string, unknown>>(`/v1/messages/${encodeURIComponent(eventId)}/ack`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getLessons: (opts: { epicId?: string; workstreamId?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.epicId) q.set("epicId", opts.epicId);
    if (opts.workstreamId) q.set("workstreamId", opts.workstreamId);
    const suffix = q.toString() ? `?${q}` : "";
    return request<{ lessons?: unknown[] }>(`/v1/lessons${suffix}`);
  },
  getUsage: async () => {
    const res = await request<unknown>("/v1/usage");
    return { data: normalizeUsage(res.data) as UsageResponse, fetchedAt: res.fetchedAt };
  },
  /** P7 efficiency metrics; null fields are unknown (not instrumented or no data), never zero. */
  getIntelligence: () => request<EngineeringIntelligence>("/v1/intelligence"),
  getLearning: () => request<LearningState>("/v1/learning"),
  analyzeLearning: () => request<{ created: string[] }>("/v1/learning/analyze", { method: "POST", body: "{}" }),
  decideLesson: (id: string, decision: "approve" | "retire") =>
    request<unknown>(`/v1/lessons/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      body: JSON.stringify({ decision, actor: "owner" }),
    }),
  getBudgets: async () => {
    const res = await request<unknown>("/v1/budgets");
    return { data: normalizeBudgets(res.data) as BudgetsResponse, fetchedAt: res.fetchedAt };
  },
  getAgents: () => request<AgentsResponse>("/v1/agents"),
  getSchedulerStatus: () =>
    request<{
      enabled?: boolean;
      running?: boolean;
      intervalMs?: number;
      holder?: string;
      inFlight?: boolean;
      execution?: string;
      workers?: Array<{
        id: string;
        busy?: boolean;
        healthy?: boolean;
        lastSeenAt?: string;
        capabilities?: string[];
        meta?: Record<string, unknown>;
      }>;
      last?: {
        at?: string | null;
        ok?: boolean | null;
        launched?: number;
        deferred?: number;
        error?: string | null;
        durationMs?: number | null;
        reason?: string;
      };
    }>("/v1/scheduler/status"),
  getRemoteLaunches: (opts: { state?: string; limit?: number; workstreamId?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.state) q.set("state", opts.state);
    if (opts.workstreamId) q.set("workstreamId", opts.workstreamId);
    if (opts.limit != null) q.set("limit", String(opts.limit));
    const suffix = q.toString() ? `?${q}` : "";
    return request<{
      launches?: Array<{
        id: string;
        workstreamId?: string;
        epicId?: string;
        state?: string;
        correlationId?: string;
        claimedBy?: string | null;
        claimedAt?: string | null;
        intent?: Record<string, unknown>;
        result?: Record<string, unknown> | null;
        createdAt?: string;
        updatedAt?: string;
      }>;
    }>(`/v1/remote-launches${suffix}`);
  },
  /** Live CLI transcript from Mac worker tee (Runtime attach). */
  getRemoteLaunchEvents: (launchId: string, opts: { after?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.after != null) q.set("after", String(opts.after));
    if (opts.limit != null) q.set("limit", String(opts.limit));
    const suffix = q.toString() ? `?${q}` : "";
    return request<{
      launchId?: string;
      lastSeq?: number;
      events?: Array<{ seq: number; at?: string; kind?: string; text: string }>;
      /** Counts of the whole diff, null until the worker has sent one. */
      changes?: { rev: number; at: string; files: number; added: number; removed: number } | null;
    }>(`/v1/remote-launches/${encodeURIComponent(launchId)}/events${suffix}`);
  },
  /** Everything a launch has changed on its branch so far, before a PR exists. */
  getRemoteLaunchChanges: (launchId: string) =>
    request<LaunchChanges>(`/v1/remote-launches/${encodeURIComponent(launchId)}/changes`),
  getDoctor: () => request<Record<string, unknown>>("/v1/doctor"),
  getWorkersV2: () =>
    request<{
      workers?: BoardWorker[];
      cloud?: CloudSummary;
    }>("/v1/workers/v2"),
  /** Ask the worker to open the Claude login in Terminal on its Mac. */
  openClaudeLogin: (workerId: string) =>
    request<{ workerId: string }>(`/v1/workers/v2/${encodeURIComponent(workerId)}/claude-login`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", action: "open" }),
    }),
  /** Owner says the worker's Claude login works again. */
  claudeLoginDone: (workerId: string) =>
    request<{ workerId: string; cleared: boolean }>(`/v1/workers/v2/${encodeURIComponent(workerId)}/claude-login`, {
      method: "POST",
      body: JSON.stringify({ actor: "owner", action: "done" }),
    }),
  /** Admit ready workstreams (claim + launch). Control plane also auto-ticks by default. */
  schedulerTick: (body: { holder?: string } = {}) =>
    request<{
      launched?: unknown[];
      deferred?: unknown[];
      mode?: string;
      error?: string;
      auto?: Record<string, unknown>;
    }>("/v1/scheduler/tick", {
      method: "POST",
      body: JSON.stringify({ holder: "seos-console", ...body }),
    }),
  getContextIntelligence: () => request<Record<string, unknown>>("/v1/context"),
  getApprovals: async () => {
    try {
      return await request<ApprovalsResponse>("/v1/approvals");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        const overview = await api.getEpicsOverview();
        return {
          data: normalizeApprovalsFromEpics(overview.data),
          fetchedAt: overview.fetchedAt,
        };
      }
      throw err;
    }
  },
};

export { listField };
