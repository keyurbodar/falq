import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";

import { PortalContainerContext, usePortalContainer } from "~/components/ui/portal-container";

import { useHasExtensions } from "./hostOutlets";
import { type SealedDecision, type SealedRequest, SealedSecurityDialog } from "./sealedDialog";

// Takes no room and no clicks itself. What is drawn in it covers the page as it would in the body.
const LAYER_STYLE: CSSProperties = {
  position: "fixed",
  inset: "0 auto auto 0",
  width: 0,
  height: 0,
  margin: 0,
  padding: 0,
  border: 0,
  overflow: "visible",
  background: "none",
  color: "inherit",
};

/**
 * Around Falq's own confirmations. While extensions run, these open in the browser's top layer,
 * where no `z-index` of theirs reaches. Without extensions they open where they always did.
 */
export function TopLayerDialogs({ children }: { readonly children?: ReactNode }) {
  const guarded = useHasExtensions();
  const inherited = usePortalContainer();
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!layer) return;
    layer.showPopover();
    // The newest popover is on top, so go there again for each dialog.
    const observer = new MutationObserver((records) => {
      if (!records.some((record) => record.addedNodes.length > 0)) return;
      layer.hidePopover();
      layer.showPopover();
    });
    observer.observe(layer, { childList: true });
    return () => observer.disconnect();
  }, [layer]);
  return (
    <>
      <PortalContainerContext value={guarded && layer ? layer : inherited}>
        {children}
      </PortalContainerContext>
      {guarded ? (
        <div ref={setLayer} popover="manual" data-falq-top-layer="" style={LAYER_STYLE} />
      ) : null}
    </>
  );
}

interface PendingRequest {
  readonly request: SealedRequest;
  readonly resolve: (decision: SealedDecision) => void;
}

let pending: readonly PendingRequest[] = [];
const listeners = new Set<() => void>();

function setPending(next: readonly PendingRequest[]): void {
  pending = next;
  for (const listener of Array.from(listeners)) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Asks the user in a dialog no extension can read, cover or answer. One question at a time. */
export function requestSealedDecision(request: SealedRequest): Promise<SealedDecision> {
  return new Promise((resolve) => setPending([...pending, { request, resolve }]));
}

/** Mounted once at the root, outside everything an extension can replace. */
export function SealedSecurityDialogHost() {
  const current = useSyncExternalStore(subscribe, () => pending[0]);
  return (
    <SealedSecurityDialog
      request={current?.request ?? null}
      onDecide={(decision) => {
        if (!current || !pending.includes(current)) return;
        setPending(pending.filter((other) => other !== current));
        current.resolve(decision);
      }}
    />
  );
}
