export interface RestoreConfig {
  apiUrl?: string;
  token?: string;
}

export interface RestoreFetchInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

export interface RestoreFetchResult {
  ok?: boolean;
  status?: number;
  text?: () => Promise<string>;
}

export type RestoreFetch = (url: string, init: RestoreFetchInit) => Promise<RestoreFetchResult>;

export interface RestoreWorkstreamLike {
  id: string;
  status?: string | null;
  state?: string | null;
  title?: string | null;
}

export function canRestoreWorkstream(workstream: RestoreWorkstreamLike | null | undefined): boolean;

export function buildRestoreRequest(
  workstreamId: string,
  reason: string | null | undefined,
  config?: RestoreConfig,
): { url: string; init: RestoreFetchInit };

export function requestRestoreWorkstream(options: {
  workstreamId: string;
  reason: string | null | undefined;
  config?: RestoreConfig;
  fetchImpl?: RestoreFetch;
}): Promise<Record<string, unknown>>;

export function promptAndRestoreWorkstream(options: {
  workstream: RestoreWorkstreamLike;
  promptImpl: (message: string, defaultValue?: string) => string | null;
  requestImpl?: typeof requestRestoreWorkstream;
  onRestored?: (data: Record<string, unknown>) => void | Promise<void>;
  config?: RestoreConfig;
  fetchImpl?: RestoreFetch;
}): Promise<
  | { status: "not-cancelled" }
  | { status: "cancelled" }
  | { status: "missing-reason" }
  | { status: "restored"; reason: string; data: Record<string, unknown> }
>;
