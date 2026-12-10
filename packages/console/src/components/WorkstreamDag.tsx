import type { EpicDependency, Workstream } from "../api/types";
import { workstreamStateLabel } from "../lib/schedulerTick";

type Props = {
  workstreams: Workstream[];
  dependencies?: EpicDependency[];
  /** Any node opens its session (live while running, the last run otherwise). */
  onSelect?: (ws: Workstream) => void;
};

/**
 * Layered DAG for epic workstreams (SVG, no chart lib). Columns are dependency
 * depth: streams that don't depend on each other share a column and stack,
 * so work that runs in parallel looks parallel instead of a single A → B → C line.
 */
export function WorkstreamDag({ workstreams, dependencies = [], onSelect }: Props) {
  if (!workstreams.length) {
    return <p className="muted">No workstreams to map.</p>;
  }

  const order = topologicalOrder(workstreams, dependencies);
  // A wide layer (e.g. 32 parallel streams) wraps into side-by-side columns instead of one tall stack.
  const layers = layerColumns(order, dependencies);
  const columns = layers.flatMap((layer) => chunk(flowOrder(layer, dependencies), MAX_ROWS));
  const captions = new Map<number, number>();
  layers.reduce((c, layer) => {
    if (layer.length > 1) captions.set(c, layer.length);
    return c + Math.ceil(layer.length / MAX_ROWS);
  }, 0);
  const maxRows = Math.max(...columns.map((c) => c.length));
  const nodeW = 140;
  const nodeH = 64;
  const gap = 44;
  const rowGap = 14;
  const padX = 16;
  const padTop = 26; // room for the "N parallel" caption
  const padBottom = 8;
  const width = padX * 2 + columns.length * nodeW + Math.max(0, columns.length - 1) * gap;
  const height = padTop + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap + padBottom;

  const positions = new Map<string, { x: number; y: number }>();
  columns.forEach((col, c) => {
    // Center shorter columns vertically against the tallest one.
    const colH = col.length * nodeH + (col.length - 1) * rowGap;
    const top = padTop + (maxRows * nodeH + (maxRows - 1) * rowGap - colH) / 2;
    col.forEach((w, r) => {
      positions.set(w.id, {
        x: padX + c * (nodeW + gap) + nodeW / 2,
        y: top + r * (nodeH + rowGap) + nodeH / 2,
      });
    });
  });

  const edges = dependencies
    .map((d) => {
      const a = positions.get(d.from);
      const b = positions.get(d.to);
      if (!a || !b) return null;
      return { from: a, to: b, id: `${d.from}->${d.to}` };
    })
    .filter(Boolean) as Array<{
    from: { x: number; y: number };
    to: { x: number; y: number };
    id: string;
  }>;

  return (
    <div className="dag-wrap" role="img" aria-label="Workstream dependency map">
      {/* Natural size: shrinks to fit narrow screens, never scales up past it. */}
      <svg className="dag-svg" viewBox={`0 0 ${width} ${height}`} width={width}>
        {edges.map((e) => {
          const x1 = e.from.x + nodeW / 2 - 8;
          const x2 = e.to.x - nodeW / 2 + 8;
          const mid = (x1 + x2) / 2;
          return (
            <path
              key={e.id}
              className="dag-edge"
              d={`M ${x1} ${e.from.y} C ${mid} ${e.from.y}, ${mid} ${e.to.y}, ${x2} ${e.to.y}`}
              fill="none"
              markerEnd="url(#dag-arrow)"
            />
          );
        })}
        <defs>
          <marker
            id="dag-arrow"
            markerWidth="8"
            markerHeight="8"
            refX="6"
            refY="3"
            orient="auto"
          >
            <path d="M0,0 L6,3 L0,6 Z" className="dag-arrowhead" />
          </marker>
        </defs>
        {[...captions].map(([c, n]) => (
          <text
            key={`cap-${c}`}
            className="dag-caption"
            x={padX + c * (nodeW + gap) + nodeW / 2}
            y={16}
            textAnchor="middle"
          >
            {n} parallel
          </text>
        ))}
        {order.map((w) => {
          const p = positions.get(w.id)!;
          const status = String(w.status || "").toLowerCase();
          const model = w.checkpoint?.model?.split("/").pop();
          const holder = w.lease?.holder || w.session?.agentId;
          const active = ["running", "leased", "validating"].includes(status);
          return (
            <g
              key={w.id}
              transform={`translate(${p.x - nodeW / 2}, ${p.y - nodeH / 2})`}
              className={onSelect ? "dag-node-hit" : undefined}
              role={onSelect ? "button" : undefined}
              tabIndex={onSelect ? 0 : undefined}
              aria-label={onSelect ? `Open session for ${w.key || w.id}` : undefined}
              onClick={onSelect ? () => onSelect(w) : undefined}
              onKeyDown={
                onSelect
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelect(w);
                      }
                    }
                  : undefined
              }
            >
              <rect
                className={`dag-node ${active ? "dag-node-active" : ""}`}
                width={nodeW}
                height={nodeH}
                rx={6}
              />
              <text className="dag-key" x={12} y={20}>
                {w.key || "?"}
              </text>
              <text className="dag-state" x={12} y={37}>
                {workstreamStateLabel(status)}
              </text>
              {model ? (
                <text className="dag-model" x={12} y={53}>
                  {model.length > 20 ? `${model.slice(0, 19)}…` : model}
                </text>
              ) : null}
              <title>{[w.title || w.key || w.id, model, holder].filter(Boolean).join("\n")}</title>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

const MAX_ROWS = 8;

/**
 * In a layer that wraps, keep the flow lines short: streams fed by the previous layer go first
 * (left-most column, next to their incoming lines), streams that feed the next layer go last
 * (right-most column, next to their outgoing lines). Stable within each group (key order).
 */
export function flowOrder(layer: Workstream[], deps: EpicDependency[]): Workstream[] {
  if (layer.length <= MAX_ROWS) return layer;
  const hasIn = new Set(deps.map((d) => d.to));
  const hasOut = new Set(deps.map((d) => d.from));
  const rank = (w: Workstream) => (hasOut.has(w.id) ? 2 : hasIn.has(w.id) ? 0 : 1);
  return [...layer].sort((a, b) => rank(a) - rank(b));
}

/** Split a layer into columns of at most `size` nodes. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Group topologically ordered streams into columns by longest dependency path from a root. */
export function layerColumns(order: Workstream[], deps: EpicDependency[]): Workstream[][] {
  const depth = new Map<string, number>();
  const parents = new Map<string, string[]>();
  for (const d of deps) {
    if (!parents.has(d.to)) parents.set(d.to, []);
    parents.get(d.to)!.push(d.from);
  }
  for (const w of order) {
    const ps = (parents.get(w.id) || []).filter((id) => depth.has(id));
    depth.set(w.id, ps.length ? Math.max(...ps.map((id) => depth.get(id)!)) + 1 : 0);
  }
  const columns: Workstream[][] = [];
  for (const w of order) {
    const c = depth.get(w.id) || 0;
    (columns[c] ||= []).push(w);
  }
  return columns
    .filter(Boolean)
    .map((col) => col.sort((a, b) => String(a.key).localeCompare(String(b.key))));
}

function topologicalOrder(workstreams: Workstream[], deps: EpicDependency[]) {
  const ids = new Set(workstreams.map((w) => w.id));
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const w of workstreams) {
    indeg.set(w.id, 0);
    adj.set(w.id, []);
  }
  for (const d of deps) {
    if (!ids.has(d.from) || !ids.has(d.to)) continue;
    adj.get(d.from)!.push(d.to);
    indeg.set(d.to, (indeg.get(d.to) || 0) + 1);
  }
  const q = workstreams
    .filter((w) => (indeg.get(w.id) || 0) === 0)
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
  const out: Workstream[] = [];
  const seen = new Set<string>();
  while (q.length) {
    const n = q.shift()!;
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
    for (const m of adj.get(n.id) || []) {
      indeg.set(m, (indeg.get(m) || 0) - 1);
      if ((indeg.get(m) || 0) === 0) {
        const ws = workstreams.find((w) => w.id === m);
        if (ws) q.push(ws);
      }
    }
  }
  for (const w of workstreams) {
    if (!seen.has(w.id)) out.push(w);
  }
  return out;
}
