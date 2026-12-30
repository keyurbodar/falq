import { describe, expect, it } from "vite-plus/test";

import { toOklchCss } from "../src/color.ts";
import {
  computeAnchoredPosition,
  defineFalqPlugin,
  definePlugin,
  findNonJsonPath,
  getSlot,
  getToken,
  isJsonValue,
  isReservedCommandId,
  isSealedSurface,
  PI_ROAM_TOKEN_IDS,
  RoamTokens,
  SEALED_SURFACES,
  Slots,
  Tokens,
} from "../src/index.ts";

describe("Tokens and Slots", () => {
  it("name every surface of the plan including Pi Roam semantic tokens", () => {
    const uniqueTokenIds = Array.from(new Set(Object.values(Tokens).map(({ id }) => id)));
    expect(uniqueTokenIds).toEqual([
      "shell.app",
      "shell.workspaceLayout",
      "shell.sidebar",
      "shell.sidebarRow",
      "shell.railView",
      "shell.railFoot",
      "shell.header",
      "shell.headerAction",
      "shell.titleBarView",
      "shell.paneTab",
      "shell.sessionStripView",
      "shell.rightPanel",
      "shell.statusBar",
      "shell.commandPalette",
      "chat.transcript",
      "chat.message",
      "chat.messageFooter",
      "chat.runHead",
      "chat.runLine",
      "chat.answerFoot",
      "chat.emptyState",
      "chat.composer",
      "chat.composerFooter",
      "renderer.toolCard",
      "renderer.codeBlock",
      "renderer.fileViewer",
      "renderer.messagePart",
      "ui.icon",
    ]);
    expect(Object.keys(RoamTokens)).toEqual([
      "RailView",
      "RailFoot",
      "TitleBarView",
      "PaneTab",
      "SessionStripView",
      "RunHead",
      "RunLine",
      "AnswerFoot",
      "MessageFoot",
      "ComposerFooter",
      "StatusBar",
      "SidebarRow",
      "HeaderAction",
    ]);
    expect(PI_ROAM_TOKEN_IDS).toEqual([
      "shell.railView",
      "shell.railFoot",
      "shell.titleBarView",
      "shell.paneTab",
      "shell.sessionStripView",
      "chat.runHead",
      "chat.runLine",
      "chat.answerFoot",
      "chat.messageFooter",
      "chat.composerFooter",
      "shell.statusBar",
      "shell.sidebarRow",
      "shell.headerAction",
    ]);
    expect(Object.values(Slots).map(({ id }) => id)).toEqual([
      "sidebar.header",
      "sidebar.sections",
      "sidebar.footer",
      "header.actions",
      "message.actions",
      "composer.controls",
      "composer.footer",
      "composer.below",
      "composer.mentions",
      "composer.commands",
      "rightPanel.tabs",
      "statusBar.left",
      "statusBar.center",
      "statusBar.right",
      "overlays",
    ]);
  });

  it("have a symbol each, found again by id", () => {
    const uniqueTokens = Array.from(new Set(Object.values(Tokens)));
    const all = [...uniqueTokens, ...Object.values(Slots)];
    expect(new Set(all.map(({ symbol }) => symbol)).size).toBe(all.length);
    expect(getToken("chat.message")).toBe(Tokens.ChatMessage);
    expect(getToken("chat.runHead")).toBe(Tokens.RunHead);
    expect(getToken("chat.runLine")).toBe(Tokens.RunLine);
    expect(getToken("chat.answerFoot")).toBe(Tokens.AnswerFoot);
    expect(getToken("chat.messageFoot")).toBe(Tokens.MessageFoot);
    expect(getToken("shell.headerAction")).toBe(Tokens.HeaderAction);
    expect(getSlot("overlays")).toBe(Slots.Overlays);
    expect(getToken("nope")).toBeUndefined();
  });

  it("take keys only for renderers", () => {
    const keyed = Object.values(Tokens).filter((token) => token.keyed);
    expect(keyed.map(({ id }) => id)).toEqual([
      "renderer.toolCard",
      "renderer.codeBlock",
      "renderer.fileViewer",
      "renderer.messagePart",
    ]);
  });

  it("contain no sealed surface and cannot be changed", () => {
    for (const { id } of [...Object.values(Tokens), ...Object.values(Slots)]) {
      expect(isSealedSurface(id)).toBe(false);
    }
    expect(Object.isFrozen(Tokens)).toBe(true);
    expect(Object.isFrozen(Tokens.ChatMessage)).toBe(true);
  });
});

describe("sealed names", () => {
  it.each([
    ...SEALED_SURFACES,
    "security",
    "security.future",
    " Security.Approval",
    "ｓecurity.trust",
  ])("seals %j", (id) => {
    expect(isSealedSurface(id)).toBe(true);
  });

  it.each(["chat.security", "securityAudit", "shell.app"])("leaves %j open", (id) => {
    expect(isSealedSurface(id)).toBe(false);
  });

  it("reserves core: however it is written", () => {
    expect(["core:x", "CORE:x", " core :x", "core"].every(isReservedCommandId)).toBe(true);
    expect(["board:core", "corels:x", "core-tools:x"].some(isReservedCommandId)).toBe(false);
  });
});

describe("JSON checks", () => {
  it("accept plain data", () => {
    expect(isJsonValue({ a: [1, "b", null, { c: true }] })).toBe(true);
    expect(isJsonValue(Object.create(null))).toBe(true);
  });

  it("name what JSON would lose", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(findNonJsonPath({ a: { run: () => {} } })).toBe("$.a.run");
    expect(findNonJsonPath([1, Number.NaN])).toBe("$[1]");
    expect(findNonJsonPath({ at: new Date(0) })).toBe("$.at");
    expect(findNonJsonPath({ gone: undefined })).toBe("$.gone");
    expect(findNonJsonPath(cycle)).toBe("$.self");
    expect(findNonJsonPath(new Array(1))).toBe("$[0]");
  });

  it("allow one object in two places", () => {
    const shared = { a: 1 };
    expect(isJsonValue({ first: shared, second: shared })).toBe(true);
  });
});

describe("computeAnchoredPosition", () => {
  const viewport = { width: 800, height: 600 };
  const floating = { width: 200, height: 100 };

  it("sits below the anchor, lined up with its start", () => {
    const anchor = { x: 100, y: 50, width: 80, height: 20 };
    expect(computeAnchoredPosition(anchor, floating, viewport)).toEqual({
      x: 100,
      y: 74,
      side: "bottom",
    });
  });

  it("flips when the other side has more room", () => {
    const anchor = { x: 100, y: 560, width: 80, height: 20 };
    expect(computeAnchoredPosition(anchor, floating, viewport)).toMatchObject({
      side: "top",
      y: 456,
    });
  });

  it("slides to stay inside the viewport", () => {
    const anchor = { x: 780, y: 50, width: 20, height: 20 };
    expect(computeAnchoredPosition(anchor, floating, viewport).x).toBe(592);
    expect(computeAnchoredPosition(anchor, floating, viewport, { side: "right" })).toMatchObject({
      side: "left",
      x: 576,
    });
  });
});

describe("toOklchCss", () => {
  it("converts each supported notation", () => {
    expect(toOklchCss("oklch(0.62 0.2 280)")).toBe("oklch(0.62 0.2 280)");
    expect(toOklchCss("#ff0000")).toBe("oklch(0.62796 0.25768 29.234)");
    expect(toOklchCss("#ffffff")).toBe("oklch(1 0 0)");
    expect(toOklchCss("#00000080")).toBe("oklch(0 0 0 / 0.502)");
    expect(toOklchCss("rebeccapurple")).toMatch(/^oklch\(0\.44/);
  });

  it("reads okhsl in its usual spellings", () => {
    // Red's own OKHSL coordinates, so this has to come out as #ff0000 above.
    const red = toOklchCss("okhsl(29.234 100% 56.81%)");
    expect(red).toMatch(/^oklch\(0\.62[78]\d* 0\.25\d* 29\.23\d*\)$/);
    expect(toOklchCss("okhsl(29.234deg, 1, 0.5681)")).toBe(red);
    expect(toOklchCss("okhsl(250 50% 60% / 50%)")).toMatch(/ \/ 0\.5\)$/);
  });

  it.each(["", "var(--x)", "url(x)", "okhsl(1 2)", "red; color: blue", "oklch(nope)"])(
    "refuses %j",
    (input) => {
      expect(toOklchCss(input)).toBeNull();
    },
  );
});

it("definePlugin keeps the setup function and unifies declarative specs with defineFalqPlugin", () => {
  const setup = () => {};
  expect(definePlugin(setup)).toEqual({ kind: "falq-plugin", setup });
  expect(defineFalqPlugin(setup)).toEqual({ kind: "falq-plugin", setup });

  const declared = definePlugin({
    id: "demo",
    title: "Demo",
    tables: [{ name: "items", columns: ["id", "title"] }],
    preferences: [{ key: "mode", label: "Mode", kind: "string", defaultValue: "fast" }],
    actions: { ping: () => ({ ok: true }) },
    commands: [{ id: "demo:ping", title: "Ping", run: () => "pong" }],
    themes: [{ id: "demo-dark", name: "Demo Dark", dark: { background: "#111111" } }],
  });
  expect(declared.kind).toBe("falq-plugin");
  expect(declared.__falqPlugin).toBe(true);
  expect(typeof declared.setup).toBe("function");
  expect(declared.schemaPayload.plugin_id).toBe("demo");
  expect(declared.schemaPayload.actions).toEqual([{ name: "ping" }]);
  expect(declared.schemaPayload.commands).toEqual([{ id: "demo:ping", title: "Ping" }]);
  expect(declared.schemaPayload.themes).toHaveLength(1);
});
