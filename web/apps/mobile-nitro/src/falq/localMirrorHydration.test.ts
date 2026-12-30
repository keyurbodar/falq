import { createLiveGridBridge } from "@falq/client-runtime/state/liveHolds";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vitest";

vi.mock("app-falqcore", () => ({
  getFalqCoreNative: () => null,
  diffWithBlood: () => null,
  highlightWithBlood: () => null,
  renderVtWithBlood: () => null,
  liveHashScopeWithBlood: () => null,
  livePluginTableIdWithBlood: () => null,
  liveReplicaApplyWithBlood: () => null,
  livePackSpliceWithBlood: () => null,
  liveUnpackSpliceWithBlood: () => null,
  mirrorApplyCommitWithBlood: () => null,
  mirrorListRowsWithBlood: () => null,
}));

import {
  hydrateLiveViewFromLocalMirror,
  type LocalMirrorBindings,
  persistLiveSpliceToLocalMirror,
} from "./localMirrorHydration.ts";

describe("Android LocalMirror 0ms cold-boot hydration & splice persistence", () => {
  it("hydrates LiveGridBridge from on-device Blood LocalMirror rows in 0ms and persists incoming splices", () => {
    const registry = AtomRegistry.make();
    const bridge = createLiveGridBridge(registry);
    const persisted: string[] = [];

    const mockBindings: LocalMirrorBindings = {
      listRows: (_dbPath, tableId, scope) => {
        if (tableId === 1 && scope === "/work/app") {
          return JSON.stringify([
            { row_id: "thr-1", sort_key: 200, payload_json: JSON.stringify({ title: "Offline Thread 1" }), version: 2 },
            { row_id: "thr-2", sort_key: 100, payload_json: JSON.stringify({ title: "Offline Thread 2" }), version: 1 },
          ]);
        }
        return "[]";
      },
      applyCommit: (_dbPath, commitJson) => {
        persisted.push(commitJson);
        return JSON.stringify({ outcome: "applied", cursor: { epoch: 1, seq: 3 } });
      },
    };

    const count = hydrateLiveViewFromLocalMirror(bridge, 1, 1, "/work/app", "test.db", mockBindings);
    expect(count).toBe(2);
    expect(bridge.readRowsSnapshot(1).map((r) => (r.payload as { title: string }).title)).toEqual([
      "Offline Thread 1",
      "Offline Thread 2",
    ]);

    const ok = persistLiveSpliceToLocalMirror(
      {
        view_id: 1,
        epoch: 1,
        seq: 3,
        op: "insert",
        row_id: "thr-3",
        index: 0,
        old_index: -1,
        payload_json: JSON.stringify({ title: "Live Splice Thread" }),
        total_rows: 3,
      },
      1,
      "/work/app",
      "test.db",
      mockBindings,
    );
    expect(ok).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toContain('"row_id":"thr-3"');
  });
});
