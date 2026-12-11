import { type ReactNode, useState } from "react";
import type { Overall } from "../../core/nightShift.ts";
import { type Route, RouteLink } from "./router.tsx";
import { ThemeDialog } from "./ThemeDialog.tsx";

const NS_DOT: Record<Overall, string> = {
  ok: "Night Shift is healthy",
  deploying: "Night Shift is deploying",
  bad: "Night Shift is down or its last deploy failed",
  unknown: "Night Shift: no checks yet",
};

const Icon = ({ children }: { children: ReactNode }) => (
  <svg className="sidenav-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);

const ICONS: Record<Exclude<Route, "notifications">, ReactNode> = {
  ideas: (
    <Icon>
      <path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z" />
    </Icon>
  ),
  status: (
    <Icon>
      <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
    </Icon>
  ),
  dashboard: (
    <Icon>
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M6 9v12M13 6h3a2 2 0 0 1 2 2v7" />
    </Icon>
  ),
  cluster: (
    <Icon>
      <rect x="3" y="3" width="18" height="7" rx="2" />
      <rect x="3" y="14" width="18" height="7" rx="2" />
      <path d="M7 6.5h.01M7 17.5h.01" />
    </Icon>
  ),
  workers: (
    <Icon>
      <path d="M17.5 19a4.5 4.5 0 1 0-1.4-8.8A6 6 0 0 0 4.5 12.5 3.5 3.5 0 0 0 6 19z" />
    </Icon>
  ),
  "night-shift": (
    <Icon>
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </Icon>
  ),
};

/** The page list, down the left side (a strip under the top bar on narrow screens). */
export function SideNav({ route, nightShift, blocked }: { route: Route; nightShift: Overall | null; blocked: number | null }) {
  const item = (to: Exclude<Route, "notifications">, label: string, extra?: ReactNode, title?: string) => (
    <RouteLink to={to} className={route === to ? "active" : ""} aria-current={route === to ? "page" : undefined} title={title}>
      {ICONS[to]}
      <span className="sidenav-label">{label}</span>
      {extra}
    </RouteLink>
  );
  const [settings, setSettings] = useState(false);
  return (
    <nav className="sidenav" aria-label="Pages">
      {item("ideas", "Ideas")}
      {item(
        "status",
        "Status",
        blocked ? (
          <span className="nav-count warn" aria-label={`${blocked} blocked, waiting on you`}>
            {blocked}
          </span>
        ) : null,
        blocked ? `${blocked} blocked ticket${blocked === 1 ? "" : "s"} waiting on you` : "Linear work with no PR yet",
      )}
      {item("dashboard", "PRs")}
      {item("cluster", "Cluster")}
      {item("workers", "Workers", null, "Cloudflare Workers")}
      {item(
        "night-shift",
        "Night Shift",
        nightShift && <span className={`ns-dot ${nightShift}`} aria-label={NS_DOT[nightShift]} role="img" />,
        nightShift ? NS_DOT[nightShift] : undefined,
      )}
      <button className="sidenav-settings" onClick={() => setSettings(true)} aria-haspopup="dialog" title="Settings: theme">
        <Icon>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
        </Icon>
        <span className="sidenav-label">Settings</span>
      </button>
      {settings && <ThemeDialog onClose={() => setSettings(false)} />}
    </nav>
  );
}
