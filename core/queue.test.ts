import { describe, expect, it } from "vitest";
import {
  type BranchInfo,
  branchMatches,
  buildBoard,
  buildQueue,
  compareIds,
  groupByInitiative,
  type LinearIssue,
  parseIssue,
  parsePr,
  pickBranch,
  sendDisabledReason,
  STALE_AFTER_MS,
} from "./queue.ts";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

const issue = (id: string, over: Partial<LinearIssue> = {}): LinearIssue => ({
  id,
  linearId: `uuid-${id}`,
  title: `Issue ${id}`,
  url: `https://linear.app/cloudspot/issue/${id}`,
  description: null,
  branchName: `matt/${id.toLowerCase()}-thing`,
  priority: 3,
  priorityLabel: "Medium",
  estimate: null,
  dueDate: null,
  createdAt: daysAgo(10),
  updatedAt: daysAgo(1),
  startedAt: null,
  state: { name: "To Do", type: "unstarted", color: "#ccc" },
  team: "PLAT",
  project: null,
  milestone: null,
  cycle: null,
  assignee: { name: "matt", isMe: true },
  parent: null,
  blockedBy: [],
  labels: [],
  prs: [],
  ...over,
});
const started = (name = "In Progress", d = 1) => ({ state: { name, type: "started", color: "#f00" }, startedAt: daysAgo(d) });
const pr = (status: string, extra: Record<string, unknown> = {}) => ({
  url: "https://github.com/CloudSpot/cloudspot/pull/7700",
  metadata: { status, number: 7700, title: "A PR", closedAt: null, mergedAt: null, ...extra },
});
const branch = (name: string, committedAt: string | null = daysAgo(1)): BranchInfo => ({ name, url: `https://github.com/x/y/tree/${name}`, committedAt });
const build = (issues: LinearIssue[], opts: { open?: string[]; branches?: [string, BranchInfo][] } = {}) =>
  buildQueue({ issues, openPrTickets: new Set(opts.open ?? []), branches: new Map(opts.branches ?? []), nowMs: NOW });

describe("parsePr", () => {
  it("treats drafts and reviews as open", () => {
    expect(parsePr(pr("draft"))?.open).toBe(true);
    expect(parsePr(pr("inReview"))?.open).toBe(true);
  });
  it("treats merged and closed as done", () => {
    expect(parsePr(pr("merged", { mergedAt: daysAgo(1), closedAt: daysAgo(1) }))?.open).toBe(false);
    expect(parsePr(pr("closed", { closedAt: daysAgo(1) }))?.open).toBe(false);
  });
  it("ignores attachments that aren't PRs", () => {
    expect(parsePr({ url: "https://github.com/CloudSpot/cloudspot/commit/abc", metadata: {} })).toBeNull();
  });
});

describe("parseIssue", () => {
  it("maps Linear's fields", () => {
    const i = parseIssue({
      identifier: "PLAT-1",
      title: "T",
      url: "u",
      priority: 2,
      state: { name: "Blocked", type: "started", color: "#000" },
      team: { key: "PLAT" },
      project: { name: "P", url: "pu", lead: { isMe: true } },
      assignee: { name: "Matt", displayName: "matt", isMe: true },
      attachments: { nodes: [pr("merged", { mergedAt: daysAgo(2) })] },
      labels: { nodes: [{ name: "night-shift-ready" }] },
      linearId: "uuid-1",
    });
    expect(i).toMatchObject({ linearId: "uuid-1", labels: ["night-shift-ready"] });
    expect(i).toMatchObject({ id: "PLAT-1", team: "PLAT", project: { ledByMe: true }, assignee: { name: "matt", isMe: true } });
    expect(i.prs).toHaveLength(1);
    expect(i.blockedBy).toEqual([]);
  });

  it("maps the project's progress and the issue's milestone", () => {
    const i = parseIssue({
      identifier: "PLAT-3",
      title: "T",
      url: "u",
      state: { name: "To Do", type: "unstarted" },
      project: { name: "P", url: "pu", progress: 0.4, targetDate: "2027-01-15", lead: { isMe: false, name: "Dana D", displayName: "dana" } },
      projectMilestone: { id: "m1", name: "Beta", targetDate: "2026-12-19", progress: 25, sortOrder: 3 },
    });
    expect(i.project).toMatchObject({ lead: "dana", progress: 0.4, targetDate: "2027-01-15" });
    expect(i.milestone).toEqual({ id: "m1", name: "Beta", targetDate: "2026-12-19", progress: 0.25, sortOrder: 3 });
    expect(parseIssue({ identifier: "X-1", title: "", url: "", state: {} }).milestone).toBeNull();
  });

  it("lists open blockers from inverse \"blocks\" relations", () => {
    const rel = (type: string, id: string, stateType: string) => ({
      type,
      issue: { identifier: id, title: `Issue ${id}`, url: `u/${id}`, state: { name: { started: "In Progress", unstarted: "To Do", completed: "Done" }[stateType], type: stateType } },
    });
    const i = parseIssue({
      identifier: "PLAT-2",
      title: "T",
      url: "u",
      state: { name: "To Do", type: "unstarted" },
      inverseRelations: {
        nodes: [
          rel("blocks", "PLAT-10", "started"),
          rel("blocks", "PLAT-11", "completed"),
          rel("related", "PLAT-12", "started"),
          rel("duplicate", "PLAT-13", "started"),
          rel("blocks", "GRO-4", "unstarted"),
          rel("blocks", "PLAT-10", "started"),
        ],
      },
    });
    expect(i.blockedBy).toEqual([
      { id: "PLAT-10", title: "Issue PLAT-10", url: "u/PLAT-10", state: "In Progress", stateType: "started" },
      { id: "GRO-4", title: "Issue GRO-4", url: "u/GRO-4", state: "To Do", stateType: "unstarted" },
    ]);
  });
});

describe("sendDisabledReason", () => {
  it("is off for To Do and In Progress only", () => {
    expect(sendDisabledReason({ name: "To Do (Sprint Backlog)", type: "unstarted" })).toBe("It's already in To Do (Sprint Backlog)");
    expect(sendDisabledReason({ name: "Todo", type: "unstarted" })).toBe("It's already in Todo");
    expect(sendDisabledReason({ name: "In Progress", type: "started" })).toBe("It's In Progress");
    for (const [name, type] of [["Ready", "unstarted"], ["Blocked", "started"], ["Nightshift Waiting", "started"], ["In Review", "started"]])
      expect(sendDisabledReason({ name: name!, type: type! })).toBeNull();
  });
});

describe("branch matching", () => {
  it("matches the id as a whole token", () => {
    expect(branchMatches("PLAT-2104", "feature/plat-2104-thing")).toBe(true);
    expect(branchMatches("PLAT-2104", "plat-2104")).toBe(true);
    expect(branchMatches("PLAT-2104", "plat-21040-other")).toBe(false);
    expect(branchMatches("PLAT-2104", "xplat-2104")).toBe(false);
  });
  it("prefers Linear's branch name, else the newest", () => {
    const i = issue("PLAT-5");
    const a = branch("old/plat-5", daysAgo(5));
    const b = branch("new/plat-5", daysAgo(1));
    expect(pickBranch(i, [a, b])?.name).toBe("new/plat-5");
    expect(pickBranch(i, [b, branch("matt/plat-5-thing", daysAgo(9))])?.name).toBe("matt/plat-5-thing");
    expect(pickBranch(i, [branch("plat-50")])).toBeNull();
  });
});

describe("buildQueue", () => {
  it("leaves out issues with an open PR, from Linear or from Foreman", () => {
    const { items, withPr } = build(
      [issue("PLAT-1", { prs: [parsePr(pr("draft"))!] }), issue("PLAT-2"), issue("PLAT-3")],
      { open: ["PLAT-3"] },
    );
    expect(items.map((i) => i.id)).toEqual(["PLAT-2"]);
    expect(withPr).toBe(2);
  });

  it("keeps issues whose PRs are all merged, and lists those PRs", () => {
    const { items } = build([issue("PLAT-1", { ...started(), prs: [parsePr(pr("merged", { mergedAt: daysAgo(1) }))!] })]);
    expect(items[0]!.donePrs).toHaveLength(1);
  });

  it("puts issues in lanes", () => {
    const { items } = build(
      [issue("PLAT-1"), issue("PLAT-2", started()), issue("PLAT-3", started("Blocked")), issue("PLAT-4", started())],
      { branches: [["PLAT-4", branch("plat-4")]] },
    );
    expect(Object.fromEntries(items.map((i) => [i.id, i.lane]))).toEqual({
      "PLAT-1": "next",
      "PLAT-2": "progress",
      "PLAT-3": "blocked",
      "PLAT-4": "branch",
    });
    expect(items.map((i) => i.id)).toEqual(["PLAT-4", "PLAT-2", "PLAT-3", "PLAT-1"]);
  });

  it("ignores a branch left behind by an earlier PR", () => {
    const done = parsePr(pr("merged", { mergedAt: daysAgo(1), branch: "plat-4" }))!;
    const { items } = build([issue("PLAT-4", { ...started(), prs: [done] })], { branches: [["PLAT-4", branch("plat-4")]] });
    expect(items[0]).toMatchObject({ lane: "progress", branch: null });
  });

  it("sorts by priority inside a lane, no priority last", () => {
    const { items } = build([issue("A-1", { priority: 0 }), issue("A-2", { priority: 4 }), issue("A-3", { priority: 1 })]);
    expect(items.map((i) => i.id)).toEqual(["A-3", "A-2", "A-1"]);
  });

  it("flags started work with nothing pushed as stale", () => {
    const days = STALE_AFTER_MS / 86_400_000;
    const { items } = build([issue("A-1", started("In Progress", days + 1)), issue("A-2", started("In Progress", days - 1))]);
    expect(items.map((i) => i.stale)).toEqual([true, false]);
  });

  it("marks issues reached only through a project I lead", () => {
    const { items } = build([issue("A-1", { assignee: { name: "sam", isMe: false } }), issue("A-2", { assignee: null })]);
    expect(items.map((i) => i.via)).toEqual(["project", "project"]);
  });
});

describe("blocked tickets with a PR", () => {
  it("stay on the board, linked to the PR, while other PR'd tickets drop off", () => {
    const { items, withPr } = buildQueue({
      issues: [issue("A-1", started("Blocked")), issue("A-2", started())],
      openPrTickets: new Set(["A-1", "A-2"]),
      openPrLinks: new Map([["A-1", { number: 1443, url: "https://github.com/x/y/pull/1443" }]]),
      branches: new Map(),
      nowMs: NOW,
    });
    expect(items.map((i) => [i.id, i.openPr?.number])).toEqual([["A-1", 1443]]);
    expect(withPr).toBe(1);
  });
});

describe("in-review tickets with a PR", () => {
  it("stay on the board in their own column, linked to the PR, and never go stale", () => {
    const { items, withPr } = buildQueue({
      issues: [issue("A-1", started("In Review")), issue("A-2", started())],
      openPrTickets: new Set(["A-1", "A-2"]),
      openPrLinks: new Map([["A-1", { number: 77, url: "https://github.com/x/y/pull/77" }]]),
      branches: new Map(),
      nowMs: NOW + 30 * 24 * 60 * 60_000,
    });
    expect(items.map((i) => [i.id, i.openPr?.number, i.stale])).toEqual([["A-1", 77, false]]);
    expect(withPr).toBe(1);
    expect(buildBoard(items)[0]!.columns.map((c) => c.name)).toEqual(["In Review"]);
  });
});

describe("buildBoard", () => {
  const proj = (name: string, type = "started") => ({ name, url: `https://linear.app/p/${name}`, ledByMe: false, status: { name: type, type } });
  const ms = (id: string, sortOrder: number | null = null, targetDate: string | null = null) => ({ id, name: `M ${id}`, targetDate, progress: 0.5, sortOrder });
  const board = (issues: LinearIssue[]) => buildBoard(build(issues).items);

  it("makes a column per state, Blocked first, then in workflow order", () => {
    const b = board([issue("A-1", started("Blocked")), issue("A-2", started()), issue("A-3"), issue("A-4", { state: { name: "Backlog", type: "backlog", color: "" } })]);
    expect(b[0]!.columns.map((c) => c.name)).toEqual(["Blocked", "Backlog", "To Do", "In Progress"]);
  });

  it("makes a board per project, active projects first and no-project last", () => {
    const b = board([issue("A-1"), issue("A-2", { project: proj("paused", "paused") }), issue("A-3", { project: proj("live") }), issue("A-4", { project: proj("live") })]);
    expect(b.map((p) => [p.project?.name ?? null, p.count])).toEqual([["live", 2], ["paused", 1], [null, 1]]);
  });

  it("gives every project the same columns, so In Review shows even where nothing is in review", () => {
    const b = board([issue("A-1", { ...started("In Review"), project: proj("a") }), issue("A-2", { project: proj("b") })]);
    expect(b.map((p) => p.columns.map((c) => c.name))).toEqual([
      ["To Do", "In Review"],
      ["To Do", "In Review"],
    ]);
    expect(b[1]!.lanes[0]!.cells.map((c) => c.map((i) => i.id))).toEqual([["A-2"], []]);
  });

  it("counts each project's blocked tickets assigned to me, as the nav pill does", () => {
    const b = board([
      issue("A-1", { ...started("Blocked"), project: proj("live") }),
      issue("A-2", { ...started("Blocked"), project: proj("live"), assignee: { name: "sam", isMe: false } }),
      issue("A-3", { ...started(), project: proj("live") }),
      issue("A-4", started("Blocked")),
    ]);
    expect(b.map((p) => [p.project?.name ?? null, p.blocked])).toEqual([["live", 1], [null, 1]]);
  });

  it("makes a swim lane per milestone, in Linear's order, with no-milestone last", () => {
    const p = proj("live");
    const b = board([
      issue("A-1", { project: p }),
      issue("A-2", { project: p, milestone: ms("m2", 2) }),
      issue("A-3", { project: p, milestone: ms("m1", 1) }),
      issue("A-4", { project: p, milestone: ms("m2", 2) }),
    ]);
    expect(b[0]!.lanes.map((l) => [l.milestone?.id ?? null, l.count])).toEqual([["m1", 1], ["m2", 2], [null, 1]]);
  });

  it("orders cards by ticket number, not as text", () => {
    const b = board([issue("A-100"), issue("A-99"), issue("A-7", { priority: 1 })]);
    expect(b[0]!.lanes[0]!.cells[0]!.map((i) => i.id)).toEqual(["A-7", "A-99", "A-100"]);
  });

  it("lines cells up with columns", () => {
    const b = board([issue("A-1", started()), issue("A-2")]);
    expect(b[0]!.lanes[0]!.cells.map((c) => c.map((i) => i.id))).toEqual([["A-2"], ["A-1"]]);
  });
});

describe("compareIds", () => {
  it("sorts by team, then number", () => {
    expect(["PLAT-10", "GRO-3", "PLAT-9"].sort(compareIds)).toEqual(["GRO-3", "PLAT-9", "PLAT-10"]);
  });
});

describe("lanes follow the project or parent", () => {
  const proj = (type: string) => ({ name: "P", url: "https://linear.app/p/P", ledByMe: true, status: { name: type, type } });
  const lanes = (issues: LinearIssue[], branches: [string, BranchInfo][] = []) =>
    Object.fromEntries(build(issues, { branches }).items.map((i) => [i.id, i.lane]));

  it("keeps a project's issues together in the project's lane", () => {
    expect(
      lanes([issue("A-1", { project: proj("started") }), issue("A-2", { ...started("Blocked"), project: proj("started") })]),
    ).toEqual({ "A-1": "progress", "A-2": "progress" });
    expect(lanes([issue("A-1", { ...started(), project: proj("paused") })])).toEqual({ "A-1": "blocked" });
    expect(lanes([issue("A-1", { ...started(), project: proj("planned") })])).toEqual({ "A-1": "next" });
  });

  it("falls back to the issue's own lane for a finished project", () => {
    expect(lanes([issue("A-1", { ...started("Blocked"), project: proj("completed") })])).toEqual({ "A-1": "blocked" });
  });

  it("puts sub-issues in their queued parent's lane", () => {
    const parent = { id: "A-1", title: "P", url: "u", state: "In Progress", stateType: "started" };
    expect(
      lanes(
        [issue("A-1", started()), issue("A-2", { parent }), issue("A-3", { ...started("Blocked"), parent })],
        [["A-1", branch("a-1")]],
      ),
    ).toEqual({ "A-1": "branch", "A-2": "branch", "A-3": "branch" });
  });

  it("uses an unqueued parent's state", () => {
    const parent = (state: string, stateType: string) => ({ id: "A-9", title: "P", url: "u", state, stateType });
    expect(lanes([issue("A-2", { parent: parent("Blocked", "started") })])).toEqual({ "A-2": "blocked" });
    expect(lanes([issue("A-2", { ...started(), parent: parent("Done", "completed") })])).toEqual({ "A-2": "progress" });
  });

  it("keeps each issue's own lane for sorting inside the group", () => {
    const items = build([issue("A-1", { project: proj("started") }), issue("A-2", { ...started(), project: proj("started") })]).items;
    expect(items.map((i) => [i.id, i.ownLane])).toEqual([
      ["A-2", "progress"],
      ["A-1", "next"],
    ]);
  });
});

describe("parent tickets and initiatives on the board", () => {
  const board = (issues: LinearIssue[]) => buildBoard(build(issues).items);
  const parentRef = (id: string) => ({ id, title: `Parent ${id}`, url: `https://linear.app/cloudspot/issue/${id}`, state: "In Progress", stateType: "started" });
  const proj = (name: string, initiative: string | null) => ({
    name,
    url: `https://linear.app/p/${name}`,
    ledByMe: true,
    status: { name: "In Progress", type: "started" },
    initiative: initiative ? { id: initiative, name: initiative, url: `https://linear.app/i/${initiative}` } : null,
  });

  it("groups sub-issues with no project under their parent ticket", () => {
    const boards = board([issue("PLAT-2", { parent: parentRef("PLAT-1") }), issue("PLAT-3", { parent: parentRef("PLAT-1") }), issue("PLAT-9")]);
    expect(boards.map((b) => [b.project?.name ?? null, b.project?.kind ?? null, b.count])).toEqual([
      ["PLAT-1 Parent PLAT-1", "parent", 2],
      [null, null, 1],
    ]);
  });

  it("puts a queued parent in its own group with its sub-issues, and walks up to the top parent", () => {
    const boards = board([
      issue("PLAT-1"),
      issue("PLAT-2", { parent: parentRef("PLAT-1") }),
      issue("PLAT-3", { parent: parentRef("PLAT-2") }),
    ]);
    expect(boards).toHaveLength(1);
    expect(boards[0]!.project?.name).toBe("PLAT-1 Issue PLAT-1");
    expect(boards[0]!.count).toBe(3);
  });

  it("keeps sub-issues that have a project in that project", () => {
    const boards = board([issue("PLAT-2", { parent: parentRef("PLAT-1"), project: proj("Alpha", null) })]);
    expect(boards.map((b) => b.project?.name)).toEqual(["Alpha"]);
  });

  it("orders boards by initiative, those with none last", () => {
    const boards = board([
      issue("PLAT-1", { project: proj("Zed", "Growth") }),
      issue("PLAT-2", { project: proj("Alpha", null) }),
      issue("PLAT-3", { project: proj("Beta", "Core") }),
      issue("PLAT-4", { project: proj("Gamma", "Growth") }),
    ]);
    expect(boards.map((b) => b.project?.name)).toEqual(["Beta", "Gamma", "Zed", "Alpha"]);
    expect(groupByInitiative(boards).map((g) => [g.initiative?.name ?? null, g.boards.length])).toEqual([
      ["Core", 1],
      ["Growth", 2],
      [null, 1],
    ]);
  });

  it("reads the project's initiative from Linear", () => {
    const parsed = parseIssue({
      identifier: "PLAT-1",
      title: "x",
      url: "u",
      createdAt: daysAgo(1),
      updatedAt: daysAgo(1),
      project: { name: "P", url: "pu", status: null, initiatives: { nodes: [{ id: "i1", name: "Core", url: "iu" }] } },
    });
    expect(parsed.project?.initiative).toEqual({ id: "i1", name: "Core", url: "iu" });
  });
});
