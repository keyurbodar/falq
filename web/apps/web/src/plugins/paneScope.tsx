import {
  getFrontPane,
  markPaneUsed,
  registerPaneRecord,
  subscribePanes,
} from "@falq/client-runtime/plugins";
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

export { markPaneUsed };

export interface ThreadPaneScopeValue {
  readonly threadId: string;
  readonly paneId: string;
}

export const ThreadPaneScopeContext = createContext<ThreadPaneScopeValue | null>(null);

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

export function usePaneThreadId(routeThreadId: string | null = null): string | null {
  return usePaneScope()?.threadId ?? routeThreadId;
}

export interface PaneRenderers {
  readonly renderThread: (threadId: string) => ReactNode;
  readonly renderDiff: (threadId: string) => ReactNode;
}

export function createPaneRenderers(views: PaneRenderers): PaneRenderers {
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

export function useRegisterPane(id: string, threadId: string, followsRoute: boolean): boolean {
  useLayoutEffect(
    () => registerPaneRecord({ id, threadId, followsRoute }),
    [id, threadId, followsRoute],
  );
  return useSyncExternalStore(subscribePanes, () => getFrontPane()?.id) === id;
}

export function useActiveThreadId(): string | null {
  const routeThreadId = publicTargetId(useThreadRouteTarget());
  const paneThreadId = useSyncExternalStore(subscribePanes, () => getFrontPane()?.threadId ?? null);
  return paneThreadId ?? routeThreadId;
}
