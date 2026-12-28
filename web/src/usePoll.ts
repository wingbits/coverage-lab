// Fetching for the pages, in two shapes:
//
// usePoll: fetch now and again every so often. It pauses while the tab is
// hidden (a forgotten tab shouldn't pull data all day) and fetches as soon as
// it's shown again. A failed fetch keeps the last data and reports the error
// beside it, so a page can say "couldn't update" without losing what it shows.
//
// useLatest: fetch for a value that changes quickly, like a window being
// dragged. One request at a time: when it's done, the newest value is fetched
// next, so results keep arriving while dragging and none is thrown away
// half-done. A failure is retried after a few seconds.

import { useCallback, useEffect, useRef, useState } from "react";

export interface Fetched<T> {
  data: T | null;
  /** The last fetch's error, if it failed; data is then what was fetched before. */
  error: string | null;
  /** A fetch is in flight. */
  loading: boolean;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function usePoll<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  intervalMs: number,
  deps: readonly unknown[],
): Fetched<T> & { reload: () => void } {
  const [state, setState] = useState<Fetched<T>>({ data: null, error: null, loading: true });
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const kick = useRef<() => void>(() => {});

  useEffect(() => {
    const ctrl = new AbortController();
    let timer: number | undefined;
    let busy = false;
    const tick = async () => {
      window.clearTimeout(timer);
      if (busy || ctrl.signal.aborted) return;
      busy = true;
      setState((s) => (s.loading ? s : { ...s, loading: true }));
      try {
        const data = await fetcherRef.current(ctrl.signal);
        if (!ctrl.signal.aborted) setState({ data, error: null, loading: false });
      } catch (e) {
        if (!ctrl.signal.aborted) setState((s) => ({ data: s.data, error: message(e), loading: false }));
      }
      busy = false;
      if (!ctrl.signal.aborted && !document.hidden) timer = window.setTimeout(() => void tick(), intervalMs);
    };
    const onVisible = () => {
      if (!document.hidden) void tick();
      else window.clearTimeout(timer);
    };
    kick.current = () => void tick();
    document.addEventListener("visibilitychange", onVisible);
    void tick();
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, ...deps]);

  const reload = useCallback(() => kick.current(), []);
  return { ...state, reload };
}

const RETRY_MS = 5000;
/** A request still out after this long makes `slow` true: the chart shown may be well behind. */
const SLOW_MS = 500;
/** Results kept, so going back over a window just seen (scrubbing back and forth) shows it at once. */
const CACHE_SIZE = 60;
/** How long a kept result is used: the newest block keeps filling, so not for long. */
const CACHE_MS = 60_000;

export interface Latest<T> extends Fetched<T> {
  /**
   * True once a request has been out for a while (or failed). Use this, not
   * `loading`, to dim a chart: while dragging a request is nearly always out,
   * and dimming on each one makes the chart flicker.
   */
  slow: boolean;
  /** The key (as keyOf gives it) that `data` is for: compare it before showing `data` as the current answer. */
  key: string | null;
}

/**
 * Fetch for `key` (null: nothing to fetch). `fetcher` is called with the key
 * in effect when a fetch starts; results are shown in the order they started.
 * Recent results are kept for a minute and reused.
 */
export function useLatest<K, T>(key: K | null, keyOf: (k: K) => string, fetcher: (k: K, signal: AbortSignal) => Promise<T>): Latest<T> {
  const [state, setState] = useState<Latest<T>>({ data: null, error: null, loading: false, slow: false, key: null });
  const want = useRef<K | null>(key);
  want.current = key;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const busy = useRef(false);
  const done = useRef<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const retry = useRef<number | undefined>(undefined);
  const slowTimer = useRef<number | undefined>(undefined);
  const cache = useRef(new Map<string, { data: T; at: number }>());
  const id = key === null ? null : keyOf(key);

  const run = useCallback(() => {
    // Kept results first: as many as the newest key allows without a request.
    for (;;) {
      const k = want.current;
      if (busy.current || k === null) return;
      const kid = keyOf(k);
      if (kid === done.current) return;
      const hit = cache.current.get(kid);
      if (!hit || Date.now() - hit.at > CACHE_MS) break;
      done.current = kid;
      window.clearTimeout(slowTimer.current);
      setState({ data: hit.data, error: null, loading: false, slow: false, key: kid });
    }
    const k = want.current!;
    const kid = keyOf(k);
    busy.current = true;
    window.clearTimeout(retry.current);
    const c = (ctrl.current ??= new AbortController());
    setState((s) => (s.loading ? s : { ...s, loading: true }));
    window.clearTimeout(slowTimer.current);
    slowTimer.current = window.setTimeout(() => setState((s) => (s.slow ? s : { ...s, slow: true })), SLOW_MS);
    fetcherRef.current(k, c.signal).then(
      (data) => {
        if (c.signal.aborted) return;
        busy.current = false;
        done.current = kid;
        window.clearTimeout(slowTimer.current);
        cache.current.delete(kid);
        cache.current.set(kid, { data, at: Date.now() });
        if (cache.current.size > CACHE_SIZE) cache.current.delete(cache.current.keys().next().value!);
        const next = want.current;
        const more = next !== null && keyOf(next) !== kid;
        setState({ data, error: null, loading: more, slow: false, key: kid });
        if (more) run();
      },
      (e: unknown) => {
        if (c.signal.aborted) return;
        busy.current = false;
        window.clearTimeout(slowTimer.current);
        setState((s) => ({ ...s, error: message(e), loading: false, slow: true }));
        const next = want.current;
        if (next !== null && keyOf(next) !== kid) run();
        else retry.current = window.setTimeout(run, RETRY_MS);
      },
    );
    // keyOf is expected to be stable (a module-level function).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    run();
  }, [id, run]);

  useEffect(
    () => () => {
      ctrl.current?.abort();
      window.clearTimeout(retry.current);
      window.clearTimeout(slowTimer.current);
    },
    [],
  );

  return state;
}
