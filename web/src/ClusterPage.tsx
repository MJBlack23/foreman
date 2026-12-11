import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { appTone, formatAge, type ListSort, needsAttention, releaseKey, releaseSlots, shortSha, sortClusterApps } from "../../core/cluster.ts";
import { formatAgo } from "../../core/pr.ts";
import {
  type AppTag,
  type ClusterApp,
  type ClusterAppsPayload,
  type ClusterEnv,
  type ClusterEnvInfo,
  type ClusterPod,
  type ClusterTreePayload,
  type ImageRef,
  type PrRef,
} from "../../core/types.ts";
import { LogsPanel } from "./LogsPanel.tsx";
import { saveTags, TagChips, TagEditor, TagToggles } from "./AppTags.tsx";
import { RestartButton, SyncButton, Toasts, useToasts } from "./ClusterActions.tsx";
import { RouteLink, useSearch } from "./router.tsx";
import { getShared, useShared } from "./store.ts";
import { Ext } from "./ui.tsx";

/** How long a cluster stream stays open after the page leaves it: enough to reuse it across list ⇄ app, without holding one of the browser's six connections. */
const STREAM_KEEP_MS = 5_000;

type ConfigState = { envs: ClusterEnvInfo[] | null; error: string | null };

/** The env list never changes while the server runs, so it's asked for once per page load. */
function useClusterConfig(): ConfigState {
  const state = useShared<ConfigState>("cluster-config", (set) => {
    if (getShared<ConfigState>("cluster-config")?.envs) return () => {};
    fetch("/api/cluster/config")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status} ${r.statusText}`))))
      .then((b: { envs: ClusterEnvInfo[] }) => set({ envs: b.envs, error: null }))
      .catch((e) =>
        set({ envs: null, error: `Couldn’t load the cluster settings: ${(e as Error).message}. Restart the server to pick up the Cluster page.` }),
      );
    return () => {};
  }, { keepMs: 0 });
  return state ?? { envs: null, error: null };
}

const REPO_URL = "https://github.com/CloudSpot/cloudspot";
const INFRA_URL = "https://github.com/CloudSpot/infrastructure";

/** /cluster?env=prd|stg&app=<name>: Argo apps, pods and logs for one environment. */
export function ClusterPage({ now }: { now: number }) {
  const search = useSearch();
  const env: ClusterEnv = search.get("env") === "stg" ? "stg" : "prd";
  const app = search.get("app");
  const tab = search.get("tab") === "jobs" ? "job" : "svc";
  const { envs, error } = useClusterConfig();
  const toasts = useToasts();

  useEffect(() => {
    document.title = `${app ? `${app} · ` : ""}${env === "prd" ? "Prod" : "Staging"} · Foreman`;
  }, [env, app]);

  const info = envs?.find((e) => e.id === env);
  return (
    <div className={`cluster env-${env}`}>
      <div className="cluster-head">
        <div className="env-tabs" role="tablist" aria-label="Environment">
          {(envs ?? [{ id: "prd", label: "Prod" }, { id: "stg", label: "Staging" }]).map((e) => (
            <RouteLink
              key={e.id}
              to="cluster"
              search={{ env: e.id, tab: !app && tab === "job" ? "jobs" : null }}
              role="tab"
              aria-selected={e.id === env}
              className={`env-tab ${e.id} ${e.id === env ? "active" : ""}`}
            >
              {e.label}
              {"configured" in e && !e.configured && <span className="muted small"> · not set up</span>}
            </RouteLink>
          ))}
        </div>
        {info?.host && <span className="muted small env-host">{info.host}</span>}
      </div>

      {error && <div className="banner">{error}</div>}
      {!envs && !error && <p className="muted">Loading…</p>}
      {info && !info.configured && <NotConfigured info={info} />}
      {info?.configured && (app ? (
        <AppDetail key={`${env}/${app}`} env={env} app={app} now={now} toast={toasts.push} />
      ) : (
        <AppList key={env} env={env} tab={tab} now={now} toast={toasts.push} />
      ))}
      <Toasts items={toasts.items} onDismiss={toasts.dismiss} />
    </div>
  );
}

function NotConfigured({ info }: { info: ClusterEnvInfo }) {
  return (
    <section className="cluster-card empty-state">
      <h2>{info.label} isn’t set up</h2>
      <p>The server is missing {info.missing.map((m, i) => <span key={m}>{i ? ", " : ""}<code>{m}</code></span>)}.</p>
      <p className="muted small">
        Start the server with the Argo variables in its environment, for example{" "}
        <code>doppler run --project foreman --config prd -- pnpm start</code>, or put them in{" "}
        <code>~/Library/Application Support/merge-watch/argo.env</code>. See the README.
      </p>
    </section>
  );
}

// ── App list ──────────────────────────────────────────────────────────────

type Streamed<T> = { payload: T | null; connected: boolean };

/** One EventSource per URL, shared by every component reading it; the last payload survives page switches. */
function streamInto<T>(url: string, event: string): (set: (v: (prev: Streamed<T> | undefined) => Streamed<T>) => void) => () => void {
  return (set) => {
    const es = new EventSource(url);
    es.addEventListener(event, (e) => set(() => ({ payload: JSON.parse((e as MessageEvent).data), connected: true })));
    es.onerror = () => set((prev) => ({ payload: prev?.payload ?? null, connected: false }));
    return () => es.close();
  };
}

export function useClusterApps(env: ClusterEnv): Streamed<ClusterAppsPayload> {
  const s = useShared<Streamed<ClusterAppsPayload>>(`cluster-apps:${env}`, streamInto(`/api/cluster/${env}/events`, "apps"), { keepMs: STREAM_KEEP_MS });
  return s ?? { payload: null, connected: true };
}

function StreamBadge({ state, message, connected }: { state: string; message: string | null; connected: boolean }) {
  const s = !connected ? "reconnecting" : state;
  const text = s === "live" ? "Live" : s === "loading" ? "Connecting to Argo…" : s === "reconnecting" ? "Reconnecting…" : "Error";
  return (
    <span className={`stream-badge ${s}`} title={message ?? undefined}>
      <span className="dot" aria-hidden /> {text}
    </span>
  );
}

type ListTab = "svc" | "job";

type Layout = "cards" | "rows";

interface ListView {
  layout: Layout;
  sort: ListSort;
  /** Flip the field's natural order (A–Z, worst first, newest sync first). */
  desc: boolean;
  /** Apps whose card isn't green go to the top, whatever the sort. */
  attentionFirst: boolean;
  /** Empty = no filter. */
  health: string[];
  sync: string[];
  /** An app must carry every one of these. */
  tags: string[];
}

const VIEW_KEY = "foreman:cluster-list";
const DEFAULT_VIEW: ListView = { layout: "cards", sort: "name", desc: false, attentionFirst: false, health: [], sync: [], tags: [] };
const SORTS: [ListSort, string][] = [
  ["name", "Name"],
  ["status", "Status"],
  ["synced", "Last sync"],
];
/** The direction button's label for each field: [natural order, flipped]. */
const DIRECTION: Record<ListSort, [string, string]> = {
  name: ["A → Z", "Z → A"],
  status: ["Worst first", "Best first"],
  synced: ["Newest first", "Oldest first"],
};
const HEALTH_VALUES = ["Healthy", "Progressing", "Degraded", "Suspended", "Missing", "Unknown"];
const SYNC_VALUES = ["Synced", "OutOfSync", "Unknown"];

/** Sort and filters for the app list, remembered in this browser. */
function useListView(): [ListView, (v: ListView) => void] {
  const [view, setView] = useState<ListView>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "null") as Partial<ListView> | null;
      const v = { ...DEFAULT_VIEW, ...(raw ?? {}) };
      return {
        layout: v.layout === "rows" ? "rows" : "cards",
        sort: SORTS.some(([k]) => k === v.sort) ? v.sort : "name",
        desc: v.desc === true,
        attentionFirst: v.attentionFirst === true,
        health: v.health, sync: v.sync, tags: Array.isArray(v.tags) ? v.tags : [] };
    } catch {
      return DEFAULT_VIEW;
    }
  });
  const save = (v: ListView) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(v));
    } catch {}
  };
  return [view, save];
}

function FilterChips({
  label,
  values,
  present,
  selected,
  onChange,
  text = (v) => v,
  minShown = 2,
}: {
  label: string;
  values: string[];
  present: Set<string>;
  selected: string[];
  onChange: (next: string[]) => void;
  text?: (v: string) => string;
  /** Fewest values worth showing the group for (one health value can't narrow anything; one tag can). */
  minShown?: number;
}) {
  // Show values that occur in this tab, plus any already selected.
  const shown = values.filter((v) => present.has(v) || selected.includes(v));
  // One value can't narrow anything; keep the group only if a filter is on, so it can be cleared.
  if (shown.length < minShown && !selected.length) return null;
  return (
    <div className="filter-group" role="group" aria-label={`Filter by ${label.toLowerCase()}`}>
      <span className="filter-label">{label}</span>
      {shown.map((v) => {
        const on = selected.includes(v);
        return (
          <button
            key={v}
            className={`filter-chip ${on ? "on" : ""}`}
            aria-pressed={on}
            onClick={() => onChange(on ? selected.filter((x) => x !== v) : [...selected, v])}
          >
            {text(v)}
          </button>
        );
      })}
    </div>
  );
}

async function setHidden(app: string, hidden: boolean) {
  const res = await fetch("/api/cluster/hidden", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app, hidden }),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
}

/**
 * Tags per app from the server's push, with edits shown at once (before the
 * push confirms them) and rolled back if the save fails.
 */
function useAppTags(payload: ClusterAppsPayload | null, toast: (t: string, tone?: "ok" | "bad") => void) {
  const [pending, setPending] = useState<Record<string, AppTag[]>>({});
  const serverTags = payload?.tags;
  // Drop local edits once the server's tags change (each push is a new object, so compare by value).
  useEffect(() => setPending({}), [JSON.stringify(serverTags ?? {})]);
  const tagsOf = (app: string): AppTag[] => pending[app] ?? serverTags?.[app] ?? [];
  const setTags = async (app: string, next: AppTag[]) => {
    setPending((p) => ({ ...p, [app]: next }));
    try {
      await saveTags(app, next);
    } catch (e) {
      setPending((p) => {
        const { [app]: _, ...rest } = p;
        return rest;
      });
      toast(`Couldn’t save tags for ${app}: ${(e as Error).message}`, "bad");
    }
  };
  return { tagsOf, setTags, tagNames: payload?.tagNames ?? [] };
}

function AppList({ env, tab, now, toast }: { env: ClusterEnv; tab: ListTab; now: number; toast: (t: string, tone?: "ok" | "bad") => void }) {
  const { payload, connected } = useClusterApps(env);
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  // Applied at once, before the server's push arrives.
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const hiddenSet = useMemo(() => {
    const set = new Set(payload?.hidden ?? []);
    for (const [app, h] of Object.entries(pending)) h ? set.add(app) : set.delete(app);
    return set;
  }, [payload, pending]);
  useEffect(() => setPending({}), [payload?.hidden.join(",")]);

  const all = payload?.apps ?? [];
  const q = query.trim().toLowerCase();
  const [view, setView] = useListView();
  const { tagsOf, setTags, tagNames } = useAppTags(payload, toast);
  const tabApps = useMemo(() => all.filter((a) => a.group === tab), [all, tab]);
  const slots = useMemo(() => releaseSlots(tabApps), [tabApps]);
  const inTab = useMemo(
    () =>
      sortClusterApps(
        tabApps.filter(
          (a) =>
            (!q || a.name.includes(q) || a.image?.pr?.title.toLowerCase().includes(q) || tagsOf(a.name).some((t) => t.includes(q))) &&
            view.tags.every((t) => tagsOf(a.name).includes(t as AppTag)) &&
            (!view.health.length || view.health.includes(a.health)) &&
            (!view.sync.length || view.sync.includes(a.sync)),
        ),
        view.sort,
        view.desc,
        view.attentionFirst,
      ),
    [tabApps, q, view, tagsOf],
  );
  const filtered = view.health.length + view.sync.length + view.tags.length > 0;
  const healthSet = new Set(tabApps.map((a) => a.health));
  const syncSet = new Set(tabApps.map((a) => a.sync));
  const tagSet = new Set(tabApps.flatMap((a) => tagsOf(a.name)));
  const showFilters = healthSet.size > 1 || syncSet.size > 1 || tagSet.size > 0 || filtered;
  const visible = inTab.filter((a) => !hiddenSet.has(a.name));
  const hidden = inTab.filter((a) => hiddenSet.has(a.name));
  const count = (g: ListTab) => {
    const apps = all.filter((a) => a.group === g && !hiddenSet.has(a.name));
    return { total: apps.length, attention: apps.filter(needsAttention).length };
  };

  const toggle = async (app: string, hide: boolean) => {
    setPending((p) => ({ ...p, [app]: hide }));
    try {
      await setHidden(app, hide);
    } catch (e) {
      setPending((p) => {
        const { [app]: _, ...rest } = p;
        return rest;
      });
      toast(`Couldn’t ${hide ? "hide" : "unhide"} ${app}: ${(e as Error).message}`, "bad");
    }
  };

  return (
    <>
      <div className="cluster-toolbar">
        <div className="list-tabs" role="tablist" aria-label="App type">
          {(["svc", "job"] as const).map((g) => {
            const c = count(g);
            return (
              <RouteLink
                key={g}
                to="cluster"
                search={{ env, tab: g === "job" ? "jobs" : null }}
                role="tab"
                aria-selected={tab === g}
                className={`list-tab ${tab === g ? "active" : ""}`}
              >
                {g === "svc" ? "Services" : "Jobs"} <span className="muted small">{payload ? c.total : ""}</span>
                {c.attention > 0 && (
                  <span className="attention-count" title={needsAttentionText(c.attention).slice(3)}>
                    {c.attention}
                  </span>
                )}
              </RouteLink>
            );
          })}
        </div>
        <StreamBadge state={payload?.state ?? "loading"} message={payload?.message ?? null} connected={connected} />
        <input
          className="cluster-search"
          type="search"
          placeholder="Filter apps"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter apps"
        />
        <label className="sort-select">
          <span className="filter-label">Sort by</span>
          <select value={view.sort} onChange={(e) => setView({ ...view, sort: e.target.value as ListSort })}>
            {SORTS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="sort-direction"
          onClick={() => setView({ ...view, desc: !view.desc })}
          aria-label={`Sort direction: ${DIRECTION[view.sort][view.desc ? 1 : 0]}. Click to flip.`}
          title="Flip the sort direction"
        >
          <span className={`sort-direction-arrow ${view.desc ? "flipped" : ""}`} aria-hidden>
            ↓
          </span>
          {DIRECTION[view.sort][view.desc ? 1 : 0]}
        </button>
        <button
          type="button"
          className={`attention-toggle ${view.attentionFirst ? "on" : ""}`}
          aria-pressed={view.attentionFirst}
          onClick={() => setView({ ...view, attentionFirst: !view.attentionFirst })}
          title="Put every app whose card isn't green at the top: failing, then rolling out, then worth a look"
        >
          <span className="attention-toggle-dot" aria-hidden />
          Needs attention first
        </button>
        <div className="layout-switch" role="radiogroup" aria-label="View">
          {(["cards", "rows"] as const).map((l) => (
            <button
              key={l}
              role="radio"
              aria-checked={view.layout === l}
              className={view.layout === l ? "on" : ""}
              onClick={() => setView({ ...view, layout: l })}
            >
              {l === "cards" ? <CardsIcon /> : <RowsIcon />}
              <span>{l === "cards" ? "Cards" : "Rows"}</span>
            </button>
          ))}
        </div>
      </div>
      {payload?.message && <div className="banner">{payload.message}</div>}
      {payload && showFilters && (
        <div className="filters-row">
          <FilterChips
            label="Health"
            values={HEALTH_VALUES}
            present={healthSet}
            selected={view.health}
            onChange={(health) => setView({ ...view, health })}
          />
          <FilterChips
            label="Sync"
            values={SYNC_VALUES}
            present={syncSet}
            selected={view.sync}
            onChange={(sync) => setView({ ...view, sync })}
            text={(v) => (v === "OutOfSync" ? "Out of sync" : v)}
          />
          <FilterChips
            label="Tags"
            values={tagNames}
            present={tagSet}
            selected={view.tags}
            onChange={(tags) => setView({ ...view, tags })}
            minShown={1}
          />
          {filtered && (
            <button className="link-button" onClick={() => setView({ ...view, health: [], sync: [], tags: [] })}>
              Clear filters
            </button>
          )}
        </div>
      )}
      {!payload || (payload.state === "loading" && !payload.apps.length) ? (
        <p className="muted">Loading apps from Argo…</p>
      ) : (
        <section className="cluster-card">
          {visible.length === 0 ? (
            <p className="muted small">
              {q || filtered ? "No apps match the filters." : hidden.length ? `Every ${tab === "svc" ? "service" : "job"} is hidden.` : "No apps."}
            </p>
          ) : (
            <AppView layout={view.layout} apps={visible} env={env} now={now} slots={slots} tagsOf={tagsOf} tagNames={tagNames} onTags={setTags} action={(a) => (
              <button className="icon-button" onClick={() => toggle(a.name, true)} title={`Hide ${a.name}`} aria-label={`Hide ${a.name}`}>
                <EyeOffIcon />
              </button>
            )} />
          )}
          {hidden.length > 0 && (
            <div className="hidden-apps">
              <button className="link-button" onClick={() => setShowHidden(!showHidden)} aria-expanded={showHidden}>
                {showHidden ? "Hide" : "Show"} {hidden.length} hidden {tab === "svc" ? "service" : "job"}
                {hidden.length === 1 ? "" : "s"}
                {!showHidden && needsAttentionText(hidden.filter(needsAttention).length)}
              </button>
              {showHidden && (
                <AppView layout={view.layout} apps={hidden} env={env} now={now} slots={slots} tagsOf={tagsOf} tagNames={tagNames} onTags={setTags} dim action={(a) => (
                  <button className="link-button" onClick={() => toggle(a.name, false)}>
                    Unhide
                  </button>
                )} />
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}

const needsAttentionText = (n: number) => (n ? ` · ${n} need${n === 1 ? "s" : ""} attention` : "");

interface ViewProps {
  apps: ClusterApp[];
  env: ClusterEnv;
  now: number;
  action: (a: ClusterApp) => ReactNode;
  dim?: boolean;
  /** Colour slot per release (see releaseSlots), shared by every list on the tab. */
  slots: Map<string, number>;
  tagsOf: (app: string) => AppTag[];
  tagNames: AppTag[];
  onTags: (app: string, tags: AppTag[]) => void;
}

/** The app list in the chosen layout. Both are A–Z for now. */
function AppView({ layout, ...rest }: ViewProps & { layout: Layout }) {
  return layout === "rows" ? <AppRows {...rest} /> : <AppCards {...rest} />;
}

const MAX_DOTS = 24;

/** One dot per pod: filled when ready, hollow when not. */
function PodDots({ pods, count = true }: { pods: ClusterApp["pods"]; count?: boolean }) {
  if (!pods) return <span className="muted small">…</span>;
  if (!pods.total) return <span className="muted small">No pods</span>;
  const shown = Math.min(pods.total, MAX_DOTS);
  const notReady = Math.min(pods.total - pods.ready, shown);
  const label = `${pods.ready} of ${pods.total} pods ready`;
  return (
    <span className="pod-dots" title={label} role="img" aria-label={label}>
      {Array.from({ length: shown }, (_, i) => (
        <span key={i} className={`pod-dot ${i < shown - notReady ? "ready" : "not-ready"}`} />
      ))}
      {pods.total > MAX_DOTS && <span className="muted small">+{pods.total - MAX_DOTS}</span>}
      {count && (
        <span className="pod-count muted small">
          {pods.ready}/{pods.total}
        </span>
      )}
    </span>
  );
}

/** Sync in progress or failed, and the worst pod, on one line. */
function AppNote({ app, now }: { app: ClusterApp; now: number }) {
  const op = app.operation;
  const opShown = op && op.phase !== "Succeeded";
  if (!app.problem && !opShown) return null;
  return (
    <div className="small muted app-note">
      {opShown && (
        <span className={op.phase === "Running" ? "" : "fail-text"}>
          Sync {op.phase.toLowerCase()}
          {op.startedAt && ` · ${formatAgo(op.startedAt, now)}`}
        </span>
      )}
      {opShown && app.problem && " · "}
      {app.problem}
    </div>
  );
}

function StatusPills({ app }: { app: ClusterApp }) {
  return (
    <span className="status-pills">
      <HealthPill health={app.health} />
      {app.sync !== "Synced" && <SyncPill sync={app.sync} />}
    </span>
  );
}

function Restarts({ n }: { n: number | undefined }) {
  if (!n) return null;
  return (
    <span className="warn-text small">
      {n} restart{n === 1 ? "" : "s"}
    </span>
  );
}

function AgeText({ app, now }: { app: ClusterApp; now: number }) {
  return (
    <span className="muted small" title={app.newestPodAt ? `Newest pod started ${new Date(app.newestPodAt).toLocaleString()}` : undefined}>
      {app.pods ? formatAge(app.newestPodAt, now) : "…"}
    </span>
  );
}

/** The PR an app's image was built from, or why there isn't one. */
function ReleaseTitle({ image }: { image: (ImageRef & { pr: PrRef | null }) | null }) {
  if (image?.pr)
    return (
      <Ext href={image.pr.htmlUrl} className="release-pr" title={image.pr.title}>
        <span className="muted">#{image.pr.number}</span> {image.pr.title}
      </Ext>
    );
  return <span className="muted release-pr">{image?.sha ? "No PR found for this commit" : image ? <code>{image.tag}</code> : "No image"}</span>;
}

function CommitLink({ image }: { image: (ImageRef & { pr: PrRef | null; mixed?: boolean }) | null }) {
  if (!image?.sha) return null;
  return (
    <>
      <Ext href={`${REPO_URL}/commit/${image.sha}`} className="sha">
        <code>{shortSha(image.sha)}</code>
      </Ext>
      {image.mixed && <span className="pill info small-pill" title="Pods run different commits, for example during a rollout">mixed</span>}
    </>
  );
}

/** "Synced 3h ago", or "Syncing…" while Argo is mid-sync. */
function SyncedAgo({ app, now }: { app: ClusterApp; now: number }) {
  const syncing = app.operation?.phase === "Running" || app.operation?.phase === "Terminating";
  const at = app.syncedAt;
  return (
    <span className="app-card-synced" title={at ? `Last Argo sync finished ${new Date(at).toLocaleString()}` : "Argo has no successful sync on record"}>
      {syncing ? "Syncing…" : at ? `Synced ${formatAge(at, now)} ago` : "Not synced"}
    </span>
  );
}

const TONE_LABEL = { ok: "Healthy", info: "Rolling out", warn: "Worth a look", bad: "Failing" } as const;

/** The state icon at the start of a card's header. */
function ToneIcon({ tone }: { tone: ReturnType<typeof appTone> }) {
  return (
    <svg className="tone-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={TONE_LABEL[tone]}>
      {tone === "ok" && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m8.5 12 2.5 2.5 4.5-5" />
        </>
      )}
      {tone === "info" && <path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />}
      {tone === "warn" && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7.5v5.5M12 16.5h.01" />
        </>
      )}
      {tone === "bad" && <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01" />}
    </svg>
  );
}

function AppCards({ apps, env, now, action, dim = false, tagsOf, tagNames, onTags }: ViewProps) {
  return (
    <ul className={`app-cards ${dim ? "dim" : ""}`}>
      {apps.map((a) => (
        <li key={a.name} className={`app-card app-row tone-${appTone(a)}`}>
          <div className="app-card-head">
            <ToneIcon tone={appTone(a)} />
            <RouteLink to="cluster" search={{ env, app: a.name }} className="app-name">
              {a.name}
            </RouteLink>
            <SyncedAgo app={a} now={now} />
          </div>
          <div className="app-card-pods">
            <PodDots pods={a.pods} />
            <Restarts n={a.pods?.restarts} />
            {(a.health !== "Healthy" || a.sync !== "Synced") && <StatusPills app={a} />}
          </div>
          <AppNote app={a} now={now} />
          <TagChips tags={tagsOf(a.name)} />
          <div className="app-card-foot">
            <div className="app-card-release">
              <ReleaseTitle image={a.image} />
              <span className="small muted app-line-meta">
                <CommitLink image={a.image} />
                <AgeText app={a} now={now} />
              </span>
            </div>
            <span className="row-action">
              <TagEditor app={a.name} tags={tagsOf(a.name)} names={tagNames} onChange={(t) => onTags(a.name, t)} />
              {action(a)}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** A ring that fills with the share of pods ready, coloured by the app's state. */
function ReadyDonut({ app }: { app: ClusterApp }) {
  const pods = app.pods;
  const C = 2 * Math.PI * 15;
  const share = pods?.total ? pods.ready / pods.total : 0;
  const label = !pods ? "Pods loading" : pods.total ? `${pods.ready} of ${pods.total} pods ready` : "No pods";
  const text = !pods ? "…" : pods.total ? `${pods.ready}/${pods.total}` : "–";
  return (
    <svg className={`ready-donut tone-${appTone(app)}`} width="44" height="44" viewBox="0 0 36 36" role="img" aria-label={label}>
      <title>{label}</title>
      <circle className="ready-donut-track" cx="18" cy="18" r="15" />
      {share > 0 && <circle className="ready-donut-fill" cx="18" cy="18" r="15" strokeDasharray={`${share * C} ${C}`} transform="rotate(-90 18 18)" />}
      <text x="18" y="18" dy="0.35em" textAnchor="middle" fontSize={text.length > 4 ? 8 : 9.5}>
        {text}
      </text>
    </svg>
  );
}

/**
 * Rows led by the release each app runs. The left edge and the PR chip take the
 * release's colour, so every app on one PR matches; the donut shows pod health.
 */
function AppRows({ apps, env, now, action, dim = false, slots, tagsOf, tagNames, onTags }: ViewProps) {
  return (
    <ul className={`app-lines ${dim ? "dim" : ""}`}>
      {apps.map((a) => {
        const img = a.image;
        const key = releaseKey(a);
        const slot = key != null ? slots.get(key) : undefined;
        return (
          <li key={a.name} className={`app-line app-row tone-${appTone(a)} ${slot != null ? `rel-${slot}` : "rel-none"}`}>
            <ReadyDonut app={a} />
            <div className="app-line-name">
              <RouteLink to="cluster" search={{ env, app: a.name }} className="app-name">
                {a.name}
              </RouteLink>
              <AppNote app={a} now={now} />
              <TagChips tags={tagsOf(a.name)} />
            </div>
            <div className="app-line-release">
              <span className="release-chip">
                {img?.pr && <Ext href={img.pr.htmlUrl}>#{img.pr.number}</Ext>}
                {img?.pr && img.sha && <span aria-hidden> · </span>}
                {img?.sha && (
                  <Ext href={`${REPO_URL}/commit/${img.sha}`} className="sha">
                    {shortSha(img.sha)}
                  </Ext>
                )}
                {!img?.sha && (img ? img.tag : "No image")}
              </span>
              {img?.mixed && <span className="pill info small-pill" title="Pods run different commits, for example during a rollout">mixed</span>}
              <span className="release-title" title={img?.pr?.title}>
                {img?.pr ? img.pr.title : img?.sha ? <span className="muted">No PR found for this commit</span> : null}
              </span>
            </div>
            <div className="app-line-status">
              <StatusPills app={a} />
              <Restarts n={a.pods?.restarts} />
            </div>
            <div className="app-line-age">
              <AgeText app={a} now={now} />
            </div>
            <div className="row-action">
              <TagEditor app={a.name} tags={tagsOf(a.name)} names={tagNames} onChange={(t) => onTags(a.name, t)} />
              {action(a)}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function CardsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}

function RowsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18M3 12h18M3 18h18" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
      <line x1="2" x2="22" y1="2" y2="22" />
    </svg>
  );
}

const HEALTH_TONE: Record<string, string> = {
  Healthy: "ok",
  Progressing: "info",
  Degraded: "bad",
  Missing: "bad",
  Suspended: "grey",
  Unknown: "grey",
};

export function HealthPill({ health }: { health: string }) {
  return <span className={`pill ${HEALTH_TONE[health] ?? "grey"}`}>{health}</span>;
}

export function SyncPill({ sync }: { sync: string }) {
  return <span className={`pill ${sync === "Synced" ? "ok" : sync === "OutOfSync" ? "warn" : "grey"}`}>{sync === "OutOfSync" ? "Out of sync" : sync}</span>;
}

/** Short SHA and its PR, linked. */
export function ImageCell({ image, mixed }: { image: (ImageRef & { pr: PrRef | null }) | null; mixed?: boolean }) {
  if (!image) return <span className="muted small">—</span>;
  if (!image.sha)
    return (
      <span className="small">
        <code>{image.tag}</code>
      </span>
    );
  return (
    <span className="image-cell">
      <Ext href={`${REPO_URL}/commit/${image.sha}`} className="sha">
        <code>{shortSha(image.sha)}</code>
      </Ext>
      {image.pr ? (
        <Ext href={image.pr.htmlUrl} className="pr-link">
          #{image.pr.number} {image.pr.title}
        </Ext>
      ) : null}
      {mixed && <span className="pill info small-pill" title="Pods run different commits, for example during a rollout">mixed</span>}
    </span>
  );
}

// ── App detail ────────────────────────────────────────────────────────────

function useTree(env: ClusterEnv, app: string): Streamed<ClusterTreePayload> {
  const url = `/api/cluster/${env}/apps/${encodeURIComponent(app)}/tree`;
  const s = useShared<Streamed<ClusterTreePayload>>(`cluster-tree:${env}/${app}`, streamInto(url, "tree"), { keepMs: STREAM_KEEP_MS });
  return s ?? { payload: null, connected: true };
}

function AppDetail({ env, app, now, toast }: { env: ClusterEnv; app: string; now: number; toast: (t: string, tone?: "ok" | "bad") => void }) {
  const { payload: apps } = useClusterApps(env);
  const { tagsOf, setTags, tagNames } = useAppTags(apps, toast);
  const { payload, connected } = useTree(env, app);
  const summary = apps?.apps.find((a) => a.name === app) ?? null;
  const tree = payload?.tree ?? null;
  const [logPod, setLogPod] = useState<string | null>(null);
  // Logs only stream once opened.
  const [logsOpen, setLogsOpen] = useState(false);
  const logsRef = useRef<HTMLDivElement>(null);
  const group = summary?.group ?? (tree?.deployment?.kind === "Deployment" ? "svc" : "job");
  const newestSha = tree?.shas[0] ?? null;
  const olderPods = tree && tree.shas.length > 1 ? tree.pods.filter((p) => p.image?.sha && p.image.sha !== newestSha) : [];
  const olderImage = olderPods[0]?.image ?? null;
  const failing = summary?.operation?.message && summary.operation.phase !== "Succeeded";

  const openLogs = (pod: string | null) => {
    setLogPod(pod);
    setLogsOpen(true);
    requestAnimationFrame(() => logsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  return (
    <>
      <div className="cluster-toolbar">
        <RouteLink to="cluster" search={{ env, tab: group === "job" ? "jobs" : null }} className="link-button">
          ← All {group === "job" ? "jobs" : "services"}
        </RouteLink>
        <StreamBadge state={payload?.state ?? "loading"} message={payload?.message ?? null} connected={connected} />
      </div>
      {payload?.message && <div className="banner">{payload.message}</div>}

      <section className="cluster-card app-detail">
        <header className="app-detail-head">
          <div className="app-detail-title">
            <div className="app-pills">
              <h2 className="app-title">{app}</h2>
              {summary && <HealthPill health={summary.health} />}
              {summary && <SyncPill sync={summary.sync} />}
              {summary?.image?.mixed && <span className="pill warn">Mixed commits</span>}
              {summary?.operation && summary.operation.phase !== "Succeeded" && (
                <span className={`pill ${summary.operation.phase === "Running" ? "info" : "bad"}`} title={summary.operation.message ?? undefined}>
                  Sync {summary.operation.phase.toLowerCase()}
                </span>
              )}
            </div>
            <div className="muted small">
              {tree?.deployment && (
                <>
                  {tree.deployment.kind} <code>{tree.deployment.name}</code>
                  {summary && " · "}
                </>
              )}
              {summary && <SyncedAgo app={summary} now={now} />}
            </div>
          </div>
          <div className="app-actions">
            <SyncButton env={env} app={app} toast={toast} />
            {group === "svc" && <RestartButton env={env} app={app} toast={toast} />}
          </div>
          <TagToggles tags={tagsOf(app)} names={tagNames} onChange={(t) => setTags(app, t)} />
        </header>
        {failing && <p className="small fail-text app-detail-fail">{summary?.operation?.message}</p>}

        <div className="app-detail-body">
          <div className="app-detail-pods">
            <h3 className="cluster-group-title">
              Pods <span className="muted small">{tree ? tree.pods.length : ""}</span>
            </h3>
            {!tree ? (
              <p className="muted small">{payload?.state === "error" ? "Couldn’t read the app’s pods." : "Loading pods…"}</p>
            ) : tree.pods.length === 0 ? (
              <p className="muted small">No pods right now{group === "job" ? ". A CronJob only has pods while it runs." : "."}</p>
            ) : (
              <div className="pod-scroll">
                <table className="app-table pod-table">
                  <thead>
                    <tr>
                      <th>Pod</th>
                      <th>Status</th>
                      <th className="num">Ready</th>
                      <th className="num">Restarts</th>
                      <th>Age</th>
                      <th>Commit</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {tree.pods.map((p) => (
                      <PodRow
                        key={p.name}
                        pod={p}
                        stale={tree.shas.length > 1 && !!p.image?.sha && p.image.sha !== newestSha}
                        now={now}
                        selected={logsOpen && logPod === p.name}
                        onLogs={() => openLogs(p.name)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <aside className="app-detail-side small">
            <div>
              <div className="side-label">Running</div>
              {summary?.image ? (
                <>
                  <ReleaseTitle image={summary.image} />
                  <div className="muted">
                    <CommitLink image={summary.image} />
                    {summary.newestPodAt && ` · ${formatAge(summary.newestPodAt, now)} ago`}
                  </div>
                </>
              ) : (
                <span className="muted">Unknown</span>
              )}
            </div>
            {olderImage && (
              <div>
                <div className="side-label">Older pods on</div>
                <ReleaseTitle image={olderImage} />
                <div className="muted">
                  <CommitLink image={olderImage} /> · {olderPods.length} pod{olderPods.length > 1 ? "s" : ""}
                </div>
              </div>
            )}
            <div>
              <div className="side-label">Last sync</div>
              {summary?.syncedAt ? (
                <span title={new Date(summary.syncedAt).toLocaleString()}>{formatAge(summary.syncedAt, now)} ago</span>
              ) : (
                <span className="muted">None on record</span>
              )}
            </div>
            {summary?.revision && (
              <div>
                <div className="side-label">Infra commit</div>
                <Ext href={`${INFRA_URL}/commit/${summary.revision}`}>
                  <code>{shortSha(summary.revision)}</code>
                </Ext>
              </div>
            )}
            <div>
              <div className="side-label">Kind</div>
              {tree?.deployment?.kind ?? "—"} · {group === "job" ? "job" : "service"}
            </div>
          </aside>
        </div>
      </section>

      <div ref={logsRef} className="logs-anchor">
        {logsOpen ? (
          <LogsPanel
            env={env}
            app={app}
            pods={tree?.pods ?? []}
            allowAll={group === "svc"}
            pod={logPod ?? (group === "svc" ? "" : (tree?.pods[0]?.name ?? null))}
            onPod={setLogPod}
            onHide={() => setLogsOpen(false)}
          />
        ) : (
          <section className="cluster-card logs-closed">
            <button type="button" className="logs-open" onClick={() => openLogs(logPod)} aria-expanded={false}>
              <span className="logs-chevron" aria-hidden>
                ▸
              </span>
              <span className="cluster-group-title">Logs</span>
              <span className="muted small">Not streaming</span>
              <span className="logs-open-hint small">{group === "svc" ? "Open to tail all pods" : "Open to tail"}</span>
            </button>
          </section>
        )}
      </div>
    </>
  );
}

function PodRow({ pod, stale, now, selected, onLogs }: { pod: ClusterPod; stale: boolean; now: number; selected: boolean; onLogs: () => void }) {
  const bad = !pod.isReady && pod.phase !== "Completed" && pod.phase !== "Succeeded";
  return (
    <tr className={`${selected ? "selected" : ""}`}>
      <td>
        <code className="pod-name">{pod.name}</code>
      </td>
      <td>
        <span className={`pill ${pod.isReady ? "ok" : bad ? "bad" : "grey"}`}>{pod.phase}</span>
      </td>
      <td className="num">{pod.ready}</td>
      <td className={`num ${pod.restarts ? "warn-text" : ""}`}>{pod.restarts}</td>
      <td className="muted" title={pod.createdAt ? new Date(pod.createdAt).toLocaleString() : undefined}>
        {formatAge(pod.createdAt, now)}
      </td>
      <td>
        <ImageCell image={pod.image} />
        {stale && <span className="pill grey small-pill" title="An older commit than the newest pod">replaced</span>}
      </td>
      <td>
        <button className="link-button" onClick={onLogs}>
          Logs
        </button>
      </td>
    </tr>
  );
}

