import { describe, expect, it } from "vite-plus/test";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  clampTileRatio,
  createTilePane,
  findPane,
  findPaneByThread,
  listPanes,
  parseTileNode,
  reconcileLayout,
  removePaneFromTree,
  replacePaneThread,
  resolveDropEdge,
  splitPane,
  updateSplitRatio,
  type TileNode,
} from "./tree";
import { readPersistedTilingState, TILING_STORAGE_KEY } from "./store";

const FIRST_THREAD = { environmentId: "env-1", threadId: "thread-1" } as ScopedThreadRef;
const SECOND_THREAD = { environmentId: "env-1", threadId: "thread-2" } as ScopedThreadRef;
const THIRD_THREAD = { environmentId: "env-1", threadId: "thread-3" } as ScopedThreadRef;

function pane(id: string, thread: ScopedThreadRef) {
  return createTilePane(id, thread);
}

describe("tiling tree", () => {
  it("splits a pane on each edge, putting the new pane on the dropped side", () => {
    const first = pane("first", FIRST_THREAD);
    const left = splitPane(first, first.id, "left", pane("second", SECOND_THREAD), "split-left");
    expect(left).toMatchObject({
      kind: "split",
      id: "split-left",
      direction: "row",
      ratio: 0.5,
      first: { id: "second" },
      second: { id: "first" },
    });

    const right = splitPane(first, first.id, "right", pane("second", SECOND_THREAD), "split-right");
    expect(right).toMatchObject({
      direction: "row",
      first: { id: "first" },
      second: { id: "second" },
    });

    const top = splitPane(first, first.id, "top", pane("second", SECOND_THREAD), "split-top");
    expect(top).toMatchObject({
      direction: "column",
      first: { id: "second" },
      second: { id: "first" },
    });

    const bottom = splitPane(
      first,
      first.id,
      "bottom",
      pane("second", SECOND_THREAD),
      "split-bottom",
    );
    expect(bottom).toMatchObject({
      direction: "column",
      first: { id: "first" },
      second: { id: "second" },
    });
  });

  it("splits nested panes without moving their siblings", () => {
    const first = pane("first", FIRST_THREAD);
    const second = pane("second", SECOND_THREAD);
    const root: TileNode = {
      kind: "split",
      id: "outer",
      direction: "row",
      ratio: 0.5,
      first,
      second,
    };
    const nested = splitPane(root, "second", "bottom", pane("third", THIRD_THREAD), "inner");
    expect(listPanes(nested).map((entry) => entry.id)).toEqual(["first", "second", "third"]);
    expect(nested).toMatchObject({
      id: "outer",
      first: { id: "first" },
      second: {
        id: "inner",
        direction: "column",
        first: { id: "second" },
        second: { id: "third" },
      },
    });
    expect(findPane(nested, "third")?.thread).toEqual(THIRD_THREAD);
    expect(findPaneByThread(nested, SECOND_THREAD)?.id).toBe("second");
  });

  it("removes panes and collapses the split left behind", () => {
    const tree: TileNode = {
      kind: "split",
      id: "outer",
      direction: "row",
      ratio: 0.5,
      first: pane("first", FIRST_THREAD),
      second: pane("second", SECOND_THREAD),
    };
    expect(removePaneFromTree(tree, "missing")).toEqual({ tree, removed: null });
    expect(removePaneFromTree(tree, "first")).toMatchObject({
      tree: { kind: "pane", id: "second" },
      removed: { id: "first" },
    });
    expect(removePaneFromTree(pane("first", FIRST_THREAD), "first").tree).toBeNull();
  });

  it("clamps split ratios and updates nested splits", () => {
    expect(clampTileRatio(Number.NaN)).toBe(0.5);
    expect(clampTileRatio(0)).toBe(0.15);
    expect(clampTileRatio(2)).toBe(0.85);
    const tree: TileNode = {
      kind: "split",
      id: "outer",
      direction: "row",
      ratio: 0.5,
      first: pane("first", FIRST_THREAD),
      second: {
        kind: "split",
        id: "inner",
        direction: "column",
        ratio: 0.5,
        first: pane("second", SECOND_THREAD),
        second: pane("third", THIRD_THREAD),
      },
    };
    const next = updateSplitRatio(tree, "inner", 0.7);
    expect(next).toMatchObject({ id: "outer", ratio: 0.5, second: { id: "inner", ratio: 0.7 } });
    expect(updateSplitRatio(tree, "missing", 0.7)).toBe(tree);
    expect(replacePaneThread(tree, "second", FIRST_THREAD)).toMatchObject({
      second: { first: { thread: FIRST_THREAD } },
    });
  });

  it("reconciles the routed thread into the active pane", () => {
    const tree: TileNode = {
      kind: "split",
      id: "split",
      direction: "row",
      ratio: 0.5,
      first: pane("first", FIRST_THREAD),
      second: pane("second", SECOND_THREAD),
    };
    expect(reconcileLayout(tree, "second", FIRST_THREAD)).toEqual({
      tree,
      activePaneId: "first",
      changed: true,
    });
    expect(reconcileLayout(tree, "first", FIRST_THREAD)).toEqual({
      tree,
      activePaneId: "first",
      changed: false,
    });
    const adopted = reconcileLayout(tree, "second", THIRD_THREAD);
    expect(adopted.activePaneId).toBe("second");
    expect(adopted.changed).toBe(true);
    expect(findPane(adopted.tree, "second")?.thread).toEqual(THIRD_THREAD);
  });

  it("resolves drop edges only inside the threshold", () => {
    const rect = { left: 0, top: 0, width: 400, height: 300 };
    expect(resolveDropEdge(rect, { x: 20, y: 150 })).toBe("left");
    expect(resolveDropEdge(rect, { x: 380, y: 150 })).toBe("right");
    expect(resolveDropEdge(rect, { x: 200, y: 20 })).toBe("top");
    expect(resolveDropEdge(rect, { x: 200, y: 280 })).toBe("bottom");
    expect(resolveDropEdge(rect, { x: 200, y: 150 })).toBeNull();
    expect(resolveDropEdge({ ...rect, width: 0 }, { x: 0, y: 0 })).toBeNull();
  });

  it("drops malformed persisted layouts and clamps valid ones", () => {
    const valid = {
      kind: "split",
      id: "split",
      direction: "row",
      ratio: 3,
      first: { kind: "pane", id: "first", thread: FIRST_THREAD },
      second: { kind: "pane", id: "second", thread: SECOND_THREAD },
    };
    expect(parseTileNode(valid)).toMatchObject({ ratio: 0.85 });
    expect(parseTileNode({ ...valid, direction: "diagonal" })).toBeNull();
    expect(parseTileNode({ ...valid, first: { kind: "pane", id: "bad", thread: {} } })).toBeNull();
    expect(parseTileNode({ kind: "pane", id: "p", thread: FIRST_THREAD })).toMatchObject({
      id: "p",
    });
  });

  it("reads persisted layouts and falls back to the first pane for a stale active id", () => {
    const layout = pane("first", FIRST_THREAD);
    const raw = JSON.stringify({ version: 1, layout, activePaneId: "gone" });
    expect(readPersistedTilingState(raw)).toEqual({ layout, activePaneId: "first" });
    expect(readPersistedTilingState(null)).toEqual({ layout: null, activePaneId: null });
    expect(readPersistedTilingState("not json")).toEqual({ layout: null, activePaneId: null });
    expect(readPersistedTilingState(JSON.stringify({ version: 2, layout }))).toEqual({
      layout: null,
      activePaneId: null,
    });
    expect(
      readPersistedTilingState(JSON.stringify({ version: 1, layout: { kind: "nope" } })),
    ).toEqual({
      layout: null,
      activePaneId: null,
    });
    expect(TILING_STORAGE_KEY).toBe("falq:plugin:tiling-window-manager:v1");
  });
});
