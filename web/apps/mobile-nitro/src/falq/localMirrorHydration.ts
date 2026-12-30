import {
  DEFAULT_LOCAL_MIRROR_DB,
  hydrateLiveViewFromLocalMirror as hydrateKernel,
  type LocalMirrorBindings,
  type LocalMirrorRow,
  persistLiveSpliceToLocalMirror as persistKernel,
  resolveLocalMirrorDbPath,
} from "@falq/client-runtime/plugins";
import type { LiveGridBridge, LiveRowSplice } from "@falq/client-runtime/state/liveHolds";
import * as FalqCore from "app-falqcore";

export { DEFAULT_LOCAL_MIRROR_DB, resolveLocalMirrorDbPath, type LocalMirrorBindings, type LocalMirrorRow };

const DEFAULT_BINDINGS: LocalMirrorBindings = {
  applyCommit: (dbPath, commitJson) =>
    typeof FalqCore.mirrorApplyCommitWithBlood === "function"
      ? FalqCore.mirrorApplyCommitWithBlood(resolveLocalMirrorDbPath(dbPath), commitJson)
      : null,
  listRows: (dbPath, tableId, scope) =>
    typeof FalqCore.mirrorListRowsWithBlood === "function"
      ? FalqCore.mirrorListRowsWithBlood(resolveLocalMirrorDbPath(dbPath), tableId, scope)
      : null,
};

export function hydrateLiveViewFromLocalMirror(
  bridge: LiveGridBridge,
  viewId: number,
  tableId: number,
  scope: string,
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
  bindings: LocalMirrorBindings = DEFAULT_BINDINGS,
): number {
  return hydrateKernel(bridge, viewId, tableId, scope, dbPath, bindings);
}

export function persistLiveSpliceToLocalMirror(
  splice: LiveRowSplice,
  tableId: number,
  scope: string,
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
  bindings: LocalMirrorBindings = DEFAULT_BINDINGS,
): boolean {
  return persistKernel(splice, tableId, scope, dbPath, bindings);
}
