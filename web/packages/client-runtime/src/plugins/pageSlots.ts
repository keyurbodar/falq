import { assertJsonValue, type Disposer, type JsonValue, type PageSlot } from "@falq/sdk";
import { useSyncExternalStore } from "react";

interface StoredSlot {
  readonly value: JsonValue;
  readonly version: number;
  readonly evict: "lru" | "last";
  readonly updatedAt: number;
}

export interface PageSlotStorageOptions {
  /** Persists across reloads in browser storage under a versioned envelope. */
  readonly version: number;
  /** `"last"` protects high-value drafts during storage quota eviction. */
  readonly evict?: "lru" | "last";
}

const PAGE_SLOT_PREFIX = "falq.pageSlot.v1:";

function readPersistedSlot(extId: string, key: string, expectedVersion: number): JsonValue | undefined {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return undefined;
    const raw = storage.getItem(`${PAGE_SLOT_PREFIX}${extId}:${key}`);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<StoredSlot>;
    if (parsed.version !== expectedVersion || !("value" in parsed)) return undefined;
    return parsed.value as JsonValue;
  } catch {
    return undefined;
  }
}

function writePersistedSlot(
  extId: string,
  key: string,
  slot: StoredSlot,
): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    const fullKey = `${PAGE_SLOT_PREFIX}${extId}:${key}`;
    const serialized = JSON.stringify(slot);
    try {
      storage.setItem(fullKey, serialized);
    } catch {
      // Quota exceeded: evict oldest non-"last" slots first, then oldest "last" slots.
      const entries: Array<{ readonly k: string; readonly evict: string; readonly updatedAt: number }> = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k || !k.startsWith(PAGE_SLOT_PREFIX) || k === fullKey) continue;
        try {
          const parsed = JSON.parse(storage.getItem(k) ?? "") as Partial<StoredSlot>;
          entries.push({ k, evict: parsed.evict ?? "lru", updatedAt: parsed.updatedAt ?? 0 });
        } catch {
          entries.push({ k, evict: "lru", updatedAt: 0 });
        }
      }
      entries.sort((a, b) => {
        if (a.evict !== b.evict) return a.evict === "last" ? 1 : -1;
        return a.updatedAt - b.updatedAt;
      });
      for (const victim of entries) {
        storage.removeItem(victim.k);
        try {
          storage.setItem(fullKey, serialized);
          return;
        } catch {
          // Continue evicting until quota permits write.
        }
      }
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

function removePersistedSlot(extId: string, key: string): void {
  try {
    globalThis.localStorage?.removeItem(`${PAGE_SLOT_PREFIX}${extId}:${key}`);
  } catch {
    // Ignore.
  }
}

/**
 * What `sdk.pageSlot` keeps while an extension's code is swapped (and optionally across browser
 * reloads when `stored: { version, evict }` is provided). Values are copied through JSON text,
 * so nothing of the old bundle stays reachable from here.
 */
export class PageSlotStore {
  readonly #slots = new Map<string, Map<string, StoredSlot>>();
  readonly #listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #notify(): void {
    for (const listener of Array.from(this.#listeners)) listener();
  }

  get(extId: string, key: string, stored?: PageSlotStorageOptions): StoredSlot | undefined {
    const inMem = this.#slots.get(extId)?.get(key);
    if (inMem) return inMem;
    if (stored) {
      const persisted = readPersistedSlot(extId, key, stored.version);
      if (persisted !== undefined) {
        const entry: StoredSlot = {
          value: persisted,
          version: stored.version,
          evict: stored.evict ?? "lru",
          updatedAt: Date.now(),
        };
        let slots = this.#slots.get(extId);
        if (!slots) this.#slots.set(extId, (slots = new Map()));
        slots.set(key, entry);
        return entry;
      }
    }
    return undefined;
  }

  set(extId: string, key: string, value: unknown, stored?: PageSlotStorageOptions): void {
    assertJsonValue(value, `pageSlot "${key}"`);
    let slots = this.#slots.get(extId);
    if (!slots) this.#slots.set(extId, (slots = new Map()));
    const entry: StoredSlot = {
      value: JSON.parse(JSON.stringify(value)) as JsonValue,
      version: stored?.version ?? 1,
      evict: stored?.evict ?? "lru",
      updatedAt: Date.now(),
    };
    slots.set(key, entry);
    if (stored) writePersistedSlot(extId, key, entry);
    this.#notify();
  }

  delete(extId: string, key: string): void {
    removePersistedSlot(extId, key);
    if (this.#slots.get(extId)?.delete(key)) this.#notify();
  }

  /** For an extension that was unloaded, not swapped. */
  clearExtension(extId: string): void {
    if (this.#slots.delete(extId)) this.#notify();
  }
}

export function createPageSlot<Value extends JsonValue>(
  store: PageSlotStore,
  extId: string,
  key: string,
  initial: Value,
  stored?: PageSlotStorageOptions,
): PageSlot<Value> {
  assertJsonValue(initial, `pageSlot "${key}"`);
  // The shape is the extension's own; only that it is JSON is checked.
  const get = () => {
    const entry = store.get(extId, key, stored);
    // A stored null is a value, not an empty slot.
    return entry ? (entry.value as Value) : initial;
  };
  const set = (value: Value) => store.set(extId, key, value, stored);
  function usePageSlot(): readonly [Value, (value: Value) => void] {
    return [useSyncExternalStore(store.subscribe, get), set];
  }
  return {
    get,
    set,
    clear: () => store.delete(extId, key),
    subscribe: store.subscribe,
    use: usePageSlot,
  };
}
