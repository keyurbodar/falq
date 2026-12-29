import { Tokens, type WorkspaceLayoutProps } from "@falq/sdk";
import type { ScopedThreadRef } from "@falq/contracts/environment";
import { scopeProjectRef } from "@falq/client-runtime/environment";
import { projectScriptCwd } from "@falq/shared/projectScripts";
import { useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";
import { lazy, type ReactNode, Suspense, useId, useMemo, useRef, useState } from "react";

import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { PersistentThreadTerminalPanel } from "~/components/PersistentThreadTerminals";
import { useThreadTerminalActions } from "~/components/terminal/useThreadTerminalActions";
import { ThreadRouteView } from "~/components/ThreadRouteView";
import { Empty, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import {
  ComposerHandleContext,
  type ComposerHandleRef,
  useComposerHandleContext,
} from "~/composerHandleContext";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { useWorkspaceMutationId } from "~/hooks/useWorkspaceRevision";
import { useProject, useThreadWorkspace, useVisibleThreadShells } from "~/state/entities";
import { primaryServerConfigAtom, primaryServerKeybindingsAtom } from "~/state/server";
import type { ThreadRouteTarget } from "~/threadRoutes";

import { publicTargetId, resolvePublicThreadId, threadSummary } from "./hostModels";
import { useTokenExtended } from "./hostOutlets";
import { CommandScope } from "./keybindings";
import { PluginRouteOutlet, StableOutlet } from "./outlets";
import { DeclarativeExtensionPanel, getDeclarativePanelDocument } from "./panelTabs";
import { createPaneRenderers, markPaneUsed, usePaneThreadId, useRegisterPane } from "./paneScope";
import { useOpenPublicThread } from "./shellOutlets";

const DiffPanel = lazy(() => import("~/components/DiffPanel"));
const FilePreviewPanel = lazy(() => import("~/components/files/FilePreviewPanel"));

function PaneNotice({ children }: { readonly children: ReactNode }) {
  return (
    <Empty className="h-full flex-1">
      <EmptyHeader>
        <EmptyTitle>{children}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

/**
 * The app's composer ref as one chat may use it. When a tiling extension takes over, the new chats
 * mount before the old one goes, which must then not clear what a new one has set.
 */
function createOwnedComposerRef(app: ComposerHandleRef): ComposerHandleRef {
  let own: ChatComposerHandle | null = null;
  return {
    get current() {
      return own;
    },
    set current(next) {
      if (next !== null || app.current === own) app.current = next;
      own = next;
    },
  };
}

function useOwnedComposerRef(app: ComposerHandleRef | null): ComposerHandleRef | null {
  return useMemo(() => (app === null ? null : createOwnedComposerRef(app)), [app]);
}

/** A live chat of its own: thread, draft, scroll position and stream are all the pane's. */
function ThreadPane({ threadId }: { readonly threadId: string }) {
  const id = useId();
  const routeTarget = useThreadRouteTarget();
  const followsRoute = publicTargetId(routeTarget) === threadId;
  const appComposer = useOwnedComposerRef(useComposerHandleContext());
  const ownComposer = useRef<ChatComposerHandle | null>(null);
  const front = useRegisterPane(id, threadId, followsRoute);
  const target = followsRoute ? routeTarget : resolvePublicThreadId(threadId);
  if (target === null) {
    return (
      <PaneNotice>
        <T>This thread is not available</T>
      </PaneNotice>
    );
  }
  return (
    <div
      data-thread-pane={threadId}
      // A layout container, so what the chat pins to the window's edge stays inside its pane.
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden [contain:layout]"
      onFocusCapture={() => markPaneUsed(id)}
      onPointerDownCapture={() => markPaneUsed(id)}
    >
      <BackgroundThreadContext value={!front}>
        <ComposerHandleContext value={front && appComposer ? appComposer : ownComposer}>
          {/* Gives commands run by key in this pane the pane's thread. */}
          <CommandScope focus="thread">
            <ThreadRouteView target={target} />
          </CommandScope>
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}

interface PaneWorkspace {
  readonly threadRef: ScopedThreadRef;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly cwd: string | null;
  readonly projectName: string;
}

/** The checkout behind a thread or draft. */
function usePaneWorkspace(target: ThreadRouteTarget | null): PaneWorkspace | null {
  const draftId = target?.kind === "draft" ? target.draftId : null;
  const serverRef = target?.kind === "server" ? target.threadRef : null;
  const draft = useComposerDraftStore((store) =>
    draftId !== null
      ? store.getDraftSession(draftId)
      : serverRef
        ? store.getDraftThreadByRef(serverRef)
        : null,
  );
  const workspace = useThreadWorkspace(serverRef);
  const environmentId = serverRef?.environmentId ?? draft?.environmentId;
  const projectId = workspace?.projectId ?? draft?.projectId;
  const project = useProject(
    environmentId && projectId ? scopeProjectRef(environmentId, projectId) : null,
  );
  const threadRef =
    serverRef ?? (draft ? { environmentId: draft.environmentId, threadId: draft.threadId } : null);
  if (threadRef === null) return null;
  return {
    threadRef,
    draftTarget: draftId ?? threadRef,
    cwd: project
      ? projectScriptCwd({
          project: { cwd: project.workspaceRoot },
          worktreePath: workspace?.worktreePath ?? draft?.worktreePath ?? null,
        })
      : null,
    projectName: project?.title ?? "",
  };
}

function useScopedTarget(): ThreadRouteTarget | null {
  const routeTarget = useThreadRouteTarget();
  const routeId = publicTargetId(routeTarget);
  const threadId = usePaneThreadId(routeId);
  if (threadId === null || threadId === routeId) return routeTarget;
  return resolvePublicThreadId(threadId);
}

function NoWorkspace() {
  return (
    <PaneNotice>
      <T>Open a thread with a project first</T>
    </PaneNotice>
  );
}

function DiffPane() {
  const target = useScopedTarget();
  const workspace = usePaneWorkspace(target);
  const mutationId = useWorkspaceMutationId(target?.kind === "server" ? target.threadRef : null);
  if (workspace === null) return <NoWorkspace />;
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
      <Suspense fallback={null}>
        <DiffPanel
          mode="embedded"
          threadRef={target?.kind === "server" ? target.threadRef : null}
          composerDraftTarget={workspace.draftTarget}
          workspaceMutationId={mutationId}
          visible
        />
      </Suspense>
    </div>
  );
}

const nothingPending = () => {};

function FilePane({ path }: { readonly path: string }) {
  const target = useScopedTarget();
  const workspace = usePaneWorkspace(target);
  const mutationId = useWorkspaceMutationId(target?.kind === "server" ? target.threadRef : null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const editors = useAtomValue(primaryServerConfigAtom, (config) => config?.availableEditors);
  // Links and folders inside the file move this pane, until the extension names another file.
  const [shown, setShown] = useState({
    from: path,
    path,
    folderTrail: undefined as string | undefined,
  });
  if (shown.from !== path) setShown({ from: path, path, folderTrail: undefined });
  if (workspace === null || workspace.cwd === null) return <NoWorkspace />;
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
      <Suspense fallback={null}>
        <FilePreviewPanel
          environmentId={workspace.threadRef.environmentId}
          cwd={workspace.cwd}
          projectName={workspace.projectName}
          relativePath={shown.path}
          threadRef={workspace.threadRef}
          composerDraftTarget={workspace.draftTarget}
          keybindings={keybindings}
          availableEditors={editors ?? []}
          openInShortcutEnabled={false}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={(next) => setShown({ from: path, path: next, folderTrail: undefined })}
          onNavigateFolder={(next, folderTrail) =>
            setShown({ from: path, path: next, folderTrail })
          }
          folderTrail={shown.folderTrail}
          onPendingChange={nothingPending}
          selectedFilePending={false}
          workspaceMutationId={mutationId}
        />
      </Suspense>
    </div>
  );
}

function TerminalPane({ terminalId }: { readonly terminalId: string }) {
  const workspace = usePaneWorkspace(useScopedTarget());
  const actions = useThreadTerminalActions(workspace?.threadRef ?? null);
  const composer = useComposerHandleContext();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [group, setGroup] = useState({
    ids: [terminalId],
    active: terminalId,
    vertical: false,
  });
  if (workspace === null) return <NoWorkspace />;
  const add = (vertical: boolean) => {
    const launched = actions.launchTerminal({
      place: (next) =>
        setGroup((current) => ({ ids: [...current.ids, next], active: next, vertical })),
    });
    void launched?.result;
  };
  const close = (closed: string) => {
    actions.closeTerminalSession(closed);
    setGroup((current) => {
      const ids = current.ids.filter((id) => id !== closed);
      return {
        ...current,
        ids,
        active: current.active === closed ? (ids.at(-1) ?? "") : current.active,
      };
    });
  };
  if (group.ids.length === 0) {
    return (
      <PaneNotice>
        <T>This terminal was closed</T>
      </PaneNotice>
    );
  }
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
      <PersistentThreadTerminalPanel
        visible
        threadRef={workspace.threadRef}
        surface={{
          id: `terminal:${terminalId}`,
          kind: "terminal",
          resourceId: terminalId,
          terminalIds: group.ids,
          activeTerminalId: group.active,
          ...(group.vertical ? { splitDirection: "vertical" as const } : {}),
        }}
        launchContext={null}
        keybindings={keybindings}
        onAddTerminalContext={(selection) => composer?.current?.addTerminalContext(selection)}
        onSplitTerminal={() => add(false)}
        onSplitTerminalVertical={() => add(true)}
        onNewTerminal={() => add(false)}
        onActiveTerminalChange={(active) => setGroup((current) => ({ ...current, active }))}
        onCloseTerminal={close}
      />
    </div>
  );
}

const { renderThread, renderDiff } = createPaneRenderers({
  renderThread: (threadId) => <ThreadPane threadId={threadId} />,
  renderDiff: () => <DiffPane />,
});
const renderTerminal = (id: string) => <TerminalPane key={`terminal:${id}`} terminalId={id} />;
const renderFile = (path: string) => <FilePane key={`file:${path}`} path={path} />;
const renderPage = (route: string) => {
  const declarativeId = route.replace(/^\/?(?:app\/|ext:)/, "").split("/")[0] ?? "";
  const declarativePanel = declarativeId ? getDeclarativePanelDocument(declarativeId) : null;
  return (
    <PluginRouteOutlet
      key={`page:${route}`}
      path={route}
      notFound={
        declarativePanel !== null ? (
          <DeclarativeExtensionPanel record={declarativePanel} threadId={null} />
        ) : (
          <PaneNotice>
            <T>Page not found</T>
          </PaneNotice>
        )
      }
    />
  );
};

/** The area beside the sidebar: the page the address names, until an extension tiles it. */
export function WorkspaceLayoutOutlet({ children }: { readonly children: ReactNode }) {
  const extended = useTokenExtended(Tokens.WorkspaceLayout);
  const composer = useOwnedComposerRef(useComposerHandleContext());
  return (
    <div
      data-workspace-layout={extended ? "" : undefined}
      className={
        extended
          ? "relative flex h-svh min-h-0 min-w-0 flex-1 overflow-hidden md:h-dvh"
          : "contents"
      }
    >
      <StableOutlet
        token={Tokens.WorkspaceLayout}
        render={() => <ComposerHandleContext value={composer}>{children}</ComposerHandleContext>}
        layers={(draw) => <WorkspaceLayoutModel draw={draw} />}
      />
    </div>
  );
}

function WorkspaceLayoutModel({
  draw,
}: {
  readonly draw: (props: WorkspaceLayoutProps) => ReactNode;
}) {
  const threads = useVisibleThreadShells().map(threadSummary);
  const activeThreadId = publicTargetId(useThreadRouteTarget());
  const openThread = useOpenPublicThread();
  return draw({
    threads,
    activeThreadId,
    openThread,
    renderThread,
    renderTerminal,
    renderDiff,
    renderFile,
    renderPage,
  });
}
