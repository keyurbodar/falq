import { Tokens } from "@falq/sdk";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import type { UiExtensionDescriptor } from "./loader";
import { TokenOutlet } from "./outlets";
import { createPluginRuntime, PluginRuntimeProvider } from "./runtime";
import { ALL_CAPS, BuiltInHeader, createTestRuntime, headerProps } from "./testing";
import { applyTheme, parseThemeFile } from "./themes";

declare global {
  var demoDisposed: number | undefined;
}

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

const demo = (hash: string): UiExtensionDescriptor => ({
  id: "demo",
  hash,
  caps: ALL_CAPS,
  hasStyle: true,
});
const links = () => Array.from(document.querySelectorAll<HTMLLinkElement>("link[data-falq-ext]"));
const twoFrames = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    ),
  );

/** Real files over HTTP: `fixtures/extensions/ui/demo/<hash>/index.js` and `style.css`. */
const createDemoRuntime = (options = {}) =>
  createPluginRuntime({
    baseUrl: `${window.location.origin}/src/plugins/fixtures`,
    safeMode: false,
    sendErrorReport: () => Promise.resolve(),
    ...options,
  });

describe("hot-swapping a real bundle", () => {
  it("keeps the page slot, drops component state, and is never unstyled", async () => {
    globalThis.demoDisposed = 0;
    const runtime = createDemoRuntime();
    await runtime.loader.apply([demo("v1")]);
    await using screen = await render(
      <PluginRuntimeProvider runtime={runtime}>
        <TokenOutlet token={Tokens.Header} props={headerProps} builtIn={BuiltInHeader} />
      </PluginRuntimeProvider>,
    );
    const color = () => {
      const element = screen.container.querySelector(".demo-ext");
      return element && getComputedStyle(element).color;
    };
    const button = screen.getByRole("button");
    await button.click();
    await button.click();
    await expect.element(button).toHaveTextContent("v1 kept 2 local 2");
    expect(color()).toBe("rgb(1, 1, 1)");

    const seen = new Set<string | null>();
    let watching = true;
    const watch = () => {
      seen.add(color());
      if (watching) requestAnimationFrame(watch);
    };
    watch();
    await act(() => runtime.loader.apply([demo("v2")]));
    // Both stylesheets apply for now; the new one comes later in the page.
    expect(links().map(({ media, dataset }) => [media, dataset.falqHash])).toEqual([
      ["all", "v1"],
      ["all", "v2"],
    ]);
    await expect.element(button).toHaveTextContent("v2 kept 2 local 0");
    await twoFrames();
    watching = false;
    expect(links().map(({ dataset }) => dataset.falqHash)).toEqual(["v2"]);
    expect(Array.from(seen)).toEqual(["rgb(1, 1, 1)", "rgb(2, 2, 2)"]);
    expect(globalThis.demoDisposed).toBe(1);

    // A build that fails changes nothing on the page.
    await act(() => runtime.loader.apply([demo("broken")]));
    await expect.element(button).toHaveTextContent("v2 kept 2 local 0");
    expect(color()).toBe("rgb(2, 2, 2)");
    expect(links()).toHaveLength(1);
    expect(runtime.loader.getStates().get("demo")).toEqual({
      status: "failed",
      hash: "broken",
      error: "setup failed",
      activeHash: "v2",
    });

    await act(() => runtime.loader.apply([]));
    await twoFrames();
    expect(screen.container.querySelector(".demo-ext")).toBeNull();
    expect(links()).toEqual([]);
    expect(globalThis.demoDisposed).toBe(2);
    expect(runtime.pageSlots.get("demo", "count")).toBeUndefined();
  });

  it("keeps the running version when the new bundle or stylesheet is missing", async () => {
    const runtime = createDemoRuntime({
      importModule: async (url: string) => {
        if (url.includes("/gone/")) throw new Error("404");
        return { default: () => {} };
      },
    });
    await runtime.loader.apply([demo("v1")]);
    await runtime.loader.apply([demo("gone")]);
    expect(runtime.loader.getStates().get("demo")).toMatchObject({
      status: "failed",
      activeHash: "v1",
    });
    expect(links().map(({ dataset }) => dataset.falqHash)).toEqual(["v1"]);
    await runtime.loader.apply([]);
    await twoFrames();
  });
});

describe("the loader", () => {
  it("loads nothing in safe mode, and shows the recovery bar", async () => {
    const importModule = vi.fn();
    const runtime = createDemoRuntime({ safeMode: true, importModule });
    await runtime.loader.apply([demo("v1")]);
    expect(importModule).not.toHaveBeenCalled();
    expect(links()).toEqual([]);
    expect(runtime.loader.getStates().get("demo")).toEqual({ status: "skipped", hash: "v1" });
    await using _screen = await render(
      <PluginRuntimeProvider runtime={runtime}>
        <TokenOutlet token={Tokens.Header} props={headerProps} builtIn={BuiltInHeader} />
      </PluginRuntimeProvider>,
    );
    expect(document.querySelector('[data-falq-sealed="security.safe_bar"]')).not.toBeNull();
  });

  it("sets extensions up in dependency order, and leaves unchanged ones alone", async () => {
    const order: string[] = [];
    const runtime = createDemoRuntime({
      importModule: async (url: string) => ({
        default: () => void order.push(url.split("/").at(-3) ?? ""),
      }),
    });
    const plain = (id: string, requires: readonly string[] = []) => ({
      id,
      hash: "h",
      caps: ALL_CAPS,
      requires,
    });
    await runtime.loader.apply([plain("a", ["z"]), plain("z")]);
    expect(order).toEqual(["z", "a"]);
    await runtime.loader.apply([plain("a", ["z"]), plain("z"), plain("b")]);
    expect(order).toEqual(["z", "a", "b"]);
    expect(
      runtime.registry.inspect().extensions.map(({ id, topoOrder }) => [id, topoOrder]),
    ).toEqual([
      ["b", 0],
      ["z", 1],
      ["a", 2],
    ]);
  });

  it("goes straight to the newest of several waiting applies", async () => {
    const loaded: string[] = [];
    const runtime = createDemoRuntime({
      importModule: async (url: string) => {
        loaded.push(url.split("/").at(-2) ?? "");
        return { default: () => {} };
      },
    });
    const at = (hash: string) => [{ id: "a", hash, caps: ALL_CAPS }];
    await Promise.all(["1", "2", "3"].map((hash) => runtime.loader.apply(at(hash))));
    expect(loaded).toEqual(["1", "3"]);
    expect(runtime.loader.getStates().get("a")).toEqual({ status: "active", hash: "3" });
  });

  it("refuses ids and hashes that would leave the bundle folder", async () => {
    const runtime = createDemoRuntime({ importModule: vi.fn() });
    await runtime.loader.apply([{ id: "../x", hash: "h", caps: [] }]);
    expect(runtime.loader.getStates().get("../x")?.status).toBe("failed");
  });

  it("hands bundles the page's own React, and an sdk only during that setup", async () => {
    const shared = globalThis.__FALQ_SDK__;
    expect(shared?.React.useState).toBe(React.useState);
    expect(shared?.ReactJsxDevRuntime.jsxDEV).toBeTypeOf("function");
    expect(() => {
      (globalThis as { __FALQ_SDK__: unknown }).__FALQ_SDK__ = {};
    }).toThrow(TypeError);
    const { load } = createTestRuntime();
    const seen: string[] = [];
    await load("a", (sdk) => {
      seen.push(shared?.createSdk("a") === sdk ? "own" : "other");
      try {
        shared?.createSdk("b");
      } catch {
        seen.push("refused");
      }
    });
    expect(seen).toEqual(["own", "refused"]);
    expect(() => shared?.createSdk("a")).toThrow(/while that extension's setup runs/);
  });
});

describe("cascade layers", () => {
  it("rank the theme over the base, extensions over the theme, and the user over all", () => {
    createDemoRuntime();
    const { theme } = parseThemeFile({ light: { probe: "#ff0000" } }, "red");
    const probe = document.createElement("style");
    const read = (css: string) => {
      probe.textContent = css;
      return getComputedStyle(document.documentElement).getPropertyValue("--probe");
    };
    // First in the page, so only the declared order can explain the result.
    document.head.prepend(probe);
    applyTheme(theme);
    try {
      expect(read("@layer falq-base { :root { --probe: base } }")).toBe(
        "oklch(0.62796 0.25768 29.234)",
      );
    } finally {
      applyTheme(null);
      probe.remove();
    }
    const order = document.querySelector("style[data-falq-layers]")?.textContent;
    expect(order).toBe("@layer falq-base, falq-theme, falq-plugin, falq-user;");
    expect(document.querySelector("style[data-falq-theme]")).toBeNull();
  });
});

it("the loader tries a bundle again once the page has access, at another address", async () => {
  const imported: string[] = [];
  const { runtime, reports } = createTestRuntime({
    importModule: async (url) => {
      imported.push(url);
      if (!url.endsWith("?retry=1")) throw new Error("401");
      return { default: () => {} };
    },
  });
  const extension = { id: "a", hash: "h1", caps: [] };
  await runtime.loader.apply([extension], async () => true);
  expect(imported).toEqual([
    "/extensions/ui/a/h1/index.js",
    "/extensions/ui/a/h1/index.js?retry=1",
  ]);
  expect(runtime.loader.getStates().get("a")).toEqual({ status: "active", hash: "h1" });
  await runtime.loader.apply([{ ...extension, hash: "h2" }], async () => false);
  expect(runtime.loader.getStates().get("a")).toMatchObject({ status: "failed", activeHash: "h1" });
  runtime.reporter.flush();
  expect(reports).toHaveBeenCalledOnce();
});
