import {
  CredentialStore,
  EnvironmentRegistry,
  type ConnectionCatalogEntry,
} from "@falq/client-runtime/connection";
import {
  computeTopoOrder,
  CRASH_WINDOW_MS,
  CrashGuard,
  type ExtensionErrorReport,
  ExtensionErrorReporter,
  PageSlotStore,
  PluginRegistry,
  type PluginRoute,
} from "@falq/client-runtime/plugins";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import {
  type Disposer,
  type ExtensionCapability,
  type JsonValue,
  type RouteComponentProps,
  SealedSurfaceError,
} from "@falq/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { createElement, useCallback, useEffect, useState } from "react";

import { platformFetch } from "../platform/globals.ts";
import { savePreferences } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { getFalqCoreNative } from "./falqBridge.ts";
import { type FalqLuaUiTree, LuaUiTreeView } from "./LuaUiTreeView.tsx";
import {
  createMobilePluginSdk,
  type FalqMobilePluginSdk,
  type FalqOsNativeModule,
  installMobileSdkGlobal,
  type MobileDbResult,
  type MobileExtensionTransport,
  MobileTopicStore,
  runWithMobileSdkContext,
} from "./mobileSdk.ts";

export { SealedSurfaceError };

/** Mobile circuit-breaker threshold: 2 crashes within `CRASH_WINDOW_MS` (10s) quarantines the extension. */
export const MOBILE_CRASH_LIMIT = 2;

const LOAD_TIMEOUT_MS = 15_000;
const REFRESH_DEBOUNCE_MS = 120;

const STANDARD_CAPABILITIES: ReadonlySet<string> = new Set<ExtensionCapability>([
  "kv",
  "hooks",
  "commands",
  "vault",
  "http",
  "ui_slots",
  "ui_replace",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const textArray = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

function readRawCaps(value: unknown): readonly string[] {
  if (isRecord(value)) {
    return Object.keys(value).filter((key) => value[key] === true);
  }
  return textArray(value);
}

function toStandardCaps(rawCaps: readonly string[]): readonly ExtensionCapability[] {
  return rawCaps.filter((cap): cap is ExtensionCapability => STANDARD_CAPABILITIES.has(cap));
}

function readTokenPins(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
    ),
  );
}

export type MobileUiRendererKind = "tsx" | "lua" | "theme" | "none";

export interface MobileThemeSkin {
  readonly id: string;
  readonly name: string;
  readonly light?: Readonly<Record<string, string>> | undefined;
  readonly dark?: Readonly<Record<string, string>> | undefined;
  readonly tokens?: Readonly<Record<string, string>> | undefined;
  readonly mobile?:
    | {
        readonly light?: Readonly<Record<string, string>> | undefined;
        readonly dark?: Readonly<Record<string, string>> | undefined;
      }
    | undefined;
}

/**
 * Full metadata returned by `GET /api/v1/extensions?surface=mobile` for every installed extension
 * (including Web-only extensions whose `bundle_url` is empty, so Settings can list all extensions).
 */
export interface MobileExtensionMetadata {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly lifecycleState: string;
  readonly uiSurfaces: readonly string[];
  readonly bundleUrl: string;
  readonly bundleHash: string;
  readonly renderer: MobileUiRendererKind;
  readonly chrome: "app" | "full";
  readonly hasLuaUi: boolean;
  readonly theme: MobileThemeSkin | null;
  readonly caps: readonly ExtensionCapability[];
  readonly rawCaps: readonly string[];
  readonly requires: readonly string[];
  readonly provides: readonly string[];
  readonly priority?: number | undefined;
  readonly trustScope: "user" | "workspace";
  /** True only when this extension has a mountable mobile UI (`tsx` with non-empty `bundle_url` or `lua`). */
  readonly mountableOnMobile: boolean;
}

export interface MobileExtensionListing {
  /** Every extension returned by the server (including Web-only extensions) for Settings. */
  readonly allExtensions: readonly MobileExtensionMetadata[];
  /** Extensions eligible to mount on mobile (`bundle_url` non-empty for TSX, or shared `ui.lua`). */
  readonly mountableExtensions: readonly MobileExtensionMetadata[];
  /** Active `theme.json` skin (selected by `active_theme`, or highest-priority when omitted), or `null`. */
  readonly theme: MobileThemeSkin | null;
  /** Server-reported active theme id (`active_theme`), if provided. */
  readonly activeThemeId?: string | null | undefined;
  readonly tokenPins: Readonly<Record<string, string>>;
}

export const EMPTY_MOBILE_LISTING: MobileExtensionListing = {
  allExtensions: [],
  mountableExtensions: [],
  theme: null,
  tokenPins: {},
};

export type MobileExtensionLoadState =
  | { readonly status: "active"; readonly hash: string; readonly renderer: MobileUiRendererKind }
  | {
      readonly status: "failed";
      readonly hash: string;
      readonly error: string;
      readonly activeHash: string | null;
    }
  | { readonly status: "skipped"; readonly hash: string; readonly reason: string };

/**
 * Validates a `theme.json` skin via native `FalqCore.validateTheme(id, json)` when linked,
 * falling back to a strict pure-TS validator in Node/test environments.
 */
export function validateMobileThemeJson(
  id: string,
  source: unknown,
  validateNative?: (themeId: string, json: string) => string | undefined,
): MobileThemeSkin | null {
  let rawJson: string;
  let parsed: unknown;
  if (typeof source === "string") {
    rawJson = source;
    try {
      parsed = JSON.parse(source);
    } catch {
      return null;
    }
  } else if (isRecord(source)) {
    parsed = source;
    try {
      rawJson = JSON.stringify(source);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const nativeValidate =
    validateNative ??
    ((themeId: string, json: string) => {
      const native = getFalqCoreNative();
      return native ? native.validateTheme(themeId, json) : undefined;
    });

  try {
    const validated = nativeValidate(id, rawJson);
    if (typeof validated === "string" && validated.length > 0) {
      const decoded: unknown = JSON.parse(validated);
      if (isRecord(decoded)) {
        parsed = decoded;
      }
    }
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  const readPalette = (value: unknown): Readonly<Record<string, string>> | undefined => {
    if (!isRecord(value)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && v.trim().length > 0) {
        out[k] = v.trim();
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const mobileBlock = isRecord(parsed.mobile) ? parsed.mobile : null;
  const tokens = readPalette(parsed.tokens);
  const mobileLight = readPalette(mobileBlock?.light);
  const mobileDark = readPalette(mobileBlock?.dark);
  const rawLight = readPalette(parsed.light);
  const rawDark = readPalette(parsed.dark);
  const light =
    rawLight || mobileLight
      ? { ...(tokens ?? {}), ...(rawLight ?? {}), ...(mobileLight ?? {}) }
      : undefined;
  const dark =
    rawDark || mobileDark
      ? { ...(tokens ?? {}), ...(rawDark ?? {}), ...(mobileDark ?? {}) }
      : undefined;
  if (!light && !dark && !tokens) return null;
  const mobile =
    mobileLight || mobileDark
      ? {
          ...(mobileLight ? { light: mobileLight } : {}),
          ...(mobileDark ? { dark: mobileDark } : {}),
        }
      : undefined;
  return {
    id: nonEmptyText(parsed.id) ?? id,
    name: nonEmptyText(parsed.name) ?? id,
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
    ...(tokens ? { tokens } : {}),
    ...(mobile ? { mobile } : {}),
  };
}

const DEFAULT_SYSTEM_THEME_IDS: ReadonlySet<string> = new Set([
  "default",
  "system",
  "material-you",
]);

function isClearedThemeId(themeId: string | null | undefined): boolean {
  const normalized = themeId?.trim().toLowerCase() ?? "";
  return normalized.length === 0 || DEFAULT_SYSTEM_THEME_IDS.has(normalized);
}

function findThemeSkinById(
  extensions: readonly MobileExtensionMetadata[],
  themeId: string,
): MobileThemeSkin | null {
  const needle = themeId.trim().toLowerCase();
  if (!needle) return null;
  for (const ext of extensions) {
    if (!ext.theme) continue;
    if (
      ext.id.toLowerCase() === needle ||
      ext.theme.id.toLowerCase() === needle ||
      ext.name.toLowerCase() === needle
    ) {
      return ext.theme;
    }
  }
  return null;
}

/**
 * Parses `GET /api/v1/extensions?surface=mobile`.
 * - Preserves ALL extension entries in `allExtensions` (for Settings).
 * - Filters `mountableExtensions` to exclude disabled/quarantined extensions and Web-only UIs
 *   where `bundle_url` is empty (unless it is a mobile-eligible `ui.lua` extension).
 * - Selects the active theme skin from `active_theme` when present (clearing to `null` for
 *   `"default"`, `"system"`, `"material-you"`, or empty).
 */
export function readMobileExtensionListing(
  body: unknown,
  options?: {
    readonly validateTheme?: (themeId: string, json: string) => string | undefined;
  },
): MobileExtensionListing {
  const entries = Array.isArray(body) ? body : isRecord(body) ? body.extensions : null;
  const tokenPins = isRecord(body) ? readTokenPins(body.token_pins) : {};
  const hasActiveThemeField =
    isRecord(body) &&
    (Object.prototype.hasOwnProperty.call(body, "active_theme") ||
      Object.prototype.hasOwnProperty.call(body, "activeTheme"));
  const activeThemeId = isRecord(body)
    ? (nonEmptyText(body.active_theme) ?? nonEmptyText(body.activeTheme))
    : null;
  if (!Array.isArray(entries)) {
    return {
      ...EMPTY_MOBILE_LISTING,
      ...(hasActiveThemeField ? { activeThemeId } : {}),
      tokenPins,
    };
  }

  const allExtensions: MobileExtensionMetadata[] = [];
  const mountableExtensions: MobileExtensionMetadata[] = [];
  let winningTheme: { readonly priority: number; readonly skin: MobileThemeSkin } | null = null;

  for (const entry of entries as readonly unknown[]) {
    if (!isRecord(entry)) continue;
    const id = nonEmptyText(entry.id);
    if (id === null) continue;

    const enabled = entry.enabled === true;
    const lifecycleState = (nonEmptyText(entry.lifecycle_state) ?? "active").toLowerCase();
    const isActiveLifecycle =
      enabled && lifecycleState !== "quarantined" && lifecycleState !== "disabled";
    const priority =
      typeof entry.priority === "number" && Number.isFinite(entry.priority)
        ? entry.priority
        : undefined;
    const rawCaps = readRawCaps(entry.caps);
    const caps = toStandardCaps(rawCaps);
    const uiSurfaces = textArray(entry.ui_surfaces).map((s) => s.toLowerCase());
    const bundleUrl = typeof entry.bundle_url === "string" ? entry.bundle_url.trim() : "";
    const bundleHash =
      nonEmptyText(entry.bundle_hash) ??
      nonEmptyText(entry.last_good_hash) ??
      nonEmptyText(entry.hash) ??
      "";
    const explicitRenderer = nonEmptyText(entry.renderer)?.toLowerCase();
    const hasLuaUi =
      entry.has_lua_ui === true ||
      entry.ui_lua === true ||
      explicitRenderer === "lua" ||
      explicitRenderer === "ui.lua";
    const chrome = nonEmptyText(entry.chrome)?.toLowerCase() === "full" ? "full" : "app";
    const rawScope = nonEmptyText(entry.trust_scope) ?? nonEmptyText(entry.source);
    const trustScope: "user" | "workspace" = rawScope === "workspace" ? "workspace" : "user";

    let validatedTheme: MobileThemeSkin | null = null;
    if (entry.theme !== undefined && entry.theme !== null) {
      validatedTheme = validateMobileThemeJson(id, entry.theme, options?.validateTheme);
      if (
        validatedTheme &&
        isActiveLifecycle &&
        (winningTheme === null || (priority ?? 0) > winningTheme.priority)
      ) {
        winningTheme = { priority: priority ?? 0, skin: validatedTheme };
      }
    }

    const mobileSurfaceAllowed =
      uiSurfaces.length === 0 || uiSurfaces.includes("mobile") || uiSurfaces.includes("all");

    let renderer: MobileUiRendererKind = "none";
    if (bundleUrl.length > 0 && mobileSurfaceAllowed) {
      renderer = "tsx";
    } else if (hasLuaUi && mobileSurfaceAllowed) {
      renderer = "lua";
    } else if (validatedTheme !== null) {
      renderer = "theme";
    }

    const mountableOnMobile =
      isActiveLifecycle && (renderer === "tsx" || renderer === "lua");

    const metadata: MobileExtensionMetadata = {
      id,
      name: nonEmptyText(entry.name) ?? id,
      enabled,
      lifecycleState,
      uiSurfaces,
      bundleUrl,
      bundleHash: bundleHash || (renderer === "lua" ? "lua" : ""),
      renderer,
      chrome,
      hasLuaUi,
      theme: validatedTheme,
      caps,
      rawCaps,
      requires: textArray(entry.requires),
      provides: textArray(entry.provides),
      ...(priority === undefined ? {} : { priority }),
      trustScope,
      mountableOnMobile,
    };

    allExtensions.push(metadata);
    if (mountableOnMobile) {
      mountableExtensions.push(metadata);
    }
  }

  let selectedTheme: MobileThemeSkin | null = winningTheme?.skin ?? null;
  if (hasActiveThemeField) {
    selectedTheme = isClearedThemeId(activeThemeId)
      ? null
      : findThemeSkinById(allExtensions, activeThemeId!);
  }

  return {
    allExtensions,
    mountableExtensions,
    theme: selectedTheme,
    ...(hasActiveThemeField ? { activeThemeId } : {}),
    tokenPins,
  };
}

/**
 * Mobile 2-crash circuit breaker built directly on `@falq/client-runtime/plugins`'s
 * `PluginRegistry`, `CrashGuard`, and `ExtensionErrorReporter`.
 * After 2 crashes within `CRASH_WINDOW_MS` (10s), the extension is quarantined in `PluginRegistry`
 * so all its surfaces and Modes fall back to Falq Code / `<BuiltIn />`.
 */
export class ExtensionCrashGuard {
  readonly reporter: ExtensionErrorReporter;
  readonly #registry: PluginRegistry;
  readonly #baseGuard: CrashGuard;
  readonly #limit: number;
  readonly #crashes = new Map<string, { readonly hash: string; readonly times: number[] }>();

  constructor(
    registry: PluginRegistry,
    reporter: ExtensionErrorReporter,
    limit: number = MOBILE_CRASH_LIMIT,
  ) {
    this.#registry = registry;
    this.reporter = reporter;
    this.#baseGuard = new CrashGuard(registry, reporter);
    this.#limit = Math.max(1, limit);
  }

  recordCrash(
    crash: Omit<ExtensionErrorReport, "message" | "stack">,
    error: unknown,
    componentStack = "",
  ): boolean {
    // Delegate error reporting and base tracking to shared CrashGuard.
    this.#baseGuard.recordCrash(crash, error, componentStack);
    const { extId, bundleHash } = crash;
    if (this.#registry.isQuarantined(extId)) return true;

    const now = Date.now();
    const previous = this.#crashes.get(extId);
    const times =
      previous?.hash === bundleHash
        ? previous.times.filter((time) => now - time < CRASH_WINDOW_MS)
        : [];
    times.push(now);
    this.#crashes.set(extId, { hash: bundleHash, times });
    if (times.length < this.#limit) return false;

    this.#crashes.delete(extId);
    const message = error instanceof Error ? error.message || error.name : String(error);
    this.#registry.quarantine(
      extId,
      `${times.length} crashes within ${CRASH_WINDOW_MS / 1_000} seconds in ${crash.surface}: ${message}`,
    );
    return true;
  }

  isQuarantined(extId: string): boolean {
    return this.#registry.isQuarantined(extId);
  }

  retry(extId: string): void {
    this.#crashes.delete(extId);
    this.#registry.retry(extId);
  }
}

export type MobileExtensionEventName =
  | "extension_updated"
  | "extensions_reloaded"
  | "theme_updated"
  | "ext_ui_updated"
  | "marks_updated"
  | "ext_kv_updated"
  | "mode_open"
  | "system_pressure_updated"
  | "routine_alert"
  | "mcp_tools_changed"
  | "mcp_reloaded"
  | "config_reloaded"
  | "extensions_build_error"
  | "thread_issue_linked"
  | "reconnected";

export interface MobileExtensionEvent {
  readonly name: MobileExtensionEventName;
  readonly data: unknown;
}

const MOBILE_SERVER_EVENTS: readonly MobileExtensionEventName[] = [
  "extension_updated",
  "extensions_reloaded",
  "theme_updated",
  "ext_ui_updated",
  "marks_updated",
  "ext_kv_updated",
  "mode_open",
  "system_pressure_updated",
  "routine_alert",
  "mcp_tools_changed",
  "mcp_reloaded",
  "config_reloaded",
  "extensions_build_error",
  "thread_issue_linked",
];

function findMobileExtensionEvent(value: unknown, depth = 0): MobileExtensionEvent | null {
  if (!isRecord(value) || depth > 4) return null;
  for (const key of ["event", "type", "kind", "name", "method"]) {
    const match = MOBILE_SERVER_EVENTS.find((candidate) => candidate === value[key]);
    if (match) {
      return { name: match, data: value.data ?? value.payload ?? value.params ?? value };
    }
  }
  for (const key of ["event", "data", "payload", "params", "message"]) {
    const nested = findMobileExtensionEvent(value[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

/** Parses a WebSocket frame for live `extension_updated` / `extensions_reloaded` / `ext_ui_updated` events. */
export function parseMobileExtensionEvent(frame: unknown): MobileExtensionEvent | null {
  if (typeof frame === "string") {
    if (!MOBILE_SERVER_EVENTS.some((name) => frame.includes(`"${name}"`))) return null;
    try {
      return findMobileExtensionEvent(JSON.parse(frame));
    } catch {
      return null;
    }
  }
  return findMobileExtensionEvent(frame);
}

export interface MobileServerConnection {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly fetchFn?: typeof globalThis.fetch;
}

function normalizedBase(url: string): string {
  return url.replace(/\/+$/, "");
}

function buildAuthHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const trimmed = bearerToken?.trim();
  if (trimmed) {
    headers["Authorization"] = `Bearer ${trimmed}`;
  }
  return headers;
}

/** Creates an HTTP transport targeting a connected Falq environment's `/api/v1/extensions/*` endpoints. */
export function createMobileExtensionTransport(
  connection: MobileServerConnection,
): MobileExtensionTransport {
  const base = normalizedBase(connection.httpBaseUrl);
  const fetcher = connection.fetchFn ?? platformFetch;

  const postJson = async (path: string, body: unknown, signal?: AbortSignal): Promise<JsonValue> => {
    const response = await fetcher(`${base}${path}`, {
      method: "POST",
      headers: buildAuthHeaders(connection.bearerToken),
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`Extension request ${path} failed (${response.status})`);
    }
    const text = await response.text();
    if (!text) return null;
    return JSON.parse(text) as JsonValue;
  };

  return {
    rpc: (extId, method, params = null, signal) =>
      postJson(
        `/api/v1/extensions/${encodeURIComponent(extId)}/rpc`,
        { method, params },
        signal,
      ),
    dbQuery: async (extId, sql, params = []) => {
      const res = await postJson(`/api/v1/extensions/${encodeURIComponent(extId)}/db`, {
        op: "query",
        sql,
        params,
      });
      if (isRecord(res) && Array.isArray(res.rows)) {
        return { rows: res.rows as readonly Readonly<Record<string, JsonValue>>[] };
      }
      return { rows: [] };
    },
    dbExec: async (extId, sql, params = []) => {
      const res = await postJson(`/api/v1/extensions/${encodeURIComponent(extId)}/db`, {
        op: "exec",
        sql,
        params,
      });
      if (isRecord(res)) {
        return {
          rows: Array.isArray(res.rows)
            ? (res.rows as readonly Readonly<Record<string, JsonValue>>[])
            : [],
          ...(typeof res.rowsAffected === "number" ? { rowsAffected: res.rowsAffected } : {}),
          ...(typeof res.lastInsertRowid === "number"
            ? { lastInsertRowid: res.lastInsertRowid }
            : {}),
        };
      }
      return { rows: [] };
    },
    http: (extId, path, init = {}) => {
      const cleanPath = path.startsWith("/") ? path : `/${path}`;
      const headers = new Headers(init.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      const trimmed = connection.bearerToken?.trim();
      if (trimmed) {
        headers.set("Authorization", `Bearer ${trimmed}`);
      }
      return fetcher(`${base}/api/v1/extensions/${encodeURIComponent(extId)}/http${cleanPath}`, {
        ...init,
        headers,
      });
    },
    coreCall: (extId, service, method, params = null) =>
      postJson(`/api/v1/extensions/${encodeURIComponent(extId)}/core/${service}`, {
        method,
        params,
      }),
  };
}

type MobilePluginSetup = (
  sdk: FalqMobilePluginSdk,
) => void | Disposer | Promise<void | Disposer>;

function extractSetup(exported: unknown): MobilePluginSetup {
  if (typeof exported === "function") return exported as MobilePluginSetup;
  if (isRecord(exported)) {
    if (typeof exported.setup === "function") return exported.setup as MobilePluginSetup;
    if (typeof exported.default === "function") return exported.default as MobilePluginSetup;
    if (isRecord(exported.default) && typeof exported.default.setup === "function") {
      return exported.default.setup as MobilePluginSetup;
    }
  }
  throw new Error("Mobile extension bundle did not export a setup function or definePlugin(...).");
}

/**
 * Evaluates a content-hashed mobile extension JS bundle via `new Function("__FALQ_MOBILE_SDK__", code)`.
 * Supports both direct return (`return { setup }` / `return (sdk) => ...`) and CommonJS-style
 * `module.exports` / `exports` shims if the bundle writes to them.
 */
export function evaluateMobileBundle(code: string): MobilePluginSetup {
  const sdkGlobal = installMobileSdkGlobal();
  const wrapper = new Function(
    "__FALQ_MOBILE_SDK__",
    `
      const exports = {};
      const module = { exports };
      const __result = (function(__FALQ_MOBILE_SDK__, module, exports) {
        ${code}
      })(__FALQ_MOBILE_SDK__, module, exports);
      return __result !== undefined ? __result : module.exports;
    `,
  ) as (globalSdk: typeof sdkGlobal) => unknown;
  const exported = wrapper(sdkGlobal);
  return extractSetup(exported);
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${LOAD_TIMEOUT_MS / 1_000}s.`)),
      LOAD_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createLuaUiComponent(
  ext: MobileExtensionMetadata,
  connection: MobileServerConnection,
  topics: MobileTopicStore,
) {
  const base = normalizedBase(connection.httpBaseUrl);
  const fetcher = connection.fetchFn ?? platformFetch;

  return function MobileLuaUiScreen(_props: RouteComponentProps) {
    const [tree, setTree] = useState<FalqLuaUiTree | null>(null);
    const [busy, setBusy] = useState(false);

    const loadTree = useCallback(async () => {
      try {
        const res = await fetcher(
          `${base}/api/v1/extensions/${encodeURIComponent(ext.id)}/ui?surface=mobile`,
          { headers: buildAuthHeaders(connection.bearerToken) },
        );
        if (!res.ok) return;
        const json: unknown = await res.json();
        if (isRecord(json) && Array.isArray(json.nodes)) {
          setTree(json as unknown as FalqLuaUiTree);
        }
      } catch {
        // Keep last good Lua UI tree on transient network failure.
      }
    }, []);

    useEffect(() => {
      void loadTree();
      return topics.subscribe("ext_ui_updated", () => void loadTree());
    }, [loadTree]);

    const onAction = useCallback(
      async (actionId: string, payloadJson: string) => {
        setBusy(true);
        try {
          const res = await fetcher(
            `${base}/api/v1/extensions/${encodeURIComponent(ext.id)}/ui/action`,
            {
              method: "POST",
              headers: buildAuthHeaders(connection.bearerToken),
              body: JSON.stringify({
                surface: "mobile",
                action_id: actionId,
                payload: payloadJson,
              }),
            },
          );
          if (!res.ok) return;
          const json: unknown = await res.json();
          if (isRecord(json) && isRecord(json.tree) && Array.isArray(json.tree.nodes)) {
            setTree(json.tree as unknown as FalqLuaUiTree);
          } else {
            await loadTree();
          }
        } finally {
          setBusy(false);
        }
      },
      [loadTree],
    );

    if (tree === null) return null;
    return createElement(LuaUiTreeView, { tree, onAction, disabled: busy });
  };
}

interface LoadedMobileExtension {
  readonly fingerprint: string;
  readonly hash: string;
  readonly renderer: MobileUiRendererKind;
  readonly dispose: (() => void) | null;
}

export interface MobileSlotRegistration {
  readonly id: string;
  readonly extId: string;
  readonly versionHash: string;
  readonly slotName: string;
  readonly component: import("react").ComponentType<Record<string, unknown>>;
}

function fingerprintOf(ext: MobileExtensionMetadata): string {
  return JSON.stringify([
    ext.bundleUrl,
    ext.bundleHash,
    ext.renderer,
    ext.chrome,
    ext.rawCaps.toSorted(),
    ext.priority ?? null,
  ]);
}

function resolveBundleUrl(baseUrl: string, bundleUrl: string): string {
  if (/^https?:\/\//i.test(bundleUrl)) return bundleUrl;
  const cleanBase = normalizedBase(baseUrl);
  const cleanPath = bundleUrl.startsWith("/") ? bundleUrl : `/${bundleUrl}`;
  return `${cleanBase}${cleanPath}`;
}

export interface MobileExtensionHostOptions {
  readonly fetchBundleCode?: (url: string, bearerToken?: string | null) => Promise<string>;
  readonly sendErrorReport?: (report: ExtensionErrorReport) => Promise<void>;
  readonly validateTheme?: (themeId: string, json: string) => string | undefined;
  readonly resolveOsNative?: () => FalqOsNativeModule | null;
  readonly crashLimit?: number;
}

/**
 * Zero-reload mobile extension and theme host.
 * Shares `@falq/client-runtime/plugins` (`PluginRegistry`, `PageSlotStore`, `ExtensionCrashGuard`,
 * `ExtensionErrorReporter`, `computeTopoOrder`) with zero duplicated registry logic.
 */
export class MobileExtensionHost {
  readonly registry = new PluginRegistry();
  readonly pageSlots = new PageSlotStore();
  readonly topics = new MobileTopicStore({
    layout: { sidebarCollapsed: false, isMobile: true },
  });
  readonly reporter: ExtensionErrorReporter;
  readonly crashGuard: ExtensionCrashGuard;

  readonly #options: MobileExtensionHostOptions;
  readonly #loaded = new Map<string, LoadedMobileExtension>();
  readonly #mobileSlots = new Map<string, MobileSlotRegistration[]>();
  readonly #listeners = new Set<() => void>();
  #states: ReadonlyMap<string, MobileExtensionLoadState> = new Map();
  #allMetadata: readonly MobileExtensionMetadata[] = [];
  #activeTheme: MobileThemeSkin | null = null;
  #lastConnection: MobileServerConnection | null = null;
  #refreshTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #pulledLocalDb = new Set<string>();
  readonly #localDbPushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #running: Promise<void> | null = null;
  #queued: {
    readonly listing: MobileExtensionListing;
    readonly connection: MobileServerConnection;
  } | null = null;

  constructor(options: MobileExtensionHostOptions = {}) {
    this.#options = options;
    this.reporter = new ExtensionErrorReporter(
      options.sendErrorReport ?? (async () => undefined),
    );
    this.crashGuard = new ExtensionCrashGuard(
      this.registry,
      this.reporter,
      options.crashLimit ?? MOBILE_CRASH_LIMIT,
    );
    installMobileSdkGlobal();
  }

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly getStates = (): ReadonlyMap<string, MobileExtensionLoadState> => this.#states;
  readonly getAllMetadata = (): readonly MobileExtensionMetadata[] => this.#allMetadata;
  readonly getActiveTheme = (): MobileThemeSkin | null => this.#activeTheme;
  readonly getLastConnection = (): MobileServerConnection | null => this.#lastConnection;

  /** Immediately applies or clears the active mobile theme overlay (e.g. from Theme Studio). */
  setActiveThemeOverlay(skin: MobileThemeSkin | null): void {
    this.#activeTheme = skin;
    this.#notify();
  }

  #notify(): void {
    for (const listener of Array.from(this.#listeners)) listener();
  }

  /** Fetches `GET /api/v1/extensions?surface=mobile` and atomically applies all changes. */
  async syncFromServer(connection: MobileServerConnection): Promise<MobileExtensionListing | null> {
    this.#lastConnection = connection;
    const base = normalizedBase(connection.httpBaseUrl);
    if (!base) return null;
    const fetcher = connection.fetchFn ?? platformFetch;
    try {
      const response = await fetcher(`${base}/api/v1/extensions?surface=mobile`, {
        headers: buildAuthHeaders(connection.bearerToken),
      });
      if (response.status === 404) {
        await this.applyListing(EMPTY_MOBILE_LISTING, connection);
        return EMPTY_MOBILE_LISTING;
      }
      if (!response.ok) return null;
      const json: unknown = await response.json();
      const listing = readMobileExtensionListing(json, {
        ...(this.#options.validateTheme ? { validateTheme: this.#options.validateTheme } : {}),
      });
      await this.applyListing(listing, connection);
      return listing;
    } catch {
      return null;
    }
  }

  /**
   * Atomically reconciles running mobile extensions against `listing`.
   * Preserves `PageSlotStore` values across hot-swaps; only clears them when an extension is unloaded.
   */
  applyListing(
    listing: MobileExtensionListing,
    connection: MobileServerConnection,
  ): Promise<void> {
    this.#lastConnection = connection;
    this.#queued = { listing, connection };
    this.#running ??= this.#drain().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #drain(): Promise<void> {
    while (this.#queued) {
      const next = this.#queued;
      this.#queued = null;
      await this.#applyNow(next.listing, next.connection);
    }
  }

  async #fetchCode(url: string, connection: MobileServerConnection): Promise<string> {
    if (this.#options.fetchBundleCode) {
      return this.#options.fetchBundleCode(url, connection.bearerToken);
    }
    const fetcher = connection.fetchFn ?? platformFetch;
    const response = await fetcher(url, {
      headers: buildAuthHeaders(connection.bearerToken),
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch mobile bundle (${response.status}): ${url}`);
    }
    return response.text();
  }

  async #applyNow(
    listing: MobileExtensionListing,
    connection: MobileServerConnection,
  ): Promise<void> {
    this.#allMetadata = listing.allExtensions;
    this.#activeTheme = listing.theme;
    this.registry.setTokenPins(listing.tokenPins);

    const states = new Map<string, MobileExtensionLoadState>();
    for (const ext of listing.allExtensions) {
      if (!ext.mountableOnMobile) {
        states.set(ext.id, {
          status: "skipped",
          hash: ext.bundleHash,
          reason:
            ext.renderer === "theme"
              ? "theme-only"
              : ext.bundleUrl.length === 0
                ? "web-only"
                : "disabled",
        });
      }
    }

    const mountable = listing.mountableExtensions;
    const { order } = computeTopoOrder(mountable);
    const sorted = mountable.toSorted((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const transport = createMobileExtensionTransport(connection);

    const prepared: Array<{
      readonly ext: MobileExtensionMetadata;
      readonly registrations: ReturnType<PluginRegistry["stage"]>;
      readonly loaded: LoadedMobileExtension;
    }> = [];

    for (const ext of sorted) {
      const fp = fingerprintOf(ext);
      if (this.#loaded.get(ext.id)?.fingerprint === fp) {
        states.set(ext.id, { status: "active", hash: ext.bundleHash, renderer: ext.renderer });
        continue;
      }

      const registrations = this.registry.stage({
        id: ext.id,
        versionHash: ext.bundleHash || "v1",
        topoOrder: order.get(ext.id) ?? 0,
        priority: ext.priority,
        caps: new Set(ext.caps),
        trustScope: ext.trustScope,
      });

      try {
        let dispose: (() => void) | null = null;
        if (ext.renderer === "tsx") {
          const fullUrl = resolveBundleUrl(connection.httpBaseUrl, ext.bundleUrl);
          const code = await withTimeout(this.#fetchCode(fullUrl, connection), "Fetching bundle");
          const setup = evaluateMobileBundle(code);
          const sdk = createMobilePluginSdk({
            registrations,
            rawCaps: new Set(ext.rawCaps),
            pageSlots: this.pageSlots,
            topics: this.topics,
            transport,
            onLocalExec: (extId, sql) => {
              this.scheduleLocalModeSnapshotPush(extId, {
                lastSql: sql,
                updatedAtMs: Date.now(),
              });
            },
            ...(this.#options.resolveOsNative
              ? { resolveOsNative: this.#options.resolveOsNative }
              : {}),
          });
          if (
            (ext.rawCaps.includes("sqlite") || ext.rawCaps.includes("local_db")) &&
            !this.#pulledLocalDb.has(ext.id)
          ) {
            this.#pulledLocalDb.add(ext.id);
            void pullLocalModeSnapshot({ connection, extId: ext.id })
              .then((snapshot) => {
                if (snapshot !== null) {
                  this.topics.publish(`local_db_snapshot:${ext.id}`, snapshot);
                }
              })
              .catch(() => undefined);
          }
          const result = await withTimeout(
            runWithMobileSdkContext(sdk, () => Promise.resolve(setup(sdk))),
            `Setup for "${ext.id}"`,
          );
          dispose = typeof result === "function" ? result : null;
        } else if (ext.renderer === "lua") {
          const LuaScreen = createLuaUiComponent(ext, connection, this.topics);
          if (registrations.meta.caps.has("ui_slots")) {
            registrations.addRoute("app", `/app/${ext.id}`, LuaScreen, {
              chrome: ext.chrome,
              title: ext.name,
            });
          }
        }

        prepared.push({
          ext,
          registrations,
          loaded: {
            fingerprint: fp,
            hash: ext.bundleHash,
            renderer: ext.renderer,
            dispose,
          },
        });
        states.set(ext.id, { status: "active", hash: ext.bundleHash, renderer: ext.renderer });
      } catch (error) {
        registrations.setState("retired");
        this.reporter.report({ extId: ext.id, bundleHash: ext.bundleHash, surface: "load" }, error);
        states.set(ext.id, {
          status: "failed",
          hash: ext.bundleHash,
          error: error instanceof Error ? error.message : String(error),
          activeHash: this.#loaded.get(ext.id)?.hash ?? null,
        });
      }
    }

    const wantedIds = new Set(mountable.map((ext) => ext.id));
    const removed = Array.from(this.#loaded).filter(([id]) => !wantedIds.has(id));
    const retired: Array<readonly [id: string, loaded: LoadedMobileExtension]> = [...removed];

    // Atomic swap: all removals and activations land in one registry update.
    this.registry.update(() => {
      this.registry.setTopoOrder(order);
      for (const [id] of removed) {
        this.registry.deactivate(id);
        this.pageSlots.clearExtension(id);
        this.#clearMobileSlots(id);
        this.#loaded.delete(id);
      }
      for (const { ext, registrations, loaded } of prepared) {
        const previous = this.#loaded.get(ext.id);
        if (previous) retired.push([ext.id, previous]);
        this.registry.activate(registrations);
        this.#loaded.set(ext.id, loaded);
      }
    });

    for (const [id, { dispose, hash }] of retired) {
      try {
        dispose?.();
      } catch (error) {
        this.reporter.report({ extId: id, bundleHash: hash, surface: "dispose" }, error);
      }
    }

    this.#states = states;
    this.#notify();
  }

  #buildErrors: Array<unknown> = [];

  getBuildErrors(): ReadonlyArray<unknown> {
    return this.#buildErrors;
  }

  clearBuildErrors(): void {
    this.#buildErrors = [];
    this.#notify();
  }

  /**
   * Handles live server events (`extension_updated`, `extensions_reloaded`, `ext_ui_updated`, etc.)
   * and triggers zero-reload hot-swap without restarting the app.
   */
  handleExtensionEvent(event: MobileExtensionEvent, options?: { readonly immediate?: boolean }): void {
    if (event.name === "extensions_build_error") {
      this.#buildErrors = [...this.#buildErrors.slice(-49), event.data];
      this.#notify();
    }
    if (event.name !== "reconnected") {
      this.topics.publish(event.name, event.data);
    }
    if (
      event.name !== "extension_updated" &&
      event.name !== "extensions_reloaded" &&
      event.name !== "theme_updated" &&
      event.name !== "reconnected"
    ) {
      return;
    }
    const connection = this.#lastConnection;
    if (!connection) return;

    clearTimeout(this.#refreshTimer);
    if (options?.immediate) {
      void this.syncFromServer(connection);
      return;
    }
    this.#refreshTimer = setTimeout(() => {
      void this.syncFromServer(connection);
    }, REFRESH_DEBOUNCE_MS);
  }

  /** Immediately applies a live server `theme_updated` event and triggers a fast server refresh. */
  applyThemeFromServerEvent(themeId: string, appearance?: string): void {
    const normalizedAppearance = appearance?.trim().toLowerCase();
    if (normalizedAppearance === "light" || normalizedAppearance === "dark") {
      void savePreferences({ theme: normalizedAppearance });
    } else if (normalizedAppearance === "system" || normalizedAppearance === "auto") {
      void savePreferences({ theme: "auto" });
    }

    if (isClearedThemeId(themeId)) {
      this.#activeTheme = null;
      this.#notify();
    } else {
      const matched = findThemeSkinById(this.#allMetadata, themeId);
      if (matched !== null) {
        this.#activeTheme = matched;
        this.#notify();
      }
    }

    this.handleExtensionEvent(
      { name: "theme_updated", data: { theme: themeId, appearance } },
      { immediate: true },
    );
  }

  /** Triggers an immediate refresh from the last connected server, if any. */
  refresh(options?: { readonly immediate?: boolean }): Promise<MobileExtensionListing | null> {
    if (!this.#lastConnection) return Promise.resolve(null);
    if (options?.immediate === false) {
      this.handleExtensionEvent({ name: "extensions_reloaded", data: null });
      return Promise.resolve(null);
    }
    return this.syncFromServer(this.#lastConnection);
  }

  /** Schedules a debounced `pushLocalModeSnapshot` after `sdk.db.localExec` writes. */
  scheduleLocalModeSnapshotPush(
    extId: string,
    snapshot: JsonValue,
    debounceMs = 1_500,
  ): void {
    const connection = this.#lastConnection;
    if (!connection) return;
    const existing = this.#localDbPushTimers.get(extId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#localDbPushTimers.delete(extId);
      void pushLocalModeSnapshot({
        connection,
        extId,
        snapshot,
      }).catch(() => undefined);
    }, Math.max(0, debounceMs));
    this.#localDbPushTimers.set(extId, timer);
  }

  /** Registers a mobile-specific slot component (e.g. `thread.header`, `settings.top`). */
  registerMobileSlot(
    extId: string,
    versionHash: string,
    slotName: string,
    component: import("react").ComponentType<Record<string, unknown>>,
  ): Disposer {
    const entry: MobileSlotRegistration = {
      id: `${extId}:${slotName}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      extId,
      versionHash,
      slotName,
      component,
    };
    const existing = this.#mobileSlots.get(slotName) ?? [];
    this.#mobileSlots.set(slotName, [...existing, entry]);
    this.#notify();
    return () => {
      const current = this.#mobileSlots.get(slotName);
      if (!current) return;
      const next = current.filter((item) => item.id !== entry.id);
      if (next.length === 0) this.#mobileSlots.delete(slotName);
      else this.#mobileSlots.set(slotName, next);
      this.#notify();
    };
  }

  /** Returns all non-quarantined mobile-specific slot registrations for `slotName`. */
  getMobileSlots(slotName: string): readonly MobileSlotRegistration[] {
    const list = this.#mobileSlots.get(slotName) ?? [];
    return list.filter((entry) => !this.registry.isQuarantined(entry.extId));
  }

  #clearMobileSlots(extId: string): void {
    for (const [slotName, list] of this.#mobileSlots) {
      const next = list.filter((entry) => entry.extId !== extId);
      if (next.length === 0) this.#mobileSlots.delete(slotName);
      else this.#mobileSlots.set(slotName, next);
    }
  }

  /** Resolves a `chrome = "full"` Mode route by `modeId` (and optional sub-path). */
  resolveFullModeRoute(
    modeId: string,
    subPath?: string,
  ): { readonly route: PluginRoute; readonly params: Readonly<Record<string, string>> } | null {
    const cleanPath = subPath ? `/app/${modeId}/${subPath.replace(/^\/+/, "")}` : `/app/${modeId}`;
    const matched = this.registry.matchRoute(cleanPath);
    if (matched && matched.route.chrome === "full") {
      return matched;
    }
    const fallback = this.registry
      .getRoutes()
      .find((route) => route.chrome === "full" && (route.extId === modeId || route.path === `/app/${modeId}`));
    if (!fallback) return null;
    return { route: fallback, params: subPath ? { "*": subPath } : {} };
  }

  /** Returns all registered `chrome = "full"` Modes currently active (non-quarantined). */
  getFullModes(): readonly PluginRoute[] {
    return this.registry.getRoutes().filter((route) => route.chrome === "full");
  }

  dispose(): void {
    clearTimeout(this.#refreshTimer);
    for (const timer of this.#localDbPushTimers.values()) {
      clearTimeout(timer);
    }
    this.#localDbPushTimers.clear();
    this.#pulledLocalDb.clear();
    this.#mobileSlots.clear();
    for (const [id, loaded] of this.#loaded) {
      try {
        loaded.dispose?.();
      } catch {
        // Ignore teardown errors on host shutdown.
      }
      this.registry.deactivate(id);
      this.pageSlots.clearExtension(id);
    }
    this.#loaded.clear();
  }
}

/** Singleton mobile extension host for `@falq/mobile-nitro`. */
export const mobileExtensionHost = new MobileExtensionHost();

/** Active `chrome = "full"` Mode id, or `null` when Falq Code is active. */
export const activeModeIdAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:active-mode-id"),
);

/** Optional sub-path within the active `chrome = "full"` Mode (`falq://mode/<id>/<path>`). */
export const activeModePathAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:active-mode-path"),
);

/** Full extension metadata list (including Web-only extensions) for Settings. */
export const mobileExtensionsMetadataAtom = Atom.make<readonly MobileExtensionMetadata[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:mobile-extensions-metadata"),
);

/** Active validated `theme.json` skin overlay, or `null` when none is active. */
export const activeMobileThemeOverlayAtom = Atom.make<MobileThemeSkin | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:mobile-theme-overlay"),
);

mobileExtensionHost.subscribe(() => {
  appAtomRegistry.set(mobileExtensionsMetadataAtom, mobileExtensionHost.getAllMetadata());
  appAtomRegistry.set(activeMobileThemeOverlayAtom, mobileExtensionHost.getActiveTheme());
});

/** Applies a live `/ws` `theme_updated` event immediately and refreshes from the server. */
export function applyThemeFromServerEvent(themeId: string, appearance?: string): void {
  mobileExtensionHost.applyThemeFromServerEvent(themeId, appearance);
}

/** Activates a `chrome = "full"` Mode by id (and optional sub-path). */
export function setActiveMode(modeId: string | null, path?: string): void {
  const normalized = modeId?.trim() ? modeId.trim() : null;
  appAtomRegistry.set(activeModeIdAtom, normalized);
  appAtomRegistry.set(activeModePathAtom, normalized && path?.trim() ? path.trim() : null);
}

/** Exits the active `chrome = "full"` Mode and returns cleanly to Falq Code. */
export function exitActiveMode(): void {
  setActiveMode(null);
}

function entryHttpBaseUrl(entry: ConnectionCatalogEntry): string | null {
  if (!entry.enabled) return null;
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return entry.target.httpBaseUrl;
  }
  if (
    entry.target._tag === "BearerConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "BearerConnectionProfile"
  ) {
    return entry.profile.value.httpBaseUrl;
  }
  return null;
}

export interface LocalModeSnapshot {
  readonly extId: string;
  readonly snapshot: JsonValue;
  readonly updatedAtMs: number;
  readonly schemaVersion?: number;
  readonly deviceId?: string;
}

export interface PushLocalModeSnapshotParams {
  readonly connection: MobileServerConnection;
  readonly extId: string;
  readonly snapshot: JsonValue;
  readonly updatedAtMs?: number;
  readonly schemaVersion?: number;
  readonly deviceId?: string;
}

export interface PushLocalModeSnapshotResult {
  readonly ok: boolean;
  readonly extId: string;
  readonly updatedAtMs: number;
}

export interface PullLocalModeSnapshotParams {
  readonly connection: MobileServerConnection;
  readonly extId: string;
  readonly sinceMs?: number;
}

/**
 * Pushes a local on-device Mode SQLite snapshot to the connected Falq server via
 * `POST /api/v1/extensions/{id}/local-sync` with Bearer authentication.
 */
export async function pushLocalModeSnapshot(
  params: PushLocalModeSnapshotParams,
): Promise<PushLocalModeSnapshotResult> {
  const base = normalizedBase(params.connection.httpBaseUrl);
  const extId = params.extId.trim();
  if (!base || !extId) {
    throw new Error("pushLocalModeSnapshot requires a valid server URL and extension id.");
  }
  const fetcher = params.connection.fetchFn ?? platformFetch;
  const updatedAtMs = params.updatedAtMs ?? Date.now();
  const response = await fetcher(
    `${base}/api/v1/extensions/${encodeURIComponent(extId)}/local-sync`,
    {
      method: "POST",
      headers: buildAuthHeaders(params.connection.bearerToken),
      body: JSON.stringify({
        snapshot: params.snapshot,
        updated_at_ms: updatedAtMs,
        ...(params.schemaVersion === undefined ? {} : { schema_version: params.schemaVersion }),
        ...(params.deviceId ? { device_id: params.deviceId } : {}),
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to push local snapshot for "${extId}" (${response.status})`);
  }
  let serverUpdatedAtMs = updatedAtMs;
  try {
    const text = await response.text();
    if (text.trim().length > 0) {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && typeof parsed.updated_at_ms === "number") {
        serverUpdatedAtMs = parsed.updated_at_ms;
      }
    }
  } catch {
    // Keep client-supplied updatedAtMs when server returns an empty or non-JSON 2xx response.
  }
  return { ok: true, extId, updatedAtMs: serverUpdatedAtMs };
}

/**
 * Pulls the latest stored local Mode snapshot from the connected Falq server via
 * `GET /api/v1/extensions/{id}/local-sync` with Bearer authentication.
 * Returns `null` if no snapshot exists yet (HTTP 404 or 204).
 */
export async function pullLocalModeSnapshot(
  params: PullLocalModeSnapshotParams,
): Promise<LocalModeSnapshot | null> {
  const base = normalizedBase(params.connection.httpBaseUrl);
  const extId = params.extId.trim();
  if (!base || !extId) {
    throw new Error("pullLocalModeSnapshot requires a valid server URL and extension id.");
  }
  const fetcher = params.connection.fetchFn ?? platformFetch;
  const query =
    params.sinceMs !== undefined && Number.isFinite(params.sinceMs)
      ? `?since_ms=${encodeURIComponent(String(Math.trunc(params.sinceMs)))}`
      : "";
  const response = await fetcher(
    `${base}/api/v1/extensions/${encodeURIComponent(extId)}/local-sync${query}`,
    {
      method: "GET",
      headers: buildAuthHeaders(params.connection.bearerToken),
    },
  );
  if (response.status === 404 || response.status === 204) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Failed to pull local snapshot for "${extId}" (${response.status})`);
  }
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) return null;
  const snapshot: JsonValue =
    parsed.snapshot !== undefined ? (parsed.snapshot as JsonValue) : (parsed as JsonValue);
  const updatedAtMs =
    typeof parsed.updated_at_ms === "number" && Number.isFinite(parsed.updated_at_ms)
      ? parsed.updated_at_ms
      : typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
        ? parsed.updatedAtMs
        : 0;
  const schemaVersion =
    typeof parsed.schema_version === "number" && Number.isFinite(parsed.schema_version)
      ? parsed.schema_version
      : undefined;
  const deviceId = nonEmptyText(parsed.device_id) ?? undefined;
  return {
    extId,
    snapshot,
    updatedAtMs,
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
    ...(deviceId === undefined ? {} : { deviceId }),
  };
}

/**
 * Effect Layer that automatically fetches `GET /api/v1/extensions?surface=mobile` from connected
 * Falq environments and keeps the mobile extension host synced.
 */
export const layerMobileExtensions = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const credentialStore = yield* CredentialStore.ConnectionCredentialStore;
    const synced = new Map<EnvironmentId, string>();

    const reconcile = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
      Effect.gen(function* () {
        for (const [environmentId, entry] of entries) {
          const httpBaseUrl = entryHttpBaseUrl(entry);
          if (httpBaseUrl === null) continue;

          let bearerToken: string | null = null;
          if (entry.target._tag === "BearerConnectionTarget") {
            const cred = yield* credentialStore
              .get(entry.target.connectionId)
              .pipe(Effect.catch(() => Effect.succeed(Option.none())));
            if (Option.isSome(cred)) {
              bearerToken =
                cred.value._tag === "BearerConnectionCredential"
                  ? cred.value.token
                  : cred.value.accessToken;
            }
          }

          const key = `${httpBaseUrl}|${bearerToken ?? ""}`;
          if (synced.get(environmentId) === key) continue;
          synced.set(environmentId, key);
          void mobileExtensionHost.syncFromServer({ httpBaseUrl, bearerToken });
        }
      });

    const initial = yield* SubscriptionRef.get(registry.entries);
    yield* reconcile(initial);

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) => reconcile(entries)),
      Effect.forkScoped,
    );
  }),
);
