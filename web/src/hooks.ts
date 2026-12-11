import { useEffect, useState } from "react";
import type { Idea } from "../../core/ideas.ts";
import type { NightShiftState } from "../../core/nightShift.ts";
import type { QueueState } from "../../core/queue.ts";
import type { Snapshot } from "../../core/types.ts";

/**
 * The last of each pushed state, kept for this tab, so a reload (every new
 * build reloads the page) paints at once instead of waiting for the stream.
 */
const CACHE_PREFIX = "foreman:last:";
function cached<T>(event: string): T | null {
  try {
    const raw = sessionStorage.getItem(CACHE_PREFIX + event);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function remember(event: string, raw: string) {
  try {
    sessionStorage.setItem(CACHE_PREFIX + event, raw);
  } catch {
    // Full or blocked: the stream still works, a reload just starts empty.
  }
}

/** Live state pushed by the server over SSE. EventSource reconnects on its own. */
export function useSnapshot(): {
  snapshot: Snapshot | null;
  nightShift: NightShiftState | null;
  ideas: Idea[] | null;
  queue: QueueState | null;
  connected: boolean;
} {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => cached("snapshot"));
  const [nightShift, setNightShift] = useState<NightShiftState | null>(() => cached("nightshift"));
  const [ideas, setIdeas] = useState<Idea[] | null>(() => cached("ideas"));
  const [queue, setQueue] = useState<QueueState | null>(() => cached("queue"));
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    // The server polls GitHub only while some Foreman page is focused, so say when this one is.
    const client = crypto.randomUUID();
    const focused = () => document.visibilityState === "visible" && document.hasFocus();
    let sent: boolean | null = null;
    const report = (force = false) => {
      const now = focused();
      if (!force && now === sent) return;
      sent = now;
      void fetch("/api/focus", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client, focused: now }),
      }).catch(() => {});
    };
    const onChange = () => report();
    window.addEventListener("focus", onChange);
    window.addEventListener("blur", onChange);
    document.addEventListener("visibilitychange", onChange);
    const es = new EventSource(`/api/events?client=${client}&focused=${focused() ? 1 : 0}`);
    const on = <T,>(event: string, set: (v: T) => void) =>
      es.addEventListener(event, (e) => {
        const raw = (e as MessageEvent).data as string;
        set(JSON.parse(raw));
        remember(event, raw);
      });
    on("snapshot", setSnapshot);
    on("nightshift", setNightShift);
    on("ideas", setIdeas);
    on("queue", setQueue);
    // A reconnect reuses the URL's focus value from page load, so correct it.
    es.onopen = () => {
      setConnected(true);
      report(true);
    };
    es.onerror = () => setConnected(false);
    return () => {
      es.close();
      window.removeEventListener("focus", onChange);
      window.removeEventListener("blur", onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, []);
  return { snapshot, nightShift, ideas, queue, connected };
}

/** Re-render every `ms` so elapsed / time-left tick between polls. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * Once the page has been visible and focused for a few seconds, tell the
 * server the "New" events have been seen. The badges clear on the next push.
 */
export function useMarkViewed(newIds: string[], delayMs = 4000) {
  const key = newIds.join(",");
  useEffect(() => {
    if (!key) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      timer = setTimeout(() => void markViewed(key.split(",")), delayMs);
    };
    arm();
    window.addEventListener("focus", arm);
    window.addEventListener("blur", arm);
    document.addEventListener("visibilitychange", arm);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", arm);
      window.removeEventListener("blur", arm);
      document.removeEventListener("visibilitychange", arm);
    };
  }, [key, delayMs]);
}

export function markViewed(ids: string[]) {
  if (ids.length === 0) return Promise.resolve();
  return fetch("/api/viewed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids }),
  });
}

/**
 * Reload the page when the server has a newer build (from `pnpm start`'s
 * `vite build --watch`). Waits while a confirm dialog is open.
 */
export function useBuildReload(everyMs = 3000) {
  useEffect(() => {
    let first: string | null | undefined;
    let stopped = false;
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const { id } = (await fetch("/api/build").then((r) => r.json())) as { id: string | null };
        if (stopped || !id) return;
        if (first === undefined) first = id;
        else if (id !== first && !document.querySelector(".dialog")) location.reload();
      } catch {
        // Server restarting; try again next time.
      }
    };
    void check();
    const t = setInterval(check, everyMs);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [everyMs]);
}
