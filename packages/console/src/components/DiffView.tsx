import type { DiffFile } from "../lib/attachDiff";

const SIGN = { add: "+", del: "−", ctx: " " } as const;
/** A file longer than this starts folded in the Changes tab. */
const FOLD_ROWS = 400;

type FileProps = {
  file: DiffFile;
  /** True counts, when the rows were cut and can't be counted. */
  added?: number;
  removed?: number;
  fold?: boolean;
};

/** One file as GitHub shows it in unified view: name, counts, old and new line numbers, red and green lines. */
export function DiffFileBlock({ file, added = file.added, removed = file.removed, fold = false }: FileProps) {
  return (
    <details className="diff-file" open={!(fold && file.rows.length > FOLD_ROWS)}>
      <summary>
        <span className="diff-path">
          {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ` : ""}
          {file.path || "Changes"}
        </span>
        {file.status !== "modified" ? <span className="diff-status">{file.status}</span> : null}
        <DiffCounts added={added} removed={removed} />
      </summary>
      <div className="diff-rows">
        {file.rows.map((row, i) =>
          row.kind === "hunk" || row.kind === "note" ? (
            <div key={i} className={`diff-row diff-${row.kind}`}>
              {row.text}
            </div>
          ) : (
            <div key={i} className={`diff-row diff-${row.kind}`}>
              <span className="diff-no">{row.oldNo}</span>
              <span className="diff-no">{row.newNo}</span>
              <span className="diff-sign">{SIGN[row.kind]}</span>
              <span className="diff-code">{row.text}</span>
            </div>
          ),
        )}
      </div>
    </details>
  );
}

export function DiffCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="diff-counts">
      <span className="diff-plus">+{added}</span> <span className="diff-minus">−{removed}</span>
    </span>
  );
}
