import {
  completeSealedEntry,
  getSealedEntryForView,
  requestSealedDecision,
  type SealedDecision,
  type SealedDecisionOptions,
  type SealedRequest,
  subscribeSealedQueue,
} from "@falq/client-runtime/plugins";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

import { SealedSecurityDialog } from "./sealedDialog";

export { requestSealedDecision, type SealedDecisionOptions };

export function useSealedDecision(
  request: SealedRequest | null,
  onDecide: (decision: SealedDecision) => void,
): void {
  const view = useOwnerWindow();
  const decide = useEffectEvent(onDecide);
  const ask = useEffectEvent((signal: AbortSignal) => {
    if (request === null) return;
    requestSealedDecision(request, { signal, view }).then(decide, () => {});
  });
  const id = request?.id ?? null;
  useEffect(() => {
    if (id === null) return;
    const asking = new AbortController();
    ask(asking.signal);
    return () => asking.abort();
  }, [id, view]);
}

export function SealedSecurityDialogHost() {
  const view = useOwnerWindow();
  const current = useSyncExternalStore(subscribeSealedQueue, () => getSealedEntryForView(view));
  return (
    <SealedSecurityDialog
      request={current?.request ?? null}
      onDecide={(decision) => {
        if (current) completeSealedEntry(current, decision);
      }}
    />
  );
}
