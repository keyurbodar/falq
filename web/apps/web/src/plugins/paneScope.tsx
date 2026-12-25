import {
  createContext,
  type ReactNode,
  use,
  useId,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";

import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";

import { publicTargetId } from "./hostModels";

export interface ThreadPaneScopeValue {
  readonly threadId: string;
  /** Unique per mounted pane, so two panes on one thread keep separate scroll positions. */
  readonly paneId: string;
}

/** Null outside a pane, where the route's thread is the current one. */
export const ThreadPaneScopeContext = createContext<ThreadPaneScopeValue | null>(null);

/**
 * Gives everything below it its own current thread. The host wraps each `renderThread(id)` and
 * `renderDiff(id)` in one, so tiled panes never read the route's thread.
 */
export function ThreadPaneScope({
  threadId,
  children,
}: {
  readonly threadId: string;
  readonly children?: ReactNode;
}) {
  const paneId = useId();
  const scope = useMemo(() => ({ threadId, paneId }), [threadId, paneId]);
  return <ThreadPaneScopeContext value={scope}>{children}</ThreadPaneScopeContext>;
}

export function usePaneScope(): ThreadPaneScopeValue | null {
  return use(ThreadPaneScopeContext);
}

/** The pane's thread, or `routeThreadId` outside a pane. */
export function usePaneThreadId(routeThreadId: string | null = null): string | null {
  return usePaneScope()?.threadId ?? routeThreadId;
}

export interface PaneRenderers {
  readonly renderThread: (threadId: string) => ReactNode;
  readonly renderDiff: (threadId: string) => ReactNode;
}

/** Wraps the host's own thread and diff views for `Tokens.WorkspaceLayout`. */
export function createPaneRenderers(views: PaneRenderers): PaneRenderers {
  // Keyed by thread: pointing a pane at another thread must not carry over its draft or scroll.
  return {
    renderThread: (threadId) => (
      <ThreadPaneScope key={`thread:${threadId}`} threadId={threadId}>
        {views.renderThread(threadId)}
      </ThreadPaneScope>
    ),
    renderDiff: (threadId) => (
      <ThreadPaneScope key={`diff:${threadId}`} threadId={threadId}>
        {views.renderDiff(threadId)}
      </ThreadPaneScope>
    ),
  };
}

// One pane at a time has the keyboard: thread shortcuts, pastes and menu actions go to the pane
// used last. Until one is used, that is the pane of the thread in the address.

interface PaneRecord {
  readonly id: string;
  readonly threadId: string;
  readonly followsRoute: boolean;
}

let panes: readonly PaneRecord[] = [];
let usedPane: string | null = null;
const paneListeners = new Set<() => void>();

function notifyPanes(): void {
  for (const listener of Array.from(paneListeners)) listener();
}

function subscribePanes(listener: () => void): () => void {
  paneListeners.add(listener);
  return () => void paneListeners.delete(listener);
}

function frontPane(): PaneRecord | null {
  const used = panes.find(({ id }) => id === usedPane);
  return used ?? panes.find(({ followsRoute }) => followsRoute) ?? panes[0] ?? null;
}

export function markPaneUsed(id: string): void {
  if (usedPane === id) return;
  usedPane = id;
  notifyPanes();
}

/** Lists a mounted chat pane, and says whether it is the one in front. */
export function useRegisterPane(id: string, threadId: string, followsRoute: boolean): boolean {
  useLayoutEffect(() => {
    const pane: PaneRecord = { id, threadId, followsRoute };
    panes = [...panes, pane];
    notifyPanes();
    return () => {
      panes = panes.filter((other) => other !== pane);
      notifyPanes();
    };
  }, [id, threadId, followsRoute]);
  return useSyncExternalStore(subscribePanes, () => frontPane()?.id) === id;
}

/** The thread the user works in: the front pane's while the workspace is tiled, else the route's. */
export function useActiveThreadId(): string | null {
  const routeThreadId = publicTargetId(useThreadRouteTarget());
  const paneThreadId = useSyncExternalStore(subscribePanes, () => frontPane()?.threadId ?? null);
  return paneThreadId ?? routeThreadId;
}
