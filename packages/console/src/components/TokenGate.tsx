import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { hasApiToken, setApiToken } from "../api/client";

/** Asks for the control-plane token once per browser; asks again after a 401. */
export function TokenGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(hasApiToken());
  const [value, setValue] = useState("");

  useEffect(() => {
    const onUnauthorized = () => setReady(hasApiToken());
    window.addEventListener("seos:unauthorized", onUnauthorized);
    return () => window.removeEventListener("seos:unauthorized", onUnauthorized);
  }, []);

  if (ready) return <>{children}</>;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    setApiToken(value);
    setReady(true);
  };

  return (
    <main className="page" style={{ maxWidth: 420, margin: "15vh auto" }}>
      <h1>SEOS</h1>
      <form onSubmit={submit}>
        <label htmlFor="seos-token">Control-plane token</label>
        <input
          id="seos-token"
          type="password"
          autoComplete="current-password"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          style={{ display: "block", width: "100%", margin: "8px 0 12px" }}
        />
        <button type="submit" className="btn btn-primary">
          Sign in
        </button>
        <p className="muted">Stored in this browser only. Find it as CONTROL_PLANE_TOKEN in ~/.seos/worker.env.</p>
      </form>
    </main>
  );
}
