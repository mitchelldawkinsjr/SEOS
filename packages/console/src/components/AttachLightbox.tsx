import { useEffect } from "react";
import { AttachStream } from "./AttachStream";

type Props = {
  open: boolean;
  onClose: () => void;
  launchId: string | null;
  title: string;
  subtitle?: string;
  /** Defaults to "Live attach"; use for workstream key / role above the model title. */
  kicker?: string;
};

/** Modal transcript for an active workstream — the same output and changes views as Runtime Attach. */
export function AttachLightbox({
  open,
  onClose,
  launchId,
  title,
  subtitle,
  kicker = "Live attach",
}: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="attach-lightbox"
      role="dialog"
      aria-modal="true"
      aria-labelledby="attach-lightbox-title"
      onClick={onClose}
    >
      <div
        className="attach-lightbox-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="attach-lightbox-head">
          <div>
            <p className="page-kicker">{kicker}</p>
            <h2 id="attach-lightbox-title" className="mono">
              {title}
            </h2>
            {subtitle ? <p className="muted attach-lightbox-sub">{subtitle}</p> : null}
          </div>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </header>
        <AttachStream
          launchId={launchId}
          className="attach-stream-lightbox"
          defaultFullView
          emptyHint={
            launchId
              ? "Waiting for the session to speak or call a tool…"
              : "No remote launch tee for this workstream yet."
          }
        />
      </div>
    </div>
  );
}
