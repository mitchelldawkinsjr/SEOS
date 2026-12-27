export interface EpicLike {
  id: string;
  title?: string | null;
  repo?: string | null;
  status?: string | null;
  state?: string | null;
  objective?: string | null;
}

export interface WorkstreamLike {
  id?: string;
  epicId?: string | null;
  state?: string | null;
  status?: string | null;
}

export interface MilestoneLike {
  id?: string;
  title?: string;
  status?: string;
  next?: boolean;
}

export interface NeedsYouItemLike {
  id?: string;
  kind?: string;
  epicId?: string | null;
  epicTitle?: string | null;
  title?: string;
  summary?: string;
}

export interface EpicRowAttention {
  id: string;
  kind: string;
  label: string;
  detail: string;
  text: string;
}

export interface EpicRowStateCount {
  state: string;
  count: number;
}

export interface EpicRowMilestone {
  id: string;
  title: string;
  status: string;
}

export interface EpicRow {
  id: string;
  title: string;
  repo: string | null;
  status: string;
  currentMilestone: EpicRowMilestone | null;
  milestoneLabel: string;
  streamCounts: Record<string, number>;
  stateEntries: EpicRowStateCount[];
  attention: EpicRowAttention[];
  workspaceHref: string;
}

export interface EpicRowsConfig {
  apiUrl?: string;
  token?: string;
}

export interface LoadEpicRowsFetchInit {
  headers: Record<string, string>;
}

export interface LoadEpicRowsFetchResult {
  ok?: boolean;
  status?: number;
  text?: () => Promise<string>;
}

export type LoadEpicRowsFetch = (
  url: string,
  init: LoadEpicRowsFetchInit,
) => Promise<LoadEpicRowsFetchResult>;

export function countWorkstreamsByState(
  workstreams: WorkstreamLike[] | null | undefined,
): Record<string, number>;

export function stateEntries(counts: Record<string, number> | null | undefined): EpicRowStateCount[];

export function pickCurrentMilestone(
  milestones: MilestoneLike[] | null | undefined,
): EpicRowMilestone | null;

export function formatMilestone(milestone: EpicRowMilestone | null | undefined): string;

export function describeNeedsYouItem(
  item: NeedsYouItemLike | null | undefined,
  index?: number,
): EpicRowAttention | null;

export function buildEpicRows(input?: {
  epics?: EpicLike[] | { epics?: EpicLike[]; items?: EpicLike[] } | null;
  workstreams?:
    | WorkstreamLike[]
    | { workstreams?: WorkstreamLike[]; items?: WorkstreamLike[] }
    | null;
  needsYou?: NeedsYouItemLike[] | { items?: NeedsYouItemLike[] } | null;
  milestonesByEpic?:
    | Record<string, MilestoneLike[] | undefined>
    | Map<string, MilestoneLike[]>
    | null;
}): EpicRow[];

export function loadEpicRows(options?: {
  config?: EpicRowsConfig;
  fetchImpl?: LoadEpicRowsFetch;
  epics?: EpicLike[];
}): Promise<EpicRow[]>;
