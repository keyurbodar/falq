import { EnvironmentId } from "@falq/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "android", select: (obj: Record<string, unknown>) => obj.android },
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => undefined }),
  },
}));
vi.mock("nitro-ui-renderer", () => ({
  Appearance: {
    getColorScheme: () => "dark",
    setColorScheme: () => undefined,
    addOnColorSchemeChangedListener: () => ({ remove: () => undefined }),
  },
  Image: () => null,
  ScrollView: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
  registerView: () => () => null,
  viewPropsSetters: {},
  setDefaultTextFonts: () => undefined,
}));
vi.mock("nitro-ui-renderer/hybrids", () => ({
  ImageLoader: class {
    constructor(_fn: unknown, _opts?: unknown) {}
  },
}));
vi.mock("app-t3voice", () => ({
  T3Voice: class {
    preferredLocales() {
      return ["en-US"];
    }
  },
}));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class {},
}));
vi.mock("app-t3platform", () => ({
  T3Platform: class {},
}));
vi.mock("nitro-networking", () => ({
  WebSocket: class {},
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
vi.mock("../i18n/messages.ts", () => ({
  applyLanguage: async () => undefined,
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000000",
  t3Platform: () => ({
    readCacheFileSync: () => undefined,
    writeCacheFile: async () => undefined,
    readSystemColorPalettes: () => undefined,
    getAppState: () => "active",
    setAppStateListener: () => undefined,
    clearAppStateListener: () => undefined,
    getSecureItem: () => null,
    setSecureItem: () => undefined,
    removeSecureItem: () => undefined,
    takePrefetchedGetSync: () => undefined,
    takePrefetchedGet: async () => undefined,
  }),
}));

import {
  dispatchLiveFalqWsEvent,
  notifyFalqSocketOpened,
  resetSeenOpenOriginsForTest,
} from "../connection/runtime.ts";
import { resolveFastestFalqRoute } from "../state/environments.ts";
import { ensureFalqOsSingleton, resetFalqOsSingletonForTest } from "./falqOsSingleton.ts";
import {
  addPluginCatalog,
  installCatalogPlugin,
  parsePluginCatalogsResponse,
} from "./MobileCatalogAndTheme.tsx";
import {
  fetchReviewAttribution,
  parseDiffReviewAnnotation,
  replyToReviewAnnotation,
  toggleReviewAnnotationResolved,
} from "./MobileDiffReview.tsx";
import { mobileExtensionHost } from "./mobileExtensions.ts";
import { clearMobileAlerts, getMobileAlerts } from "./MobileOsBanners.tsx";
import { saveEnvironmentRoutes } from "./routeRacing.ts";

describe("Forensic Audit Fixes", () => {
  afterEach(() => {
    resetFalqOsSingletonForTest();
    resetSeenOpenOriginsForTest();
    clearMobileAlerts();
    delete (globalThis as { __FALQ_OS_NATIVE__?: unknown }).__FALQ_OS_NATIVE__;
    delete (globalThis as { __FALQ_OS_BRIDGE__?: unknown }).__FALQ_OS_BRIDGE__;
    vi.restoreAllMocks();
  });

  describe("1. FalqOS singleton binding", () => {
    it("returns null safely on non-Android platforms without crashing", () => {
      const result = ensureFalqOsSingleton({ isAndroid: false, force: true });
      expect(result).toBeNull();
      expect((globalThis as { __FALQ_OS_NATIVE__?: unknown }).__FALQ_OS_NATIVE__).toBeUndefined();
      expect((globalThis as { __FALQ_OS_BRIDGE__?: unknown }).__FALQ_OS_BRIDGE__).toBeUndefined();
    });

    it("lazily creates FalqOS on Android and binds both __FALQ_OS_NATIVE__ and __FALQ_OS_BRIDGE__", () => {
      const fakeOs = {
        getNetworkType: () => "wifi",
        installApk: () => true,
      };
      const factory = vi.fn(() => fakeOs);
      const bound = ensureFalqOsSingleton({ isAndroid: true, createNative: factory, force: true });
      expect(bound).toBe(fakeOs);
      expect(factory).toHaveBeenCalledTimes(1);
      expect((globalThis as { __FALQ_OS_NATIVE__?: unknown }).__FALQ_OS_NATIVE__).toBe(fakeOs);
      expect((globalThis as { __FALQ_OS_BRIDGE__?: unknown }).__FALQ_OS_BRIDGE__).toBe(fakeOs);
    });
  });

  describe("2. Review annotations & attribution contract alignment", () => {
    it("decodes resolved from status === 'resolved' or resolved === true", () => {
      const byStatus = parseDiffReviewAnnotation({
        id: "ann-1",
        body: "Fix null check",
        status: "resolved",
      });
      expect(byStatus?.resolved).toBe(true);

      const openByStatus = parseDiffReviewAnnotation({
        id: "ann-2",
        body: "Still open",
        status: "open",
      });
      expect(openByStatus?.resolved).toBe(false);

      const byBool = parseDiffReviewAnnotation({
        id: "ann-3",
        body: "Legacy resolved",
        resolved: true,
      });
      expect(byBool?.resolved).toBe(true);
    });

    it("routes replyToReviewAnnotation to PATCH /api/v1/review/annotations/:id with { reply: { author: 'human', body } }", async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const ok = await replyToReviewAnnotation(
        { httpBaseUrl: "https://falq.test", bearerToken: "tok", fetchFn: fetchMock },
        "ann/1",
        "Looks good now",
      );
      expect(ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://falq.test/api/v1/review/annotations/ann%2F1");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(String(init.body))).toEqual({
        reply: { author: "human", body: "Looks good now" },
      });
    });

    it("sends { status: 'resolved' | 'open' } in toggleReviewAnnotationResolved", async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await toggleReviewAnnotationResolved(
        { httpBaseUrl: "https://falq.test", bearerToken: "tok", fetchFn: fetchMock },
        "ann-9",
        true,
      );
      await toggleReviewAnnotationResolved(
        { httpBaseUrl: "https://falq.test", bearerToken: "tok", fetchFn: fetchMock },
        "ann-9",
        false,
      );
      expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
        status: "resolved",
      });
      expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({
        status: "open",
      });
    });

    it("queries /api/v1/review/attribution?file=...&worktree=... and decodes payload.ranges", async () => {
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              file: "src/app.ts",
              ranges: [
                { start_line: 1, end_line: 10, source: "ai", model: "gemini" },
                { start_line: 11, end_line: 15, source: "human" },
              ],
            }),
            { status: 200 },
          ),
      );
      const items = await fetchReviewAttribution(
        { httpBaseUrl: "https://falq.test", bearerToken: "tok", fetchFn: fetchMock },
        { file: "src/app.ts", worktree: "/repo/wt" },
      );
      const [url] = fetchMock.mock.calls[0] as unknown as [string];
      expect(url).toBe("https://falq.test/api/v1/review/attribution?file=src%2Fapp.ts&worktree=%2Frepo%2Fwt");
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({
        filePath: "src/app.ts",
        startLine: 1,
        endLine: 10,
        source: "ai",
        model: "gemini",
      });
      expect(items[1]).toMatchObject({
        filePath: "src/app.ts",
        startLine: 11,
        endLine: 15,
        source: "human",
      });
    });
  });

  describe("3. Plugin catalog add, install & parse payloads", () => {
    it("sends { git_url, git_ref } for addPluginCatalog and { plugin_id, catalog_id } for installCatalogPlugin", async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await addPluginCatalog(
        { httpBaseUrl: "https://falq.test", bearerToken: "tok", fetchFn: fetchMock },
        { url: "https://github.com/org/cat.git", ref: "release" },
      );
      await installCatalogPlugin(
        { httpBaseUrl: "https://falq.test", bearerToken: "tok", fetchFn: fetchMock },
        { id: "notes-mode", catalogId: "cat-1" },
      );

      expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
        git_url: "https://github.com/org/cat.git",
        git_ref: "release",
      });
      expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({
        plugin_id: "notes-mode",
        catalog_id: "cat-1",
      });
    });

    it("parses git_url/git_ref with fallback to url/ref", () => {
      const parsed = parsePluginCatalogsResponse({
        catalogs: [
          { id: "c1", name: "Primary", git_url: "https://git.example/a.git", git_ref: "v2" },
          { id: "c2", name: "Legacy", url: "https://git.example/b.git", ref: "main" },
        ],
      });
      expect(parsed.catalogs[0]).toMatchObject({
        id: "c1",
        url: "https://git.example/a.git",
        ref: "v2",
      });
      expect(parsed.catalogs[1]).toMatchObject({
        id: "c2",
        url: "https://git.example/b.git",
        ref: "main",
      });
    });
  });

  describe("4. resolveFastestFalqRoute rejects 404", () => {
    it("ignores 404 responses and selects a route returning 200 or 401", async () => {
      const envId = EnvironmentId.make("env-route-404-test");
      saveEnvironmentRoutes(envId, ["https://wrong-server.test", "https://real-falq.test"]);
      try {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.startsWith("https://wrong-server.test")) {
            return new Response("Not Found", { status: 404 });
          }
          return new Response("Unauthorized", { status: 401 });
        });
        const winner = await resolveFastestFalqRoute(envId, { fetchFn: fetchMock });
        expect(winner?.url).toBe("https://real-falq.test");
      } finally {
        saveEnvironmentRoutes(envId, []);
      }
    });

    it("returns null when all routes return 404", async () => {
      const envId = EnvironmentId.make("env-route-all-404");
      saveEnvironmentRoutes(envId, ["https://wrong-a.test", "https://wrong-b.test"]);
      try {
        const fetchMock = vi.fn(async () => new Response("Not Found", { status: 404 }));
        const winner = await resolveFastestFalqRoute(envId, { fetchFn: fetchMock });
        expect(winner).toBeNull();
      } finally {
        saveEnvironmentRoutes(envId, []);
      }
    });
  });

  describe("5. WebSocket runtime reconnect & routine_alert / extensions_build_error handling", () => {
    it("fires reconnected on second open for the same origin across separate sockets", () => {
      const spy = vi.spyOn(mobileExtensionHost, "handleExtensionEvent");
      expect(notifyFalqSocketOpened("https://falq.test")).toBe(false);
      expect(spy).not.toHaveBeenCalledWith({ name: "reconnected", data: null });

      expect(notifyFalqSocketOpened("https://falq.test")).toBe(true);
      expect(spy).toHaveBeenCalledWith({ name: "reconnected", data: null });
    });

    it("surfaces routine_alert and extensions_build_error in mobile alerts and forwards to extension host", () => {
      const spy = vi.spyOn(mobileExtensionHost, "handleExtensionEvent");
      dispatchLiveFalqWsEvent(
        JSON.stringify({
          event: "routine_alert",
          data: { title: "Nightly backup", message: "Disk usage above 90%" },
        }),
        "https://falq.test",
        null,
      );
      dispatchLiveFalqWsEvent(
        JSON.stringify({
          event: "extensions_build_error",
          data: { extension_id: "notes", error: "SyntaxError in bundle" },
        }),
        "https://falq.test",
        null,
      );

      const alerts = getMobileAlerts();
      expect(alerts).toHaveLength(2);
      expect(alerts[0]).toMatchObject({
        kind: "routine_alert",
        title: "Nightly backup",
        message: "Disk usage above 90%",
      });
      expect(alerts[1]).toMatchObject({
        kind: "extensions_build_error",
        title: "Extension build error (notes)",
        message: "SyntaxError in bundle",
      });
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ name: "routine_alert" }),
      );
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ name: "extensions_build_error" }),
      );
    });
  });
});
