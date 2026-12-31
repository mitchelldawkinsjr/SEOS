import { useEffect } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { api, getApiConfig } from "../api/client";
import { useResource } from "../hooks/useResource";
import { WorkerStrip } from "./WorkerStrip";
import { describeRuntimePosture } from "../lib/format";

type NavItem = {
  to: string;
  label: string;
  icon: string;
  end?: boolean;
  badge?: boolean;
  /** Five tabs fit on a phone: the rest show from tablet width up, where "More" is not needed. */
  only?: "wide" | "phone";
};

/** The one menu: a bar fixed to the bottom of every page, at every screen size. */
const nav: NavItem[] = [
  { to: "/", label: "Status", end: true, icon: "dashboard" },
  { to: "/epics", label: "Epics", icon: "folder_managed" },
  { to: "/economics", label: "Economics", icon: "payments" },
  { to: "/context", label: "Context", icon: "hub", only: "wide" },
  { to: "/needs-you", label: "Needs you", icon: "notifications_active", badge: true },
  { to: "/runtime", label: "Runtime", icon: "memory", only: "wide" },
  { to: "/inbox", label: "Inbox", icon: "inbox", only: "wide" },
  { to: "/integrations/plane", label: "Plane", icon: "sync_alt", only: "wide" },
  { to: "/settings", label: "Settings", icon: "settings", only: "wide" },
  { to: "/runtime", label: "More", icon: "more_horiz", only: "phone" },
];

/** Polls the Needs you count so the tab badge stays current. */
function useNeedsYouCount(): number | null {
  const { state, reload } = useResource(() => api.getNeedsYou(), []);
  useEffect(() => {
    const t = window.setInterval(() => void reload({ silent: true }), 60_000);
    return () => window.clearInterval(t);
  }, [reload]);
  return state.status === "success" ? state.data.count : null;
}

function NavBadge({ count }: { count: number | null }) {
  if (!count) return null;
  return (
    <span className="nav-badge" aria-label={`${count} waiting`}>
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function Shell() {
  const { apiUrl, token } = getApiConfig();
  const needsCount = useNeedsYouCount();
  const { state } = useResource(() => api.getCapabilities(), []);
  const caps = state.status === "success" ? state.data : state.status === "error" ? state.data : undefined;
  const posture = caps
    ? describeRuntimePosture(caps)
    : {
        mock: true,
        label: "Connecting…",
        detail: "Waiting for control-plane capabilities.",
        spendChip: "SPEND: UNKNOWN",
        warning: true,
      };
  const host = apiUrl.replace(/^https?:\/\//, "");
  const modeShort = posture.mock
    ? "mock"
    : (caps?.mode || "live").replace(/\s+/g, " ").trim();
  const spendShort = posture.warning
    ? posture.spendChip
    : posture.spendChip.includes("LIVE")
      ? "subs live · bedrock off"
      : "subs partial · bedrock off";

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <header className="topbar">
        <div className="topbar-inner">
          <NavLink to="/" className="brand" aria-label="SEOS Command Center home">
            <span className="brand-mark" aria-hidden="true">
              <span className="material-symbols-outlined">terminal</span>
            </span>
            <span className="brand-name">SEOS</span>
          </NavLink>

          <div className="status-cluster" role="status" aria-label="Runtime and spend posture">
            <p className="api-chip" title={`Control plane ${apiUrl}`}>
              <span className="dot-live" aria-hidden="true" />
              <span className="mono">{host}</span>
              <span className="sep" aria-hidden="true">
                |
              </span>
              <span className="muted-chip">{token ? "Bearer ••••" : "Bearer missing"}</span>
            </p>
            <span
              className={posture.warning ? "posture-chip warn" : "posture-chip ok"}
              title={posture.detail}
            >
              <span className="material-symbols-outlined" aria-hidden="true">
                {posture.warning ? "warning" : "verified"}
              </span>
              <span className="mono">{modeShort}</span>
            </span>
            <span className="posture-chip spend" title={posture.spendChip}>
              <span className="mono">{spendShort}</span>
            </span>
          </div>
        </div>

        {posture.warning ? (
          <div className="mode-alert" role="alert">
            <div className="mode-alert-inner">
              <span className="material-symbols-outlined" aria-hidden="true">
                warning
              </span>
              <strong>{posture.label}</strong>
              <span>{posture.detail}</span>
            </div>
          </div>
        ) : null}
        {posture.mock ? null : <WorkerStrip />}
      </header>

      <main id="main" className="main" tabIndex={-1}>
        <Outlet />
      </main>

      <nav className="bottom-nav" aria-label="Primary">
        {nav.map((item) => (
          <NavLink
            key={item.label}
            to={item.to}
            end={item.end}
            className={({ isActive }) =>
              [item.only ? `nav-${item.only}` : "", isActive ? "bottom-nav-active" : ""].filter(Boolean).join(" ")
            }
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              {item.icon}
            </span>
            <span>{item.label}</span>
            {item.badge ? <NavBadge count={needsCount} /> : null}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
