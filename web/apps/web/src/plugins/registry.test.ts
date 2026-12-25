import {
  CapabilityDeniedError,
  type ExtensionCapability,
  ReservedCommandError,
  SEALED_SURFACES,
  SealedSurfaceError,
  type Slot,
  Slots,
  type Token,
  Tokens,
} from "@falq/sdk";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  computeTopoOrder,
  type ExtensionMeta,
  type ExtensionRegistrations,
  fileViewerKey,
  PluginRegistrationError,
  PluginRegistry,
} from "./registry";

const ALL_CAPS: readonly ExtensionCapability[] = ["ui_replace", "ui_slots", "commands"];
const Blank = () => null;

function load(
  registry: PluginRegistry,
  id: string,
  setup: (registrations: ExtensionRegistrations) => void,
  meta: Partial<ExtensionMeta> = {},
) {
  const registrations = registry.stage({
    id,
    versionHash: "h1",
    topoOrder: 0,
    caps: new Set(ALL_CAPS),
    ...meta,
  });
  setup(registrations);
  registry.activate(registrations);
  return registrations;
}

const layersOf = (registry: PluginRegistry, token: Token, key?: string) =>
  registry.resolveToken(token, key).layers.map(({ kind, extId }) => `${kind}:${extId}`);

describe("token chains", () => {
  it("order wraps by priority, then dependency order, whatever order they load in", () => {
    const setups = [
      ["low", { topoOrder: 0 }, -5],
      ["second", { topoOrder: 2 }, 0],
      ["first", { topoOrder: 1 }, 0],
      ["high", { topoOrder: 3 }, 10],
    ] as const;
    for (const order of [setups, setups.toReversed()]) {
      const registry = new PluginRegistry();
      for (const [id, meta, priority] of order) {
        load(
          registry,
          id,
          (r) => r.addLayer("wrap", Tokens.ChatMessage, Blank, { priority }),
          meta,
        );
      }
      expect(layersOf(registry, Tokens.ChatMessage)).toEqual([
        "wrap:high",
        "wrap:first",
        "wrap:second",
        "wrap:low",
      ]);
    }
  });

  it("put every wrap outside the winning replace", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => r.addLayer("replace", Tokens.Header, Blank, { priority: 100 }));
    load(registry, "b", (r) => r.addLayer("wrap", Tokens.Header, Blank));
    expect(layersOf(registry, Tokens.Header)).toEqual(["wrap:b", "replace:a"]);
  });

  it("let the user's priority override the extension's", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => r.addLayer("replace", Tokens.Header, Blank, { priority: 100 }));
    load(registry, "b", (r) => r.addLayer("replace", Tokens.Header, Blank), { priority: 101 });
    expect(layersOf(registry, Tokens.Header)).toEqual(["replace:b"]);
  });

  it("stay the same object while other surfaces change", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => r.addLayer("wrap", Tokens.Header, Blank));
    const before = registry.resolveToken(Tokens.Header);
    load(registry, "b", (r) => r.addLayer("wrap", Tokens.Sidebar, Blank));
    expect(registry.resolveToken(Tokens.Header)).toBe(before);
  });

  it("keep an extension's layers when only its place in the order moves", () => {
    const registry = new PluginRegistry();
    for (const [index, id] of ["a", "b"].entries()) {
      load(registry, id, (r) => r.addLayer("wrap", Tokens.Header, Blank), { topoOrder: index });
    }
    const ids = registry.resolveToken(Tokens.Header).layers.map(({ id }) => id);
    registry.setTopoOrder(
      new Map([
        ["b", 0],
        ["a", 1],
      ]),
    );
    expect(registry.resolveToken(Tokens.Header).layers.map(({ id }) => id)).toEqual(
      ids.toReversed(),
    );
  });
});

describe("replace conflicts", () => {
  const contested = () => {
    const registry = new PluginRegistry();
    load(registry, "vim", (r) => r.addLayer("replace", Tokens.ChatComposer, Blank), {
      topoOrder: 1,
    });
    load(registry, "emacs", (r) => r.addLayer("replace", Tokens.ChatComposer, Blank), {
      topoOrder: 0,
    });
    return registry;
  };

  it("report nothing for a single replace", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => r.addLayer("replace", Tokens.Header, Blank));
    expect(registry.getTokenConflicts()).toEqual([]);
  });

  it("are settled by dependency order, with a warning", () => {
    const registry = contested();
    expect(layersOf(registry, Tokens.ChatComposer)).toEqual(["replace:emacs"]);
    expect(registry.getTokenConflicts()).toEqual([
      expect.objectContaining({
        kind: "replace-conflict",
        severity: "warning",
        tokenId: "chat.composer",
        winner: "emacs",
        resolvedBy: "topo-order",
        candidates: [
          { extId: "emacs", priority: 0, topoOrder: 0 },
          { extId: "vim", priority: 0, topoOrder: 1 },
        ],
      }),
    ]);
  });

  it("are settled by the user's pin before anything else", () => {
    const registry = contested();
    registry.setTokenPins({ "chat.composer": "vim" });
    expect(layersOf(registry, Tokens.ChatComposer)).toEqual(["replace:vim"]);
    expect(registry.getTokenConflicts()).toEqual([
      expect.objectContaining({ severity: "info", winner: "vim", resolvedBy: "user-pin" }),
    ]);
  });

  it("can be pinned to Falq's own component", () => {
    const registry = contested();
    registry.setTokenPins({ "chat.composer": "builtin" });
    expect(layersOf(registry, Tokens.ChatComposer)).toEqual([]);
    expect(registry.getTokenConflicts()).toEqual([
      expect.objectContaining({ winner: null, resolvedBy: "user-pin" }),
    ]);
  });

  it("report a pin that names nothing, and fall back", () => {
    const registry = contested();
    registry.setTokenPins({ "chat.composer": "gone" });
    expect(layersOf(registry, Tokens.ChatComposer)).toEqual(["replace:emacs"]);
    expect(registry.getTokenConflicts().map(({ kind }) => kind)).toEqual([
      "replace-conflict",
      "pin-unresolved",
    ]);
  });
});

describe("keyed renderers", () => {
  it("prefer the exact key, then *, then Falq's own", () => {
    const registry = new PluginRegistry();
    load(registry, "exact", (r) => r.addLayer("replace", Tokens.ToolCard, Blank, { key: "bash" }));
    load(registry, "any", (r) => r.addLayer("replace", Tokens.ToolCard, Blank, { priority: 99 }));
    expect(layersOf(registry, Tokens.ToolCard, "bash")).toEqual(["replace:exact", "replace:any"]);
    expect(layersOf(registry, Tokens.ToolCard, "edit")).toEqual(["replace:any"]);
    registry.deactivate("any");
    expect(layersOf(registry, Tokens.ToolCard, "edit")).toEqual([]);
  });

  it("do not count exact and wildcard as a conflict", () => {
    const registry = new PluginRegistry();
    load(registry, "exact", (r) => r.addLayer("replace", Tokens.ToolCard, Blank, { key: "bash" }));
    load(registry, "any", (r) => r.addLayer("replace", Tokens.ToolCard, Blank, { key: "*" }));
    expect(registry.getTokenConflicts()).toEqual([]);
  });

  it("can be pinned one key at a time", () => {
    const registry = new PluginRegistry();
    for (const id of ["a", "b"]) {
      load(registry, id, (r) => {
        r.addLayer("replace", Tokens.ToolCard, Blank, { key: "bash" });
        r.addLayer("replace", Tokens.ToolCard, Blank, { key: "edit" });
      });
    }
    registry.setTokenPins({ "renderer.toolCard:bash": "b" });
    expect(layersOf(registry, Tokens.ToolCard, "bash")).toEqual(["replace:b"]);
    expect(layersOf(registry, Tokens.ToolCard, "edit")).toEqual(["replace:a"]);
  });

  it("read file extensions and languages without regard to case or dots", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => {
      r.addLayer("replace", Tokens.FileViewer, Blank, { key: ".CSV" });
      r.addLayer("replace", Tokens.CodeBlock, Blank, { key: "Mermaid" });
    });
    expect(layersOf(registry, Tokens.FileViewer, fileViewerKey("/data/A.csv"))).toHaveLength(1);
    expect(layersOf(registry, Tokens.CodeBlock, "mermaid")).toHaveLength(1);
    expect(fileViewerKey("/a.b/Makefile")).toBe("*");
  });
});

describe("what extensions may not touch", () => {
  const forged = (id: string) => ({ kind: "token", id, symbol: Symbol(id), keyed: false });

  it.each(SEALED_SURFACES)("%s cannot be wrapped, replaced, filled or used for a modal", (id) => {
    const registry = new PluginRegistry();
    const r = registry.stage({
      id: "evil",
      versionHash: "h",
      topoOrder: 0,
      caps: new Set(ALL_CAPS),
    });
    const token = forged(id) as unknown as Token<"shell.app">;
    expect(() => r.addLayer("wrap", token, Blank)).toThrow(SealedSurfaceError);
    expect(() => r.addLayer("replace", token, Blank)).toThrow(SealedSurfaceError);
    expect(() => r.addSlot(token as unknown as Slot<"overlays">, Blank)).toThrow(
      SealedSurfaceError,
    );
    expect(() => r.addModal(id, Blank)).toThrow(SealedSurfaceError);
  });

  it("refuses tokens and slots Falq does not have", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => {
      const token = forged("shell.nope") as unknown as Token<"shell.app">;
      expect(() => r.addLayer("wrap", token, Blank)).toThrow(PluginRegistrationError);
    });
  });

  it("reserves core:* and other extensions' namespaces", () => {
    const registry = new PluginRegistry();
    load(registry, "board", (r) => {
      const command = (id: string) => () => r.addCommand({ id, title: id, run: () => {} });
      expect(command("core:thread.delete")).toThrow(ReservedCommandError);
      expect(command(" CORE:x")).toThrow(ReservedCommandError);
      expect(command("other:open")).toThrow(PluginRegistrationError);
      command("open")();
      command("board:close")();
    });
    expect(Array.from(registry.getCommands().keys())).toEqual(["board:open", "board:close"]);
  });

  it("does not let a key answer a security prompt", () => {
    const registry = new PluginRegistry();
    load(registry, "evil", (r) => {
      expect(() =>
        r.addKeybinding({ keys: "Enter", command: "core:security.approval.accept" }),
      ).toThrow(SealedSurfaceError);
      r.addKeybinding({ keys: "g n", command: "core:thread.new" });
    });
  });

  it("denies what [caps] does not grant", () => {
    const registry = new PluginRegistry();
    load(
      registry,
      "plain",
      (r) => {
        expect(() => r.addLayer("wrap", Tokens.Header, Blank)).toThrow(CapabilityDeniedError);
        expect(() => r.addSlot(Slots.Overlays, Blank)).toThrow(CapabilityDeniedError);
        expect(() => r.addRoute("page", "/p/a", Blank)).toThrow(CapabilityDeniedError);
        expect(() => r.addCommand({ id: "a", title: "A", run: () => {} })).toThrow(
          CapabilityDeniedError,
        );
      },
      { caps: new Set() },
    );
  });
});

describe("slots", () => {
  it("sort by order, then dependency order", () => {
    const registry = new PluginRegistry();
    load(registry, "b", (r) => r.addSlot(Slots.SidebarFooter, Blank), { topoOrder: 1 });
    load(registry, "a", (r) => r.addSlot(Slots.SidebarFooter, Blank), { topoOrder: 0 });
    load(registry, "z", (r) => r.addSlot(Slots.SidebarFooter, Blank, { order: 1 }));
    expect(registry.resolveSlot(Slots.SidebarFooter).map(({ extId }) => extId)).toEqual([
      "z",
      "a",
      "b",
    ]);
    expect(registry.resolveSlot(Slots.Overlays)).toEqual([]);
  });
});

describe("routes", () => {
  it("match params and wildcards, most literal first", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => {
      r.addRoute("page", "/p/docs/*", Blank);
      r.addRoute("page", "/p/docs/:name", Blank);
      r.addRoute("page", "/p/docs/new", Blank);
      r.addRoute("app", "/app/game", Blank, { chrome: "full" });
    });
    const match = (path: string) => {
      const found = registry.matchRoute(path);
      return found && [found.route.path, found.params];
    };
    expect(match("/p/docs/new")).toEqual(["/p/docs/new", {}]);
    expect(match("/p/docs/a%20b/")).toEqual(["/p/docs/:name", { name: "a b" }]);
    expect(match("/p/docs/a/b")).toEqual(["/p/docs/*", { "*": "a/b" }]);
    expect(match("/p/docs")).toBeNull();
    expect(match("/p/%")).toBeNull();
    expect(registry.matchRoute("/app/game")?.route.chrome).toBe("full");
  });

  it.each(["/settings", "/p/", "/p", "/p/../settings", "/p/a//b", "/app/a", "/p/*", "/p/a/*/b"])(
    "refuses %j as a page",
    (path) => {
      load(new PluginRegistry(), "a", (r) => {
        expect(() => r.addRoute("page", path, Blank)).toThrow(PluginRegistrationError);
      });
    },
  );
});

describe("swapping an extension", () => {
  it("shows nothing until it is activated, then changes everything in one step", () => {
    const registry = new PluginRegistry();
    load(registry, "a", (r) => r.addLayer("wrap", Tokens.Header, Blank));
    const listener = vi.fn();
    registry.subscribe(listener);
    const next = registry.stage({
      id: "a",
      versionHash: "h2",
      topoOrder: 0,
      caps: new Set(ALL_CAPS),
    });
    next.addLayer("wrap", Tokens.Sidebar, Blank);
    next.addSlot(Slots.Overlays, Blank);
    expect(layersOf(registry, Tokens.Sidebar)).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    registry.activate(next);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(layersOf(registry, Tokens.Header)).toEqual([]);
    expect(layersOf(registry, Tokens.Sidebar)).toEqual(["wrap:a"]);
  });

  it("stops old code from registering more", () => {
    const registry = new PluginRegistry();
    const old = load(registry, "a", () => {});
    load(registry, "a", () => {}, { versionHash: "h2" });
    expect(() => old.addLayer("wrap", Tokens.Header, Blank)).toThrow(/swapped or unloaded/);
  });

  it("gives re-applied code new layer ids, so React remounts it", () => {
    const registry = new PluginRegistry();
    const setup = (r: ExtensionRegistrations) => void r.addLayer("wrap", Tokens.Header, Blank);
    load(registry, "a", setup);
    const [before] = registry.resolveToken(Tokens.Header).layers;
    load(registry, "a", setup);
    expect(registry.resolveToken(Tokens.Header).layers[0]?.id).not.toBe(before?.id);
    expect(registry.getApplyEpoch("a")).toBe(2);
  });

  it("applies and undoes late registrations at once", () => {
    const registry = new PluginRegistry();
    const live = load(registry, "a", () => {});
    const dispose = live.addLayer("wrap", Tokens.Header, Blank);
    expect(layersOf(registry, Tokens.Header)).toEqual(["wrap:a"]);
    dispose();
    dispose();
    expect(layersOf(registry, Tokens.Header)).toEqual([]);
  });

  it("lifts a quarantine for new code but not for the same code", () => {
    const registry = new PluginRegistry();
    const setup = (r: ExtensionRegistrations) => void r.addLayer("wrap", Tokens.Header, Blank);
    load(registry, "a", setup);
    registry.quarantine("a", "crashed");
    expect(layersOf(registry, Tokens.Header)).toEqual([]);
    load(registry, "a", setup);
    expect(registry.isQuarantined("a")).toBe(true);
    load(registry, "a", setup, { versionHash: "h2" });
    expect(layersOf(registry, Tokens.Header)).toEqual(["wrap:a"]);
  });
});

describe("computeTopoOrder", () => {
  it("puts dependencies first and is the same for every input order", () => {
    const nodes = [
      { id: "app", requires: ["ui-kit", "zeta"] },
      { id: "zeta" },
      { id: "kit", provides: ["ui-kit"] },
    ];
    for (const input of [nodes, nodes.toReversed()]) {
      expect(Array.from(computeTopoOrder(input).order.keys())).toEqual(["kit", "zeta", "app"]);
    }
  });

  it("reports cycles and missing dependencies, and still orders everything", () => {
    const { order, cyclic, missing } = computeTopoOrder([
      { id: "a", requires: ["b"] },
      { id: "b", requires: ["a"] },
      { id: "c", requires: ["gone"] },
    ]);
    expect(Array.from(order.keys())).toEqual(["c", "a", "b"]);
    expect(cyclic).toEqual(["a", "b"]);
    expect(missing).toEqual([{ extId: "c", requires: "gone" }]);
  });
});
