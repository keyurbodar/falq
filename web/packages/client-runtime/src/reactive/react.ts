/** React's side of the signals, apart from them so that they load without React. */
import { useCallback, useSyncExternalStore } from "react";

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
