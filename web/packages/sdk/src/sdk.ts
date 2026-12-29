import type { ComponentType, CSSProperties, RefObject } from "react";

import type { AnchoredPositionOptions, AnchorSide } from "./anchoredPosition.ts";
import type {
  PortalProps,
  SandboxedHtmlWidgetProps,
  StatusBarItemProps,
  TitleBarItemProps,
  TitleBarTitleProps,
} from "./components.ts";
import type { JsonValue } from "./json.ts";
import type {
  KeyedTokenId,
  ProjectSummary,
  ThreadSummary,
  TokenComponent,
  TokenId,
} from "./models.ts";
import type { Slot, SlotContributionMap, SlotId } from "./slots.ts";
import type { Token } from "./tokens.ts";
import type { FalqUi } from "./ui.ts";

/** Undoes one registration. Hot-swap and unload undo all of an extension's by themselves. */
export type Disposer = () => void;

export interface PriorityOptions {
  /** Higher is further out, and wins a `replace`. Default 0; ties go by dependency order. */
  readonly priority?: number;
}

export type LayerOptions<Id extends TokenId> = PriorityOptions &
  (Id extends KeyedTokenId
    ? {
        /** Exact key, or `*` (the default) for every key without a renderer of its own. */
        readonly key?: string;
      }
    : { readonly key?: never });

export interface SlotOptions {
  /** Lower comes first. Default 100; ties go by dependency order. */
  readonly order?: number;
}

export interface RouteComponentProps {
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
}

export interface AppOptions {
  /** `app` keeps Falq's sidebar and header around the page; `full` gives it the whole window. */
  readonly chrome?: "app" | "full";
  readonly title?: string;
}

export type ModalComponentProps<Props> = Props & { readonly close: () => void };

export interface ModalHandle<Props> {
  readonly open: (props: Props) => void;
  readonly close: () => void;
  readonly dispose: Disposer;
}

export interface CommandContext {
  readonly args: JsonValue;
  /** The thread of the pane the command was run from. */
  readonly threadId: string | null;
}

export interface CommandDefinition {
  /** Ids are namespaced: `open` in extension `board` becomes `board:open`. */
  readonly id: string;
  readonly title: string;
  readonly group?: string;
  readonly run: (context: CommandContext) => unknown;
}

/** Built-in context flags available in keybinding `when` expressions (e.g. `view:chat && !focus:composer`). */
export type WhenContextFlag = "view:chat" | "focus:thread" | "focus:composer" | "terminal:active";

/** Built-in `core:*` commands callable via `sdk.commands.exec(...)` or bound in keybindings. */
export type CoreCommandId =
  | "core:navigate"
  | "core:thread.next"
  | "core:thread.prev"
  | "core:palette.open"
  | "core:sidebar.setCollapsed"
  | "core:toast"
  | "core:panel.openTab"
  | "core:thread.new";

export interface KeybindingDefinition {
  /** Space-separated steps, such as `g n`, `space k` or `Ctrl+w v`. `Mod` is Cmd on a Mac. */
  readonly keys: string;
  /** A command id (including any {@link CoreCommandId}). One without a namespace is this extension's own. */
  readonly command: string;
  readonly args?: JsonValue;
  /** Boolean expression over {@link WhenContextFlag} values, such as `view:chat && !focus:composer`. */
  readonly when?: string;
}

export interface RpcOptions {
  readonly signal?: AbortSignal;
}

export interface KvEntry {
  readonly key: string;
  readonly value: JsonValue;
}

export interface KvStore {
  readonly get: <Value extends JsonValue = JsonValue>(key: string) => Promise<Value | null>;
  readonly set: (key: string, value: JsonValue) => Promise<void>;
  readonly delete: (key: string) => Promise<void>;
  readonly list: (prefix?: string) => Promise<readonly KvEntry[]>;
}

export interface MarkTarget {
  readonly kind: "thread" | "project" | "file";
  readonly id: string;
}

export interface MarksStore {
  /** All of this extension's marks on the target, by name. */
  readonly get: (target: MarkTarget) => Promise<Readonly<Record<string, JsonValue>>>;
  readonly set: (target: MarkTarget, name: string, value: JsonValue) => Promise<void>;
  readonly delete: (target: MarkTarget, name: string) => Promise<void>;
}

/** Live topics Falq always publishes. Others, such as an extension's own, are `unknown`. */
export interface TopicMap {
  readonly threads: readonly ThreadSummary[];
  readonly projects: readonly ProjectSummary[];
  readonly activeThreadId: string | null;
  readonly connection: "connecting" | "online" | "offline";
  readonly theme: { readonly id: string | null; readonly appearance: "light" | "dark" };
  readonly route: { readonly path: string };
  readonly layout: { readonly sidebarCollapsed: boolean; readonly isMobile: boolean };
}

export interface UseTopic {
  /** The topic's current value, or `undefined` before its first one. */
  <Name extends keyof TopicMap>(topic: Name): TopicMap[Name] | undefined;
  <Name extends keyof TopicMap, Selected>(
    topic: Name,
    selector: (value: TopicMap[Name] | undefined) => Selected,
  ): Selected;
  <Selected = unknown>(topic: string, selector?: (value: unknown) => Selected): Selected;
}

/** Plain data that outlives a hot-swap of the extension's code. */
export interface PageSlot<Value extends JsonValue> {
  readonly get: () => Value;
  /** Throws a `TypeError` for anything JSON cannot carry, such as a function or a class. */
  readonly set: (value: Value) => void;
  readonly clear: () => void;
  readonly subscribe: (listener: () => void) => Disposer;
  /** The value as React state. */
  readonly use: () => readonly [Value, (value: Value) => void];
}

export interface CreatePageSlot {
  // Without these, `pageSlot("count", 0)` would only ever take 0.
  (key: string, initial: number): PageSlot<number>;
  (key: string, initial: string): PageSlot<string>;
  (key: string, initial: boolean): PageSlot<boolean>;
  <Value extends JsonValue>(key: string, initial: Value): PageSlot<Value>;
}

export interface CommandRunner {
  readonly exec: (id: string, args?: JsonValue) => Promise<unknown>;
}

export interface ExtensionInfo {
  readonly id: string;
  readonly versionHash: string;
}

/** Bound LiveGrid & Declarative Plugin OS API injected into every plugin's `sdk.live`. */
export interface FalqPluginLiveApi {
  readonly useLiveQuery: <Row = Record<string, unknown>>(
    viewId: number | null,
    lingerMs?: number,
  ) => ReadonlyArray<Row>;
  readonly useLiveRow: <Row = Record<string, unknown>>(
    viewId: number | null,
    rowId: string | null,
  ) => Row | null;
  readonly usePreHold: (lingerMs?: number) => (viewId: number) => void;
  readonly usePreference: <T = unknown>(
    key: string,
    fallback: T,
  ) => readonly [T, (next: T) => Promise<void>];
  readonly invokeAction: (
    action: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>;
}

/** What an extension's `setup` gets. Everything registered through it belongs to the extension. */
export interface FalqPluginSdk {
  readonly apiVersion: string;
  readonly extension: ExtensionInfo;

  readonly wrap: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: LayerOptions<Id>,
  ) => Disposer;
  readonly replace: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: LayerOptions<Id>,
  ) => Disposer;
  readonly registerSlot: <Id extends SlotId>(
    slot: Slot<Id>,
    contribution: SlotContributionMap[Id],
    options?: SlotOptions,
  ) => Disposer;
  /** `path` starts with `/p/`. `:name` matches one segment and a last `*` the rest. */
  readonly registerPage: (
    path: string,
    component: ComponentType<RouteComponentProps>,
    options?: { readonly title?: string },
  ) => Disposer;
  /** `path` starts with `/app/`. */
  readonly registerApp: (
    path: string,
    component: ComponentType<RouteComponentProps>,
    options?: AppOptions,
  ) => Disposer;
  readonly registerModal: <Props extends object = Record<never, never>>(
    id: string,
    component: ComponentType<ModalComponentProps<Props>>,
  ) => ModalHandle<Props>;
  /** `replace(Tokens.ToolCard, ...)` for one tool name, or `*`. */
  readonly registerToolCard: (
    toolName: string,
    component: TokenComponent<"renderer.toolCard">,
    options?: PriorityOptions,
  ) => Disposer;
  /** `replace(Tokens.CodeBlock, ...)` for one fence language, or `*`. */
  readonly registerBlockRenderer: (
    language: string,
    component: TokenComponent<"renderer.codeBlock">,
    options?: PriorityOptions,
  ) => Disposer;
  /** `replace(Tokens.FileViewer, ...)` for one file extension, or `*`. */
  readonly registerFileViewer: (
    extension: string,
    component: TokenComponent<"renderer.fileViewer">,
    options?: PriorityOptions,
  ) => Disposer;
  readonly registerCommand: (command: CommandDefinition) => Disposer;
  readonly registerKeybinding: (keybinding: KeybindingDefinition) => Disposer;

  /** Calls the extension's own `on_rpc` in `backend.lua`. */
  readonly rpc: <Result = JsonValue>(
    method: string,
    params?: JsonValue,
    options?: RpcOptions,
  ) => Promise<Result>;
  /** Calls the extension's own `on_http`. `Authorization` and `Cookie` headers are dropped. */
  readonly http: (path: string, init?: RequestInit) => Promise<Response>;
  readonly kv: KvStore;
  readonly marks: MarksStore;
  /** React hook: live server state, coalesced to one update per frame. */
  readonly use: UseTopic;
  readonly commands: CommandRunner;
  readonly pageSlot: CreatePageSlot;
  /** Bound LiveGrid (`useLiveQuery`, `useLiveRow`, `usePreHold`), declarative preferences, & TS plugin actions. */
  readonly live?: FalqPluginLiveApi;

  /** Falq's own buttons, dialogs and so on. */
  readonly ui: FalqUi;

  readonly Portal: ComponentType<PortalProps>;
  readonly useAnchoredPosition: (
    anchor: RefObject<Element | null>,
    floating: RefObject<HTMLElement | null>,
    options?: AnchoredPositionOptions,
  ) => { readonly style: CSSProperties; readonly side: AnchorSide };
  readonly TitleBarItem: ComponentType<TitleBarItemProps>;
  readonly TitleBarTitle: ComponentType<TitleBarTitleProps>;
  readonly StatusBarItem: ComponentType<StatusBarItemProps>;
  readonly SandboxedHtmlWidget: ComponentType<SandboxedHtmlWidgetProps>;
}

/** May return a function that runs when the extension is swapped or unloaded. */
export type PluginSetup = (sdk: FalqPluginSdk) => void | Disposer | Promise<void | Disposer>;

export interface PluginDefinition {
  readonly kind: "falq-plugin";
  readonly setup: PluginSetup;
}

/** The default export of `ui/index.tsx`. */
export function definePlugin(setup: PluginSetup): PluginDefinition {
  return { kind: "falq-plugin", setup };
}
