import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "./db.ts";
import { FocusTracker } from "./focus.ts";
import type { GitHub } from "./github.ts";
import { Poller } from "./poller.ts";
import { PrefsStore } from "./prefs.ts";
import { SeenStore } from "./store.ts";
import { RUNS_EVERY_MS } from "./config.ts";

describe("FocusTracker", () => {
  it("is active while any page is focused, and reports only flips", () => {
    const f = new FocusTracker();
    const flips: boolean[] = [];
    f.subscribe((a) => flips.push(a));
    f.set("a", false);
    f.set("b", true);
    f.set("a", true);
    f.set("b", false);
    expect(f.active).toBe(true);
    f.remove("a");
    expect(f.active).toBe(false);
    expect(flips).toEqual([true, false]);
  });
});

describe("Poller focus gating", () => {
  afterEach(() => vi.useRealTimers());

  function poller() {
    const calls = { runs: 0 };
    const gh = {
      rateLimits: {},
      budgetLow: () => false,
      keepOnly: () => {},
      login: async () => "me",
      searchPrs: async () => [],
      mergedAtSince: async () => [],
      workflowRuns: async () => (calls.runs++, []),
      jobs: async () => [],
    } as unknown as GitHub;
    const db = openDb(":memory:");
    const p = new Poller(gh, new SeenStore(db), new PrefsStore(db), () => {}, "http://localhost:7896");
    return { p, calls };
  }

  it("doesn't poll until a page is focused", async () => {
    vi.useFakeTimers();
    const { p, calls } = poller();
    p.start();
    await vi.advanceTimersByTimeAsync(RUNS_EVERY_MS * 3);
    expect(calls.runs).toBe(0);
    expect(p.snapshot().paused).toBe(true);
    p.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.runs).toBe(1);
    expect(p.snapshot().paused).toBe(false);
    p.stop();
  });

  it("stops scheduling when focus is lost and resumes when it's due", async () => {
    vi.useFakeTimers();
    const { p, calls } = poller();
    p.start();
    p.setActive(true);
    await vi.advanceTimersByTimeAsync(RUNS_EVERY_MS + 10);
    expect(calls.runs).toBe(2);
    p.setActive(false);
    await vi.advanceTimersByTimeAsync(RUNS_EVERY_MS * 5);
    expect(calls.runs).toBe(2);
    p.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.runs).toBe(3);
    p.stop();
  });

  it("waits out the rest of the interval after a short blur", async () => {
    vi.useFakeTimers();
    const { p, calls } = poller();
    p.start();
    p.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    p.setActive(false);
    p.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.runs).toBe(1);
    await vi.advanceTimersByTimeAsync(RUNS_EVERY_MS);
    expect(calls.runs).toBe(2);
    p.stop();
  });
});
