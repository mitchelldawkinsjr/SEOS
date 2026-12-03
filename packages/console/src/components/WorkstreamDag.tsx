import type { EpicDependency, Workstream } from "../api/types";
import {
  workstreamStateLabel,
  workstreamStatePill,
} from "../lib/schedulerTick";

type Props = {
  workstreams: Workstream[];
  dependencies?: EpicDependency[];
};

/** Compact horizontal DAG for epic workstreams (SVG, no chart lib). */
export function WorkstreamDag({ workstreams, dependencies = [] }: Props) {
  if (!workstreams.length) {
    return <p className="muted">No workstreams to map.</p>;
  }

  const order = topologicalOrder(workstreams, dependencies);
  const n = order.length;
  const nodeW = 112;
  const gap = 36;
  const padX = 16;
  const width = padX * 2 + n * nodeW + Math.max(0, n - 1) * gap;
  const height = 118;
  const cy = 52;

  const positions = new Map<string, { x: number; y: number }>();
  order.forEach((w, i) => {
    positions.set(w.id, { x: padX + i * (nodeW + gap) + nodeW / 2, y: cy });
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
      <svg className="dag-svg" viewBox={`0 0 ${width} ${height}`} width="100%">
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
        {order.map((w) => {
          const p = positions.get(w.id)!;
          const status = String(w.status || "").toLowerCase();
          const model = w.checkpoint?.model?.split("/").pop();
          const active = ["running", "leased", "validating"].includes(status);
          return (
            <g key={w.id} transform={`translate(${p.x - nodeW / 2}, ${p.y - 28})`}>
              <rect
                className={`dag-node ${active ? "dag-node-active" : ""}`}
                width={nodeW}
                height={56}
                rx={6}
              />
              <text className="dag-key" x={12} y={20}>
                {w.key || "?"}
              </text>
              <text className="dag-state" x={12} y={38}>
                {workstreamStateLabel(status)}
              </text>
              {model ? (
                <title>{`${w.title || w.key}\n${model}`}</title>
              ) : (
                <title>{w.title || w.key || w.id}</title>
              )}
            </g>
          );
        })}
      </svg>
      <ul className="dag-legend">
        {order.map((w) => {
          const status = String(w.status || "").toLowerCase();
          const model = w.checkpoint?.model?.split("/").pop();
          const holder = w.lease?.holder || w.session?.agentId;
          return (
            <li key={w.id}>
              <span className="mono ws-key">{w.key}</span>
              <span className={workstreamStatePill(status)}>
                {workstreamStateLabel(status)}
              </span>
              {model || holder ? (
                <span className="muted">
                  {model || ""}
                  {model && holder ? " · " : ""}
                  {holder || ""}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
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
