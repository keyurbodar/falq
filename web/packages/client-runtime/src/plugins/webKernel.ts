import {
  API_VERSION,
  type ComposerMentionProvider,
  type Disposer,
  type FalqPluginSdk,
  type FalqUi,
  isJsonValue,
  type JsonValue,
  Portal,
  SandboxedHtmlWidget,
  type SealedSurface,
  StatusBarItem,
  TitleBarItem,
  TitleBarTitle,
  Tokens,
  useAnchoredPosition,
  type UseTopic,
} from "@falq/sdk";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  CredentialStore,
  EnvironmentRegistry,
  type ConnectionCatalogEntry,
} from "../connection/index.ts";
import { type CommandHandler, type CommandRunner, UnknownCommandError } from "./commands.ts";
import type { ExtensionErrorReporter } from "./crashGuard.ts";
import type { DeclarativePanelDocument } from "./declarativeUi.ts";
import { onExtensionEvent } from "./extensionEvents.ts";
import {
  type CompiledKeybinding,
  type KeybindingManager,
  type KeyPress,
  type KeyResult,
  validateKeybinding,
} from "./keybindingEngine.ts";
import { strokesFromEvent } from "./keySyntax.ts";
import { createBoundLiveApi } from "./mobileSdkKernel.ts";
import { createPageSlot, type PageSlotStore } from "./pageSlots.ts";
import {
  type ExtensionRegistrations,
  type PluginRegistry,
  rejectSealedCommand,
  type SlotEntry,
} from "./registry.ts";
import type { TopicStore } from "./topics.ts";
import type { ExtensionTransport } from "./transport.ts";

// ---- Portal Store ----

export type PortalOutletName =
  | "titleBar.left"
  | "titleBar.title"
  | "titleBar.right"
  | "statusBar.left"
  | "statusBar.center"
  | "statusBar.right"
  | "overlay";

export class PortalOutlets {
  readonly #nodes = new Map<PortalOutletName, readonly HTMLElement[]>();
  readonly #listeners = new Set<() => void>();
  #titles: readonly string[] = [];

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #notify(): void {
    for (const listener of Array.from(this.#listeners)) listener();
  }

  getNode(name: PortalOutletName): HTMLElement | null {
    return this.#nodes.get(name)?.at(-1) ?? null;
  }

  addNode(name: PortalOutletName, node: HTMLElement): Disposer {
    this.#nodes.set(name, [...(this.#nodes.get(name) ?? []), node]);
    this.#notify();
    return () => {
      this.#nodes.set(name, this.#nodes.get(name)?.filter((other) => other !== node) ?? []);
      this.#notify();
    };
  }

  readonly getTopTitle = (): string | null => this.#titles.at(-1) ?? null;

  addTitle(id: string): Disposer {
    this.#titles = [...this.#titles, id];
    this.#notify();
    return () => {
      this.#titles = this.#titles.filter((other) => other !== id);
      this.#notify();
    };
  }
}

// ---- Keybinding Controller ----

export type ScopeCommands = Readonly<Record<string, CommandHandler>>;

export interface KeybindingScopeInfo {
  readonly focus: string | undefined;
  readonly keeps: "control-keys" | undefined;
  readonly commands: ScopeCommands;
  readonly threadId: string | null;
}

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
  readonly hostCommands?: ScopeCommands;
  readonly readFlags?: (event: KeyboardEvent) => Iterable<string>;
  readonly isSealedDialogOpen?: () => boolean;
}

export class KeybindingController {
  readonly manager: KeybindingManager;
  readonly #options: KeybindingControllerOptions;
  readonly #scopes = new WeakMap<Element, KeybindingScopeInfo>();
  readonly #views = new Map<string, number>();
  #lastOrigin: KeyOrigin = { scopes: [], threadId: null };

  constructor(options: KeybindingControllerOptions) {
    this.#options = options;
    this.manager = options.manager;
    this.manager.onTimeout = (binding) => this.#run(binding, this.#lastOrigin);
  }

  setScope(element: Element, info: KeybindingScopeInfo): Disposer {
    this.#scopes.set(element, info);
    return () => {
      if (this.#scopes.get(element) === info) this.#scopes.delete(element);
    };
  }

  addView(view: string): Disposer {
    this.#views.set(view, (this.#views.get(view) ?? 0) + 1);
    return () => {
      const count = (this.#views.get(view) ?? 1) - 1;
      if (count > 0) this.#views.set(view, count);
      else this.#views.delete(view);
    };
  }

  attach(view: Window): Disposer {
    const { registry } = this.#options;
    const syncBindings = () => this.manager.setExtensions(registry.getKeybindings());
    syncBindings();
    const stopSyncing = registry.subscribe(syncBindings);
    const onKeyDown = (event: KeyboardEvent) => void this.handleKeyDown(event);
    const onBlur = () => this.manager.cancel();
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
    if ((this.#options.isSealedDialogOpen ?? isSealedDialogOpen)()) {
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
    if (path.some((element) => element.hasAttribute("data-terminal-owner"))) {
      flags.add("terminal:active");
    }
    if (path.some((element) => element.getAttribute("data-workspace-area") === "composer")) {
      flags.add("focus:composer");
    }
    if (this.#options.hostCommands) scopes.push(this.#options.hostCommands);

    const command = event.ctrlKey || event.metaKey;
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
      .catch((error: unknown) => {
        console.warn(`"${binding.keys}" could not run ${binding.command}:`, error);
      });
  }
}

// ---- Pane Focus Store ----

export interface PaneRecord {
  readonly id: string;
  readonly threadId: string;
  readonly followsRoute: boolean;
}

let panes: readonly PaneRecord[] = [];
let usedPane: string | null = null;
const paneListeners = new Set<() => void>();

function notifyPanes(): void {
  for (const listener of Array.from(paneListeners)) listener();
}

export function subscribePanes(listener: () => void): () => void {
  paneListeners.add(listener);
  return () => void paneListeners.delete(listener);
}

export function getFrontPane(): PaneRecord | null {
  const used = panes.find(({ id }) => id === usedPane);
  return used ?? panes.find(({ followsRoute }) => followsRoute) ?? panes[0] ?? null;
}

export function markPaneUsed(id: string): void {
  if (usedPane === id) return;
  usedPane = id;
  notifyPanes();
}

export function registerPaneRecord(pane: PaneRecord): () => void {
  panes = [...panes, pane];
  notifyPanes();
  return () => {
    panes = panes.filter((other) => other !== pane);
    notifyPanes();
  };
}

// ---- Sandboxed HTML Widget Protocol ----

export const WIDGET_SANDBOX = "allow-scripts allow-modals";

const WIDGET_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export type WidgetMessage =
  | { readonly type: "height"; readonly height: number }
  | { readonly type: "state"; readonly state: JsonValue }
  | { readonly type: "action"; readonly name: string; readonly payload: JsonValue };

const widgetRuntime = (state: string) => `
(() => {
  const send = (message) => parent.postMessage({ falqWidget: 1, ...message }, "*");
  const listeners = new Set();
  let state = ${state};
  window.falq = Object.freeze({
    get state() { return state; },
    setState(next) { state = next; send({ type: "state", state: next }); },
    onState(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    action(name, payload = null) { send({ type: "action", name: String(name), payload }); },
  });
  addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.falqWidget !== 1 || event.data.type !== "state") return;
    state = event.data.state;
    for (const listener of listeners) listener(state);
  });
  const measure = () => send({ type: "height", height: document.documentElement.getBoundingClientRect().height });
  new ResizeObserver(measure).observe(document.documentElement);
  addEventListener("load", measure);
})();`;

export function buildWidgetDocument(html: string, state: JsonValue): string {
  const json = JSON.stringify(state)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}"><style>html{height:auto}body{margin:0}</style><script>${widgetRuntime(json)}</script></head><body>${html}</body></html>`;
}

export function parseWidgetMessage(data: unknown): WidgetMessage | null {
  if (typeof data !== "object" || data === null || !("falqWidget" in data) || !("type" in data)) {
    return null;
  }
  const { falqWidget, type, height, state, name, payload } = data as Record<string, unknown>;
  if (falqWidget !== 1) return null;
  if (type === "height") {
    return typeof height === "number" && Number.isFinite(height) && height >= 0
      ? { type, height }
      : null;
  }
  if (type === "state") return isJsonValue(state) ? { type, state } : null;
  if (type === "action") {
    return typeof name === "string" && name.length <= 200 && isJsonValue(payload)
      ? { type, name, payload }
      : null;
  }
  return null;
}

// ---- Surface Inspector State ----

export const TOGGLE_INSPECTOR_COMMAND = "core:inspector.toggle";
export const TOGGLE_INSPECTOR_KEYS = "Mod+Shift+I";

export class InspectorState {
  readonly #listeners = new Set<() => void>();
  #open = false;

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly isOpen = (): boolean => this.#open;

  readonly toggle = (): void => {
    this.#open = !this.#open;
    for (const listener of Array.from(this.#listeners)) listener();
  };
}

// ---- Declarative Extension Panel Store (Web Right Panel) ----

export interface DeclarativePanelRecord {
  readonly key: string;
  readonly extId: string;
  readonly surface: string;
  readonly threadId: string;
  readonly title: string;
  readonly document: DeclarativePanelDocument;
  readonly revision: number;
}

const declarativePanels = new Map<string, DeclarativePanelRecord>();
const declarativePanelListeners = new Set<() => void>();
let declarativePanelsSnapshot: readonly DeclarativePanelRecord[] = [];
let declarativeRevision = 0;

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPanelEventDoc(value: unknown): value is DeclarativePanelDocument {
  if (!isPlainObj(value)) return false;
  return isPlainObj(value.root) || Array.isArray(value.nodes) || isPlainObj(value.body);
}

function notifyDeclarativePanels(): void {
  declarativePanelsSnapshot = Array.from(declarativePanels.values());
  for (const listener of declarativePanelListeners) listener();
}

export function upsertDeclarativePanelFromEvent(data: unknown): void {
  if (!isPlainObj(data)) return;
  const extId =
    (typeof data.ext_id === "string" && data.ext_id.trim()) ||
    (typeof data.extId === "string" && data.extId.trim()) ||
    "";
  if (!extId) return;
  const surface =
    typeof data.surface === "string" && data.surface.trim() ? data.surface.trim() : "panel";
  const threadId =
    (typeof data.thread_id === "string" && data.thread_id.trim()) ||
    (typeof data.threadId === "string" && data.threadId.trim()) ||
    "";
  const rawDoc = data.document ?? data.tree;
  if (!isPanelEventDoc(rawDoc)) return;
  const title =
    (typeof rawDoc.title === "string" && rawDoc.title.trim()) ||
    (typeof data.title === "string" && data.title.trim()) ||
    extId;
  const key = `${extId}:${surface}`;
  declarativePanels.set(key, {
    key,
    extId,
    surface,
    threadId,
    title,
    document: rawDoc,
    revision: ++declarativeRevision,
  });
  notifyDeclarativePanels();
}

onExtensionEvent((event) => {
  if (event.name === "ext_ui_updated") {
    upsertDeclarativePanelFromEvent(event.data);
  }
});

export function subscribeDeclarativePanels(listener: () => void): () => void {
  declarativePanelListeners.add(listener);
  return () => {
    declarativePanelListeners.delete(listener);
  };
}

export function getDeclarativePanelsSnapshot(): readonly DeclarativePanelRecord[] {
  return declarativePanelsSnapshot;
}

export function getDeclarativePanelDocument(
  extId: string,
  surface?: string,
): DeclarativePanelRecord | null {
  if (surface) return declarativePanels.get(`${extId}:${surface}`) ?? null;
  for (const record of declarativePanels.values()) {
    if (record.extId === extId) return record;
  }
  return null;
}

// ---- Web Plugin SDK Factory ----

export interface WebPluginSdkServices {
  readonly transport: ExtensionTransport;
  readonly topics: TopicStore;
  readonly useTopic: UseTopic;
  readonly pageSlots: PageSlotStore;
  readonly commands: CommandRunner;
  readonly ui: FalqUi;
}

export function createWebPluginSdk(
  registrations: ExtensionRegistrations,
  { transport, topics, useTopic, pageSlots, commands, ui }: WebPluginSdkServices,
): FalqPluginSdk {
  const { id: extId, versionHash } = registrations.meta;
  const guarded =
    <Args extends readonly unknown[], Result>(
      capability: "kv" | "http" | "commands",
      action: string,
      call: (...args: Args) => Promise<Result>,
    ) =>
    async (...args: Args): Promise<Result> => {
      registrations.requireCap(capability, action);
      return call(...args);
    };

  const kvGet = guarded("kv", "use sdk.kv", (key: string) => transport.kvGet(extId, key));
  const activeThreadId = () => {
    const threadId = topics.get("activeThreadId");
    return typeof threadId === "string" ? threadId : null;
  };

  return Object.freeze<FalqPluginSdk>({
    apiVersion: API_VERSION,
    extension: Object.freeze({ id: extId, versionHash }),
    wrap: (token, component, options) => registrations.addLayer("wrap", token, component, options),
    replace: (token, component, options) =>
      registrations.addLayer("replace", token, component, options),
    registerSlot: (slot, contribution, options) =>
      registrations.addSlot(slot, contribution, options),
    registerPage: (path, component, options) =>
      registrations.addRoute("page", path, component, options),
    registerApp: (path, component, options) =>
      registrations.addRoute("app", path, component, options),
    registerModal: (id, component) => registrations.addModal(id, component),
    registerToolCard: (key, component, options) =>
      registrations.addLayer("replace", Tokens.ToolCard, component, { ...options, key }),
    registerBlockRenderer: (key, component, options) =>
      registrations.addLayer("replace", Tokens.CodeBlock, component, { ...options, key }),
    registerFileViewer: (key, component, options) =>
      registrations.addLayer("replace", Tokens.FileViewer, component, { ...options, key }),
    registerCommand: (command) => registrations.addCommand(command),
    registerKeybinding: (keybinding) => {
      validateKeybinding(keybinding);
      return registrations.addKeybinding(keybinding);
    },
    rpc: async <Result>(
      method: string,
      params: Parameters<FalqPluginSdk["rpc"]>[1] = null,
      options: Parameters<FalqPluginSdk["rpc"]>[2] = {},
    ) => (await transport.rpc(extId, method, params, options.signal)) as Result,
    http: guarded("http", "use sdk.http", (path: string, init?: RequestInit) =>
      transport.http(extId, path, init),
    ),
    kv: Object.freeze<FalqPluginSdk["kv"]>({
      get: async <Value>(key: string) => (await kvGet(key)) as Value | null,
      set: guarded("kv", "use sdk.kv", (key, value) => transport.kvSet(extId, key, value)),
      delete: guarded("kv", "use sdk.kv", (key) => transport.kvDelete(extId, key)),
      list: guarded("kv", "use sdk.kv", (prefix = "") => transport.kvList(extId, prefix)),
    }),
    marks: Object.freeze<FalqPluginSdk["marks"]>({
      get: (target) => transport.marksGet(extId, target),
      set: (target, name, value) => transport.markSet(extId, target, name, value),
      delete: (target, name) => transport.markDelete(extId, target, name),
    }),
    use: useTopic,
    commands: Object.freeze<FalqPluginSdk["commands"]>({
      exec: guarded("commands", "run commands", async (id, args = null) => {
        rejectSealedCommand(id, extId);
        return commands.exec({
          id: id.includes(":") ? id : `${extId}:${id}`,
          args,
          threadId: activeThreadId(),
          extId,
        });
      }),
    }),
    pageSlot: <Value extends JsonValue>(key: string, initial: Value) =>
      createPageSlot(pageSlots, extId, key, initial),
    live: createBoundLiveApi(extId),
    ui,
    Portal,
    useAnchoredPosition,
    TitleBarItem,
    TitleBarTitle,
    StatusBarItem,
    SandboxedHtmlWidget,
  });
}

// ---- Composer Extensions Helpers ----

export interface ExtensionMentionItem {
  readonly id: string;
  readonly type: "extension-mention";
  readonly insertText: string;
  readonly label: string;
  readonly description: string;
}

export interface ExtensionCommandItem {
  readonly id: string;
  readonly type: "extension-command";
  readonly name: string;
  readonly takesArguments: boolean;
  readonly label: string;
  readonly description: string;
}

export const OWN_COMPOSER_COMMANDS: ReadonlySet<string> = new Set([
  "model",
  "secret",
  "side",
  "btw",
  "fork",
  "clear",
  "compact",
]);

export const NO_EXTENSION_MENTIONS: readonly ExtensionMentionItem[] = [];

export async function searchExtensionMentions(
  entry: SlotEntry<"composer.mentions">,
  query: string,
  context: { readonly threadId: string | null; readonly signal: AbortSignal },
  reporter: ExtensionErrorReporter | undefined,
): Promise<readonly ExtensionMentionItem[]> {
  const provider: ComposerMentionProvider = entry.contribution;
  try {
    const found = await provider.search(query, context);
    return found.map((item) => ({
      id: `extension:${entry.id}:${item.id}`,
      type: "extension-mention" as const,
      insertText: item.insertText,
      label: item.label,
      description: item.description ?? provider.label,
    }));
  } catch (error) {
    if (!context.signal.aborted) {
      reporter?.report(
        { extId: entry.extId, bundleHash: entry.versionHash, surface: "slot:composer.mentions" },
        error,
      );
    }
    return NO_EXTENSION_MENTIONS;
  }
}

export function toExtensionCommandItem(entry: SlotEntry<"composer.commands">): ExtensionCommandItem {
  const { name, description, argumentHint } = entry.contribution;
  return {
    id: `extension-command:${entry.id}`,
    type: "extension-command",
    name,
    takesArguments: argumentHint !== undefined,
    label: argumentHint === undefined ? `/${name}` : `/${name} ${argumentHint}`,
    description,
  };
}

export function parseExtensionSlashCommand(
  entries: readonly SlotEntry<"composer.commands">[],
  message: string,
): { readonly entry: SlotEntry<"composer.commands">; readonly args: string } | null {
  if (entries.length === 0) return null;
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(message.trim());
  const entry = entries.find(({ contribution }) => contribution.name === match?.[1]);
  return entry ? { entry, args: match?.[2] ?? "" } : null;
}

// ---- Core Commands Helpers ----

export function readSafeAppPath(target: unknown): string | null {
  if (typeof target !== "string" || !target.startsWith("/")) return null;
  const base = "http://app.invalid";
  const url = URL.canParse(target, base) ? new URL(target, base) : null;
  if (url === null || url.origin !== base || url.pathname.startsWith("//")) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

export function createCoreCommandDispatcher(deps: {
  readonly pushPath: (path: string) => boolean;
  readonly traverseThread: (direction: "previous" | "next") => boolean;
  readonly openPalette: () => void;
  readonly setSidebarCollapsed: (collapsed: boolean) => boolean;
  readonly addToast: (toast: {
    readonly type: "info" | "success" | "warning" | "error";
    readonly title: string;
    readonly description?: string;
  }) => void;
}) {
  return function runCoreCommand(id: string, args: JsonValue): void {
    switch (id) {
      case "core:navigate": {
        const target =
          typeof args === "object" && args !== null && "to" in args ? (args.to as JsonValue) : args;
        const path = readSafeAppPath(target);
        if (path === null) {
          throw new Error('core:navigate needs a path of this app, such as "/settings".');
        }
        if (!deps.pushPath(path)) throw new Error("There is no page to navigate yet.");
        return;
      }
      case "core:thread.next":
        if (!deps.traverseThread("next")) throw new Error("The thread list is not on screen.");
        return;
      case "core:thread.prev":
        if (!deps.traverseThread("previous")) throw new Error("The thread list is not on screen.");
        return;
      case "core:palette.open":
        deps.openPalette();
        return;
      case "core:sidebar.setCollapsed": {
        const collapsed =
          typeof args === "boolean"
            ? args
            : typeof args === "object" &&
                args !== null &&
                "collapsed" in args &&
                typeof args.collapsed === "boolean"
              ? args.collapsed
              : null;
        if (collapsed === null) {
          throw new Error("core:sidebar.setCollapsed needs a boolean or { collapsed: boolean }.");
        }
        if (!deps.setSidebarCollapsed(collapsed)) throw new Error("The sidebar is not mounted.");
        return;
      }
      case "core:toast": {
        if (typeof args === "string") {
          const title = args.trim();
          if (!title) throw new Error("core:toast needs a non-empty message.");
          deps.addToast({ type: "info", title });
          return;
        }
        if (typeof args !== "object" || args === null || Array.isArray(args)) {
          throw new Error("core:toast needs a string or { title, description?, type? }.");
        }
        const obj = args as Readonly<Record<string, JsonValue>>;
        const title = typeof obj.title === "string" ? obj.title.trim() : "";
        if (!title) throw new Error("core:toast needs a non-empty title.");
        const description = typeof obj.description === "string" ? obj.description : undefined;
        const rawType = typeof obj.type === "string" ? obj.type : "info";
        const type =
          rawType === "success" || rawType === "warning" || rawType === "error" || rawType === "info"
            ? rawType
            : "info";
        deps.addToast({ type, title, ...(description !== undefined ? { description } : {}) });
        return;
      }
      default:
        throw new UnknownCommandError(id);
    }
  };
}

// ---- Sealed DOM Layer Kernel ----

const canUseDom = typeof document !== "undefined";
const nativeDom = canUseDom
  ? {
      attachShadow: Element.prototype.attachShadow,
      showModal: HTMLDialogElement.prototype.showModal,
      close: HTMLDialogElement.prototype.close,
      showPopover: HTMLElement.prototype.showPopover,
      readValue: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.get,
    }
  : null;

const SEALED_HOST_STYLE = [
  "display: contents",
  "visibility: visible",
  "pointer-events: auto",
  "user-select: auto",
]
  .map((declaration) => `${declaration} !important;`)
  .join(" ");

const SEALED_ROOT_STYLE = [
  ["display", "block"],
  ["content-visibility", "visible"],
] as const;

const SEALED_MAX_RAISES = 50;
const SEALED_PRIVATE_EVENTS = [
  "keydown",
  "keypress",
  "keyup",
  "beforeinput",
  "input",
  "compositionstart",
  "compositionupdate",
  "compositionend",
  "paste",
  "copy",
  "cut",
] as const;

export const SEALED_DIALOG_CSS = `
.sealed {
  all: initial;
  --surface: #ffffff; --text: #18181b; --muted: #52525b; --line: #d4d4d8; --field: #f4f4f5;
  --accent: #1d4ed8; --on-accent: #ffffff; --danger: #b91c1c; --warning: #fef3c7; --on-warning: #451a03;
  color-scheme: light;
  display: block; color: var(--text); background: var(--surface);
  font: 14px/1.5 ui-sans-serif, system-ui, sans-serif;
}
.sealed[data-dark] {
  --surface: #18181b; --text: #fafafa; --muted: #a1a1aa; --line: #3f3f46; --field: #27272a;
  --accent: #3b82f6; --on-accent: #ffffff; --danger: #dc2626; --warning: #451a03; --on-warning: #fef3c7;
  color-scheme: dark;
}
dialog { all: revert; padding: 0; border: 0; background: none; color: inherit; overflow: visible; outline: none; }
dialog::backdrop { background: rgb(0 0 0 / 0.5); }
dialog[popover] { inset: auto 0 0 0; margin: 0; width: 100%; max-width: none; }
dialog[popover]::backdrop { background: none; }
.panel {
  box-sizing: border-box; width: min(32rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem);
  overflow: auto; padding: 20px; border: 1px solid var(--line); border-radius: 12px;
  box-shadow: 0 16px 48px rgb(0 0 0 / 0.3);
}
h2 { margin: 0; font-size: 16px; font-weight: 600; }
p { margin: 8px 0 0; color: var(--muted); white-space: pre-line; overflow-wrap: anywhere; }
p.error { color: var(--danger); }
a { color: var(--accent); }
ul { margin: 12px 0 0; padding-left: 20px; }
pre {
  margin: 12px 0 0; padding: 10px 12px; max-height: 16rem; overflow: auto; border-radius: 8px;
  background: var(--field); font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere;
}
label { display: block; margin-top: 12px; font-weight: 500; }
input {
  box-sizing: border-box; display: block; width: 100%; margin-top: 4px; padding: 8px 10px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--field); color: var(--text); font: inherit;
}
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 20px; }
button {
  min-height: 32px; padding: 4px 12px; border: 1px solid var(--line); border-radius: 8px;
  background: var(--surface); color: var(--text); font: inherit; font-weight: 500; cursor: pointer;
}
button[data-tone="primary"] { border-color: var(--accent); background: var(--accent); color: var(--on-accent); }
button[data-tone="danger"] { border-color: var(--danger); background: var(--danger); color: #ffffff; }
:is(button, input):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.bar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 12px;
  padding: 8px 16px; background: var(--warning); color: var(--on-warning);
}
@media (pointer: coarse) { button { min-height: 44px; } }
`;

const sealedHosts = new WeakSet<Element>();
const openDialogs = new Set<Element>();
const privateWindows = new WeakSet<Window>();

export const isSealedDialogOpen = (): boolean => openDialogs.size > 0;

export function readSealedInputValue(input: HTMLInputElement): string {
  return nativeDom?.readValue ? nativeDom.readValue.call(input) : input.value;
}

function keepSealedKeysPrivate(view: Window): void {
  if (privateWindows.has(view)) return;
  privateWindows.add(view);
  for (const type of SEALED_PRIVATE_EVENTS) {
    view.addEventListener(
      type,
      (event) => {
        if (openDialogs.has(event.target as Element)) event.stopImmediatePropagation();
      },
      { capture: true },
    );
  }
}

if (canUseDom) keepSealedKeysPrivate(window);

const isHtmlEl = (element: Element): element is HTMLElement => "inert" in element;

export interface SealedLayer {
  readonly mount: HTMLElement;
  readonly open: (onDismiss: () => void) => () => void;
}

export function createSealedLayer(surface: SealedSurface, modal: boolean, view: Window): SealedLayer {
  if (!nativeDom) throw new Error("Sealed surfaces need a browser.");
  keepSealedKeysPrivate(view);
  const doc = view.document;
  const rootStyle = doc.documentElement.style;
  const host = doc.createElement("div");
  host.dataset.falqSealed = surface;
  sealedHosts.add(host);
  const root = nativeDom.attachShadow.call(host, { mode: "closed" });
  const style = doc.createElement("style");
  style.textContent = SEALED_DIALOG_CSS;
  const dialog = doc.createElement("dialog");
  dialog.tabIndex = -1;
  if (modal) dialog.setAttribute("aria-labelledby", "title");
  else dialog.popover = "manual";
  const mount = doc.createElement("div");
  mount.className = "sealed";
  dialog.append(mount);
  root.append(style, dialog);

  const show = () => {
    if (!host.isConnected) doc.documentElement.append(host);
    if (modal) {
      if (dialog.open) return;
      nativeDom.showModal.call(dialog);
      (mount.querySelector("input") ?? dialog).focus();
    } else if (!dialog.matches(":popover-open")) nativeDom.showPopover.call(dialog);
  };

  const open = (onDismiss: () => void) => {
    mount.toggleAttribute("data-dark", doc.documentElement.classList.contains("dark"));
    let closing = false;
    const inerted = new Set<HTMLElement>();
    let raises = 0;
    const styledRoot = SEALED_ROOT_STYLE.map(
      ([name]) =>
        [name, rootStyle.getPropertyValue(name), rootStyle.getPropertyPriority(name)] as const,
    );
    const showRoot = () => {
      for (const [name, value] of SEALED_ROOT_STYLE) {
        if (rootStyle.getPropertyValue(name) === value && rootStyle.getPropertyPriority(name)) {
          continue;
        }
        rootStyle.setProperty(name, value, "important");
      }
    };
    const guard = () => {
      if (closing) return;
      if (host.getAttribute("style") !== SEALED_HOST_STYLE) {
        host.setAttribute("style", SEALED_HOST_STYLE);
      }
      if (host.inert) host.inert = false;
      if (!host.isConnected && dialog.open) nativeDom.close.call(dialog);
      if (modal) showRoot();
      show();
      if (!modal) return;
      for (const element of doc.documentElement.children) {
        if (element === doc.head || !isHtmlEl(element)) continue;
        if (sealedHosts.has(element) || element.inert) continue;
        element.inert = true;
        inerted.add(element);
        observer.observe(element, { attributeFilter: ["inert"] });
      }
    };
    const observer = new MutationObserver(guard);
    let reopening = false;
    const raise = (event: Event) => {
      if (closing || event.target === host || raises >= SEALED_MAX_RAISES) return;
      if (event.type === "toggle" && (event as ToggleEvent).newState !== "open") return;
      raises++;
      const focused = root.activeElement;
      reopening = true;
      nativeDom.close.call(dialog);
      nativeDom.showModal.call(dialog);
      if (focused && isHtmlEl(focused)) focused.focus();
    };
    const onCancel = (event: Event) => {
      event.preventDefault();
      onDismiss();
    };
    const onClose = () => {
      if (reopening) reopening = false;
      else if (!closing && !dialog.open) onDismiss();
    };

    if (modal) {
      openDialogs.add(host);
      dialog.addEventListener("cancel", onCancel);
      dialog.addEventListener("close", onClose);
      doc.addEventListener("toggle", raise, { capture: true });
      doc.addEventListener("fullscreenchange", raise, { capture: true });
    }
    host.setAttribute("style", SEALED_HOST_STYLE);
    guard();
    observer.observe(doc.documentElement, {
      childList: true,
      ...(modal ? { attributeFilter: ["style"] } : {}),
    });
    observer.observe(host, { attributes: true });

    return () => {
      closing = true;
      observer.disconnect();
      openDialogs.delete(host);
      dialog.removeEventListener("cancel", onCancel);
      dialog.removeEventListener("close", onClose);
      doc.removeEventListener("toggle", raise, { capture: true });
      doc.removeEventListener("fullscreenchange", raise, { capture: true });
      for (const element of inerted) element.inert = false;
      if (dialog.open) nativeDom.close.call(dialog);
      host.remove();
      if (!modal) return;
      for (const [name, value, priority] of styledRoot) {
        rootStyle.setProperty(name, value, priority);
      }
    };
  };
  return { mount, open };
}

// ---- Shared Mobile Environment Watcher Effect Layer ----

export interface EnvironmentWatcherOptions {
  readonly bearerOnly?: boolean;
  readonly onActivate: (params: {
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly bearerToken: string | null;
  }) => (() => void) | void;
}

function readEntryBaseUrl(entry: ConnectionCatalogEntry, bearerOnly: boolean): string | null {
  if (!entry.enabled) return null;
  if (!bearerOnly && entry.target._tag === "PrimaryConnectionTarget") {
    return entry.target.httpBaseUrl;
  }
  if (
    entry.target._tag === "BearerConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "BearerConnectionProfile"
  ) {
    return entry.profile.value.httpBaseUrl;
  }
  return null;
}

export function createEnvironmentWatcherLayer(options: EnvironmentWatcherOptions) {
  const bearerOnly = options.bearerOnly === true;
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const credentialStore = yield* CredentialStore.ConnectionCredentialStore;
      const active = new Map<
        EnvironmentId,
        { readonly key: string; readonly stop: (() => void) | undefined }
      >();

      const reconcile = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
        Effect.gen(function* () {
          const nextIds = new Set<EnvironmentId>();
          for (const [environmentId, entry] of entries) {
            const httpBaseUrl = readEntryBaseUrl(entry, bearerOnly);
            if (httpBaseUrl === null) continue;
            nextIds.add(environmentId);
            let bearerToken: string | null = null;
            if (entry.target._tag === "BearerConnectionTarget") {
              const cred = yield* credentialStore
                .get(entry.target.connectionId)
                .pipe(Effect.catch(() => Effect.succeed(Option.none())));
              if (Option.isSome(cred)) {
                bearerToken =
                  cred.value._tag === "BearerConnectionCredential"
                    ? cred.value.token
                    : cred.value.accessToken;
              }
            }
            const key = `${httpBaseUrl}|${bearerToken ?? ""}`;
            const existing = active.get(environmentId);
            if (existing?.key === key) continue;
            existing?.stop?.();
            const stop = options.onActivate({ environmentId, httpBaseUrl, bearerToken }) ?? undefined;
            active.set(environmentId, { key, stop });
          }
          for (const [environmentId, running] of active) {
            if (!nextIds.has(environmentId)) {
              running.stop?.();
              active.delete(environmentId);
            }
          }
        });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const running of active.values()) running.stop?.();
          active.clear();
        }),
      );

      const initial = yield* SubscriptionRef.get(registry.entries);
      yield* reconcile(initial);
      yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.runForEach((entries) => reconcile(entries)),
        Effect.forkScoped,
      );
    }),
  );
}

// ---- Mobile FalqOS Singleton Loader ----

export interface OsSingletonOptions {
  readonly isAndroid?: boolean;
  readonly createNative?: () => unknown;
  readonly force?: boolean;
}

export function createFalqOsSingletonController<T extends object>(deps: {
  readonly defaultIsAndroid: () => boolean;
  readonly loadNative: () => Promise<unknown>;
}) {
  let cachedSingleton: T | null | undefined;
  let pendingLoad: Promise<T | null> | null = null;

  const readExisting = (): T | null => {
    const g = globalThis as {
      __FALQ_OS_NATIVE__?: unknown;
      __FALQ_OS_BRIDGE__?: unknown;
    };
    if (g.__FALQ_OS_NATIVE__ && typeof g.__FALQ_OS_NATIVE__ === "object") {
      return g.__FALQ_OS_NATIVE__ as T;
    }
    if (g.__FALQ_OS_BRIDGE__ && typeof g.__FALQ_OS_BRIDGE__ === "object") {
      return g.__FALQ_OS_BRIDGE__ as T;
    }
    return null;
  };

  const bindGlobals = (instance: T): void => {
    const g = globalThis as {
      __FALQ_OS_NATIVE__?: unknown;
      __FALQ_OS_BRIDGE__?: unknown;
    };
    if (!g.__FALQ_OS_NATIVE__) g.__FALQ_OS_NATIVE__ = instance;
    if (!g.__FALQ_OS_BRIDGE__) g.__FALQ_OS_BRIDGE__ = instance;
  };

  const loadFalqOsSingleton = async (options?: OsSingletonOptions): Promise<T | null> => {
    if (!options?.force) {
      const existing = readExisting();
      if (existing) {
        bindGlobals(existing);
        cachedSingleton = existing;
        return existing;
      }
      if (cachedSingleton !== undefined) return cachedSingleton;
    }
    if (!(options?.isAndroid ?? deps.defaultIsAndroid())) {
      cachedSingleton = null;
      return null;
    }
    if (options?.createNative) {
      try {
        const instance = options.createNative();
        if (instance && typeof instance === "object") {
          cachedSingleton = instance as T;
          bindGlobals(cachedSingleton);
          return cachedSingleton;
        }
      } catch {
        // Fall through.
      }
      cachedSingleton = null;
      return null;
    }
    if ((globalThis as { readonly NitroModulesProxy?: unknown }).NitroModulesProxy == null) {
      cachedSingleton = null;
      return null;
    }
    if (!pendingLoad || options?.force) {
      pendingLoad = deps
        .loadNative()
        .then((native) => {
          if (!native || typeof native !== "object") {
            cachedSingleton = null;
            return null;
          }
          cachedSingleton = native as T;
          bindGlobals(cachedSingleton);
          return cachedSingleton;
        })
        .catch(() => {
          cachedSingleton = null;
          return null;
        })
        .finally(() => {
          pendingLoad = null;
        });
    }
    return pendingLoad;
  };

  const ensureFalqOsSingleton = (options?: OsSingletonOptions): T | null => {
    if (!options?.force) {
      const existing = readExisting();
      if (existing) {
        bindGlobals(existing);
        cachedSingleton = existing;
        return existing;
      }
      if (cachedSingleton !== undefined) return cachedSingleton;
    }
    if (!(options?.isAndroid ?? deps.defaultIsAndroid())) {
      cachedSingleton = null;
      return null;
    }
    if (options?.createNative) {
      try {
        const instance = options.createNative();
        if (instance && typeof instance === "object") {
          cachedSingleton = instance as T;
          bindGlobals(cachedSingleton);
          return cachedSingleton;
        }
      } catch {
        // Fall through.
      }
      cachedSingleton = null;
      return null;
    }
    void loadFalqOsSingleton(options);
    return cachedSingleton ?? null;
  };

  const resetFalqOsSingletonForTest = (): void => {
    cachedSingleton = undefined;
    pendingLoad = null;
  };

  return { loadFalqOsSingleton, ensureFalqOsSingleton, resetFalqOsSingletonForTest };
}

// ---- Sealed Decision Queue ----

export interface SealedAction {
  readonly id: string;
  readonly label: string;
  readonly tone?: "primary" | "danger";
}

export interface SealedSecretField {
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly optional?: boolean;
  readonly secret?: boolean;
}

export interface SealedRequest {
  readonly id: string;
  readonly surface: Exclude<SealedSurface, "security.safe_bar">;
  readonly title: string;
  readonly description?: string;
  readonly detail?: string;
  readonly items?: readonly string[];
  readonly link?: string;
  readonly error?: string;
  readonly fields?: readonly SealedSecretField[];
  readonly actions: readonly SealedAction[];
  readonly dismissAction: string;
}

export interface SealedDecision {
  readonly requestId: string;
  readonly action: string;
  readonly values: Readonly<Record<string, string>>;
}

export interface SealedDecisionOptions {
  readonly signal?: AbortSignal;
  readonly view?: Window;
}

interface PendingSealedEntry {
  readonly request: SealedRequest;
  readonly view: Window;
  readonly resolve: (decision: SealedDecision) => void;
}

let sealedPending: readonly PendingSealedEntry[] = [];
const sealedListeners = new Set<() => void>();

function setSealedPending(next: readonly PendingSealedEntry[]): void {
  sealedPending = next;
  for (const listener of Array.from(sealedListeners)) listener();
}

export function subscribeSealedQueue(listener: () => void): () => void {
  sealedListeners.add(listener);
  return () => void sealedListeners.delete(listener);
}

export function getSealedEntryForView(view: Window): PendingSealedEntry | undefined {
  return sealedPending.find((entry) => entry.view === view);
}

export function completeSealedEntry(entry: PendingSealedEntry, decision: SealedDecision): void {
  if (!sealedPending.includes(entry)) return;
  setSealedPending(sealedPending.filter((other) => other !== entry));
  entry.resolve(decision);
}

export function requestSealedDecision(
  request: SealedRequest,
  { signal, view = window }: SealedDecisionOptions = {},
): Promise<SealedDecision> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const withdraw = () => {
      setSealedPending(sealedPending.filter((other) => other !== entry));
      reject(signal?.reason);
    };
    const entry: PendingSealedEntry = {
      request,
      view,
      resolve: (decision) => {
        signal?.removeEventListener("abort", withdraw);
        resolve(decision);
      },
    };
    signal?.addEventListener("abort", withdraw, { once: true });
    setSealedPending([...sealedPending, entry]);
  });
}
