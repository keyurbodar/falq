import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Atom } from "@t3tools/client-runtime/reactive";

import { previewBridge } from "~/components/preview/previewBridge";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";

const pendingTabOperations = new Map<string, Promise<void>>();

const enqueueDesktopTabOperation = (
  tabId: string,
  operation: () => Promise<void> | void,
): Promise<void> => {
  const previous = pendingTabOperations.get(tabId);
  const pending = previous
    ? previous.catch(() => undefined).then(operation)
    : Promise.resolve(operation());
  pendingTabOperations.set(tabId, pending);
  void pending
    .finally(() => {
      if (pendingTabOperations.get(tabId) === pending) {
        pendingTabOperations.delete(tabId);
      }
    })
    .catch(() => undefined);
  return pending;
};

/** Runs after tab creation and earlier calls. */
export function withDesktopTab(tabId: string, operation: () => Promise<void>): void {
  void enqueueDesktopTabOperation(tabId, operation).catch(() => undefined);
}

/** Tabs whose DevTools were opened here; the user may have closed that window since. */
const devToolsTabs = new Map<string, { readonly threadKey: string; readonly stop: () => void }>();

function forgetDevTools(tabId: string): void {
  devToolsTabs.get(tabId)?.stop();
  devToolsTabs.delete(tabId);
}

function closeDevTools(tabId: string): void {
  forgetDevTools(tabId);
  withDesktopTab(tabId, async () => previewBridge?.closeDevTools(tabId));
}

/** A missing row alone proves nothing: idle subagents are listed only while something reads them. */
const threadClosedAtom = (ref: ScopedThreadRef) =>
  Atom.make((get) => {
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    return shell === null
      ? get(environmentShell.stateValueAtom(ref.environmentId)).removedAt.has(ref.threadId)
      : shell.archivedAt !== null || shell.settledOverride === "settled";
  });

/** Opens the tab's DevTools until its thread or panel closes, or closes them when open. */
export async function toggleDesktopTabDevTools(
  threadRef: ScopedThreadRef,
  tabId: string,
): Promise<void> {
  if (!devToolsTabs.has(tabId)) {
    const stop = appAtomRegistry.subscribe(threadClosedAtom(threadRef), (closed) => {
      if (closed) closeDevTools(tabId);
    });
    devToolsTabs.set(tabId, { threadKey: scopedThreadKey(threadRef), stop });
  }
  await previewBridge?.openDevTools(tabId);
}

export function closeThreadDevTools(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  for (const [tabId, entry] of devToolsTabs) {
    if (entry.threadKey === threadKey) closeDevTools(tabId);
  }
}
