// Workers page: reads the Cloudflare account's Workers, their deployments and
// versions. Read-only, with a token that only needs "Workers Scripts: Read".

import type { Hono } from "hono";
import type { PrRef } from "../core/types.ts";
import {
  type CfDeployment,
  type CfScript,
  type CfVersion,
  shasOf,
  toWorkerRow,
  WORKERS_FRESH_MS,
  type WorkersPayload,
} from "../core/workers.ts";

const CF_API = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 15_000;
const CONCURRENCY = 6;
/** A forced refresh closer than this to the last one reuses it. */
const MIN_FORCED_GAP_MS = 10_000;

export interface WorkersConfig {
  token: string | null;
  accountId: string | null;
  apiBase: string;
  missing: string[];
}

/** CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from Doppler project `foreman`; CLOUDFLARE_API_BASE points at a fake. */
export function loadWorkersConfig(env: Record<string, string | undefined> = process.env): WorkersConfig {
  const token = env.CLOUDFLARE_API_TOKEN?.trim() || null;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() || null;
  const missing = [!token && "CLOUDFLARE_API_TOKEN", !accountId && "CLOUDFLARE_ACCOUNT_ID"].filter((x): x is string => !!x);
  let apiBase = CF_API;
  const override = env.CLOUDFLARE_API_BASE?.trim().replace(/\/+$/, "");
  if (override) {
    try {
      const u = new URL(override);
      // The token goes wherever the base points, so only Cloudflare itself or this machine.
      if (u.protocol === "https:" || ["localhost", "127.0.0.1"].includes(u.hostname)) apiBase = override;
      else missing.push("CLOUDFLARE_API_BASE (must be https or localhost)");
    } catch {
      missing.push("CLOUDFLARE_API_BASE (not a URL)");
    }
  }
  return { token, accountId, apiBase, missing };
}

export interface PrLookup {
  get: (sha: string) => PrRef | null;
  onResolved: (fn: () => void) => () => void;
}

interface ScriptData {
  script: CfScript;
  deployments: CfDeployment[];
  error: string | null;
}

class CfError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class WorkersService {
  private scripts: ScriptData[] = [];
  /** Versions never change once uploaded, so they're kept by id. */
  private versions = new Map<string, CfVersion>();
  private fetchedAt: number | null = null;
  private state_: WorkersPayload["state"] = "idle";
  private message: string | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private config: WorkersConfig,
    private prs: PrLookup,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  get configured() {
    return !this.config.missing.length && !!this.config.token && !!this.config.accountId;
  }

  payload(): WorkersPayload {
    const prFor = (sha: string) => this.prs.get(sha);
    const workers = this.scripts
      .map((s) => toWorkerRow(s.script, s.deployments, [...this.versions.values()], prFor, s.error))
      .sort((a, b) => a.app.localeCompare(b.app) || a.name.localeCompare(b.name));
    // Queue PR lookups for every SHA shown; they land on a later read.
    shasOf(workers).forEach(prFor);
    return {
      configured: this.configured,
      missing: this.config.missing,
      accountId: this.config.accountId,
      state: this.state_,
      message: this.message,
      fetchedAt: this.fetchedAt ? new Date(this.fetchedAt).toISOString() : null,
      workers,
    };
  }

  /** Refetches when the data is stale, or when forced (at most every 10 s). */
  async ensureFresh(force = false): Promise<void> {
    if (!this.configured) return;
    const age = this.fetchedAt ? Date.now() - this.fetchedAt : Infinity;
    if (age < (force ? MIN_FORCED_GAP_MS : WORKERS_FRESH_MS)) return;
    this.inFlight ??= this.refresh().finally(() => (this.inFlight = null));
    await this.inFlight;
  }

  private async refresh() {
    this.state_ = this.scripts.length ? this.state_ : "loading";
    try {
      const scripts = await this.cf<CfScript[]>(`/accounts/${this.config.accountId}/workers/scripts`);
      const out: ScriptData[] = new Array(scripts.length);
      await pool(scripts.map((s, i) => [s, i] as const), CONCURRENCY, async ([script, i]) => {
        out[i] = await this.loadScript(script);
      });
      this.scripts = out;
      this.state_ = "live";
      this.message = null;
    } catch (e) {
      this.state_ = "error";
      this.message = this.describe(e);
    }
    this.fetchedAt = Date.now();
  }

  private async loadScript(script: CfScript): Promise<ScriptData> {
    const base = `/accounts/${this.config.accountId}/workers/scripts/${encodeURIComponent(script.id)}`;
    try {
      const { deployments } = await this.cf<{ deployments: CfDeployment[] }>(`${base}/deployments`);
      const wanted = new Set(deployments.flatMap((d) => d.versions.map((v) => v.version_id)));
      if ([...wanted].some((id) => !this.versions.has(id))) {
        const { items } = await this.cf<{ items: CfVersion[] }>(`${base}/versions?per_page=25`);
        for (const v of items) this.versions.set(v.id, v);
        // Older versions still in a deployment fall outside the first page: fetch those one by one.
        for (const id of wanted) {
          if (this.versions.has(id)) continue;
          try {
            this.versions.set(id, await this.cf<CfVersion>(`${base}/versions/${id}`));
          } catch {
            // Shown as an unknown version.
          }
        }
      }
      return { script, deployments, error: null };
    } catch (e) {
      return { script, deployments: [], error: this.describe(e) };
    }
  }

  private async cf<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(this.config.apiBase + path, {
      headers: { authorization: `Bearer ${this.config.token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { message?: string }[] } | null;
    if (!res.ok || !body?.success) {
      const msg = body?.errors?.map((e) => e.message).filter(Boolean).join("; ") || res.statusText || "request failed";
      throw new CfError(msg, res.status);
    }
    return body.result as T;
  }

  private describe(e: unknown): string {
    let msg: string;
    if (e instanceof CfError) {
      msg =
        e.status === 401 || e.status === 403
          ? `Cloudflare refused the token (${e.status}): ${e.message}. It needs Account → Workers Scripts → Read.`
          : `Cloudflare answered ${e.status}: ${e.message}`;
    } else if ((e as Error)?.name === "TimeoutError") msg = "Cloudflare didn’t answer within 15 s.";
    else msg = `Couldn’t reach Cloudflare: ${(e as Error)?.message ?? String(e)}`;
    return this.config.token ? msg.replaceAll(this.config.token, "[token]") : msg;
  }
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

export function workersRoutes(app: Hono, svc: WorkersService) {
  /** ?refresh=1 forces a refetch (rate-limited); otherwise the cached data, refetched when stale. */
  app.get("/api/workers", async (c) => {
    await svc.ensureFresh(c.req.query("refresh") === "1");
    return c.json(svc.payload());
  });
}
