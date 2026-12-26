import { RegistryContext } from "@t3tools/client-runtime/reactive/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { AtomRegistry } from "@t3tools/client-runtime/reactive";
import { type M, mSource, useMessages } from "gt-react";
import { useContext } from "react";

import { configuredHostedAppUrl } from "../hostedPairing";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../diffPanelStore";
import type { MessageResolver } from "../i18n/messages";
import {
  resolveActiveReferenceCopyTarget,
  type ActiveReferenceCopyTarget,
} from "../lib/copyThreadReference";
import {
  previewNavStatus,
  readThreadPreviewState,
  useThreadPreviewState,
} from "../previewStateStore";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShell } from "../state/entities";
import { environmentThreadShells } from "../state/threads";

export interface UseActiveCopyReferenceTargetInput {
  /** Thread ref owning the right panel, or null when no right panel is rendered. */
  readonly panelRef: ScopedThreadRef | null;
  /** Workspace root for formatting relative/root file and folder paths. */
  readonly workspaceRoot?: string | null | undefined;
  /** Thread fallback when the right panel is closed or has no copyable surface target. */
  readonly thread: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequestUrl?: string | null | undefined;
  } | null;
}

/**
 * Synchronously reads the active `thread.copyReference` target on demand without subscribing
 * the caller to right-panel, preview, diff, or query updates.
 */
function readActiveCopyReferenceTarget(
  input: UseActiveCopyReferenceTargetInput,
  options?: {
    readonly registry?: AtomRegistry.AtomRegistry | undefined;
    readonly resolve?: MessageResolver | undefined;
  },
  m: M = mSource,
): ActiveReferenceCopyTarget | null {
  const registry = options?.registry ?? appAtomRegistry;
  const resolve = options?.resolve ?? m;
  const { panelRef, workspaceRoot, thread } = input;
  const activeSurface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    panelRef,
  );
  const panelEnvironmentId = panelRef?.environmentId ?? null;

  const browserUrl = (() => {
    if (
      activeSurface?.kind !== "preview" ||
      activeSurface.resourceId === null ||
      panelRef === null
    ) {
      return null;
    }
    const previewState = readThreadPreviewState(panelRef);
    const snapshot = previewState.sessions[activeSurface.resourceId] ?? null;
    const desktopOverlay = previewState.desktopByTabId[activeSurface.resourceId] ?? null;
    const navStatus = previewNavStatus(snapshot, desktopOverlay);
    return navStatus._tag === "Idle" ? null : navStatus.url;
  })();

  const diffSelection =
    activeSurface?.kind === "diff" && panelRef
      ? selectThreadDiffPanelSelection(useDiffPanelStore.getState(), panelRef)
      : null;

  const sideThreadTitle =
    activeSurface?.kind === "thread" && panelEnvironmentId !== null
      ? (registry.get(
          environmentThreadShells.threadShellAtom(
            scopeThreadRef(panelEnvironmentId, activeSurface.threadId),
          ),
        )?.title ?? null)
      : null;

  return resolveActiveReferenceCopyTarget(
    {
      activeSurface,
      browserUrl,
      workspaceRoot,
      diffSelection,
      sideThreadTitle,
      panelEnvironmentId,
      thread,
      hostedAppUrl: configuredHostedAppUrl(),
    },
    resolve,
  );
}

/**
 * Returns an imperative reader for shortcut handlers so views like `ChatView` do not subscribe
 * to right-panel, preview, diff, or query updates just to handle `Cmd+Shift+C`.
 */
export function useActiveCopyReferenceReader(
  input: UseActiveCopyReferenceTargetInput,
): () => ActiveReferenceCopyTarget | null {
  const registry = useContext(RegistryContext);
  const messages = useMessages();
  return () => readActiveCopyReferenceTarget(input, { registry, resolve: messages }, messages);
}

/**
 * Reactively resolves the active `thread.copyReference` target for UI surfaces that display
 * the active target label (such as the Command Palette).
 */
export function useActiveCopyReferenceTarget(
  input: UseActiveCopyReferenceTargetInput,
): ActiveReferenceCopyTarget | null {
  const messages = useMessages();
  const { panelRef, workspaceRoot, thread } = input;
  const activeSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, panelRef),
  );
  const previewState = useThreadPreviewState(activeSurface?.kind === "preview" ? panelRef : null);
  const diffSelection = useDiffPanelStore((state) =>
    activeSurface?.kind === "diff" && panelRef
      ? selectThreadDiffPanelSelection(state, panelRef)
      : null,
  );
  const panelEnvironmentId = panelRef?.environmentId ?? null;
  const sideThreadRef =
    activeSurface?.kind === "thread" && panelEnvironmentId !== null
      ? scopeThreadRef(panelEnvironmentId, activeSurface.threadId)
      : null;
  const sideThreadShell = useQuietThreadShell(sideThreadRef);

  const browserUrl = (() => {
    if (activeSurface?.kind !== "preview" || activeSurface.resourceId === null) return null;
    const snapshot = previewState.sessions[activeSurface.resourceId] ?? null;
    const desktopOverlay = previewState.desktopByTabId[activeSurface.resourceId] ?? null;
    const navStatus = previewNavStatus(snapshot, desktopOverlay);
    return navStatus._tag === "Idle" ? null : navStatus.url;
  })();

  return resolveActiveReferenceCopyTarget(
    {
      activeSurface,
      browserUrl,
      workspaceRoot,
      diffSelection,
      sideThreadTitle: sideThreadShell?.title ?? null,
      panelEnvironmentId,
      thread,
      hostedAppUrl: configuredHostedAppUrl(),
    },
    messages,
  );
}
