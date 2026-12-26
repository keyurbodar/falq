import {
  type ComponentSlotId,
  type Slot,
  type SlotId,
  type SlotProps,
  type Token,
  type TokenId,
  type TokenPropsMap,
} from "@falq/sdk";
import {
  Component,
  type ComponentType,
  type Context,
  createContext,
  createElement,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { Dialog, DialogPopup } from "~/components/ui/dialog";

import { HostErrorBoundary, PluginErrorBoundary } from "./errorBoundary";
import type { SlotEntry, TokenChain } from "./registry";
import { PluginRuntimeContext, usePluginRuntime } from "./runtimeContext";

const neverChanges = () => () => {};
const EMPTY_ENTRIES: readonly never[] = [];

/** Isolates one piece of an extension's UI: a crash in it draws `fallback` instead. */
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
  return (
    <PluginErrorBoundary
      extId={extId}
      bundleHash={versionHash}
      surface={surface}
      resetKey={resetKey}
      crashGuard={crashGuard}
      fallback={fallback}
    >
      {children}
    </PluginErrorBoundary>
  );
}

type AnyProps = Readonly<Record<string, unknown>>;
/** Draws Falq's own surface: with null as Falq does itself, else with what an extension passed. */
type RenderHost = (passed: AnyProps | null) => ReactNode;

/**
 * Surfaces that hold what the user would lose if they mounted again: scroll positions, focus, an
 * open editor, terminals. Each keeps one React position for as long as its outlet is mounted, and
 * only its DOM moves in and out of what extensions draw around it.
 *
 * React events and contexts follow the React tree, so an extension's wrapper hears what happens
 * inside these through native listeners only. Rows, messages, icons and the like stay in the tree:
 * there are too many of them for a container each, and extensions put React handlers around them.
 */
const STABLE_TOKENS: ReadonlySet<TokenId> = new Set<TokenId>([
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

function sameProps(a: AnyProps | null, b: AnyProps | null): boolean {
  if (a === null || b === null) return a === b;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
  );
}

interface HostSlotState {
  /** False while no layer draws `BuiltIn`: then Falq's own surface is not there at all. */
  readonly drawn: boolean;
  /** Props an extension changed, or null for Falq's own. */
  readonly passed: AnyProps | null;
  /** What Falq's surface threw when it was drawn with `props`. */
  readonly failure: { readonly error: unknown; readonly props: AnyProps } | null;
  readonly attempt: number;
}

type StatePreservingParent = ParentNode & {
  readonly moveBefore?: (node: Node, before: Node | null) => void;
};

/** Moves `node` without reloading its frames or blurring it, where the browser can. */
function moveInto(parent: Element, node: Element): void {
  const { moveBefore } = parent as unknown as StatePreservingParent;
  if (moveBefore && parent.isConnected && node.isConnected) {
    try {
      moveBefore.call(parent, node, null);
      return;
    } catch {
      // Another document's node, for one, can only be inserted.
    }
  }
  parent.append(node);
}

/** Remembers the scroll positions, focus and selection a move costs, and puts them back. */
function rememberView(container: HTMLElement): () => void {
  const page = container.ownerDocument;
  const scrolled: Array<readonly [element: Element, top: number, left: number]> = [];
  for (const element of container.querySelectorAll("*")) {
    const { scrollTop, scrollLeft } = element;
    if (scrollTop !== 0 || scrollLeft !== 0) scrolled.push([element, scrollTop, scrollLeft]);
  }
  const { activeElement } = page;
  const focused =
    activeElement instanceof HTMLElement && container.contains(activeElement)
      ? activeElement
      : null;
  const selection = page.getSelection();
  const { anchorNode, anchorOffset = 0, focusNode, focusOffset = 0 } = selection ?? {};
  const selected =
    anchorNode && focusNode && container.contains(anchorNode) && container.contains(focusNode);
  return () => {
    for (const [element, top, left] of scrolled)
      element.scrollTo({ top, left, behavior: "instant" });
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

/** One mounted outlet's place for Falq's own surface, and the DOM node it is drawn into. */
class HostSlot {
  readonly container: HTMLElement;
  /** For a second `BuiltIn` in one layer, which gets a copy of its own. */
  readonly RenderContext = createContext<RenderHost | null>(null);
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

  /** Runs with the outlet's own cleanup, which React does before that of what is below it. */
  readonly open = (): (() => void) => {
    this.#closed = false;
    return () => {
      this.#closed = true;
    };
  };

  /** Takes the surface to `anchor`, unless another anchor is showing it. */
  claim(owner: object, anchor: HTMLElement): boolean {
    if (this.#owner !== null && this.#owner !== owner) return false;
    this.#owner = owner;
    moveInto(anchor, this.container);
    this.#restoreView?.();
    this.#restoreView = null;
    if (!this.#state.drawn) this.#set({ drawn: true });
    return true;
  }

  /** The anchor is leaving the page. Its successor claims the surface later in the same commit. */
  release(owner: object): void {
    if (this.#owner !== owner) return;
    this.#owner = null;
    const { container } = this;
    if (this.#closed || !container.isConnected) return;
    this.#restoreView = rememberView(container);
    // Preserve the host's last rendered box while moving between extension anchors so virtualized
    // ResizeObservers do not receive bogus full-window dimensions.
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

  /** The anchor is gone for good, not just hidden by a suspended parent. */
  retire(): void {
    queueMicrotask(() => {
      if (this.#owner !== null || this.#closed || !this.#state.drawn) return;
      this.#set({ drawn: false, passed: null, failure: null });
    });
  }

  pass(owner: object, passed: AnyProps | null): void {
    if (this.#owner !== owner) return;
    const { failure, attempt } = this.#state;
    if (failure === null) {
      if (!sameProps(this.#state.passed, passed)) this.#set({ passed });
    } else if (!sameProps(failure.props, passed)) {
      this.#set({ passed, failure: null, attempt: attempt + 1 });
    }
  }

  fail(error: unknown, props: AnyProps): void {
    this.#set({ failure: { error, props } });
  }
}

/** Where Falq's own surface shows: in the outlet itself, or wherever a layer puts `BuiltIn`. */
function HostSlotAnchor({
  slot,
  props,
  pristine,
}: {
  readonly slot: HostSlot;
  readonly props: AnyProps;
  readonly pristine: boolean;
}) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const [owner] = useState(() => ({}));
  const [copies, setCopies] = useState(false);
  const { failure } = useSyncExternalStore(slot.subscribe, slot.getState);
  const renderHost = use(slot.RenderContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the surface's DOM node to this place in the page
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (anchor) setCopies(!slot.claim(owner, anchor));
    return () => slot.release(owner);
  }, [slot, owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands changed props to the surface, which is drawn elsewhere in the React tree
  useLayoutEffect(() => slot.pass(owner, pristine ? null : props));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- unmounts the surface once nothing shows it
  useEffect(() => () => slot.retire(), [slot]);
  // With props an extension changed, a crash is that extension's: its boundary is above this.
  if (!copies && !pristine && failure !== null && sameProps(failure.props, props)) {
    throw failure.error;
  }
  return (
    <div ref={anchorRef} data-falq-host-anchor="" style={{ display: "contents" }}>
      {copies ? drawInline(() => renderHost?.(pristine ? null : props), pristine) : null}
    </div>
  );
}

function Inline({ draw }: { readonly draw: () => ReactNode }) {
  return draw();
}

function drawInline(draw: () => ReactNode, pristine: boolean): ReactNode {
  const element = <Inline draw={draw} />;
  return pristine ? <HostErrorBoundary>{element}</HostErrorBoundary> : element;
}

interface PassedPropsBoundaryProps {
  readonly slot: HostSlot;
  readonly passed: AnyProps | null;
  readonly children?: ReactNode;
}

/** Sends a crash caused by an extension's props to that extension's layer; others go on up. */
class PassedPropsBoundary extends Component<
  PassedPropsBoundaryProps,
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

/** Falq's own surface. It stays at this one place in the React tree whatever extensions do. */
function StableHostPortal({
  slot,
  render,
}: {
  readonly slot: HostSlot;
  readonly render: RenderHost;
}) {
  const { drawn, passed, attempt } = useSyncExternalStore(slot.subscribe, slot.getState);
  return createPortal(
    drawn ? (
      <HostErrorBoundary>
        <PassedPropsBoundary key={attempt} slot={slot} passed={passed}>
          <Inline draw={() => render(passed)} />
        </PassedPropsBoundary>
      </HostErrorBoundary>
    ) : null,
    slot.container,
  );
}

function useTokenChain<Id extends TokenId>(token: Token<Id>, tokenKey: string | undefined) {
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(registry?.subscribe ?? neverChanges, () =>
    registry ? registry.resolveToken(token, tokenKey) : null,
  );
}

export interface StableOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  readonly tokenKey?: string | undefined;
  readonly render: (passed: TokenPropsMap[Id] | null) => ReactNode;
  /** Calls `draw` with the extension's props. Only used while an extension draws this surface. */
  readonly layers: (draw: (props: TokenPropsMap[Id]) => ReactNode) => ReactNode;
}

/** An outlet that renders directly with zero detached portals when unextended, and preserves DOM state across extension layers when extended. */
export function StableOutlet<Id extends TokenId>({
  token,
  tokenKey,
  render,
  layers,
}: StableOutletProps<Id>) {
  const chain = useTokenChain(token, tokenKey);
  const extended = chain !== null && chain.layers.length > 0;
  const renderHost = render as unknown as RenderHost;
  // Fast path: when no active extension wraps or replaces this token (e.g. ChatTranscript),
  // render directly in React's tree so LegendList and ResizeObservers never mount in a detached portal.
  if (!extended) {
    return (
      <HostErrorBoundary>
        <Inline draw={() => renderHost(null)} />
      </HostErrorBoundary>
    );
  }
  return <ExtendedStableOutlet token={token} chain={chain} renderHost={renderHost} layers={layers} />;
}

function ExtendedStableOutlet<Id extends TokenId>({
  token,
  chain,
  renderHost,
  layers,
}: {
  readonly token: Token<Id>;
  readonly chain: TokenChain;
  readonly renderHost: RenderHost;
  readonly layers: StableOutletProps<Id>["layers"];
}) {
  const [slot] = useState(() => new HostSlot(token.id, false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the slot when its outlet goes, so its DOM is not kept for a next anchor
  useLayoutEffect(slot.open, [slot]);
  // The anchor comes first: the surface is in the page before its own layout effects run.
  return (
    <>
      <slot.RenderContext value={renderHost}>
        {layers((props) => (
          <TokenLayerView
            chain={chain}
            index={0}
            props={props as unknown as AnyProps}
            host={slot}
            pristine
          />
        ))}
      </slot.RenderContext>
      <StableHostPortal slot={slot} render={renderHost} />
    </>
  );
}

const NO_PROPS: AnyProps = {};

interface LayerFrame {
  readonly chain: TokenChain;
  readonly index: number;
  readonly props: AnyProps;
  /** Falq's own component, or the slot it is already drawn in. */
  readonly host: ComponentType<AnyProps> | HostSlot;
  /** Whether `props` are exactly what Falq passed to the outlet. */
  readonly pristine: boolean;
}

interface NextLayer {
  readonly Frame: Context<LayerFrame | null>;
  readonly BuiltIn: ComponentType<AnyProps>;
}

// Each mounted layer gets a `BuiltIn` of its own, for as long as it is mounted. Its identity never
// changes, so what is below keeps its state, and it cannot pick up another outlet's props.
function createNextLayer(): NextLayer {
  const Frame = createContext<LayerFrame | null>(null);
  function BuiltIn(overrides: AnyProps) {
    const frame = use(Frame);
    if (frame === null) return null;
    // Passing on what it was given, as `<BuiltIn {...props} />` does, changes nothing.
    const pristine =
      frame.pristine &&
      Object.entries(overrides).every(([key, value]) => Object.is(value, frame.props[key]));
    return (
      <TokenLayerView
        {...frame}
        pristine={pristine}
        props={pristine ? frame.props : { ...frame.props, ...overrides }}
      />
    );
  }
  return { Frame, BuiltIn };
}

function TokenLayerView({ chain, index, props, host, pristine }: LayerFrame) {
  const layer = chain.layers[index];
  if (!layer) {
    if (host instanceof HostSlot) {
      return <HostSlotAnchor slot={host} props={props} pristine={pristine} />;
    }
    const element = createElement(host, props);
    // With props an extension changed, a crash here is that extension's.
    return pristine ? <HostErrorBoundary>{element}</HostErrorBoundary> : element;
  }
  return (
    <TokenLayerHost
      key={layer.id}
      chain={chain}
      index={index}
      props={props}
      host={host}
      pristine={pristine}
    />
  );
}

function TokenLayerHost({ chain, index, props, host, pristine }: LayerFrame) {
  const [{ Frame, BuiltIn }] = useState(createNextLayer);
  const layer = chain.layers[index];
  if (!layer) return null;
  const after = { chain, props, host, pristine };
  return (
    <PluginSurface
      extId={layer.extId}
      versionHash={layer.versionHash}
      surface={chain.key === "" ? chain.tokenId : `${chain.tokenId}:${chain.key}`}
      fallback={<TokenLayerView {...after} index={index + 1} />}
    >
      {/* Under a replacement, `BuiltIn` is Falq's own component, not a wildcard replacement. */}
      <Frame
        value={{ ...after, index: layer.kind === "replace" ? chain.layers.length : index + 1 }}
      >
        {createElement(layer.component as ComponentType<AnyProps>, { ...props, BuiltIn })}
      </Frame>
    </PluginSurface>
  );
}

export interface TokenOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  /** For keyed tokens: the tool name, fence language, file extension or part type. */
  readonly tokenKey?: string;
  readonly props: TokenPropsMap[Id];
  readonly builtIn: ComponentType<TokenPropsMap[Id]>;
}

/**
 * Where Falq draws a surface. The ones in `STABLE_TOKENS` never mount again when extensions change.
 * For the others, with no extension on it, this is exactly `<builtIn {...props} />`: no extra
 * element and no boundary.
 */
export function TokenOutlet<Id extends TokenId>(outlet: TokenOutletProps<Id>) {
  const { token, tokenKey, props, builtIn } = outlet;
  if (!isStableToken(token)) return <InlineTokenOutlet {...outlet} />;
  return (
    <StableOutlet
      token={token}
      tokenKey={tokenKey}
      render={(passed) =>
        createElement(
          builtIn as unknown as ComponentType<AnyProps>,
          (passed ?? props) as unknown as AnyProps,
        )
      }
      layers={(draw) => draw(props)}
    />
  );
}

function InlineTokenOutlet<Id extends TokenId>({
  token,
  tokenKey,
  props,
  builtIn,
}: TokenOutletProps<Id>) {
  const chain = useTokenChain(token, tokenKey);
  const host = builtIn as unknown as ComponentType<AnyProps>;
  const hostProps = props as unknown as AnyProps;
  if (chain === null || chain.layers.length === 0) return createElement(host, hostProps);
  return <TokenLayerView chain={chain} index={0} props={hostProps} host={host} pristine />;
}

/** What extensions put in a slot, in order. For slots filled with data that the host draws. */
export function useSlotEntries<Id extends SlotId>(slot: Slot<Id>): readonly SlotEntry<Id>[] {
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(registry?.subscribe ?? neverChanges, () =>
    registry ? registry.resolveSlot(slot) : EMPTY_ENTRIES,
  );
}

/** Draws a slot's components in order. Draws nothing while the slot is empty. */
export function SlotOutlet<Id extends ComponentSlotId>({
  slot,
  props,
}: {
  readonly slot: Slot<Id>;
  readonly props: SlotProps<Id>;
}) {
  return useSlotEntries(slot).map((entry) => (
    <PluginSurface
      key={entry.id}
      extId={entry.extId}
      versionHash={entry.versionHash}
      surface={`slot:${slot.id}`}
    >
      {createElement(entry.contribution as ComponentType<AnyProps>, props as AnyProps)}
    </PluginSurface>
  ));
}

/** The page or app an extension registered at `path`, or `notFound`. */
export function PluginRouteOutlet({
  path,
  notFound,
}: {
  readonly path: string;
  readonly notFound?: ReactNode;
}) {
  const { registry } = usePluginRuntime();
  const match = useSyncExternalStore(registry.subscribe, () => registry.matchRoute(path));
  if (!match) return notFound;
  const { route, params } = match;
  return (
    <PluginSurface
      key={route.id}
      extId={route.extId}
      versionHash={route.versionHash}
      surface={`route:${route.path}`}
      fallback={notFound}
    >
      <route.component path={path} params={params} />
    </PluginSurface>
  );
}

/** Mounted once, near the root. Draws the modals extensions opened. */
export function PluginModalOutlet() {
  const { registry } = usePluginRuntime();
  return useSyncExternalStore(registry.subscribe, registry.getOpenModals).map((modal) => (
    <Dialog
      key={modal.id}
      open
      onOpenChange={(open) => {
        if (!open) modal.close();
      }}
    >
      <DialogPopup>
        <PluginSurface
          extId={modal.extId}
          versionHash={modal.versionHash}
          surface={`modal:${modal.modalId}`}
        >
          <modal.component {...modal.props} close={modal.close} />
        </PluginSurface>
      </DialogPopup>
    </Dialog>
  ));
}
