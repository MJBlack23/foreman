import { existsSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { clusterRoutes, ClusterService, dashboardOrigins, macConfirm, originAllowed } from "./cluster.ts";
import { loadArgoConfig, loadConfig } from "./config.ts";
import { getSetting, importLegacy, openDb, setSetting } from "./db.ts";
import { NIGHT_SHIFT_APPROVED_LABEL, NIGHT_SHIFT_REVIEW_LABEL, needsReReview } from "../core/pr.ts";
import { ghToken, GitHub } from "./github.ts";
import { HiddenPrsStore, hiddenPrRoutes } from "./hiddenPrs.ts";
import { ideaRoutes, IdeasStore } from "./ideas.ts";
import { FocusTracker } from "./focus.ts";
import { sendNotification } from "./notify.ts";
import { loadNightShiftConfig, NightShiftStore, NightShiftWatcher, nightShiftRoutes } from "./nightShift.ts";
import { Poller } from "./poller.ts";
import { PrefsStore } from "./prefs.ts";
import { loadLinearKey, QueueWatcher, queueRoutes } from "./queue.ts";
import { SeenStore } from "./store.ts";
import { loadWorkersConfig, WorkersService, workersRoutes } from "./workers.ts";

const db = openDb();
const config = loadConfig({ sound: getSetting(db, "sound"), port: getSetting(db, "port") });
const imported = importLegacy(db, config.dataDir);
if (imported) console.log(`[db] imported ${imported.join(", ")} from ${config.dataDir} (the files are left in place)`);
const webDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "web");
const dashboardUrl = `http://localhost:${config.port}`;
const gh = new GitHub(ghToken(), {
  load: () => getSetting<{ until: number; strikes: number }>(db, "githubCooldown"),
  save: (v) => setSetting(db, "githubCooldown", v),
});
// The manual kill switch, read before anything snapshots it.
gh.enabled = getSetting<boolean>(db, "githubPolling") ?? true;
const store = new SeenStore(db);
const prefs = new PrefsStore(db);
const hiddenPrs = new HiddenPrsStore(db);
const poller = new Poller(gh, store, prefs, (n) => sendNotification(n, config.sound), dashboardUrl, hiddenPrs);
const argoConfig = loadArgoConfig(config.dataDir);
const origins = dashboardOrigins(config.port, [Number(process.env.VITE_PORT ?? 5173)]);
const nativeConfirm = process.env.ARGO_NATIVE_CONFIRM === "0" ? undefined : macConfirm;
const ideas = new IdeasStore(db);
// GitHub polling only runs while a Foreman page is focused and the kill switch is on, to stay under GitHub's rate limits.
const focus = new FocusTracker();
const githubLive = () => gh.enabled && focus.active;
const queue = new QueueWatcher({
  apiKey: loadLinearKey(),
  prs: () => poller.snapshot().prs,
  branchesMatching: (terms) => gh.branchesMatching(terms),
  githubActive: githubLive,
  seen: store,
  notify: (n) => sendNotification(n, config.sound),
  dashboardUrl,
});
focus.subscribe((active) => {
  console.log(`[focus] ${active ? "page focused" : "no page focused"}: GitHub polling ${githubLive() ? "on" : "paused"}`);
  poller.setActive(githubLive());
  if (githubLive()) void queue.refreshBranches();
});
// A new or closed PR moves issues in or out of the queue without waiting for Linear.
poller.subscribe(() => queue.republish());
const nightShift = new NightShiftWatcher({
  config: loadNightShiftConfig(),
  store: new NightShiftStore(db),
  seen: store,
  notify: (n) => sendNotification(n, config.sound),
  dashboardUrl,
  confirm: nativeConfirm,
});
const cluster = new ClusterService({
  config: argoConfig,
  gh,
  db,
  port: config.port,
  // The dashboard itself, and Vite's dev server (which proxies /api here).
  origins,
  runInfo: (id) => poller.runInfo(id),
  // Prod writes also need a click in a native macOS dialog, so a local script can't make one alone.
  nativeConfirm,
});

// Read-only, and only fetched while the Workers page asks for it.
const workers = new WorkersService(loadWorkersConfig(), cluster.prs);

const app = new Hono();

// Local-only tool: refuse requests whose Host isn't loopback (DNS rebinding).
app.use("*", async (c, next) => {
  const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return c.text("Forbidden", 403);
  await next();
});

app.get("/api/state", (c) => c.json(poller.snapshot()));

app.get("/api/events", (c) =>
  streamSSE(c, async (stream) => {
    const client = c.req.query("client") || crypto.randomUUID();
    focus.set(client, c.req.query("focused") === "1");
    await stream.writeSSE({ event: "snapshot", data: JSON.stringify(poller.snapshot()) });
    await stream.writeSSE({ event: "nightshift", data: JSON.stringify(nightShift.state()) });
    await stream.writeSSE({ event: "ideas", data: JSON.stringify(ideas.list()) });
    await stream.writeSSE({ event: "queue", data: JSON.stringify(queue.state()) });
    const unsubscribe = poller.subscribe((s) => {
      stream.writeSSE({ event: "snapshot", data: JSON.stringify(s) }).catch(() => {});
    });
    const unsubscribeNs = nightShift.subscribe((s) => {
      stream.writeSSE({ event: "nightshift", data: JSON.stringify(s) }).catch(() => {});
    });
    const unsubscribeIdeas = ideas.subscribe((list) => {
      stream.writeSSE({ event: "ideas", data: JSON.stringify(list) }).catch(() => {});
    });
    const unsubscribeQueue = queue.subscribe((q) => {
      stream.writeSSE({ event: "queue", data: JSON.stringify(q) }).catch(() => {});
    });
    const heartbeat = setInterval(() => {
      stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
    }, 25_000);
    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        unsubscribe();
        unsubscribeNs();
        unsubscribeIdeas();
        unsubscribeQueue();
        focus.remove(client);
        clearInterval(heartbeat);
        resolve();
      });
    });
  }),
);

app.get("/api/runs/:id/jobs", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: "bad run id" }, 400);
  try {
    const payload = await poller.liveJobs(id);
    return payload ? c.json(payload) : c.json({ error: "not one of your runs" }, 404);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

/** A page reports whether it's focused; see FocusTracker. */
app.post("/api/focus", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { client?: unknown; focused?: unknown } | null;
  if (typeof body?.client !== "string" || !body.client || typeof body.focused !== "boolean") {
    return c.json({ error: "Send { client: string, focused: boolean }." }, 400);
  }
  focus.set(body.client, body.focused);
  return c.json({ active: focus.active });
});

/** The GitHub kill switch: { on: false } stops every GitHub call until it's turned back on. Saved across restarts. */
app.post("/api/github", async (c) => {
  if (!originAllowed(c.req.header("origin"), c.req.header("content-type"), origins)) {
    return c.json({ error: "Forbidden: this must come from the dashboard page." }, 403);
  }
  const body = (await c.req.json().catch(() => null)) as { on?: unknown } | null;
  if (typeof body?.on !== "boolean") return c.json({ error: "Send { on: boolean }." }, 400);
  gh.enabled = body.on;
  setSetting(db, "githubPolling", body.on);
  console.log(`[github] polling switched ${body.on ? "on" : "off"} from the page`);
  poller.setActive(githubLive());
  poller.republish();
  if (githubLive()) void queue.refreshBranches();
  return c.json({ on: gh.enabled });
});

app.post("/api/refresh", async (c) => {
  if (!gh.enabled) return c.json({ ok: false, lastError: "GitHub polling is switched off" }, 409);
  await poller.refreshNow();
  return c.json({ ok: true, lastError: poller.snapshot().lastError });
});

app.post("/api/prefs", async (c) => {
  const body = await c.req.json().catch(() => null);
  poller.setPrefs(body);
  return c.json(prefs.get());
});

app.post("/api/viewed", async (c) => {
  const body = await c.req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }));
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
  store.markViewed(ids);
  poller.republish();
  return c.json({ ok: true });
});

/** Re-review: remove and re-add night-shift-review on a PR whose review looks stuck (see needsReReview). */
app.post("/api/prs/:number/re-review", async (c) => {
  if (!originAllowed(c.req.header("origin"), c.req.header("content-type"), origins)) {
    return c.json({ error: "Forbidden: this must come from the dashboard page." }, 403);
  }
  const number = Number(c.req.param("number"));
  const pr = poller.snapshot().prs.find((p) => p.number === number);
  if (!pr) return c.json({ error: `#${c.req.param("number")} isn't one of the PRs Foreman watches` }, 404);
  if (!needsReReview(pr, Date.now())) {
    return c.json({ error: `#${number} needs ${NIGHT_SHIFT_REVIEW_LABEL}, no ${NIGHT_SHIFT_APPROVED_LABEL}, and 10 quiet minutes before a re-review` }, 409);
  }
  try {
    const result = await gh.reReview(number);
    console.log(`[github] re-review #${number}: ${result}`);
    void poller.refreshNow();
    return c.json({ result });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

clusterRoutes(app, cluster);
hiddenPrRoutes(app, hiddenPrs, origins, () => poller.republish());
nightShiftRoutes(app, nightShift, origins);
ideaRoutes(app, ideas, origins);
queueRoutes(app, queue, origins);
workersRoutes(app, workers);

// The page polls this and reloads itself when `vite build --watch` writes a new build.
app.get("/api/build", (c) => {
  try {
    return c.json({ id: String(statSync(join(webDir, "index.html")).mtimeMs) });
  } catch {
    return c.json({ id: null });
  }
});

// Production: serve the Vite build. In dev, Vite serves the page and proxies /api.
if (existsSync(webDir)) {
  const root = relative(process.cwd(), webDir) || ".";
  app.use("/*", serveStatic({ root }));
  app.get("*", serveStatic({ path: join(root, "index.html") }));
} else {
  app.get("/", (c) => c.text("No web build found. Run `pnpm build`, or use `pnpm dev` and open the Vite URL."));
}

serve({ fetch: app.fetch, port: config.port, hostname: "127.0.0.1" }, () => {
  console.log(`Foreman on ${dashboardUrl} (sound: ${config.sound === false ? "off" : config.sound})`);
  for (const e of cluster.info())
    console.log(`[argo:${e.id}] ${e.configured ? `using ${e.host}` : `not configured (missing ${e.missing.join(", ")})`}`);
  const ns = nightShift.missing();
  console.log(`[night-shift] watching ${nightShift.state().url}${ns.length ? ` (missing ${ns.join(", ")})` : ""}`);
  console.log(`[queue] ${queue.configured ? "watching Linear" : "not configured (missing LINEAR_API_KEY)"}`);
  const wm = loadWorkersConfig().missing;
  console.log(`[workers] ${wm.length ? `not configured (missing ${wm.join(", ")})` : "ready"}`);
  poller.start();
  nightShift.start();
  queue.start();
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    poller.stop();
    nightShift.stop();
    queue.stop();
    cluster.dispose();
    db.close();
    process.exit(0);
  });
}
