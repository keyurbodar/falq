/**
 * Canonical cross-platform client for Falq LiveGrid (`/api/v1/live/*`),
 * Durable v2 (`/api/v1/durable/*`), and Plugin OS (`/api/v1/ext/*`).
 *
 * Shared by BOTH Web (`apps/web`) and Android (`apps/mobile-nitro`) — zero duplicated
 * transport or store logic, powered by OpenAPI-generated `callRoute`.
 */
import type { LiveGridBridge, LiveRowSplice } from "../state/liveHolds.ts";
import {
  callRoute,
  type GeneratedFalqRequestOptions,
  type GeneratedFalqTransport,
} from "./generated/client.generated.ts";
import type { FalqRouteMethod } from "./generated/routes.generated.ts";
import {
  decodePackedLiveSplice,
  decodePackedWsFrame,
  encodePackedLiveSplice,
  encodePackedWsFrame,
  type FalqWsEncoding,
  negotiateFalqWsUrl,
} from "./socket.ts";
import type { FalqStore } from "./store.ts";

export {
  decodePackedLiveSplice,
  decodePackedWsFrame,
  encodePackedLiveSplice,
  encodePackedWsFrame,
  type FalqWsEncoding,
  negotiateFalqWsUrl,
};

export interface LiveViewRegistration {
  readonly ok: boolean;
  readonly view_id: number;
  readonly cursor: { readonly epoch: number; readonly seq: number };
  readonly rows: ReadonlyArray<{
    readonly row_id: string;
    readonly sort_key: number;
    readonly payload_json: string;
    readonly version: number;
  }>;
}

export interface BuiltinModuleInfo {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly in_use: number;
  readonly category: string;
}

export interface PluginPrefSchemaItem {
  readonly key: string;
  readonly label: string;
  readonly kind: "string" | "boolean" | "number" | "select" | "secret";
  readonly description: string;
  readonly default_json: string;
  readonly options: ReadonlyArray<string>;
}

export interface PluginPrefValueRow {
  readonly pref_key: string;
  readonly value_json: string;
  readonly updated_at_ms: number;
}

export interface ResolvedPluginPreference {
  readonly key: string;
  readonly label: string;
  readonly kind: PluginPrefSchemaItem["kind"];
  readonly description: string;
  readonly options: ReadonlyArray<string>;
  readonly value: unknown;
  readonly isDefault: boolean;
}

function safeJsonParse(raw: string, fallback: unknown = null): unknown {
  if (raw === "") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Merges declarative plugin `[preferences]` schema with persisted SQLite values for
 * zero-boilerplate auto-rendering on both Web and Android Settings screens.
 */
export function resolvePluginPreferences(
  schema: ReadonlyArray<PluginPrefSchemaItem>,
  values: ReadonlyArray<PluginPrefValueRow>,
): ReadonlyArray<ResolvedPluginPreference> {
  const byKey = new Map<string, string>();
  for (const row of values) byKey.set(row.pref_key, row.value_json);
  return schema.map((def) => {
    const persisted = byKey.get(def.key);
    const isDefault = persisted === undefined;
    return {
      key: def.key,
      label: def.label,
      kind: def.kind,
      description: def.description,
      options: def.options,
      value: safeJsonParse(isDefault ? def.default_json : persisted, null),
      isDefault,
    };
  });
}

/**
 * Connects live `/ws` `live_splice` events (JSON or binary `bind.Pack`) from `FalqStore`
 * directly into `LiveGridBridge` (Effect `AtomRegistry`).
 */
export function connectLiveGridToStore(store: FalqStore, bridge: LiveGridBridge): () => void {
  const unsubSplice = store.listenLiveSplices((splice) => {
    bridge.applySplice(splice as LiveRowSplice);
  });
  const unsubExt = store.listenExtensionEvents((evt) => {
    if (evt.event === "extensions_reloaded") {
      bridge.flushExtApply();
    }
  });
  return () => {
    unsubSplice();
    unsubExt();
  };
}

export interface LiveExtHttpClient {
  readonly liveStats: () => Promise<Record<string, unknown>>;
  readonly registerLiveView: (input: {
    readonly table?: number;
    readonly plugin_id?: string;
    readonly table_name?: string;
    readonly scope?: string;
    readonly col_mask?: number;
    readonly limit?: number;
  }) => Promise<LiveViewRegistration>;
  readonly unregisterLiveView: (
    viewId: number,
  ) => Promise<{ readonly ok: boolean; readonly removed: boolean }>;
  readonly liveCatchup: (epoch: number, seq: number) => Promise<Record<string, unknown>>;
  readonly listBuiltinModules: () => Promise<{
    readonly ok: boolean;
    readonly modules: ReadonlyArray<BuiltinModuleInfo>;
  }>;
  readonly toggleBuiltinModule: (
    moduleId: string,
    enabled: boolean,
  ) => Promise<{ readonly ok: boolean; readonly module: BuiltinModuleInfo }>;
  readonly getPluginPreferences: (pluginId: string) => Promise<{
    readonly ok: boolean;
    readonly plugin_id: string;
    readonly schema: ReadonlyArray<PluginPrefSchemaItem>;
    readonly values: ReadonlyArray<PluginPrefValueRow>;
  }>;
  readonly patchPluginPreferences: (
    pluginId: string,
    patch: Readonly<Record<string, unknown>>,
  ) => Promise<{
    readonly ok: boolean;
    readonly plugin_id: string;
    readonly schema: ReadonlyArray<PluginPrefSchemaItem>;
    readonly values: ReadonlyArray<PluginPrefValueRow>;
  }>;
  readonly invokePluginAction: (
    pluginId: string,
    action: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>;
  readonly hotReloadPlugin: (pluginId: string, entry?: string) => Promise<Record<string, unknown>>;
  readonly runLuaCodeMode: (input: {
    readonly code: string;
    readonly input_json?: string;
    readonly uncapped?: boolean;
  }) => Promise<Record<string, unknown>>;
  readonly listPluginSources: () => Promise<{
    readonly ok: boolean;
    readonly sources: ReadonlyArray<Record<string, unknown>>;
  }>;
  readonly installPluginSource: (input: {
    readonly plugin_id: string;
    readonly source_spec?: string;
    readonly api_range?: string;
    readonly entry?: string;
  }) => Promise<Record<string, unknown>>;
  readonly updatePluginSource: (pluginId: string) => Promise<Record<string, unknown>>;
  readonly getPluginSourceDocs: (pluginId: string) => Promise<{
    readonly ok: boolean;
    readonly plugin_id: string;
    readonly docs: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  }>;
}

export function createLiveExtClient(input: {
  readonly baseUrl: string;
  readonly authHeader?: () => string | null;
  readonly fetchImpl?: typeof fetch;
}): LiveExtHttpClient {
  const base = input.baseUrl.replace(/\/+$/, "");
  const fetchFn = input.fetchImpl ?? fetch;

  const transport: GeneratedFalqTransport = {
    async request<T>(method: FalqRouteMethod, routePath: string, opts?: GeneratedFalqRequestOptions): Promise<T> {
      const headers: Record<string, string> = { Accept: "application/json", ...opts?.headers };
      const auth = input.authHeader?.();
      if (auth) headers.Authorization = auth;
      if (opts?.json !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetchFn(`${base}${routePath}`, {
        method,
        headers,
        ...(opts?.json !== undefined
          ? { body: JSON.stringify(opts.json) }
          : opts?.body !== undefined
            ? { body: opts.body }
            : {}),
      });
      const text = await res.text();
      const parsed = text === "" ? {} : JSON.parse(text);
      if (!res.ok) {
        throw new Error(`Falq HTTP ${res.status} on ${method} ${routePath}: ${text}`);
      }
      return parsed as T;
    },
  };

  return {
    liveStats: () => callRoute(transport, "GET", "/api/v1/live/stats"),
    registerLiveView: (json) => callRoute(transport, "POST", "/api/v1/live/views", undefined, { json }),
    unregisterLiveView: (viewId) => callRoute(transport, "DELETE", "/api/v1/live/views/{id}", { id: viewId }),
    liveCatchup: (epoch, seq) =>
      callRoute(transport, "GET", "/api/v1/live/catchup", undefined, { query: { epoch, seq } }),
    listBuiltinModules: () => callRoute(transport, "GET", "/api/v1/ext/modules"),
    toggleBuiltinModule: (id, enabled) =>
      callRoute(transport, "POST", "/api/v1/ext/modules/{id}/toggle", { id }, { json: { enabled } }),
    getPluginPreferences: (id) =>
      callRoute(transport, "GET", "/api/v1/ext/plugins/{id}/preferences", { id }),
    patchPluginPreferences: (id, json) =>
      callRoute(transport, "PATCH", "/api/v1/ext/plugins/{id}/preferences", { id }, { json }),
    invokePluginAction: (id, action, args) =>
      callRoute(transport, "POST", "/api/v1/ext/plugins/{id}/action/{action}", { id, action }, { json: { args: args ?? {} } }),
    hotReloadPlugin: (id, entry) =>
      callRoute(transport, "POST", "/api/v1/ext/plugins/{id}/hot-reload", { id }, { json: entry ? { entry } : {} }),
    runLuaCodeMode: (json) => callRoute(transport, "POST", "/api/v1/ext/codemode/lua", undefined, { json }),
    listPluginSources: () => callRoute(transport, "GET", "/api/v1/ext/sources"),
    installPluginSource: (json) => callRoute(transport, "POST", "/api/v1/ext/sources/install", undefined, { json }),
    updatePluginSource: (id) => callRoute(transport, "POST", "/api/v1/ext/sources/{id}/update", { id }, { json: {} }),
    getPluginSourceDocs: (id) => callRoute(transport, "GET", "/api/v1/ext/sources/{id}/docs", { id }),
  };
}
