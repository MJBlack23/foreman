import { type CSSProperties, Fragment, useEffect, useState } from "react";
import { formatAgo } from "../../core/pr.ts";
import { buildBoard, isBlockedState, NIGHT_SHIFT_LABEL, type QueueItem, type QueueState, sendDisabledReason, withNightShift } from "../../core/queue.ts";
import { Toasts, useToasts } from "./ClusterActions.tsx";
import { RouteLink } from "./router.tsx";
import { Ext, shortDate } from "./ui.tsx";

type Via = "all" | "assigned" | "project";

const PRIORITY: Record<number, { text: string; tone: string }> = {
  1: { text: "Urgent", tone: "bad" },
  2: { text: "High", tone: "warn" },
  3: { text: "Medium", tone: "grey" },
  4: { text: "Low", tone: "grey" },
};

/** /queue: Linear issues assigned to me (or in projects I lead) that don't have an open PR yet. */
export function QueuePage({ state, connected, now }: { state: QueueState | null; connected: boolean; now: number }) {
  const toasts = useToasts();
  const [refreshing, setRefreshing] = useState(false);
  const [via, setVia] = useState<Via>("all");
  const collapsed = useCollapsed();
  const [sending, setSending] = useState<Set<string>>(new Set());

  // Same count as the nav pill: blocked tickets waiting on me.
  const blocked = state?.blocked.length ?? 0;
  useEffect(() => {
    document.title = blocked ? `(${blocked}) Queue · Foreman` : "Queue · Foreman";
  }, [blocked]);

  if (!state) return <p className="muted">{connected ? "Loading…" : "Connecting to the Foreman server…"}</p>;

  if (!state.configured) {
    return (
      <div className="queue">
        <h1 className="ns-title">Queue</h1>
        <div className="banner warn">
          The server is missing <code>LINEAR_API_KEY</code>. Add a read-only personal Linear key to Doppler project <code>foreman</code> and restart Foreman.
        </div>
      </div>
    );
  }

  const refresh = async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/queue/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.statusText);
    } catch (e) {
      toasts.push(`Refresh failed: ${(e as Error).message}`, "bad");
    } finally {
      setRefreshing(false);
    }
  };

  const copy = async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toasts.push(done);
    } catch {
      toasts.push("Couldn’t copy to the clipboard.", "bad");
    }
  };

  const sendToNightShift = async (i: QueueItem) => {
    setSending((s) => new Set(s).add(i.id));
    try {
      const res = await fetch(`/api/queue/${encodeURIComponent(i.id)}/night-shift`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const body = (await res.json().catch(() => null)) as { result?: string; movedTo?: string; error?: string } | null;
      if (!res.ok) throw new Error(body?.error ?? res.statusText);
      if (body?.result === "sent")
        toasts.push(`Sent ${i.id} to night-shift: assigned to you${body.movedTo ? `, moved to ${body.movedTo}` : ""} and labelled. It picks it up on the next tick.`);
      else if (body?.result === "already") toasts.push(`${i.id} already has ${NIGHT_SHIFT_LABEL}.`);
      else if (body?.result === "busy") toasts.push(`${i.id} is already being sent.`);
    } catch (e) {
      toasts.push(`Couldn’t send ${i.id}: ${(e as Error).message}`, "bad");
    } finally {
      setSending((s) => {
        const next = new Set(s);
        next.delete(i.id);
        return next;
      });
    }
  };

  const hasProject = state.items.some((i) => i.via === "project");
  const shown = state.items.filter((i) => via === "all" || i.via === via);
  const busy = refreshing || state.polling;
  const board = buildBoard(shown);

  return (
    <div className="queue">
      <div className="cluster-head">
        <h1 className="ns-title">Queue</h1>
        <span className="pill grey">{shown.filter((i) => !i.openPr).length} without a PR</span>
        <span className="muted small">
          {state.polledAt ? `Linear checked ${formatAgo(state.polledAt, now)}` : "Checking Linear…"}
          {state.withPr > 0 && (
            <>
              {" · "}
              <RouteLink to="dashboard">
                {state.withPr} with an open PR {state.withPr === 1 ? "is" : "are"} on the PRs tab
              </RouteLink>
            </>
          )}
        </span>
        <div className="ns-actions">
          <button className="button" onClick={refresh} disabled={busy}>
            {busy ? "Checking…" : "Refresh"}
          </button>
        </div>
      </div>

      {state.error && <div className="banner">Linear poll failed: {state.error}</div>}

      {hasProject && (
        <div className="queue-filter" role="group" aria-label="Show">
          {(
            [
              ["all", "All"],
              ["assigned", "Assigned to me"],
              ["project", "Projects I lead"],
            ] as [Via, string][]
          ).map(([v, label]) => (
            <button key={v} className={`tag ${via === v ? "active" : ""}`} onClick={() => setVia(v)} aria-pressed={via === v}>
              {label}
            </button>
          ))}
        </div>
      )}

      {state.polledAt && shown.length === 0 && (
        <div className="cluster-card empty-state">
          <h2>Nothing queued</h2>
          <p className="muted">Every started or to-do issue of yours has an open PR.</p>
        </div>
      )}

      {board.lanes.length > 0 && (
        <div className="kanban" style={{ "--cols": board.columns.length } as CSSProperties}>
          {board.columns.map((c) => (
            <div key={c.name} className="kanban-col-head" role="columnheader">
              <span className="queue-state-dot" style={{ background: c.color }} aria-hidden />
              {c.name}
              <span className="muted small">{board.lanes.reduce((n, l) => n + l.cells[board.columns.indexOf(c)]!.length, 0)}</span>
            </div>
          ))}
          {board.lanes.map((lane) => {
            const key = `lane:${lane.project?.url ?? "none"}`;
            const folded = collapsed.has(key);
            return (
              <Fragment key={key}>
                <div className="kanban-lane-head">
                  <button
                    className={`queue-fold ${folded ? "collapsed" : ""}`}
                    onClick={() => collapsed.toggle(key)}
                    aria-expanded={!folded}
                    aria-label={`${folded ? "Show" : "Hide"} ${lane.project?.name ?? "issues with no project"}`}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                  <ProjectIcon />
                  {lane.project ? <Ext href={lane.project.url}>{lane.project.name}</Ext> : <span>No project</span>}
                  <span className="muted small">{lane.count}</span>
                  {lane.project?.status && <span className="pill grey">{lane.project.status.name}</span>}
                </div>
                {!folded &&
                  lane.cells.map((cell, n) => (
                    <ul key={board.columns[n]!.name} className="kanban-cell" aria-label={`${lane.project?.name ?? "No project"}, ${board.columns[n]!.name}`}>
                      {cell.map((i) => (
                        <QueueCard
                          key={i.id}
                          item={i}
                          now={now}
                          sending={sending.has(i.id)}
                          onCopyBranch={(b) => copy(b, `Copied ${b}`)}
                          onSend={() => sendToNightShift(i)}
                        />
                      ))}
                    </ul>
                  ))}
              </Fragment>
            );
          })}
        </div>
      )}
      <Toasts items={toasts.items} onDismiss={toasts.dismiss} />
    </div>
  );
}

const COLLAPSED_KEY = "foreman.queue.collapsed";

/** Which swim lanes are folded ("lane:<project url>"). Kept in this browser only. */
function useCollapsed() {
  const [set, setSet] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (key: string) =>
    setSet((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // Private window or blocked storage: folding still works until reload.
      }
      return next;
    });
  return { has: (key: string) => set.has(key), toggle };
}

function CopyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function PlaneIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 2 11 13M22 2l-7 20-4-9-9-4z" />
    </svg>
  );
}

function ProjectIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function QueueCard({
  item: i,
  now,
  sending,
  onCopyBranch,
  onSend,
}: {
  item: QueueItem;
  now: number;
  sending: boolean;
  onCopyBranch: (b: string) => void;
  onSend: () => void;
}) {
  const working = withNightShift(i);
  // Labelled but not In Progress: night-shift hasn't picked it up, so it can be sent again.
  const waiting = !working && i.labels.includes(NIGHT_SHIFT_LABEL);
  const sendOff = sendDisabledReason(i.state);
  const prio = PRIORITY[i.priority];
  const branch = i.branch?.name ?? i.branchName;
  const overdue = i.dueDate && Date.parse(i.dueDate) < now;
  return (
    <li className={`kanban-card ${i.stale ? "stale" : ""} ${i.branch ? "pushed" : ""} ${isBlockedState(i.state) ? "blocked" : ""}`}>
      <div className="kanban-card-top">
        <Ext href={i.url} className="queue-id">
          {i.id}
        </Ext>
        {prio && <span className={`pill ${prio.tone}`}>{prio.text}</span>}
        {i.stale && <span className="pill warn" title="Started a while ago with no branch or PR">Stale</span>}
        {i.estimate != null && <span className="muted small">{i.estimate} pt</span>}
      </div>
      <Ext href={i.url} className="kanban-title">
        {i.title}
      </Ext>
      {i.parent && (
        <Ext href={i.parent.url} className="kanban-parent small" title={i.parent.title}>
          ↳ {i.parent.id} {i.parent.title}
        </Ext>
      )}
      {i.blockedBy.length > 0 && (
        <div className="kanban-blockers small">
          <span className="kanban-blockers-label">Blocked by</span>
          {i.blockedBy.map((b) => (
            <Ext key={b.id} href={b.url} className="kanban-blocker" title={`${b.id} ${b.title}${b.state ? ` (${b.state})` : ""}`}>
              <span className="kanban-blocker-id">{b.id}</span> <span className="kanban-blocker-title">{b.title}</span>
              {b.state && <span className="muted"> · {b.state}</span>}
            </Ext>
          ))}
        </div>
      )}
      <div className="queue-meta small">
        <span className="muted">{i.startedAt ? `started ${formatAgo(i.startedAt, now)}` : `created ${formatAgo(i.createdAt, now)}`}</span>
        {i.dueDate && <span className={overdue ? "fail-text" : "muted"}>due {shortDate(i.dueDate)}</span>}
        {i.via === "project" && <span className="pill info">{i.assignee ? i.assignee.name : "Unassigned"}</span>}
        {i.donePrs.length > 0 && (
          <span className="muted" title={i.donePrs.map((p) => `#${p.number ?? "?"} ${p.status}`).join(", ")}>
            {i.donePrs.length} earlier PR{i.donePrs.length > 1 ? "s" : ""} {i.donePrs.every((p) => p.status === "merged") ? "merged" : "closed"}
          </span>
        )}
      </div>
      {i.openPr && (
        <span className="small">
          {i.openPr.url ? <Ext href={i.openPr.url}>PR #{i.openPr.number}</Ext> : "Has an open PR"}
        </span>
      )}
      {i.branch && !i.openPr && (
        <Ext href={i.branch.url} className="queue-branch small" title="Branch pushed, no PR yet">
          <code>{i.branch.name}</code>
          {i.branch.committedAt && <span className="muted"> · pushed {formatAgo(i.branch.committedAt, now)}</span>}
        </Ext>
      )}
      <div className="kanban-actions">
        {branch && (
          <button className="icon-btn" onClick={() => onCopyBranch(branch)} title={`Copy branch name: ${branch}`} aria-label={`Copy branch name ${branch}`}>
            <CopyIcon />
          </button>
        )}
        {i.openPr ? null : working ? (
          <span className="ns-ready" title={`In Progress with the ${NIGHT_SHIFT_LABEL} label in Linear`}>
            <PlaneIcon /> With Night-Shift
          </span>
        ) : (
          <button
            className="button ns-send small-btn"
            onClick={onSend}
            disabled={sending || !!sendOff}
            title={
              sendOff
                ? `${sendOff}: sending to night-shift is off for To Do and In Progress tickets`
                : waiting
                ? `Has the ${NIGHT_SHIFT_LABEL} label but isn't In Progress: assign it to you and move it to To Do again so night-shift picks it up`
                : /block/i.test(i.state.name)
                ? `Move it to To Do and add the ${NIGHT_SHIFT_LABEL} label in Linear so night-shift picks it up`
                : `Add the ${NIGHT_SHIFT_LABEL} label in Linear so night-shift picks it up`
            }
          >
            <PlaneIcon />
            {sending ? "Sending…" : waiting ? "Re-send to Night-Shift" : "Send to Night-Shift"}
          </button>
        )}
      </div>
    </li>
  );
}
