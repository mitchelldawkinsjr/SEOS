/** Money fields: null/undefined means unknown — never treat as zero. */
export type MoneyMicros = number | null;

export type EpicStatus =
  | "draft"
  | "planning"
  | "awaiting_approval"
  | "active"
  | "blocked"
  | "completed"
  | "cancelled"
  | string;

export type WorkstreamStatus =
  | "queued"
  | "ready"
  | "running"
  | "parked"
  | "blocked"
  | "completed"
  | "cancelled"
  | string;

export type ApprovalKind =
  | "plan"
  | "contract_change"
  | "paid_escalation"
  | "scope_conflict"
  | "validation_failure"
  | "recovery"
  | string;

export interface Freshness {
  asOf?: string | null;
  stale?: boolean;
  source?: string | null;
}

export interface CapabilityFlags {
  mockMode?: boolean;
  githubConnected?: boolean;
  cezarConnected?: boolean;
  spendEnabled?: boolean;
  autoMerge?: boolean;
  features?: Record<string, boolean | string>;
  [key: string]: unknown;
}

export interface CapabilitiesResponse extends Freshness {
  mode?: string;
  mockMode?: boolean;
  autoMerge?: boolean;
  capabilities?: CapabilityFlags;
  adapters?: Array<{
    id: string;
    name?: string;
    status?: string;
    supported?: boolean;
    notes?: string;
  }>;
  probes?: Array<{
    name: string;
    ok: boolean;
    detail?: string;
  }>;
  notes?: string[] | string;
}

export interface EpicSummary {
  id: string;
  title: string;
  status: EpicStatus;
  priority?: string | null;
  repo?: string | null;
  githubUrl?: string | null;
  budgetMicros?: MoneyMicros;
  actualCostMicros?: MoneyMicros;
  estimatedCostMicros?: MoneyMicros;
  awaitingApproval?: boolean;
  blocked?: boolean;
  workstreamCount?: number;
  updatedAt?: string | null;
}

export interface EpicsOverview extends Freshness {
  epics?: EpicSummary[];
  items?: EpicSummary[];
}

export interface PlanDigest {
  revisionId?: string;
  digest?: string;
  summary?: string;
  workstreams?: Array<{
    id?: string;
    title?: string;
    role?: string;
    prerequisites?: string[];
  }>;
  budgetAuthorizationMicros?: MoneyMicros;
  createdAt?: string | null;
}

export interface EpicDependency {
  from: string;
  to: string;
  condition?: string | null;
}

/** Who marked the epic completed, and the streams cancelled with it. Only on a completed epic. */
export interface EpicCompletionRecord {
  at?: string;
  actor?: string;
  reason?: string | null;
  cancelled?: { id: string; key: string; title: string; state: string }[];
}

export interface EpicDetail extends EpicSummary, Freshness {
  completion?: EpicCompletionRecord | null;
  objective?: string | null;
  acceptance?: string | null;
  plan?: PlanDigest | null;
  planRevision?: PlanDigest | null;
  approvedDigest?: string | null;
  githubIssueUrl?: string | null;
  dependencies?: EpicDependency[];
  workstreams?: Workstream[];
}

export interface TimelineEvent {
  id: string;
  type: string;
  at: string;
  summary: string;
  workstreamId?: string | null;
  agentId?: string | null;
  githubUrl?: string | null;
  publicationStatus?: "published" | "pending" | "deleted" | string | null;
}

export interface TimelineResponse extends Freshness {
  events?: TimelineEvent[];
  items?: TimelineEvent[];
}

export interface WorkstreamExecutionLease {
  id: string;
  holder?: string | null;
  expiresAt?: string | null;
  fenceToken?: number | null;
}

export interface WorkstreamExecutionAttempt {
  id: string;
  state?: string | null;
  correlationId?: string | null;
  runRef?: string | null;
  updatedAt?: string | null;
}

export interface WorkstreamExecutionSession {
  id: string;
  sessionRef?: string | null;
  agentId?: string | null;
  status?: string | null;
}

export interface WorkstreamCheckpoint {
  model?: string | null;
  runRef?: string | null;
  sessionRef?: string | null;
  nextAction?: string | null;
  savedAt?: string | null;
}

export interface Workstream {
  id: string;
  epicId?: string | null;
  key?: string | null;
  title: string;
  status: WorkstreamStatus;
  role?: string | null;
  agentId?: string | null;
  repo?: string | null;
  issueUrl?: string | null;
  branch?: string | null;
  prUrl?: string | null;
  githubIssueRef?: string | null;
  githubIssueUrl?: string | null;
  blockedReason?: string | null;
  updatedAt?: string | null;
  scopeGlobs?: string[];
  lease?: WorkstreamExecutionLease | null;
  attempt?: WorkstreamExecutionAttempt | null;
  session?: WorkstreamExecutionSession | null;
  checkpoint?: WorkstreamCheckpoint | null;
}

export interface WorkstreamsResponse extends Freshness {
  workstreams?: Workstream[];
  items?: Workstream[];
}

export interface UsageSlice {
  id?: string;
  modelId?: string | null;
  provider?: string | null;
  epicId?: string | null;
  workstreamId?: string | null;
  workstreamKey?: string | null;
  role?: string | null;
  usageClass?: string | null;
  outcome?: string | null;
  confidence?: string | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  outputTokens?: number | null;
  actualCostMicros?: MoneyMicros;
  estimatedCostMicros?: MoneyMicros;
  billingMode?: string | null;
  provenance?: string | null;
  asOf?: string | null;
}

export interface UsageResponse extends Freshness {
  slices?: UsageSlice[];
  items?: UsageSlice[];
  totals?: {
    runs?: number;
    inputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    outputTokens?: number | null;
    actualCostMicros?: MoneyMicros;
    estimatedCostMicros?: MoneyMicros;
  };
}

export interface Budget {
  id: string;
  name?: string;
  period?: string | null;
  capMicros?: MoneyMicros;
  reservedMicros?: MoneyMicros;
  spentMicros?: MoneyMicros;
  currency?: string;
  status?: string | null;
}

export interface BudgetsResponse extends Freshness {
  budgets?: Budget[];
  items?: Budget[];
}

export interface Agent {
  id: string;
  displayName: string;
  role?: string | null;
  status?: string | null;
  modelAlias?: string | null;
  currentAssignment?: string | null;
  wakeReason?: string | null;
  runtime?: string | null;
  since?: string | null;
  lastSeenAt?: string | null;
  epicId?: string | null;
  workstreamId?: string | null;
  /** Cloud agents only: true, and which one (claude-code, codex, chatgpt, cursor, other). */
  cloud?: boolean;
  agent?: string | null;
}

/** Cloud agents in total: `last` is the one heard from most recently, working or not. */
export interface CloudSummary {
  working: number;
  waiting: number;
  last: { agent: string; lastSeenAt: string } | null;
}

export interface AgentsResponse extends Freshness {
  agents?: Agent[];
  items?: Agent[];
  cloud?: CloudSummary;
}

/** One worker on the strip: an attached machine or a cloud agent. */
export interface BoardWorker {
  id: string;
  busy?: boolean;
  healthy?: boolean;
  lastSeenAt?: string;
  capabilities?: string[];
  meta?: Record<string, unknown>;
  claudeLogin?: { needed: boolean; message?: string; since?: string } | null;
  cloud?: boolean;
  agent?: string;
  status?: string;
  work?: {
    kind: string;
    key?: string | null;
    title?: string | null;
    fixRound?: boolean;
    repo?: string | null;
    epicId?: string | null;
  } | null;
}

export interface AttentionItem {
  id: string;
  kind: ApprovalKind;
  title: string;
  epicId?: string | null;
  digest?: string | null;
  evidence?: string | null;
  createdAt?: string | null;
  status?: "pending" | "approved" | "rejected" | string;
}

export interface ApprovalsResponse extends Freshness {
  items?: AttentionItem[];
  approvals?: AttentionItem[];
}

export interface CreateEpicBody {
  title: string;
  objective?: string;
  repo?: string;
}

export interface ApiErrorBody {
  error?: string;
  message?: string;
  code?: string;
  /** With code scope_gap: the files still outside the stream's scope. */
  files?: string[];
}
