// Turning GitHub REST replies into a GhPr: the parts GraphQL used to work out for us.
import { extractSummary } from "./pr.ts";
import { attachedTickets, ticketHints } from "./tickets.ts";
import type { AuthorKey, ChecksState, GhPr, GhReview, ReviewDecision } from "./types.ts";

/** One hit from GET /search/issues (a PR, as an issue). */
export interface RestSearchItem {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
  draft?: boolean;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  labels: { name: string }[];
  comments: number;
  pull_request?: { merged_at: string | null };
}

/** GET /repos/{owner}/{repo}/pulls/{n}: only the fields search doesn't have. */
export interface RestPull {
  head: { ref: string; sha: string };
  base: { ref: string };
  draft: boolean;
  additions: number;
  deletions: number;
  changed_files: number;
  requested_reviewers: { login: string }[];
  requested_teams: { name: string }[];
}

export interface RestReview {
  user: { login: string } | null;
  state: string;
  submitted_at?: string | null;
}

export interface RestComment {
  user: { login: string } | null;
  body: string | null;
}

export interface RestCheckRun {
  name?: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
}

/** GET /commits/{sha}/status: the combined legacy commit status. */
export interface RestCombinedStatus {
  state: "success" | "failure" | "error" | "pending";
  total_count: number;
}

/**
 * Each reviewer's latest approving or change-requesting review, like GraphQL's
 * latestOpinionatedReviews. A later dismissal cancels an earlier opinion;
 * plain comments don't count.
 */
export function latestOpinions(reviews: RestReview[]): GhReview[] {
  const latest = new Map<string, string>();
  const ordered = [...reviews].sort((a, b) => Date.parse(a.submitted_at ?? "") - Date.parse(b.submitted_at ?? ""));
  for (const r of ordered) {
    if (!r.user) continue;
    const login = botless(r.user.login);
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") latest.set(login, r.state);
    else if (r.state === "DISMISSED") latest.delete(login);
  }
  return [...latest].map(([login, state]) => ({ login, state }));
}

/** REST names bots "github-actions[bot]"; GraphQL, and so the rest of Foreman, says "github-actions". */
const botless = (login: string) => login.replace(/\[bot\]$/, "");

/**
 * REST has no reviewDecision. Changes requested by anyone wins, then any
 * approval, else it still needs review (main requires one, open or closed, as
 * GraphQL reports it). It can't see rules like "two approvals".
 */
export function reviewDecision(opinions: GhReview[]): ReviewDecision {
  if (opinions.some((r) => r.state === "CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
  if (opinions.some((r) => r.state === "APPROVED")) return "APPROVED";
  return "REVIEW_REQUIRED";
}

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);

/**
 * GraphQL's statusCheckRollup from check runs plus the combined commit status:
 * any failure fails, then anything unfinished is pending, else success.
 * Only each check's latest run counts: a workflow re-triggered on the same
 * commit cancels its earlier runs, and those don't fail the commit.
 * Null when the commit has no checks at all.
 */
export function checksRollup(all: RestCheckRun[], status: RestCombinedStatus | null): ChecksState {
  const latest = new Map<string, RestCheckRun>();
  all.forEach((r, i) => {
    const key = r.name ?? `#${i}`;
    const prev = latest.get(key);
    if (!prev || Date.parse(r.started_at ?? "") >= Date.parse(prev.started_at ?? "")) latest.set(key, r);
  });
  const runs = [...latest.values()];
  const legacy = status && status.total_count > 0 ? status.state : null;
  if (!runs.length && !legacy) return null;
  if (legacy === "error") return "ERROR";
  if (legacy === "failure" || runs.some((r) => r.status === "completed" && FAILED.has(r.conclusion ?? ""))) return "FAILURE";
  if (legacy === "pending" || runs.some((r) => r.status !== "completed")) return "PENDING";
  return "SUCCESS";
}

/** A PR from its search hit, its pull details, reviews and first comments. Checks are filled in separately. */
export function restPr(
  item: RestSearchItem,
  pull: RestPull,
  reviews: RestReview[],
  firstComments: RestComment[],
  author: AuthorKey,
): Omit<GhPr, "checks"> {
  const open = item.state === "open";
  const opinions = latestOpinions(reviews);
  return {
    number: item.number,
    author,
    // Linear's GitHub integration posts a linkback comment, first or second on the PR.
    tickets: attachedTickets(
      firstComments.filter((c) => /linear/i.test(c.user?.login ?? "")).map((c) => c.body ?? ""),
      item.body,
    ),
    ticketHints: ticketHints(item.title, pull.head.ref),
    title: item.title,
    htmlUrl: item.html_url,
    headRef: pull.head.ref,
    baseRef: pull.base.ref,
    state: open ? "open" : "closed",
    isDraft: pull.draft,
    createdAt: item.created_at,
    mergedAt: item.pull_request?.merged_at ?? null,
    closedAt: item.closed_at,
    updatedAt: item.updated_at,
    labels: item.labels.map((l) => l.name),
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changed_files,
    comments: item.comments,
    reviewDecision: reviewDecision(opinions),
    reviews: opinions,
    requestedReviewers: [...pull.requested_reviewers.map((u) => botless(u.login)), ...pull.requested_teams.map((t) => t.name)],
    summary: extractSummary(item.body),
  };
}

/** Run `fn` over `items`, at most `limit` at a time, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ── Backing off when GitHub says slow down ──────────────────────────────────

/** First wait after a secondary limit, when GitHub doesn't send Retry-After. Doubles on each repeat. */
export const COOLDOWN_MIN_MS = 60_000;
export const COOLDOWN_MAX_MS = 15 * 60_000;

interface GhError {
  status?: number;
  message?: string;
  response?: { headers?: Record<string, string | number | undefined> };
}

/**
 * How long to stop calling GitHub after this error, or null when it isn't a
 * rate limit. Follows GitHub's advice: honour Retry-After, wait out an
 * exhausted primary budget until its reset, otherwise wait at least a minute
 * and back off exponentially while it keeps happening (`strikes` so far).
 */
export function rateLimitWait(e: unknown, strikes: number, nowMs: number): number | null {
  const err = e as GhError;
  if (err?.status !== 403 && err?.status !== 429) return null;
  const h = err.response?.headers ?? {};
  const backoff = Math.min(COOLDOWN_MIN_MS * 2 ** strikes, COOLDOWN_MAX_MS);
  const retryAfter = Number(h["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.max(retryAfter * 1000, backoff);
  if (String(h["x-ratelimit-remaining"]) === "0" && h["x-ratelimit-reset"] != null) {
    return Math.max(Number(h["x-ratelimit-reset"]) * 1000 - nowMs, 0) + 1000;
  }
  if (/secondary rate limit|rate limit exceeded|abuse/i.test(err.message ?? "")) return backoff;
  return null;
}
