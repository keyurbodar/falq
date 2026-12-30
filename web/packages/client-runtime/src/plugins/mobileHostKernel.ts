import type { Disposer, JsonValue, RouteComponentProps } from "@falq/sdk";
import { type ComponentType, createElement, useCallback, useEffect, useState } from "react";

import { type ExtensionErrorReport, ExtensionErrorReporter } from "./crashGuard.ts";
import { type DeclarativePanelDocument, isDeclarativePanelDocument } from "./declarativeUi.ts";
import type { MobileExtensionEvent } from "./extensionEvents.ts";
import {
  EMPTY_MOBILE_LISTING,
  ExtensionCrashGuard,
  MOBILE_CRASH_LIMIT,
  type MobileExtensionListing,
  type MobileExtensionLoadState,
  type MobileExtensionMetadata,
  type MobileUiRendererKind,
  pullLocalModeSnapshot,
  pushLocalModeSnapshot,
  readMobileExtensionListing,
} from "./extensionListing.ts";
import {
  createMobilePluginSdk,
  evaluateMobileBundleWithGlobal,
  type FalqOsNativeModule,
  type MobileNativeCoreAdapter,
  runWithMobileSdkContext,
} from "./mobileSdkKernel.ts";
import { PageSlotStore } from "./pageSlots.ts";
import { computeTopoOrder, PluginRegistry, type PluginRoute } from "./registry.ts";
import { findThemeSkinById, isClearedThemeId, type MobileThemeSkin } from "./themes.ts";
import { MobileTopicStore } from "./topics.ts";
import {
  buildFalqAuthHeaders,
  createMobileExtensionTransport,
  type MobileServerConnection,
} from "./transport.ts";

const LOAD_TIMEOUT_MS = 15_000;
const REFRESH_DEBOUNCE_MS = 120;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  readonly component: ComponentType<Record<string, unknown>>;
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
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = bundleUrl.startsWith("/") ? bundleUrl : `/${bundleUrl}`;
  return `${cleanBase}${cleanPath}`;
}

export interface MobileExtensionHostOptions {
  readonly fetchBundleCode?: (url: string, bearerToken?: string | null) => Promise<string>;
  readonly sendErrorReport?: (report: ExtensionErrorReport) => Promise<void>;
  readonly validateTheme?: (themeId: string, json: string) => string | undefined;
  readonly resolveOsNative?: () => FalqOsNativeModule | null;
  readonly resolveCoreNative?: () => MobileNativeCoreAdapter | null;
  readonly installSdkGlobal?: () => unknown;
  readonly defaultFetch?: typeof globalThis.fetch;
  readonly onSaveThemePreference?: (theme: "light" | "dark" | "auto") => void;
  readonly renderDeclarativePanel?: ComponentType<{
    readonly document: DeclarativePanelDocument;
    readonly extId?: string;
    readonly connection?: MobileServerConnection | null;
  }>;
  readonly crashLimit?: number;
}

function createLuaUiComponent(
  ext: MobileExtensionMetadata,
  connection: MobileServerConnection,
  topics: MobileTopicStore,
  defaultFetch: typeof globalThis.fetch,
  PanelView?: MobileExtensionHostOptions["renderDeclarativePanel"],
) {
  const base = connection.httpBaseUrl.replace(/\/+$/, "");
  const fetcher = connection.fetchFn ?? defaultFetch;

  return function MobileLuaUiScreen(_props: RouteComponentProps) {
    const [doc, setDoc] = useState<DeclarativePanelDocument | null>(null);

    const loadDoc = useCallback(async () => {
      try {
        const res = await fetcher(
          `${base}/api/v1/extensions/${encodeURIComponent(ext.id)}/ui?surface=mobile`,
          { headers: buildFalqAuthHeaders(connection.bearerToken) },
        );
        if (!res.ok) return;
        const json: unknown = await res.json();
        const candidate = isRecord(json) && json.tree !== undefined ? json.tree : json;
        if (isDeclarativePanelDocument(candidate)) {
          setDoc(candidate);
        }
      } catch {
        // Keep last good declarative panel document on transient network failure.
      }
    }, []);

    useEffect(() => {
      void loadDoc();
      return topics.subscribe("ext_ui_updated", () => void loadDoc());
    }, [loadDoc]);

    if (doc === null || !PanelView) return null;
    return createElement(PanelView, {
      document: doc,
      extId: ext.id,
      connection,
    });
  };
}

/**
 * Shared platform-agnostic zero-reload Mobile Extension Host kernel.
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
  readonly #defaultFetch: typeof globalThis.fetch;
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
  #buildErrors: Array<unknown> = [];

  constructor(options: MobileExtensionHostOptions = {}) {
    this.#options = options;
    this.#defaultFetch = options.defaultFetch ?? ((input, init) => globalThis.fetch(input, init));
    this.reporter = new ExtensionErrorReporter(
      options.sendErrorReport ?? (async () => undefined),
    );
    this.crashGuard = new ExtensionCrashGuard(
      this.registry,
      this.reporter,
      options.crashLimit ?? MOBILE_CRASH_LIMIT,
    );
    options.installSdkGlobal?.();
  }

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly getStates = (): ReadonlyMap<string, MobileExtensionLoadState> => this.#states;
  readonly getAllMetadata = (): readonly MobileExtensionMetadata[] => this.#allMetadata;
  readonly getActiveTheme = (): MobileThemeSkin | null => this.#activeTheme;
  readonly getLastConnection = (): MobileServerConnection | null => this.#lastConnection;

  setActiveThemeOverlay(skin: MobileThemeSkin | null): void {
    this.#activeTheme = skin;
    this.#notify();
  }

  #notify(): void {
    for (const listener of Array.from(this.#listeners)) listener();
  }

  async syncFromServer(connection: MobileServerConnection): Promise<MobileExtensionListing | null> {
    this.#lastConnection = connection;
    const base = connection.httpBaseUrl.replace(/\/+$/, "");
    if (!base) return null;
    const fetcher = connection.fetchFn ?? this.#defaultFetch;
    try {
      const response = await fetcher(`${base}/api/v1/extensions?surface=mobile`, {
        headers: buildFalqAuthHeaders(connection.bearerToken),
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
    const fetcher = connection.fetchFn ?? this.#defaultFetch;
    const response = await fetcher(url, {
      headers: buildFalqAuthHeaders(connection.bearerToken),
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
    const transport = createMobileExtensionTransport(connection, this.#defaultFetch);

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
          const sdkGlobal =
            this.#options.installSdkGlobal?.() ??
            (globalThis as { readonly __FALQ_MOBILE_SDK__?: unknown }).__FALQ_MOBILE_SDK__;
          const setup = evaluateMobileBundleWithGlobal(code, sdkGlobal);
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
            ...(this.#options.resolveCoreNative
              ? { resolveCoreNative: this.#options.resolveCoreNative }
              : {}),
          });
          if (
            (ext.rawCaps.includes("sqlite") || ext.rawCaps.includes("local_db")) &&
            !this.#pulledLocalDb.has(ext.id)
          ) {
            this.#pulledLocalDb.add(ext.id);
            void pullLocalModeSnapshot({ connection, extId: ext.id }, this.#defaultFetch)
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
          const LuaScreen = createLuaUiComponent(
            ext,
            connection,
            this.topics,
            this.#defaultFetch,
            this.#options.renderDeclarativePanel,
          );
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

  getBuildErrors(): ReadonlyArray<unknown> {
    return this.#buildErrors;
  }

  clearBuildErrors(): void {
    this.#buildErrors = [];
    this.#notify();
  }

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
      event.name !== "extension_reload" &&
      event.name !== "extensions_reloaded" &&
      event.name !== "theme_updated" &&
      event.name !== "theme_changed" &&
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

  applyThemeFromServerEvent(themeId: string, appearance?: string): void {
    const normalizedAppearance = appearance?.trim().toLowerCase();
    if (normalizedAppearance === "light" || normalizedAppearance === "dark") {
      this.#options.onSaveThemePreference?.(normalizedAppearance);
    } else if (normalizedAppearance === "system" || normalizedAppearance === "auto") {
      this.#options.onSaveThemePreference?.("auto");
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

  refresh(options?: { readonly immediate?: boolean }): Promise<MobileExtensionListing | null> {
    if (!this.#lastConnection) return Promise.resolve(null);
    if (options?.immediate === false) {
      this.handleExtensionEvent({ name: "extensions_reloaded", data: null });
      return Promise.resolve(null);
    }
    return this.syncFromServer(this.#lastConnection);
  }

  scheduleLocalModeSnapshotPush(extId: string, snapshot: JsonValue, debounceMs = 1_500): void {
    const connection = this.#lastConnection;
    if (!connection) return;
    const existing = this.#localDbPushTimers.get(extId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#localDbPushTimers.delete(extId);
      void pushLocalModeSnapshot({ connection, extId, snapshot }, this.#defaultFetch).catch(
        () => undefined,
      );
    }, Math.max(0, debounceMs));
    this.#localDbPushTimers.set(extId, timer);
  }

  registerMobileSlot(
    extId: string,
    versionHash: string,
    slotName: string,
    component: ComponentType<Record<string, unknown>>,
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
      .find(
        (route) =>
          route.chrome === "full" && (route.extId === modeId || route.path === `/app/${modeId}`),
      );
    if (!fallback) return null;
    return { route: fallback, params: subPath ? { "*": subPath } : {} };
  }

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
