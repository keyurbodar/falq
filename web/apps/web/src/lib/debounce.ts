import { useEffect, useState } from "react";

export interface DebouncerOptions {
  readonly wait: number;
}

export interface DebouncerState {
  readonly isPending: boolean;
}

export class Debouncer<Args extends readonly unknown[]> {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingArgs: Args | undefined;
  private readonly fn: (...args: Args) => void;
  private readonly wait: number;

  constructor(fn: (...args: Args) => void, options: DebouncerOptions) {
    this.fn = fn;
    this.wait = options.wait;
  }

  maybeExecute(...args: Args): void {
    this.pendingArgs = args;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      const nextArgs = this.pendingArgs;
      this.timer = undefined;
      this.pendingArgs = undefined;
      if (nextArgs !== undefined) {
        this.fn(...nextArgs);
      }
    }, this.wait);
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingArgs = undefined;
  }

  flush(): void {
    if (this.timer === undefined) return;
    const nextArgs = this.pendingArgs;
    this.cancel();
    if (nextArgs !== undefined) {
      this.fn(...nextArgs);
    }
  }
}

export function useDebouncedValue<T>(
  value: T,
  options: DebouncerOptions,
): readonly [T, { readonly state: DebouncerState }];
export function useDebouncedValue<T, S>(
  value: T,
  options: DebouncerOptions,
  selector: (state: DebouncerState) => S,
): readonly [T, { readonly state: S }];
export function useDebouncedValue<T, S = DebouncerState>(
  value: T,
  options: DebouncerOptions,
  selector?: (state: DebouncerState) => S,
): readonly [T, { readonly state: S | DebouncerState }] {
  const [debouncedValue, setDebouncedValue] = useState(value);
  const isPending = !Object.is(value, debouncedValue);

  useEffect(() => {
    if (!isPending) return;
    const timer = setTimeout(() => {
      setDebouncedValue(value);
    }, options.wait);
    return () => clearTimeout(timer);
  }, [isPending, options.wait, value]);

  const rawState: DebouncerState = { isPending };
  const state = selector ? selector(rawState) : rawState;
  return [debouncedValue, { state }] as const;
}
