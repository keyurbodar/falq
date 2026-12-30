import {
  type ComponentSlotId,
  type Slot,
  type SlotId,
  type SlotProps,
  type Token,
  type TokenId,
  type TokenPropsMap,
  useSettled,
} from "@falq/sdk";
import {
  Component,
  type ComponentType,
  type Context,
  createContext,
  createElement,
  type ReactNode,
  use,
  useState,
  useSyncExternalStore,
} from "react";

import type { CommandRunner } from "./commands.ts";
import type { CrashGuard, ExtensionErrorReporter } from "./crashGuard.ts";
import { HostErrorBoundary, PluginErrorBoundary } from "./errorBoundary.ts";
import type { PluginRegistry, SlotEntry, TokenChain } from "./registry.ts";
import type { TopicStore } from "./topics.ts";
import type { KeybindingController, PortalOutlets } from "./webKernel.ts";

export interface PluginRuntimeServices {
  readonly registry: PluginRegistry;
  readonly crashGuard: CrashGuard;
  readonly reporter: ExtensionErrorReporter;
  readonly commands: CommandRunner;
  readonly portals: PortalOutlets;
  readonly topics: TopicStore;
  readonly keybindings: KeybindingController;
}

export const PluginRuntimeContext = createContext<PluginRuntimeServices | null>(null);

export function usePluginRuntime(): PluginRuntimeServices {
  const runtime = use(PluginRuntimeContext);
  if (runtime === null) throw new Error("This needs a <PluginRuntimeProvider> above it.");
  return runtime;
}

const neverChanges = () => () => {};
const EMPTY_ENTRIES: readonly never[] = [];

export function useTokenExtended<Id extends TokenId>(
  hostToken: Token<Id>,
  tokenKey?: string,
): boolean {
  const token = hostToken as unknown as Token;
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(
    registry?.subscribe ?? neverChanges,
    () => registry !== undefined && registry.resolveToken(token, tokenKey).layers.length > 0,
  );
}

export function useHasExtensions(): boolean {
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(
    registry?.subscribe ?? neverChanges,
    () => registry !== undefined && registry.inspect().extensions.length > 0,
  );
}

export function useNeedsSealedPrompts(): boolean {
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(
    registry?.subscribe ?? neverChanges,
    () =>
      registry !== undefined &&
      registry
        .inspect()
        .extensions.some(
          (ext) =>
            ext.quarantine === null &&
            (ext.caps.has("ui_replace") || ext.trustScope === "workspace"),
        ),
  );
}

export function useTokenChain<Id extends TokenId>(
  token: Token<Id>,
  tokenKey: string | undefined,
): TokenChain | null {
  const registry = use(PluginRuntimeContext)?.registry;
  const chain = useSyncExternalStore(registry?.subscribe ?? neverChanges, () =>
    registry ? registry.resolveToken(token, tokenKey) : null,
  );
  // Flush React's alternate fiber tree across 2 settling commits whenever plugin bundle hashes change.
  const versionSig = chain ? chain.layers.map((l) => `${l.id}@${l.versionHash}`).join(",") : "";
  useSettled(versionSig);
  return chain;
}

export function useSlotEntries<Id extends SlotId>(slot: Slot<Id>): readonly SlotEntry<Id>[] {
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(registry?.subscribe ?? neverChanges, () =>
    registry ? registry.resolveSlot(slot) : EMPTY_ENTRIES,
  );
}

export type AnyOutletProps = Readonly<Record<string, unknown>>;
export type RenderHostFn = (passed: AnyOutletProps | null) => ReactNode;

export const STABLE_TOKENS: ReadonlySet<TokenId> = new Set<TokenId>([
  "shell.app",
  "shell.workspaceLayout",
  "shell.sidebar",
  "shell.rightPanel",
  "chat.transcript",
  "chat.composer",
  "renderer.fileViewer",
]);

export const isStableToken = (token: { readonly id: TokenId }): boolean =>
  STABLE_TOKENS.has(token.id);

export function sameOutletProps(a: AnyOutletProps | null, b: AnyOutletProps | null): boolean {
  if (a === null || b === null) return a === b;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
  );
}

export interface HostSlotState {
  readonly drawn: boolean;
  readonly passed: AnyOutletProps | null;
  readonly failure: { readonly error: unknown; readonly props: AnyOutletProps } | null;
  readonly attempt: number;
}

type StatePreservingParent = ParentNode & {
  readonly moveBefore?: (node: Node, before: Node | null) => void;
};

function moveInto(parent: Element, node: Element): void {
  const { moveBefore } = parent as unknown as StatePreservingParent;
  if (moveBefore && parent.isConnected && node.isConnected) {
    try {
      moveBefore.call(parent, node, null);
      return;
    } catch {
      // Fall back to append.
    }
  }
  parent.append(node);
}

function rememberView(container: HTMLElement): () => void {
  const page = container.ownerDocument;
  const scrolled: Array<readonly [element: Element, top: number, left: number]> = [];
  for (const element of container.querySelectorAll("*")) {
    const { scrollTop, scrollLeft } = element;
    if (scrollTop !== 0 || scrollLeft !== 0) scrolled.push([element, scrollTop, scrollLeft]);
  }
  const { activeElement } = page;
  const focused =
    activeElement instanceof HTMLElement && container.contains(activeElement) ? activeElement : null;
  const selection = page.getSelection();
  const { anchorNode, anchorOffset = 0, focusNode, focusOffset = 0 } = selection ?? {};
  const selected =
    anchorNode && focusNode && container.contains(anchorNode) && container.contains(focusNode);
  return () => {
    for (const [element, top, left] of scrolled) {
      element.scrollTo({ top, left, behavior: "instant" });
    }
    if (focused?.isConnected && page.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
    if (selected && anchorNode.isConnected && focusNode.isConnected) {
      if (
        selection?.anchorNode !== anchorNode ||
        selection.anchorOffset !== anchorOffset ||
        selection.focusNode !== focusNode ||
        selection.focusOffset !== focusOffset
      ) {
        selection?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      }
    }
  };
}

export class HostSlot {
  readonly container: HTMLElement;
  readonly RenderContext = createContext<RenderHostFn | null>(null);
  readonly #listeners = new Set<() => void>();
  #state: HostSlotState;
  #owner: object | null = null;
  #closed = false;
  #restoreView: (() => void) | null = null;

  constructor(tokenId: TokenId, drawn: boolean) {
    this.container = document.createElement("div");
    this.container.dataset.falqHostSlot = tokenId;
    this.container.style.display = "contents";
    this.#state = { drawn, passed: null, failure: null, attempt: 0 };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly getState = (): HostSlotState => this.#state;

  #set(change: Partial<HostSlotState>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of Array.from(this.#listeners)) listener();
  }

  readonly open = (): (() => void) => {
    this.#closed = false;
    return () => {
      this.#closed = true;
    };
  };

  claim(owner: object, anchor: HTMLElement): boolean {
    if (this.#owner !== null && this.#owner !== owner) return false;
    this.#owner = owner;
    moveInto(anchor, this.container);
    this.#restoreView?.();
    this.#restoreView = null;
    if (!this.#state.drawn) this.#set({ drawn: true });
    return true;
  }

  release(owner: object): void {
    if (this.#owner !== owner) return;
    this.#owner = null;
    const { container } = this;
    if (this.#closed || !container.isConnected) return;
    this.#restoreView = rememberView(container);
    const rect = container.parentElement?.getBoundingClientRect();
    const widthCss = rect && rect.width > 0 ? `width:${Math.round(rect.width)}px;` : "";
    const heightCss = rect && rect.height > 0 ? `height:${Math.round(rect.height)}px;` : "";
    const parking = container.ownerDocument.createElement("div");
    parking.style.cssText = `position:fixed;top:-99999px;left:-99999px;visibility:hidden;pointer-events:none;overflow:hidden;contain:strict;${widthCss}${heightCss}`;
    container.ownerDocument.body.append(parking);
    moveInto(parking, container);
    queueMicrotask(() => {
      parking.remove();
      if (this.#owner === null) this.#restoreView = null;
    });
  }

  retire(): void {
    queueMicrotask(() => {
      if (this.#owner !== null || this.#closed || !this.#state.drawn) return;
      this.#set({ drawn: false, passed: null, failure: null });
    });
  }

  pass(owner: object, passed: AnyOutletProps | null): void {
    if (this.#owner !== owner) return;
    const { failure, attempt } = this.#state;
    if (failure === null) {
      if (!sameOutletProps(this.#state.passed, passed)) this.#set({ passed });
    } else if (!sameOutletProps(failure.props, passed)) {
      this.#set({ passed, failure: null, attempt: attempt + 1 });
    }
  }

  fail(error: unknown, props: AnyOutletProps): void {
    this.#set({ failure: { error, props } });
  }
}

export class PassedPropsBoundary extends Component<
  {
    readonly slot: HostSlot;
    readonly passed: AnyOutletProps | null;
    readonly children?: ReactNode;
  },
  { readonly failed: boolean; readonly error: unknown }
> {
  override state: { readonly failed: boolean; readonly error: unknown } = {
    failed: false,
    error: null,
  };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown): void {
    const { slot, passed } = this.props;
    if (passed !== null) slot.fail(error, passed);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (this.props.passed === null) throw this.state.error;
    return null;
  }
}

export interface HostSurface<Id extends TokenId> {
  readonly RenderContext: Context<((props: TokenPropsMap[Id] | null) => ReactNode) | null>;
  readonly Host: ComponentType<TokenPropsMap[Id]>;
}

export function createHostSurface<Id extends TokenId>(): HostSurface<Id> {
  const RenderContext = createContext<((props: TokenPropsMap[Id] | null) => ReactNode) | null>(
    null,
  );
  function Host(props: TokenPropsMap[Id]) {
    return use(RenderContext)?.(props) ?? null;
  }
  return { RenderContext, Host };
}

export function PluginSurface({
  extId,
  versionHash,
  surface,
  fallback,
  children,
}: {
  readonly extId: string;
  readonly versionHash: string;
  readonly surface: string;
  readonly fallback?: ReactNode;
  readonly children?: ReactNode;
}) {
  const { registry, crashGuard } = usePluginRuntime();
  const resetKey = useSyncExternalStore(registry.subscribe, () => registry.getResetKey(extId));
  return createElement(
    PluginErrorBoundary,
    { extId, bundleHash: versionHash, surface, resetKey, crashGuard, fallback },
    children,
  );
}

export interface LayerFrame {
  readonly chain: TokenChain;
  readonly index: number;
  readonly props: AnyOutletProps;
  readonly host: ComponentType<AnyOutletProps> | HostSlot;
  readonly pristine: boolean;
  readonly renderHostSlotAnchor: (params: {
    readonly slot: HostSlot;
    readonly props: AnyOutletProps;
    readonly pristine: boolean;
  }) => ReactNode;
}

function createNextLayer(): {
  readonly Frame: Context<LayerFrame | null>;
  readonly BuiltIn: ComponentType<AnyOutletProps>;
} {
  const Frame = createContext<LayerFrame | null>(null);
  function BuiltIn(overrides: AnyOutletProps) {
    const frame = use(Frame);
    if (frame === null) return null;
    const pristine =
      frame.pristine &&
      Object.entries(overrides).every(([key, value]) => Object.is(value, frame.props[key]));
    return createElement(TokenLayerView, {
      ...frame,
      pristine,
      props: pristine ? frame.props : { ...frame.props, ...overrides },
    });
  }
  return { Frame, BuiltIn };
}

export function TokenLayerView(frame: LayerFrame): ReactNode {
  const { chain, index, props, host, pristine, renderHostSlotAnchor } = frame;
  const layer = chain.layers[index];
  if (!layer) {
    if (host instanceof HostSlot) {
      return renderHostSlotAnchor({ slot: host, props, pristine });
    }
    const element = createElement(host, props);
    return pristine ? createElement(HostErrorBoundary, null, element) : element;
  }
  return createElement(TokenLayerHost, { key: layer.id, ...frame });
}

function TokenLayerHost(frame: LayerFrame): ReactNode {
  const [{ Frame, BuiltIn }] = useState(createNextLayer);
  const { chain, index, props } = frame;
  const layer = chain.layers[index];
  if (!layer) return null;
  return createElement(
    PluginSurface,
    {
      extId: layer.extId,
      versionHash: layer.versionHash,
      surface: chain.key === "" ? chain.tokenId : `${chain.tokenId}:${chain.key}`,
      fallback: createElement(TokenLayerView, { ...frame, index: index + 1 }),
    },
    createElement(
      Frame,
      {
        value: {
          ...frame,
          index: layer.kind === "replace" ? chain.layers.length : index + 1,
        },
      },
      createElement(layer.component as ComponentType<AnyOutletProps>, {
        ...props,
        BuiltIn,
        Original: BuiltIn,
      }),
    ),
  );
}

export function SlotOutlet<Id extends ComponentSlotId>({
  slot,
  props,
}: {
  readonly slot: Slot<Id>;
  readonly props: SlotProps<Id>;
}) {
  return useSlotEntries(slot).map((entry) =>
    createElement(
      PluginSurface,
      {
        key: entry.id,
        extId: entry.extId,
        versionHash: entry.versionHash,
        surface: `slot:${slot.id}`,
      },
      createElement(entry.contribution as ComponentType<AnyOutletProps>, props as AnyOutletProps),
    ),
  );
}

export function PluginRouteOutlet({
  path,
  notFound,
}: {
  readonly path: string;
  readonly notFound?: ReactNode;
}) {
  const { registry } = usePluginRuntime();
  const match = useSyncExternalStore(registry.subscribe, () => registry.matchRoute(path));
  if (!match) return notFound ?? null;
  const { route, params } = match;
  return createElement(
    PluginSurface,
    {
      key: route.id,
      extId: route.extId,
      versionHash: route.versionHash,
      surface: `route:${route.path}`,
      fallback: notFound,
    },
    createElement(route.component, { path, params }),
  );
}
