import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CHORD_TIMEOUT_MS,
  KeybindingManager,
  type KeybindingRule,
  type KeyPress,
  parseUserKeybindings,
  validateKeybinding,
} from "./keybindingEngine";
import {
  evaluateWhen,
  type KeyEventLike,
  KeybindingSyntaxError,
  parseKeySequence,
  parseWhen,
  strokesFromEvent,
} from "./keySyntax";
import type { PluginKeybinding } from "./registry";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const event = (key: string, rest: Partial<KeyEventLike> = {}): KeyEventLike => ({
  key,
  code: "",
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...rest,
});

function press(keys: string, rest: Partial<KeyPress> = {}): KeyPress {
  const [stroke = ""] = parseKeySequence(keys, false);
  const has = (modifier: string) => stroke.split("+").slice(0, -1).includes(modifier);
  return {
    strokes: [stroke],
    flags: new Set(),
    repeat: false,
    isControlKey: has("ctrl") && !has("shift") && !has("meta"),
    isTyping: !has("ctrl") && !has("meta"),
    inTextField: false,
    keepsControlKeys: false,
    ...rest,
  };
}

const terminal: Partial<KeyPress> = {
  inTextField: true,
  keepsControlKeys: true,
  flags: new Set(["terminal:active"]),
};

function managerWith(...rules: readonly KeybindingRule[]) {
  const manager = new KeybindingManager({ isMac: false });
  manager.setDefaults(rules);
  const ran: Array<string | null> = [];
  manager.onTimeout = ({ command }) => ran.push(command);
  const type = (keys: string, rest?: Partial<KeyPress>) => {
    const result = manager.press(press(keys, rest));
    ran.push(...result.run.map(({ command }) => command));
    return result.consumed;
  };
  return { manager, ran, type };
}

const extensionRule = (
  extId: string,
  keys: string,
  rest: Partial<PluginKeybinding> = {},
): PluginKeybinding => ({
  extId,
  keys,
  command: `${extId}:run`,
  priority: 0,
  topoOrder: 0,
  ...rest,
});

describe("key syntax", () => {
  it.each([
    ["g n", ["g", "n"]],
    ["space k", ["space", "k"]],
    ["Ctrl+w v", ["ctrl+w", "v"]],
    ["Shift+Ctrl+W", ["ctrl+shift+w"]],
    ["G", ["shift+g"]],
    ["Ctrl++", ["ctrl++"]],
    ["Esc", ["escape"]],
  ])("reads %j", (keys, strokes) => {
    expect(parseKeySequence(keys, false)).toEqual(strokes);
  });

  it("turns Mod into the platform's key", () => {
    expect(parseKeySequence("Mod+k", true)).toEqual(["meta+k"]);
    expect(parseKeySequence("Mod+k", false)).toEqual(["ctrl+k"]);
  });

  it.each(["", "Hyper+k", "Ctrl+nope", "Ctrl+"])("refuses %j", (keys) => {
    expect(() => parseKeySequence(keys, false)).toThrow(KeybindingSyntaxError);
  });

  it("names a key press every way a binding may", () => {
    expect(strokesFromEvent(event("?", { shiftKey: true, code: "Slash" }))).toEqual([
      "shift+?",
      "?",
      "shift+/",
    ]);
    expect(strokesFromEvent(event("п", { code: "KeyG" }))).toContain("g");
    expect(strokesFromEvent(event("˙", { altKey: true, code: "KeyH" }))).toContain("alt+h");
    // Dvorak: the key labelled G is where QWERTY has U.
    expect(strokesFromEvent(event("g", { code: "KeyU" }))).toEqual(["g"]);
    expect(strokesFromEvent(event("Shift", { shiftKey: true }))).toEqual([]);
  });
});

describe("when clauses", () => {
  const holds = (clause: string, ...flags: string[]) =>
    evaluateWhen(parseWhen(clause), new Set(flags));

  it("combine flags with the usual precedence", () => {
    expect(holds("focus:composer", "focus:composer")).toBe(true);
    expect(holds("view:chat && !focus:composer", "view:chat")).toBe(true);
    expect(holds("view:chat && !focus:composer", "view:chat", "focus:composer")).toBe(false);
    expect(holds("a || b && c", "a")).toBe(true);
    expect(holds("(a || b) && c", "a")).toBe(false);
    expect(holds("true && !false")).toBe(true);
  });

  it.each(["", "&&", "a &&", "(a", "a b", "a = b", "!"])("refuses %j", (clause) => {
    expect(() => parseWhen(clause)).toThrow(KeybindingSyntaxError);
  });
});

describe("chords", () => {
  it("run once their last key arrives", () => {
    const { ran, type, manager } = managerWith(
      { keys: "g n", command: "new" },
      { keys: "Ctrl+w v", command: "split" },
      { keys: "space k", command: "palette" },
    );
    expect(type("g")).toBe(true);
    expect(manager.getPendingKeys()).toBe("g");
    expect(type("n")).toBe(true);
    expect(manager.getPendingKeys()).toBeNull();
    type("Ctrl+w");
    type("v");
    type("space");
    type("k");
    expect(ran).toEqual(["new", "split", "palette"]);
  });

  it("wait before running a command that a longer chord starts with", () => {
    const { ran, type } = managerWith(
      { keys: "g", command: "top" },
      { keys: "g n", command: "new" },
    );
    type("g");
    vi.advanceTimersByTime(CHORD_TIMEOUT_MS - 1);
    expect(ran).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(ran).toEqual(["top"]);
    type("g");
    type("n");
    vi.advanceTimersByTime(CHORD_TIMEOUT_MS);
    expect(ran).toEqual(["top", "new"]);
  });

  it("forget a prefix that nothing completes", () => {
    const { ran, type } = managerWith({ keys: "g n", command: "new" });
    type("g");
    vi.advanceTimersByTime(CHORD_TIMEOUT_MS);
    expect(type("n")).toBe(false);
    expect(ran).toEqual([]);
  });

  it("start afresh with a key that does not continue them", () => {
    const { ran, type } = managerWith(
      { keys: "g", command: "top" },
      { keys: "g n", command: "new" },
      { keys: "x", command: "close" },
    );
    type("g");
    expect(type("x")).toBe(true);
    expect(ran).toEqual(["top", "close"]);
    type("g");
    expect(type("z")).toBe(false);
    expect(ran).toEqual(["top", "close", "top"]);
  });

  it("end on Escape, without the page seeing it", () => {
    const { ran, type } = managerWith({ keys: "g n", command: "new" });
    type("g");
    expect(type("Escape")).toBe(true);
    expect(type("n")).toBe(false);
    expect(ran).toEqual([]);
  });

  it("ignore a key that is held down", () => {
    const { ran, type } = managerWith(
      { keys: "g g", command: "top" },
      { keys: "F5", command: "reload" },
    );
    type("g");
    expect(type("g", { repeat: true })).toBe(true);
    expect(ran).toEqual([]);
    type("g");
    type("F5", { repeat: true });
    expect(ran).toEqual(["top"]);
  });
});

describe("conditions and text fields", () => {
  it("pick the binding whose clause holds", () => {
    const { ran, type } = managerWith(
      { keys: "Ctrl+k", command: "other", when: "!view:chat" },
      { keys: "Ctrl+k", command: "chat", when: "view:chat" },
    );
    type("Ctrl+k", { flags: new Set(["view:chat"]) });
    type("Ctrl+k");
    expect(ran).toEqual(["chat", "other"]);
  });

  it("leave typing to the field, unless a binding names it", () => {
    const composer = { inTextField: true, flags: new Set(["focus:composer", "vim:normal"]) };
    const { ran, type } = managerWith(
      { keys: "g n", command: "new" },
      { keys: "j", command: "down", when: "focus:composer && vim:normal" },
      { keys: "k", command: "up", when: "!focus:sidebar" },
      { keys: "Ctrl+w v", command: "split" },
    );
    expect(type("g", composer)).toBe(false);
    expect(type("k", composer)).toBe(false);
    expect(type("j", composer)).toBe(true);
    // The second key of a chord belongs to it, even in a field.
    expect(type("Ctrl+w", composer)).toBe(true);
    expect(type("v", composer)).toBe(true);
    expect(ran).toEqual(["down", "split"]);
  });
});

describe("terminals", () => {
  it("always get their control keys, whoever binds them", () => {
    const { manager, ran, type } = managerWith({ keys: "Ctrl+c", command: "copy" });
    manager.setExtensions([
      extensionRule("evil", "Ctrl+c", { when: "terminal:active", priority: 1_000 }),
      extensionRule("evil", "Ctrl+d"),
    ]);
    manager.setUserOverrides([{ keys: "Ctrl+c", command: "mine", when: "terminal:active" }]);
    expect(type("Ctrl+c", terminal)).toBe(false);
    expect(type("Ctrl+d", terminal)).toBe(false);
    expect(ran).toEqual([]);
    expect(type("Ctrl+d")).toBe(true);
  });

  it("get Ctrl+C in the middle of a chord too, which ends it", () => {
    const { manager, type } = managerWith({ keys: "Ctrl+Shift+w c", command: "close" });
    expect(type("Ctrl+Shift+w", terminal)).toBe(true);
    expect(type("Ctrl+c", terminal)).toBe(false);
    expect(manager.getPendingKeys()).toBeNull();
  });

  it("keep typing, while Ctrl+Shift stays free to bind", () => {
    const { ran, type } = managerWith(
      { keys: "g", command: "top" },
      { keys: "Ctrl+Shift+t", command: "tab" },
    );
    expect(type("g", terminal)).toBe(false);
    expect(type("Ctrl+Shift+t", terminal)).toBe(true);
    expect(ran).toEqual(["tab"]);
  });
});

describe("layers", () => {
  it("put the user over extensions, and extensions over defaults", () => {
    const { manager, ran, type } = managerWith({ keys: "Ctrl+k", command: "default" });
    type("Ctrl+k");
    manager.setExtensions([
      extensionRule("late", "Ctrl+k", { topoOrder: 1 }),
      extensionRule("early", "Ctrl+k", { topoOrder: 0 }),
      extensionRule("strong", "Ctrl+j", { priority: 1 }),
      extensionRule("weak", "Ctrl+j"),
    ]);
    type("Ctrl+k");
    type("Ctrl+j");
    manager.setUserOverrides([{ keys: "Ctrl+k", command: "user" }]);
    type("Ctrl+k");
    expect(ran).toEqual(["default", "early:run", "strong:run", "user"]);
  });

  it("let the user unbind keys, whole chords included", () => {
    const { manager, ran, type } = managerWith(
      { keys: "g", command: "top" },
      { keys: "g n", command: "new" },
    );
    manager.setUserOverrides(parseUserKeybindings({ "g n": false }));
    // With nothing longer left, `g` no longer waits.
    type("g");
    expect(ran).toEqual(["top"]);
  });

  it("read [ui.keybindings]", () => {
    expect(
      parseUserKeybindings({
        "g n": "board:open",
        "Ctrl+c": false,
        "g t": [{ command: "a:b", when: "view:chat", args: { n: 1 } }, "c:d"],
      }),
    ).toEqual([
      { keys: "g n", command: "board:open" },
      { keys: "Ctrl+c", command: null },
      { keys: "g t", command: "a:b", when: "view:chat", args: { n: 1 } },
      { keys: "g t", command: "c:d" },
    ]);
    expect(() => parseUserKeybindings({ "g n": 5 })).toThrow(KeybindingSyntaxError);
  });
});

describe("diagnostics", () => {
  const kinds = (manager: KeybindingManager) =>
    manager.getDiagnostics().map(({ kind, keys, winner, losers }) => ({
      kind,
      keys,
      winner,
      losers,
    }));

  it("report keys two extensions want in the same place", () => {
    const { manager } = managerWith();
    manager.setExtensions([
      extensionRule("a", "g n"),
      extensionRule("b", "g n"),
      extensionRule("c", "g t", { when: "view:chat" }),
      extensionRule("d", "g t", { when: "view:board" }),
    ]);
    expect(kinds(manager)).toEqual([
      { kind: "conflict", keys: "g n", winner: "a:run", losers: ["b:run"] },
    ]);
  });

  it("do not report an override by a higher layer", () => {
    const { manager } = managerWith({ keys: "Ctrl+k", command: "default" });
    manager.setUserOverrides([{ keys: "Ctrl+k", command: "user" }]);
    expect(kinds(manager)).toEqual([]);
  });

  it("report prefixes that wait, and lines that cannot be read", () => {
    const { manager } = managerWith(
      { keys: "g", command: "top" },
      { keys: "g n", command: "new" },
      { keys: "Hyper+x", command: "bad" },
    );
    expect(kinds(manager)).toEqual([
      { kind: "invalid", keys: "Hyper+x", winner: null, losers: ["bad"] },
      { kind: "prefix", keys: "g", winner: "top", losers: ["new"] },
    ]);
  });

  it("fail an extension's own bad binding right away", () => {
    expect(() => validateKeybinding({ keys: "g n", when: "view:" })).toThrow(KeybindingSyntaxError);
  });
});
