// Status tab (was Queue): the pure parts. Linear is the source of truth; this decides which
// issues are queued work without a PR and which lane each one goes in.

/** The label night-shift watches for. Each Linear team has its own copy. */
export const NIGHT_SHIFT_LABEL = "night-shift-ready";

/** Linear is polled this often, and on demand from the page. */
export const QUEUE_EVERY_MS = 3 * 60_000;
/** A started issue with no PR and no branch counts as stale after this long. */
export const STALE_AFTER_MS = 3 * 24 * 60 * 60_000;

export type QueueLane = "branch" | "progress" | "blocked" | "next";

export const LANES: { id: QueueLane; title: string; hint: string }[] = [
  { id: "branch", title: "Branch pushed, no PR", hint: "A branch for it is on GitHub but no PR is open." },
  { id: "progress", title: "In progress", hint: "Started, with no PR yet. Projects and parents that are in progress bring all their issues." },
  { id: "blocked", title: "Blocked", hint: "Waiting on something, or in a paused project." },
  { id: "next", title: "Up next", hint: "Not started yet." },
];

/** A GitHub PR Linear has linked to the issue. */
export interface LinkedPr {
  url: string;
  number: number | null;
  title: string | null;
  /** Linear's status: draft, open, inReview, approved, merged, closed, … */
  status: string;
  open: boolean;
  /** The PR's head branch. */
  branch: string | null;
}

export interface LinearIssue {
  id: string;
  /** Linear's UUID, for mutations. */
  linearId: string;
  title: string;
  url: string;
  description: string | null;
  branchName: string | null;
  /** Linear priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority: number;
  priorityLabel: string;
  estimate: number | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  /** `position` is Linear's order within the team's workflow, when known. */
  state: { name: string; type: string; color: string; position?: number };
  team: string | null;
  project: ProjectInfo | null;
  /** The project milestone it sits in, if any. */
  milestone: MilestoneInfo | null;
  cycle: { number: number; endsAt: string } | null;
  assignee: { name: string; isMe: boolean } | null;
  parent: IssueRef | null;
  /** Issues that block this one and aren't done or canceled. */
  blockedBy: IssueRef[];
  labels: string[];
  prs: LinkedPr[];
}

export interface ProjectInfo {
  name: string;
  url: string;
  ledByMe: boolean;
  status: { name: string; type: string } | null;
  /** Lead's display name. */
  lead?: string | null;
  /** 0–1, as Linear works it out. */
  progress?: number | null;
  targetDate?: string | null;
  /** The Linear initiative the project belongs to (the first, if several). */
  initiative?: InitiativeInfo | null;
  /** "parent": not a Linear project but a parent ticket whose sub-issues have no project, shown as one. */
  kind?: "project" | "parent";
}

export interface InitiativeInfo {
  id: string;
  name: string;
  url: string;
}

export interface MilestoneInfo {
  id: string;
  name: string;
  targetDate: string | null;
  /** 0–1 (Linear sends percent; parseIssue scales it). */
  progress: number | null;
  /** Linear's order within the project. */
  sortOrder: number | null;
}

/** Enough of another issue to show and link it. */
export interface IssueRef {
  id: string;
  title: string;
  url: string;
  state: string | null;
  stateType: string | null;
}

export interface BranchInfo {
  name: string;
  url: string;
  committedAt: string | null;
}

export interface QueueItem extends LinearIssue {
  /**
   * The lane it's shown in. Issues in a project follow the project's status,
   * and sub-issues follow their parent, so a group is never split across lanes.
   */
  lane: QueueLane;
  /** The lane its own state and branch would put it in. */
  ownLane: QueueLane;
  /** How this issue reached the queue: assigned to me, or only through a project I lead. */
  via: "assigned" | "project";
  branch: BranchInfo | null;
  /** PRs that were linked once but are merged or closed (multi-PR work). */
  donePrs: LinkedPr[];
  /** Started this long ago with nothing pushed. */
  stale: boolean;
  /** An open PR for it. Only blocked and in-review tickets stay on the board with one; `url` is null when only the ticket id is known. */
  openPr: { number: number | null; url: string | null } | null;
}

/** A ticket of mine sitting in a Blocked state. */
export interface BlockedTicket {
  id: string;
  title: string;
  url: string;
  state: string;
  hasPr: boolean;
}

/** A Linear workflow state, as shown on a PR's ticket chip. */
export interface TicketState {
  name: string;
  type: string;
  color: string;
}

export interface QueueState {
  configured: boolean;
  items: QueueItem[];
  /** Issues left out because a PR is open for them. */
  withPr: number;
  /** Tickets assigned to me in a Blocked state, PR or not: they're waiting on me. */
  blocked: BlockedTicket[];
  /** Linear state of each open PR's ticket, by ID. */
  ticketStates: Record<string, TicketState>;
  polledAt: string | null;
  nextPollAt: string | null;
  polling: boolean;
  error: string | null;
}

// ── Parsing Linear's GraphQL reply ─────────────────────────────────────────

type Raw = Record<string, any>;

const CLOSED_PR = new Set(["merged", "closed"]);

export function parsePr(a: Raw): LinkedPr | null {
  const url = typeof a?.url === "string" ? a.url : null;
  if (!url || !/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(url)) return null;
  const m = a.metadata ?? {};
  const status = typeof m.status === "string" ? m.status : "unknown";
  const open = !m.closedAt && !m.mergedAt && !CLOSED_PR.has(status);
  const number = Number(m.number ?? /\/pull\/(\d+)/.exec(url)?.[1]);
  const branch = typeof m.branch === "string" ? m.branch : null;
  return { url, number: Number.isFinite(number) ? number : null, title: m.title ?? a.title ?? null, status, open, branch };
}

const RESOLVED = new Set(["completed", "canceled"]);

/** "A blocks B" lives on A, so B finds its blockers among its inverse relations. Resolved blockers are dropped. */
export function parseBlockers(n: Raw): IssueRef[] {
  const out: IssueRef[] = [];
  for (const r of n.inverseRelations?.nodes ?? []) {
    const b = r?.issue;
    if (r?.type !== "blocks" || !b?.identifier || RESOLVED.has(b.state?.type)) continue;
    if (out.some((x) => x.id === b.identifier)) continue;
    out.push({ id: b.identifier, title: b.title ?? "", url: b.url ?? "", state: b.state?.name ?? null, stateType: b.state?.type ?? null });
  }
  return out;
}

export function parseIssue(n: Raw): LinearIssue {
  const prs = (n.attachments?.nodes ?? []).map(parsePr).filter((p: LinkedPr | null): p is LinkedPr => !!p);
  return {
    id: n.identifier,
    linearId: n.linearId ?? n.id ?? n.identifier,
    title: n.title,
    url: n.url,
    description: n.description ?? null,
    branchName: n.branchName || null,
    priority: n.priority ?? 0,
    priorityLabel: n.priorityLabel ?? "No priority",
    estimate: n.estimate ?? null,
    dueDate: n.dueDate ?? null,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    startedAt: n.startedAt ?? null,
    state: { name: n.state?.name ?? "?", type: n.state?.type ?? "unstarted", color: n.state?.color ?? "#999", position: n.state?.position ?? undefined },
    team: n.team?.key ?? null,
    project: n.project
      ? {
          name: n.project.name,
          url: n.project.url,
          ledByMe: !!n.project.lead?.isMe,
          status: n.project.status ? { name: n.project.status.name, type: n.project.status.type } : null,
          lead: n.project.lead ? n.project.lead.displayName || n.project.lead.name || null : null,
          progress: typeof n.project.progress === "number" ? n.project.progress : null,
          targetDate: n.project.targetDate ?? null,
          initiative: parseInitiative(n.project.initiatives?.nodes?.[0]),
        }
      : null,
    milestone: n.projectMilestone?.id
      ? {
          id: n.projectMilestone.id,
          name: n.projectMilestone.name ?? "Milestone",
          targetDate: n.projectMilestone.targetDate ?? null,
          // Linear gives a milestone's progress in percent (0–100), unlike a project's (0–1).
          progress: typeof n.projectMilestone.progress === "number" ? n.projectMilestone.progress / 100 : null,
          sortOrder: typeof n.projectMilestone.sortOrder === "number" ? n.projectMilestone.sortOrder : null,
        }
      : null,
    cycle: n.cycle ? { number: n.cycle.number, endsAt: n.cycle.endsAt } : null,
    assignee: n.assignee ? { name: n.assignee.displayName || n.assignee.name, isMe: !!n.assignee.isMe } : null,
    parent: n.parent
      ? { id: n.parent.identifier, title: n.parent.title, url: n.parent.url, state: n.parent.state?.name ?? null, stateType: n.parent.state?.type ?? null }
      : null,
    blockedBy: parseBlockers(n),
    labels: (n.labels?.nodes ?? []).map((l: Raw) => l.name).filter((x: unknown): x is string => typeof x === "string"),
    prs,
  };
}

function parseInitiative(n: Raw | undefined): InitiativeInfo | null {
  if (!n?.id || typeof n.name !== "string") return null;
  return { id: n.id, name: n.name, url: n.url ?? "" };
}

// ── Branch matching ─────────────────────────────────────────────────────────

/** Does a branch name belong to this issue? "plat-2104" matches "feature/plat-2104-x" but not "plat-21040". */
export function branchMatches(issueId: string, branch: string): boolean {
  const id = issueId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${id}($|[^0-9])`, "i").test(branch);
}

/** Linear's own branch name first, then the most recently committed match. */
export function pickBranch(issue: Pick<LinearIssue, "id" | "branchName">, candidates: BranchInfo[]): BranchInfo | null {
  const ok = candidates.filter((b) => branchMatches(issue.id, b.name));
  if (!ok.length) return null;
  const exact = ok.find((b) => b.name === issue.branchName);
  if (exact) return exact;
  return [...ok].sort((a, b) => Date.parse(b.committedAt ?? "0") - Date.parse(a.committedAt ?? "0"))[0]!;
}

// ── Building the queue ──────────────────────────────────────────────────────

const LANE_ORDER: Record<QueueLane, number> = { branch: 0, progress: 1, blocked: 2, next: 3 };
/** Urgent first, "no priority" last. */
const prioRank = (p: number) => (p === 0 ? 5 : p);

export function laneFor(issue: LinearIssue, branch: BranchInfo | null): QueueLane {
  if (branch) return "branch";
  if (issue.state.type === "started") return /block/i.test(issue.state.name) ? "blocked" : "progress";
  return "next";
}

export interface BuildInput {
  issues: LinearIssue[];
  /** Ticket ids with an open PR Foreman already knows about (Linear's link can lag). */
  openPrTickets: ReadonlySet<string>;
  branches: ReadonlyMap<string, BranchInfo>;
  /** The open PR Foreman knows for a ticket id, to link from a blocked card. */
  openPrLinks?: ReadonlyMap<string, { number: number; url: string }>;
  nowMs: number;
}

export function buildQueue({ issues, openPrTickets, branches, openPrLinks, nowMs }: BuildInput): { items: QueueItem[]; withPr: number } {
  let withPr = 0;
  const items: QueueItem[] = [];
  for (const issue of issues) {
    const linked = issue.prs.find((p) => p.open);
    const hasPr = !!linked || openPrTickets.has(issue.id);
    // Blocked and In Review tickets stay on the board even with a PR: they're still waiting on someone.
    if (hasPr && !isBlockedState(issue.state) && !isInReviewState(issue.state)) {
      withPr++;
      continue;
    }
    const known = openPrLinks?.get(issue.id);
    const openPr = !hasPr ? null : linked ? { number: linked.number, url: linked.url } : known ? { number: known.number, url: known.url } : { number: null, url: null };
    const found = branches.get(issue.id) ?? null;
    // A merged PR's branch that was never deleted isn't new work.
    const branch = found && !issue.prs.some((p) => p.branch === found.name) ? found : null;
    const lane = laneFor(issue, branch);
    const since = issue.startedAt ?? issue.updatedAt;
    items.push({
      ...issue,
      lane,
      ownLane: lane,
      via: issue.assignee?.isMe ? "assigned" : "project",
      branch,
      donePrs: issue.prs.filter((p) => !p.open),
      stale: lane === "progress" && !hasPr && nowMs - Date.parse(since) > STALE_AFTER_MS,
      openPr,
    });
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const i of items) i.lane = groupLaneOf(i, byId);
  items.sort(
    (a, b) =>
      LANE_ORDER[a.lane] - LANE_ORDER[b.lane] ||
      LANE_ORDER[a.ownLane] - LANE_ORDER[b.ownLane] ||
      prioRank(a.priority) - prioRank(b.priority) ||
      dueRank(a) - dueRank(b) ||
      Date.parse(a.startedAt ?? a.createdAt) - Date.parse(b.startedAt ?? b.createdAt),
  );
  return { items, withPr };
}

/** Linear project status types: backlog, planned, started, paused, completed, canceled. */
export function projectLane(status: { type: string } | null | undefined): QueueLane | null {
  switch (status?.type) {
    case "started":
      return "progress";
    case "paused":
      return "blocked";
    case "planned":
    case "backlog":
      return "next";
    default:
      return null;
  }
}

/** A parent that isn't queued (it has a PR, or it's done) still has a state. */
export function stateLane(state: { name: string | null; type: string | null }): QueueLane | null {
  if (state.type === "started") return /block/i.test(state.name ?? "") ? "blocked" : "progress";
  if (state.type === "unstarted" || state.type === "backlog" || state.type === "triage") return "next";
  return null;
}

/**
 * Where an issue is shown: its project's status if it has a project, else its
 * parent's lane, else its own. Completed or unknown statuses fall through.
 */
export function groupLaneOf(item: QueueItem, byId: ReadonlyMap<string, QueueItem>, depth = 0): QueueLane {
  const fromProject = projectLane(item.project?.status);
  if (fromProject) return fromProject;
  if (item.parent && depth < 5) {
    const parent = byId.get(item.parent.id);
    if (parent) return groupLaneOf(parent, byId, depth + 1);
    const fromState = stateLane({ name: item.parent.state, type: item.parent.stateType });
    if (fromState) return fromState;
  }
  return item.ownLane;
}

const dueRank = (i: LinearIssue) => (i.dueDate ? Date.parse(i.dueDate) : Number.MAX_SAFE_INTEGER);

// ── The board ───────────────────────────────────────────────────────────────

/** A board column: one Linear workflow state, by name (teams share names like "In Progress"). */
export interface BoardColumn {
  name: string;
  type: string;
  color: string;
  position?: number;
}
/** A swim lane inside a project: one milestone, or the project's issues with none. `cells[n]` lines up with the project's `columns[n]`. */
export interface BoardLane {
  milestone: MilestoneInfo | null;
  count: number;
  cells: QueueItem[][];
}
/** One project's board (or the issues with no project): the shared state columns, its milestone swim lanes. */
export interface ProjectBoard {
  /** Stable key: the project URL, or "" for no project. */
  key: string;
  project: ProjectInfo | null;
  count: number;
  /** Tickets of mine in it sitting in a Blocked state: the nav pill's count, per project. */
  blocked: number;
  columns: BoardColumn[];
  lanes: BoardLane[];
}

/** Columns run left to right through Linear's workflow (type, then the team's own order); Blocked comes first, at the far left, since it's waiting on someone. */
const STATE_TYPE_ORDER: Record<string, number> = { triage: 0, backlog: 1, unstarted: 2, started: 3 };
const columnRank = (c: BoardColumn) => (isBlockedState(c) ? -1 : (STATE_TYPE_ORDER[c.type] ?? 4));

/** Projects being worked on first, paused ones last, then the issues with no project. */
const PROJECT_ORDER: Record<string, number> = { started: 0, planned: 1, backlog: 2, paused: 3 };

/** A parent ticket's workflow state type, as the nearest project status type. */
const PARENT_STATUS: Record<string, string> = { started: "started", unstarted: "planned", backlog: "backlog", triage: "backlog" };

/** A parent ticket shown as a project: its sub-issues with no project are grouped under it. */
export function parentAsProject(p: { id: string; title: string; url: string; state: string | null; stateType: string | null }): ProjectInfo {
  return {
    name: `${p.id} ${p.title}`,
    url: p.url,
    ledByMe: false,
    status: p.state ? { name: p.state, type: PARENT_STATUS[p.stateType ?? ""] ?? p.stateType ?? "" } : null,
    kind: "parent",
    initiative: null,
  };
}

/**
 * The project an item's board is: its Linear project, else (walking up parents
 * it shares the board with) the top parent ticket, else none. A ticket with
 * sub-issues on the board and no project or parent of its own heads its own group.
 */
export function boardProject(item: QueueItem, byId: ReadonlyMap<string, QueueItem>, parents: ReadonlySet<string>): ProjectInfo | null {
  let cur = item;
  for (let depth = 0; depth < 6; depth++) {
    if (cur.project) return cur.project;
    if (!cur.parent) break;
    const next = byId.get(cur.parent.id);
    if (!next) return parentAsProject(cur.parent);
    cur = next;
  }
  if (cur !== item || parents.has(cur.id)) {
    return parentAsProject({ id: cur.id, title: cur.title, url: cur.url, state: cur.state.name, stateType: cur.state.type });
  }
  return null;
}

/** "PLAT-2104" → ["PLAT", 2104], so PLAT-99 comes before PLAT-100. */
function idParts(id: string): [string, number] {
  const m = /^(.*?)-?(\d+)$/.exec(id);
  return m ? [m[1]!, Number(m[2])] : [id, Number.MAX_SAFE_INTEGER];
}
/** Ticket order: team, then number. Numbers go up as work is filed, so this follows the order it was planned in. */
export function compareIds(a: string, b: string): number {
  const [ta, na] = idParts(a);
  const [tb, nb] = idParts(b);
  return ta.localeCompare(tb) || na - nb;
}

const sortColumns = (cols: BoardColumn[]) =>
  cols.sort((a, b) => columnRank(a) - columnRank(b) || (a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name));

function groupBy<K>(items: QueueItem[], key: (i: QueueItem) => K): Map<K, QueueItem[]> {
  const out = new Map<K, QueueItem[]>();
  for (const i of items) out.set(key(i), [...(out.get(key(i)) ?? []), i]);
  return out;
}

/** Milestones in Linear's order (then by target date), the issues with no milestone last. */
const milestoneRank = (m: MilestoneInfo | null): [number, number, string] =>
  m ? [0, m.sortOrder ?? (m.targetDate ? Date.parse(m.targetDate) : Number.MAX_SAFE_INTEGER), m.name] : [1, 0, ""];

/**
 * One board per project (active ones first, paused ones last, no project at the end).
 * All share a column per state any issue is in; each has a swim lane per milestone.
 */
export function buildBoard(items: QueueItem[]): ProjectBoard[] {
  // Every project shares the same columns, so switching projects doesn't move them (and In Review never vanishes).
  const cols = new Map<string, BoardColumn>();
  for (const i of items) if (!cols.has(i.state.name)) cols.set(i.state.name, { ...i.state });
  const columns = sortColumns([...cols.values()]);
  const colIndex = new Map(columns.map((c, n) => [c.name, n]));
  const byId = new Map(items.map((i) => [i.id, i]));
  const parents = new Set(items.flatMap((i) => (i.parent ? [i.parent.id] : [])));
  const projectOf = new Map(items.map((i) => [i.id, boardProject(i, byId, parents)]));
  const boards: ProjectBoard[] = [...groupBy(items, (i) => projectOf.get(i.id)?.url ?? "")].map(([key, list]) => {
    const lanes: BoardLane[] = [...groupBy(list, (i) => i.milestone?.id ?? "")].map(([, ms]) => {
      const cells: QueueItem[][] = columns.map(() => []);
      for (const i of [...ms].sort((a, b) => compareIds(a.id, b.id))) cells[colIndex.get(i.state.name)!]!.push(i);
      return { milestone: ms[0]!.milestone, count: ms.length, cells };
    });
    lanes.sort((a, b) => {
      const [ra, oa, na] = milestoneRank(a.milestone);
      const [rb, ob, nb] = milestoneRank(b.milestone);
      return ra - rb || oa - ob || na.localeCompare(nb);
    });
    return { key, project: projectOf.get(list[0]!.id) ?? null, count: list.length, blocked: list.filter(isMineBlocked).length, columns, lanes };
  });
  // Initiatives by name, then the boards with none; inside each, projects by status, then parent tickets, then no project.
  const initiativeRank = (b: ProjectBoard) => (b.project?.initiative ? 0 : 1);
  const rank = (b: ProjectBoard) =>
    !b.project ? 99 : (b.project.kind === "parent" ? 10 : 0) + (PROJECT_ORDER[b.project.status?.type ?? ""] ?? 4);
  return boards.sort(
    (a, b) =>
      initiativeRank(a) - initiativeRank(b) ||
      (a.project?.initiative?.name ?? "").localeCompare(b.project?.initiative?.name ?? "") ||
      rank(a) - rank(b) ||
      (a.project?.name ?? "").localeCompare(b.project?.name ?? ""),
  );
}

/** Boards (already in buildBoard's order) in runs by initiative; `initiative` is null for the boards with none. */
export function groupByInitiative(boards: ProjectBoard[]): { initiative: InitiativeInfo | null; boards: ProjectBoard[] }[] {
  const out: { initiative: InitiativeInfo | null; boards: ProjectBoard[] }[] = [];
  for (const b of boards) {
    const ini = b.project?.initiative ?? null;
    const last = out[out.length - 1];
    if (last && (last.initiative?.id ?? null) === (ini?.id ?? null)) last.boards.push(b);
    else out.push({ initiative: ini, boards: [b] });
  }
  return out;
}

/** Count for the top-bar link: everything queued and assigned to me. */
/** The Status nav pill: blocked tickets waiting on me. */
export const blockedCount = (s: QueueState | null) => s?.blocked.length ?? 0;

// ── Blocked alerts ──────────────────────────────────────────────────────────

/** Seen-table prefix for "this ticket of mine is blocked" alerts. */
export const BLOCKED_SEEN_PREFIX = "queue-blocked:";

/** A started state whose name says blocked: the same test the Blocked lane uses. */
export const isBlockedState = (state: { name: string; type: string }) => state.type === "started" && /block/i.test(state.name);

/** A started state whose name says review, e.g. "In Review": shown as its own column, PR or not. */
export const isInReviewState = (state: { name: string; type: string }) => state.type === "started" && /review/i.test(state.name);

/** A started state whose name says in progress, e.g. "In Progress". */
export const isInProgressState = (state: { name: string; type: string }) => state.type === "started" && /in progress/i.test(state.name);

/**
 * Night-shift is working on it: labelled and In Progress. A labelled ticket in
 * any other state is still waiting, so it can be sent again.
 */
export const withNightShift = (i: { labels: string[]; state: { name: string; type: string } }) =>
  i.labels.includes(NIGHT_SHIFT_LABEL) && isInProgressState(i.state);

/** An unstarted state whose name says to do, e.g. "To Do (Sprint Backlog)". */
export const isToDoState = (state: { name: string; type: string }) => state.type === "unstarted" && /\bto ?do\b/i.test(state.name);

/** "Send to Night-Shift" is off for tickets In Progress or in To Do. */
export const sendDisabledReason = (state: { name: string; type: string }): string | null =>
  isInProgressState(state) ? `It's ${state.name}` : isToDoState(state) ? `It's already in ${state.name}` : null;

const isMineBlocked = (i: LinearIssue) => !!i.assignee?.isMe && isBlockedState(i.state);

/** Tickets assigned to me that are blocked now, PR or not, oldest first. */
export function blockedOnMe(issues: LinearIssue[], openPrTickets: ReadonlySet<string>): BlockedTicket[] {
  return issues
    .filter(isMineBlocked)
    .sort((a, b) => Date.parse(a.startedAt ?? a.createdAt) - Date.parse(b.startedAt ?? b.createdAt))
    .map((i) => ({
      id: i.id,
      title: i.title,
      url: i.url,
      state: i.state.name,
      hasPr: i.prs.some((p) => p.open) || openPrTickets.has(i.id),
    }));
}

/**
 * Tickets assigned to me that are blocked now, PR or not. `fresh` are the ones
 * not alerted yet; `ids` is the full set to remember, so a ticket that leaves
 * Blocked and comes back alerts again.
 */
export function blockedAlerts(issues: LinearIssue[], notified: ReadonlySet<string>): { fresh: LinearIssue[]; ids: string[] } {
  const blocked = issues.filter(isMineBlocked);
  return {
    fresh: blocked.filter((i) => !notified.has(BLOCKED_SEEN_PREFIX + i.id)),
    ids: blocked.map((i) => BLOCKED_SEEN_PREFIX + i.id),
  };
}
