import { expect, it, vi } from "vite-plus/test";

const useSyncExternalStore = vi.hoisted(() =>
  vi.fn((_subscribe: (onChange: () => void) => () => void, getSnapshot: () => unknown) =>
    getSnapshot(),
  ),
);
// Hooks only run in a renderer, which this package has none of.
vi.mock("react", () => ({ useCallback: (fn: unknown) => fn, useSyncExternalStore }));

import { computed, signal } from "./index.ts";
import { useSignalValue } from "./react.ts";

it("gives React the value, and says when it changes or starts to throw", () => {
  const count = signal(1);
  const checked = computed(() => {
    if (count.get() < 0) throw new Error("negative");
    return count.get() * 2;
  });
  expect(useSignalValue(checked)).toBe(2);
  const [subscribe, getSnapshot] = useSyncExternalStore.mock.calls[0]!;
  const onChange = vi.fn();
  const stop = subscribe(onChange);
  count.set(2);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(getSnapshot()).toBe(4);
  count.set(-1);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(getSnapshot).toThrow("negative");
  stop();
  count.set(3);
  expect(onChange).toHaveBeenCalledTimes(2);
});
