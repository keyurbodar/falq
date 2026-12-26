import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  AsyncState,
  atomFamily,
  batch,
  computed,
  isObserved,
  Opt,
  ReactiveRegistry,
  type Signal,
  signal,
  SignalMap,
} from "./index.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("signal", () => {
  it("tells subscribers of each change and of nothing else", () => {
    const count = signal(1);
    const seen: Array<number> = [];
    const stop = count.subscribe((value) => seen.push(value));
    count.set(2);
    count.set(2);
    count.set((previous) => previous + 1);
    stop();
    count.set(9);
    expect(seen).toEqual([2, 3]);
    expect(count.get()).toBe(9);
  });

  it("compares with `equals` and keeps the old value when it matches", () => {
    const first = { id: 1 };
    const row = signal(first, { equals: (a, b) => a.id === b.id });
    const listener = vi.fn();
    row.subscribe(listener);
    row.set({ id: 1 });
    expect(row.get()).toBe(first);
    row.set({ id: 2 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("holds undefined and functions as it does any value", () => {
    const maybe = signal<number | undefined>(undefined);
    const listener = vi.fn();
    maybe.subscribe(listener);
    maybe.set(undefined);
    expect(listener).not.toHaveBeenCalled();
    maybe.set(1);
    maybe.set(undefined);
    expect(listener.mock.calls).toEqual([[1], [undefined]]);

    const one = () => 1;
    const two = () => 2;
    const callback = signal(one);
    expect(callback.get()).toBe(one);
    callback.set(() => two);
    expect(callback.get()).toBe(two);
  });
});

describe("computed", () => {
  it("computes when read, and again only after a change", () => {
    const base = signal(2);
    const fn = vi.fn(() => base.get() * 2);
    const double = computed(fn);
    expect(fn).not.toHaveBeenCalled();
    expect([double.get(), double.get()]).toEqual([4, 4]);
    expect(fn).toHaveBeenCalledTimes(1);
    base.set(3);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(double.get()).toBe(6);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("computes once per batch that changes several of its sources", () => {
    const a = signal(1);
    const b = signal(10);
    const fn = vi.fn(() => a.get() + b.get());
    const c = computed(fn);
    const seen: Array<number> = [];
    c.subscribe((value) => seen.push(value));
    fn.mockClear();
    batch(() => {
      a.set(2);
      b.set(20);
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([22]);
  });

  it("computes the tip of a diamond once and never from half of it", () => {
    const root = signal(1);
    const left = computed(() => root.get() + 1);
    const right = computed(() => root.get() * 10);
    const pairs: Array<string> = [];
    const tip = computed(() => {
      const pair = `${left.get()}:${right.get()}`;
      pairs.push(pair);
      return pair;
    });
    const listener = vi.fn();
    tip.subscribe(listener);
    root.set(2);
    expect(pairs).toEqual(["2:10", "3:20"]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops a change that makes no difference", () => {
    const count = signal(1);
    const parity = computed(() => ({ odd: count.get() % 2 === 1 }), {
      equals: (a, b) => a.odd === b.odd,
    });
    const below = vi.fn(() => parity.get().odd);
    const listener = vi.fn();
    computed(below).subscribe(listener);
    below.mockClear();
    count.set(3);
    expect(below).not.toHaveBeenCalled();
    count.set(4);
    expect(listener.mock.calls).toEqual([[false]]);
  });

  it("gets its previous value, and follows only what it read last", () => {
    const useA = signal(true);
    const a = signal(1);
    const b = signal(100);
    const fn = vi.fn((previous?: number) => (previous ?? 0) + (useA.get() ? a.get() : b.get()));
    const total = computed(fn);
    total.subscribe(() => {});
    useA.set(false);
    expect(total.get()).toBe(101);
    fn.mockClear();
    a.set(2);
    expect(fn).not.toHaveBeenCalled();
  });

  it("throws what it threw at every read, and recovers", () => {
    const broken = signal(true);
    const value = computed(() => {
      if (broken.get()) throw new Error("no");
      return 1;
    });
    expect(() => value.get()).toThrow("no");
    expect(() => value.get()).toThrow("no");
    const listener = vi.fn();
    const onError = vi.fn();
    value.subscribe(listener, onError);
    broken.set(false);
    expect(value.get()).toBe(1);
    broken.set(true);
    expect(listener.mock.calls).toEqual([[1]]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("atomFamily", () => {
  it("makes one entry per key", () => {
    const factory = vi.fn((key: { id: string }) => signal(key.id));
    const family = atomFamily(factory, { keyOf: ({ id }) => id });
    expect(family({ id: "a" })).toBe(family({ id: "a" }));
    expect(family({ id: "b" })).not.toBe(family({ id: "a" }));
    expect(factory).toHaveBeenCalledTimes(2);
    expect(family.size).toBe(2);
  });

  it("drops the least recently used past `maxEntries`, but none that is observed", () => {
    const family = atomFamily((key: string) => signal(key), { maxEntries: 2 });
    const stop = family("watched").subscribe(() => {});
    family("a");
    family("b");
    expect(["watched", "a", "b"].map(family.has)).toEqual([true, false, true]);
    stop();
    family("c");
    family("d");
    expect(["watched", "b", "c", "d"].map(family.has)).toEqual([false, false, true, true]);
    expect(family.size).toBe(2);
  });

  it("keeps a new entry when all others are observed", () => {
    const family = atomFamily((key: string) => signal(key), { maxEntries: 1 });
    family("watched").subscribe(() => {});
    const added = family("new");
    expect(family("new")).toBe(added);
  });

  it("drops entries idle for `idleTtlMs`", () => {
    vi.useFakeTimers({ now: 0 });
    const family = atomFamily((key: string) => signal(key), { idleTtlMs: 1_000 });
    family("idle");
    family("used");
    family("watched").subscribe(() => {});
    vi.setSystemTime(900);
    family("used");
    vi.setSystemTime(1_500);
    family("new");
    expect(["idle", "used", "watched", "new"].map(family.has)).toEqual([false, true, true, true]);
    vi.setSystemTime(9_000);
    family.sweep();
    expect(["used", "watched", "new"].map(family.has)).toEqual([false, true, false]);
  });

  it("unlinks a dropped computed from what it read", () => {
    const source = signal(1);
    const family = atomFamily((by: number) => computed(() => source.get() * by), { maxEntries: 1 });
    const double = family(2);
    expect(double.get()).toBe(2);
    expect(isObserved(source)).toBe(true);
    family(3);
    expect(isObserved(source)).toBe(false);
    source.set(5);
    expect(double.get()).toBe(10);
  });
});

describe("SignalMap", () => {
  it("tells of a key's own changes, before and after it exists", () => {
    const map = new SignalMap<string, number>();
    const a: Array<number | undefined> = [];
    const other = vi.fn();
    map.signal("a").subscribe((value) => a.push(value));
    map.signal("b").subscribe(other);
    map.set("a", 1).set("a", 1).set("a", 2);
    map.delete("a");
    expect(a).toEqual([1, 2, undefined]);
    expect(other).not.toHaveBeenCalled();
  });

  it("replaces its entries as one change that skips the same ones", () => {
    const map = new SignalMap<string, number>();
    map.set("a", 1).set("b", 1).set("c", 1);
    const seen: Array<string> = [];
    for (const key of ["a", "b", "c"]) {
      map.signal(key).subscribe((value) => seen.push(`${key}=${value}`));
    }
    const all: Array<ReadonlyArray<number>> = [];
    map.all.subscribe((values) => all.push(values));
    map.replace([
      ["c", 3],
      ["a", 1],
    ]);
    expect(seen.toSorted()).toEqual(["b=undefined", "c=3"]);
    expect(all).toEqual([[3, 1]]);
    expect([...map.keys()]).toEqual(["c", "a"]);
  });

  it("moves a touched key to the end without telling anyone", () => {
    const map = new SignalMap<string, number>();
    map.set("a", 1).set("b", 2);
    const listener = vi.fn();
    map.signal("a").subscribe(listener);
    map.all.subscribe(listener);
    map.touch("a");
    expect([...map.keys()]).toEqual(["b", "a"]);
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps a held signal right after thousands of other keys were read", () => {
    const map = new SignalMap<string, number>();
    const held = map.signal("held");
    const through = computed(() => map.signal("computed").get());
    expect([held.get(), through.get()]).toEqual([undefined, undefined]);
    for (let index = 0; index < 5_000; index++) map.signal(`k${index}`).get();
    map.set("held", 1).set("computed", 2);
    expect([held.get(), through.get()]).toEqual([1, 2]);
  });
});

describe("ReactiveRegistry", () => {
  it("gets, sets, follows and lets go", () => {
    const registry = new ReactiveRegistry();
    const a = signal(1);
    const b = signal(1);
    const seenA: Array<number> = [];
    const seenB = vi.fn();
    registry.subscribe(a, (value) => seenA.push(value), { immediate: true });
    registry.subscribe(b, seenB);
    registry.set(a, 2);
    registry.set(a, (previous) => previous + 1);
    expect(registry.get(a)).toBe(3);
    expect(seenA).toEqual([1, 2, 3]);
    expect(seenB).not.toHaveBeenCalled();
    registry.dispose();
    registry.set(a, 4);
    expect(seenA).toEqual([1, 2, 3]);
    expect(isObserved(a)).toBe(false);
  });

  it("mounts a computed and refreshes it on demand", () => {
    const registry = new ReactiveRegistry();
    let outside = 1;
    const value = computed(() => outside);
    const unmount = registry.mount(value);
    expect(isObserved(value)).toBe(true);
    const listener = vi.fn();
    registry.subscribe(value, listener);
    outside = 2;
    expect(registry.get(value)).toBe(1);
    registry.refresh(value);
    expect(registry.get(value)).toBe(2);
    registry.refresh(value);
    expect(listener.mock.calls).toEqual([[2]]);
    unmount();
    registry.dispose();
    expect(isObserved(value)).toBe(false);
  });
});

describe("AsyncState", () => {
  it("tells its states apart", () => {
    const states = [
      AsyncState.initial<number, string>(),
      AsyncState.pending<number, string>(),
      AsyncState.success<number, string>(1),
      AsyncState.failure<string, number>("no"),
    ];
    expect(states.map(AsyncState.isInitial)).toEqual([true, false, false, false]);
    expect(states.map(AsyncState.isPending)).toEqual([false, true, false, false]);
    expect(states.map(AsyncState.isSuccess)).toEqual([false, false, true, false]);
    expect(states.map(AsyncState.isFailure)).toEqual([false, false, false, true]);
    expect(states.map((state) => AsyncState.getOrElse(state, () => 0))).toEqual([0, 0, 1, 0]);
  });

  it("keeps the last success while loading again and after failing", () => {
    const loaded = AsyncState.success<number, string>(1);
    const failed = AsyncState.failure("no", AsyncState.pending(loaded));
    expect(AsyncState.isFailure(failed) && failed.error).toBe("no");
    expect(AsyncState.getOrElse(failed, () => 0)).toBe(1);
  });
});

describe("Opt", () => {
  it("holds a value or none", () => {
    const some = Opt.some(1);
    const none = Opt.none<number>();
    expect([Opt.isSome(some), Opt.isNone(some)]).toEqual([true, false]);
    expect([Opt.isSome(none), Opt.isNone(none)]).toEqual([false, true]);
    expect([Opt.getOrNull(some), Opt.getOrNull(none)]).toEqual([1, null]);
    expect([Opt.getOrUndefined(some), Opt.getOrUndefined(none)]).toEqual([1, undefined]);
    expect([Opt.getOrElse(some, () => 0), Opt.getOrElse(none, () => 0)]).toEqual([1, 0]);
    expect(Opt.fromUndefinedOr(undefined)).toEqual(none);
    expect(Opt.fromUndefinedOr(null)).toEqual(Opt.some(null));
  });
});

describe("scaling", () => {
  const THREADS = 200;
  const TOKENS = 50_000;

  function stream() {
    const threads: ReadonlyArray<Signal<string>> = Array.from({ length: THREADS }, () =>
      signal(""),
    );
    const runs = threads.map(() => 0);
    threads.forEach((thread, index) => thread.subscribe(() => void runs[index]!++));
    const startedAt = performance.now();
    for (let token = 0; token < TOKENS; token++) threads[0]!.set((text) => `${text}x`);
    const tookMs = performance.now() - startedAt;
    return { runs, tookMs, length: threads[0]!.get().length };
  }

  it("wakes only the streaming thread's subscriber, in under 50 ms", () => {
    const rounds = [stream(), stream(), stream()];
    for (const { runs, length } of rounds) {
      expect(length).toBe(TOKENS);
      expect(runs[0]).toBe(TOKENS);
      expect(runs.slice(1).every((count) => count === 0)).toBe(true);
    }
    const times = rounds.map(({ tookMs }) => tookMs);
    console.info(
      `${THREADS} threads, ${TOKENS} tokens: ${times.map((ms) => ms.toFixed(1)).join(", ")} ms`,
    );
    // The best round, as other test files share the machine.
    expect(Math.min(...times)).toBeLessThan(50);
  });
});

it("imports nothing of Effect", () => {
  const dir = new URL("./", import.meta.url);
  // Atoms run effects. The signals below them are to work without.
  const sources = readdirSync(dir).filter(
    (name) =>
      name.endsWith(".ts") &&
      !/^(async(Result)|atom(Compat|Node|Registry)?)(\.test)?\.ts$/.test(name),
  );
  expect(sources).toContain("signal.ts");
  for (const name of sources) {
    expect(readFileSync(new URL(name, dir), "utf8")).not.toMatch(/from "@?effect[/"]/);
  }
});
