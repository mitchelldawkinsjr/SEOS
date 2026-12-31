import type { ScopeRequest } from "../api/client";

function Paths({ paths }: { paths: string[] }) {
  return (
    <>
      {paths.map((p) => (
        <code key={p} className="scope-path">
          {p}
        </code>
      ))}
    </>
  );
}

/** What a parked stream asks to change: the files, which of them came up earlier, and what to do when none is named. */
export function ScopeRequestNotes({ scope, prRef }: { scope: ScopeRequest; prRef?: string | null }) {
  const earlier = scope.earlier ?? [];
  const allowed = scope.alreadyAllowed ?? [];
  return (
    <>
      {scope.asked.length ? (
        <p className="scope-current">
          <strong>Needs your OK: </strong>
          <Paths paths={scope.asked} />
        </p>
      ) : allowed.length ? (
        <p>Every named file is already allowed. Check for any unnamed files before explicitly approving an in-scope {scope.parkedBy === "review" ? "fix round" : "resume"}.</p>
      ) : (
        <p>
          SEOS found no file name in this request. Read{" "}
          {prRef ? (
            <a href={prRef} target="_blank" rel="noreferrer">
              the latest review
            </a>
          ) : (
            "the latest review"
          )}{" "}
          and type the files it needs.
        </p>
      )}
      {earlier.length ? (
        <p className="scope-current muted">
          Asked for earlier and still not allowed: <Paths paths={earlier} />
        </p>
      ) : null}
      {allowed.length ? (
        <p className="scope-current muted">
          Already allowed: <Paths paths={allowed} />
        </p>
      ) : null}
    </>
  );
}
