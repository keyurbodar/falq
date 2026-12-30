import {
  createHostSurface,
  isStableToken,
  useHasExtensions,
  useNeedsSealedPrompts,
  useSlotEntries,
  useTokenExtended,
} from "@falq/client-runtime/plugins";
import type { ComponentSlotId, Slot, SlotProps, Token, TokenId, TokenPropsMap } from "@falq/sdk";
import { type ReactNode, useState } from "react";

import { SlotOutlet, StableOutlet, TokenOutlet } from "./outlets";

export { useHasExtensions, useNeedsSealedPrompts, useTokenExtended };

export interface HostOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  readonly tokenKey?: string | undefined;
  readonly model: () => TokenPropsMap[Id];
  readonly children: (props: TokenPropsMap[Id] | null) => ReactNode;
}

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

function ExtendedHostOutlet<Id extends TokenId>({ token, tokenKey, model, children }: HostOutletProps<Id>) {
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

export function HostSlot<Id extends ComponentSlotId>({
  slot,
  model,
}: {
  readonly slot: Slot<Id>;
  readonly model: () => SlotProps<Id>;
}) {
  return useSlotEntries(slot).length === 0 ? null : <SlotOutlet slot={slot} props={model()} />;
}
