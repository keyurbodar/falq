import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createLiveGridBridge } from "../state/liveHolds.ts";
import { FALQ_ROUTE_COUNT, isKnownFalqRoute } from "./generated/routes.generated.ts";
import {
  connectLiveGridToStore,
  createLiveExtClient,
  decodePackedLiveSplice,
  encodePackedLiveSplice,
  encodePackedWsFrame,
  resolvePluginPreferences,
} from "./liveExtClient.ts";
import { falqDescriptor } from "./mapping.ts";
import { FalqWsTransport } from "./socket.ts";
import { FalqStore } from "./store.ts";
import { socketRecorder } from "./falqTestServer.ts";
import { decodeFalqEvent } from "./wire.ts";

describe("liveExtClient & LiveGrid WS splice wiring", () => {
  it("flows Blood live_splice WS frames through FalqStore directly into Effect AtomRegistry", () => {
    const descriptor = falqDescriptor("http://127.0.0.1:4243", {
      status: "ok",
      engine: "blood",
      version: "0.1.0",
    });
    const store = new FalqStore(descriptor, () => 1_000);
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry);
    const disconnect = connectLiveGridToStore(store, bridge);

    const decoded = decodeFalqEvent("live_splice", {
      view_id: 7,
      epoch: 1,
      seq: 1,
      op: "insert",
      row_id: "bot-alpha",
      index: 0,
      old_index: -1,
      payload_json: JSON.stringify({ name: "AlphaBot", status: "running" }),
      total_rows: 1,
    });
    expect(decoded).not.toBeNull();
    store.applyEvent(decoded!, { epoch: "1", offset: 1 });

    expect(bridge.readOrder(7)).toEqual(["bot-alpha"]);
    expect(bridge.readRow(7, "bot-alpha")?.payload).toEqual({ name: "AlphaBot", status: "running" });

    disconnect();
  });

  it("verifies every LiveGrid, Durable v2, and Plugin OS route against generated OpenAPI contracts", () => {
    expect(FALQ_ROUTE_COUNT).toBeGreaterThanOrEqual(250);
    const expectedRoutes: ReadonlyArray<readonly [string, string]> = [
      ["GET", "/api/v1/live/stats"],
      ["POST", "/api/v1/live/views"],
      ["DELETE", "/api/v1/live/views/{id}"],
      ["GET", "/api/v1/live/catchup"],
      ["POST", "/api/v1/durable/tasks"],
      ["GET", "/api/v1/durable/tasks"],
      ["POST", "/api/v1/durable/tasks/tick"],
      ["POST", "/api/v1/durable/tasks/{id}/signal"],
      ["GET", "/api/v1/ext/modules"],
      ["POST", "/api/v1/ext/modules/{id}/toggle"],
      ["GET", "/api/v1/ext/plugins/host/health"],
      ["POST", "/api/v1/ext/plugins/{id}/schema"],
      ["GET", "/api/v1/ext/plugins/{id}/tables/{table}"],
      ["POST", "/api/v1/ext/plugins/{id}/tables/{table}/rows"],
      ["DELETE", "/api/v1/ext/plugins/{id}/tables/{table}/rows/{row_id}"],
      ["GET", "/api/v1/ext/plugins/{id}/preferences"],
      ["PATCH", "/api/v1/ext/plugins/{id}/preferences"],
      ["POST", "/api/v1/ext/plugins/{id}/hot-reload"],
      ["POST", "/api/v1/ext/plugins/{id}/action/{action}"],
      ["POST", "/api/v1/ext/codemode/lua"],
      ["GET", "/api/v1/ext/sources"],
      ["POST", "/api/v1/ext/sources/install"],
      ["POST", "/api/v1/ext/sources/{id}/update"],
      ["GET", "/api/v1/ext/sources/{id}/docs"],
    ];
    for (const [method, routePath] of expectedRoutes) {
      expect(isKnownFalqRoute(method, routePath)).toBe(true);
    }
  });

  it("resolves declarative plugin preferences with schema defaults and persisted overrides", () => {
    const resolved = resolvePluginPreferences(
      [
        {
          key: "poll_ms",
          label: "Poll Interval",
          kind: "number",
          description: "Milliseconds",
          default_json: "5000",
          options: [],
        },
        {
          key: "auto_start",
          label: "Auto Start",
          kind: "boolean",
          description: "",
          default_json: "true",
          options: [],
        },
      ],
      [{ pref_key: "poll_ms", value_json: "2500", updated_at_ms: 100 }],
    );

    expect(resolved).toEqual([
      {
        key: "poll_ms",
        label: "Poll Interval",
        kind: "number",
        description: "Milliseconds",
        options: [],
        value: 2500,
        isDefault: false,
      },
      {
        key: "auto_start",
        label: "Auto Start",
        kind: "boolean",
        description: "",
        options: [],
        value: true,
        isDefault: true,
      },
    ]);
  });

  it("streams binary ?encoding=pack live_splice frames through FalqWsTransport into LiveGridBridge", async () => {
    const descriptor = falqDescriptor("http://127.0.0.1:4243", {
      status: "ok",
      engine: "blood",
      version: "0.1.0",
    });
    const store = new FalqStore(descriptor, () => 1_000);
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry);
    const disconnect = connectLiveGridToStore(store, bridge);

    const { sockets, webSocket } = socketRecorder();
    const ws = new FalqWsTransport({
      url: "ws://127.0.0.1:4243/ws",
      encoding: "pack",
      webSocket,
    });
    const sock = sockets[0]!;
    expect(sock.url).toBe("ws://127.0.0.1:4243/ws?encoding=pack");
    sock.accept();
    const sub = ws.subscribe("app:events", {
      onEvent: (evt, cursor) => store.applyEvent(evt, cursor),
      onReset: () => undefined,
      onSynchronized: () => undefined,
    });
    sock.json({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    await sub;

    const splice = {
      view_id: 9,
      epoch: 2,
      seq: 1,
      op: "insert" as const,
      row_id: "bot-packed",
      index: 0,
      old_index: -1,
      payload_json: JSON.stringify({ name: "PackedBot", mode: "binary" }),
      total_rows: 1,
    };
    expect(decodePackedLiveSplice(encodePackedLiveSplice(splice))).toEqual(splice);
    sock.receive(
      encodePackedWsFrame({
        channel: "app:events",
        epoch: "2",
        offset: 1,
        event: "live_splice",
        splice,
      }).buffer,
    );

    expect(bridge.readOrder(9)).toEqual(["bot-packed"]);
    expect(bridge.readRow(9, "bot-packed")?.payload).toEqual({
      name: "PackedBot",
      mode: "binary",
    });

    disconnect();
    ws.close();
  });

  it("routes createLiveExtClient requests through OpenAPI-generated callRoute with encoded params", async () => {
    const seen: Array<{ readonly method: string; readonly url: string; readonly body: string | undefined }> = [];
    const client = createLiveExtClient({
      baseUrl: "http://127.0.0.1:4243/",
      authHeader: () => "Bearer tok",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({
          method: init?.method ?? "GET",
          url: String(url),
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    await client.liveCatchup(3, 42);
    await client.invokePluginAction("acme/plug", "run step", { n: 1 });
    await client.unregisterLiveView(7);

    expect(seen).toEqual([
      { method: "GET", url: "http://127.0.0.1:4243/api/v1/live/catchup?epoch=3&seq=42", body: undefined },
      {
        method: "POST",
        url: "http://127.0.0.1:4243/api/v1/ext/plugins/acme%2Fplug/action/run%20step",
        body: JSON.stringify({ args: { n: 1 } }),
      },
      { method: "DELETE", url: "http://127.0.0.1:4243/api/v1/live/views/7", body: undefined },
    ]);
  });
});
