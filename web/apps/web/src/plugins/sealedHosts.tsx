import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

import { type SealedDecision, type SealedRequest, SealedSecurityDialog } from "./sealedDialog";

interface PendingRequest {
  readonly request: SealedRequest;
  readonly view: Window;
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

export interface SealedDecisionOptions {
  /** Takes the question back, for one that was answered elsewhere. The promise then rejects. */
  readonly signal?: AbortSignal;
  /** The window that asks: this page's own, or a thread pop-out's. */
  readonly view?: Window;
}

/** Asks the user in a dialog no extension can read, cover or answer. One question at a time. */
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
      setPending(pending.filter((other) => other !== entry));
      reject(signal?.reason);
    };
    const entry: PendingRequest = {
      request,
      view,
      resolve: (decision) => {
        signal?.removeEventListener("abort", withdraw);
        resolve(decision);
      },
    };
    signal?.addEventListener("abort", withdraw, { once: true });
    setPending([...pending, entry]);
  });
}

/** Asks `request` for as long as it is set. A new `id` asks anew. */
export function useSealedDecision(
  request: SealedRequest | null,
  onDecide: (decision: SealedDecision) => void,
): void {
  const view = useOwnerWindow();
  const decide = useEffectEvent(onDecide);
  const ask = useEffectEvent((signal: AbortSignal) => {
    if (request === null) return;
    // A question taken back has no answer to give.
    requestSealedDecision(request, { signal, view }).then(decide, () => {});
  });
  const id = request?.id ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts the question in the sealed dialog's queue, outside this tree
  useEffect(() => {
    if (id === null) return;
    const asking = new AbortController();
    ask(asking.signal);
    return () => asking.abort();
  }, [id, view]);
}

/** Mounted once in each window, outside everything an extension can replace. */
export function SealedSecurityDialogHost() {
  const view = useOwnerWindow();
  const current = useSyncExternalStore(subscribe, () =>
    pending.find((entry) => entry.view === view),
  );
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
