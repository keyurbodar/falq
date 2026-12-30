import { describe, expect, it } from "vite-plus/test";
import { RoamTokens, Tokens } from "@falq/sdk";

import {
  CommandRunner,
  ExtensionErrorReporter,
  KeybindingManager,
  MobileExtensionHost,
  MobileTopicStore,
  parseMobileExtensionEvent,
  parseThemeFile,
  PluginRegistry,
  readExtensionListing,
  readMobileExtensionListing,
  TopicStore,
  validateDeclarativePanel,
} from "./index.ts";

describe("@falq/client-runtime/plugins unified kernel", () => {
  it("supports immediate MobileTopicStore and coalesced TopicStore", () => {
    const mobile = new MobileTopicStore();
    const seen: unknown[] = [];
    const off = mobile.subscribe("theme", () => seen.push(mobile.get("theme")));
    mobile.publish("theme", { id: "gruvbox", appearance: "dark" });
    expect(seen).toEqual([{ id: "gruvbox", appearance: "dark" }]);
    off();

    let cb: (() => void) | null = null;
    const web = new TopicStore({
      requestFrame: (fn) => {
        cb = fn;
        return 1;
      },
      cancelFrame: () => {},
    });
    const webSeen: unknown[] = [];
    web.subscribe("route", () => webSeen.push(web.get("route")));
    web.publish("route", { path: "/a" });
    web.publish("route", { path: "/b" });
    expect(webSeen).toEqual([]);
    cb!();
    expect(webSeen).toEqual([{ path: "/b" }]);
  });

  it("parses all 4 newly wired P2 WS events cleanly", () => {
    for (const ev of ["extension_reload", "theme_changed", "mode_changed", "request_resolved"]) {
      const parsed = parseMobileExtensionEvent(JSON.stringify({ event: ev, data: { ok: true } }));
      expect(parsed).toEqual({ name: ev, data: { ok: true } });
    }
  });

  it("supports Pi Roam tokens in PluginRegistry", () => {
    const registry = new PluginRegistry();
    const staged = registry.stage({
      id: "roam-demo",
      versionHash: "v1",
      topoOrder: 0,
      caps: new Set(["ui_replace", "ui_slots"]),
    });
    const Comp = () => null;
    staged.addLayer("wrap", RoamTokens.RunHead, Comp);
    staged.addLayer("wrap", RoamTokens.RunLine, Comp);
    staged.addLayer("wrap", RoamTokens.AnswerFoot, Comp);
    staged.addLayer("wrap", RoamTokens.HeaderAction, Comp);
    staged.addLayer("wrap", Tokens.MessageFoot, Comp);
    staged.addLayer("wrap", Tokens.ComposerFooter, Comp);
    registry.activate(staged);

    expect(registry.resolveToken(RoamTokens.RunHead).layers).toHaveLength(1);
    expect(registry.resolveToken(RoamTokens.RunLine).layers).toHaveLength(1);
    expect(registry.resolveToken(RoamTokens.AnswerFoot).layers).toHaveLength(1);
    expect(registry.resolveToken(RoamTokens.HeaderAction).layers).toHaveLength(1);
    expect(registry.resolveToken(Tokens.ChatMessageFooter).layers).toHaveLength(1);
    expect(registry.resolveToken(Tokens.ChatComposerFooter).layers).toHaveLength(1);
  });

  it("unifies theme parsing, declarative panel validation, commands, and keybindings", async () => {
    const parsed = parseThemeFile({ name: "Gruvbox", dark: { background: "#282828" } }, "gruvbox");
    expect(parsed.theme.id).toBe("gruvbox");
    expect(parsed.problems).toEqual([]);

    const report = validateDeclarativePanel({
      body: { type: "card", title: "Hello", children: [{ type: "text", text: "World" }] },
    });
    expect(report.ok).toBe(true);

    const registry = new PluginRegistry();
    const reporter = new ExtensionErrorReporter(async () => undefined);
    const runner = new CommandRunner(registry, reporter);
    const staged = registry.stage({
      id: "cmd-ext",
      versionHash: "h1",
      topoOrder: 0,
      caps: new Set(["commands"]),
    });
    staged.addCommand({ id: "ping", title: "Ping", run: () => "pong" });
    registry.activate(staged);
    expect(await runner.exec({ id: "cmd-ext:ping", args: null, threadId: null, extId: null })).toBe(
      "pong",
    );

    const km = new KeybindingManager({ isMac: false });
    km.setDefaults([{ keys: "Ctrl+k", command: "core:palette.open" }]);
    const res = km.press({
      strokes: ["ctrl+k"],
      flags: new Set(),
      repeat: false,
      isControlKey: true,
      isTyping: false,
      inTextField: false,
      keepsControlKeys: false,
    });
    expect(res.consumed).toBe(true);
    expect(res.run[0]?.command).toBe("core:palette.open");

    const webListing = readExtensionListing({ extensions: [] });
    expect(webListing.extensions).toEqual([]);
    const mobListing = readMobileExtensionListing({ extensions: [] });
    expect(mobListing.allExtensions).toEqual([]);
    const host = new MobileExtensionHost();
    expect(host.getAllMetadata()).toEqual([]);
    host.dispose();
  });
});
