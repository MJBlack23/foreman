import { useCallback, useSyncExternalStore } from "react";

/**
 * Server data that outlives the component showing it, so switching pages
 * (cluster list ⇄ app, dashboard ⇄ workers) shows the last answer at once
 * instead of refetching from nothing.
 *
 * A *slot* holds one value. A *source* keeps it fresh (an EventSource, a poll)
 * while at least one component reads the slot, and stops `keepMs` after the last
 * one goes, so a quick round trip reuses the open connection too.
 */

type Updater<T> = T | ((prev: T | undefined) => T);
export type Setter<T> = (v: Updater<T>) => void;
/** Starts keeping a slot fresh; returns how to stop. */
export type Start<T> = (set: Setter<T>) => () => void;

interface Slot {
  value: unknown;
  listeners: Set<() => void>;
}
interface Source {
  refs: number;
  stop: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const slots = new Map<string, Slot>();
const sources = new Map<string, Source>();

function slot(key: string): Slot {
  let s = slots.get(key);
  if (!s) slots.set(key, (s = { value: undefined, listeners: new Set() }));
  return s;
}

/** Write a slot from outside its source, e.g. a forced refresh. */
export function setShared<T>(key: string, v: Updater<T>) {
  const s = slot(key);
  s.value = typeof v === "function" ? (v as (prev: T | undefined) => T)(s.value as T | undefined) : v;
  for (const fn of s.listeners) fn();
}

export function getShared<T>(key: string): T | undefined {
  return slots.get(key)?.value as T | undefined;
}

function acquire<T>(key: string, sourceKey: string, start: Start<T>, keepMs: number) {
  let src = sources.get(sourceKey);
  if (src) {
    if (src.timer) clearTimeout(src.timer);
    src.timer = null;
    src.refs++;
  } else {
    src = { refs: 1, timer: null, stop: () => {} };
    sources.set(sourceKey, src);
    src.stop = start((v) => setShared(key, v));
  }
  const held = src;
  return () => {
    if (--held.refs > 0) return;
    const end = () => {
      held.stop();
      if (sources.get(sourceKey) === held) sources.delete(sourceKey);
    };
    if (keepMs > 0) held.timer = setTimeout(end, keepMs);
    else end();
  };
}

/**
 * Read slot `key`, kept fresh by `start` while any component reads it.
 * `start` is taken from the first reader; give a different `source` key to
 * restart it when its inputs change (the slot keeps its value meanwhile).
 */
export function useShared<T>(key: string | null, start: Start<T>, opts: { source?: string; keepMs?: number } = {}): T | undefined {
  const sourceKey = key === null ? null : (opts.source ?? key);
  const keepMs = opts.keepMs ?? 30_000;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (key === null || sourceKey === null) return () => {};
      const s = slot(key);
      s.listeners.add(onChange);
      const release = acquire(key, sourceKey, start, keepMs);
      return () => {
        s.listeners.delete(onChange);
        release();
      };
    },
    // `start` is deliberately left out: a new closure each render must not restart the source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, sourceKey, keepMs],
  );
  return useSyncExternalStore(subscribe, () => (key === null ? undefined : (slots.get(key)?.value as T | undefined)));
}

/** Poll `load` every `everyMs` while the tab is visible, at once when it becomes visible again. */
export function poll(load: () => Promise<void> | void, everyMs: number): () => void {
  void load();
  const t = setInterval(() => document.visibilityState === "visible" && void load(), everyMs);
  const onVisible = () => document.visibilityState === "visible" && void load();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearInterval(t);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
