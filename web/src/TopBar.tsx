import type { Snapshot } from "../../core/types.ts";
import { type Route, RouteLink } from "./router.tsx";
import { BellIcon, FactoryIcon } from "./ui.tsx";

/**
 * Slim app-wide bar: the brand, a warning when the page has lost the Foreman
 * server, and the notifications bell. GitHub controls live on the PRs page
 * (GitHubBar), since nothing else uses them.
 */
export function TopBar({ snapshot, connected, route }: { snapshot: Snapshot | null; connected: boolean; route: Route }) {
  const unread = snapshot?.events.filter((e) => e.isNew).length ?? 0;
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <RouteLink to="dashboard" className="brand">
          <FactoryIcon />
          Foreman
        </RouteLink>

        <div className="topbar-right">
          {!connected && (
            <span className="offline" role="status" title="This page lost its connection to the Foreman server. It reconnects on its own.">
              <span className="dot bad" aria-hidden />
              Offline
            </span>
          )}
          <RouteLink
            to="notifications"
            className={`bell ${route === "notifications" ? "active" : ""}`}
            aria-label={unread ? `Notifications, ${unread} new` : "Notifications"}
            title="Notifications"
          >
            <BellIcon />
            {unread > 0 && <span className="bell-count">{unread > 99 ? "99+" : unread}</span>}
          </RouteLink>
        </div>
      </div>
    </header>
  );
}
