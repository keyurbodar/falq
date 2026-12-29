import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vitest";

import { createLiveGridBridge } from "../state/liveHolds.ts";
import { connectLiveGridToStore, resolvePluginPreferences } from "./liveExtClient.ts";
import { FalqStore } from "./store.ts";
import { decodeFalqEvent } from "./wire.ts";

describe("liveExtClient & LiveGrid WS splice wiring", () => {
  it("flows Blood live_splice WS frames through FalqStore directly into Effect AtomRegistry", () => {
    const store = new FalqStore({ now: () => 1_000 });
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
    store.applyEvent(decoded!);

    expect(bridge.readOrder(7)).toEqual(["bot-alpha"]);
    expect(bridge.readRow(7, "bot-alpha")?.payload).toEqual({ name: "AlphaBot", status: "running" });

    disconnect();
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
