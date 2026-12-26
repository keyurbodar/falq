import { act, createElement, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Atom, AtomRegistry, computed, signal } from "./index.ts";
import {
  RegistryContext,
  type SetAtom,
  useAtom,
  useAtomMount,
  useAtomRefresh,
  useAtomSet,
  useAtomSubscribe,
  useAtomValue,
  useSignalValue,
} from "./react.ts";

/** What React asks of the element it renders into, as long as components render nothing. */
function fakeContainer(): Element {
  const listens = { addEventListener() {}, removeEventListener() {} };
  const document = { ...listens, nodeType: 9, activeElement: null };
  return {
    ...listens,
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    firstChild: null,
    lastChild: null,
    textContent: "",
  } as unknown as Element;
}

let registry: AtomRegistry.AtomRegistry;
let root: Root;
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  consoleError = vi.spyOn(console, "error");
  registry = AtomRegistry.make();
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  registry.dispose();
  // React reports misuse, such as an update while another component renders, only here.
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
  vi.unstubAllGlobals();
});

/** Renders components that run `hooks`, one each. */
const render = (...hooks: ReadonlyArray<() => void>) =>
  act(async () =>
    root.render(
      createElement(
        RegistryContext.Provider,
        { value: registry },
        ...hooks.map((hook): ReactNode => {
          const Component = () => {
            hook();
            return null;
          };
          return createElement(Component, { key: hooks.indexOf(hook) });
        }),
      ),
    ),
  );

describe("useSignalValue", () => {
  it("renders again when the value changes", async () => {
    const count = signal(1);
    const doubled = computed(() => count.get() * 2);
    const seen: Array<number> = [];
    await render(() => void seen.push(useSignalValue(doubled)));
    await act(async () => count.set(2));
    await act(async () => count.set(2));
    expect(seen).toEqual([2, 4]);
  });
});

describe("RegistryContext", () => {
  it("has a registry without a provider", async () => {
    const count = Atom.make(3);
    const seen: Array<number> = [];
    const Component = () => {
      seen.push(useAtomValue(count));
      return null;
    };
    await act(async () => root.render(createElement(Component)));
    expect(seen).toEqual([3]);
  });

  it("changes which registry the hooks use", async () => {
    const count = Atom.make(0);
    const other = AtomRegistry.make();
    registry.set(count, 1);
    const stop = other.mount(count);
    other.set(count, 2);
    const seen: Array<number> = [];
    const Component = () => {
      seen.push(useAtomValue(count));
      return null;
    };
    const show = (value: AtomRegistry.AtomRegistry) =>
      act(async () =>
        root.render(createElement(RegistryContext.Provider, { value }, createElement(Component))),
      );
    await show(registry);
    await show(other);
    expect(seen).toEqual([1, 2]);
    expect(registry.isMounted(count)).toBe(false);
    stop();
  });
});

describe("useAtomValue", () => {
  it("renders again for each new value, once per batch, until it is unmounted", async () => {
    const first = Atom.make(1);
    const second = Atom.make(10);
    const sum = Atom.make((get) => get(first) + get(second));
    const seen: Array<number> = [];
    await render(() => void seen.push(useAtomValue(sum)));
    await act(async () =>
      Atom.batch(() => {
        registry.set(first, 2);
        registry.set(second, 20);
      }),
    );
    await act(async () => registry.set(first, 2));
    expect(seen).toEqual([11, 22]);

    expect(registry.isMounted(sum)).toBe(true);
    await render();
    expect(registry.isMounted(sum)).toBe(false);
  });

  it("renders again only when what `select` makes of it changes", async () => {
    const user = Atom.make({ name: "a", age: 1 });
    const select = vi.fn((value: { name: string }) => value.name);
    const seen: Array<string> = [];
    await render(() => void seen.push(useAtomValue(user, select)));
    await act(async () => registry.set(user, { name: "a", age: 2 }));
    expect(seen).toEqual(["a"]);
    await act(async () => registry.set(user, { name: "b", age: 2 }));
    expect(seen).toEqual(["a", "b"]);
    expect(select).toHaveBeenCalledTimes(3);
  });

  it("accepts a selection that is a new object each time", async () => {
    const count = Atom.make(1);
    const select = (value: number) => ({ value });
    const seen: Array<number> = [];
    await render(() => void seen.push(useAtomValue(count, select).value));
    await act(async () => registry.set(count, 2));
    expect(seen).toEqual([1, 2]);
  });

  it("lets a build set an atom that another component shows", async () => {
    const log = Atom.make(0);
    const writes = Atom.make((get) => {
      get.set(log, 5);
      return "built";
    });
    const shown: Array<number> = [];
    const showLog = () => void shown.push(useAtomValue(log));
    await render(showLog);
    await render(showLog, () => void useAtomValue(writes));
    expect(shown.at(-1)).toBe(5);
  });

  it("keeps an atom built once under strict mode", async () => {
    const build = vi.fn(() => 1);
    const torn = vi.fn();
    const atom = Atom.make((get) => {
      get.addFinalizer(torn);
      return build();
    });
    const Component = () => {
      useAtomValue(atom);
      return null;
    };
    await act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(RegistryContext.Provider, { value: registry }, createElement(Component)),
        ),
      ),
    );
    expect(build).toHaveBeenCalledTimes(1);
    expect(torn).not.toHaveBeenCalled();
  });
});

describe("useAtomMount", () => {
  it("keeps the atom up to date without rendering again", async () => {
    const count = Atom.make(1);
    const build = vi.fn();
    const doubled = Atom.make((get) => {
      build();
      return get(count) * 2;
    });
    const rendered = vi.fn();
    await render(() => {
      useAtomMount(doubled);
      rendered();
    });
    await act(async () => registry.set(count, 2));
    expect(build).toHaveBeenCalledTimes(2);
    expect(rendered).toHaveBeenCalledTimes(1);
    await render();
    expect(registry.isMounted(doubled)).toBe(false);
  });
});

describe("useAtomSet", () => {
  it("writes values and updaters, mounts the atom and never renders again", async () => {
    const count = Atom.make(1);
    const setters: Array<SetAtom<number, number>> = [];
    await render(() => void setters.push(useAtomSet(count)));
    expect(registry.isMounted(count)).toBe(true);
    await act(async () => setters[0]!(5));
    expect(registry.get(count)).toBe(5);
    await act(async () => setters[0]!((value) => value + 1));
    expect(registry.get(count)).toBe(6);
    expect(setters).toHaveLength(1);
  });
});

describe("useAtom", () => {
  it("gives the value and a setter that stays the same", async () => {
    const count = Atom.make(1);
    const seen: Array<readonly [number, SetAtom<number, number>]> = [];
    await render(() => void seen.push(useAtom(count)));
    await act(async () => seen[0]![1]((value) => value + 1));
    expect(seen.map(([value]) => value)).toEqual([1, 2]);
    expect(seen[1]![1]).toBe(seen[0]![1]);
  });
});

describe("useAtomRefresh", () => {
  it("has the mounted atom computed again", async () => {
    let builds = 0;
    const atom = Atom.make(() => ++builds);
    let refresh!: () => void;
    await render(() => {
      refresh = useAtomRefresh(atom);
    });
    expect(registry.isMounted(atom)).toBe(true);
    await act(async () => refresh());
    expect(builds).toBe(2);
    expect(registry.get(atom)).toBe(2);
  });
});

describe("useAtomSubscribe", () => {
  it("calls the listener with later values until it is unmounted", async () => {
    const count = Atom.make(1);
    const later: Array<number> = [];
    const all: Array<number> = [];
    const pushLater = (value: number) => void later.push(value);
    const pushAll = (value: number) => void all.push(value);
    await render(
      () => useAtomSubscribe(count, pushLater),
      () => useAtomSubscribe(count, pushAll, { immediate: true }),
    );
    const keep = registry.mount(count);
    await act(async () => registry.set(count, 2));
    await render();
    registry.set(count, 3);
    expect(later).toEqual([2]);
    expect(all).toEqual([1, 2]);
    keep();
  });
});
