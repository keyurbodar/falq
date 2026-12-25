import type { Disposer, JsonValue } from "@falq/sdk";

import {
  evaluateWhen,
  KeybindingSyntaxError,
  parseKeySequence,
  parseWhen,
  positiveFlags,
  type Stroke,
  whenClausesOverlap,
  type WhenNode,
} from "./keySyntax";
import type { PluginKeybinding } from "./registry";

/** How long a prefix waits for its next key, as Vim's `timeoutlen`. */
export const CHORD_TIMEOUT_MS = 1_000;

export type KeybindingLayer = "default" | "extension" | "user";

export interface KeybindingRule {
  readonly keys: string;
  /** Null unbinds the keys: bindings of lower layers for them stop working. */
  readonly command: string | null;
  readonly args?: JsonValue | undefined;
  readonly when?: string | undefined;
}

export interface CompiledKeybinding {
  readonly keys: string;
  readonly sequence: readonly Stroke[];
  readonly command: string | null;
  readonly args: JsonValue;
  readonly when: string | null;
  readonly condition: WhenNode | null;
  readonly wants: ReadonlySet<string>;
  readonly layer: KeybindingLayer;
  readonly extId: string | null;
}

export interface KeybindingDiagnostic {
  readonly kind: "invalid" | "conflict" | "prefix";
  readonly keys: string;
  readonly winner: string | null;
  readonly losers: readonly string[];
  readonly message: string;
}

/** What the page says about a key press. */
export interface KeyPress {
  readonly strokes: readonly Stroke[];
  readonly flags: ReadonlySet<string>;
  readonly repeat: boolean;
  /** Ctrl with a key and neither Shift nor Cmd: what a terminal sends as a control character. */
  readonly isControlKey: boolean;
  /** Neither Ctrl nor Cmd, and not a function key: what a text field takes as typing. */
  readonly isTyping: boolean;
  readonly inTextField: boolean;
  /** A terminal has the keyboard, so control keys and typing are its own. */
  readonly keepsControlKeys: boolean;
}

export interface KeyResult {
  /** Whether the page and its text fields should not see the key. */
  readonly consumed: boolean;
  readonly run: readonly CompiledKeybinding[];
}

interface PendingChord {
  readonly depth: number;
  readonly candidates: readonly CompiledKeybinding[];
  /** The binding that is complete already, and runs if no longer one follows. */
  readonly complete: CompiledKeybinding | undefined;
  readonly keys: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

const PASS: KeyResult = { consumed: false, run: [] };

const describe = (binding: CompiledKeybinding) => binding.command ?? "(unbound)";
const sequenceKey = (sequence: readonly Stroke[]) => sequence.join(" ");

/** Throws a `KeybindingSyntaxError` when the keys or the condition cannot be read. */
export function validateKeybinding(rule: Pick<KeybindingRule, "keys" | "when">): void {
  parseKeySequence(rule.keys, false);
  if (rule.when !== undefined) parseWhen(rule.when);
}

/**
 * `[ui.keybindings]`: keys to a command, to `false` to unbind them, or to
 * `{ command, when, args }`, or a list of these.
 */
export function parseUserKeybindings(table: Readonly<Record<string, unknown>>): KeybindingRule[] {
  return Object.entries(table).flatMap(([keys, value]) =>
    (Array.isArray(value) ? value : [value]).map((entry: unknown): KeybindingRule => {
      if (entry === false) return { keys, command: null };
      if (typeof entry === "string") return { keys, command: entry };
      const { command, when, args } = (typeof entry === "object" ? (entry ?? {}) : {}) as Record<
        string,
        unknown
      >;
      if (typeof command !== "string" && command !== false) {
        throw new KeybindingSyntaxError(`"${keys}" under [ui.keybindings] names no command.`);
      }
      return {
        keys,
        command: command === false ? null : command,
        ...(typeof when === "string" ? { when } : {}),
        ...(args === undefined ? {} : { args: args as JsonValue }),
      };
    }),
  );
}

/**
 * The chord state machine over three layers of bindings: defaults, then extensions, then the user.
 * It knows nothing of the DOM; `keybindings.tsx` feeds it.
 */
export class KeybindingManager {
  readonly #isMac: boolean;
  readonly #timeoutMs: number;
  readonly #listeners = new Set<() => void>();
  #defaults: readonly KeybindingRule[] = [];
  #extensions: readonly PluginKeybinding[] = [];
  #user: readonly KeybindingRule[] = [];
  /** Winners first. */
  #compiled: readonly CompiledKeybinding[] = [];
  #invalid: readonly KeybindingDiagnostic[] = [];
  #diagnostics: readonly KeybindingDiagnostic[] | null = null;
  #pending: PendingChord | null = null;
  /** Runs a binding whose chord timed out. */
  onTimeout: (binding: CompiledKeybinding) => void = () => {};

  constructor(options: { readonly isMac: boolean; readonly timeoutMs?: number }) {
    this.#isMac = options.isMac;
    this.#timeoutMs = options.timeoutMs ?? CHORD_TIMEOUT_MS;
  }

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  /** The keys typed so far of an unfinished chord. */
  readonly getPendingKeys = (): string | null => this.#pending?.keys ?? null;

  setDefaults(rules: readonly KeybindingRule[]): void {
    this.#defaults = rules;
    this.#compile();
  }

  setExtensions(bindings: readonly PluginKeybinding[]): void {
    if (bindings === this.#extensions) return;
    this.#extensions = bindings;
    this.#compile();
  }

  setUserOverrides(rules: readonly KeybindingRule[]): void {
    this.#user = rules;
    this.#compile();
  }

  #compile(): void {
    this.cancel();
    const invalid: KeybindingDiagnostic[] = [];
    const compile = (rule: KeybindingRule, layer: KeybindingLayer, extId: string | null = null) => {
      try {
        const condition = rule.when === undefined ? null : parseWhen(rule.when);
        const compiled: CompiledKeybinding = {
          keys: rule.keys,
          sequence: parseKeySequence(rule.keys, this.#isMac),
          command: rule.command,
          args: rule.args ?? null,
          when: rule.when ?? null,
          condition,
          wants: positiveFlags(condition),
          layer,
          extId,
        };
        return [compiled];
      } catch (error) {
        if (!(error instanceof KeybindingSyntaxError)) throw error;
        invalid.push({
          kind: "invalid",
          keys: rule.keys,
          winner: null,
          losers: [rule.command ?? "(unbound)"],
          message: error.message,
        });
        return [];
      }
    };
    // In a list the user or Falq wrote, the later line wins.
    this.#compiled = [
      ...this.#user.toReversed().flatMap((rule) => compile(rule, "user")),
      ...this.#extensions
        .toSorted(
          (a, b) =>
            b.priority - a.priority ||
            a.topoOrder - b.topoOrder ||
            (a.extId < b.extId ? -1 : a.extId > b.extId ? 1 : 0),
        )
        .flatMap((rule) => compile(rule, "extension", rule.extId)),
      ...this.#defaults.toReversed().flatMap((rule) => compile(rule, "default")),
    ];
    this.#invalid = invalid;
    this.#diagnostics = null;
    for (const listener of Array.from(this.#listeners)) listener();
  }

  getBindings(): readonly CompiledKeybinding[] {
    return this.#compiled;
  }

  /** Bad syntax, keys two commands of one layer share, and keys that wait because a longer chord starts with them. */
  readonly getDiagnostics = (): readonly KeybindingDiagnostic[] => {
    this.#diagnostics ??= [...this.#invalid, ...this.#findConflicts()];
    return this.#diagnostics;
  };

  #findConflicts(): KeybindingDiagnostic[] {
    const diagnostics: KeybindingDiagnostic[] = [];
    const bySequence = new Map<string, CompiledKeybinding[]>();
    for (const binding of this.#compiled) {
      const key = sequenceKey(binding.sequence);
      const group = bySequence.get(key);
      if (group) group.push(binding);
      else bySequence.set(key, [binding]);
    }
    for (const group of bySequence.values()) {
      const claimed = new Set<CompiledKeybinding>();
      for (const [index, winner] of group.entries()) {
        if (claimed.has(winner)) continue;
        // An override of a lower layer is the point of layers, not a conflict.
        const losers = group
          .slice(index + 1)
          .filter(
            (other) =>
              other.layer === winner.layer &&
              other.command !== winner.command &&
              whenClausesOverlap(winner.condition, other.condition),
          );
        if (losers.length === 0) continue;
        for (const loser of losers) claimed.add(loser);
        diagnostics.push({
          kind: "conflict",
          keys: winner.keys,
          winner: winner.command,
          losers: losers.map(describe),
          message: `"${winner.keys}" runs ${describe(winner)}; ${losers.map(describe).join(", ")} also asked for it.`,
        });
      }
    }
    for (const binding of this.#compiled) {
      if (binding.command === null) continue;
      const longer = this.#compiled.filter(
        (other) =>
          other.command !== null &&
          other.sequence.length > binding.sequence.length &&
          binding.sequence.every((stroke, index) => stroke === other.sequence[index]) &&
          whenClausesOverlap(binding.condition, other.condition),
      );
      if (longer.length === 0) continue;
      diagnostics.push({
        kind: "prefix",
        keys: binding.keys,
        winner: binding.command,
        losers: longer.map(describe),
        message: `"${binding.keys}" waits ${this.#timeoutMs} ms because ${longer.map(({ keys }) => `"${keys}"`).join(", ")} starts with it.`,
      });
    }
    return diagnostics;
  }

  /** Forgets an unfinished chord. */
  cancel(): void {
    if (this.#pending) clearTimeout(this.#pending.timer);
    this.#pending = null;
  }

  press(press: KeyPress): KeyResult {
    if (press.strokes.length === 0) return PASS;
    // Ctrl+C reaches the process whatever is bound to it, even in the middle of a chord.
    if (press.keepsControlKeys && press.isControlKey) {
      this.cancel();
      return PASS;
    }
    const pending = this.#pending;
    if (!pending) return this.#advance(press, this.#startable(press), 0, "");
    if (press.repeat) return { consumed: true, run: [] };

    const candidates = pending.candidates.filter((binding) =>
      evaluateWhen(binding.condition, press.flags),
    );
    const next = this.#advance(press, candidates, pending.depth, pending.keys);
    if (next.consumed) return next;
    this.cancel();
    if (press.strokes.includes("escape")) return { consumed: true, run: [] };
    // As in Vim: the chord ends here, and this key starts afresh.
    const fresh = this.press(press);
    return pending.complete
      ? { consumed: fresh.consumed, run: [pending.complete, ...fresh.run] }
      : fresh;
  }

  /** Bindings that hold here and may take the first key from whatever has the focus. */
  #startable(press: KeyPress): readonly CompiledKeybinding[] {
    return this.#compiled.filter((binding) => {
      if (!evaluateWhen(binding.condition, press.flags)) return false;
      if (!press.isTyping || !(press.inTextField || press.keepsControlKeys)) return true;
      // Typing is only taken from a field by a binding that names it.
      return press.keepsControlKeys
        ? binding.wants.has("terminal:active")
        : Array.from(binding.wants).some((flag) => flag.startsWith("focus:"));
    });
  }

  #advance(
    press: KeyPress,
    candidates: readonly CompiledKeybinding[],
    depth: number,
    typed: string,
  ): KeyResult {
    // The first binding of a sequence has the highest precedence; it hides the others, or, when it
    // is an unbind, all of them.
    const seen = new Set<string>();
    const matching = candidates.filter((binding) => {
      const stroke = binding.sequence[depth];
      if (stroke === undefined || !press.strokes.includes(stroke)) return false;
      const key = sequenceKey(binding.sequence);
      if (seen.has(key)) return false;
      seen.add(key);
      return binding.command !== null;
    });
    const complete = matching.find(({ sequence }) => sequence.length === depth + 1);
    const longer = matching.filter(({ sequence }) => sequence.length > depth + 1);
    if (longer.length === 0) {
      if (!complete) return PASS;
      this.cancel();
      return { consumed: true, run: press.repeat ? [] : [complete] };
    }
    // Holding a key down does not start a chord.
    if (press.repeat) return PASS;
    this.cancel();
    this.#pending = {
      depth: depth + 1,
      candidates: longer,
      complete,
      keys: [typed, press.strokes[0]].filter(Boolean).join(" "),
      timer: setTimeout(() => {
        this.cancel();
        if (complete) this.onTimeout(complete);
      }, this.#timeoutMs),
    };
    return { consumed: true, run: [] };
  }
}
