import {
  type ComponentSlotId,
  type Slot,
  type SlotProps,
  type Token,
  type TokenId,
  type TokenPropsMap,
} from "@falq/sdk";
import {
  type ComponentType,
  type Context,
  createContext,
  type ReactNode,
  use,
  useState,
  useSyncExternalStore,
} from "react";

import { isStableToken, SlotOutlet, StableOutlet, TokenOutlet, useSlotEntries } from "./outlets";
import { PluginRuntimeContext } from "./runtimeContext";

// Outlets for the app's own surfaces. Those take far more than an extension's props, so they hand
// over a function that draws them, and what the extension sees is only worked out when one is there.

const neverChanges = () => () => {};

/** Whether an extension wraps or replaces this surface. */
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

/** Whether any extension is running. */
export function useHasExtensions(): boolean {
  const registry = use(PluginRuntimeContext)?.registry;
  return useSyncExternalStore(
    registry?.subscribe ?? neverChanges,
    () => registry !== undefined && registry.inspect().extensions.length > 0,
  );
}

/**
 * Whether an active extension can replace core UI surfaces (`ui_replace`) or comes from an
 * untrusted workspace directory, requiring sensitive prompts (secrets/approvals) to move into
 * the sealed dialog. User-trusted theme/slot extensions keep T3 Code's native inline cards.
 */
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

type Render<Id extends TokenId> = (props: TokenPropsMap[Id] | null) => ReactNode;

interface HostSurface<Id extends TokenId> {
  readonly RenderContext: Context<Render<Id> | null>;
  readonly Host: ComponentType<TokenPropsMap[Id]>;
}

// One per mounted outlet, so `BuiltIn` keeps its identity and finds its own surface even when an
// extension draws one surface inside another of the same kind.
function createHostSurface<Id extends TokenId>(): HostSurface<Id> {
  const RenderContext = createContext<Render<Id> | null>(null);
  function Host(props: TokenPropsMap[Id]) {
    return use(RenderContext)?.(props) ?? null;
  }
  return { RenderContext, Host };
}

export interface HostOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  readonly tokenKey?: string | undefined;
  /** Works out the extension's props. Only called while an extension draws this surface. */
  readonly model: () => TokenPropsMap[Id];
  /** Draws Falq's own surface: with null as it always was, else with what an extension passed. */
  readonly children: Render<Id>;
}

/**
 * Draws `children(null)` until an extension wraps or replaces it. A stable surface stays mounted
 * through that; any other has nothing around it before, and mounts again.
 */
export function HostOutlet<Id extends TokenId>(props: HostOutletProps<Id>) {
  if (!isStableToken(props.token)) return <InlineHostOutlet {...props} />;
  return (
    <StableOutlet
      token={props.token}
      tokenKey={props.tokenKey}
      render={props.children}
      layers={(draw) => draw(props.model())}
    />
  );
}

function InlineHostOutlet<Id extends TokenId>(props: HostOutletProps<Id>) {
  const extended = useTokenExtended(props.token, props.tokenKey);
  return extended ? <ExtendedHostOutlet {...props} /> : props.children(null);
}

function ExtendedHostOutlet<Id extends TokenId>({
  token,
  tokenKey,
  model,
  children,
}: HostOutletProps<Id>) {
  const [{ RenderContext, Host }] = useState(createHostSurface<Id>);
  return (
    <RenderContext value={children}>
      <TokenOutlet
        token={token}
        {...(tokenKey === undefined ? {} : { tokenKey })}
        props={model()}
        builtIn={Host}
      />
    </RenderContext>
  );
}

/** A `SlotOutlet` whose props are only worked out while something is in the slot. */
export function HostSlot<Id extends ComponentSlotId>({
  slot,
  model,
}: {
  readonly slot: Slot<Id>;
  readonly model: () => SlotProps<Id>;
}) {
  return useSlotEntries(slot).length === 0 ? null : <SlotOutlet slot={slot} props={model()} />;
}
