import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createLiveGridBridge } from "../state/liveHolds.ts";
import { FALQ_ROUTE_COUNT, isKnownFalqRoute } from "./generated/routes.generated.ts";
import { connectLiveGridToStore, resolvePluginPreferences } from "./liveExtClient.ts";
import { falqDescriptor } from "./mapping.ts";
import { FalqStore } from "./store.ts";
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
});
