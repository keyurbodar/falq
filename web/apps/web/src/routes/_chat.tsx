import { Outlet, createFileRoute } from "@tanstack/react-router";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { CommandScope } from "../plugins/keybindings";
import { WorkspaceLayoutOutlet } from "../plugins/workspacePanes";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const target = useThreadRouteTarget();
  return (
    <CommandScope view="chat">
      {target?.kind === "server" ? <ThreadLinkPrompt threadRef={target.threadRef} /> : null}
      <WorkspaceLayoutOutlet>
        {target ? <ThreadRouteView target={target} /> : <Outlet />}
      </WorkspaceLayoutOutlet>
      <GlobalVoiceInputIndicator />
    </CommandScope>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw new Error("This browser is not signed in to the server.");
    }
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ params }) => retainThreadFindForRouteMatch(params),
  onStay: ({ params }) => retainThreadFindForRouteMatch(params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage: false,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
