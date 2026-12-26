import type { ComputedSignal, ReadableSignal, Signal } from "./signal.ts";

/**
 * Reads, writes and follows signals for one owner, and lets go of all it follows in one call. The
 * values live in the signals, so two registries see the same ones.
 */
export class ReactiveRegistry {
  readonly #stops = new Set<() => void>();

  readonly get = <T>(atom: ReadableSignal<T>): T => atom.get();

  readonly set = <T>(atom: Signal<T>, next: T | ((previous: T) => T)): void => atom.set(next);

  /** Reports each later change of `atom`, and with `immediate` its value now. */
  readonly subscribe = <T>(
    atom: ReadableSignal<T>,
    listener: (value: T) => void,
    options: { readonly immediate?: boolean } = {},
  ): (() => void) => {
    const unsubscribe = atom.subscribe(listener);
    const stop = () => {
      if (this.#stops.delete(stop)) unsubscribe();
    };
    this.#stops.add(stop);
    if (options.immediate === true) listener(atom.get());
    return stop;
  };

  /** Keeps `atom` observed, so that a computed stays computed between reads. */
  readonly mount = <T>(atom: ReadableSignal<T>): (() => void) => {
    // One that throws does so again for whoever reads it.
    const unsubscribe = atom.subscribe(
      () => {},
      () => {},
    );
    const stop = () => {
      if (this.#stops.delete(stop)) unsubscribe();
    };
    this.#stops.add(stop);
    return stop;
  };

  /** Computes `atom` again. A plain signal has nothing to compute. */
  readonly refresh = <T>(atom: ReadableSignal<T> | ComputedSignal<T>): void => {
    if ("refresh" in atom) atom.refresh();
  };

  /** Ends every subscription and mount. */
  readonly dispose = (): void => {
    for (const stop of this.#stops) stop();
  };
}
