import { lazy, Suspense } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@t3tools/client-runtime/reactive/react";
import { Atom } from "@t3tools/client-runtime/reactive";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadPopoutWindow } from "~/threadPopoutStore";
import { registerChatOverlay } from "../chat/threadOverlayRetention";

const LazyLinkPullRequestDialog = lazy(() =>
  import("./LinkPullRequestDialog").then((mod) => ({ default: mod.LinkPullRequestDialog })),
);

// Host in chat to survive command palette dismissal.
const linkPullRequestDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("pull-requests:link-dialog-thread"),
);

registerChatOverlay((shown) => {
  const current = appAtomRegistry.get(linkPullRequestDialogThreadAtom);
  if (current !== null && !shown(scopedThreadKey(current))) {
    appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
  }
});

export function openLinkPullRequestDialog(threadRef: ScopedThreadRef): void {
  const current = appAtomRegistry.get(linkPullRequestDialogThreadAtom);
  if (current !== null && scopedThreadKey(current) === scopedThreadKey(threadRef)) return;
  appAtomRegistry.set(linkPullRequestDialogThreadAtom, { ...threadRef });
}

export function LinkPullRequestDialogHost() {
  const threadRef = useAtomValue(linkPullRequestDialogThreadAtom);
  const linking = usePullRequestLinking(threadRef?.environmentId);
  const view = useOwnerWindow();
  if (threadRef === null || linking.mode === "unsupported") return null;
  // Every chat view hosts this dialog; only the window that shows the thread opens it.
  if ((threadPopoutWindow(threadRef) ?? window) !== view) return null;
  return (
    <Suspense fallback={null}>
      <LazyLinkPullRequestDialog
        open
        threadRef={threadRef}
        onOpenChange={(open) => {
          if (!open && appAtomRegistry.get(linkPullRequestDialogThreadAtom) === threadRef) {
            appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
          }
        }}
      />
    </Suspense>
  );
}
