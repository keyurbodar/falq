import { useCallback, useEffect, useState, type ReactElement } from "react";
import { definePlugin, type FalqPluginSdk } from "@falq/sdk";

import type {
  ResearchSession,
  WorkspaceAskReply,
  WorkspaceListReply,
  WorkspaceMode,
} from "../shared/types.ts";
import { ResearchPane } from "./components/ResearchPane.tsx";

function GrokWorkspaceWebApp(props: { readonly sdk: FalqPluginSdk }): ReactElement {
  const { sdk } = props;
  const [sessions, setSessions] = useState<readonly ResearchSession[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const reply = await sdk.rpc<WorkspaceListReply>("workspace.list");
    if (reply.ok && Array.isArray(reply.sessions)) {
      setSessions(reply.sessions);
    }
  }, [sdk]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSubmit = useCallback(
    async (prompt: string, mode: WorkspaceMode) => {
      setBusy(true);
      try {
        const activeId = sessions[0]?.id ?? "res-default";
        const reply = await sdk.rpc<WorkspaceAskReply>("workspace.ask", {
          session_id: activeId,
          prompt,
          mode,
        });
        if (reply.ok && Array.isArray(reply.sessions)) {
          setSessions(reply.sessions);
        }
      } finally {
        setBusy(false);
      }
    },
    [sdk, sessions],
  );

  return (
    <ResearchPane
      session={sessions[0] ?? null}
      busy={busy}
      onSubmitPrompt={handleSubmit}
    />
  );
}

export default definePlugin((sdk) => {
  const disposeApp = sdk.registerApp(
    "/app/grok-workspace",
    () => <GrokWorkspaceWebApp sdk={sdk} />,
    { chrome: "full", title: "Grok Workspace" },
  );

  return () => {
    disposeApp();
  };
});
