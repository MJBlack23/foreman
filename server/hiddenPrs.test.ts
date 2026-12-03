import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { pr } from "../core/fixtures.ts";
import type { PlannedNotification } from "../core/seen.ts";
import { openDb } from "./db.ts";
import type { GitHub } from "./github.ts";
import { HiddenPrsStore, hiddenPrRoutes } from "./hiddenPrs.ts";
import { Poller } from "./poller.ts";
import { PrefsStore } from "./prefs.ts";
import { SeenStore } from "./store.ts";

const ORIGIN = "http://localhost:7896";

describe("HiddenPrsStore", () => {
  it("hides and unhides PRs and rejects odd numbers", () => {
    const store = new HiddenPrsStore(openDb(":memory:"));
    expect(store.set(7475, true)).toBe(true);
    expect(store.set(12, true)).toBe(true);
    expect(store.set(12, true)).toBe(true);
    expect(store.set(0, true)).toBe(false);
    expect(store.set(1.5, true)).toBe(false);
    expect(store.list()).toEqual([12, 7475]);
    store.set(7475, false);
    expect(store.list()).toEqual([12]);
  });

  it("keeps hidden PRs across reopening a file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "db-")), "foreman.db");
    const a = openDb(path);
    new HiddenPrsStore(a).set(42, true);
    a.close();
    const b = openDb(path);
    expect(new HiddenPrsStore(b).list()).toEqual([42]);
    b.close();
  });
});

describe("hidden PRs API", () => {
  function setup() {
    const store = new HiddenPrsStore(openDb(":memory:"));
    const app = new Hono();
    let changes = 0;
    hiddenPrRoutes(app, store, [ORIGIN], () => changes++);
    const post = (body: unknown, origin: string | null = ORIGIN) =>
      app.request("/api/prs/hidden", {
        method: "POST",
        headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
        body: JSON.stringify(body),
      });
    return { app, post, changes: () => changes };
  }

  it("hides and unhides from the dashboard's origin only", async () => {
    const { app, post, changes } = setup();
    expect((await post({ number: 7, hidden: true }, "https://evil.test")).status).toBe(403);
    expect((await post({ number: 7, hidden: true }, null)).status).toBe(403);
    expect(changes()).toBe(0);
    expect(await (await post({ number: 7, hidden: true })).json()).toEqual({ hidden: [7] });
    expect(await (await app.request("/api/prs/hidden")).json()).toEqual({ hidden: [7] });
    expect(await (await post({ number: 7, hidden: false })).json()).toEqual({ hidden: [] });
    expect(changes()).toBe(2);
  });

  it("rejects bad input", async () => {
    const { post, changes } = setup();
    expect((await post({ number: 7 })).status).toBe(400);
    expect((await post({ number: "7", hidden: true })).status).toBe(400);
    expect((await post({ number: -1, hidden: true })).status).toBe(400);
    expect(changes()).toBe(0);
  });
});

describe("Poller with hidden PRs", () => {
  it("lists hidden PRs in the snapshot, doesn't notify for them, and doesn't count their events as new", async () => {
    const mergedAt = new Date(Date.now() - 60_000).toISOString();
    const prs = [pr({ number: 1, headRef: "a", mergedAt, closedAt: mergedAt, updatedAt: mergedAt }), pr({ number: 2, headRef: "b", mergedAt, closedAt: mergedAt, updatedAt: mergedAt })];
    const gh = {
      rateLimits: {},
      budgetLow: () => false,
      keepOnly: () => {},
      login: async () => "me",
      searchPrs: async (author: string, q: string) => (author === "me" && q.startsWith("is:closed") ? prs : []),
      mergedAtSince: async () => [],
      workflowRuns: async () => [],
      jobs: async () => [],
    } as unknown as GitHub;
    const db = openDb(":memory:");
    const hidden = new HiddenPrsStore(db);
    hidden.set(1, true);
    const seen = new SeenStore(db);
    const sent: PlannedNotification[] = [];
    const p = new Poller(gh, seen, new PrefsStore(db), (n) => sent.push(n), ORIGIN, hidden);

    await p.tick();

    const snap = p.snapshot();
    expect(snap.hiddenPrs).toEqual([1]);
    expect(snap.prs.map((x) => x.number).sort()).toEqual([1, 2]);
    expect(snap.events.filter((e) => e.isNew).map((e) => e.prNumber)).toEqual([2]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toContain("#2");
    // The hidden PR's event is marked notified, so unhiding it later doesn't replay it.
    expect(seen.notifiedIds().has("merged:1")).toBe(true);
  });
});
