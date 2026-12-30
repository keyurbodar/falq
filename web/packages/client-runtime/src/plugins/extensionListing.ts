import type { ExtensionCapability, JsonValue } from "@falq/sdk";

import {
  CRASH_WINDOW_MS,
  CrashGuard,
  type ExtensionErrorReport,
  type ExtensionErrorReporter,
} from "./crashGuard.ts";
import { type KeybindingRule, parseUserKeybindings } from "./keybindingEngine.ts";
import type { PluginRegistry } from "./registry.ts";
import {
  type FalqTheme,
  findThemeSkinById,
  isClearedThemeId,
  type MobileThemeSkin,
  parseThemeFile,
  validateMobileThemeJson,
} from "./themes.ts";
import { buildFalqAuthHeaders, type MobileServerConnection } from "./transport.ts";

export const MOBILE_CRASH_LIMIT = 2;

export const STANDARD_CAPABILITIES: ReadonlySet<string> = new Set<ExtensionCapability>([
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

const exactText = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const textArray = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

const exactTextArray = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export function readRawCaps(value: unknown): readonly string[] {
  if (isRecord(value)) {
    return Object.keys(value).filter((key) => value[key] === true);
  }
  return textArray(value);
}

export function toStandardCaps(rawCaps: readonly string[]): readonly ExtensionCapability[] {
  return rawCaps.filter((cap): cap is ExtensionCapability => STANDARD_CAPABILITIES.has(cap));
}

export function readCaps(value: unknown): readonly ExtensionCapability[] {
  const granted = isRecord(value)
    ? Object.keys(value).filter((name) => value[name] === true)
    : exactTextArray(value);
  return toStandardCaps(granted);
}

export function readTokenPins(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
    ),
  );
}

/** One enabled UI extension, as the server lists it for Web. */
export interface UiExtensionDescriptor {
  readonly id: string;
  readonly hash: string;
  readonly caps: readonly ExtensionCapability[];
  readonly hasStyle?: boolean;
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
  readonly priority?: number | undefined;
  readonly trustScope?: "user" | "workspace" | undefined;
}

export interface ExtensionListing {
  readonly extensions: readonly UiExtensionDescriptor[];
  readonly theme: FalqTheme | null;
  readonly tokenPins: Readonly<Record<string, string>>;
  readonly keybindings: readonly KeybindingRule[];
}

export const EMPTY_LISTING: ExtensionListing = {
  extensions: [],
  theme: null,
  tokenPins: {},
  keybindings: [],
};

function readKeybindings(value: unknown): readonly KeybindingRule[] {
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([keys, target]) => {
    try {
      return parseUserKeybindings({ [keys]: target });
    } catch (error) {
      console.warn(`The keybinding "${keys}" could not be used:`, error);
      return [];
    }
  });
}

/**
 * Reads `GET /api/v1/extensions` for Web. Entries that are off, quarantined, without a UI bundle or
 * malformed are left out: one bad extension must not take the others with it.
 */
export function readExtensionListing(body: unknown): ExtensionListing {
  const entries = Array.isArray(body) ? body : isRecord(body) ? body.extensions : null;
  const user = isRecord(body)
    ? {
        tokenPins: readTokenPins(body.token_pins),
        keybindings: readKeybindings(body.keybindings),
      }
    : { tokenPins: {}, keybindings: [] };
  if (!Array.isArray(entries)) return { ...EMPTY_LISTING, ...user };
  const extensions: UiExtensionDescriptor[] = [];
  let theme: { readonly priority: number; readonly theme: FalqTheme } | null = null;
  const hasActiveThemeField =
    isRecord(body) &&
    (Object.prototype.hasOwnProperty.call(body, "active_theme") ||
      Object.prototype.hasOwnProperty.call(body, "activeTheme"));
  const activeThemeId = isRecord(body)
    ? (nonEmptyText(body.active_theme) ?? nonEmptyText(body.activeTheme))
    : null;
  const themesById = new Map<string, FalqTheme>();
  for (const entry of entries as readonly unknown[]) {
    if (!isRecord(entry) || entry.enabled !== true) continue;
    const id = exactText(entry.id);
    const lifecycle = exactText(entry.lifecycle_state)?.toLowerCase();
    if (id === null || lifecycle === "quarantined" || lifecycle === "disabled") continue;
    const priority =
      typeof entry.priority === "number" && Number.isFinite(entry.priority)
        ? entry.priority
        : undefined;
    const caps = readCaps(entry.caps);
    if (isRecord(entry.theme)) {
      try {
        const parsed = parseThemeFile(entry.theme, id).theme;
        themesById.set(id.toLowerCase(), parsed);
        themesById.set(parsed.id.toLowerCase(), parsed);
        if (theme === null || (priority ?? 0) > theme.priority) {
          theme = { priority: priority ?? 0, theme: parsed };
        }
      } catch (error) {
        console.warn(`The theme of extension "${id}" could not be used:`, error);
      }
    }
    const hash = exactText(entry.bundle_hash) ?? exactText(entry.last_good_hash) ?? exactText(entry.hash);
    if (hash === null || (isRecord(entry.theme) && !caps.some((cap) => cap.startsWith("ui_")))) {
      continue;
    }
    const rawScope = exactText(entry.trust_scope) ?? exactText(entry.source);
    const trustScope = rawScope === "workspace" ? "workspace" : undefined;
    extensions.push({
      id,
      hash,
      caps,
      ...(entry.has_css === true ? { hasStyle: true } : {}),
      requires: exactTextArray(entry.requires),
      provides: exactTextArray(entry.provides),
      ...(priority === undefined ? {} : { priority }),
      ...(trustScope === undefined ? {} : { trustScope }),
    });
  }
  let selectedTheme = theme?.theme ?? null;
  if (hasActiveThemeField) {
    selectedTheme = isClearedThemeId(activeThemeId)
      ? null
      : (themesById.get(activeThemeId!.toLowerCase()) ?? selectedTheme);
  }
  return { extensions, theme: selectedTheme, ...user };
}

export interface HotSnapshotExtensions {
  readonly epoch: number;
  readonly token_pins: Readonly<Record<string, string>>;
  readonly keybindings: Readonly<Record<string, unknown>>;
  readonly extensions: ReadonlyArray<{
    readonly id: string;
    readonly hash: string;
    readonly bundle_hash: string;
    readonly caps: readonly ExtensionCapability[];
    readonly enabled: true;
    readonly has_css: boolean;
    readonly priority?: number;
  }>;
}

export function toHotSnapshotExtensions(
  body: unknown,
  { extensions, tokenPins }: ExtensionListing,
): HotSnapshotExtensions {
  return {
    epoch: isRecord(body) && typeof body.epoch === "number" ? body.epoch : 0,
    token_pins: tokenPins,
    keybindings: isRecord(body) && isRecord(body.keybindings) ? body.keybindings : {},
    extensions: extensions.map(({ id, hash, caps, hasStyle, priority }) => ({
      id,
      hash,
      bundle_hash: hash,
      caps,
      enabled: true as const,
      has_css: hasStyle === true,
      ...(priority === undefined ? {} : { priority }),
    })),
  };
}

// ---- Mobile Extension Listing & Circuit Breaker ----

export type MobileUiRendererKind = "tsx" | "lua" | "theme" | "none";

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
  readonly mountableOnMobile: boolean;
}

export interface MobileExtensionListing {
  readonly allExtensions: readonly MobileExtensionMetadata[];
  readonly mountableExtensions: readonly MobileExtensionMetadata[];
  readonly theme: MobileThemeSkin | null;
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

    const mountableOnMobile = isActiveLifecycle && (renderer === "tsx" || renderer === "lua");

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
 * Configurable circuit breaker built on `PluginRegistry`, `CrashGuard`, and `ExtensionErrorReporter`.
 * Defaults to `MOBILE_CRASH_LIMIT = 2` crashes within `CRASH_WINDOW_MS` (10s).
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

// ---- Local Mode SQLite Snapshot Sync ----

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

export async function pushLocalModeSnapshot(
  params: PushLocalModeSnapshotParams,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<PushLocalModeSnapshotResult> {
  const base = params.connection.httpBaseUrl.replace(/\/+$/, "");
  const extId = params.extId.trim();
  if (!base || !extId) {
    throw new Error("pushLocalModeSnapshot requires a valid server URL and extension id.");
  }
  const fetcher = params.connection.fetchFn ?? defaultFetch;
  const updatedAtMs = params.updatedAtMs ?? Date.now();
  const response = await fetcher(
    `${base}/api/v1/extensions/${encodeURIComponent(extId)}/local-sync`,
    {
      method: "POST",
      headers: buildFalqAuthHeaders(params.connection.bearerToken),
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
    // Keep client-supplied updatedAtMs on empty or non-JSON 2xx response.
  }
  return { ok: true, extId, updatedAtMs: serverUpdatedAtMs };
}

export async function pullLocalModeSnapshot(
  params: PullLocalModeSnapshotParams,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<LocalModeSnapshot | null> {
  const base = params.connection.httpBaseUrl.replace(/\/+$/, "");
  const extId = params.extId.trim();
  if (!base || !extId) {
    throw new Error("pullLocalModeSnapshot requires a valid server URL and extension id.");
  }
  const fetcher = params.connection.fetchFn ?? defaultFetch;
  const query =
    params.sinceMs !== undefined && Number.isFinite(params.sinceMs)
      ? `?since_ms=${encodeURIComponent(String(Math.trunc(params.sinceMs)))}`
      : "";
  const response = await fetcher(
    `${base}/api/v1/extensions/${encodeURIComponent(extId)}/local-sync${query}`,
    {
      method: "GET",
      headers: buildFalqAuthHeaders(params.connection.bearerToken),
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
