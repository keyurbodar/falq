import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Maximize2Icon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";

import ChatView from "../../components/ChatView";
import { PoppedOutThreadState } from "../../components/ThreadPopoutHost";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { useOpenThreadFamily, useThreadLoadFailure } from "../../components/chat/threadRouteHooks";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellStatus } from "../../state/shell";
import { useEnvironmentThread } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { showPanelOnPage } from "../../rightPanelStore";
import { useThreadPopout } from "../../threadPopoutStore";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import type { SideChatParentPanel } from "../../lib/sideChatPane";

export interface TiledThreadPaneProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ScopedThreadRef["threadId"];
  readonly onClose: () => void;
  readonly onOpenAlone: () => void;
}

/**
 * One tile of the tiling workspace. It mirrors how a side thread renders its ChatView embedded,
 * with a compact pane header instead of the side-chat controls.
 */
export function TiledThreadPane(props: TiledThreadPaneProps) {
  const { environmentId, threadId, onClose, onOpenAlone } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(environmentId),
  );
  const unlistedDetail = useEnvironmentThread(
    shell === null ? environmentId : null,
    shell === null ? threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  const loadFailure = useThreadLoadFailure(
    shell === null ? threadRef : null,
    renderState,
    unlistedDetail.error,
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const thread = shell ?? projection?.thread ?? null;
  const title = thread?.title.trim() || gt`Thread`;

  // The diff panel and terminal drawer belong to the full thread view, so both open there.
  const onOpenAloneRef = useRef(onOpenAlone);
  onOpenAloneRef.current = onOpenAlone;
  const parentPanel = useMemo<SideChatParentPanel>(
    () => ({
      hostRef: scopeThreadRef(environmentId, threadId),
      openToolDiff: () => onOpenAloneRef.current(),
      runShellCommand: () => onOpenAloneRef.current(),
    }),
    [environmentId, threadId],
  );
  const openAlone = useEffectEvent(() => onOpenAloneRef.current());
  // The right panel is hidden while embedded too, so any panel action opens the full thread view.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this tile's page with the panel store while it shows the thread
  useEffect(() => {
    if (poppedOut) return;
    return showPanelOnPage(scopeThreadRef(environmentId, threadId), () => openAlone());
  }, [environmentId, poppedOut, threadId]);

  return (
    <div
      data-side-chat-pane={threadId}
      data-tiling-pane-key={scopedThreadKey(threadRef)}
      className="flex h-full min-h-0 flex-col outline-none"
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border/60 bg-background pr-1 pl-2.5">
        <h2
          className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
          dir={textDirection(title)}
        >
          {title}
        </h2>
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open in single view`}
              data-tiling-no-activate=""
              onClick={onOpenAlone}
            >
              <Maximize2Icon />
            </Button>
          }
          label={gt`Open in single view`}
          side="bottom"
        />
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Close pane`}
              data-tiling-no-activate=""
              onClick={onClose}
            >
              <XIcon />
            </Button>
          }
          label={gt`Close pane`}
          side="bottom"
        />
      </div>
      {renderState === "missing" ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>This thread is no longer available.</T>
        </p>
      ) : loadFailure !== null && thread === null ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>Could not load this thread</T>
        </p>
      ) : (renderState === "loading" || renderState === "failed") && thread === null ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner size="sm" />
        </div>
      ) : poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <div className="contents">
              <ChatView
                environmentId={environmentId}
                threadId={threadId}
                routeKind="server"
                embedded={parentPanel}
              />
            </div>
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}
