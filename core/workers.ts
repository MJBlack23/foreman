// Pure logic for the Workers page: mapping the Cloudflare Workers API to the
// rows the page shows. Read-only: Foreman never deploys or rolls back a Worker.

import type { PrRef } from "./types.ts";

export type WorkerEnv = "prd" | "stg" | "other";

export const WORKER_ENVS: { id: WorkerEnv; label: string }[] = [
  { id: "prd", label: "Prod" },
  { id: "stg", label: "Staging" },
  { id: "other", label: "Other" },
];

/** How long a fetched account stays fresh before a page visit refetches it. */
export const WORKERS_FRESH_MS = 2 * 60_000;
/** Deployments kept per Worker for the history. */
export const DEPLOYMENTS_SHOWN = 6;

// ── Cloudflare JSON (only the fields we read) ─────────────────────────────

export interface CfScript {
  id: string;
  created_on?: string;
  modified_on?: string;
}

export interface CfAnnotations {
  "workers/message"?: string;
  "workers/tag"?: string;
  "workers/triggered_by"?: string;
}

export interface CfVersion {
  id: string;
  number?: number;
  metadata?: { author_email?: string; created_on?: string; source?: string };
  annotations?: CfAnnotations;
}

export interface CfDeployment {
  id: string;
  created_on: string;
  source?: string;
  author_email?: string;
  annotations?: CfAnnotations;
  versions: { version_id: string; percentage: number }[];
}

// ── Shapes the page shows ─────────────────────────────────────────────────

export interface WorkerVersion {
  id: string;
  number: number | null;
  /** Share of traffic in a deployment, 0–100. */
  percentage: number;
  tag: string | null;
  /** Full commit SHA from the deploy message, or null for a Worker deployed by hand. */
  sha: string | null;
  /** GitHub login from "By:" in the message, else the Cloudflare author. */
  by: string | null;
  /** PR title from "PR:" in the message (only set for preview deploys from a PR). */
  prTitle: string | null;
  pr: PrRef | null;
  message: string | null;
  createdAt: string | null;
  source: string | null;
}

export interface WorkerDeployment {
  id: string;
  at: string;
  source: string | null;
  by: string | null;
  /** "workers/triggered_by": upload, rollback, secret, deployment… */
  trigger: string | null;
  message: string | null;
  versions: WorkerVersion[];
}

export interface WorkerRow {
  name: string;
  /** The app the Worker belongs to, without its environment prefix or suffix. */
  app: string;
  env: WorkerEnv;
  modifiedAt: string | null;
  /** The newest deployment, with every version it sends traffic to. null when never deployed. */
  live: WorkerDeployment | null;
  /** Newest first, live included. */
  deployments: WorkerDeployment[];
  /** Why this Worker's details couldn't be read, when they couldn't. */
  error: string | null;
}

export interface WorkersEnvInfo {
  id: WorkerEnv;
  label: string;
}

export interface WorkersPayload {
  configured: boolean;
  /** Env vars still needed when not configured. */
  missing: string[];
  accountId: string | null;
  state: "idle" | "loading" | "live" | "error";
  message: string | null;
  fetchedAt: string | null;
  workers: WorkerRow[];
}

// ── Names ─────────────────────────────────────────────────────────────────

const ENV_PATTERNS: [WorkerEnv, RegExp][] = [
  ["prd", /^production-(.+)$/],
  ["prd", /^(.+)-production\d*$/],
  ["stg", /^staging-(.+)$/],
  ["stg", /^(.+)-staging\d*$/],
];

/** "production-app" → prd/app, "imagizer-proxy-staging2" → stg/imagizer-proxy, "preview-x" → other/preview-x. */
export function workerEnv(name: string): { env: WorkerEnv; app: string } {
  for (const [env, re] of ENV_PATTERNS) {
    const m = name.match(re);
    if (m) return { env, app: m[1]! };
  }
  return { env: "other", app: name };
}

// ── Deploy messages ───────────────────────────────────────────────────────

const SHA40 = /^[0-9a-f]{40}$/;

/** CI writes "Commit: <sha> | By: <login> | PR: <title>"; anything else is kept as free text. */
export function parseMessage(message: string | undefined | null): { sha: string | null; by: string | null; prTitle: string | null } {
  const out = { sha: null as string | null, by: null as string | null, prTitle: null as string | null };
  if (!message) return out;
  // The PR title may itself contain " | ", so "PR:" takes the rest of the line.
  const pr = message.match(/(?:^|\s\|\s)PR:\s*(.*)$/);
  if (pr) out.prTitle = pr[1]!.trim() || null;
  const head = pr ? message.slice(0, pr.index) : message;
  for (const part of head.split(" | ")) {
    const m = part.match(/^\s*(Commit|By):\s*(.*?)\s*$/);
    if (!m) continue;
    if (m[1] === "Commit" && SHA40.test(m[2]!)) out.sha = m[2]!;
    if (m[1] === "By" && m[2]) out.by = m[2]!;
  }
  return out;
}

export function toVersion(
  v: CfVersion | undefined,
  id: string,
  percentage: number,
  prFor: (sha: string) => PrRef | null,
): WorkerVersion {
  const msg = v?.annotations?.["workers/message"] ?? null;
  const parsed = parseMessage(msg);
  return {
    id,
    number: v?.number ?? null,
    percentage,
    tag: v?.annotations?.["workers/tag"] || null,
    sha: parsed.sha,
    by: parsed.by ?? v?.metadata?.author_email ?? null,
    prTitle: parsed.prTitle,
    pr: parsed.sha ? prFor(parsed.sha) : null,
    message: msg,
    createdAt: v?.metadata?.created_on ?? null,
    source: v?.metadata?.source ?? null,
  };
}

export function toWorkerRow(
  script: CfScript,
  deployments: CfDeployment[],
  versions: CfVersion[],
  prFor: (sha: string) => PrRef | null,
  error: string | null = null,
): WorkerRow {
  const byId = new Map(versions.map((v) => [v.id, v]));
  const deps = [...deployments]
    .sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))
    .slice(0, DEPLOYMENTS_SHOWN)
    .map(
      (d): WorkerDeployment => ({
        id: d.id,
        at: d.created_on,
        source: d.source ?? null,
        by: d.author_email ?? null,
        trigger: d.annotations?.["workers/triggered_by"] ?? null,
        message: d.annotations?.["workers/message"] ?? null,
        versions: [...d.versions]
          .sort((a, b) => b.percentage - a.percentage)
          .map((x) => toVersion(byId.get(x.version_id), x.version_id, x.percentage, prFor)),
      }),
    );
  const { env, app } = workerEnv(script.id);
  return {
    name: script.id,
    app,
    env,
    modifiedAt: script.modified_on ?? null,
    live: deps[0] ?? null,
    deployments: deps,
    error,
  };
}

/** Every SHA a row mentions, for the PR lookup. */
export function shasOf(rows: WorkerRow[]): string[] {
  const out = new Set<string>();
  for (const r of rows) for (const d of r.deployments) for (const v of d.versions) if (v.sha) out.add(v.sha);
  return [...out];
}

/** The live version that takes most of the traffic. */
export const mainVersion = (r: WorkerRow): WorkerVersion | null => r.live?.versions[0] ?? null;

/** A gradual rollout: the live deployment splits traffic over more than one version. */
export const isSplit = (r: WorkerRow) => (r.live?.versions.length ?? 0) > 1;

/** Prod Workers whose commit differs from the same app's staging Worker, keyed by app. */
export function stagingDiffers(rows: WorkerRow[]): Map<string, WorkerVersion> {
  const stg = new Map(rows.filter((r) => r.env === "stg").map((r) => [r.app, mainVersion(r)]));
  const out = new Map<string, WorkerVersion>();
  for (const r of rows) {
    if (r.env !== "prd") continue;
    const p = mainVersion(r);
    const s = stg.get(r.app);
    if (p?.sha && s?.sha && p.sha !== s.sha) out.set(r.app, s);
  }
  return out;
}

export const dashUrl = (accountId: string, name: string) =>
  `https://dash.cloudflare.com/${accountId}/workers/services/view/${encodeURIComponent(name)}/production`;
