import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Minimal hook harness so `useDebouncedValue` can be exercised under fake timers in Node unit tests.
const hookState = vi.hoisted(() => {
  let stateValue: unknown;
  let hasState = false;
  let effectCleanup: (() => void) | undefined;
  let lastDeps: readonly unknown[] | undefined;
  let pendingEffect: (() => (() => void) | void) | undefined;

  return {
    reset() {
      effectCleanup?.();
      effectCleanup = undefined;
      stateValue = undefined;
      hasState = false;
      lastDeps = undefined;
      pendingEffect = undefined;
    },
    useState<T>(initial: T): [T, (next: T) => void] {
      if (!hasState) {
        stateValue = initial;
        hasState = true;
      }
      return [
        stateValue as T,
        (next: T) => {
          stateValue = next;
        },
      ];
    },
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const changed =
        lastDeps === undefined ||
        deps === undefined ||
        deps.length !== lastDeps.length ||
        deps.some((dep, index) => !Object.is(dep, lastDeps![index]));
      if (changed) {
        lastDeps = deps;
        pendingEffect = effect;
      }
    },
    flushEffects() {
      if (!pendingEffect) return;
      const run = pendingEffect;
      pendingEffect = undefined;
      effectCleanup?.();
      const cleanup = run();
      effectCleanup = typeof cleanup === "function" ? cleanup : undefined;
    },
    unmount() {
      effectCleanup?.();
      effectCleanup = undefined;
    },
  };
});

vi.mock("react", () => ({
  useState: hookState.useState,
  useEffect: hookState.useEffect,
}));

import { Debouncer, useDebouncedValue, type DebouncerState } from "./debounce";

describe("Debouncer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defers execution until wait ms have elapsed", () => {
    const fn = vi.fn();
    const debouncer = new Debouncer(fn, { wait: 200 });

    debouncer.maybeExecute("hello");
    vi.advanceTimersByTime(199);
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("hello");
  });

  it("coalesces rapid calls and passes the latest arguments", () => {
    const fn = vi.fn();
    const debouncer = new Debouncer(fn, { wait: 150 });

    debouncer.maybeExecute("a", 1);
    vi.advanceTimersByTime(100);
    debouncer.maybeExecute("b", 2);
    vi.advanceTimersByTime(100);
    expect(fn).not.toHaveBeenCalled();

    debouncer.maybeExecute("c", 3);
    vi.advanceTimersByTime(150);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("c", 3);
  });

  it("cancels pending execution", () => {
    const fn = vi.fn();
    const debouncer = new Debouncer(fn, { wait: 100 });

    debouncer.maybeExecute("pending");
    vi.advanceTimersByTime(50);
    debouncer.cancel();
    vi.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalled();

    debouncer.flush();
    expect(fn).not.toHaveBeenCalled();
  });

  it("flushes pending execution immediately and ignores idle flush", () => {
    const fn = vi.fn();
    const debouncer = new Debouncer(fn, { wait: 500 });

    debouncer.flush();
    expect(fn).not.toHaveBeenCalled();

    debouncer.maybeExecute("first");
    debouncer.maybeExecute("latest");
    debouncer.flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("latest");

    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("useDebouncedValue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hookState.reset();
  });

  afterEach(() => {
    hookState.reset();
    vi.useRealTimers();
  });

  function renderHook<T>(value: T, wait: number): readonly [T, { readonly state: DebouncerState }];
  function renderHook<T, S>(
    value: T,
    wait: number,
    selector: (state: DebouncerState) => S,
  ): readonly [T, { readonly state: S }];
  function renderHook<T, S = DebouncerState>(
    value: T,
    wait: number,
    selector?: (state: DebouncerState) => S,
  ) {
    const result = selector
      ? useDebouncedValue(value, { wait }, selector)
      : useDebouncedValue(value, { wait });
    hookState.flushEffects();
    return result;
  }

  it("tracks isPending transitions and updates after wait ms", () => {
    const selector = (state: { readonly isPending: boolean }) => ({ isPending: state.isPending });

    const [initial, initialDebouncer] = renderHook("#1", 450, selector);
    expect(initial).toBe("#1");
    expect(initialDebouncer.state).toEqual({ isPending: false });

    const [pending1, debouncer1] = renderHook("#12", 450, selector);
    expect(pending1).toBe("#1");
    expect(debouncer1.state).toEqual({ isPending: true });

    vi.advanceTimersByTime(300);
    const [pending2, debouncer2] = renderHook("#123", 450, selector);
    expect(pending2).toBe("#1");
    expect(debouncer2.state).toEqual({ isPending: true });

    vi.advanceTimersByTime(449);
    const [stillPending, stillDebouncer] = renderHook("#123", 450, selector);
    expect(stillPending).toBe("#1");
    expect(stillDebouncer.state).toEqual({ isPending: true });

    vi.advanceTimersByTime(1);
    const [settled, settledDebouncer] = renderHook("#123", 450, selector);
    expect(settled).toBe("#123");
    expect(settledDebouncer.state).toEqual({ isPending: false });
  });

  it("clears pending state when value reverts before wait expires", () => {
    renderHook("alpha", 300);
    const [, pending] = renderHook("beta", 300);
    expect(pending.state.isPending).toBe(true);

    vi.advanceTimersByTime(150);
    const [reverted, revertedDebouncer] = renderHook("alpha", 300);
    expect(reverted).toBe("alpha");
    expect(revertedDebouncer.state.isPending).toBe(false);

    vi.advanceTimersByTime(300);
    const [afterWait, afterDebouncer] = renderHook("alpha", 300);
    expect(afterWait).toBe("alpha");
    expect(afterDebouncer.state.isPending).toBe(false);
  });

  it("cancels pending timer on unmount", () => {
    renderHook("a", 200);
    renderHook("b", 200);
    hookState.unmount();
    vi.advanceTimersByTime(500);

    // State was never mutated by the cancelled timer.
    const [value] = useDebouncedValue("a", { wait: 200 });
    expect(value).toBe("a");
  });
});
