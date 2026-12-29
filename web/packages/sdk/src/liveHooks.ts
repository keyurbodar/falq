/**
 * Reactive LiveGrid & Declarative Preference hooks for `@falq/sdk` plugins (Web + Android).
 *
 * Plugins call `useLiveQuery(bridge, viewId)`, `usePreHold(bridge, viewId)`, or
 * `usePreference(client, pluginId, key)` — zero WebSocket setup, zero polling loops,
 * O(1) row-only re-renders powered by Blood `pkg/live` + Effect `AtomRegistry`.
 */
import { useEffect, useState, useSyncExternalStore } from "react";

export interface LiveQueryBridgeLike {
  readonly readOrder: (viewId: number) => ReadonlyArray<string>;
  readonly readRow: (viewId: number, rowId: string) => { readonly payload: unknown } | null;
  readonly acquireHold: (viewId: number, lingerMs?: number) => () => void;
  readonly preHold: (viewId: number, lingerMs?: number) => void;
  readonly subscribe?: (listener: () => void) => () => void;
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

/**
 * Acquires a bounded-LRU LiveGrid view hold for `viewId` and returns materialized rows.
 * Releases into linger cache on unmount so instant Back navigation hits warm 0ms state.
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

  const order = useSyncExternalStore(
    (onStoreChange) => (bridge?.subscribe ? bridge.subscribe(onStoreChange) : () => undefined),
    () => (bridge && viewId !== null ? bridge.readOrder(viewId) : EMPTY_ORDER),
    () => EMPTY_ORDER,
  );

  if (!bridge || viewId === null || order.length === 0) return EMPTY_ROWS as ReadonlyArray<Row>;
  const out: Row[] = [];
  for (const rowId of order) {
    const rec = bridge.readRow(viewId, rowId);
    if (rec !== null) out.push(rec.payload as Row);
  }
  return out;
}

const EMPTY_ORDER: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_ROWS: ReadonlyArray<unknown> = Object.freeze([]);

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
