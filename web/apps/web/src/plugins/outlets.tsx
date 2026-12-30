import {
  type AnyOutletProps,
  HostErrorBoundary,
  HostSlot,
  isStableToken,
  PassedPropsBoundary,
  PluginRouteOutlet,
  PluginSurface,
  type RenderHostFn,
  sameOutletProps,
  SlotOutlet,
  type TokenChain,
  TokenLayerView,
  usePluginRuntime,
  useSlotEntries,
  useTokenChain,
} from "@falq/client-runtime/plugins";
import type { Token, TokenId, TokenPropsMap } from "@falq/sdk";
import {
  type ComponentType,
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

export { isStableToken, PluginRouteOutlet, PluginSurface, SlotOutlet, useSlotEntries };

function Inline({ draw }: { readonly draw: () => ReactNode }) {
  return draw();
}

function drawInline(draw: () => ReactNode, pristine: boolean): ReactNode {
  const element = <Inline draw={draw} />;
  return pristine ? <HostErrorBoundary>{element}</HostErrorBoundary> : element;
}

function HostSlotAnchor({
  slot,
  props,
  pristine,
}: {
  readonly slot: HostSlot;
  readonly props: AnyOutletProps;
  readonly pristine: boolean;
}) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const [owner] = useState(() => ({}));
  const [copies, setCopies] = useState(false);
  const { failure } = useSyncExternalStore(slot.subscribe, slot.getState);
  const renderHost = use(slot.RenderContext);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (anchor) setCopies(!slot.claim(owner, anchor));
    return () => slot.release(owner);
  }, [slot, owner]);
  useLayoutEffect(() => slot.pass(owner, pristine ? null : props));
  useEffect(() => () => slot.retire(), [slot]);
  if (!copies && !pristine && failure !== null && sameOutletProps(failure.props, props)) {
    throw failure.error;
  }
  return (
    <div ref={anchorRef} data-falq-host-anchor="" style={{ display: "contents" }}>
      {copies ? drawInline(() => renderHost?.(pristine ? null : props), pristine) : null}
    </div>
  );
}

const renderHostSlotAnchor = (params: {
  readonly slot: HostSlot;
  readonly props: AnyOutletProps;
  readonly pristine: boolean;
}) => <HostSlotAnchor {...params} />;

function StableHostPortal({ slot, render }: { readonly slot: HostSlot; readonly render: RenderHostFn }) {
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

export interface StableOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  readonly tokenKey?: string | undefined;
  readonly render: (passed: TokenPropsMap[Id] | null) => ReactNode;
  readonly layers: (draw: (props: TokenPropsMap[Id]) => ReactNode) => ReactNode;
}

export function StableOutlet<Id extends TokenId>({ token, tokenKey, render, layers }: StableOutletProps<Id>) {
  const chain = useTokenChain(token, tokenKey);
  const renderHost = render as unknown as RenderHostFn;
  if (chain === null || chain.layers.length === 0) {
    return <HostErrorBoundary><Inline draw={() => renderHost(null)} /></HostErrorBoundary>;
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
  readonly renderHost: RenderHostFn;
  readonly layers: StableOutletProps<Id>["layers"];
}) {
  const [slot] = useState(() => new HostSlot(token.id, false));
  useLayoutEffect(slot.open, [slot]);
  return (
    <>
      <slot.RenderContext value={renderHost}>
        {layers((props) => (
          <TokenLayerView
            chain={chain}
            index={0}
            props={props as unknown as AnyOutletProps}
            host={slot}
            pristine
            renderHostSlotAnchor={renderHostSlotAnchor}
          />
        ))}
      </slot.RenderContext>
      <StableHostPortal slot={slot} render={renderHost} />
    </>
  );
}

export interface TokenOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  readonly tokenKey?: string;
  readonly props: TokenPropsMap[Id];
  readonly builtIn: ComponentType<TokenPropsMap[Id]>;
}

export function TokenOutlet<Id extends TokenId>(outlet: TokenOutletProps<Id>) {
  const { token, tokenKey, props, builtIn } = outlet;
  if (!isStableToken(token)) return <InlineTokenOutlet {...outlet} />;
  return (
    <StableOutlet
      token={token}
      tokenKey={tokenKey}
      render={(passed) =>
        createElement(
          builtIn as unknown as ComponentType<AnyOutletProps>,
          (passed ?? props) as unknown as AnyOutletProps,
        )
      }
      layers={(draw) => draw(props)}
    />
  );
}

function InlineTokenOutlet<Id extends TokenId>({ token, tokenKey, props, builtIn }: TokenOutletProps<Id>) {
  const chain = useTokenChain(token, tokenKey);
  const host = builtIn as unknown as ComponentType<AnyOutletProps>;
  const hostProps = props as unknown as AnyOutletProps;
  if (chain === null || chain.layers.length === 0) return createElement(host, hostProps);
  return (
    <TokenLayerView
      chain={chain}
      index={0}
      props={hostProps}
      host={host}
      pristine
      renderHostSlotAnchor={renderHostSlotAnchor}
    />
  );
}

export function PluginModalOutlet() {
  const { registry } = usePluginRuntime();
  return useSyncExternalStore(registry.subscribe, registry.getOpenModals).map((modal) => (
    <Dialog key={modal.id} open onOpenChange={(open) => { if (!open) modal.close(); }}>
      <DialogPopup>
        <PluginSurface extId={modal.extId} versionHash={modal.versionHash} surface={`modal:${modal.modalId}`}>
          <modal.component {...modal.props} close={modal.close} />
        </PluginSurface>
      </DialogPopup>
    </Dialog>
  ));
}
