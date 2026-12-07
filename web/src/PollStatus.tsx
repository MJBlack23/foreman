import { useState } from "react";
import { pollProgress } from "../../core/poll.ts";
import type { RateBucket, Snapshot } from "../../core/types.ts";
import { useNow } from "./hooks.ts";
import { hhmm } from "./ui.tsx";

/** GraphQL is shared with gh, GitLens and every other tool signed in as me; Foreman only uses it for branch lookups. */
const BUCKETS: [RateBucket, string][] = [
  ["core", "REST"],
  ["search", "Search"],
  ["graphql", "GraphQL (shared)"],
];

/**
 * One line in the top bar: a bar that fills toward the next PR fetch, then a
 * refresh button. Hovering or focusing the bar shows API budget and poll times.
 */
export function PollStatus({ snapshot, connected }: { snapshot: Snapshot | null; connected: boolean }) {
  const now = useNow(1000);
  const [requested, setRequested] = useState(false);
  const busy = requested || !!snapshot?.polling;
  const progress = busy ? 1 : pollProgress(snapshot?.prPolledAt ?? null, snapshot?.nextPrPollAt ?? null, now);
  const secsLeft = snapshot?.nextPrPollAt ? Math.max(0, Math.round((Date.parse(snapshot.nextPrPollAt) - now) / 1000)) : null;
  const limits = snapshot?.rateLimits ?? {};

  const refresh = async () => {
    if (busy || !connected) return;
    setRequested(true);
    try {
      await fetch("/api/refresh", { method: "POST" });
    } finally {
      setRequested(false);
    }
  };

  const paused = !busy && !!snapshot?.paused;
  const state = !connected ? "offline" : snapshot?.lastError ? "error" : busy ? "polling" : paused ? "paused" : "idle";

  return (
    <div className={`poll ${state}`}>
      {snapshot && <GitHubSwitch snapshot={snapshot} connected={connected} />}
      <span className="poll-anchor">
        <div
          className="poll-bar"
          tabIndex={0}
          aria-describedby="poll-tip"
          role="progressbar"
          aria-label="Time until the next PR refresh"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          aria-valuetext={busy ? "Refreshing" : paused ? "Paused while no Foreman page is focused" : secsLeft != null ? `${secsLeft} seconds until refresh` : "Waiting for first poll"}
        >
          <div className="poll-fill" style={{ transform: `scaleX(${progress})` }} />
        </div>
        <span className="poll-tip" id="poll-tip" role="tooltip">
          {!connected && <span className="poll-tip-row bad">Disconnected from the dashboard server</span>}
          {snapshot?.lastError && <span className="poll-tip-row bad">GitHub poll failed: {snapshot.lastError}</span>}
          {BUCKETS.some(([b]) => limits[b]) ? (
            BUCKETS.map(([b, label]) => {
              const rl = limits[b];
              if (!rl) return null;
              const low = rl.remaining < rl.limit * 0.1;
              return (
                <span key={b} className={`poll-tip-row ${low ? "bad" : ""}`}>
                  {label} {rl.remaining.toLocaleString()}/{rl.limit.toLocaleString()} left · resets {hhmm(rl.resetAt)}
                </span>
              );
            })
          ) : (
            <span className="poll-tip-row">API budget not known yet</span>
          )}
          {paused && <span className="poll-tip-row">Paused: GitHub is polled only while a Foreman page is focused</span>}
          <span className="poll-tip-row dim">
            {busy
              ? "Refreshing now…"
              : snapshot?.prPolledAt
                ? `PRs ${hhmm(snapshot.prPolledAt)}${secsLeft != null ? ` · next in ${secsLeft}s` : ""}`
                : "Waiting for the first poll"}
          </span>
        </span>
      </span>
      <button
        type="button"
        className={`poll-refresh ${busy ? "spinning" : ""}`}
        onClick={refresh}
        disabled={!connected || snapshot?.github.on === false}
        aria-label={busy ? "Refreshing PRs" : "Refresh PRs now"}
      >
        <RefreshIcon />
      </button>
    </div>
  );
}

/**
 * The GitHub light and kill switch. Green: polling GitHub normally. Red:
 * switched off, paused by a GitHub rate limit, or the last poll failed.
 * Clicking switches GitHub polling off or back on (saved on the server).
 */
function GitHubSwitch({ snapshot, connected }: { snapshot: Snapshot; connected: boolean }) {
  const [saving, setSaving] = useState(false);
  const { on, cooldownUntil } = snapshot.github;
  const healthy = connected && on && !cooldownUntil && !snapshot.lastError;
  const label = !on ? "GitHub off" : cooldownUntil ? `Rate-limited until ${hhmm(cooldownUntil)}` : snapshot.lastError ? "GitHub failing" : "GitHub on";
  const detail = !on
    ? "GitHub polling is switched off: Foreman makes no GitHub calls. Click to switch it back on."
    : `${cooldownUntil ? "GitHub asked Foreman to slow down, so no GitHub calls until then. " : snapshot.lastError ? `Last poll failed: ${snapshot.lastError}. ` : snapshot.paused ? "On, but paused while no Foreman page is focused. " : "Polling GitHub. "}Click to switch GitHub polling off.`;

  const toggle = async () => {
    setSaving(true);
    try {
      await fetch("/api/github", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: !on }) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <button
      type="button"
      className={`gh-switch ${healthy ? "ok" : "bad"}`}
      onClick={toggle}
      disabled={saving || !connected}
      role="switch"
      aria-checked={on}
      aria-label={`GitHub polling: ${label}. ${detail}`}
      title={detail}
    >
      <span className={`dot ${healthy ? "ok" : "bad"}`} aria-hidden />
      <span className="gh-switch-label">{label}</span>
    </button>
  );
}

function RefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}
