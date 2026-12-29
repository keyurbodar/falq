import { definePlugin } from "@falq/mobile-preview-shim";

import { VoiceChatScreen } from "./screens/VoiceChatScreen.tsx";

export default definePlugin((sdk) => {
  const disposeMode = sdk.registerMode({
    id: "grok-workspace",
    title: "Grok Workspace",
    chrome: "full",
    rootScreen: VoiceChatScreen,
  });

  return () => {
    disposeMode();
  };
});
