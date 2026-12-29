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
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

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
}

const EMPTY_RECORDS: ReadonlyArray<LiveRowRecordLike> = Object.freeze([]);
const EMPTY_ROWS: ReadonlyArray<unknown> = Object.freeze([]);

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
 * Reads and persists one declarative plugin preference backed by Blood SQLite + `HotKvCache`.
 */
export function usePreference<T = unknown>(
  client: PluginPrefsClientLike | null | undefined,
  pluginId: string,
  key: string,
  fallback: T,
): readonly [T, (next: T) => Promise<void>] {
  const [value, setValue] = useState<T>(fallback);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    void client
      .getPluginPreferences(pluginId)
      .then((res) => {
        if (cancelled) return;
        const found = res.values.find((v) => v.pref_key === key);
        const def = res.schema.find((s) => s.key === key);
        const raw = found?.value_json ?? def?.default_json;
        if (raw !== undefined && raw !== "") {
          try {
            setValue(JSON.parse(raw) as T);
          } catch {
            // Keep fallback on malformed preference JSON.
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, pluginId, key]);

  const update = async (next: T): Promise<void> => {
    setValue(next);
    if (client) {
      await client.patchPluginPreferences(pluginId, { [key]: next });
    }
  };

  return [value, update] as const;
}
