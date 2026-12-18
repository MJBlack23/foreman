import { type CSSProperties, Fragment, type ReactNode, useEffect, useState } from "react";
import { formatAgo } from "../../core/pr.ts";
import { buildBoard, groupByInitiative, isBlockedState, type MilestoneInfo, type ProjectBoard, NIGHT_SHIFT_LABEL, type QueueItem, type QueueState, sendDisabledReason, withNightShift } from "../../core/queue.ts";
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

/** /status: Linear issues assigned to me (or in projects I lead) that don't have an open PR yet, one board per project, milestones as swim lanes. */
export function QueuePage({ state, connected, now }: { state: QueueState | null; connected: boolean; now: number }) {
  const toasts = useToasts();
  const [refreshing, setRefreshing] = useState(false);
  const [via, setVia] = useState<Via>("all");
  const collapsed = useCollapsed();
  const [picked, setPicked] = usePicked();
  const [sending, setSending] = useState<Set<string>>(new Set());

  // Same count as the nav pill: blocked tickets waiting on me.
  const blocked = state?.blocked.length ?? 0;
  useEffect(() => {
    document.title = blocked ? `(${blocked}) Status · Foreman` : "Status · Foreman";
  }, [blocked]);

  if (!state) return <p className="muted">{connected ? "Loading…" : "Connecting to the Foreman server…"}</p>;

  if (!state.configured) {
    return (
      <div className="queue">
        <h1 className="ns-title">Status</h1>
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
  const boards = buildBoard(shown);
  // A saved pick that has gone (project finished, or filtered out) falls back to the first project.
  const current = picked !== null && (picked === ALL || boards.some((b) => b.key === picked)) ? picked : (boards[0]?.key ?? ALL);
  const visible = current === ALL ? boards : boards.filter((b) => b.key === current);
  const initiatives = groupByInitiative(boards);
  const anyInitiative = initiatives.some((g) => g.initiative);
  const card = (i: QueueItem) => (
    <QueueCard
      key={i.id}
      item={i}
      now={now}
      sending={sending.has(i.id)}
      onCopyBranch={(b) => copy(b, `Copied ${b}`)}
      onSend={() => sendToNightShift(i)}
    />
  );

  return (
    <div className="queue">
      <div className="cluster-head">
        <h1 className="ns-title">Status</h1>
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

      {boards.length > 0 && (
        <div className="status-layout">
          <nav className="status-picker" aria-label="Projects">
            <div className="status-picker-label">Projects</div>
            <PickButton active={current === ALL} onClick={() => setPicked(ALL)} label="All projects" count={shown.length} blocked={boards.reduce((n, b) => n + b.blocked, 0)} />
            {initiatives.map((g) => (
              <Fragment key={g.initiative?.id ?? "none"}>
                {anyInitiative && (
                  <div className="status-picker-initiative" title={g.initiative?.name ?? "Projects in no initiative"}>
                    {g.initiative?.name ?? "No initiative"}
                  </div>
                )}
                {g.boards.map((b) => (
                  <PickButton
                    key={b.key}
                    active={current === b.key}
                    onClick={() => setPicked(b.key)}
                    label={b.project?.name ?? "No project"}
                    count={b.count}
                    blocked={b.blocked}
                    tone={b.project ? projectTone(b.project.status?.type) : "none"}
                    title={b.project ? `${b.project.kind === "parent" ? "Parent ticket" : "Project"}${b.project.status ? `: ${b.project.status.name}` : ""}` : undefined}
                  />
                ))}
              </Fragment>
            ))}
          </nav>
          <div className="status-boards">
            {groupByInitiative(visible).map((g) => (
              <Fragment key={g.initiative?.id ?? "none"}>
                {anyInitiative && current === ALL && (
                  <h2 className="status-initiative-head">
                    <InitiativeIcon />
                    {g.initiative ? <Ext href={g.initiative.url}>{g.initiative.name}</Ext> : <span className="muted">No initiative</span>}
                  </h2>
                )}
                {g.boards.map((b) => (
                  <ProjectSection key={b.key} board={b} now={now} collapsed={collapsed} card={card} />
                ))}
              </Fragment>
            ))}
          </div>
        </div>
      )}
      <Toasts items={toasts.items} onDismiss={toasts.dismiss} />
    </div>
  );
}

const ALL = "*";
const PICKED_KEY = "foreman.status.project";

/** Linear project status → the dot's colour in the picker. */
const projectTone = (type: string | undefined) =>
  type === "started" ? "info" : type === "paused" ? "warn" : type === "planned" ? "ok" : "grey";

const pct = (p: number | null | undefined) => (p == null ? null : Math.round(p * 100));

function PickButton({ active, onClick, label, count, blocked = 0, tone, title }: { active: boolean; onClick: () => void; label: string; count: number; blocked?: number; tone?: string; title?: string }) {
  const blockedText = `${blocked} blocked, waiting on you`;
  return (
    <button className={`status-pick ${active ? "active" : ""}`} onClick={onClick} aria-pressed={active} title={blocked ? [title, blockedText].filter(Boolean).join(" · ") : title}>
      {tone && <span className={`status-pick-dot ${tone}`} aria-hidden />}
      <span className="status-pick-label">{label}</span>
      {blocked > 0 && (
        <span className="status-pick-blocked" aria-label={blockedText}>
          {blocked} blocked
        </span>
      )}
      <span className="status-pick-count">{count}</span>
    </button>
  );
}

function Progress({ value, className = "" }: { value: number | null; className?: string }) {
  if (value == null) return null;
  return (
    <>
      <span className={`status-bar ${className}`} role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
        <i style={{ width: `${value}%` }} />
      </span>
      <span className="muted small">{value}%</span>
    </>
  );
}

function FoldButton({ folded, onClick, label }: { folded: boolean; onClick: () => void; label: string }) {
  return (
    <button className={`queue-fold ${folded ? "collapsed" : ""}`} onClick={onClick} aria-expanded={!folded} aria-label={`${folded ? "Show" : "Hide"} ${label}`}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  );
}

/** One project: a header with its status and progress, then its board with a swim lane per milestone. */
function ProjectSection({
  board: b,
  now,
  collapsed,
  card,
}: {
  board: ProjectBoard;
  now: number;
  collapsed: ReturnType<typeof useCollapsed>;
  card: (i: QueueItem) => ReactNode;
}) {
  const key = `project:${b.key}`;
  const folded = collapsed.has(key);
  const p = b.project;
  const name = p?.name ?? "No project";
  const onlyLane = b.lanes.length === 1 && !b.lanes[0]!.milestone;
  return (
    <section className={`status-project ${folded ? "folded" : ""}`} aria-label={name}>
      <div className="status-project-head">
        <FoldButton folded={folded} onClick={() => collapsed.toggle(key)} label={name} />
        {p?.kind === "parent" ? <TicketIcon /> : <ProjectIcon />}
        <h2>{p ? <Ext href={p.url}>{p.name}</Ext> : <span className="muted">No project</span>}</h2>
        {p?.kind === "parent" && <span className="muted small">Parent ticket</span>}
        {p?.initiative && <span className="pill grey" title="Initiative">{p.initiative.name}</span>}
        {p?.status && <span className={`pill ${projectTone(p.status.type)}`}>{p.status.name}</span>}
        <span className="muted small">
          {b.count} issue{b.count === 1 ? "" : "s"}
          {p?.lead && ` · Lead: ${p.ledByMe ? "you" : p.lead}`}
          {p?.targetDate && ` · target ${shortDate(p.targetDate)}`}
        </span>
        {p && (
          <span className="status-project-progress">
            <Progress value={pct(p.progress)} />
          </span>
        )}
      </div>
      {!folded && (
        <div className="kanban" style={{ "--cols": b.columns.length } as CSSProperties}>
          {b.columns.map((c, n) => (
            <div key={c.name} className="kanban-col-head" role="columnheader">
              <span className="queue-state-dot" style={{ background: c.color }} aria-hidden />
              {c.name}
              <span className="muted small">{b.lanes.reduce((sum, l) => sum + l.cells[n]!.length, 0)}</span>
            </div>
          ))}
          {b.lanes.map((lane) => {
            const laneKey = `milestone:${b.key}:${lane.milestone?.id ?? "none"}`;
            // Milestones start folded: the saved key marks the ones opened.
            const laneFolded = !onlyLane && !collapsed.has(`open:${laneKey}`);
            const laneName = lane.milestone?.name ?? "No milestone";
            return (
              <Fragment key={laneKey}>
                {!onlyLane && (
                  <MilestoneHead milestone={lane.milestone} count={lane.count} now={now} folded={laneFolded} onFold={() => collapsed.toggle(`open:${laneKey}`)} />
                )}
                {!laneFolded &&
                  lane.cells.map((cell, n) => (
                    <ul key={b.columns[n]!.name} className="kanban-cell" aria-label={`${name}, ${laneName}, ${b.columns[n]!.name}`}>
                      {cell.map(card)}
                    </ul>
                  ))}
              </Fragment>
            );
          })}
        </div>
      )}
    </section>
  );
}

function MilestoneHead({ milestone: m, count, now, folded, onFold }: { milestone: MilestoneInfo | null; count: number; now: number; folded: boolean; onFold: () => void }) {
  const overdue = m?.targetDate && Date.parse(m.targetDate) < now && (m.progress ?? 0) < 1;
  return (
    <div className="kanban-lane-head">
      <FoldButton folded={folded} onClick={onFold} label={m?.name ?? "issues with no milestone"} />
      {m ? <span className="status-milestone-icon" aria-hidden /> : <span className="muted" aria-hidden>—</span>}
      <button className="status-milestone-name" onClick={onFold} aria-expanded={!folded}>
        {m?.name ?? "No milestone"}
      </button>
      <span className="muted small">{count}</span>
      {m?.targetDate && <span className={`pill ${overdue ? "bad" : "grey"}`}>{overdue ? "overdue" : "due"} {shortDate(m.targetDate)}</span>}
      {m && <Progress value={pct(m.progress)} className="milestone" />}
    </div>
  );
}

/** The project picked on the left (or ALL). Kept in this browser only. */
function usePicked(): [string | null, (key: string) => void] {
  // null until something is picked. Not "": that's the no-project board's key.
  const [picked, setPicked] = useState<string | null>(() => {
    try {
      return localStorage.getItem(PICKED_KEY);
    } catch {
      return null;
    }
  });
  const set = (key: string) => {
    setPicked(key);
    try {
      localStorage.setItem(PICKED_KEY, key);
    } catch {
      // Blocked storage: the pick still holds until reload.
    }
  };
  return [picked, set];
}

const COLLAPSED_KEY = "foreman.queue.collapsed";

/** Which projects are folded ("project:<url>") and which milestone lanes are opened ("open:milestone:<project url>:<id>"; they start folded). Kept in this browser only. */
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

function TicketIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12h8M12 8v8" />
    </svg>
  );
}

function InitiativeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 22V4a1 1 0 0 1 1-1h12l-2 4 2 4H5" />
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
