/** Parsing for key sequences (`Ctrl+w v`) and `when` clauses (`view:chat && !focus:composer`). */

export class KeybindingSyntaxError extends Error {
  override readonly name = "KeybindingSyntaxError";
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  " ": "space",
  spacebar: "space",
  esc: "escape",
  return: "enter",
  del: "delete",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
  plus: "+",
};

type Modifier = "ctrl" | "alt" | "shift" | "meta";

const MODIFIER_ALIASES: Readonly<Record<string, Modifier | "mod">> = {
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
  meta: "meta",
  cmd: "meta",
  command: "meta",
  super: "meta",
  mod: "mod",
};

const NAMED_KEY =
  /^(?:space|escape|enter|tab|backspace|delete|insert|home|end|pageup|pagedown|arrow(?:up|down|left|right)|f(?:[1-9]|1\d|2[0-4]))$/;

/** One key press as text: modifiers in a fixed order, then the key, such as `ctrl+shift+i`. */
export type Stroke = string;

function formatStroke(modifiers: ReadonlySet<Modifier>, key: string): Stroke {
  const order: readonly Modifier[] = ["ctrl", "alt", "shift", "meta"];
  return [...order.filter((modifier) => modifiers.has(modifier)), key].join("+");
}

function parseStroke(text: string, isMac: boolean): Stroke {
  // The key itself can be `+`, as in `Ctrl++`.
  const parts = text === "+" ? ["+"] : text.replace(/\+\+$/, "+plus").split("+");
  const rawKey = parts.pop() ?? "";
  const modifiers = new Set<Modifier>();
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()];
    if (!modifier) throw new KeybindingSyntaxError(`"${part}" in "${text}" is not a modifier.`);
    modifiers.add(modifier === "mod" ? (isMac ? "meta" : "ctrl") : modifier);
  }
  const lower = rawKey.toLowerCase();
  const key = KEY_ALIASES[lower] ?? lower;
  if (Array.from(key).length !== 1 && !NAMED_KEY.test(key)) {
    throw new KeybindingSyntaxError(`"${rawKey}" in "${text}" is not a key.`);
  }
  // As in Vim, a bare `G` is Shift+g. With modifiers, `Ctrl+W` is only a way to write Ctrl+w.
  if (parts.length === 0 && rawKey.length === 1 && rawKey !== lower) modifiers.add("shift");
  return formatStroke(modifiers, key);
}

/** The strokes of `g n`, `space k` or `Ctrl+w v`. */
export function parseKeySequence(keys: string, isMac: boolean): readonly Stroke[] {
  const steps = keys.trim().split(/\s+/).filter(Boolean);
  if (steps.length === 0) throw new KeybindingSyntaxError("A keybinding needs at least one key.");
  return steps.map((step) => parseStroke(step, isMac));
}

export interface KeyEventLike {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
}

const CODE_SYMBOLS: Readonly<Record<string, string>> = {
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
};

function keyFromCode(code: string): string | undefined {
  return (
    /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase() ??
    /^Digit(\d)$/.exec(code)?.[1] ??
    CODE_SYMBOLS[code]
  );
}

/**
 * Every way a binding may name this key press. Shift+/ is both `?` and `Shift+/`, and a letter of
 * a non-Latin layout also counts as the Latin one on its key.
 */
export function strokesFromEvent(event: KeyEventLike): readonly Stroke[] {
  const lower = event.key.toLowerCase();
  const key = KEY_ALIASES[lower] ?? lower;
  if (key === "" || key === "dead" || key === "process" || key === "unidentified") return [];
  if (MODIFIER_ALIASES[key] || key === "altgraph" || key === "capslock") return [];

  const modifiers = new Set<Modifier>();
  if (event.ctrlKey) modifiers.add("ctrl");
  if (event.altKey) modifiers.add("alt");
  if (event.shiftKey) modifiers.add("shift");
  if (event.metaKey) modifiers.add("meta");
  const strokes = new Set<Stroke>([formatStroke(modifiers, key)]);
  if (Array.from(key).length === 1) {
    const isLetter = key.toUpperCase() !== key;
    if (!isLetter) {
      const unshifted = new Set(modifiers);
      unshifted.delete("shift");
      strokes.add(formatStroke(unshifted, key));
    }
    const physical = keyFromCode(event.code);
    // A Latin letter is already what the user reads on the key, wherever it sits.
    if (physical !== undefined && !/^[a-z]$/.test(key)) {
      strokes.add(formatStroke(modifiers, physical));
    }
  }
  return Array.from(strokes);
}

export type WhenNode =
  | { readonly type: "flag"; readonly name: string }
  | { readonly type: "not"; readonly node: WhenNode }
  | { readonly type: "and" | "or"; readonly left: WhenNode; readonly right: WhenNode };

const WHEN_TOKEN = /\s*(?:(&&|\|\||[!()])|([A-Za-z_][\w.-]*(?::[\w.-]+)*))/y;

/** `&&` binds tighter than `||`. Flags look like `focus:composer`; `true` and `false` are fixed. */
export function parseWhen(source: string): WhenNode {
  const tokens: string[] = [];
  WHEN_TOKEN.lastIndex = 0;
  const text = source.trimEnd();
  while (WHEN_TOKEN.lastIndex < text.length) {
    const at = WHEN_TOKEN.lastIndex;
    const match = WHEN_TOKEN.exec(text);
    if (!match) {
      throw new KeybindingSyntaxError(`Unexpected "${text.slice(at).trim()}" in "${source}".`);
    }
    tokens.push(match[1] ?? match[2] ?? "");
  }
  let index = 0;
  const fail = (): never => {
    throw new KeybindingSyntaxError(
      `"${source}" is not a complete condition${tokens[index] ? ` at "${tokens[index]}"` : ""}.`,
    );
  };
  const parseUnary = (): WhenNode => {
    const token = tokens[index];
    if (token === "!") {
      index++;
      return { type: "not", node: parseUnary() };
    }
    if (token === "(") {
      index++;
      const node = parseOr();
      if (tokens[index] !== ")") fail();
      index++;
      return node;
    }
    if (token === undefined || !/^[A-Za-z_]/.test(token)) return fail();
    index++;
    return { type: "flag", name: token };
  };
  const parseAnd = (): WhenNode => {
    let left = parseUnary();
    while (tokens[index] === "&&") {
      index++;
      left = { type: "and", left, right: parseUnary() };
    }
    return left;
  };
  const parseOr = (): WhenNode => {
    let left = parseAnd();
    while (tokens[index] === "||") {
      index++;
      left = { type: "or", left, right: parseAnd() };
    }
    return left;
  };
  const node = parseOr();
  if (index < tokens.length) fail();
  return node;
}

export function evaluateWhen(node: WhenNode | null, flags: ReadonlySet<string>): boolean {
  if (node === null) return true;
  switch (node.type) {
    case "flag":
      return node.name === "true" || (node.name !== "false" && flags.has(node.name));
    case "not":
      return !evaluateWhen(node.node, flags);
    case "and":
      return evaluateWhen(node.left, flags) && evaluateWhen(node.right, flags);
    case "or":
      return evaluateWhen(node.left, flags) || evaluateWhen(node.right, flags);
  }
}

function collectFlags(node: WhenNode | null, into: Set<string>, onlyPositive = false): Set<string> {
  const visit = (current: WhenNode, negated: boolean): void => {
    switch (current.type) {
      case "flag":
        if (!onlyPositive || !negated) into.add(current.name);
        return;
      case "not":
        return visit(current.node, !negated);
      case "and":
      case "or":
        visit(current.left, negated);
        visit(current.right, negated);
    }
  };
  if (node) visit(node, false);
  return into;
}

/** The flags a clause asks to be on, as `focus:composer` in `focus:composer && !vim:insert`. */
export const positiveFlags = (node: WhenNode | null): ReadonlySet<string> =>
  collectFlags(node, new Set(), true);

/** Whether one clause holds everywhere the other does, so that two bindings always collide there. */
export function whenClausesOverlap(a: WhenNode | null, b: WhenNode | null): boolean {
  if (a === null || b === null) return true;
  const flags = Array.from(collectFlags(b, collectFlags(a, new Set())));
  // Past this many flags the check costs more than the hint is worth.
  if (flags.length > 10) return false;
  let aImpliesB = true;
  let bImpliesA = true;
  for (let bits = 0; bits < 2 ** flags.length; bits++) {
    const on = new Set(flags.filter((_, index) => bits & (1 << index)));
    const aHolds = evaluateWhen(a, on);
    const bHolds = evaluateWhen(b, on);
    if (aHolds && !bHolds) aImpliesB = false;
    if (bHolds && !aHolds) bImpliesA = false;
  }
  return aImpliesB || bImpliesA;
}
