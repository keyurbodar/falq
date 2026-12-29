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
    readSystemColorPalettes: () => undefined,
    getAppState: () => "active",
    setAppStateListener: () => undefined,
    clearAppStateListener: () => undefined,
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
  platformFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
}));

import {
  isDeviceSyncWsConnected,
  setDeviceSyncWsConnected,
  startFalqDeviceSync,
} from "./deviceSync.ts";
import {
  MobileExtensionHost,
  parseMobileExtensionEvent,
} from "./mobileExtensions.ts";
import {
  applySystemPressureEvent,
  getLatestSystemPressure,
  subscribeSystemPressure,
} from "./MobileOsBanners.tsx";
import {
  isPhoneRpcWsConnected,
  setPhoneRpcWsConnected,
  startPhoneRpcBridgeForEnv,
} from "./phoneRpcBridge.ts";

describe("Wave 1B mobile live app_events & push-first polling pause", () => {
  afterEach(() => {
    vi.useRealTimers();
    setPhoneRpcWsConnected("https://falq.test", false);
    setDeviceSyncWsConnected("https://falq.test", false);
  });

  it("parses and dispatches all 8 live /ws app_events on mobile", () => {
    const host = new MobileExtensionHost();
    const seen: Array<string> = [];
    const names = [
      "theme_updated",
      "mode_open",
      "ext_ui_updated",
      "system_pressure_updated",
      "routine_alert",
      "mcp_tools_changed",
      "mcp_reloaded",
      "config_reloaded",
      "extensions_build_error",
      "thread_issue_linked",
    ] as const;

    for (const name of names) {
      host.topics.subscribe(name, () => seen.push(name));
      const frame = JSON.stringify({ event: name, data: { ext_id: "demo", message: "boom" } });
      const parsed = parseMobileExtensionEvent(frame);
      expect(parsed?.name).toBe(name);
      host.handleExtensionEvent(parsed!);
    }

    expect(seen).toEqual([...names]);
    expect(host.getBuildErrors()).toHaveLength(1);
  });

  it("updates MobileOsBanners live on system_pressure_updated", () => {
    const received: Array<string | undefined> = [];
    const stop = subscribeSystemPressure((status) => received.push(status.level));
    const applied = applySystemPressureEvent({
      disk_total_bytes: 100_000_000_000,
      disk_avail_bytes: 500_000_000,
      disk_used_pct: 99,
      disk_mount_path: "/",
    });
    stop();

    expect(applied?.level).toBe("critical");
    expect(applied?.low_disk_space).toBe(true);
    expect(getLatestSystemPressure()?.level).toBe("critical");
    expect(received).toEqual(["critical"]);
  });

  it("pauses phoneRpcBridge polling when /ws is connected and resumes only when disconnected", async () => {
    vi.useFakeTimers();
    let pollCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/phone/rpc/poll")) {
        pollCalls += 1;
        return new Response(JSON.stringify({ requests: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    setPhoneRpcWsConnected("https://falq.test", true);
    expect(isPhoneRpcWsConnected("https://falq.test")).toBe(true);

    const stop = startPhoneRpcBridgeForEnv({
      httpBaseUrl: "https://falq.test",
      deviceId: "dev-1",
      fetchFn: mockFetch,
      pollIntervalMs: 1_000,
      capabilityRefreshMs: 60_000,
    });

    // Only the single initial catch-up poll runs while WS is connected
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pollCalls).toBe(1);

    // When WS disconnects, fallback polling resumes
    setPhoneRpcWsConnected("https://falq.test", false);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(pollCalls).toBeGreaterThanOrEqual(4);

    // When WS reconnects, polling pauses again after one catch-up poll
    const countBeforeReconnect = pollCalls;
    setPhoneRpcWsConnected("https://falq.test", true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pollCalls).toBe(countBeforeReconnect + 1);

    stop();
  });

  it("pauses deviceSync periodic presence polling when /ws is connected", async () => {
    vi.useFakeTimers();
    let heartbeatCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/presence")) {
        heartbeatCalls += 1;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      setDeviceSyncWsConnected("https://falq.test", true);
      expect(isDeviceSyncWsConnected("https://falq.test")).toBe(true);

      const stop = startFalqDeviceSync({
        httpBaseUrl: "https://falq.test",
        deviceId: "dev-1",
        intervalMs: 1_000,
      });

      // Only the initial presence sync fires while WS is live
      await vi.advanceTimersByTimeAsync(5_000);
      expect(heartbeatCalls).toBe(1);

      // Disconnected fallback resumes periodic heartbeats
      setDeviceSyncWsConnected("https://falq.test", false);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(heartbeatCalls).toBeGreaterThanOrEqual(4);

      stop();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
