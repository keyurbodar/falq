import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CrashGuard, ExtensionErrorReporter, type SendErrorReport } from "./crashGuard";
import { isSafeMode } from "./loader";
import { createPageSlot, PageSlotStore } from "./pageSlots";
import { PluginRegistry } from "./registry";
import { compileThemeCss, LAYER_ORDER_CSS, parseThemeFile, ThemeFileError } from "./themes";
import { TopicStore } from "./topics";
import { createExtensionTransport, ExtensionRequestError } from "./transport";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("themes", () => {
  it("compile OKLCH, OKHSL and hex into the falq-theme layer, light and dark", () => {
    const { theme, problems } = parseThemeFile(
      JSON.stringify({
        name: "Dusk",
        light: { background: "oklch(0.98 0.01 280)", cardForeground: "#ff0000", radius: "0.5rem" },
        dark: { "--background": "okhsl(280 40% 12%)", "font-sans": '"Inter", sans-serif' },
      }),
      "dusk",
    );
    expect(problems).toEqual([]);
    const css = compileThemeCss(theme);
    expect(css.startsWith("@layer falq-base, falq-theme, falq-plugin, falq-user;\n")).toBe(true);
    expect(css).toContain(`@layer falq-theme {
  :root:not(.dark) {
    --background: oklch(0.98 0.01 280);
    --card-foreground: oklch(0.62796 0.25768 29.234);
    --radius: 0.5rem;
  }`);
    expect(css).toMatch(
      /:root\.dark \{\n {4}--background: oklch\(0\.2\d* 0\.0\d* 280\);\n {4}--font-sans: "Inter", sans-serif;/,
    );
  });

  it("leave out values that could load a file or end the declaration", () => {
    const { theme, problems } = parseThemeFile(
      {
        light: {
          background: "url(https://evil.example/x)",
          primary: "red; } body { display: none",
          "font-sans": 'a", url(x)',
          "x{}": "#fff",
          border: 5,
          ring: "#fff",
        },
      },
      "bad",
    );
    expect(theme.light).toEqual({ ring: "oklch(1 0 0)" });
    expect(problems.map(({ path }) => path)).toEqual([
      "light.background",
      "light.primary",
      "light.font-sans",
      "light.x{}",
      "light.border",
    ]);
  });

  it("refuse a file without either variant", () => {
    expect(() => parseThemeFile("{", "x")).toThrow(ThemeFileError);
    expect(() => parseThemeFile({ name: "x" }, "x")).toThrow(ThemeFileError);
    expect(LAYER_ORDER_CSS).toMatch(/^@layer /);
  });
});

describe("safe mode", () => {
  it("needs ?safe=1", () => {
    expect(isSafeMode("?safe=1")).toBe(true);
    expect(isSafeMode("?a=b&safe=1")).toBe(true);
    expect(isSafeMode("?safe=0")).toBe(false);
    expect(isSafeMode("")).toBe(false);
  });
});

describe("page slots", () => {
  it("keep a copy, so nothing of the old code stays reachable", () => {
    const store = new PageSlotStore();
    const slot = createPageSlot<{ readonly items: readonly number[] }>(store, "a", "k", {
      items: [],
    });
    const value = { items: [1] };
    slot.set(value);
    value.items.push(2);
    expect(slot.get()).toEqual({ items: [1] });
    expect(slot.get()).toBe(slot.get());
  });

  it("refuse anything but JSON and keep the last good value", () => {
    const slot = createPageSlot<never>(new PageSlotStore(), "a", "k", null as never);
    slot.set({ ok: 1 } as never);
    for (const bad of [() => {}, new Map(), { run: () => {} }, undefined, Number.NaN]) {
      expect(() => slot.set(bad as never)).toThrow(TypeError);
    }
    expect(slot.get()).toEqual({ ok: 1 });
  });

  it("tell a stored null from an empty slot, and keep extensions apart", () => {
    const store = new PageSlotStore();
    const slot = createPageSlot<string | null>(store, "a", "k", "initial");
    slot.set(null);
    expect(slot.get()).toBeNull();
    expect(createPageSlot<string | null>(store, "b", "k", "other").get()).toBe("other");
    slot.clear();
    expect(slot.get()).toBe("initial");
  });
});

describe("topics", () => {
  it("tell subscribers once a frame, with the last value", () => {
    let frame = () => {};
    const store = new TopicStore({
      requestFrame: (callback) => {
        frame = callback;
        return 1;
      },
      cancelFrame: () => {},
    });
    const listener = vi.fn();
    const stop = store.subscribe("n", listener);
    for (const value of [1, 2, 3]) store.publish("n", value);
    expect(store.get("n")).toBeUndefined();
    frame();
    expect([store.get("n"), listener.mock.calls.length]).toEqual([3, 1]);
    store.publish("n", 3);
    frame();
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    // A hidden tab draws no frames.
    store.publish("n", 4);
    vi.advanceTimersByTime(250);
    expect(store.get("n")).toBe(4);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("crash guard", () => {
  const crash = { extId: "a", bundleHash: "h1", surface: "shell.header" };
  const setup = (send = vi.fn<SendErrorReport>(() => Promise.resolve())) => {
    const registry = new PluginRegistry();
    registry.activate(
      registry.stage({ id: "a", versionHash: "h1", topoOrder: 0, caps: new Set() }),
    );
    const reporter = new ExtensionErrorReporter(send);
    return { registry, reporter, send, guard: new CrashGuard(registry, reporter) };
  };

  it("quarantines at the third crash within ten seconds", () => {
    const { registry, guard } = setup();
    guard.recordCrash(crash, new Error("1"));
    vi.advanceTimersByTime(9_000);
    guard.recordCrash(crash, new Error("2"));
    vi.advanceTimersByTime(2_000);
    // The first is out of the window by now, so this is the second.
    guard.recordCrash(crash, new Error("3"));
    expect(registry.isQuarantined("a")).toBe(false);
    guard.recordCrash(crash, new Error("4"));
    expect(registry.isQuarantined("a")).toBe(true);
    expect(registry.inspect().extensions[0]?.quarantine?.reason).toContain("shell.header: 4");
  });

  it("starts over for new code", () => {
    const { registry, guard } = setup();
    guard.recordCrash(crash, new Error("1"));
    guard.recordCrash(crash, new Error("2"));
    guard.recordCrash({ ...crash, bundleHash: "h2" }, new Error("3"));
    expect(registry.isQuarantined("a")).toBe(false);
  });

  it("reports each error once, after a pause", () => {
    const { reporter, send } = setup();
    const error = new Error("boom");
    for (let index = 0; index < 5; index++) reporter.report(crash, error, "\n at X");
    reporter.report({ ...crash, surface: "ui.icon" }, error);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, {
      ...crash,
      message: "boom",
      stack: `${error.stack}\n at X`,
    });
    reporter.report(crash, error);
    vi.advanceTimersByTime(500);
    expect(send).toHaveBeenCalledTimes(2);
    expect(reporter.getRecent()[0]).toMatchObject({ message: "boom", count: 6 });
  });

  it("tries again after the server could not be reached", async () => {
    const { reporter, send } = setup(vi.fn(() => Promise.reject(new Error("offline"))));
    reporter.report(crash, new Error("boom"));
    await vi.advanceTimersByTimeAsync(500);
    reporter.report(crash, new Error("boom"));
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("transport", () => {
  const serve = (respond: () => Response = () => Response.json({ ok: true, result: 1 })) => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(respond()));
    const transport = createExtensionTransport({
      baseUrl: "https://falq.example/",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    return { fetch, transport };
  };

  it("calls the extension's own rpc", async () => {
    const { fetch, transport } = serve();
    expect(await transport.rpc("a", "sum", { n: 1 })).toBe(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://falq.example/api/v1/extensions/a/rpc");
    expect(fetch.mock.calls[0]?.[1]?.body).toBe('{"method":"sum","params":{"n":1}}');
  });

  it("turns failures into errors that say why", async () => {
    const refused = serve(() => Response.json({ ok: false, error: "no such method" }));
    await expect(refused.transport.rpc("a", "x", null)).rejects.toThrow("no such method");
    const broken = serve(() => new Response("<html>", { status: 502 }));
    await expect(broken.transport.rpc("a", "x", null)).rejects.toMatchObject({
      name: ExtensionRequestError.name,
      status: 502,
      code: "http_502",
    });
  });

  it("drops credentials from http, and stays inside the extension's routes", async () => {
    const { fetch, transport } = serve();
    await transport.http("a", "/items?q=1", {
      headers: { Authorization: "Bearer x", cookie: "y", "X-Ok": "1" },
    });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://falq.example/api/v1/extensions/a/http/items?q=1");
    expect(Array.from(new Headers(init?.headers).keys())).toEqual(["x-ok"]);
    for (const path of ["../rpc", "%2e%2e/rpc", "..\\rpc", "/../../b/http/x"]) {
      await expect(transport.http("a", path)).rejects.toThrow(TypeError);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reads a missing kv key as null", async () => {
    const { transport } = serve(() => new Response("", { status: 404 }));
    expect(await transport.kvGet("a", "x/y")).toBeNull();
  });
});
