import { describe, expect, it } from "vitest";
import {
  COOLDOWN_MAX_MS,
  COOLDOWN_MIN_MS,
  checksRollup,
  latestOpinions,
  mapLimit,
  type RestPull,
  type RestSearchItem,
  rateLimitWait,
  restPr,
  reviewDecision,
} from "./ghRest.ts";

const review = (login: string, state: string, at: string) => ({ user: { login }, state, submitted_at: `2026-12-01T${at}:00Z` });

describe("latestOpinions", () => {
  it("keeps each reviewer's latest approval or change request, ignoring comments", () => {
    expect(
      latestOpinions([
        review("sam", "CHANGES_REQUESTED", "10:00"),
        review("sam", "COMMENTED", "10:05"),
        review("sam", "APPROVED", "10:10"),
        review("ana", "COMMENTED", "10:00"),
        review("lee", "APPROVED", "09:00"),
      ]),
    ).toEqual([
      { login: "lee", state: "APPROVED" },
      { login: "sam", state: "APPROVED" },
    ]);
  });

  it("names bots the way GraphQL does", () => {
    expect(latestOpinions([review("github-actions[bot]", "APPROVED", "10:00")])).toEqual([{ login: "github-actions", state: "APPROVED" }]);
  });

  it("drops an opinion that was later dismissed, and sorts by time not by order given", () => {
    expect(latestOpinions([review("sam", "DISMISSED", "11:00"), review("sam", "APPROVED", "10:00")])).toEqual([]);
  });
});

describe("reviewDecision", () => {
  it("prefers changes requested, then approved; open with neither needs review", () => {
    expect(reviewDecision([{ login: "a", state: "APPROVED" }, { login: "b", state: "CHANGES_REQUESTED" }])).toBe("CHANGES_REQUESTED");
    expect(reviewDecision([{ login: "a", state: "APPROVED" }])).toBe("APPROVED");
    expect(reviewDecision([])).toBe("REVIEW_REQUIRED");
  });
});

describe("checksRollup", () => {
  const done = (conclusion: string) => ({ status: "completed", conclusion });
  const none = { state: "pending" as const, total_count: 0 };

  it("is null with no checks at all (a combined status of 0 is 'pending' but means nothing)", () => {
    expect(checksRollup([], none)).toBeNull();
  });

  it("fails on any failed run, then pends on any unfinished one, else succeeds", () => {
    expect(checksRollup([done("success"), { status: "in_progress", conclusion: null }, done("failure")], none)).toBe("FAILURE");
    expect(checksRollup([done("success"), { status: "queued", conclusion: null }], none)).toBe("PENDING");
    expect(checksRollup([done("success"), done("skipped"), done("neutral")], none)).toBe("SUCCESS");
    expect(checksRollup([done("cancelled")], none)).toBe("FAILURE");
  });

  it("counts only each check's latest run, so runs cancelled by a re-trigger don't fail it", () => {
    const run = (name: string, conclusion: string, at: string) => ({ name, status: "completed", conclusion, started_at: `2026-12-02T${at}:00Z` });
    expect(checksRollup([run("Lint", "cancelled", "11:58"), run("Lint", "success", "11:59"), run("Score", "success", "11:59")], none)).toBe("SUCCESS");
    expect(checksRollup([run("Lint", "success", "11:58"), run("Lint", "failure", "11:59")], none)).toBe("FAILURE");
  });

  it("folds in legacy commit statuses", () => {
    expect(checksRollup([done("success")], { state: "pending", total_count: 1 })).toBe("PENDING");
    expect(checksRollup([], { state: "error", total_count: 1 })).toBe("ERROR");
    expect(checksRollup([], { state: "success", total_count: 2 })).toBe("SUCCESS");
  });
});

describe("restPr", () => {
  const item: RestSearchItem = {
    number: 8056,
    title: "feat(media-server): connect to Postgres",
    body: "## Summary\nConnects at boot.\n\n## Test plan\n- x",
    html_url: "https://github.com/CloudSpot/cloudspot/pull/8056",
    state: "open",
    created_at: "2026-12-02T10:00:00Z",
    updated_at: "2026-12-02T11:00:00Z",
    closed_at: null,
    labels: [{ name: "risk:2" }],
    comments: 3,
    pull_request: { merged_at: null },
  };
  const pull: RestPull = {
    head: { ref: "matt/plat-2288-postgres", sha: "abc" },
    base: { ref: "main" },
    draft: true,
    additions: 229,
    deletions: 1,
    changed_files: 9,
    requested_reviewers: [{ login: "sam" }],
    requested_teams: [{ name: "platform" }],
  };

  it("joins the search hit, pull details, reviews and the Linear linkback", () => {
    const linkback = {
      user: { login: "linear[bot]" },
      body: '<details><summary><a href="https://linear.app/cloudspot/issue/PLAT-2288/connect">PLAT-2288 Connect media-server</a></summary></details>',
    };
    const pr = restPr(item, pull, [review("lee", "APPROVED", "10:30")], [{ user: { login: "sam" }, body: "see PLAT-1" }, linkback], "me");
    expect(pr).toMatchObject({
      number: 8056,
      author: "me",
      tickets: [{ id: "PLAT-2288", url: "https://linear.app/cloudspot/issue/PLAT-2288/connect" }],
      ticketHints: ["PLAT-2288"],
      headRef: "matt/plat-2288-postgres",
      baseRef: "main",
      state: "open",
      isDraft: true,
      mergedAt: null,
      labels: ["risk:2"],
      additions: 229,
      changedFiles: 9,
      comments: 3,
      reviewDecision: "APPROVED",
      reviews: [{ login: "lee", state: "APPROVED" }],
      requestedReviewers: ["sam", "platform"],
      summary: "Connects at boot.",
    });
  });
});

describe("mapLimit", () => {
  it("keeps order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 5 - n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });
});

describe("rateLimitWait", () => {
  const NOW = 1_800_000_000_000;
  const err = (status: number, message: string, headers: Record<string, string> = {}) => ({ status, message, response: { headers } });
  const secondary = err(403, "You have exceeded a secondary rate limit. Please wait a few minutes");

  it("ignores errors that aren't rate limits", () => {
    expect(rateLimitWait(err(404, "Not Found"), 0, NOW)).toBeNull();
    expect(rateLimitWait(err(403, "Resource not accessible by integration"), 0, NOW)).toBeNull();
    expect(rateLimitWait(new Error("boom"), 0, NOW)).toBeNull();
  });

  it("waits a minute on a secondary limit, doubling while it repeats, up to the cap", () => {
    expect(rateLimitWait(secondary, 0, NOW)).toBe(COOLDOWN_MIN_MS);
    expect(rateLimitWait(secondary, 2, NOW)).toBe(4 * COOLDOWN_MIN_MS);
    expect(rateLimitWait(secondary, 10, NOW)).toBe(COOLDOWN_MAX_MS);
  });

  it("honours Retry-After when it's longer", () => {
    expect(rateLimitWait(err(429, "", { "retry-after": "300" }), 0, NOW)).toBe(300_000);
  });

  it("waits out an exhausted primary budget until its reset", () => {
    const reset = String((NOW + 120_000) / 1000);
    expect(rateLimitWait(err(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), 0, NOW)).toBe(121_000);
  });
});
