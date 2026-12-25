import { assertJsonValue, type Disposer, type JsonValue, type PageSlot } from "@falq/sdk";
import { useSyncExternalStore } from "react";

interface StoredSlot {
  readonly value: JsonValue;
}

/**
 * What `sdk.pageSlot` keeps while an extension's code is swapped. Values are copied through JSON
 * text, so nothing of the old bundle stays reachable from here.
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

  get(extId: string, key: string): StoredSlot | undefined {
    return this.#slots.get(extId)?.get(key);
  }

  set(extId: string, key: string, value: unknown): void {
    assertJsonValue(value, `pageSlot "${key}"`);
    let slots = this.#slots.get(extId);
    if (!slots) this.#slots.set(extId, (slots = new Map()));
    slots.set(key, { value: JSON.parse(JSON.stringify(value)) as JsonValue });
    this.#notify();
  }

  delete(extId: string, key: string): void {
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
): PageSlot<Value> {
  assertJsonValue(initial, `pageSlot "${key}"`);
  // The shape is the extension's own; only that it is JSON is checked.
  const get = () => {
    const stored = store.get(extId, key);
    // A stored null is a value, not an empty slot.
    return stored ? (stored.value as Value) : initial;
  };
  const set = (value: Value) => store.set(extId, key, value);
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
