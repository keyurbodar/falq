import { createContext, type ReactNode, use, useId, useMemo } from "react";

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
