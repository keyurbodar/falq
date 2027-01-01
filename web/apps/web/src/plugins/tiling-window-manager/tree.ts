import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/** A horizontal split lays panes out left/right; a vertical split stacks them top/bottom. */
export type TileSplitDirection = "row" | "column";

/** Which edge of a pane a dragged thread was dropped on. */
export type TileDropEdge = "left" | "right" | "top" | "bottom";

export interface TilePane {
  readonly kind: "pane";
  readonly id: string;
  readonly thread: ScopedThreadRef;
}

export interface TileSplit {
  readonly kind: "split";
  readonly id: string;
  readonly direction: TileSplitDirection;
  /** Share of the container given to `first`, clamped to [0.15, 0.85]. */
  readonly ratio: number;
  readonly first: TileNode;
  readonly second: TileNode;
}

export type TileNode = TilePane | TileSplit;

export interface TileRemovalResult {
  readonly tree: TileNode | null;
  readonly removed: TilePane | null;
}

export function threadRefEquals(left: ScopedThreadRef, right: ScopedThreadRef): boolean {
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

export function clampTileRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(0.85, Math.max(0.15, ratio));
}

export function createTilePane(id: string, thread: ScopedThreadRef): TilePane {
  return { kind: "pane", id, thread };
}

export function listPanes(node: TileNode): TilePane[] {
  if (node.kind === "pane") return [node];
  return [...listPanes(node.first), ...listPanes(node.second)];
}

export function findPane(node: TileNode, paneId: string): TilePane | null {
  if (node.kind === "pane") return node.id === paneId ? node : null;
  return findPane(node.first, paneId) ?? findPane(node.second, paneId);
}

export function findPaneByThread(node: TileNode, thread: ScopedThreadRef): TilePane | null {
  if (node.kind === "pane") return threadRefEquals(node.thread, thread) ? node : null;
  return findPaneByThread(node.first, thread) ?? findPaneByThread(node.second, thread);
}

export function replacePaneThread(
  node: TileNode,
  paneId: string,
  thread: ScopedThreadRef,
): TileNode {
  if (node.kind === "pane") {
    if (node.id !== paneId || threadRefEquals(node.thread, thread)) return node;
    return { ...node, thread };
  }
  const nextFirst = replacePaneThread(node.first, paneId, thread);
  const nextSecond =
    nextFirst === node.first ? replacePaneThread(node.second, paneId, thread) : node.second;
  if (nextFirst === node.first && nextSecond === node.second) return node;
  return { ...node, first: nextFirst, second: nextSecond };
}

export function splitPane(
  node: TileNode,
  paneId: string,
  edge: TileDropEdge,
  newPane: TilePane,
  splitId: string,
): TileNode {
  if (node.kind === "pane") {
    if (node.id !== paneId) return node;
    const isRow = edge === "left" || edge === "right";
    const newPaneFirst = edge === "left" || edge === "top";
    const split: TileSplit = {
      kind: "split",
      id: splitId,
      direction: isRow ? "row" : "column",
      ratio: 0.5,
      first: newPaneFirst ? newPane : node,
      second: newPaneFirst ? node : newPane,
    };
    return split;
  }
  const nextFirst = splitPane(node.first, paneId, edge, newPane, splitId);
  if (nextFirst !== node.first) return { ...node, first: nextFirst };
  const nextSecond = splitPane(node.second, paneId, edge, newPane, splitId);
  if (nextSecond !== node.second) return { ...node, second: nextSecond };
  return node;
}

export function removePaneFromTree(node: TileNode, paneId: string): TileRemovalResult {
  if (node.kind === "pane") {
    return node.id === paneId ? { tree: null, removed: node } : { tree: node, removed: null };
  }
  const fromFirst = removePaneFromTree(node.first, paneId);
  if (fromFirst.removed !== null) {
    return {
      tree: fromFirst.tree === null ? node.second : { ...node, first: fromFirst.tree },
      removed: fromFirst.removed,
    };
  }
  const fromSecond = removePaneFromTree(node.second, paneId);
  if (fromSecond.removed !== null) {
    return {
      tree: fromSecond.tree === null ? node.first : { ...node, second: fromSecond.tree },
      removed: fromSecond.removed,
    };
  }
  return { tree: node, removed: null };
}

export function updateSplitRatio(node: TileNode, splitId: string, ratio: number): TileNode {
  if (node.kind === "pane") return node;
  if (node.id === splitId) {
    const clamped = clampTileRatio(ratio);
    return clamped === node.ratio ? node : { ...node, ratio: clamped };
  }
  const nextFirst = updateSplitRatio(node.first, splitId, ratio);
  if (nextFirst !== node.first) return { ...node, first: nextFirst };
  const nextSecond = updateSplitRatio(node.second, splitId, ratio);
  if (nextSecond !== node.second) return { ...node, second: nextSecond };
  return node;
}

export interface ReconciledLayout {
  readonly tree: TileNode;
  readonly activePaneId: string;
  readonly changed: boolean;
}

/**
 * Keeps the active pane in sync with the route thread. When the route names a thread that is not
 * tiled yet, the active pane adopts it instead of adding a surprise pane.
 */
export function reconcileLayout(
  tree: TileNode,
  activePaneId: string | null,
  routeThread: ScopedThreadRef,
): ReconciledLayout {
  const existing = findPaneByThread(tree, routeThread);
  if (existing !== null) {
    return {
      tree,
      activePaneId: existing.id,
      changed: existing.id !== activePaneId,
    };
  }
  const panes = listPanes(tree);
  const target = (activePaneId === null ? null : findPane(tree, activePaneId)) ?? panes[0];
  if (target === undefined) {
    const fallback = createTilePane("pane-current", routeThread);
    return { tree: fallback, activePaneId: fallback.id, changed: true };
  }
  const nextTree = replacePaneThread(tree, target.id, routeThread);
  return { tree: nextTree, activePaneId: target.id, changed: true };
}

/** Chooses which edge of a pane's bounds a pointer is closest to, or null when in the center. */
export function resolveDropEdge(
  rect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  },
  point: { readonly x: number; readonly y: number },
  threshold = 0.22,
): TileDropEdge | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const distances: ReadonlyArray<{ readonly edge: TileDropEdge; readonly distance: number }> = [
    { edge: "left", distance: (point.x - rect.left) / rect.width },
    { edge: "right", distance: (rect.left + rect.width - point.x) / rect.width },
    { edge: "top", distance: (point.y - rect.top) / rect.height },
    { edge: "bottom", distance: (rect.top + rect.height - point.y) / rect.height },
  ];
  let closest: { edge: TileDropEdge; distance: number } | null = null;
  for (const candidate of distances) {
    if (candidate.distance > threshold) continue;
    if (closest === null || candidate.distance < closest.distance) closest = candidate;
  }
  return closest?.edge ?? null;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseThreadRef(value: unknown): ScopedThreadRef | null {
  if (!isRecord(value)) return null;
  const { environmentId, threadId } = value;
  if (typeof environmentId !== "string" || environmentId.length === 0) return null;
  if (typeof threadId !== "string" || threadId.length === 0) return null;
  return { environmentId, threadId } as ScopedThreadRef;
}

/** Validates persisted JSON, returning null for malformed layouts instead of crashing the app. */
export function parseTileNode(value: unknown, depth = 0): TileNode | null {
  if (depth > 64 || !isRecord(value)) return null;
  if (value.kind === "pane") {
    if (typeof value.id !== "string" || value.id.length === 0) return null;
    const thread = parseThreadRef(value.thread);
    if (thread === null) return null;
    return createTilePane(value.id, thread);
  }
  if (value.kind === "split") {
    if (typeof value.id !== "string" || value.id.length === 0) return null;
    if (value.direction !== "row" && value.direction !== "column") return null;
    if (typeof value.ratio !== "number") return null;
    const first = parseTileNode(value.first, depth + 1);
    const second = parseTileNode(value.second, depth + 1);
    if (first === null || second === null) return null;
    return {
      kind: "split",
      id: value.id,
      direction: value.direction,
      ratio: clampTileRatio(value.ratio),
      first,
      second,
    };
  }
  return null;
}
