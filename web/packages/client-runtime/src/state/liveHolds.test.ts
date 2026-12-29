import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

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
    expect([...bridge.sweepLinger()].sort((a, b) => a - b)).toEqual([10, 30]);
  });

  it("handles server-restart epoch bumps cleanly without dropping seq=1 updates and ignores stale epochs", () => {
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry);
    bridge.seedView(
      42,
      [{ row_id: "r1", payload_json: '{"title":"Old"}', version: 20 }],
      1,
    );

    // Server restarts with epoch=2 and seq=1 (< old seq=20): MUST reset and accept!
    bridge.applySplice({
      view_id: 42,
      epoch: 2,
      seq: 1,
      op: "insert",
      row_id: "r1",
      index: 0,
      old_index: -1,
      payload_json: '{"title":"AfterRestart"}',
      total_rows: 1,
    });
    expect(bridge.readRow(42, "r1")?.payload).toEqual({ title: "AfterRestart" });
    expect(bridge.readRow(42, "r1")?.epoch).toBe(2);
    expect(bridge.readRow(42, "r1")?.seq).toBe(1);

    // Delayed frame from old epoch=1 with higher seq=99 MUST be ignored!
    bridge.applySplice({
      view_id: 42,
      epoch: 1,
      seq: 99,
      op: "update",
      row_id: "r1",
      index: 0,
      old_index: 0,
      payload_json: '{"title":"StaleGhost"}',
      total_rows: 1,
    });
    expect(bridge.readRow(42, "r1")?.payload).toEqual({ title: "AfterRestart" });
    expect(bridge.stats().noopSkips).toBeGreaterThanOrEqual(1);
  });

  it("delivers view-scoped and row-scoped notifications on in-place update without global fan-out", () => {
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry);
    bridge.seedView(1, [
      { row_id: "r1", payload_json: '{"title":"One"}', version: 1 },
      { row_id: "r2", payload_json: '{"title":"Two"}', version: 1 },
    ], 1);
    bridge.seedView(2, [{ row_id: "other", payload_json: '{"title":"Other"}', version: 1 }], 1);

    let view1Calls = 0;
    let view2Calls = 0;
    let r1Calls = 0;
    let r2Calls = 0;
    bridge.subscribeView(1, () => { view1Calls += 1; });
    bridge.subscribeView(2, () => { view2Calls += 1; });
    bridge.subscribeRow(1, "r1", () => { r1Calls += 1; });
    bridge.subscribeRow(1, "r2", () => { r2Calls += 1; });

    const snapBefore = bridge.readRowsSnapshot(1);
    bridge.applySplice({
      view_id: 1,
      epoch: 1,
      seq: 2,
      op: "update",
      row_id: "r2",
      index: 1,
      old_index: 1,
      payload_json: '{"title":"Two UPDATED"}',
      total_rows: 2,
    });
    const snapAfter = bridge.readRowsSnapshot(1);

    // Snapshot identity MUST change on in-place update so useSyncExternalStore NEVER drops updates!
    expect(snapAfter).not.toBe(snapBefore);
    expect(snapAfter[1]?.payload).toEqual({ title: "Two UPDATED" });
    // Strict view-scoped & row-scoped isolation: ZERO fan-out to view 2 or sibling row r1!
    expect(view1Calls).toBe(1);
    expect(view2Calls).toBe(0);
    expect(r2Calls).toBe(1);
    expect(r1Calls).toBe(0);
  });
});
