import { isObserved, releaseSignal } from "./signal.ts";

export interface AtomFamilyOptions<K> {
  /** Tells keys apart that are not primitives. The key itself by default. */
  readonly keyOf?: (key: K) => string;
  /** How long an unobserved entry outlives its last use. Forever by default. */
  readonly idleTtlMs?: number;
  /** How many entries to keep, not counting those still observed. No limit by default. */
  readonly maxEntries?: number;
}

export interface AtomFamily<K, V> {
  /** The entry for `key`, made on first use. */
  (key: K): V;
  readonly has: (key: K) => boolean;
  readonly delete: (key: K) => boolean;
  readonly clear: () => void;
  /** Drops what is over the limits now, which otherwise waits for the next new entry. */
  readonly sweep: () => void;
  readonly size: number;
}

interface Entry<V> {
  readonly value: V;
  usedAtMs: number;
}

/** Observed entries one new entry may step over, so that making one stays cheap. */
const MAX_SKIPS = 16;

/**
 * One `factory` result per key, least recently used first out. An observed signal is never dropped.
 * One that is dropped still works for whoever holds it, but the next call makes another.
 */
export function atomFamily<K, V>(
  factory: (key: K) => V,
  options: AtomFamilyOptions<K> = {},
): AtomFamily<K, V> {
  const { keyOf, idleTtlMs = Infinity, maxEntries = Infinity } = options;
  /** Ordered by last use. */
  const entries = new Map<K | string, Entry<V>>();
  const idOf = (key: K) => (keyOf === undefined ? key : keyOf(key));
  const nowMs = () => (idleTtlMs === Infinity ? 0 : Date.now());

  const drop = (id: K | string): boolean => {
    const entry = entries.get(id);
    if (entry === undefined) return false;
    entries.delete(id);
    releaseSignal(entry.value);
    return true;
  };

  /** Makes room for `incoming` more, and drops what is idle. */
  const evict = (incoming: number, maxSkips: number): void => {
    const now = nowMs();
    let skips = 0;
    for (const [id, entry] of entries) {
      if (entries.size + incoming <= maxEntries && now - entry.usedAtMs < idleTtlMs) return;
      if (!isObserved(entry.value)) {
        drop(id);
        continue;
      }
      if (++skips > maxSkips) return;
      // Counts as used now, which moves it out of the way of those that are idle.
      entries.delete(id);
      entry.usedAtMs = now;
      entries.set(id, entry);
    }
  };

  const family = (key: K): V => {
    const id = idOf(key);
    const known = entries.get(id);
    if (known !== undefined) {
      known.usedAtMs = nowMs();
      entries.delete(id);
      entries.set(id, known);
      return known.value;
    }
    const value = factory(key);
    evict(1, MAX_SKIPS);
    entries.set(id, { value, usedAtMs: nowMs() });
    return value;
  };

  return Object.defineProperty(
    Object.assign(family, {
      has: (key: K) => entries.has(idOf(key)),
      delete: (key: K) => drop(idOf(key)),
      clear: () => {
        for (const id of entries.keys()) drop(id);
      },
      sweep: () => evict(0, entries.size),
    }),
    "size",
    { get: () => entries.size },
  ) as AtomFamily<K, V>;
}
