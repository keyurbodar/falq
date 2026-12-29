import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "android", select: (obj: Record<string, unknown>) => obj.android },
}));
vi.mock("../platform/globals.ts", () => ({
  platformFetch: (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args),
}));
vi.mock("../connection/backgroundActivity.ts", () => ({
  loadOrCreateDeviceId: () => "pixel-test-device",
}));

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionTarget,
  CredentialStore,
  EnvironmentRegistry,
  type ConnectionCatalogEntry,
} from "@falq/client-runtime/connection";
import { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  type FalqOsBridge,
  getAvailablePhoneCapabilities,
  handlePhoneRpcRequest,
  layerPhoneRpcBridge,
  parsePhoneRpcRequest,
  pollPhoneRpcOnce,
  registerPhoneCapabilities,
} from "./phoneRpcBridge.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFullMockFalqOs(): {
  readonly bridge: FalqOsBridge;
  readonly calls: Array<{ readonly fn: string; readonly args: readonly unknown[] }>;
} {
  const calls: Array<{ readonly fn: string; readonly args: readonly unknown[] }> = [];
  const bridge: FalqOsBridge = {
    getGrantedCapabilitiesJson: () =>
      JSON.stringify({
        overlay: true,
        accessibility: true,
        calendarRead: true,
        notifications: true,
        notificationListener: true,
        biometric: true,
        pinShortcut: true,
        defaultAssistant: false,
      }),
    isAccessibilityEnabled: () => true,
    getAccessibilityTreeJson: async () =>
      JSON.stringify([{ id: 7, text: "Send", desc: "Send button", bounds: [0, 0, 100, 48], clickable: true }]),
    tapNode: (nodeId) => {
      calls.push({ fn: "tapNode", args: [nodeId] });
      return true;
    },
    inputText: (nodeId, text) => {
      calls.push({ fn: "inputText", args: [nodeId, text] });
      return true;
    },
    scroll: (direction) => {
      calls.push({ fn: "scroll", args: [direction] });
      return true;
    },
    globalAction: (action) => {
      calls.push({ fn: "globalAction", args: [action] });
      return true;
    },
    readClipboard: () => "copied snippet",
    listCalendarEventsJson: async (hoursAhead) => {
      calls.push({ fn: "listCalendarEventsJson", args: [hoursAhead] });
      return JSON.stringify([
        { id: 1, title: "Standup", startMs: 1000, endMs: 2000, location: "", allDay: false },
        { id: 2, title: "Design Review", startMs: 3000, endMs: 4000, location: "", allDay: false },
      ]);
    },
    getRecentNotificationsJson: async () =>
      JSON.stringify([
        { id: 10, pkg: "com.chat", title: "Alice", text: "Ship it", postTime: 5000 },
      ]),
    canDrawOverlays: () => true,
    showOverlay: (modeId, label, expanded) => {
      calls.push({ fn: "showOverlay", args: [modeId, label, expanded] });
      return true;
    },
    hideOverlay: () => {
      calls.push({ fn: "hideOverlay", args: [] });
    },
    canPinShortcuts: () => true,
    pinModeShortcut: (modeId, label, subtitle) => {
      calls.push({ fn: "pinModeShortcut", args: [modeId, label, subtitle] });
      return true;
    },
  };
  return { bridge, calls };
}

describe("getAvailablePhoneCapabilities and registerPhoneCapabilities", () => {
  it("returns empty capabilities when FalqOS native module is unavailable", () => {
    expect(getAvailablePhoneCapabilities(null)).toEqual([]);
  });

  it("advertises only granted FalqOS capabilities and posts them with Bearer auth", async () => {
    const partialOs: FalqOsBridge = {
      getGrantedCapabilitiesJson: () =>
        JSON.stringify({
          overlay: false,
          accessibility: true,
          calendarRead: false,
          notifications: true,
          pinShortcut: false,
        }),
      getAccessibilityTreeJson: async () => "[]",
      tapNode: () => true,
      getRecentNotificationsJson: async () => "[]",
      showOverlay: () => true,
      pinModeShortcut: () => true,
    };

    expect(getAvailablePhoneCapabilities(partialOs)).toEqual([
      "phone_screen",
      "phone_act",
      "phone_data",
    ]);

    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      seen.push({
        url,
        auth: headers.get("Authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return jsonResponse({ ok: true });
    }) as typeof globalThis.fetch;

    const result = await registerPhoneCapabilities({
      httpBaseUrl: "https://falq.example.ts.net/",
      bearerToken: "fk_secret_123",
      deviceId: "pixel-9",
      platform: "android",
      falqOs: partialOs,
      fetchFn,
    });

    expect(result).toEqual({
      ok: true,
      status: 200,
      capabilities: ["phone_screen", "phone_act", "phone_data"],
    });
    expect(seen).toEqual([
      {
        url: "https://falq.example.ts.net/api/v1/phone/capabilities",
        auth: "Bearer fk_secret_123",
        body: {
          device_id: "pixel-9",
          platform: "android",
          capabilities: ["phone_screen", "phone_act", "phone_data"],
        },
      },
    ]);
  });
});

describe("handlePhoneRpcRequest dispatch and reply posting", () => {
  it("parses raw frames, WS envelopes, and JSON strings", () => {
    const raw = {
      request_id: "prpc-1",
      device_id: "pixel-9",
      tool: "phone_screen",
      args_json: "{}",
    };
    expect(parsePhoneRpcRequest(raw)?.request_id).toBe("prpc-1");
    expect(
      parsePhoneRpcRequest(JSON.stringify({ event: "phone_rpc_request", data: raw }))?.request_id,
    ).toBe("prpc-1");
    expect(parsePhoneRpcRequest({ event: "other_event", data: {} })).toBeNull();
  });

  it("dispatches all five phone_* tools to FalqOS and posts JSON replies", async () => {
    const { bridge, calls } = makeFullMockFalqOs();
    const replies: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      replies.push({
        url,
        auth: headers.get("Authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return jsonResponse({ ok: true });
    }) as typeof globalThis.fetch;

    const ctx = {
      httpBaseUrl: "http://192.168.1.42:4096",
      bearerToken: "tok_abc",
      deviceId: "pixel-9",
      falqOs: bridge,
      fetchFn,
    };

    // 1. phone_screen
    const rScreen = await handlePhoneRpcRequest(
      {
        event: "phone_rpc_request",
        data: {
          request_id: "req-screen",
          device_id: "pixel-9",
          tool: "phone_screen",
          args_json: "{}",
        },
      },
      ctx,
    );
    expect(rScreen.handled).toBe(true);
    expect(rScreen.posted).toBe(true);
    expect(rScreen.reply?.ok).toBe(true);
    expect(JSON.parse(rScreen.reply!.result_json)).toMatchObject({
      ok: true,
      tool: "phone_screen",
      node_count: 1,
    });

    // 2. phone_act (tap_node, type, swipe, back)
    await handlePhoneRpcRequest(
      {
        request_id: "req-tap",
        device_id: "pixel-9",
        tool: "phone_act",
        args_json: JSON.stringify({ action: "tap_node", node_id: "7" }),
      },
      ctx,
    );
    await handlePhoneRpcRequest(
      {
        request_id: "req-type",
        device_id: "pixel-9",
        tool: "phone_act",
        args_json: JSON.stringify({ action: "type", node_id: 7, text: "hello" }),
      },
      ctx,
    );
    await handlePhoneRpcRequest(
      {
        request_id: "req-swipe",
        device_id: "pixel-9",
        tool: "phone_act",
        args_json: JSON.stringify({ action: "swipe", from_y: 800, to_y: 200 }),
      },
      ctx,
    );
    await handlePhoneRpcRequest(
      {
        request_id: "req-back",
        device_id: "pixel-9",
        tool: "phone_act",
        args_json: JSON.stringify({ action: "back" }),
      },
      ctx,
    );

    // 3. phone_data (clipboard, calendar with limit, notifications)
    const rClip = await handlePhoneRpcRequest(
      {
        request_id: "req-clip",
        device_id: "pixel-9",
        tool: "phone_data",
        args_json: JSON.stringify({ kind: "clipboard" }),
      },
      ctx,
    );
    expect(JSON.parse(rClip.reply!.result_json)).toEqual({
      ok: true,
      kind: "clipboard",
      text: "copied snippet",
    });

    const rCal = await handlePhoneRpcRequest(
      {
        request_id: "req-cal",
        device_id: "pixel-9",
        tool: "phone_data",
        args_json: JSON.stringify({ kind: "calendar", limit: 1 }),
      },
      ctx,
    );
    expect(JSON.parse(rCal.reply!.result_json).items).toHaveLength(1);

    const rNotif = await handlePhoneRpcRequest(
      {
        request_id: "req-notif",
        device_id: "pixel-9",
        tool: "phone_data",
        args_json: JSON.stringify({ kind: "notifications" }),
      },
      ctx,
    );
    expect(JSON.parse(rNotif.reply!.result_json).items[0].title).toBe("Alice");

    // 4. phone_overlay (show + hide)
    const rShow = await handlePhoneRpcRequest(
      {
        request_id: "req-ov-show",
        device_id: "pixel-9",
        tool: "phone_overlay",
        args_json: JSON.stringify({
          id: "ov-1",
          visible: true,
          payload: { mode_id: "agent", label: "Falq", expanded: true },
        }),
      },
      ctx,
    );
    expect(rShow.reply?.ok).toBe(true);

    const rHide = await handlePhoneRpcRequest(
      {
        request_id: "req-ov-hide",
        device_id: "pixel-9",
        tool: "phone_overlay",
        args_json: JSON.stringify({ id: "ov-1", visible: false }),
      },
      ctx,
    );
    expect(rHide.reply?.ok).toBe(true);

    // 5. phone_pin_shortcut
    const rPin = await handlePhoneRpcRequest(
      {
        request_id: "req-pin",
        device_id: "pixel-9",
        tool: "phone_pin_shortcut",
        args_json: JSON.stringify({
          id: "sc-1",
          short_label: "Notes",
          long_label: "Daily Notes",
          route: "/mode/notes",
        }),
      },
      ctx,
    );
    expect(rPin.reply?.ok).toBe(true);

    expect(calls).toEqual([
      { fn: "tapNode", args: [7] },
      { fn: "inputText", args: [7, "hello"] },
      { fn: "scroll", args: ["down"] },
      { fn: "globalAction", args: ["back"] },
      { fn: "listCalendarEventsJson", args: [24] },
      { fn: "showOverlay", args: ["agent", "Falq", true] },
      { fn: "hideOverlay", args: [] },
      { fn: "pinModeShortcut", args: ["notes", "Notes", "Daily Notes"] },
    ]);

    expect(replies).toHaveLength(11);
    for (const r of replies) {
      expect(r.url).toBe("http://192.168.1.42:4096/api/v1/phone/rpc/reply");
      expect(r.auth).toBe("Bearer tok_abc");
      expect(r.body.ok).toBe(true);
    }
  });

  it("posts structured error reply without crashing when FalqOS is absent and skips other devices", async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      postedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ ok: true });
    }) as typeof globalThis.fetch;

    const skipped = await handlePhoneRpcRequest(
      {
        request_id: "req-other",
        device_id: "other-phone",
        tool: "phone_screen",
        args_json: "{}",
      },
      {
        httpBaseUrl: "http://127.0.0.1:4096",
        deviceId: "pixel-9",
        falqOs: null,
        fetchFn,
      },
    );
    expect(skipped.handled).toBe(false);
    expect(postedBodies).toHaveLength(0);

    const errored = await handlePhoneRpcRequest(
      {
        request_id: "req-missing-os",
        device_id: "pixel-9",
        tool: "phone_screen",
        args_json: "{}",
      },
      {
        httpBaseUrl: "http://127.0.0.1:4096",
        deviceId: "pixel-9",
        falqOs: null,
        fetchFn,
      },
    );
    expect(errored.handled).toBe(true);
    expect(errored.posted).toBe(true);
    expect(errored.reply).toEqual({
      request_id: "req-missing-os",
      device_id: "pixel-9",
      ok: false,
      result_json: "",
      error: "FalqOS native bridge is unavailable on this device.",
    });
    expect(postedBodies).toHaveLength(1);
  });
});

describe("pollPhoneRpcOnce and layerPhoneRpcBridge", () => {
  it("polls queued requests and dispatches replies with Bearer auth", async () => {
    const { bridge } = makeFullMockFalqOs();
    const seenUrls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url.includes("/api/v1/phone/rpc/poll")) {
        return jsonResponse({
          ok: true,
          requests: [
            {
              request_id: "poll-1",
              device_id: "pixel-9",
              tool: "phone_data",
              args_json: JSON.stringify({ kind: "clipboard" }),
            },
          ],
        });
      }
      if (url.endsWith("/api/v1/phone/rpc/reply")) {
        return jsonResponse({ ok: true });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof globalThis.fetch;

    const results = await pollPhoneRpcOnce({
      httpBaseUrl: "http://127.0.0.1:4096",
      bearerToken: "tok_poll",
      deviceId: "pixel-9",
      falqOs: bridge,
      fetchFn,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.requestId).toBe("poll-1");
    expect(results[0]?.posted).toBe(true);
    expect(seenUrls).toEqual([
      "http://127.0.0.1:4096/api/v1/phone/rpc/poll?device_id=pixel-9",
      "http://127.0.0.1:4096/api/v1/phone/rpc/reply",
    ]);
  });

  it("layerPhoneRpcBridge watches BearerConnectionTarget entries and tears down cleanly", async () => {
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/v1/phone/rpc/poll")) {
        return jsonResponse({ ok: true, requests: [] });
      }
      return jsonResponse({ ok: true });
    }) as typeof globalThis.fetch;

    try {
      const envId = EnvironmentId.make("env-bearer-1");
      const target = new BearerConnectionTarget({
        environmentId: envId,
        label: "Home Falq",
        connectionId: "conn-1",
      });
      const profile = new BearerConnectionProfile({
        connectionId: "conn-1",
        environmentId: envId,
        label: "Home Falq",
        httpBaseUrl: "http://192.168.1.20:4096",
        wsBaseUrl: "ws://192.168.1.20:4096",
      });
      const entry = {
        target,
        profile: Option.some(profile),
        enabled: true,
      } as unknown as ConnectionCatalogEntry;

      const entriesRef = await Effect.runPromise(
        SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
          new Map([[envId, entry]]),
        ),
      );

      const mockRegistryLayer = Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        { entries: entriesRef } as unknown as (typeof EnvironmentRegistry.EnvironmentRegistry)["Service"],
      );
      const mockCredentialLayer = Layer.succeed(
        CredentialStore.ConnectionCredentialStore,
        {
          get: () => Effect.succeed(Option.some(new BearerConnectionCredential({ token: "tok_layer" }))),
        } as unknown as (typeof CredentialStore.ConnectionCredentialStore)["Service"],
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(
              layerPhoneRpcBridge.pipe(
                Layer.provide(Layer.merge(mockRegistryLayer, mockCredentialLayer)),
              ),
            );
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 25)));
          }),
        ),
      );

      expect(requestedUrls.some((u) => u.endsWith("/api/v1/phone/capabilities"))).toBe(true);
      expect(requestedUrls.some((u) => u.includes("/api/v1/phone/rpc/poll?device_id="))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
