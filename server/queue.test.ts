import { describe, expect, it } from "vitest";
import type { PlannedNotification } from "../core/seen.ts";
import { openDb } from "./db.ts";
import { QueueWatcher } from "./queue.ts";
import { SeenStore } from "./store.ts";

const issueNode = (id: string, team: string, labels: string[] = [], state = { name: "To Do", type: "unstarted", color: "#ccc" }) => ({
  linearId: `uuid-${id}`,
  identifier: id,
  title: `Issue ${id}`,
  url: `https://linear.app/x/issue/${id}`,
  priority: 3,
  createdAt: "2026-11-20T00:00:00Z",
  updatedAt: "2026-11-20T00:00:00Z",
  state,
  team: { key: team },
  assignee: { name: "matt", isMe: true },
  labels: { nodes: labels.map((name) => ({ name })) },
  attachments: { nodes: [] },
});

/** A stand-in Linear GraphQL endpoint that records what it was asked. */
function fakeLinear(opts: { nodes: unknown[]; mutationError?: string; tickets?: Record<string, { name: string; type: string; color: string }> }) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    calls.push({ query, variables });
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (query.includes("issueLabels")) return json({ data: { issueLabels: { nodes: [{ id: `label-${variables.team}` }] } } });
    if (query.includes("workflowStates")) {
      return json({
        data: {
          workflowStates: {
            nodes: [
              { id: "state-later", name: "Ready", type: "unstarted", color: "#aaa", position: 5 },
              { id: `todo-${variables.team}`, name: "To Do (Sprint Backlog)", type: "unstarted", color: "#bbb", position: 1 },
            ],
          },
        },
      });
    }
    if (query.includes("issue(id:")) {
      // Aliased lookups: unknown tickets come back null with an error, like Linear.
      const data: Record<string, unknown> = {};
      for (const m of query.matchAll(/(t\d+): issue\(id: "([^"]+)"\)/g)) {
        const st = opts.tickets?.[m[2]];
        data[m[1]] = st ? { identifier: m[2], state: st } : null;
      }
      return json({ data, errors: [{ message: "Entity not found" }] });
    }
    if (query.includes("viewer")) return json({ data: { viewer: { id: "user-me", name: "Matt Black", displayName: "matt" } } });
    if (query.includes("issueUpdate")) {
      return opts.mutationError ? json({ errors: [{ message: opts.mutationError }] }) : json({ data: { issueUpdate: { success: true } } });
    }
    return json({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: opts.nodes } } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fakeFetch, calls };
}

async function watcher(opts: Parameters<typeof fakeLinear>[0]) {
  const linear = fakeLinear(opts);
  const w = new QueueWatcher({
    apiKey: "lin_api_secret",
    prs: () => [],
    branchesMatching: async () => new Map(),
    fetch: linear.fetch,
  });
  await w.poll();
  w.stop();
  return { w, calls: linear.calls };
}

describe("sendToNightShift", () => {
  const sendWrites = (calls: { query: string; variables: Record<string, unknown> }[]) => calls.filter((c) => c.query.startsWith("mutation"));

  it("assigns to me, moves to To Do and adds the team label in one write", async () => {
    const unassigned = { ...issueNode("GRO-1", "GRO", [], { name: "Backlog", type: "backlog", color: "#ddd" }), assignee: null };
    const { w, calls } = await watcher({ nodes: [unassigned] });
    expect(await w.sendToNightShift("GRO-1")).toEqual({ result: "sent", movedTo: "To Do (Sprint Backlog)" });
    const lookup = calls.find((c) => c.query.includes("issueLabels"))!;
    expect(lookup.variables).toEqual({ name: "night-shift-ready", team: "GRO" });
    const writes = sendWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.query).toContain("issueUpdate");
    expect(writes[0]!.variables).toEqual({
      id: "uuid-GRO-1",
      input: { assigneeId: "user-me", stateId: "todo-GRO", addedLabelIds: ["label-GRO"] },
    });
    const item = w.state().items[0]!;
    expect(item.labels).toContain("night-shift-ready");
    expect(item.state.name).toBe("To Do (Sprint Backlog)");
    expect(item.assignee).toEqual({ name: "matt", isMe: true });
  });

  it("moves a blocked or waiting ticket back to To Do", async () => {
    for (const state of [
      { name: "Blocked", type: "started", color: "#f00" },
      { name: "Nightshift Waiting", type: "started", color: "#f80" },
    ]) {
      const { w, calls } = await watcher({ nodes: [issueNode("PLAT-7", "PLAT", [], state)] });
      expect(await w.sendToNightShift("PLAT-7")).toEqual({ result: "sent", movedTo: "To Do (Sprint Backlog)" });
      expect(sendWrites(calls)[0]!.variables.input).toMatchObject({ stateId: "todo-PLAT" });
      expect(w.state().items[0]!.ownLane).toBe("next");
    }
  });

  it("refuses To Do and In Progress tickets, labelled or not, without writing", async () => {
    for (const state of [
      { name: "To Do (Sprint Backlog)", type: "unstarted", color: "#bbb" },
      { name: "To Do", type: "unstarted", color: "#ccc" },
      { name: "In Progress", type: "started", color: "#0f0" },
    ]) {
      for (const labels of [[], ["night-shift-ready"]]) {
        const { w, calls } = await watcher({ nodes: [issueNode("PLAT-8", "PLAT", labels, state)] });
        const sent = w.sendToNightShift("PLAT-8");
        // Labelled and In Progress is night-shift's own work: "already", not an error.
        if (labels.length && state.name === "In Progress") await expect(sent).resolves.toEqual({ result: "already" });
        else await expect(sent).rejects.toThrow("off for To Do and In Progress");
        expect(sendWrites(calls)).toHaveLength(0);
      }
    }
  });

  it("skips labelled issues night-shift is working on (In Progress)", async () => {
    const inProgress = { name: "In Progress", type: "started", color: "#0f0" };
    const { w, calls } = await watcher({ nodes: [issueNode("PLAT-1", "PLAT", ["night-shift-ready"], inProgress)] });
    expect(await w.sendToNightShift("PLAT-1")).toEqual({ result: "already" });
    expect(sendWrites(calls)).toHaveLength(0);
  });

  it("re-sends labelled issues that are waiting in any other state", async () => {
    for (const state of [
      { name: "Nightshift Waiting", type: "started", color: "#f80" },
      { name: "Blocked", type: "started", color: "#f00" },
      { name: "In Review", type: "started", color: "#00f" },
    ]) {
      const { w, calls } = await watcher({ nodes: [issueNode("PLAT-1", "PLAT", ["night-shift-ready"], state)] });
      expect((await w.sendToNightShift("PLAT-1")).result).toBe("sent");
      expect(sendWrites(calls)[0]!.variables.input).toMatchObject({ stateId: "todo-PLAT", assigneeId: "user-me" });
      expect(w.state().items[0]!.labels.filter((l) => l === "night-shift-ready")).toHaveLength(1);
    }
  });

  it("refuses issues that aren't queued", async () => {
    const { w } = await watcher({ nodes: [] });
    await expect(w.sendToNightShift("PLAT-404")).rejects.toThrow("isn't in the queue");
  });

  it("explains a read-only key and changes nothing locally", async () => {
    const blocked = { name: "Blocked", type: "started", color: "#f00" };
    const { w } = await watcher({ nodes: [issueNode("PLAT-1", "PLAT", [], blocked)], mutationError: "Forbidden: insufficient permission" });
    await expect(w.sendToNightShift("PLAT-1")).rejects.toThrow("needs Write access");
    expect(w.state().items[0]!.labels).not.toContain("night-shift-ready");
  });
});

describe("blocked alerts", () => {
  const blocked = { name: "Blocked", type: "started", color: "#f00" };
  const inProgress = { name: "In Progress", type: "started", color: "#0f0" };

  /** A watcher on a real SeenStore whose Linear answers can change between polls. */
  function alerting() {
    const seen = new SeenStore(openDb(":memory:"));
    const notes: PlannedNotification[] = [];
    let nodes: unknown[] = [];
    const w = new QueueWatcher({
      apiKey: "lin_api_secret",
      prs: () => [],
      branchesMatching: async () => new Map(),
      fetch: ((url: string, init: RequestInit) => fakeLinear({ nodes }).fetch(url, init)) as unknown as typeof fetch,
      seen,
      notify: (n) => notes.push(n),
      dashboardUrl: "http://localhost:7896",
    });
    const poll = async (next: unknown[]) => {
      nodes = next;
      await w.poll();
      w.stop();
    };
    return { notes, poll };
  }

  it("notifies once when my ticket moves to Blocked, even with a PR", async () => {
    const { notes, poll } = alerting();
    const withPr = (state: typeof blocked) => ({
      ...issueNode("PLAT-1", "PLAT", [], state),
      attachments: { nodes: [{ url: "https://github.com/CloudSpot/cloudspot/pull/9", title: "PR", metadata: { status: "open" } }] },
    });
    await poll([withPr(inProgress)]);
    expect(notes).toEqual([]);
    await poll([withPr(blocked)]);
    expect(notes).toEqual([{ kind: "summary", title: "PLAT-1 moved to Blocked", message: "Issue PLAT-1", url: "https://linear.app/x/issue/PLAT-1" }]);
    await poll([withPr(blocked)]);
    expect(notes).toHaveLength(1);
  });

  it("notifies again after it leaves Blocked and comes back", async () => {
    const { notes, poll } = alerting();
    await poll([issueNode("PLAT-1", "PLAT")]);
    await poll([issueNode("PLAT-1", "PLAT", [], blocked)]);
    await poll([issueNode("PLAT-1", "PLAT", [], inProgress)]);
    await poll([issueNode("PLAT-1", "PLAT", [], blocked)]);
    expect(notes.map((n) => n.title)).toEqual(["PLAT-1 moved to Blocked", "PLAT-1 moved to Blocked"]);
  });

  it("ignores tickets that aren't assigned to me", async () => {
    const { notes, poll } = alerting();
    await poll([]);
    await poll([{ ...issueNode("PLAT-2", "PLAT", [], blocked), assignee: { name: "sam", isMe: false } }]);
    expect(notes).toEqual([]);
  });

  it("lists my blocked tickets in the state, PR or not, for the pill and banner", async () => {
    const withPr = {
      ...issueNode("PLAT-3", "PLAT", [], blocked),
      attachments: { nodes: [{ url: "https://github.com/CloudSpot/cloudspot/pull/9", title: "PR", metadata: { status: "open" } }] },
    };
    const { w } = await watcher({
      nodes: [
        issueNode("PLAT-1", "PLAT", [], blocked),
        withPr,
        issueNode("PLAT-2", "PLAT", [], inProgress),
        { ...issueNode("PLAT-4", "PLAT", [], blocked), assignee: { name: "sam", isMe: false } },
      ],
    });
    expect(w.state().blocked.map((b) => [b.id, b.state, b.hasPr])).toEqual([
      ["PLAT-1", "Blocked", false],
      ["PLAT-3", "Blocked", true],
    ]);
  });

  it("collapses several blocked tickets on the first poll into one", async () => {
    const { notes, poll } = alerting();
    await poll([issueNode("PLAT-1", "PLAT", [], blocked), issueNode("PLAT-2", "PLAT", [], blocked)]);
    expect(notes).toEqual([
      { kind: "summary", title: "2 of your tickets are blocked", message: "PLAT-1, PLAT-2", url: "http://localhost:7896/queue" },
    ]);
  });
});

describe("branch lookup focus gating", () => {
  it("skips the GitHub lookup while no page is focused, and runs it on refocus", async () => {
    let lookups = 0;
    let active = false;
    const w = new QueueWatcher({
      apiKey: "lin_api_secret",
      prs: () => [],
      branchesMatching: async () => (lookups++, new Map()),
      githubActive: () => active,
      fetch: fakeLinear({ nodes: [issueNode("PLAT-1", "PLAT")] }).fetch,
    });
    await w.poll();
    w.stop();
    expect(lookups).toBe(0);
    active = true;
    await w.refreshBranches();
    expect(lookups).toBe(1);
  });
});

describe("PR ticket states", () => {
  const pr = (number: number, tickets: string[], state: "open" | "closed" = "open") =>
    ({ number, state, tickets: tickets.map((id) => ({ id, title: null, url: `https://linear.app/x/issue/${id}` })), ticketHints: [] }) as never;

  it("gives every open PR's ticket its Linear state, looking up the ones the queue doesn't have", async () => {
    const linear = fakeLinear({
      nodes: [issueNode("PLAT-1", "PLAT", [], { name: "Blocked", type: "started", color: "#f00" })],
      tickets: { "GRO-9": { name: "In Review", type: "started", color: "#0af" } },
    });
    const w = new QueueWatcher({
      apiKey: "lin_api_secret",
      prs: () => [pr(1, ["PLAT-1"]), pr(2, ["GRO-9", "GRO-404"]), pr(3, ["GRO-7"], "closed")],
      branchesMatching: async () => new Map(),
      fetch: linear.fetch,
    });
    await w.poll();
    w.stop();
    expect(w.state().ticketStates).toEqual({
      "PLAT-1": { name: "Blocked", type: "started", color: "#f00" },
      "GRO-9": { name: "In Review", type: "started", color: "#0af" },
    });
    const lookup = linear.calls.find((c) => c.query.includes("issue(id:"))!;
    expect(lookup.query).toContain('"GRO-9"');
    expect(lookup.query).toContain('"GRO-404"');
    expect(lookup.query).not.toContain('"PLAT-1"');
    expect(lookup.query).not.toContain('"GRO-7"');
  });
});
