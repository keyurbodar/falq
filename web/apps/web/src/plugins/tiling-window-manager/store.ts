import { create } from "zustand";

import { listPanes, parseTileNode, updateSplitRatio, type TileNode } from "./tree";

export const TILING_STORAGE_KEY = "falq:plugin:tiling-window-manager:v1";

interface PersistedTilingState {
  readonly version: 1;
  readonly layout: unknown;
  readonly activePaneId: unknown;
}

export interface TilingWindowManagerState {
  readonly layout: TileNode | null;
  readonly activePaneId: string | null;
  readonly setLayout: (layout: TileNode | null, activePaneId: string | null) => void;
  readonly resizeSplit: (splitId: string, ratio: number) => void;
  readonly resetLayout: () => void;
}

let nextId = 0;

export function createTilingId(prefix: "pane" | "split"): string {
  nextId += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${nextId}`;
}

interface InitialTilingState {
  readonly layout: TileNode | null;
  readonly activePaneId: string | null;
}

export function readPersistedTilingState(raw: string | null): InitialTilingState {
  if (raw === null) return { layout: null, activePaneId: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return { layout: null, activePaneId: null };
    }
    const record = parsed as Partial<PersistedTilingState>;
    if (record.version !== 1) return { layout: null, activePaneId: null };
    const layout = parseTileNode(record.layout);
    if (layout === null) return { layout: null, activePaneId: null };
    const panes = listPanes(layout);
    const firstPane = panes[0];
    if (firstPane === undefined) return { layout: null, activePaneId: null };
    const requestedActive = typeof record.activePaneId === "string" ? record.activePaneId : null;
    const activePaneId =
      requestedActive !== null && panes.some((pane) => pane.id === requestedActive)
        ? requestedActive
        : firstPane.id;
    return { layout, activePaneId };
  } catch {
    return { layout: null, activePaneId: null };
  }
}

function readInitialState(): InitialTilingState {
  if (typeof window === "undefined") return { layout: null, activePaneId: null };
  try {
    return readPersistedTilingState(window.localStorage.getItem(TILING_STORAGE_KEY));
  } catch {
    return { layout: null, activePaneId: null };
  }
}

function persistState(layout: TileNode | null, activePaneId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (layout === null) {
      window.localStorage.removeItem(TILING_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(
      TILING_STORAGE_KEY,
      JSON.stringify({ version: 1, layout, activePaneId } satisfies PersistedTilingState),
    );
  } catch {
    // Storage may be unavailable (private mode, quota); the tiling session still works in memory.
  }
}

export const useTilingWindowManagerStore = create<TilingWindowManagerState>((set, get) => ({
  ...readInitialState(),
  setLayout: (layout, activePaneId) => {
    persistState(layout, activePaneId);
    set({ layout, activePaneId });
  },
  resizeSplit: (splitId, ratio) => {
    const layout = get().layout;
    if (layout === null) return;
    const nextLayout = updateSplitRatio(layout, splitId, ratio);
    if (nextLayout === layout) return;
    const activePaneId = get().activePaneId;
    persistState(nextLayout, activePaneId);
    set({ layout: nextLayout });
  },
  resetLayout: () => {
    persistState(null, null);
    set({ layout: null, activePaneId: null });
  },
}));
