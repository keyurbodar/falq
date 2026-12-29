import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "android", select: (obj: Record<string, unknown>) => obj.android },
}));
vi.mock("nitro-ui-renderer", () => ({
  Appearance: { setColorScheme: () => undefined },
  ScrollView: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
vi.mock("app-t3voice", () => ({
  T3Voice: class {
    preferredLocales() {
      return ["en-US"];
    }
  },
}));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFileSync: () => undefined,
    writeCacheFile: async () => undefined,
  }),
}));
vi.mock("../i18n/messages.ts", () => ({
  applyLanguage: async () => undefined,
}));
vi.mock("app-falqcore", () => ({
  getFalqCoreNative: () => null,
  diffWithBlood: () => null,
  highlightWithBlood: () => null,
  renderVtWithBlood: () => null,
}));
vi.mock("../platform/globals.ts", () => ({
  platformFetch: globalThis.fetch,
}));

import { Tokens } from "@falq/sdk";
import * as NitroUiCore from "nitro-ui-core";
import * as React from "react";

import { parseAppLink } from "../navigation/appLinks.ts";
import {
  MOBILE_CRASH_LIMIT,
  MobileExtensionHost,
  parseMobileExtensionEvent,
  pullLocalModeSnapshot,
  pushLocalModeSnapshot,
  readMobileExtensionListing,
  SealedSurfaceError,
  validateMobileThemeJson,
} from "./mobileExtensions.ts";
import {
  createMobileOsProxy,
  createMobilePluginSdk,
  installMobileSdkGlobal,
  LocalDbUnavailableError,
  MobileCapabilityDeniedError,
  MobileTopicStore,
} from "./mobileSdk.ts";
import { PageSlotStore, PluginRegistry } from "@falq/client-runtime/plugins";
import {
  exportPreferencesForSync,
  mergeSyncedPreferences,
  readPreferences,
  savePreferences,
} from "../state/preferences.ts";
import { DEFAULT_PREFERENCES } from "../state/preferences.logic.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("__FALQ_MOBILE_SDK__ sealing and host globals", () => {
  it("installs a frozen, non-writable, non-configurable global with host runtimes", () => {
    const installed = installMobileSdkGlobal();
    expect(globalThis.__FALQ_MOBILE_SDK__).toBe(installed);
    expect(Object.isFrozen(installed)).toBe(true);

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "__FALQ_MOBILE_SDK__");
    expect(descriptor?.writable).toBe(false);
    expect(descriptor?.configurable).toBe(false);

    expect(installed.react).toBe(React);
    expect(installed.React).toBe(React);
    expect(installed["nitro-ui-core"]).toBe(NitroUiCore);
    expect(installed["react/jsx-runtime"]).toBeDefined();
    expect(installed["react/jsx-dev-runtime"]).toBeDefined();
    expect(typeof installed["react/jsx-dev-runtime"].jsxDEV).toBe("function");
    expect(installed["@falq/sdk"].Tokens).toBe(Tokens);
    expect(installed["@falq/mobile-os"]).toBeDefined();

    // Calling createSdk outside an active extension setup is rejected.
    expect(() => installed.createSdk("notes")).toThrow(/only works while that extension's setup runs/);
  });

  it("enforces [caps] on @falq/mobile-os and safely falls back when FalqOS is unlinked", async () => {
    const unlinkedOs = createMobileOsProxy("notes", new Set(["os.haptics"]), () => null);

    // Denied capability throws MobileCapabilityDeniedError.
    await expect(unlinkedOs.camera.invoke("capture")).rejects.toBeInstanceOf(
      MobileCapabilityDeniedError,
    );

    // Granted capability safely falls back when native FalqOS is not linked.
    expect(unlinkedOs.available).toBe(false);
    const fallback = await unlinkedOs.haptics.invoke("impact", { style: "light" });
    expect(fallback).toEqual({
      ok: false,
      available: false,
      namespace: "haptics",
      method: "impact",
      reason: "FalqOS native module is not linked in this build.",
    });

    // When native FalqOS is linked, calls forward cleanly.
    const calls: Array<{ ns: string; method: string; params: string }> = [];
    const linkedOs = createMobileOsProxy("notes", new Set(["camera"]), () => ({
      invoke: (ns, method, params) => {
        calls.push({ ns, method, params });
        return JSON.stringify({ captured: true });
      },
    }));
    expect(linkedOs.available).toBe(true);
    expect(linkedOs.camera.available).toBe(true);
    const result = await linkedOs.camera.invoke("capture", { flash: "off" });
    expect(result).toEqual({ captured: true });
    expect(calls).toEqual([{ ns: "camera", method: "capture", params: '{"flash":"off"}' }]);
  });
});

describe("ui_surfaces filtering and 3 mobile UI renderers", () => {
  it("skips Web-only extensions (empty bundle_url) on mobile while preserving full metadata for Settings", () => {
    const listing = readMobileExtensionListing({
      extensions: [
        {
          id: "web-dashboard",
          name: "Web Dashboard",
          enabled: true,
          ui_surfaces: ["web"],
          bundle_url: "",
          bundle_hash: "abc123",
          caps: ["ui_slots"],
        },
        {
          id: "mobile-notes",
          name: "Notes Mode",
          enabled: true,
          ui_surfaces: ["web", "mobile"],
          bundle_url: "/extensions/ui/mobile-notes/h1/mobile.js",
          bundle_hash: "h1",
          chrome: "full",
          caps: ["ui_slots", "ui_replace", "db"],
        },
        {
          id: "lua-widget",
          name: "Lua Status",
          enabled: true,
          ui_surfaces: ["mobile"],
          bundle_url: "",
          has_lua_ui: true,
          caps: ["ui_slots"],
        },
        {
          id: "nord-skin",
          name: "Nord Theme",
          enabled: true,
          bundle_url: "",
          priority: 10,
          theme: {
            name: "Nord",
            dark: { "--color-screen": "#2e3440", "--color-foreground": "#eceff4" },
          },
        },
      ],
    });

    // Full metadata exposed for Settings includes Web-only and theme-only extensions.
    expect(listing.allExtensions.map((e) => e.id)).toEqual([
      "web-dashboard",
      "mobile-notes",
      "lua-widget",
      "nord-skin",
    ]);

    // Web-only extension with empty bundle_url is NOT mountable on mobile.
    expect(listing.mountableExtensions.map((e) => e.id)).toEqual(["mobile-notes", "lua-widget"]);
    expect(listing.allExtensions.find((e) => e.id === "web-dashboard")?.mountableOnMobile).toBe(
      false,
    );

    // Validated theme.json skin is captured.
    expect(listing.theme).toEqual({
      id: "nord-skin",
      name: "Nord",
      dark: { "--color-screen": "#2e3440", "--color-foreground": "#eceff4" },
    });
  });

  it("validates theme.json through native FalqCore.validateTheme when provided", () => {
    let calledWith: { id: string; json: string } | null = null;
    const skin = validateMobileThemeJson(
      "solarized",
      { name: "Solarized", light: { "--color-screen": "#fdf6e3" } },
      (id, json) => {
        calledWith = { id, json };
        return JSON.stringify({
          id,
          name: "Solarized Validated",
          light: { "--color-screen": "#fdf6e3" },
        });
      },
    );
    expect(calledWith?.id).toBe("solarized");
    expect(skin).toEqual({
      id: "solarized",
      name: "Solarized Validated",
      light: { "--color-screen": "#fdf6e3" },
    });
  });
});

describe("zero-reload hot-swap, PageSlotStore preservation, and CrashGuard", () => {
  it("hot-swaps bundles on extension_updated while preserving PageSlotStore state and routing RPC/DB/Core", async () => {
    let currentHash = "v1";
    const requests: Array<{ url: string; method: string; body: string | null }> = [];
    const disposedVersions: string[] = [];

    const bundles: Record<string, string> = {
      "/extensions/ui/notes/v1/mobile.js": `
        return function setup(sdk) {
          const slot = sdk.pageSlot("draft", "initial");
          if (slot.get() === "initial") slot.set("persisted-from-v1");
          sdk.registerApp("/app/notes", () => null, { chrome: "full", title: "Notes v1" });
          globalThis.__TEST_NOTES_SDK__ = sdk;
          return () => { globalThis.__TEST_DISPOSED__.push("v1"); };
        };
      `,
      "/extensions/ui/notes/v2/mobile.js": `
        return function setup(sdk) {
          const slot = sdk.pageSlot("draft", "initial");
          globalThis.__TEST_PRESERVED_DRAFT__ = slot.get();
          sdk.registerApp("/app/notes", () => null, { chrome: "full", title: "Notes v2" });
          return () => { globalThis.__TEST_DISPOSED__.push("v2"); };
        };
      `,
    };

    (globalThis as Record<string, unknown>).__TEST_DISPOSED__ = disposedVersions;
    (globalThis as Record<string, unknown>).__TEST_PRESERVED_DRAFT__ = null;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : null;
      requests.push({ url, method, body });

      if (url.endsWith("/api/v1/extensions?surface=mobile")) {
        return jsonResponse({
          extensions: [
            {
              id: "notes",
              name: "Notes",
              enabled: true,
              ui_surfaces: ["mobile"],
              bundle_url: `/extensions/ui/notes/${currentHash}/mobile.js`,
              bundle_hash: currentHash,
              chrome: "full",
              caps: ["ui_slots", "ui_replace", "db", "vault"],
            },
            {
              id: "web-only",
              name: "Web Only",
              enabled: true,
              ui_surfaces: ["web"],
              bundle_url: "",
              bundle_hash: "w1",
              caps: ["ui_slots"],
            },
          ],
        });
      }
      if (url.includes("/api/v1/extensions/notes/rpc")) {
        return jsonResponse({ ok: true, echo: body ? JSON.parse(body) : null });
      }
      if (url.includes("/api/v1/extensions/notes/db")) {
        return jsonResponse({ rows: [{ id: 1, title: "Hello" }], rowsAffected: 1 });
      }
      if (url.includes("/api/v1/extensions/notes/core/")) {
        return jsonResponse({ ok: true });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof globalThis.fetch;

    const host = new MobileExtensionHost({
      fetchBundleCode: async (url) => {
        const path = new URL(url).pathname;
        const code = bundles[path];
        if (!code) throw new Error(`Missing bundle ${path}`);
        return code;
      },
    });

    await host.syncFromServer({
      httpBaseUrl: "http://127.0.0.1:4096",
      bearerToken: "tok_test",
      fetchFn: fakeFetch,
    });

    // Verify v1 mounted and full-chrome Mode route is resolvable.
    expect(host.getStates().get("notes")).toEqual({
      status: "active",
      hash: "v1",
      renderer: "tsx",
    });
    expect(host.getStates().get("web-only")).toEqual({
      status: "skipped",
      hash: "w1",
      reason: "web-only",
    });
    expect(host.resolveFullModeRoute("notes")?.route.title).toBe("Notes v1");

    // Verify sdk.rpc, sdk.db, sdk.core, and SealedSurfaceError enforcement.
    const sdk = (globalThis as Record<string, unknown>).__TEST_NOTES_SDK__ as {
      rpc: (m: string, p?: unknown) => Promise<unknown>;
      db: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
        exec: (sql: string, params?: unknown[]) => Promise<{ rowsAffected?: number }>;
      };
      core: {
        models: { list: () => Promise<unknown> };
        vault: { get: (k: string) => Promise<unknown> };
      };
      wrapToken: (token: { id: string }, comp: () => null) => void;
    };
    const rpcRes = await sdk.rpc("ping", { n: 1 });
    expect(rpcRes).toEqual({ ok: true, echo: { method: "ping", params: { n: 1 } } });

    const dbRows = await sdk.db.query("SELECT * FROM notes", []);
    expect(dbRows.rows).toEqual([{ id: 1, title: "Hello" }]);

    const dbExec = await sdk.db.exec("DELETE FROM notes WHERE id = ?", [1]);
    expect(dbExec.rowsAffected).toBe(1);

    await sdk.core.models.list();
    await sdk.core.vault.get("api_key");
    expect(requests.some((r) => r.url.endsWith("/api/v1/extensions/notes/core/models"))).toBe(true);
    expect(requests.some((r) => r.url.endsWith("/api/v1/extensions/notes/core/vault"))).toBe(true);

    expect(() => sdk.wrapToken({ id: "security.approval" }, () => null)).toThrow(
      SealedSurfaceError,
    );

    // Trigger live extension_updated event -> zero-reload hot-swap to v2.
    currentHash = "v2";
    const parsedEvent = parseMobileExtensionEvent(
      JSON.stringify({ event: "extension_updated", data: { id: "notes", hash: "v2" } }),
    );
    expect(parsedEvent).toEqual({
      name: "extension_updated",
      data: { id: "notes", hash: "v2" },
    });

    host.handleExtensionEvent(parsedEvent!, { immediate: true });
    // Wait for async hot-swap to settle.
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(host.getStates().get("notes")).toEqual({
      status: "active",
      hash: "v2",
      renderer: "tsx",
    });
    expect(host.resolveFullModeRoute("notes")?.route.title).toBe("Notes v2");
    expect(disposedVersions).toEqual(["v1"]);
    // PageSlotStore preserved state across hot-swap!
    expect((globalThis as Record<string, unknown>).__TEST_PRESERVED_DRAFT__).toBe(
      "persisted-from-v1",
    );

    host.dispose();
  });

  it("quarantines a crashing extension after 2 crashes (circuit breaker) while keeping healthy extensions active", async () => {
    const reported: Array<{ extId: string; surface: string; message: string }> = [];
    const host = new MobileExtensionHost({
      sendErrorReport: async (report) => {
        reported.push({ extId: report.extId, surface: report.surface, message: report.message });
      },
      fetchBundleCode: async (url) => {
        if (url.includes("flaky")) {
          return `
            return function setup(sdk) {
              sdk.registerApp("/app/flaky", () => null, { chrome: "full", title: "Flaky" });
            };
          `;
        }
        return `
          return function setup(sdk) {
            sdk.registerApp("/app/healthy", () => null, { chrome: "full", title: "Healthy" });
          };
        `;
      },
    });

    const listing = readMobileExtensionListing({
      extensions: [
        {
          id: "flaky",
          name: "Flaky",
          enabled: true,
          ui_surfaces: ["mobile"],
          bundle_url: "/extensions/ui/flaky/h1/mobile.js",
          bundle_hash: "h1",
          chrome: "full",
          caps: ["ui_slots"],
        },
        {
          id: "healthy",
          name: "Healthy",
          enabled: true,
          ui_surfaces: ["mobile"],
          bundle_url: "/extensions/ui/healthy/h1/mobile.js",
          bundle_hash: "h1",
          chrome: "full",
          caps: ["ui_slots"],
        },
      ],
    });

    await host.applyListing(listing, { httpBaseUrl: "http://127.0.0.1:4096" });
    expect(MOBILE_CRASH_LIMIT).toBe(2);
    expect(host.resolveFullModeRoute("flaky")).not.toBeNull();
    expect(host.resolveFullModeRoute("healthy")).not.toBeNull();

    // 1st crash: not quarantined yet.
    const first = host.crashGuard.recordCrash(
      { extId: "flaky", bundleHash: "h1", surface: "mode:flaky" },
      new Error("boom 1"),
    );
    expect(first).toBe(false);
    expect(host.registry.isQuarantined("flaky")).toBe(false);

    // 2nd crash within window: quarantined -> falls back to Falq Code / <BuiltIn />.
    const second = host.crashGuard.recordCrash(
      { extId: "flaky", bundleHash: "h1", surface: "mode:flaky" },
      new Error("boom 2"),
    );
    expect(second).toBe(true);
    expect(host.registry.isQuarantined("flaky")).toBe(true);
    expect(host.resolveFullModeRoute("flaky")).toBeNull();

    // Healthy extension remains unaffected.
    expect(host.registry.isQuarantined("healthy")).toBe(false);
    expect(host.resolveFullModeRoute("healthy")?.route.extId).toBe("healthy");

    // Flushing error reporter emits reports.
    host.reporter.flush();
    expect(reported.length).toBeGreaterThanOrEqual(2);

    host.dispose();
  });

  it("parses falq://mode/<id> and resolves registered chrome=full routes", async () => {
    const link = parseAppLink("falq://mode/journal/today");
    expect(link).toEqual({ kind: "mode", modeId: "journal", path: "today" });

    const host = new MobileExtensionHost({
      fetchBundleCode: async () => `
        return function setup(sdk) {
          sdk.registerApp("/app/journal/*", () => null, { chrome: "full", title: "Journal" });
        };
      `,
    });

    const listing = readMobileExtensionListing({
      extensions: [
        {
          id: "journal",
          name: "Journal",
          enabled: true,
          ui_surfaces: ["mobile"],
          bundle_url: "/extensions/ui/journal/j1/mobile.js",
          bundle_hash: "j1",
          chrome: "full",
          caps: ["ui_slots"],
        },
      ],
    });
    await host.applyListing(listing, { httpBaseUrl: "http://127.0.0.1:4096" });

    const matched =
      link?.kind === "mode" ? host.resolveFullModeRoute(link.modeId, link.path) : null;
    expect(matched?.route.extId).toBe("journal");
    expect(matched?.route.chrome).toBe("full");
    expect(matched?.params["*"]).toBe("today");

    host.dispose();
  });
});

describe("LocalModeDb SDK bridge and server local-sync snapshots", () => {
  it("wires sdk.db.localQuery and sdk.db.localExec to FalqOS.localDbQuery/localDbExec and handles missing bridge", async () => {
    const registry = new PluginRegistry();
    const registrations = registry.stage({
      id: "journal",
      versionHash: "v1",
      topoOrder: 0,
      caps: new Set(["kv"]),
      trustScope: "user",
    });
    const dummyTransport = {
      rpc: async () => null,
      dbQuery: async () => ({ rows: [] }),
      dbExec: async () => ({ rows: [] }),
      http: async () => new Response(""),
      coreCall: async () => null,
    };

    const dbCalls: Array<{ fn: string; modeId: string; sql: string; paramsJson: string }> = [];
    const sdkWithNative = createMobilePluginSdk({
      registrations,
      rawCaps: new Set(["db"]),
      pageSlots: new PageSlotStore(),
      topics: new MobileTopicStore(),
      transport: dummyTransport,
      resolveOsNative: () => ({
        localDbQuery: (modeId, sql, paramsJson) => {
          dbCalls.push({ fn: "localDbQuery", modeId, sql, paramsJson });
          return JSON.stringify([{ id: 1, body: "entry" }]);
        },
        localDbExec: (modeId, sql, paramsJson) => {
          dbCalls.push({ fn: "localDbExec", modeId, sql, paramsJson });
          return JSON.stringify({ ok: true, changes: 1, lastInsertRowId: 42 });
        },
      }),
    });

    const queryRes = await sdkWithNative.db.localQuery("SELECT * FROM entries WHERE id = ?", [1]);
    expect(queryRes).toEqual({ rows: [{ id: 1, body: "entry" }] });

    const execRes = await sdkWithNative.db.localExec("INSERT INTO entries(body) VALUES (?)", ["hi"]);
    expect(execRes).toEqual({ rows: [], rowsAffected: 1, lastInsertRowid: 42 });
    expect(dbCalls).toEqual([
      { fn: "localDbQuery", modeId: "journal", sql: "SELECT * FROM entries WHERE id = ?", paramsJson: "[1]" },
      { fn: "localDbExec", modeId: "journal", sql: "INSERT INTO entries(body) VALUES (?)", paramsJson: '["hi"]' },
    ]);

    // Missing native FalqOS throws LocalDbUnavailableError cleanly.
    const sdkWithoutNative = createMobilePluginSdk({
      registrations,
      rawCaps: new Set(["db"]),
      pageSlots: new PageSlotStore(),
      topics: new MobileTopicStore(),
      transport: dummyTransport,
      resolveOsNative: () => null,
    });
    await expect(sdkWithoutNative.db.localQuery("SELECT 1")).rejects.toBeInstanceOf(
      LocalDbUnavailableError,
    );
    await expect(sdkWithoutNative.db.localExec("DELETE FROM entries")).rejects.toBeInstanceOf(
      LocalDbUnavailableError,
    );
  });

  it("pushes and pulls local Mode snapshots via POST/GET /api/v1/extensions/{id}/local-sync with Bearer auth", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    let stored: Record<string, unknown> | null = null;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("Authorization");
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, method, auth, body });

      if (method === "POST") {
        stored = body as Record<string, unknown>;
        return jsonResponse({ ok: true, updated_at_ms: (body as Record<string, unknown>).updated_at_ms });
      }
      if (!stored) return new Response("Not Found", { status: 404 });
      return jsonResponse(stored);
    }) as typeof globalThis.fetch;

    const connection = {
      httpBaseUrl: "https://falq.ts.net/",
      bearerToken: "fk_sync_token",
      fetchFn,
    };

    expect(await pullLocalModeSnapshot({ connection, extId: "journal" })).toBeNull();

    const pushed = await pushLocalModeSnapshot({
      connection,
      extId: "journal",
      snapshot: { tables: { entries: [{ id: 1, text: "offline note" }] } },
      updatedAtMs: 1_750_000_123_456,
      schemaVersion: 2,
      deviceId: "pixel-9",
    });
    expect(pushed).toEqual({ ok: true, extId: "journal", updatedAtMs: 1_750_000_123_456 });

    const pulled = await pullLocalModeSnapshot({
      connection,
      extId: "journal",
      sinceMs: 1_750_000_000_000,
    });
    expect(pulled).toEqual({
      extId: "journal",
      snapshot: { tables: { entries: [{ id: 1, text: "offline note" }] } },
      updatedAtMs: 1_750_000_123_456,
      schemaVersion: 2,
      deviceId: "pixel-9",
    });

    expect(requests.map((r) => ({ url: r.url, method: r.method, auth: r.auth }))).toEqual([
      {
        url: "https://falq.ts.net/api/v1/extensions/journal/local-sync",
        method: "GET",
        auth: "Bearer fk_sync_token",
      },
      {
        url: "https://falq.ts.net/api/v1/extensions/journal/local-sync",
        method: "POST",
        auth: "Bearer fk_sync_token",
      },
      {
        url: "https://falq.ts.net/api/v1/extensions/journal/local-sync?since_ms=1750000000000",
        method: "GET",
        auth: "Bearer fk_sync_token",
      },
    ]);
  });
});

describe("preferences sync round-trip helpers", () => {
  it("exports mobile preferences for settings_json and merges remote updates without clobbering newer local choices", async () => {
    await savePreferences(
      {
        theme: "dark",
        baseFontSize: 18,
        codeWordBreak: true,
        streamingHapticsEnabled: true,
      },
      2_000,
    );

    const exported = exportPreferencesForSync(readPreferences(), 2_000);
    expect(exported.version).toBe(1);
    expect(exported.values.theme).toBe("dark");
    expect(exported.values.baseFontSize).toBe(18);
    expect(exported.fieldUpdatedAt.theme).toBe(2_000);

    // Simulate round-tripping through bin/falq's settings_json where:
    // - `theme` is OLDER remotely (1_000 < local 2_000) -> must NOT clobber local "dark"
    // - `baseFontSize` is NEWER remotely (3_000 > local 2_000) -> MUST apply (20)
    // - `followUpBehavior` is invalid ("bogus") -> MUST be ignored cleanly
    const settingsJson = JSON.stringify({
      mobilePreferences: {
        version: 1,
        updatedAtMs: 1_500,
        fieldUpdatedAt: {
          theme: 1_000,
          baseFontSize: 3_000,
          followUpBehavior: 3_000,
          language: 3_000,
        },
        values: {
          theme: "light",
          baseFontSize: 20,
          followUpBehavior: "bogus",
          language: "de",
        },
      },
    });

    const merged = mergeSyncedPreferences(settingsJson);
    expect(merged.skippedStaleKeys).toContain("theme");
    expect(merged.appliedKeys).toContain("baseFontSize");
    expect(merged.appliedKeys).toContain("language");
    expect(merged.preferences.theme).toBe("dark");
    expect(merged.preferences.baseFontSize).toBe(20);
    expect(merged.preferences.language).toBe("de");
    expect(merged.preferences.followUpBehavior).toBe(DEFAULT_PREFERENCES.followUpBehavior);
  });
});
