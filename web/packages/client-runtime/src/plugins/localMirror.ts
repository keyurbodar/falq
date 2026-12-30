import type { LiveGridBridge, LiveRowSplice } from "../state/liveHolds.ts";

export interface LocalMirrorRow {
  readonly row_id: string;
  readonly sort_key: number;
  readonly payload_json: string;
  readonly version: number;
}

export interface LocalMirrorBindings {
  readonly applyCommit: (dbPath: string, commitJson: string) => string | null;
  readonly listRows: (dbPath: string, tableId: number, scope: string) => string | null;
}

export const DEFAULT_LOCAL_MIRROR_DB = "falq_local_mirror.db";

/**
 * Resolves a writable absolute path inside the Android app sandbox (`filesDir`)
 * so SQLite never attempts to open a bare relative path inside read-only `/`.
 */
export function resolveLocalMirrorDbPath(dbPath: string = DEFAULT_LOCAL_MIRROR_DB): string {
  if (dbPath.startsWith("/") || dbPath === ":memory:") return dbPath;
  const g = globalThis as Record<string, unknown>;
  const osNative = (g.__FALQ_OS_NATIVE__ ?? g.__FALQ_OS_BRIDGE__) as
    | { getFilesDir?: () => string; filesDir?: string }
    | undefined;
  const filesDir =
    typeof osNative?.getFilesDir === "function"
      ? osNative.getFilesDir()
      : typeof osNative?.filesDir === "string"
        ? osNative.filesDir
        : typeof g.__FALQ_FILES_DIR__ === "string"
          ? g.__FALQ_FILES_DIR__
          : "";
  if (filesDir && filesDir.trim().length > 0) {
    return `${filesDir.replace(/\/+$/, "")}/${dbPath}`;
  }
  return dbPath;
}

export function hydrateLiveViewFromLocalMirror(
  bridge: LiveGridBridge,
  viewId: number,
  tableId: number,
  scope: string,
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
  bindings: LocalMirrorBindings,
): number {
  const raw = bindings.listRows(dbPath, tableId, scope);
  if (!raw) return 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    const rows: Array<{
      readonly row_id: string;
      readonly payload_json: string;
      readonly version: number;
    }> = [];
    for (const item of parsed) {
      if (typeof item === "object" && item !== null) {
        const rec = item as Partial<LocalMirrorRow>;
        if (typeof rec.row_id === "string" && rec.row_id.length > 0) {
          rows.push({
            row_id: rec.row_id,
            payload_json: typeof rec.payload_json === "string" ? rec.payload_json : "{}",
            version: typeof rec.version === "number" ? rec.version : 1,
          });
        }
      }
    }
    if (rows.length > 0) {
      bridge.seedView(viewId, rows);
    }
    return rows.length;
  } catch {
    return 0;
  }
}

export function persistLiveSpliceToLocalMirror(
  splice: LiveRowSplice,
  tableId: number,
  scope: string,
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
  bindings: LocalMirrorBindings,
): boolean {
  const commit = {
    epoch: splice.epoch,
    seq: splice.seq,
    table: tableId,
    scope,
    row_id: splice.row_id,
    op: splice.op === "remove" ? "Delete" : "Upsert",
    changed_cols: 0xffffffff,
    sort_key: Date.now(),
    payload_json: splice.payload_json || "{}",
  };
  const out = bindings.applyCommit(dbPath, JSON.stringify(commit));
  return out !== null && out.includes('"applied"');
}
