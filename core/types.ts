// Shared types. The server maps GitHub REST responses into the Gh* shapes,
// runs the pure logic in core/, and pushes a Snapshot to the browser.

export type ReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
export type ChecksState = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;

export interface GhReview {
  login: string;
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED */
  state: string;
}

/**
 * Whose PRs to watch: mine (author:@me), the Claude GitHub app (author:app/claude),
 * and Kristi's open ones. Only "me" and "claude" can be picked in the options menu;
 * Kristi's PRs only show in the "Needs you" lane and never notify.
 */
export type AuthorKey = "me" | "claude" | "kristi";
export const AUTHOR_KEYS: AuthorKey[] = ["me", "claude"];
/** Authors whose open PRs are fetched only for the "Needs you" lane. */
export const TEAMMATE_KEYS: AuthorKey[] = ["kristi"];
export const AUTHOR_LABEL: Record<AuthorKey, string> = { me: "My PRs", claude: "claude[bot]", kristi: "Kristi" };

export interface Prefs {
  authors: AuthorKey[];
}

export interface Ticket {
  /** e.g. PLAT-2031 */
  id: string;
  title: string | null;
  url: string;
}

export interface GhPr {
  number: number;
  author: AuthorKey;
  /** Linear tickets attached to the PR (Linear's linkback comment or a linear.app link). */
  tickets: Ticket[];
  /** Ticket-shaped IDs in the title or branch, used when nothing is attached yet. */
  ticketHints: string[];
  title: string;
  htmlUrl: string;
  headRef: string;
  baseRef: string;
  state: "open" | "closed";
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
  labels: string[];
  additions: number;
  deletions: number;
  changedFiles: number;
  comments: number;
  reviewDecision: ReviewDecision;
  /** Latest approving / change-requesting review per reviewer. */
  reviews: GhReview[];
  /** Users or teams still asked to review. */
  requestedReviewers: string[];
  /** Combined status of the head commit's checks. */
  checks: ChecksState;
  /** The description's Summary section (markdown), or its first paragraph. */
  summary: string | null;
}

export type RunStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "waiting"
  | "requested"
  | "pending";

export interface GhRun {
  id: number;
  runNumber: number;
  headBranch: string | null;
  /** The commit the run built; image tags use it. */
  headSha: string | null;
  event: string;
  status: RunStatus | string;
  conclusion: string | null;
  createdAt: string;
  runStartedAt: string | null;
  updatedAt: string;
  htmlUrl: string;
  /** Who triggered the run (for a merge, whoever merged). */
  actor: string | null;
}

export interface GhStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface GhJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  startedAt: string | null;
  completedAt: string | null;
  steps: GhStep[];
}

export type PrStatus =
  | "open"
  | "waiting"
  | "building"
  | "failing"
  | "complete"
  | "failed"
  | "no-build"
  | "closed";

export interface FailedJobInfo {
  jobId: number;
  jobName: string;
  stepName: string | null;
  url: string;
  at: string | null;
}

export interface RunView {
  id: number;
  runNumber: number;
  htmlUrl: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  jobs: GhJob[];
  failed: FailedJobInfo | null;
}

export type ReviewState = "draft" | "approved" | "changes" | "required" | "none";

export interface ReviewSummary {
  state: ReviewState;
  approvedBy: string[];
  changesBy: string[];
  waitingOn: string[];
}

export interface PrView extends GhPr {
  deployProd: boolean;
  /** 0..5 from the risk:N label, null when unlabelled. */
  risk: number | null;
  claudeLabels: string[];
  /** Labels other than risk:*, claude-* and deploy-prod. */
  otherLabels: string[];
  review: ReviewSummary;
  status: PrStatus;
  run: RunView | null;
  /** Where the row's secondary link points: the failed job, else the run. */
  link: { label: string; url: string } | null;
}

/** A services-build run on one of my branches, for the side panel. */
export interface RunSummary {
  id: number;
  runNumber: number;
  htmlUrl: string;
  headBranch: string | null;
  status: string;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  actor: string | null;
  /** The linked PR's author; runs with no linked PR were triggered by me. */
  author: AuthorKey;
  pr: { number: number; title: string; htmlUrl: string } | null;
}

export interface JobsPayload {
  runId: number;
  fetchedAt: string;
  jobs: GhJob[];
}

export type EventKind = "merged" | "failed" | "complete";

export interface WatchEvent {
  id: string;
  kind: EventKind;
  at: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headRef: string;
  deployProd: boolean;
  /** Notification title and body, as sent. */
  title: string;
  detail: string;
  /** Where the notification click goes. */
  url: string;
  run: {
    id: number;
    number: number;
    url: string;
    status: string;
    conclusion: string | null;
    startedAt: string | null;
    /** Run time to completion, or to the failure for a failed event. */
    durationMs: number | null;
  } | null;
  failedJob: { name: string; step: string | null; url: string } | null;
  /** Services from the run's "Build <service>" jobs. */
  services: { name: string; conclusion: string | null; url: string }[];
}

export interface EventView extends WatchEvent {
  isNew: boolean;
}

/**
 * Bump when the Snapshot shape changes. The page compares it with the server's
 * so a server started from older code shows a "restart" message, not a crash.
 */
export const SNAPSHOT_SCHEMA = 11;

export type RateBucket = "core" | "search" | "graphql";
export type RateLimits = Partial<Record<RateBucket, { remaining: number; limit: number; resetAt: string }>>;

export interface Snapshot {
  schema: number;
  /** Which authors everything below is filtered to (saved on the server). */
  prefs: Prefs;
  login: string | null;
  repo: string;
  generatedAt: string;
  lastPollAt: string | null;
  /** When PRs were last fetched, and when the next fetch is due. */
  prPolledAt: string | null;
  nextPrPollAt: string | null;
  /** A poll is running right now (scheduled or manual). */
  polling: boolean;
  /** No Foreman page is focused, so GitHub polling is paused until one is. */
  paused: boolean;
  lastError: string | null;
  /** The manual kill switch (off blocks every GitHub call), and any rate-limit pause GitHub asked for. */
  github: { on: boolean; cooldownUntil: string | null };
  /** GitHub budgets as last seen: REST core, REST search, and GraphQL (shared with every tool signed in as me). */
  rateLimits: RateLimits;
  typicalMs: number | null;
  /** PR numbers shown as cards: active runs, else the most recent finished run. */
  featured: { prNumbers: number[]; mode: "active" | "last" | "none" };
  prs: PrView[];
  /** PR numbers hidden from the PR tabs (saved on the server). Their events never notify and never count as new. */
  hiddenPrs: number[];
  /** Services-build runs on my branches, newest first. */
  myRuns: RunSummary[];
  /** My runs left out of myRuns because they deployed nothing. */
  myRunsHidden: number;
  /** merged_at of my PRs over the last ~91 days, for the stats band. Null until first fetched. */
  merges: { mergedAts: string[]; fetchedAt: string } | null;
  events: EventView[];
}

// ── Cluster page (Argo CD) ────────────────────────────────────────────────

export type ClusterEnv = "prd" | "stg";
export const CLUSTER_ENVS: ClusterEnv[] = ["prd", "stg"];
export const CLUSTER_ENV_LABEL: Record<ClusterEnv, string> = { prd: "Prod", stg: "Staging" };

export interface PrRef {
  number: number;
  title: string;
  htmlUrl: string;
}

/** What the browser learns about an environment's Argo setup. Never holds a secret. */
export interface ClusterEnvInfo {
  id: ClusterEnv;
  label: string;
  host: string | null;
  configured: boolean;
  /** Variable names that are missing or empty. */
  missing: string[];
}

export type AppSync = "Synced" | "OutOfSync" | "Unknown";
export type AppHealth = "Healthy" | "Progressing" | "Degraded" | "Suspended" | "Missing" | "Unknown";

export interface ImageRef {
  service: string;
  /** Full 40-char commit SHA, or null when the tag isn't one. */
  sha: string | null;
  tag: string;
}

export interface ClusterApp {
  name: string;
  group: "svc" | "job";
  sync: AppSync;
  health: AppHealth;
  /** Infrastructure commit Argo last synced. */
  revision: string | null;
  operation: { phase: string; startedAt: string | null; message: string | null } | null;
  /** When Argo's last successful sync finished; null if none is recorded. */
  syncedAt: string | null;
  /** The image the newest pod runs (or, with no pods, the one Argo reports). */
  image: (ImageRef & { pr: PrRef | null; mixed: boolean }) | null;
  /** null until the app's resource tree has been read. */
  pods: { ready: number; total: number; restarts: number } | null;
  /** When the newest pod started: the last rollout or restart (for a job, its last run). */
  newestPodAt: string | null;
  /** Problem pods (not ready, or restarting), worst first, for the list's one-line note. */
  problem: string | null;
}

export interface ClusterPod {
  name: string;
  /** "Running", "CrashLoopBackOff", "Completed", … */
  phase: string;
  health: string | null;
  /** "1/1" */
  ready: string;
  isReady: boolean;
  restarts: number;
  createdAt: string | null;
  /** Owner chain kind directly above the pod: ReplicaSet, Job, … */
  owner: string | null;
  image: (ImageRef & { pr: PrRef | null }) | null;
}

export interface ClusterTree {
  app: string;
  pods: ClusterPod[];
  deployment: { name: string; kind: string } | null;
  /** Distinct image SHAs across pods, newest pod first. */
  shas: string[];
}

export type StreamState = "loading" | "live" | "reconnecting" | "error";

/** A tag name from the server's `tags` table (go, legacy, …). */
export type AppTag = string;

export interface ClusterAppsPayload {
  env: ClusterEnv;
  apps: ClusterApp[];
  /** App names hidden from the list (saved on the server, shared by both envs). */
  hidden: string[];
  /** Every tag an app can carry, in display order (the server's `tags` table). */
  tagNames: AppTag[];
  /** Our tags per app name (saved on the server, shared by both envs). Untagged apps are absent. */
  tags: Record<string, AppTag[]>;
  state: StreamState;
  message: string | null;
  updatedAt: string;
}

export interface ClusterTreePayload {
  tree: ClusterTree | null;
  state: StreamState;
  message: string | null;
}

export interface LogLine {
  pod: string;
  ts: string | null;
  text: string;
}

export interface DiffEntry {
  kind: string;
  name: string;
  status: "OutOfSync" | "Missing" | "Extra";
  /** Unified-style line diff of live → target, with unchanged runs collapsed. */
  patch: string;
}

export interface ImageChange {
  resource: string;
  container: string;
  from: (ImageRef & { pr: PrRef | null }) | null;
  to: (ImageRef & { pr: PrRef | null }) | null;
}

export interface SyncPreview {
  previewId: string;
  env: ClusterEnv;
  app: string;
  /** Infrastructure commit the sync is pinned to. */
  revision: string | null;
  revisionUrl: string | null;
  resources: DiffEntry[];
  images: ImageChange[];
  expiresAt: string;
}

export interface RestartPlan {
  env: ClusterEnv;
  app: string;
  deployment: string;
  pods: ClusterPod[];
  sha: string | null;
}

export type DeployState = "live" | "rolling" | "waiting" | "replaced" | "unknown";

export interface DeployTarget {
  env: ClusterEnv;
  app: string;
  state: DeployState;
  note: string;
}

export interface DeployTargetsPayload {
  runId: number;
  headSha: string | null;
  targets: DeployTarget[];
  /** Per-environment problems, e.g. "not configured". */
  notes: string[];
}
