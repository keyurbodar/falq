import { atomFamily } from "./atomFamily.ts";
import { batch, computed, isObserved, type ReadableSignal, type Signal, signal } from "./signal.ts";

/** Per-key signals kept for keys nobody observes. */
const KEPT_KEYS = 2_000;

/**
 * A map whose entries can each be observed on their own. Its own methods read and write as a plain
 * map's do, so a `computed` that is to follow an entry reads `signal(key)` and not `get(key)`.
 */
export class SignalMap<K, V> extends Map<K, V> {
  /** Made for the keys that were asked for; every write passes through to them. */
  readonly #cells = new Map<K, Signal<V | undefined>>();
  readonly #revision = signal(0);
  #cellLimit = KEPT_KEYS;

  /** The entry of `key`, undefined while there is none. Good for as long as the map is. */
  readonly signal: (key: K) => ReadableSignal<V | undefined> = atomFamily(
    (key: K): ReadableSignal<V | undefined> => ({
      get: () => this.#cell(key).get(),
      subscribe: (listener, onError) => this.#cell(key).subscribe(listener, onError),
    }),
    { maxEntries: KEPT_KEYS },
  );

  /** Every value, in the map's order. */
  readonly all: ReadableSignal<ReadonlyArray<V>> = computed(() => {
    this.#revision.get();
    return [...this.values()];
  });

  override set(key: K, value: V): this {
    if (this.has(key) && Object.is(this.get(key), value)) return this;
    super.set(key, value);
    this.#changed(key);
    return this;
  }

  override delete(key: K): boolean {
    if (!super.delete(key)) return false;
    this.#changed(key);
    return true;
  }

  override clear(): void {
    this.replace([]);
  }

  /** Holds `entries` and nothing else, as one change. */
  replace(entries: Iterable<readonly [K, V]>): void {
    const next = [...entries];
    if (next.length === 0 && this.size === 0) return;
    super.clear();
    for (const [key, value] of next) super.set(key, value);
    batch(() => {
      for (const [key, cell] of this.#cells) cell.set(() => this.get(key));
      this.#revision.set((count) => count + 1);
    });
  }

  /** Moves `key` to the end of the map's order, which is no change to its entry. */
  touch(key: K): void {
    if (!this.has(key)) return;
    const value = this.get(key) as V;
    super.delete(key);
    super.set(key, value);
  }

  #changed(key: K): void {
    batch(() => {
      this.#cells.get(key)?.set(() => this.get(key));
      this.#revision.set((count) => count + 1);
    });
  }

  #cell(key: K): Signal<V | undefined> {
    const known = this.#cells.get(key);
    if (known !== undefined) return known;
    if (this.#cells.size >= this.#cellLimit) {
      for (const [other, cell] of this.#cells) if (!isObserved(cell)) this.#cells.delete(other);
      // Doubling what is left keeps the walk above rare when most are observed.
      this.#cellLimit = Math.max(KEPT_KEYS, this.#cells.size * 2);
    }
    const cell = signal(this.get(key));
    this.#cells.set(key, cell);
    return cell;
  }
}
