import { createAtom } from "@tanstack/store";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AsyncResult, Atom, AtomRegistry } from "./atomCompat.ts";

let registry: AtomRegistry.AtomRegistry;
beforeEach(() => {
  registry = AtomRegistry.make();
});
afterEach(() => {
  registry.dispose();
  vi.useRealTimers();
});

/** Lets the registry drop what nobody uses, and fibers go on. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** The values `atom` shows from now on, the current one first. */
function record<A>(atom: Atom.Atom<A>) {
  const values: Array<A> = [];
  const stop = registry.subscribe(atom, (value) => void values.push(value), { immediate: true });
  return { values, stop };
}

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  Option.getOrUndefined(AsyncResult.value(result));

describe("values", () => {
  it("holds a value per registry, writes it, and starts over on refresh", () => {
    const count = Atom.make(1);
    const other = AtomRegistry.make();
    const { values } = record(count);
    registry.set(count, 2);
    registry.update(count, (value) => value + 1);
    expect(registry.modify(count, (value) => [`was ${value}`, 10])).toBe("was 3");
    expect(other.get(count)).toBe(1);
    registry.refresh(count);
    expect(values).toEqual([1, 2, 3, 10, 1]);
    other.dispose();
  });

  it("computes a derived one when read, and again only once what it read changed", () => {
    const count = Atom.make(1);
    const build = vi.fn((get: Atom.AtomContext) => get(count) * 2);
    const doubled = Atom.keepAlive(Atom.make(build));
    expect(build).not.toHaveBeenCalled();
    expect([registry.get(doubled), registry.get(doubled)]).toEqual([2, 2]);
    expect(build).toHaveBeenCalledTimes(1);
    registry.set(count, 2);
    expect(build).toHaveBeenCalledTimes(1);
    expect(registry.get(doubled)).toBe(4);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("follows only what the last build read", () => {
    const which = Atom.make(true);
    const left = Atom.make("l");
    const right = Atom.make("r");
    const build = vi.fn((get: Atom.AtomContext) => (get(which) ? get(left) : get(right)));
    const { values } = record(Atom.make(build));
    registry.set(right, "r2");
    expect(build).toHaveBeenCalledTimes(1);
    registry.set(which, false);
    registry.set(left, "l2");
    expect(build).toHaveBeenCalledTimes(2);
    expect(values).toEqual(["l", "r2"]);
  });

  it("builds each atom of a stack of diamonds once per change and shows no half-changed value", () => {
    const source = Atom.make(1);
    let builds = 0;
    let top: Atom.Atom<number> = source;
    for (let level = 0; level < 12; level++) {
      const below = top;
      const left = Atom.make((get) => (builds++, get(below)));
      const right = Atom.make((get) => (builds++, get(below)));
      top = Atom.make((get) => {
        builds++;
        // Half changed, they would differ.
        expect(get(left)).toBe(get(right));
        return get(left);
      });
    }
    const { values } = record(top);
    expect(builds).toBe(36);
    registry.set(source, 2);
    // Paths would have been 2 ** 12.
    expect(builds).toBe(72);
    expect(values).toEqual([1, 2]);
  });

  it("`withEquality` keeps the old value, and those built from it, for one that equals it", () => {
    const point = Atom.withEquality(Atom.make({ x: 1 }), (a, b) => a.x === b.x);
    const first = registry.get(point);
    const build = vi.fn((get: Atom.AtomContext) => get(point).x);
    const x = record(Atom.make(build));
    registry.set(point, { x: 1 });
    expect(registry.get(point)).toBe(first);
    expect(build).toHaveBeenCalledTimes(1);
    registry.set(point, { x: 2 });
    expect(x.values).toEqual([1, 2]);
  });

  it("`withEquality` also stops a derived value from going on", () => {
    const count = Atom.make(1);
    const parity = Atom.withEquality(
      Atom.make((get) => ({ odd: get(count) % 2 === 1 })),
      (a, b) => a.odd === b.odd,
    );
    const build = vi.fn((get: Atom.AtomContext) => get(parity).odd);
    record(Atom.make(build));
    registry.set(count, 3);
    expect(build).toHaveBeenCalledTimes(1);
    registry.set(count, 4);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("throws what a build threw to who made the change, and recovers", () => {
    const count = Atom.make(1);
    const { values } = record(
      Atom.make((get) => {
        if (get(count) === 2) throw new Error("two");
        return get(count);
      }),
    );
    expect(() => registry.set(count, 2)).toThrow("two");
    registry.set(count, 3);
    expect(values).toEqual([1, 3]);
  });
});

describe("what a build is given", () => {
  it("`once` reads without depending, also on what the read atom reads", () => {
    const count = Atom.make(1);
    const doubled = Atom.make((get) => get(count) * 2);
    const build = vi.fn((get: Atom.AtomContext) => get.once(doubled) + get.once(count));
    const { values } = record(Atom.make(build));
    registry.set(count, 2);
    expect(build).toHaveBeenCalledTimes(1);
    expect(values).toEqual([3]);
  });

  it("`once` leaves the dependencies read around it alone", () => {
    const [a, b, c] = [Atom.make(1), Atom.make(10), Atom.make(100)];
    const { values } = record(Atom.make((get) => get(a) + get.once(b) + get(c)));
    registry.set(b, 20);
    registry.set(c, 200);
    registry.set(a, 2);
    expect(values).toEqual([111, 221, 222]);
  });

  it("`addFinalizer` runs before each new build, last added first", () => {
    const count = Atom.make(1);
    const events: Array<string> = [];
    record(
      Atom.make((get) => {
        const value = get(count);
        events.push(`build ${value}`);
        get.addFinalizer(() => void events.push(`first ${value}`));
        get.addFinalizer(() => void events.push(`second ${value}`));
        return value;
      }),
    );
    registry.set(count, 2);
    expect(events).toEqual(["build 1", "second 1", "first 1", "build 2"]);
  });

  it("`addFinalizer` runs when the last subscriber left", async () => {
    const torn = vi.fn();
    const atom = Atom.make((get) => {
      get.addFinalizer(torn);
      return 1;
    });
    const [first, second] = [record(atom), record(atom)];
    first.stop();
    await settled();
    expect(torn).not.toHaveBeenCalled();
    second.stop();
    await settled();
    expect(torn).toHaveBeenCalledTimes(1);
  });

  it("`setSelf` replaces the value until the next build, which `self` still sees", () => {
    const count = Atom.make(1);
    const before: Array<Option.Option<number>> = [];
    let setSelf!: (value: number) => void;
    const { values } = record(
      Atom.make((get) => {
        before.push(get.self<number>());
        setSelf = (value) => get.setSelf(value);
        return get(count);
      }),
    );
    setSelf(50);
    const outdatedSetSelf = setSelf;
    registry.set(count, 2);
    outdatedSetSelf(60);
    expect(values).toEqual([1, 50, 2]);
    expect(before).toEqual([Option.none(), Option.some(50)]);
  });

  it("`subscribe` and `mount` end with the build", async () => {
    const source = Atom.make(1);
    const heard: Array<number> = [];
    const { stop } = record(
      Atom.make((get) => {
        get.mount(source);
        get.subscribe(source, (value) => void heard.push(value));
        return null;
      }),
    );
    registry.set(source, 2);
    expect(registry.isMounted(source)).toBe(true);
    stop();
    await settled();
    registry.set(source, 3);
    expect(heard).toEqual([2]);
    expect(registry.isMounted(source)).toBe(false);
  });

  it("tells subscribers the last value when a build writes what they were just built from", () => {
    const source = Atom.make(0);
    const seen = Atom.make(0);
    const shown = record(Atom.make((get) => get(source) + get(seen)));
    record(
      Atom.make((get) => {
        get.set(seen, get(source) * 10);
        return null;
      }),
    );
    registry.set(source, 1);
    registry.set(source, 2);
    expect(shown.values.at(-1)).toBe(22);
    expect(registry.get(seen)).toBe(20);
  });
});

describe("nodes", () => {
  it("drops one that nobody uses, with what only it was built from", async () => {
    const count = Atom.make(1);
    const doubled = Atom.make((get) => get(count) * 2);
    const { stop } = record(doubled);
    registry.set(count, 5);
    expect(registry.getNodes().size).toBe(2);
    stop();
    await settled();
    expect(registry.getNodes().size).toBe(0);
    expect(registry.get(count)).toBe(1);
  });

  it("keeps one until it was used when tasks run at once", () => {
    registry = AtomRegistry.make({
      scheduleTask: (task) => {
        task();
        return () => {};
      },
    });
    const count = Atom.make(1);
    const { values } = record(Atom.make((get) => get(count) * 2));
    registry.set(count, 2);
    expect(values).toEqual([2, 4]);
  });

  it("`keepAlive` keeps one", async () => {
    const count = Atom.keepAlive(Atom.make(1));
    registry.set(count, 5);
    await settled();
    expect(registry.get(count)).toBe(5);
  });

  it("`setIdleTTL` tears one down once that time has passed unused", () => {
    vi.useFakeTimers();
    registry = AtomRegistry.make({ timeoutResolution: 10 });
    const torn = vi.fn();
    const atom = Atom.make((get) => {
      get.addFinalizer(torn);
      return 1;
    }).pipe(Atom.setIdleTTL(1000));
    record(atom).stop();
    vi.advanceTimersByTime(900);
    expect(torn).not.toHaveBeenCalled();
    // Used again, its time starts over.
    record(atom).stop();
    vi.advanceTimersByTime(900);
    expect(torn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(torn).toHaveBeenCalledTimes(1);
    expect(registry.getNodes().size).toBe(0);
  });

  it("`setIdleTTL` without an end keeps it alive", () => {
    expect(Atom.setIdleTTL(Atom.make(1), "Infinity").keepAlive).toBe(true);
  });

  it("`defaultIdleTTL` goes for atoms that set none", () => {
    vi.useFakeTimers();
    registry = AtomRegistry.make({ defaultIdleTTL: 400 });
    record(Atom.make(1)).stop();
    vi.advanceTimersByTime(300);
    expect(registry.getNodes().size).toBe(1);
    vi.advanceTimersByTime(700);
    expect(registry.getNodes().size).toBe(0);
  });

  it("`peek` and `isMounted` make no node and compute nothing", () => {
    const build = vi.fn(() => 1);
    const atom = Atom.keepAlive(Atom.make(build));
    expect(registry.peek(atom)).toEqual(Option.none());
    expect(registry.isMounted(atom)).toBe(false);
    expect(registry.getNodes().size).toBe(0);
    registry.get(atom);
    registry.refresh(atom);
    expect(registry.peek(atom)).toEqual(Option.some(1));
    expect(registry.isMounted(atom)).toBe(false);
    const stop = registry.mount(atom);
    expect(registry.isMounted(atom)).toBe(true);
    stop();
  });

  it("`defer` runs a task after nodes that nobody uses are dropped", async () => {
    const atom = Atom.make(1);
    registry.get(atom);
    let nodes = -1;
    registry.defer(() => {
      nodes = registry.getNodes().size;
    });
    expect(nodes).toBe(-1);
    await settled();
    expect(nodes).toBe(0);
  });

  it("`dispose` tears everything down and refuses more", () => {
    const torn = vi.fn();
    const atom = Atom.make((get) => {
      get.addFinalizer(torn);
      return 1;
    });
    record(atom);
    registry.dispose();
    expect(torn).toHaveBeenCalledTimes(1);
    expect(() => registry.get(atom)).toThrow("disposed");
  });

  it("`initialValues` start plain and derived atoms", () => {
    const count = Atom.make(1);
    const load = Atom.make(() => "loaded");
    registry = AtomRegistry.make({
      initialValues: [Atom.initialValue(count, 7), Atom.initialValue(load, "given")],
    });
    expect([registry.get(count), registry.get(load)]).toEqual([7, "given"]);
    registry.refresh(load);
    expect(registry.get(load)).toBe("loaded");
  });
});

describe("combinators", () => {
  it("`family` makes one atom per argument, by what the argument equals", () => {
    const make = vi.fn((key: { readonly id: number } | string) => Atom.make(key));
    const atoms = Atom.family(make);
    expect(atoms("a")).toBe(atoms("a"));
    expect(atoms({ id: 1 })).toBe(atoms({ id: 1 }));
    expect(atoms({ id: 1 })).not.toBe(atoms({ id: 2 }));
    expect(make).toHaveBeenCalledTimes(3);
  });

  it("`transform` passes writes and refreshes on, and `map` maps", () => {
    const count = Atom.make(1);
    const { values } = record(count);
    const text = Atom.map(count, (value) => `#${value}`);
    const shown = record(text);
    registry.set(text, 5);
    registry.refresh(text);
    expect(values).toEqual([1, 5, 1]);
    expect(shown.values).toEqual(["#1", "#5", "#1"]);
    expect(
      Atom.isWritable(
        Atom.map(
          Atom.readable(() => 1),
          String,
        ),
      ),
    ).toBe(false);
  });

  it("`transform` with `initialValueTarget` has an initial value go to the atom it names", () => {
    const load = Atom.make((): string => "loaded");
    const pass = (get: Atom.AtomContext, atom: Atom.Atom<string>) => get(atom);
    const outer = load.pipe(Atom.transform(pass, { initialValueTarget: load }), (inner) =>
      Atom.transform(inner, pass, { initialValueTarget: inner }),
    );
    expect(outer.initialValueTarget).toBe(load);
    registry = AtomRegistry.make({ initialValues: [[outer, "given"]] });
    expect([registry.get(load), registry.get(outer)]).toEqual(["given", "given"]);
  });

  it("`batch` tells of several changes once, also when it throws, and reads see them", () => {
    const [a, b] = [Atom.make(1), Atom.make(10)];
    const sum = Atom.make((get) => get(a) + get(b));
    const { values } = record(sum);
    Atom.batch(() => {
      registry.set(a, 2);
      Atom.batch(() => registry.set(b, 20));
      expect(registry.get(sum)).toBe(22);
      expect(values).toEqual([11]);
    });
    expect(() =>
      Atom.batch(() => {
        registry.set(a, 3);
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(values).toEqual([11, 22, 23]);
  });

  it("`swr` asks again for a stale answer on mount and on focus, showing it meanwhile", async () => {
    let asked = 0;
    const load = Atom.keepAlive(Atom.make(Effect.sync(() => ++asked)));
    const focus = Atom.make(0);
    const fresh = Atom.swr(load, { staleTime: "1 hour" });
    const stale = Atom.swr(load, {
      staleTime: 0,
      revalidateOnFocus: true,
      focusSignal: focus,
    });
    record(fresh).stop();
    record(fresh).stop();
    await settled();
    expect(asked).toBe(1);
    const { values } = record(stale);
    expect(values.map(valueOf)).toEqual([1]);
    await settled();
    expect(asked).toBe(2);
    registry.set(focus, 1);
    expect(asked).toBe(3);
    expect(valueOf(values.at(-1)!)).toBe(3);
  });

  it("`swr` with `revalidateOnMount: false` leaves the first stale answer alone", async () => {
    let asked = 0;
    const load = Atom.keepAlive(Atom.make(Effect.sync(() => ++asked)));
    registry.get(load);
    record(Atom.swr(load, { staleTime: 0, revalidateOnMount: false }));
    await settled();
    expect(asked).toBe(1);
  });

  it("`withRefresh` refreshes while in use", () => {
    vi.useFakeTimers();
    let builds = 0;
    const { stop } = record(
      Atom.withRefresh(
        Atom.make(() => ++builds),
        100,
      ),
    );
    vi.advanceTimersByTime(250);
    expect(builds).toBe(3);
    stop();
    vi.advanceTimersByTime(500);
    expect(builds).toBe(3);
  });
});

describe("effects and streams", () => {
  it("shows an effect that needs no waiting at once, and a failure with the last success", () => {
    const fails = Atom.make(false);
    const atom = Atom.make((get) => (get(fails) ? Effect.fail("bad") : Effect.succeed(1)));
    const { values } = record(atom);
    registry.set(fails, true);
    expect(values.map((value) => value._tag)).toEqual(["Success", "Failure"]);
    expect(values[1]!.waiting).toBe(false);
    expect(valueOf(values[1]!)).toBe(1);
  });

  it("closes the effect's scope when the atom is built again or dropped", async () => {
    const events: Array<string> = [];
    const atom = Atom.make(
      Effect.acquireRelease(
        Effect.sync(() => void events.push("open")),
        () => Effect.sync(() => void events.push("close")),
      ),
    );
    const { stop } = record(atom);
    registry.refresh(atom);
    expect(events).toEqual(["open", "close", "open"]);
    stop();
    await settled();
    expect(events).toEqual(["open", "close", "open", "close"]);
  });

  it("`result` waits for the answer of another atom", async () => {
    const answer = Deferred.makeUnsafe<number>();
    const first = Atom.make(Deferred.await(answer));
    const { values } = record(
      Atom.make((get) => Effect.map(get.result(first), (value) => value + 1)),
    );
    expect(values.map((value) => value._tag)).toEqual(["Initial"]);
    Effect.runSync(Deferred.succeed(answer, 1));
    await settled();
    expect(valueOf(values.at(-1)!)).toBe(2);
  });

  it("`getResult` resolves with the first answer", async () => {
    const answer = Deferred.makeUnsafe<number>();
    const result = Effect.runPromise(
      AtomRegistry.getResult(registry, Atom.make(Deferred.await(answer))),
    );
    Effect.runSync(Deferred.succeed(answer, 4));
    expect(await result).toBe(4);
  });

  it("`toStream` gives the value now and each later one", async () => {
    const count = Atom.make(1);
    const values = Effect.runPromise(
      AtomRegistry.toStream(registry, count).pipe(Stream.take(2), Stream.runCollect),
    );
    await settled();
    registry.set(count, 2);
    expect([...(await values)]).toEqual([1, 2]);
    await settled();
    expect(registry.isMounted(count)).toBe(false);
  });
});

describe("runtime", () => {
  class Counter extends Context.Service<Counter, { readonly next: () => number }>()(
    "test/Counter",
  ) {}

  /** A layer that says when it is built and torn down. */
  function counterLayer() {
    const events: Array<string> = [];
    let count = 0;
    const layer = Layer.effect(
      Counter,
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push("up");
          return { next: () => ++count };
        }),
        () => Effect.sync(() => void events.push("down")),
      ),
    );
    return { layer, events };
  }
  const next = Effect.map(Counter, (counter) => counter.next());

  it("runs effects with the layer, builds it once, and tears it down after the last", async () => {
    const { layer, events } = counterLayer();
    const runtime = Atom.runtime(layer);
    const first = runtime.atom(next);
    const [a, b] = [record(first), record(runtime.atom(() => next))];
    expect([valueOf(a.values[0]!), valueOf(b.values[0]!)]).toEqual([1, 2]);
    registry.refresh(first);
    expect(valueOf(a.values.at(-1)!)).toBe(3);
    expect(events).toEqual(["up"]);
    a.stop();
    await settled();
    expect(events).toEqual(["up"]);
    b.stop();
    await settled();
    expect(events).toEqual(["up", "down"]);
  });

  it("shares a layer between runtimes, and builds it again when the runtime is refreshed", async () => {
    const { layer, events } = counterLayer();
    const [first, second] = [Atom.runtime(layer), Atom.runtime(layer)];
    const shown = record(first.atom(next));
    const other = record(second.atom(next));
    expect(events).toEqual(["up"]);
    other.stop();
    await settled();
    expect(events).toEqual(["up"]);
    registry.refresh(first);
    await settled();
    expect(events.filter((event) => event === "up")).toHaveLength(2);
    expect(shown.values.at(-1)!._tag).toBe("Success");
    shown.stop();
    await settled();
    expect(events.filter((event) => event === "down")).toHaveLength(2);
  });

  it("shows the failure of the layer in its atoms", () => {
    const runtime = Atom.runtime(Layer.effect(Counter, Effect.fail("no counter")));
    const { values } = record(runtime.atom(next));
    expect(values[0]!._tag).toBe("Failure");
    expect(AsyncResult.toExit(values[0]!)).toEqual(Exit.fail("no counter"));
  });

  it("waits for a layer that takes time", async () => {
    const ready = Deferred.makeUnsafe<void>();
    const { layer } = counterLayer();
    const runtime = Atom.runtime(Layer.unwrap(Effect.as(Deferred.await(ready), layer)));
    const { values } = record(runtime.atom(next));
    expect(values.map((value) => [value._tag, value.waiting])).toEqual([["Initial", true]]);
    Effect.runSync(Deferred.succeed(ready, undefined));
    await settled();
    expect(valueOf(values.at(-1)!)).toBe(1);
  });

  it("interrupts a running effect on unmount, and on refresh before running it again", async () => {
    const events: Array<string> = [];
    const atom = Atom.runtime(counterLayer().layer).atom(
      Effect.flatMap(next, (run) => {
        events.push(`start ${run}`);
        return Effect.onInterrupt(Effect.never, () =>
          Effect.sync(() => void events.push(`interrupt ${run}`)),
        );
      }),
    );
    const { stop } = record(atom);
    registry.refresh(atom);
    await settled();
    expect(events.toSorted()).toEqual(["interrupt 1", "start 1", "start 2"]);
    stop();
    await settled();
    expect(events.at(-1)).toBe("interrupt 2");
  });

  it("shows a stream's values as waiting, the last as done, and interrupts it on unmount", async () => {
    const queue = Effect.runSync(Queue.unbounded<number, Cause.Done>());
    let ended = 0;
    const runtime = Atom.runtime(counterLayer().layer);
    const numbers = Stream.fromQueue(queue).pipe(
      Stream.mapEffect((value) => Effect.as(Counter, value)),
      Stream.ensuring(Effect.sync(() => void ended++)),
    );
    const { values, stop } = record(runtime.atom(numbers));
    for (const value of [1, 2]) {
      Queue.offerUnsafe(queue, value);
      await settled();
      expect([valueOf(values.at(-1)!), values.at(-1)!.waiting]).toEqual([value, true]);
    }
    Effect.runSync(Queue.end(queue));
    await settled();
    expect([valueOf(values.at(-1)!), values.at(-1)!.waiting]).toEqual([2, false]);
    expect(ended).toBe(1);
    stop();

    const endless = record(
      runtime.atom(() => Stream.never.pipe(Stream.ensuring(Effect.sync(() => void ended++)))),
    );
    await settled();
    expect(ended).toBe(1);
    endless.stop();
    await settled();
    expect(ended).toBe(2);
  });

  it("fails for a stream that ends without a value", async () => {
    const { values } = record(Atom.runtime(Layer.empty).atom(Stream.empty));
    await settled();
    expect(values.at(-1)!._tag).toBe("Failure");
  });
});

// `atomNode.ts` works on these fields of the store, so an update that changes them shows here.
describe("the store's graph", () => {
  it("links observers in a list, marks outdated ones, and notifies a watching one", () => {
    interface Internals {
      flags: number;
      subs?: { readonly dep: unknown; readonly sub: unknown; readonly nextSub: unknown };
      subsTail?: unknown;
    }
    const source = createAtom(1);
    const doubled = createAtom(() => source.get() * 2);
    doubled.subscribe(() => {});
    const node = doubled as unknown as Internals;
    expect(node.subs).toBe(node.subsTail);
    expect(node.subs!.dep).toBe(doubled);
    expect(node.subs!.nextSub).toBeUndefined();

    const notify = vi.fn();
    const watcher = { flags: 2, notify };
    const link = {
      version: -1,
      dep: doubled,
      sub: watcher,
      prevSub: undefined,
      nextSub: undefined,
    };
    const loose = doubled as unknown as { subs: unknown; subsTail: unknown };
    loose.subs = loose.subsTail = link;
    expect(node.flags & 48).toBe(0);
    source.set(2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(node.flags & 48).not.toBe(0);
    expect(doubled.get()).toBe(4);
    expect(node.flags & 48).toBe(0);
  });
});
