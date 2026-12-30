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

/**
 * Resolves the local mirror SQLite path via Android `filesDir` (`FalqOS.getFilesDir()`),
 * falling back explicitly to `:memory:` when running under Node/Vitest without an Android sandbox.
 * Never returns a bare relative DB filename.
 */
export function resolveMobileLocalMirrorDbPath(
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
): string {
  const resolved = resolveLocalMirrorDbPath(dbPath);
  if (resolved.startsWith("/") || resolved === ":memory:") return resolved;
  return ":memory:";
}

const DEFAULT_BINDINGS: LocalMirrorBindings = {
  applyCommit: (dbPath, commitJson) =>
    typeof FalqCore.mirrorApplyCommitWithBlood === "function"
      ? FalqCore.mirrorApplyCommitWithBlood(resolveMobileLocalMirrorDbPath(dbPath), commitJson)
      : null,
  listRows: (dbPath, tableId, scope) =>
    typeof FalqCore.mirrorListRowsWithBlood === "function"
      ? FalqCore.mirrorListRowsWithBlood(resolveMobileLocalMirrorDbPath(dbPath), tableId, scope)
      : null,
};

export function hydrateLiveViewFromLocalMirror(
  bridge: LiveGridBridge,
  viewId: number,
  tableId: number,
  scope: string,
  dbPath: string = resolveMobileLocalMirrorDbPath(),
  bindings: LocalMirrorBindings = DEFAULT_BINDINGS,
): number {
  return hydrateKernel(bridge, viewId, tableId, scope, dbPath, bindings);
}

export function persistLiveSpliceToLocalMirror(
  splice: LiveRowSplice,
  tableId: number,
  scope: string,
  dbPath: string = resolveMobileLocalMirrorDbPath(),
  bindings: LocalMirrorBindings = DEFAULT_BINDINGS,
): boolean {
  return persistKernel(splice, tableId, scope, dbPath, bindings);
}
