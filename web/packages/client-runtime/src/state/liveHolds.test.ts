import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vitest";

import { createLiveGridBridge } from "./liveHolds.ts";

describe("Falq LiveGrid AtomRegistry bridge (counted-work & render budgets)", () => {
  it("mutates ONLY the updated row atom (0 orderAtom writes, 0 sibling notifications)", () => {
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry);
    bridge.seedView(1, [
      { row_id: "r1", payload_json: '{"title":"One"}', version: 1 },
      { row_id: "r2", payload_json: '{"title":"Two"}', version: 1 },
      { row_id: "r3", payload_json: '{"title":"Three"}', version: 1 },
    ]);

    let orderRenders = 0;
    let r1Renders = 0;
    let r2Renders = 0;
    registry.subscribe(bridge.orderAtom(1), () => {
      orderRenders += 1;
    });
    registry.subscribe(bridge.rowAtom(1, "r1"), () => {
      r1Renders += 1;
    });
    registry.subscribe(bridge.rowAtom(1, "r2"), () => {
      r2Renders += 1;
    });

    const beforeOrderWrites = bridge.stats().orderAtomWrites;
    // Apply 20 in-place updates strictly to r2
    for (let seq = 2; seq <= 21; seq += 1) {
      bridge.applySplice({
        view_id: 1,
        epoch: 1,
        seq,
        op: "update",
        row_id: "r2",
        index: 1,
        old_index: 1,
        payload_json: JSON.stringify({ title: `Two v${seq}` }),
        total_rows: 3,
      });
    }

    // Counted-work budget: ZERO list re-renders, ZERO sibling re-renders!
    expect(orderRenders).toBe(0);
    expect(r1Renders).toBe(0);
    expect(r2Renders).toBe(20);
    expect(bridge.stats().orderAtomWrites).toBe(beforeOrderWrites);
    expect(bridge.readRow(1, "r2")?.payload).toEqual({ title: "Two v21" });
  });

  it("enforces bounded LRU linger cache, preHold, sweepLinger, and unused-read detection", () => {
    let clock = 1_000;
    const evicted: number[] = [];
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry, {
      maxLingerViews: 2,
      now: () => clock,
      onEvictView: (id) => evicted.push(id),
    });

    const rel1 = bridge.acquireHold(10, 5_000);
    clock += 10;
    bridge.preHold(20, 5_000);
    clock += 10;
    bridge.preHold(30, 5_000);
    clock += 10;
    // Release view 10 -> 3 lingering views > maxLingerViews(2) -> oldest (20) evicted!
    rel1();
    expect(evicted).toEqual([20]);

    // Apply splice to view 30 without reading it -> flagged by unusedViews()!
    bridge.applySplice({
      view_id: 30,
      epoch: 1,
      seq: 1,
      op: "insert",
      row_id: "x",
      index: 0,
      old_index: -1,
      payload_json: '{"ok":true}',
      total_rows: 1,
    });
    expect(bridge.unusedViews()).toEqual([30]);
    expect(bridge.readOrder(30)).toEqual(["x"]);
    expect(bridge.unusedViews()).toEqual([]);

    // Advance clock past linger TTL -> sweep evicts remaining unheld views
    clock += 10_000;
    expect(bridge.sweepLinger().sort()).toEqual([10, 30]);
  });
});
