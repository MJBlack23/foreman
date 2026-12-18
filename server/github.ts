import { execFileSync } from "node:child_process";
import { Octokit } from "@octokit/rest";
import {
  checksRollup,
  mapLimit,
  rateLimitWait,
  type RestCheckRun,
  type RestCombinedStatus,
  type RestComment,
  type RestPull,
  type RestReview,
  type RestSearchItem,
  restPr,
} from "../core/ghRest.ts";
import { NIGHT_SHIFT_APPROVED_LABEL, NIGHT_SHIFT_REVIEW_LABEL } from "../core/pr.ts";
import type { AuthorKey, ChecksState, GhJob, GhPr, GhRun, RateBucket, RateLimits } from "../core/types.ts";
import { REPO_NAME, REPO_OWNER, WORKFLOW_FILE } from "./config.ts";

/** Read the token from the gh CLI. Kept in memory only. */
export function ghToken(): string {
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("Could not get a token from `gh auth token`. Run `gh auth login` first.");
  }
}

/** PR details fetched at a time, per search. GitHub asks for modest concurrency. */
const DETAIL_CONCURRENCY = 6;

/** Pause between removing night-shift-review and adding it back in reReview. */
const RE_LABEL_DELAY_MS = 1_000;

/**
 * Thin REST client that sends If-None-Match with the last ETag for each URL.
 * A 304 reuses the cached body and does not count against the rate limit.
 *
 * Almost everything is REST: GraphQL's budget is shared with every other tool
 * signed in as me (gh, GitLens, …) and has no free 304s. Only the branch
 * lookup, one point a call, still uses GraphQL.
 */
export class GitHub {
  private octokit: Octokit;
  private cache = new Map<string, { etag: string; data: unknown }>();
  /** Per PR: details as of its updated_at, so unchanged PRs cost no requests at all. */
  private prDetails = new Map<number, { updatedAt: string; pr: Omit<GhPr, "checks">; headSha: string }>();
  /** Finished check states by commit; unfinished ones are asked again each poll. */
  private checksBySha = new Map<string, ChecksState>();
  /** Last seen budget per bucket: core and search from REST headers, graphql from the query. */
  rateLimits: RateLimits = {};
  /** No GitHub calls before this (ms), after GitHub said slow down. Saved, so a restart doesn't retry early. */
  private cooldownUntil = 0;
  /** Rate-limit errors in a row, for the exponential backoff. */
  private strikes = 0;
  /** The manual kill switch: off, no call reaches GitHub at all. */
  enabled = true;

  constructor(
    token: string,
    private cooldownStore?: { load(): { until: number; strikes: number } | undefined; save(v: { until: number; strikes: number }): void },
  ) {
    const saved = cooldownStore?.load();
    if (saved) {
      this.cooldownUntil = saved.until;
      this.strikes = saved.strikes;
    }
    this.octokit = new Octokit({
      auth: token,
      userAgent: "foreman",
      // Octokit logs every request, and logs 304 "not modified" replies (our ETag
      // cache hits) as errors. Keep the terminal for real warnings and errors.
      log: {
        debug: () => {},
        info: () => {},
        warn: console.warn,
        error: (msg: unknown, ...rest: unknown[]) => {
          if (typeof msg === "string" && / - 304 with id /.test(msg)) return;
          // SHA → PR lookups for commits not in this repo are expected misses.
          if (typeof msg === "string" && /\/commits\/[0-9a-f]{40}\/pulls - 422 /.test(msg)) return;
          console.error(msg, ...rest);
        },
      },
    });
  }

  /** When GitHub's rate-limit pause ends, or null when there's none. */
  get cooldownEndsAt(): string | null {
    return Date.now() < this.cooldownUntil ? new Date(this.cooldownUntil).toISOString() : null;
  }

  /** Throws instead of calling GitHub while switched off or in a rate-limit cooldown. */
  private checkCooldown() {
    if (!this.enabled) throw new Error("GitHub polling is switched off");
    if (Date.now() < this.cooldownUntil) throw new Error(cooldownMessage(this.cooldownUntil));
  }

  /** Starts (or lengthens) the cooldown when `e` is a rate limit; returns the error to throw. */
  private onError(e: unknown): unknown {
    const wait = rateLimitWait(e, this.strikes, Date.now());
    if (wait == null) return e;
    this.strikes++;
    this.cooldownUntil = Date.now() + wait;
    this.cooldownStore?.save({ until: this.cooldownUntil, strikes: this.strikes });
    console.warn(`[github] rate limited (${(e as Error).message.split(".")[0]}); pausing GitHub calls until ${new Date(this.cooldownUntil).toLocaleTimeString()}`);
    return new Error(cooldownMessage(this.cooldownUntil));
  }

  private onSuccess() {
    if (!this.strikes) return;
    this.strikes = 0;
    this.cooldownStore?.save({ until: 0, strikes: 0 });
  }

  async get<T>(route: string, params: Record<string, unknown> = {}): Promise<T> {
    this.checkCooldown();
    const key = route + JSON.stringify(params);
    const cached = this.cache.get(key);
    try {
      const res = await this.octokit.request(route, {
        ...params,
        headers: cached ? { "if-none-match": cached.etag } : {},
      });
      this.noteRateLimit(res.headers);
      const etag = res.headers.etag;
      if (etag) this.cache.set(key, { etag, data: res.data });
      this.onSuccess();
      return res.data as T;
    } catch (e) {
      const err = e as { status?: number; response?: { headers?: Record<string, string> } };
      if (err.status === 304 && cached) {
        this.noteRateLimit(err.response?.headers);
        this.onSuccess();
        return cached.data as T;
      }
      throw this.onError(e);
    }
  }

  forget(route: string, params: Record<string, unknown> = {}) {
    this.cache.delete(route + JSON.stringify(params));
  }

  private noteRateLimit(headers: Record<string, unknown> | undefined) {
    const bucket = headers?.["x-ratelimit-resource"];
    if (bucket !== "core" && bucket !== "search") return;
    const remaining = headers!["x-ratelimit-remaining"];
    const limit = headers!["x-ratelimit-limit"];
    const reset = headers!["x-ratelimit-reset"];
    if (remaining == null || limit == null || reset == null) return;
    this.rateLimits[bucket] = {
      remaining: Number(remaining),
      limit: Number(limit),
      resetAt: new Date(Number(reset) * 1000).toISOString(),
    };
  }

  /** Whether `bucket` has fewer than `need` calls left before its reset. Unknown counts as fine. */
  budgetLow(bucket: RateBucket, need: number): boolean {
    const rl = this.rateLimits[bucket];
    return !!rl && rl.remaining < need && Date.parse(rl.resetAt) > Date.now();
  }

  async login(): Promise<string> {
    const user = await this.get<{ login: string }>("GET /user");
    return user.login;
  }

  /**
   * One author's PRs matching `query`: a REST search (its own 30-a-minute
   * bucket), then details for the PRs that changed since last time. Details
   * are conditional requests, so even those are usually free 304s.
   */
  async searchPrs(author: AuthorKey, query: string): Promise<GhPr[]> {
    const res = await this.get<{ items: RestSearchItem[] }>("GET /search/issues", {
      q: `repo:${REPO_OWNER}/${REPO_NAME} is:pr ${AUTHOR_QUERY[author]} ${query}`,
      sort: "updated",
      order: "desc",
      per_page: 100,
    });
    const items = res.items.filter((i) => i.pull_request);
    return mapLimit(items, DETAIL_CONCURRENCY, (i) => this.prFromSearch(i, author));
  }

  private async prFromSearch(item: RestSearchItem, author: AuthorKey): Promise<GhPr> {
    const repo = { owner: REPO_OWNER, repo: REPO_NAME };
    let d = this.prDetails.get(item.number);
    // Pushes, reviews, review requests, labels and comments all bump updated_at.
    if (!d || d.updatedAt !== item.updated_at) {
      const [pull, reviews, comments] = await Promise.all([
        this.get<RestPull>("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...repo, pull_number: item.number }),
        this.get<RestReview[]>("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { ...repo, pull_number: item.number, per_page: 100 }),
        item.comments
          ? this.get<RestComment[]>("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...repo, issue_number: item.number, per_page: 2 })
          : Promise.resolve([] as RestComment[]),
      ]);
      d = { updatedAt: item.updated_at, pr: restPr(item, pull, reviews, comments, author), headSha: pull.head.sha };
      this.prDetails.set(item.number, d);
    }
    return { ...d.pr, checks: await this.checks(d.headSha, item.state === "open") };
  }

  /**
   * The head commit's rollup. Open PRs ask every poll, so a re-run shows up
   * (conditional requests: free while nothing changed); closed ones ask once.
   */
  private async checks(sha: string, open: boolean): Promise<ChecksState> {
    if (!open && this.checksBySha.has(sha)) return this.checksBySha.get(sha)!;
    const repo = { owner: REPO_OWNER, repo: REPO_NAME, ref: sha };
    const [runs, status] = await Promise.all([this.checkRuns(sha), this.get<RestCombinedStatus>("GET /repos/{owner}/{repo}/commits/{ref}/status", repo)]);
    const state = checksRollup(runs, status);
    this.checksBySha.set(sha, state);
    return state;
  }

  private async checkRuns(sha: string): Promise<RestCheckRun[]> {
    const out: RestCheckRun[] = [];
    for (let page = 1; page <= 5; page++) {
      const res = await this.get<{ total_count: number; check_runs: RestCheckRun[] }>("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
        owner: REPO_OWNER,
        repo: REPO_NAME,
        ref: sha,
        per_page: 100,
        page,
      });
      out.push(...res.check_runs);
      if (out.length >= res.total_count || res.check_runs.length < 100) break;
    }
    return out;
  }

  /** merged_at of every PR by `author` merged since `since` (YYYY-MM-DD), paging through REST search (1,000 results at most). */
  async mergedAtSince(author: AuthorKey, since: string, cap = 1000): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; out.length < cap; page++) {
      const res = await this.get<{ total_count: number; items: RestSearchItem[] }>("GET /search/issues", {
        q: `repo:${REPO_OWNER}/${REPO_NAME} is:pr is:merged ${AUTHOR_QUERY[author]} merged:>=${since}`,
        sort: "created",
        order: "desc",
        per_page: 100,
        page,
      });
      for (const i of res.items) if (i.pull_request?.merged_at) out.push(i.pull_request.merged_at);
      if (res.items.length < 100 || page * 100 >= Math.min(res.total_count, cap)) break;
    }
    return out;
  }

  /** Forget PR details and check states for PRs no longer shown, so the caches don't grow forever. */
  keepOnly(numbers: Set<number>) {
    const shas = new Set<string>();
    for (const [n, d] of this.prDetails) {
      if (numbers.has(n)) shas.add(d.headSha);
      else this.prDetails.delete(n);
    }
    for (const sha of this.checksBySha.keys()) if (!shas.has(sha)) this.checksBySha.delete(sha);
  }

  /**
   * Branches whose names contain each search term (case-insensitive substring),
   * in one GraphQL call. Callers filter the loose matches.
   */
  async branchesMatching(terms: string[]): Promise<Map<string, { name: string; url: string; committedAt: string | null }[]>> {
    const out = new Map<string, { name: string; url: string; committedAt: string | null }[]>();
    if (!terms.length) return out;
    this.checkCooldown();
    if (this.budgetLow("graphql", 50)) throw new Error(`GraphQL budget nearly used up until ${this.rateLimits.graphql!.resetAt}; skipping the branch lookup`);
    const fields = terms
      .map((_, i) => `b${i}: refs(refPrefix: "refs/heads/", query: $t${i}, first: 10) { nodes { name target { ... on Commit { committedDate } } } }`)
      .join("\n");
    const vars = terms.map((_, i) => `$t${i}: String!`).join(", ");
    const query = `query(${vars}) { rateLimit { remaining limit resetAt } repository(owner: "${REPO_OWNER}", name: "${REPO_NAME}") { ${fields} } }`;
    type Refs = { nodes: { name: string; target: { committedDate?: string } | null }[] };
    let res: { rateLimit: RateLimits["graphql"]; repository: Record<string, Refs> };
    try {
      res = await this.octokit.graphql(query, Object.fromEntries(terms.map((t, i) => [`t${i}`, t])));
    } catch (e) {
      throw this.onError(e);
    }
    this.onSuccess();
    if (res.rateLimit) this.rateLimits.graphql = res.rateLimit;
    terms.forEach((t, i) => {
      const nodes = res.repository[`b${i}`]?.nodes ?? [];
      out.set(
        t,
        nodes.map((n) => ({
          name: n.name,
          url: `https://github.com/${REPO_OWNER}/${REPO_NAME}/tree/${n.name.split("/").map(encodeURIComponent).join("/")}`,
          committedAt: n.target?.committedDate ?? null,
        })),
      );
    });
    return out;
  }

  /**
   * Starts night-shift's review again: removes night-shift-review and adds it
   * back, so GitHub sends a fresh `labeled` event to the review task. Reads the
   * labels live first, so a review that just started (and took the label off)
   * or just approved isn't kicked again.
   */
  async reReview(number: number): Promise<"started" | "not-labelled" | "approved"> {
    this.checkCooldown();
    const repo = { owner: REPO_OWNER, repo: REPO_NAME, issue_number: number };
    try {
      const { data } = await this.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/labels", { ...repo, per_page: 100 });
      const names = data.map((l) => l.name);
      if (names.includes(NIGHT_SHIFT_APPROVED_LABEL)) return "approved";
      if (!names.includes(NIGHT_SHIFT_REVIEW_LABEL)) return "not-labelled";
      await this.octokit.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", { ...repo, name: NIGHT_SHIFT_REVIEW_LABEL });
      // Let the removal land on its own before the label goes back on, so GitHub
      // records (and sends) the unlabel and the new label as separate events.
      await new Promise((r) => setTimeout(r, RE_LABEL_DELAY_MS));
      await this.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", { ...repo, labels: [NIGHT_SHIFT_REVIEW_LABEL] });
      this.onSuccess();
      return "started";
    } catch (e) {
      throw this.onError(e);
    }
  }

  async workflowRuns(): Promise<GhRun[]> {
    const res = await this.get<{ workflow_runs: RawRun[] }>(
      "GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs",
      { owner: REPO_OWNER, repo: REPO_NAME, workflow_id: WORKFLOW_FILE, event: "pull_request", per_page: 40 },
    );
    return res.workflow_runs.map(toRun);
  }

  async jobs(runId: number): Promise<GhJob[]> {
    const res = await this.get<{ jobs: RawJob[] }>("GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", {
      owner: REPO_OWNER,
      repo: REPO_NAME,
      run_id: runId,
      per_page: 50,
    });
    return res.jobs.map(toJob);
  }
}

/** Search qualifier per author. The Claude GitHub app's PRs are authored by claude[bot]. */
const AUTHOR_QUERY: Record<AuthorKey, string> = { me: "author:@me", claude: "author:app/claude", kristi: "author:kristikvenild" };

interface RawRun {
  id: number;
  run_number: number;
  head_branch: string | null;
  head_sha?: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  run_started_at?: string | null;
  updated_at: string;
  html_url: string;
  actor?: { login: string } | null;
}

interface RawJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps?: { number: number; name: string; status: string; conclusion: string | null }[];
}

function toRun(r: RawRun): GhRun {
  return {
    id: r.id,
    runNumber: r.run_number,
    headBranch: r.head_branch,
    headSha: r.head_sha ?? null,
    event: r.event,
    status: r.status ?? "queued",
    conclusion: r.conclusion,
    createdAt: r.created_at,
    runStartedAt: r.run_started_at ?? null,
    updatedAt: r.updated_at,
    htmlUrl: r.html_url,
    actor: r.actor?.login ?? null,
  };
}

function toJob(j: RawJob): GhJob {
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    htmlUrl: j.html_url ?? "",
    startedAt: j.started_at,
    completedAt: j.completed_at,
    steps: (j.steps ?? []).map((s) => ({
      number: s.number,
      name: s.name,
      status: s.status,
      conclusion: s.conclusion,
    })),
  };
}

const cooldownMessage = (untilMs: number) =>
  `GitHub asked Foreman to slow down (rate limit); no GitHub calls until ${new Date(untilMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
