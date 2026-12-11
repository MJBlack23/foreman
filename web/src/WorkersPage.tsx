import { Fragment, useEffect, useMemo, useState } from "react";
import { shortSha } from "../../core/cluster.ts";
import { formatAgo } from "../../core/pr.ts";
import {
  dashUrl,
  isSplit,
  mainVersion,
  stagingDiffers,
  WORKER_ENVS,
  type WorkerDeployment,
  type WorkerEnv,
  type WorkerRow,
  type WorkersPayload,
  type WorkerVersion,
} from "../../core/workers.ts";
import { ImageCell } from "./ClusterPage.tsx";
import { RouteLink, useSearch } from "./router.tsx";
import { poll, setShared, useShared } from "./store.ts";
import { Ext } from "./ui.tsx";

const POLL_MS = 30_000;

const isEnv = (v: string | null): v is WorkerEnv => WORKER_ENVS.some((e) => e.id === v);

type WorkersState = { payload: WorkersPayload | null; error: string | null };

async function loadWorkers(force = false) {
  try {
    const r = await fetch(`/api/workers${force ? "?refresh=1" : ""}`);
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    const payload = (await r.json()) as WorkersPayload;
    setShared<WorkersState>("workers", { payload, error: null });
  } catch (e) {
    const error = `Couldn’t load Workers from the Foreman server: ${(e as Error).message}. Restart the server to pick up the Workers page.`;
    setShared<WorkersState>("workers", (prev) => ({ payload: prev?.payload ?? null, error }));
  }
}

function useWorkers() {
  // PR lookups land after the first answer, and the server refetches Cloudflare when stale.
  const state = useShared<WorkersState>("workers", () => poll(() => loadWorkers(), POLL_MS), { keepMs: 0 });
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    await loadWorkers(true);
    setRefreshing(false);
  };
  return { payload: state?.payload ?? null, error: state?.error ?? null, refreshing, refresh };
}

/** /workers?env=prd|stg|other: the Cloudflare Workers in each environment, and what each one runs. Read-only. */
export function WorkersPage({ now }: { now: number }) {
  const search = useSearch();
  const raw = search.get("env");
  const env: WorkerEnv = isEnv(raw) ? raw : "prd";
  const { payload, error, refreshing, refresh } = useWorkers();
  const [query, setQuery] = useState("");

  useEffect(() => {
    document.title = `Workers · ${WORKER_ENVS.find((e) => e.id === env)!.label} · Foreman`;
  }, [env]);

  const all = payload?.workers ?? [];
  const drift = useMemo(() => stagingDiffers(all), [all]);
  const q = query.trim().toLowerCase();
  const rows = all.filter(
    (w) => w.env === env && (!q || w.name.includes(q) || mainVersion(w)?.pr?.title.toLowerCase().includes(q)),
  );
  const count = (e: WorkerEnv) => all.filter((w) => w.env === e).length;

  return (
    <div className={`cluster workers env-${env}`}>
      <div className="cluster-head">
        <div className="env-tabs" role="tablist" aria-label="Environment">
          {WORKER_ENVS.map((e) => (
            <RouteLink
              key={e.id}
              to="workers"
              search={{ env: e.id === "prd" ? null : e.id }}
              role="tab"
              aria-selected={e.id === env}
              className={`env-tab ${e.id} ${e.id === env ? "active" : ""}`}
            >
              {e.label} {payload?.configured && <span className="muted small">{count(e.id)}</span>}
            </RouteLink>
          ))}
        </div>
        <span className="muted small">Cloudflare Workers · read-only</span>
      </div>

      {error && <div className="banner">{error}</div>}
      {!payload && !error && <p className="muted">Loading…</p>}
      {payload && !payload.configured && <NotConfigured missing={payload.missing} />}
      {payload?.configured && (
        <>
          <div className="cluster-toolbar">
            <FetchBadge payload={payload} now={now} />
            <button className="link-button" onClick={refresh} disabled={refreshing}>
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
            <input
              className="cluster-search"
              type="search"
              placeholder="Filter Workers"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Filter Workers"
            />
          </div>
          {payload.message && <div className="banner">{payload.message}</div>}
          {payload.state === "loading" && !all.length ? (
            <p className="muted">Loading Workers from Cloudflare…</p>
          ) : (
            <section className="cluster-card">
              {rows.length === 0 ? (
                <p className="muted small">{q ? "No Workers match the filter." : "No Workers in this environment."}</p>
              ) : (
                <WorkerTable rows={rows} accountId={payload.accountId!} drift={env === "prd" ? drift : null} now={now} />
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function NotConfigured({ missing }: { missing: string[] }) {
  return (
    <section className="cluster-card empty-state">
      <h2>Workers aren’t set up</h2>
      <p>The server is missing {missing.map((m, i) => <span key={m}>{i ? ", " : ""}<code>{m}</code></span>)}.</p>
      <p className="muted small">
        Make a Cloudflare API token with only <b>Account → Workers Scripts → Read</b>, add it and the account ID to Doppler project{" "}
        <code>foreman</code>, then restart with <code>pnpm start:doppler</code>. See the README.
      </p>
    </section>
  );
}

function FetchBadge({ payload, now }: { payload: WorkersPayload; now: number }) {
  const s = payload.state === "live" ? "live" : payload.state === "error" ? "error" : "loading";
  const text =
    s === "live" && payload.fetchedAt
      ? `Fetched ${formatAgo(payload.fetchedAt, now)}`
      : s === "error"
        ? "Error"
        : "Fetching from Cloudflare…";
  return (
    <span className={`stream-badge ${s}`} title={payload.fetchedAt ? new Date(payload.fetchedAt).toLocaleString() : undefined}>
      <span className="dot" aria-hidden /> {text}
    </span>
  );
}

function WorkerTable({
  rows,
  accountId,
  drift,
  now,
}: {
  rows: WorkerRow[];
  accountId: string;
  drift: Map<string, WorkerVersion> | null;
  now: number;
}) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="table-scroll">
      <table className="app-table list-table workers-table">
        <colgroup>
          <col className="c-app" />
          <col />
          <col className="c-when" />
          <col className="c-by" />
          <col className="c-action" />
        </colgroup>
        <thead>
          <tr>
            <th>Worker</th>
            <th>Running</th>
            <th className="num">Deployed</th>
            <th>By</th>
            <th aria-label="Links" />
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => (
            <Fragment key={w.name}>
              <WorkerRowView
                w={w}
                accountId={accountId}
                staging={drift?.get(w.app) ?? null}
                now={now}
                open={open === w.name}
                onToggle={() => setOpen(open === w.name ? null : w.name)}
              />
              {open === w.name && (
                <tr className="worker-history">
                  <td colSpan={5}>
                    <History w={w} now={now} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Short commit, else the version's tag, else its id. */
const label = (v: WorkerVersion) => (v.sha ? shortSha(v.sha) : (v.tag ?? v.id.slice(0, 8)));

const asImage = (v: WorkerVersion, app: string) => ({ service: app, sha: v.sha, tag: v.tag ?? v.id.slice(0, 8), pr: v.pr });

function WorkerRowView({
  w,
  accountId,
  staging,
  now,
  open,
  onToggle,
}: {
  w: WorkerRow;
  accountId: string;
  staging: WorkerVersion | null;
  now: number;
  open: boolean;
  onToggle: () => void;
}) {
  const v = mainVersion(w);
  const attention = !!w.error;
  const rolledBack = w.live?.trigger === "rollback";
  return (
    <tr className={`app-row rank-${attention ? "attention" : "ok"} ${open ? "selected" : ""}`}>
      <td>
        <button className="link-button app-name worker-toggle" onClick={onToggle} aria-expanded={open} title="Show recent deployments">
          <span className="caret" aria-hidden>{open ? "▾" : "▸"}</span> {w.name}
        </button>
        {(w.error || staging || isSplit(w) || rolledBack) && (
          <div className="small muted app-note">
            {w.error && <span className="fail-text">{w.error}</span>}
            {rolledBack && <span className="warn-text">Rolled back {formatAgo(w.live!.at, now)}</span>}
            {isSplit(w) && (
              <span>
                Gradual rollout: {w.live!.versions.map((x) => `${x.percentage}% ${label(x)}`).join(" · ")}
              </span>
            )}
            {staging && (
              <span title="Staging's Worker for this app runs a different commit">
                Staging runs <code>{label(staging)}</code>
                {staging.pr && <> · #{staging.pr.number}</>}
              </span>
            )}
          </div>
        )}
      </td>
      <td>{v ? <ImageCell image={asImage(v, w.app)} /> : <span className="muted small">Never deployed</span>}</td>
      <td className="num muted" title={w.live ? new Date(w.live.at).toLocaleString() : undefined}>
        {w.live ? formatAgo(w.live.at, now) : "—"}
      </td>
      <td className="small">{v?.by ?? w.live?.by ?? "—"}</td>
      <td className="row-action">
        <Ext href={dashUrl(accountId, w.name)} className="small" title={`Open ${w.name} in the Cloudflare dashboard`}>
          Cloudflare ↗
        </Ext>
      </td>
    </tr>
  );
}

const TRIGGER_TEXT: Record<string, string> = {
  rollback: "Rollback",
  upload: "Upload",
  deployment: "Deploy",
  version_upload: "Upload",
  secret: "Secret change",
};

function History({ w, now }: { w: WorkerRow; now: number }) {
  if (!w.deployments.length) return <p className="muted small">No deployments.</p>;
  return (
    <ol className="worker-deploys">
      {w.deployments.map((d, i) => (
        <DeployItem key={d.id} d={d} app={w.app} live={i === 0} now={now} />
      ))}
    </ol>
  );
}

function DeployItem({ d, app, live, now }: { d: WorkerDeployment; app: string; live: boolean; now: number }) {
  const trigger = d.trigger ? (TRIGGER_TEXT[d.trigger] ?? d.trigger) : null;
  return (
    <li className={live ? "live" : ""}>
      <span className="muted small worker-deploy-when" title={new Date(d.at).toLocaleString()}>
        {formatAgo(d.at, now)}
      </span>
      {live && <span className="pill ok small-pill">live</span>}
      {trigger && trigger !== "Upload" && trigger !== "Deploy" && <span className="pill warn small-pill">{trigger}</span>}
      <span className="worker-deploy-versions">
        {d.versions.map((v) => (
          <span key={v.id} className="worker-deploy-version">
            {d.versions.length > 1 && <span className="muted small">{v.percentage}% </span>}
            <ImageCell image={asImage(v, app)} />
            {!v.sha && v.message && <span className="muted small"> {v.message}</span>}
          </span>
        ))}
      </span>
      <span className="muted small">
        {[d.versions[0]?.by ?? d.by, d.source].filter(Boolean).join(" · ")}
      </span>
      {d.message && <span className="muted small">“{d.message}”</span>}
    </li>
  );
}
