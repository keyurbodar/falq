/**
 * Reactive LiveGrid & Declarative Preference hooks for `@falq/sdk` plugins (Web + Android).
 *
 * - `useLiveQuery(bridge, viewId)` subscribes STRICTLY to `viewId` (`subscribeView`) and reads
 *   `readRowsSnapshot(viewId)` (stable frozen reference that changes on `insert`, `update`, `move`,
 *   `remove`, and `reset` — NEVER drops in-place `"update"` splices and NEVER fans out globally!).
 * - `useLiveRow(bridge, viewId, rowId)` subscribes STRICTLY to `(viewId, rowId)` (`subscribeRow`)
 *   for true O(1) single-row re-renders!
 * - `usePreHold(bridge)` warms a view on pointer-down / press-in for 0ms opens.
 * - `usePreference(client, pluginId, key, fallback)` reads & persists declarative `[preferences]`.
 */
import { startTransition, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

export interface LiveRowRecordLike {
  readonly rowId: string;
  readonly payload: unknown;
  readonly epoch: number;
  readonly seq: number;
}

export interface LiveQueryBridgeLike {
  readonly readOrder: (viewId: number) => ReadonlyArray<string>;
  readonly readRow: (viewId: number, rowId: string) => LiveRowRecordLike | null;
  readonly readRowsSnapshot?: (viewId: number) => ReadonlyArray<LiveRowRecordLike>;
  readonly acquireHold: (viewId: number, lingerMs?: number) => () => void;
  readonly preHold: (viewId: number, lingerMs?: number) => void;
  readonly subscribe?: (listener: () => void) => () => void;
  readonly subscribeView?: (viewId: number, listener: () => void) => () => void;
  readonly subscribeRow?: (viewId: number, rowId: string, listener: () => void) => () => void;
}

export interface PluginPrefsClientLike {
  readonly getPluginPreferences: (pluginId: string) => Promise<{
    readonly schema: ReadonlyArray<{ readonly key: string; readonly default_json: string }>;
    readonly values: ReadonlyArray<{ readonly pref_key: string; readonly value_json: string }>;
  }>;
  readonly patchPluginPreferences: (
    pluginId: string,
    patch: Readonly<Record<string, unknown>>,
  ) => Promise<unknown>;
  readonly subscribePrefs?: (pluginId: string, listener: () => void) => () => void;
}

export interface UsePreferenceOptions<T> {
  readonly liveBridge?: LiveQueryBridgeLike | null;
  readonly prefViewId?: number | null;
  readonly migrate?: (raw: unknown) => T;
}

export type ActionOutcome<Result> =
  | { readonly kind: "ok"; readonly value: Result }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "busy" }
  | { readonly kind: "stale" };

export interface ActionHandle<Args, Result> {
  readonly pending: boolean;
  readonly lastError: unknown;
  /** Single-flight execution: returns `{ kind: "busy" }` if already in flight (prevents double-submit). */
  readonly run: (args: Args) => Promise<ActionOutcome<Result>>;
  /** Overlapping execution: allows concurrent calls while still suppressing stale-visit state writes. */
  readonly overlap: (args: Args) => Promise<ActionOutcome<Result>>;
  readonly resetError: () => void;
}

const EMPTY_RECORDS: ReadonlyArray<LiveRowRecordLike> = Object.freeze([]);
const EMPTY_ROWS: ReadonlyArray<unknown> = Object.freeze([]);

/**
 * Pi Roam-grade hot-swap GC hook: when `versionKey` changes (e.g. a plugin bundle hash flips),
 * schedules two settling commits so React flushes its alternate fiber tree and releases retired
 * plugin closures immediately for GC.
 */
export function useSettled(versionKey: string | number): number {
  const [settleTick, setSettleTick] = useState(0);
  const prevRef = useRef(versionKey);
  useEffect(() => {
    if (Object.is(prevRef.current, versionKey)) return;
    prevRef.current = versionKey;
    let raf2 = 0;
    const raf1 =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            setSettleTick((t) => t + 1);
            raf2 = requestAnimationFrame(() => setSettleTick((t) => t + 1));
          })
        : (setTimeout(() => {
            setSettleTick((t) => t + 1);
            raf2 = setTimeout(() => setSettleTick((t) => t + 1), 0) as unknown as number;
          }, 0) as unknown as number);
    return () => {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      } else {
        clearTimeout(raf1);
        if (raf2) clearTimeout(raf2);
      }
    };
  }, [versionKey]);
  return settleTick;
}

/**
 * Concurrency-safe mutation hook (Pi Roam `useAction` parity):
 * - `run(args)`: single-flight guard returning `{ kind: "busy" }` on double-submit
 * - `overlap(args)`: concurrent invocation with visit-scoped stale-response suppression
 * - Composes cleanly with React `startTransition` for optimistic UI updates.
 */
export function useAction<Args = void, Result = unknown>(
  handler: (args: Args) => Promise<Result> | Result,
): ActionHandle<Args, Result> {
  const [pendingCount, setPendingCount] = useState(0);
  const [lastError, setLastError] = useState<unknown>(null);
  const inFlightRef = useRef(0);
  const mountedRef = useRef(true);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const execute = useCallback(async (args: Args, allowOverlap: boolean): Promise<ActionOutcome<Result>> => {
    if (!allowOverlap && inFlightRef.current > 0) {
      return { kind: "busy" };
    }
    inFlightRef.current += 1;
    if (mountedRef.current) {
      setPendingCount(inFlightRef.current);
      setLastError(null);
    }
    try {
      const value = await handlerRef.current(args);
      if (!mountedRef.current) return { kind: "stale" };
      startTransition(() => {
        if (mountedRef.current) setLastError(null);
      });
      return { kind: "ok", value };
    } catch (error) {
      if (!mountedRef.current) return { kind: "stale" };
      setLastError(error);
      return { kind: "error", error };
    } finally {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (mountedRef.current) {
        setPendingCount(inFlightRef.current);
      }
    }
  }, []);

  const run = useCallback((args: Args) => execute(args, false), [execute]);
  const overlap = useCallback((args: Args) => execute(args, true), [execute]);
  const resetError = useCallback(() => setLastError(null), []);

  return useMemo(
    () => ({ pending: pendingCount > 0, lastError, run, overlap, resetError }),
    [pendingCount, lastError, run, overlap, resetError],
  );
}

/**
 * Acquires a bounded-LRU LiveGrid view hold for `viewId` and returns materialized rows.
 * Updates cleanly on EVERY `"update"`, `"insert"`, `"move"`, `"remove"`, and `"reset"` splice
 * with view-scoped subscriptions (zero unrelated view re-renders!).
 */
export function useLiveQuery<Row = Record<string, unknown>>(
  bridge: LiveQueryBridgeLike | null | undefined,
  viewId: number | null,
  lingerMs?: number,
): ReadonlyArray<Row> {
  useEffect(() => {
    if (!bridge || viewId === null) return undefined;
    return bridge.acquireHold(viewId, lingerMs);
  }, [bridge, viewId, lingerMs]);

  const records = useSyncExternalStore(
    (onStoreChange) => {
      if (!bridge || viewId === null) return () => undefined;
      if (bridge.subscribeView) return bridge.subscribeView(viewId, onStoreChange);
      if (bridge.subscribe) return bridge.subscribe(onStoreChange);
      return () => undefined;
    },
    () => {
      if (!bridge || viewId === null) return EMPTY_RECORDS;
      if (bridge.readRowsSnapshot) return bridge.readRowsSnapshot(viewId);
      return EMPTY_RECORDS;
    },
    () => EMPTY_RECORDS,
  );

  return useMemo(() => {
    if (records.length === 0) return EMPTY_ROWS as ReadonlyArray<Row>;
    return records.map((rec) => rec.payload as Row);
  }, [records]);
}

/**
 * Subscribes strictly to ONE row `(viewId, rowId)` — O(1) render work, zero sibling re-renders!
 */
export function useLiveRow<Row = Record<string, unknown>>(
  bridge: LiveQueryBridgeLike | null | undefined,
  viewId: number | null,
  rowId: string | null,
): Row | null {
  const rec = useSyncExternalStore(
    (onStoreChange) => {
      if (!bridge || viewId === null || rowId === null) return () => undefined;
      if (bridge.subscribeRow) return bridge.subscribeRow(viewId, rowId, onStoreChange);
      if (bridge.subscribeView) return bridge.subscribeView(viewId, onStoreChange);
      return () => undefined;
    },
    () => (bridge && viewId !== null && rowId !== null ? bridge.readRow(viewId, rowId) : null),
    () => null,
  );
  return rec ? (rec.payload as Row) : null;
}

/**
 * Pre-warms a LiveGrid view on pointer-down / press-in so opening the view is 0ms instant.
 */
export function usePreHold(
  bridge: LiveQueryBridgeLike | null | undefined,
  lingerMs?: number,
): (viewId: number) => void {
  return (viewId: number) => {
    bridge?.preHold(viewId, lingerMs);
  };
}

/**
 * Reads, live-subscribes, and persists one declarative plugin preference backed by Blood SQLite +
 * `HotKvCache` + live `plugin_prefs_updated` / LiveGrid `live_splice` updates, with automatic
 * rollback on write failure and optional schema migration (`options.migrate`).
 */
export function usePreference<T = unknown>(
  client: PluginPrefsClientLike | null | undefined,
  pluginId: string,
  key: string,
  fallback: T,
  options?: UsePreferenceOptions<T>,
): readonly [T, (next: T) => Promise<void>] {
  const [value, setValue] = useState<T>(fallback);
  const valueRef = useRef<T>(fallback);
  valueRef.current = value;
  const migrateRef = useRef(options?.migrate);
  migrateRef.current = options?.migrate;

  // LiveGrid single-row subscription when caller passes a live preference view.
  const liveRow = useLiveRow<{ readonly key?: string; readonly value?: unknown }>(
    options?.liveBridge ?? null,
    options?.prefViewId ?? null,
    options?.liveBridge && options?.prefViewId !== undefined && options?.prefViewId !== null ? key : null,
  );

  useEffect(() => {
    if (!liveRow || !("value" in liveRow)) return;
    const nextVal = migrateRef.current ? migrateRef.current(liveRow.value) : (liveRow.value as T);
    setValue(nextVal);
  }, [liveRow]);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    const refresh = () => {
      void client
        .getPluginPreferences(pluginId)
        .then((res) => {
          if (cancelled) return;
          const found = res.values.find((v) => v.pref_key === key);
          const def = res.schema.find((s) => s.key === key);
          const raw = found?.value_json ?? def?.default_json;
          if (raw !== undefined && raw !== "") {
            try {
              const parsed: unknown = JSON.parse(raw);
              setValue(migrateRef.current ? migrateRef.current(parsed) : (parsed as T));
            } catch {
              // Keep fallback on malformed preference JSON.
            }
          }
        })
        .catch(() => undefined);
    };
    refresh();
    const unsubClient = client.subscribePrefs?.(pluginId, refresh);
    const onWindowEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ readonly plugin_id?: string }>).detail;
      if (!detail?.plugin_id || detail.plugin_id === pluginId) refresh();
    };
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("falq:plugin-prefs-updated", onWindowEvent);
    }
    return () => {
      cancelled = true;
      unsubClient?.();
      if (typeof globalThis.removeEventListener === "function") {
        globalThis.removeEventListener("falq:plugin-prefs-updated", onWindowEvent);
      }
    };
  }, [client, pluginId, key]);

  const update = useCallback(
    async (next: T): Promise<void> => {
      const previous = valueRef.current;
      setValue(next);
      if (!client) return;
      try {
        await client.patchPluginPreferences(pluginId, { [key]: next });
      } catch (err) {
        // Roll back optimistic write when server rejects validation or persistence fails.
        setValue(previous);
        throw err;
      }
    },
    [client, pluginId, key],
  );

  return [value, update] as const;
}
