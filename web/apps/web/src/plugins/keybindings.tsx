import type { Disposer } from "@falq/sdk";
import { type ReactNode, use, useEffect, useLayoutEffect, useRef } from "react";

import type { CommandHandler, CommandRunner } from "./commands";
import type {
  CompiledKeybinding,
  KeybindingManager,
  KeyPress,
  KeyResult,
} from "./keybindingEngine";
import { strokesFromEvent } from "./keySyntax";
import { usePaneThreadId } from "./paneScope";
import type { PluginRegistry } from "./registry";
import { PluginRuntimeContext } from "./runtimeContext";
import { isSealedDialogOpen } from "./sealedDialog";
import type { TopicStore } from "./topics";

export type ScopeCommands = Readonly<Record<string, CommandHandler>>;

interface ScopeInfo {
  readonly focus: string | undefined;
  readonly keeps: "control-keys" | undefined;
  readonly commands: ScopeCommands;
  readonly threadId: string | null;
}

/** Where a key was pressed: what its binding's command runs against. */
interface KeyOrigin {
  readonly scopes: readonly ScopeCommands[];
  readonly threadId: string | null;
}

const TEXT_FIELD =
  'textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], input:not([type="button"], [type="checkbox"], [type="radio"], [type="submit"], [type="reset"], [type="range"], [type="color"], [type="file"])';

const isElement = (target: EventTarget | undefined): target is Element =>
  target !== undefined && "nodeType" in target && target.nodeType === 1;

export interface KeybindingControllerOptions {
  readonly manager: KeybindingManager;
  readonly registry: PluginRegistry;
  readonly commands: CommandRunner;
  readonly topics: TopicStore;
  /** Commands Falq itself answers, whatever has the focus. */
  readonly hostCommands?: ScopeCommands;
  /** More flags for `when` clauses, read at each key press. */
  readonly readFlags?: (event: KeyboardEvent) => Iterable<string>;
}

/** Turns key presses in the page into commands, using the `<CommandScope>`s around the focus. */
export class KeybindingController {
  readonly manager: KeybindingManager;
  readonly #options: KeybindingControllerOptions;
  readonly #scopes = new WeakMap<Element, ScopeInfo>();
  readonly #views = new Map<string, number>();
  #lastOrigin: KeyOrigin = { scopes: [], threadId: null };

  constructor(options: KeybindingControllerOptions) {
    this.#options = options;
    this.manager = options.manager;
    this.manager.onTimeout = (binding) => this.#run(binding, this.#lastOrigin);
  }

  setScope(element: Element, info: ScopeInfo): Disposer {
    this.#scopes.set(element, info);
    return () => {
      if (this.#scopes.get(element) === info) this.#scopes.delete(element);
    };
  }

  /** Counted, since tiled panes can show one view several times. */
  addView(view: string): Disposer {
    this.#views.set(view, (this.#views.get(view) ?? 0) + 1);
    return () => {
      const count = (this.#views.get(view) ?? 1) - 1;
      if (count > 0) this.#views.set(view, count);
      else this.#views.delete(view);
    };
  }

  /** Listens in one window. A thread pop-out needs a call of its own. */
  attach(view: Window): Disposer {
    const { registry } = this.#options;
    const syncBindings = () => this.manager.setExtensions(registry.getKeybindings());
    syncBindings();
    const stopSyncing = registry.subscribe(syncBindings);
    const onKeyDown = (event: KeyboardEvent) => void this.handleKeyDown(event);
    const onBlur = () => this.manager.cancel();
    // Before the focused widget, since editors and terminals consume the keys they know.
    view.addEventListener("keydown", onKeyDown, { capture: true });
    view.addEventListener("blur", onBlur);
    return () => {
      stopSyncing();
      this.manager.cancel();
      view.removeEventListener("keydown", onKeyDown, { capture: true });
      view.removeEventListener("blur", onBlur);
    };
  }

  handleKeyDown(event: KeyboardEvent): KeyResult {
    const pass: KeyResult = { consumed: false, run: [] };
    // Answering an approval is typing at Falq, not at whatever is bound behind it.
    if (isSealedDialogOpen()) {
      this.manager.cancel();
      return pass;
    }
    if (event.isComposing || event.keyCode === 229) return pass;
    const path = event.composedPath().filter(isElement);
    if (path.some((element) => element.hasAttribute("data-keybinding-capture"))) return pass;

    const { press, origin } = this.#read(event, path);
    this.#lastOrigin = origin;
    const result = this.manager.press(press);
    if (result.consumed) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    for (const binding of result.run) this.#run(binding, origin);
    return result;
  }

  #read(event: KeyboardEvent, path: readonly Element[]) {
    const flags = new Set<string>(this.#options.readFlags?.(event));
    for (const view of this.#views.keys()) flags.add(`view:${view}`);
    const scopes: ScopeCommands[] = [];
    let threadId: string | null = null;
    for (const element of path) {
      const scope = this.#scopes.get(element);
      if (!scope) continue;
      if (scope.focus !== undefined) flags.add(`focus:${scope.focus}`);
      if (scope.keeps === "control-keys") flags.add("terminal:active");
      scopes.push(scope.commands);
      threadId ??= scope.threadId;
    }
    // Falq's terminals and composer carry these already, with or without a scope around them.
    if (path.some((element) => element.hasAttribute("data-terminal-owner"))) {
      flags.add("terminal:active");
    }
    if (path.some((element) => element.getAttribute("data-workspace-area") === "composer")) {
      flags.add("focus:composer");
    }
    if (this.#options.hostCommands) scopes.push(this.#options.hostCommands);

    const command = event.ctrlKey || event.metaKey;
    // AltGr types characters, though Windows reports it as Ctrl+Alt.
    const altGraph = event.getModifierState("AltGraph");
    const press: KeyPress = {
      strokes: altGraph ? [] : strokesFromEvent(event),
      flags,
      repeat: event.repeat,
      isControlKey: event.ctrlKey && !event.metaKey && !event.shiftKey,
      isTyping: !command && !/^F\d+$/.test(event.key),
      inTextField: path[0]?.closest(TEXT_FIELD) != null,
      keepsControlKeys: flags.has("terminal:active"),
    };
    return { press, origin: { scopes, threadId } };
  }

  #run(binding: CompiledKeybinding, origin: KeyOrigin): void {
    if (binding.command === null) return;
    const activeThreadId = this.#options.topics.get("activeThreadId");
    this.#options.commands
      .exec({
        id: binding.command,
        args: binding.args,
        scopes: origin.scopes,
        threadId: origin.threadId ?? (typeof activeThreadId === "string" ? activeThreadId : null),
        extId: binding.extId,
      })
      // An extension's own failure was reported by the runner. A key has no caller to tell.
      .catch((error: unknown) => {
        console.warn(`"${binding.keys}" could not run ${binding.command}:`, error);
      });
  }
}

export interface CommandScopeProps {
  /** `global` covers the whole page, wherever the focus is, and adds no element to it. */
  readonly scope?: "global";
  /** Turns on `focus:<name>` while the focus is inside. */
  readonly focus?: string;
  /** Turns on `view:<name>` while this is mounted. */
  readonly view?: string;
  /**
   * For terminals. While the focus is inside, `terminal:active` is on, and Ctrl keys such as
   * Ctrl+C and Ctrl+D always reach the process.
   */
  readonly keeps?: "control-keys";
  /** Answers commands while the focus is inside. The innermost scope with a handler wins. */
  readonly commands?: ScopeCommands;
  readonly children?: ReactNode;
}

const NO_COMMANDS: ScopeCommands = {};

/**
 * Names a part of the page for `when` clauses and commands. Its element has no box of its own, and
 * a scope that only names a view adds none, so selectors between siblings keep matching.
 */
export function CommandScope({
  scope,
  focus,
  view,
  keeps,
  commands = NO_COMMANDS,
  children,
}: CommandScopeProps) {
  const controller = use(PluginRuntimeContext)?.keybindings;
  const threadId = usePaneThreadId();
  const viewOnly =
    view !== undefined &&
    focus === undefined &&
    keeps === undefined &&
    commands === NO_COMMANDS &&
    threadId === null;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = scope === "global" ? document.documentElement : ref.current;
    if (!controller || !element) return;
    return controller.setScope(element, { focus, keeps, commands, threadId });
  }, [controller, scope, focus, keeps, commands, threadId, viewOnly]);
  useEffect(
    () => (controller && view !== undefined ? controller.addView(view) : undefined),
    [controller, view],
  );
  if (scope === "global" || viewOnly) return children;
  return (
    <div ref={ref} style={{ display: "contents" }}>
      {children}
    </div>
  );
}
