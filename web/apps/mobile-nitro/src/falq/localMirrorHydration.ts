import { type LiveGridBridge, type LiveRowSplice } from "@falq/client-runtime/state/liveHolds";
import { mirrorApplyCommitWithBlood, mirrorListRowsWithBlood } from "app-falqcore";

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

const DEFAULT_BINDINGS: LocalMirrorBindings = {
  applyCommit: mirrorApplyCommitWithBlood,
  listRows: mirrorListRowsWithBlood,
};

/** Default on-device SQLite mirror path for offline 0ms Android cold-boot hydration. */
export const DEFAULT_LOCAL_MIRROR_DB = "falq_local_mirror.db";

/**
 * Hydrates a `LiveGridBridge` view in 0ms on cold boot directly from Blood's on-device
 * SQLite `LocalMirror` (`libfalq_core.so` -> `pkg/client-mirror`), before any network handshake.
 */
export function hydrateLiveViewFromLocalMirror(
  bridge: LiveGridBridge,
  viewId: number,
  tableId: number,
  scope: string,
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
  bindings: LocalMirrorBindings = DEFAULT_BINDINGS,
): number {
  const raw = bindings.listRows(dbPath, tableId, scope);
  if (!raw) return 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    const rows: Array<{ readonly row_id: string; readonly payload_json: string; readonly version: number }> = [];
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

/**
 * Persists an incoming `/ws` `live_splice` delta into the on-device Blood SQLite `LocalMirror`
 * (`pkg/client-mirror`) so the next cold start opens instantaneously even offline.
 */
export function persistLiveSpliceToLocalMirror(
  splice: LiveRowSplice,
  tableId: number,
  scope: string,
  dbPath: string = DEFAULT_LOCAL_MIRROR_DB,
  bindings: LocalMirrorBindings = DEFAULT_BINDINGS,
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
