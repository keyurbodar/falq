/**
 * Falq LiveGrid Frontend Bridge (`liveHolds.ts`) built directly onto Effect's `AtomRegistry`.
 *
 * Shared by BOTH Web (`apps/web`) and Android (`apps/mobile-nitro`) — zero new state library:
 * - Keyed `rowAtom(viewId, rowId)` + `orderAtom(viewId)` so a single-row update mutates ONLY that
 *   row's atom (O(1) render work, zero list re-render on non-reordering updates).
 * - Bounded LRU `holdView` / `preHold` linger cache (`MAX_LINGER_VIEWS = 32`) so tab/thread switches
 *   stay instant (0ms warm cache) without unbounded memory growth.
 * - Counted-work telemetry (`stats()`) + dev-mode unused-read tracker (`unusedViews()`).
 */
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface LiveRowSplice {
  readonly view_id: number;
  readonly epoch: number;
  readonly seq: number;
  readonly op: "insert" | "update" | "move" | "remove" | "reset";
  readonly row_id: string;
  readonly index: number;
  readonly old_index: number;
  readonly payload_json: string;
  readonly total_rows: number;
}

export interface LiveRowRecord {
  readonly rowId: string;
  readonly payload: unknown;
  readonly epoch: number;
  readonly seq: number;
}

export interface LiveGridStats {
  readonly activeViews: number;
  readonly lingeringViews: number;
  readonly splicesApplied: number;
  readonly rowAtomWrites: number;
  readonly orderAtomWrites: number;
  readonly noopSkips: number;
}

export const MAX_LINGER_VIEWS = 32;
export const DEFAULT_LINGER_MS = 15_000;

interface ViewEntry {
  readonly viewId: number;
  readonly orderAtom: Atom.Writable<ReadonlyArray<string>>;
  readonly rows: Map<string, Atom.Writable<LiveRowRecord | null>>;
  readonly viewListeners: Set<() => void>;
  readonly rowListeners: Map<string, Set<() => void>>;
  snapshot: ReadonlyArray<LiveRowRecord>;
  version: number;
  epoch: number;
  refCount: number;
  readCount: number;
  splicesReceived: number;
  lingerUntilMs: number | null;
  lastTouchedMs: number;
}

function parsePayload(raw: string): unknown {
  if (raw === "" || raw === "null") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export interface LiveGridBridge {
  readonly orderAtom: (viewId: number) => Atom.Atom<ReadonlyArray<string>>;
  readonly rowAtom: (viewId: number, rowId: string) => Atom.Atom<LiveRowRecord | null>;
  readonly readOrder: (viewId: number) => ReadonlyArray<string>;
  readonly readRow: (viewId: number, rowId: string) => LiveRowRecord | null;
  readonly readRowsSnapshot: (viewId: number) => ReadonlyArray<LiveRowRecord>;
  readonly seedView: (
    viewId: number,
    rows: ReadonlyArray<{ readonly row_id: string; readonly payload_json: string; readonly version?: number }>,
    epoch?: number,
  ) => void;
  readonly applySplice: (splice: LiveRowSplice) => void;
  readonly acquireHold: (viewId: number, lingerMs?: number) => () => void;
  readonly preHold: (viewId: number, lingerMs?: number) => void;
  readonly sweepLinger: (nowMs?: number) => ReadonlyArray<number>;
  readonly flushExtApply: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribeView: (viewId: number, listener: () => void) => () => void;
  readonly subscribeRow: (viewId: number, rowId: string, listener: () => void) => () => void;
  readonly unusedViews: () => ReadonlyArray<number>;
  readonly stats: () => LiveGridStats;
}

export function createLiveGridBridge(
  registry: AtomRegistry.AtomRegistry,
  options?: {
    readonly maxLingerViews?: number;
    readonly now?: () => number;
    readonly onEvictView?: (viewId: number) => void;
  },
): LiveGridBridge {
  const maxLinger = options?.maxLingerViews ?? MAX_LINGER_VIEWS;
  const now = options?.now ?? (() => Date.now());
  const views = new Map<number, ViewEntry>();
  const subscribers = new Set<() => void>();
  const rebuildSnapshot = (entry: ViewEntry): void => {
    const order = registry.get(entry.orderAtom);
    const next: LiveRowRecord[] = [];
    for (const id of order) {
      const atom = entry.rows.get(id);
      if (atom) {
        const rec = registry.get(atom);
        if (rec !== null) next.push(rec);
      }
    }
    entry.version += 1;
    entry.snapshot = Object.freeze(next);
  };
  const notifyView = (entry: ViewEntry, changedRowId?: string): void => {
    rebuildSnapshot(entry);
    if (changedRowId !== undefined) {
      const rl = entry.rowListeners.get(changedRowId);
      if (rl) {
        for (const fn of rl) fn();
      }
    } else {
      for (const rl of entry.rowListeners.values()) {
        for (const fn of rl) fn();
      }
    }
    for (const fn of entry.viewListeners) fn();
    for (const fn of subscribers) fn();
  };
  const notifyAll = (): void => {
    for (const entry of views.values()) {
      for (const fn of entry.viewListeners) fn();
    }
    for (const fn of subscribers) fn();
  };

  let splicesApplied = 0;
  let rowAtomWrites = 0;
  let orderAtomWrites = 0;
  let noopSkips = 0;

  function ensureView(viewId: number): ViewEntry {
    let entry = views.get(viewId);
    if (!entry) {
      entry = {
        viewId,
        orderAtom: Atom.make<ReadonlyArray<string>>([]).pipe(
          Atom.keepAlive,
          Atom.withLabel(`falq.live.order.${viewId}`),
        ),
        rows: new Map(),
        viewListeners: new Set(),
        rowListeners: new Map(),
        snapshot: Object.freeze([]),
        version: 0,
        epoch: 0,
        refCount: 0,
        readCount: 0,
        splicesReceived: 0,
        lingerUntilMs: null,
        lastTouchedMs: now(),
      };
      views.set(viewId, entry);
    }
    entry.lastTouchedMs = now();
    return entry;
  }

  function ensureRowAtom(entry: ViewEntry, rowId: string): Atom.Writable<LiveRowRecord | null> {
    let atom = entry.rows.get(rowId);
    if (!atom) {
      atom = Atom.make<LiveRowRecord | null>(null).pipe(
        Atom.keepAlive,
        Atom.withLabel(`falq.live.row.${entry.viewId}.${rowId}`),
      );
      entry.rows.set(rowId, atom);
    }
    return atom;
  }

  function evictExcessLinger(): void {
    const lingering = [...views.values()]
      .filter((v) => v.refCount === 0 && v.lingerUntilMs !== null)
      .sort((a, b) => a.lastTouchedMs - b.lastTouchedMs);
    while (lingering.length > maxLinger) {
      const oldest = lingering.shift()!;
      views.delete(oldest.viewId);
      options?.onEvictView?.(oldest.viewId);
    }
  }

  return {
    orderAtom(viewId) {
      return ensureView(viewId).orderAtom;
    },
    rowAtom(viewId, rowId) {
      const entry = ensureView(viewId);
      return ensureRowAtom(entry, rowId);
    },
    readOrder(viewId) {
      const entry = ensureView(viewId);
      entry.readCount += 1;
      return registry.get(entry.orderAtom);
    },
    readRow(viewId, rowId) {
      const entry = ensureView(viewId);
      entry.readCount += 1;
      return registry.get(ensureRowAtom(entry, rowId));
    },
    readRowsSnapshot(viewId) {
      const entry = ensureView(viewId);
      entry.readCount += 1;
      return entry.snapshot;
    },
    seedView(viewId, rows, epoch = 0) {
      const entry = ensureView(viewId);
      if (epoch > entry.epoch) entry.epoch = epoch;
      const nextOrder: string[] = [];
      for (const r of rows) {
        nextOrder.push(r.row_id);
        const rowAtom = ensureRowAtom(entry, r.row_id);
        registry.set(rowAtom, {
          rowId: r.row_id,
          payload: parsePayload(r.payload_json),
          epoch: entry.epoch,
          seq: r.version ?? 0,
        });
        rowAtomWrites += 1;
      }
      registry.set(entry.orderAtom, nextOrder);
      orderAtomWrites += 1;
      notifyView(entry);
    },
    applySplice(splice) {
      const entry = ensureView(splice.view_id);
      if (splice.epoch > 0 && entry.epoch > 0 && splice.epoch < entry.epoch) {
        // Stale frame from a previous server epoch — ignore safely.
        noopSkips += 1;
        return;
      }
      if (splice.epoch > entry.epoch) {
        // Server restarted (new epoch): clear stale pre-restart row state before applying.
        if (entry.epoch > 0) {
          for (const atom of entry.rows.values()) {
            registry.set(atom, null);
          }
          entry.rows.clear();
          registry.set(entry.orderAtom, []);
          orderAtomWrites += 1;
        }
        entry.epoch = splice.epoch;
      }
      entry.splicesReceived += 1;
      splicesApplied += 1;

      const curOrder = registry.get(entry.orderAtom);
      if (splice.op === "update") {
        // O(1) row-only update: NEVER writes orderAtom when position didn't change!
        const rowAtom = ensureRowAtom(entry, splice.row_id);
        const prev = registry.get(rowAtom);
        if (prev !== null && prev.epoch === splice.epoch && prev.seq >= splice.seq) {
          noopSkips += 1;
          return;
        }
        registry.set(rowAtom, {
          rowId: splice.row_id,
          payload: parsePayload(splice.payload_json),
          epoch: splice.epoch,
          seq: splice.seq,
        });
        rowAtomWrites += 1;
        notifyView(entry, splice.row_id);
        return;
      }

      if (splice.op === "remove") {
        const rowAtom = entry.rows.get(splice.row_id);
        if (rowAtom) {
          registry.set(rowAtom, null);
          entry.rows.delete(splice.row_id);
          rowAtomWrites += 1;
        }
        const nextOrder = curOrder.filter((id) => id !== splice.row_id);
        if (nextOrder.length !== curOrder.length) {
          registry.set(entry.orderAtom, nextOrder);
          orderAtomWrites += 1;
        }
        notifyView(entry, splice.row_id);
        return;
      }

      if (splice.op === "insert" || splice.op === "move") {
        const rowAtom = ensureRowAtom(entry, splice.row_id);
        registry.set(rowAtom, {
          rowId: splice.row_id,
          payload: parsePayload(splice.payload_json),
          epoch: splice.epoch,
          seq: splice.seq,
        });
        rowAtomWrites += 1;
        const filtered = curOrder.filter((id) => id !== splice.row_id);
        const clamped = Math.max(0, Math.min(splice.index, filtered.length));
        filtered.splice(clamped, 0, splice.row_id);
        registry.set(entry.orderAtom, filtered);
        orderAtomWrites += 1;
        notifyView(entry, splice.row_id);
        return;
      }

      if (splice.op === "reset") {
        for (const atom of entry.rows.values()) {
          registry.set(atom, null);
        }
        entry.rows.clear();
        registry.set(entry.orderAtom, []);
        orderAtomWrites += 1;
        notifyView(entry);
      }
    },
    acquireHold(viewId, lingerMs = DEFAULT_LINGER_MS) {
      const entry = ensureView(viewId);
      entry.refCount += 1;
      entry.lingerUntilMs = null;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        entry.lastTouchedMs = now();
        if (entry.refCount === 0) {
          entry.lingerUntilMs = now() + Math.max(0, lingerMs);
          evictExcessLinger();
        }
      };
    },
    preHold(viewId, lingerMs = DEFAULT_LINGER_MS) {
      const entry = ensureView(viewId);
      if (entry.refCount === 0) {
        entry.lingerUntilMs = now() + Math.max(0, lingerMs);
        evictExcessLinger();
      }
    },
    sweepLinger(nowMs = now()) {
      const evicted: number[] = [];
      for (const [id, entry] of views.entries()) {
        if (entry.refCount === 0 && entry.lingerUntilMs !== null && nowMs >= entry.lingerUntilMs) {
          views.delete(id);
          evicted.push(id);
          options?.onEvictView?.(id);
        }
      }
      return evicted;
    },
    flushExtApply() {
      // Drop all unheld lingering plugin views atomically on extension hot-reload.
      for (const [id, entry] of views.entries()) {
        if (entry.refCount === 0) {
          views.delete(id);
          options?.onEvictView?.(id);
        }
      }
      notifyAll();
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    subscribeView(viewId, listener) {
      const entry = ensureView(viewId);
      entry.viewListeners.add(listener);
      return () => {
        entry.viewListeners.delete(listener);
      };
    },
    subscribeRow(viewId, rowId, listener) {
      const entry = ensureView(viewId);
      let set = entry.rowListeners.get(rowId);
      if (!set) {
        set = new Set();
        entry.rowListeners.set(rowId, set);
      }
      set.add(listener);
      return () => {
        const cur = entry.rowListeners.get(rowId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) entry.rowListeners.delete(rowId);
      };
    },
    unusedViews() {
      const out: number[] = [];
      for (const [id, entry] of views.entries()) {
        if (entry.splicesReceived > 0 && entry.readCount === 0) {
          out.push(id);
        }
      }
      return out;
    },
    stats() {
      let activeViews = 0;
      let lingeringViews = 0;
      for (const entry of views.values()) {
        if (entry.refCount > 0) activeViews += 1;
        else if (entry.lingerUntilMs !== null) lingeringViews += 1;
      }
      return {
        activeViews,
        lingeringViews,
        splicesApplied,
        rowAtomWrites,
        orderAtomWrites,
        noopSkips,
      };
    },
  };
}
