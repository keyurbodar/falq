/** React's side of the signals and atoms, apart from them so that they load without React. */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";

import type { Atom, Writable } from "./atom.ts";
import * as AtomRegistry from "./atomRegistry.ts";
import type { ReadableSignal } from "./signal.ts";

/** The value of `atom`, rendering again only when that one changes. */
export function useSignalValue<T>(atom: ReadableSignal<T>): T {
  const subscribe = useCallback(
    // A computed that throws is to throw in the render, where an error boundary can catch it.
    (onChange: () => void) => atom.subscribe(onChange, onChange),
    [atom],
  );
  return useSyncExternalStore(subscribe, atom.get, atom.get);
}

/** The registry that the hooks below read and write. */
export const RegistryContext = createContext<AtomRegistry.AtomRegistry>(
  AtomRegistry.make({ defaultIdleTTL: 400 }),
);

/**
 * React reads atoms while it renders, and the first read builds one, which can set others. React
 * rejects hearing of those then, so they wait for the effects of that render, or for a microtask if
 * it never commits.
 */
let reading = false;
const waiting = new Set<() => void>();

function readInRender<A>(registry: AtomRegistry.AtomRegistry, atom: Atom<A>): A {
  const outer = reading;
  reading = true;
  try {
    return registry.get(atom);
  } finally {
    reading = outer;
  }
}

function tell(onChange: () => void): void {
  if (!reading) return onChange();
  if (waiting.size === 0) queueMicrotask(tellWaiting);
  waiting.add(onChange);
}

function tellWaiting(): void {
  for (const onChange of waiting) {
    waiting.delete(onChange);
    onChange();
  }
}

function useAtomSnapshot<A, B>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom<A>,
  select: ((value: A) => B) | undefined,
): A | B {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stop = registry.subscribe(atom, () => tell(onChange));
      return () => {
        waiting.delete(onChange);
        stop();
      };
    },
    [registry, atom],
  );
  const snapshot = useMemo((): (() => A | B) => {
    if (select === undefined) return () => readInRender(registry, atom);
    // One value has to give one selection, or React renders without end.
    let last: { readonly from: A; readonly value: B } | undefined;
    return () => {
      const from = readInRender(registry, atom);
      if (last === undefined || !Object.is(last.from, from)) last = { from, value: select(from) };
      return last.value;
    };
  }, [registry, atom, select]);
  useEffect(tellWaiting);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The value of `atom`, or what `select` makes of it, rendering again only when that changes. */
export function useAtomValue<A>(atom: Atom<A>): A;
export function useAtomValue<A, B>(atom: Atom<A>, select: (value: A) => B): B;
export function useAtomValue<A, B>(atom: Atom<A>, select?: (value: A) => B): A | B {
  return useAtomSnapshot(useContext(RegistryContext), atom, select);
}

/** Keeps `atom` up to date while the component is there. */
export function useAtomMount<A>(atom: Atom<A>): void {
  const registry = useContext(RegistryContext);
  useEffect(() => registry.mount(atom), [registry, atom]);
}

/** Takes a value or an updater, so a value that is itself a function goes in as `() => value`. */
export type SetAtom<R, W> = (value: W | ((value: R) => W)) => void;

function useSetter<R, W>(atom: Writable<R, W>): SetAtom<R, W> {
  const registry = useContext(RegistryContext);
  return useCallback(
    (value) =>
      registry.set(
        atom,
        typeof value === "function" ? (value as (value: R) => W)(registry.get(atom)) : value,
      ),
    [registry, atom],
  );
}

/** Writes `atom`, which stays mounted, without rendering again when it changes. */
export function useAtomSet<R, W>(atom: Writable<R, W>): SetAtom<R, W> {
  useAtomMount(atom);
  return useSetter(atom);
}

export function useAtom<R, W>(atom: Writable<R, W>): readonly [value: R, set: SetAtom<R, W>] {
  return [useAtomValue(atom), useSetter(atom)];
}

/** Computes `atom`, which stays mounted, again. */
export function useAtomRefresh<A>(atom: Atom<A>): () => void {
  const registry = useContext(RegistryContext);
  useAtomMount(atom);
  return useCallback(() => registry.refresh(atom), [registry, atom]);
}

/** Calls `listener` with each later value of `atom`, and with `immediate` with the one now. */
export function useAtomSubscribe<A>(
  atom: Atom<A>,
  listener: (value: A) => void,
  options?: { readonly immediate?: boolean },
): void {
  const registry = useContext(RegistryContext);
  const immediate = options?.immediate === true;
  useEffect(
    () => registry.subscribe(atom, listener, { immediate }),
    [registry, atom, listener, immediate],
  );
}
