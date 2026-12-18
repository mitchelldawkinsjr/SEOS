import { useState } from "react";
import { api, type Milestone, type MilestoneChange } from "../api/client";

/**
 * Change an epic's milestones: rename, rewrite a checklist, reorder, add, and pick which one
 * gets planned next. Saves to the epic's GitHub issue through the control plane. Milestones
 * that have started keep their checklist and place (the control plane refuses those edits).
 */

type Row = {
  id: string | null; // null = new
  key: string;
  title: string;
  checklist: string; // one line per item; "[x] " marks a checked item
  locked: boolean; // started: checklist and place stay
};

const started = (m: Milestone) => m.status !== "not_started" && m.status !== "draft";
const toChecklist = (bullets: Milestone["bullets"]) =>
  bullets.map((b) => `${b.checked ? "[x] " : ""}${b.text}`).join("\n");
const parseChecklist = (v: string) =>
  v
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^\[(x|X| )\]\s*(.*)$/);
      return m ? { text: m[2], checked: m[1].toLowerCase() === "x" } : { text: l, checked: false };
    });

/** Moves that turn the current order into the target order, one at a time. */
function moveOps(current: string[], target: string[]): MilestoneChange[] {
  const ops: MilestoneChange[] = [];
  const order = [...current];
  target.forEach((id, i) => {
    if (order[i] === id) return;
    ops.push(i === 0 ? { op: "move", id, before: order[0] } : { op: "move", id, after: target[i - 1] });
    order.splice(order.indexOf(id), 1);
    order.splice(i, 0, id);
  });
  return ops;
}

export function MilestoneEditor({
  epicId,
  milestones,
  digest,
  nextPicked,
  onSaved,
  onCancel,
}: {
  epicId: string;
  milestones: Milestone[];
  digest?: string;
  nextPicked?: string | null;
  onSaved: (note: string) => void;
  onCancel: () => void;
}) {
  const [rows, setRows] = useState<Row[]>(() =>
    milestones.map((m) => ({ id: m.id, key: m.id, title: m.title, checklist: toChecklist(m.bullets), locked: started(m) })),
  );
  const [next, setNext] = useState<string>(nextPicked || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(milestones.map((m) => [m.id, m]));

  const update = (key: string, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const shift = (i: number, by: number) =>
    setRows((rs) => {
      const out = [...rs];
      const [r] = out.splice(i, 1);
      out.splice(i + by, 0, r);
      return out;
    });
  const canShift = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= rows.length || !rows[i]?.id || !rows[j]?.id || rows[i].locked) return false;
    // A milestone can drop behind a started one, but not jump ahead of it.
    return by > 0 || !rows[j].locked;
  };

  function changes(): MilestoneChange[] {
    const ops: MilestoneChange[] = [];
    for (const r of rows) {
      if (!r.id) continue;
      const m = byId.get(r.id)!;
      const title = r.title.trim();
      if (!title) throw new Error(`${r.id} needs a title`);
      if (title !== m.title) ops.push({ op: "rename", id: r.id, title });
      if (!r.locked && r.checklist.trim() !== toChecklist(m.bullets).trim()) {
        ops.push({ op: "setBullets", id: r.id, bullets: parseChecklist(r.checklist) });
      }
    }
    const existing = rows.filter((r) => r.id).map((r) => r.id as string);
    ops.push(...moveOps(milestones.map((m) => m.id), existing));
    // New milestones go at the end, in the order shown.
    for (const r of rows.filter((x) => !x.id)) {
      const title = r.title.trim();
      if (!title) throw new Error("A new milestone needs a title");
      ops.push({ op: "add", title, bullets: parseChecklist(r.checklist).map((b) => b.text) });
    }
    return ops;
  }

  async function save() {
    setError(null);
    let ops: MilestoneChange[];
    try {
      ops = changes();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    const nextChanged = (next || null) !== (nextPicked || null);
    if (!ops.length && !nextChanged) {
      onCancel();
      return;
    }
    const body = { changes: ops, ...(nextChanged ? { next: next || null } : {}), expectedDigest: digest };
    setBusy(true);
    try {
      const preview = (await api.editMilestones(epicId, { ...body, dryRun: true })).data;
      const order = preview.after.map((m) => `${m.id} ${m.title}`).join("\n");
      const pick = preview.next ? `\n\nPlan next: ${preview.next}` : "";
      if (!window.confirm(`Save these milestones to the GitHub issue?\n\n${order}${pick}`)) return;
      const saved = (await api.editMilestones(epicId, body)).data;
      onSaved(saved.issueUpdated ? "Milestones saved to the GitHub issue." : "Milestones saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const pickable = milestones.filter((m) => m.status === "not_started");

  return (
    <div className="surface-panel" aria-labelledby="ms-edit-title">
      <h3 id="ms-edit-title">Change milestones</h3>
      <p className="muted">
        Saved to the epic's GitHub issue. Milestones that have started keep their checklist and place; you can still rename them.
        One checklist item per line; start a line with <code>[x]</code> to mark it done.
      </p>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <ol className="plain-list ms-edit-list">
        {rows.map((r, i) => (
          <li key={r.key} className="ms-edit-row">
            <div className="row">
              <span className="mono">{r.id || "new"}</span>
              <label className="visually-hidden" htmlFor={`ms-title-${r.key}`}>
                Title of {r.id || "new milestone"}
              </label>
              <input
                id={`ms-title-${r.key}`}
                className="setting-input"
                style={{ flex: 1 }}
                value={r.title}
                onChange={(e) => update(r.key, { title: e.target.value })}
                disabled={busy}
              />
              <button type="button" className="btn btn-secondary" aria-label={`Move ${r.id} up`} onClick={() => shift(i, -1)} disabled={busy || !canShift(i, -1)}>
                ↑
              </button>
              <button type="button" className="btn btn-secondary" aria-label={`Move ${r.id} down`} onClick={() => shift(i, 1)} disabled={busy || !canShift(i, 1)}>
                ↓
              </button>
              {!r.id ? (
                <button type="button" className="btn btn-secondary" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} disabled={busy}>
                  Remove
                </button>
              ) : null}
            </div>
            <label className="visually-hidden" htmlFor={`ms-list-${r.key}`}>
              Checklist of {r.id || "new milestone"}
            </label>
            <textarea
              id={`ms-list-${r.key}`}
              className="mono"
              rows={Math.max(2, r.checklist.split("\n").length + 1)}
              style={{ width: "100%" }}
              value={r.checklist}
              onChange={(e) => update(r.key, { checklist: e.target.value })}
              disabled={busy || r.locked}
            />
            {r.locked ? <p className="muted">Started, so its checklist and place stay.</p> : null}
          </li>
        ))}
      </ol>
      <div className="hero-actions">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setRows((rs) => [...rs, { id: null, key: `new-${rs.length}-${Date.now()}`, title: "", checklist: "", locked: false }])}
          disabled={busy}
        >
          Add milestone
        </button>
        <label htmlFor="ms-next">Plan next</label>
        <select id="ms-next" className="setting-input" value={next} onChange={(e) => setNext(e.target.value)} disabled={busy}>
          <option value="">First unfinished (default)</option>
          {pickable.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id} {m.title}
            </option>
          ))}
        </select>
      </div>
      <div className="hero-actions">
        <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save milestones"}
        </button>
      </div>
    </div>
  );
}
