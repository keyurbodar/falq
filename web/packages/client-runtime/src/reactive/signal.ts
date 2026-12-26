/**
 * Writable and derived values on `@tanstack/store`'s atoms, whose graph tells exactly those who
 * read a value that it changed. Works anywhere; React reads these through `./react.ts`.
 */
import { batch, createAtom, flush, type ReadonlyAtom } from "@tanstack/store";

export { batch, flush };

export interface SignalOptions<T> {
  /** Whether a new value is the old one, which then tells nobody. `Object.is` by default. */
  readonly equals?: (a: T, b: T) => boolean;
}

export interface ReadableSignal<T> {
  /** The value now. Inside a `computed`, also makes that depend on this. */
  readonly get: () => T;
  /**
   * Reports each later change, once per `batch`. A computed that threw goes to `onError`, or
   * without one throws where the change was made.
   */
  readonly subscribe: (
    listener: (value: T) => void,
    onError?: (error: unknown) => void,
  ) => () => void;
}

export interface Signal<T> extends ReadableSignal<T> {
  /** Takes a value or an updater, so a value that is itself a function goes in as `() => value`. */
  readonly set: (next: T | ((previous: T) => T)) => void;
}

export interface ComputedSignal<T> extends ReadableSignal<T> {
  /** Computes again although nothing it read has changed. */
  readonly refresh: () => void;
}

/** Holds what an atom would misread: it takes a function for a getter, and `undefined` for unset. */
class Box {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}

/** Holds what a computed threw, which an atom would forget and then read as `undefined`. */
class Thrown {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

const box = (value: unknown): unknown =>
  value === undefined || typeof value === "function" ? new Box(value) : value;

function unbox<T>(held: unknown): T {
  if (held instanceof Thrown) throw held.error;
  return (held instanceof Box ? held.value : held) as T;
}

const compareWith =
  <T>(equals: (a: T, b: T) => boolean = Object.is) =>
  (a: unknown, b: unknown): boolean =>
    !(a instanceof Thrown) && !(b instanceof Thrown) && equals(unbox<T>(a), unbox<T>(b));

const ATOM = Symbol("atom");

/** The links the graph keeps on every atom, which its public types leave out. */
interface AtomLinks {
  readonly subs?: unknown;
  readonly deps?: unknown;
}

const atomOf = (value: unknown): (ReadonlyAtom<unknown> & AtomLinks) | undefined =>
  typeof value === "object" && value !== null && ATOM in value
    ? (value[ATOM] as ReadonlyAtom<unknown> & AtomLinks)
    : undefined;

function readable<T>(atom: ReadonlyAtom<unknown>) {
  return {
    [ATOM]: atom,
    get: () => unbox<T>(atom.get()),
    subscribe: (listener: (value: T) => void, onError?: (error: unknown) => void) => {
      const subscription = atom.subscribe((held) => {
        if (held instanceof Thrown && onError !== undefined) onError(held.error);
        else listener(unbox<T>(held));
      });
      return () => subscription.unsubscribe();
    },
  };
}

/** A value that can be set. */
export function signal<T>(initial: T, options: SignalOptions<T> = {}): Signal<T> {
  const atom = createAtom<unknown>(box(initial), { compare: compareWith(options.equals) });
  return {
    ...readable<T>(atom),
    set: (next) =>
      atom.set(
        typeof next === "function"
          ? (held: unknown) => box((next as (previous: T) => T)(unbox<T>(held)))
          : box(next),
      ),
  };
}

/** A value made of others, computed when read and only after one of those it read has changed. */
export function computed<T>(
  fn: (previous?: T) => T,
  options: SignalOptions<T> = {},
): ComputedSignal<T> {
  const refreshes = createAtom(0);
  const atom = createAtom<unknown>(
    (held?: unknown): unknown => {
      refreshes.get();
      try {
        return box(fn(held instanceof Thrown ? undefined : unbox<T | undefined>(held)));
      } catch (error) {
        return new Thrown(error);
      }
    },
    { compare: compareWith(options.equals) },
  );
  return { ...readable<T>(atom), refresh: () => refreshes.set((count) => count + 1) };
}

/** Whether a subscriber or a computed depends on `value`. False for what is no signal. */
export const isObserved = (value: unknown): boolean => atomOf(value)?.subs !== undefined;

/**
 * Unlinks an unobserved computed from what it read, which otherwise keeps it in memory. It links
 * itself again when next read.
 */
export function releaseSignal(value: unknown): void {
  const atom = atomOf(value);
  if (atom === undefined || atom.subs !== undefined || atom.deps === undefined) return;
  // Losing its last subscriber is what makes an atom let go.
  atom.subscribe(() => {}).unsubscribe();
}
