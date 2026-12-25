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
  type ComponentType,
  type Context,
  createContext,
  createElement,
  Fragment,
  type ReactNode,
  use,
  useState,
  useSyncExternalStore,
} from "react";

import { Dialog, DialogPopup } from "~/components/ui/dialog";

import { HostErrorBoundary, PluginErrorBoundary } from "./errorBoundary";
import type { SlotEntry, TokenChain } from "./registry";
import { PluginRuntimeContext, usePluginRuntime } from "./runtimeContext";

const neverChanges = () => () => {};
const EMPTY_ENTRIES: readonly never[] = [];

/** Starts everything below it afresh each time the extension is applied. */
export function RemountAtApplies({
  extId,
  children,
}: {
  readonly extId: string;
  readonly children?: ReactNode;
}) {
  const { registry } = usePluginRuntime();
  const epoch = useSyncExternalStore(registry.subscribe, () => registry.getApplyEpoch(extId));
  return <Fragment key={epoch}>{children}</Fragment>;
}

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

interface LayerFrame {
  readonly chain: TokenChain;
  readonly index: number;
  readonly props: AnyProps;
  readonly host: ComponentType<AnyProps>;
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
    const pristine = frame.pristine && Object.keys(overrides).length === 0;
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
 * Where Falq draws a surface. With no extension on it, this is exactly `<builtIn {...props} />`: no
 * extra element and no boundary.
 */
export function TokenOutlet<Id extends TokenId>({
  token,
  tokenKey,
  props,
  builtIn,
}: TokenOutletProps<Id>) {
  const registry = use(PluginRuntimeContext)?.registry;
  const chain = useSyncExternalStore(registry?.subscribe ?? neverChanges, () =>
    registry ? registry.resolveToken(token, tokenKey) : null,
  );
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
