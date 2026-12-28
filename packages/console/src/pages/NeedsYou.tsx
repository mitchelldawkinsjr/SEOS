import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../api/client";
import type { InScopeChoice, NeedsYouItem, NeedsYouResponse } from "../api/client";
import { DataState } from "../components/DataState";
import { ScopeEditor } from "../components/ScopeEditor";
import { ScopeRequestNotes } from "../components/ScopeRequestNotes";
import { ClaudeLoginActions } from "../components/ClaudeLoginActions";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";
import { withScopeWarning } from "../lib/scopeWarning";

const KIND_LABEL: Record<NeedsYouItem["kind"], string> = {
  login: "Claude login needed",
  plan: "Plan to approve",
  scope: "Scope request",
  review: "Review held it",
  paused: "Paused",
  parked: "Parked",
};

/** Hold reasons that only repeat what ScopeRequestNotes already lists. */
const NAMES_FILES = /^(?:only the owner can add|every file it names|no file name)/;

const KIND_ORDER: NeedsYouItem["kind"][] = ["login", "plan", "scope", "review", "paused", "parked"];

function epicLink(item: NeedsYouItem) {
  if (!item.epicId) return null;
  return (
    <Link to={`/epics/${encodeURIComponent(item.epicId)}`}>
      {item.kind === "plan" ? "Review the plan" : "Open in epic"}
    </Link>
  );
}

function RowAction({ item, onDone }: { item: NeedsYouItem; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = item.workstreamId;
  if (!id) return null;

  const action =
    item.kind === "review" || (item.kind === "scope" && item.scope?.parkedBy === "review")
      ? { label: "Allow fix round", fn: (choice: InScopeChoice) => api.allowFixup(id, choice) }
      : item.kind === "paused" || item.kind === "parked" || item.kind === "scope"
        ? { label: "Resume", fn: (choice: InScopeChoice) => api.resumeWorkstream(id, choice) }
        : null;
  if (!action) return null;

  return (
    <div className="scope-actions">
      <button
        type="button"
        className="btn btn-secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            if (await withScopeWarning(action.fn)) onDone();
          } catch (err) {
            setError(err instanceof ApiError || err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Working…" : action.label}
      </button>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function NeedsYouRow({ item, onDone }: { item: NeedsYouItem; onDone: () => void }) {
  const tone = item.kind === "login" ? "pill-danger" : item.kind === "plan" ? "pill-teal" : "pill-amber";
  return (
    <li>
      <div className="attn-head">
        <span className={`pill ${tone}`}>{KIND_LABEL[item.kind]}</span>
        {item.repeat ? (
          <span className="pill pill-danger" title="Parked for the same reason more than once in a row">
            Parked {item.repeat.count}× for {item.repeat.code || "the same reason"}
          </span>
        ) : null}
      </div>
      <p className="attn-kicker">
        {item.epicTitle || item.epicId || item.workerId || ""}
        {item.key ? ` · ${item.key}` : ""}
      </p>
      <h3 className="attn-title">{item.title}</h3>
      {item.summary ? <p className="needs-summary">{item.summary}</p> : null}

      {item.kind === "login" && item.workerId ? (
        <ClaudeLoginActions workerId={item.workerId} onDone={onDone} />
      ) : item.scope && item.workstreamId ? (
        <>
          <ScopeRequestNotes scope={item.scope} prRef={item.prRef} />
          {item.scope.heldBecause && !NAMES_FILES.test(item.scope.heldBecause) ? (
            <p className="muted">Auto-scope left this for you: {item.scope.heldBecause}</p>
          ) : null}
          <ScopeEditor
            workstreamId={item.workstreamId}
            current={item.scope.current}
            initial={item.scope.asked}
            locks={item.scope.locks}
            mode="decision"
            onDone={onDone}
          />
          {item.kind === "scope" && item.scope.asked.length ? null : <RowAction item={item} onDone={onDone} />}
        </>
      ) : (
        <RowAction item={item} onDone={onDone} />
      )}

      <p className="muted">
        {item.since ? `Since ${formatWhen(item.since)}` : null}
        {item.since && item.epicId ? " · " : null}
        {epicLink(item)}
      </p>
    </li>
  );
}

export function NeedsYouPage() {
  const { state, reload } = useResource(() => api.getNeedsYou(), []);
  const [kind, setKind] = useState<"all" | NeedsYouItem["kind"]>("all");
  const data: NeedsYouResponse | undefined = state.status === "idle" ? undefined : state.data;
  const items = data?.items ?? [];

  const kinds = useMemo(() => KIND_ORDER.filter((k) => items.some((i) => i.kind === k)), [items]);

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Waiting on you</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/needs-you</span>
        </p>
        <h1>Needs you</h1>
        <p>Everything that is waiting on you, with the action on the row: plans to approve, scope requests, and parked streams.</p>
      </header>

      <section className="panel" aria-labelledby="needs-title">
        <div className="section-head row">
          <h2 id="needs-title">Waiting on you</h2>
          {kinds.length > 1 ? (
            <label className="muted">
              Show{" "}
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as typeof kind)}
                aria-label="Filter by kind"
              >
                <option value="all">all</option>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        <DataState
          state={state}
          onRetry={reload}
          empty={state.status === "success" && items.length === 0}
          emptyMessage="Nothing is waiting on you."
        >
          {(data) => {
            const shown = [...(data.items || [])]
              .filter((i) => kind === "all" || i.kind === kind)
              .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
            return (
              <>
                <p className="muted">
                  {data.count} {data.count === 1 ? "item" : "items"} waiting on you
                </p>
                <ul className="attn-list">
                  {shown.map((item) => (
                    <NeedsYouRow key={item.id} item={item} onDone={() => void reload({ silent: true })} />
                  ))}
                </ul>
              </>
            );
          }}
        </DataState>
      </section>
    </div>
  );
}
