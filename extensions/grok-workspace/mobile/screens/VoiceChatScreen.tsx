import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  Button,
  GlassView,
  Label,
  ScrollView,
  TextField,
  View,
} from "@falq/mobile-preview-shim";
import type { MobileScreenProps } from "@falq/mobile-preview-shim/sdk";

import type {
  ResearchSession,
  WorkspaceAskReply,
  WorkspaceListReply,
} from "../../shared/types.ts";

export function VoiceChatScreen(props: MobileScreenProps): ReactElement {
  const { sdk, theme } = props;
  const [session, setSession] = useState<ResearchSession | null>(null);
  const [draft, setDraft] = useState("");
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const reply = await sdk.core.rpc<WorkspaceListReply>("workspace.list");
    if (reply.ok && Array.isArray(reply.sessions)) {
      setSession(reply.sessions[0] ?? null);
    }
  }, [sdk]);

  useEffect(() => {
    void load();
  }, [load]);

  const sendPrompt = async (text: string, mode: "voice" | "deep_research") => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const reply = await sdk.core.rpc<WorkspaceAskReply>("workspace.ask", {
        session_id: session?.id ?? "res-default",
        prompt: trimmed,
        mode,
      });
      if (reply.ok && reply.session) {
        setSession(reply.session);
        sdk.os.haptic("success");
      }
      setDraft("");
    } finally {
      setBusy(false);
    }
  };

  const toggleVoiceMode = () => {
    sdk.os.haptic("medium");
    setListening((prev) => !prev);
  };

  return (
    <ScrollView
      testID="grok-voice-screen"
      layout={{ flex: 1, padding: theme.spacing.lg, gap: theme.spacing.md }}
    >
      <View layout={{ gap: theme.spacing.xs }}>
        <Label fontSize={theme.typography.title} fontWeight="bold">
          Grok Voice & Research
        </Label>
        <Label fontSize={theme.typography.body} color={theme.muted}>
          {listening
            ? "Listening for voice prompt..."
            : (session?.topic ?? "Synced with Grok Workspace server")}
        </Label>
      </View>

      <GlassView
        testID="voice-controls-card"
        cornerRadius={theme.radii.lg}
        layout={{ padding: theme.spacing.lg, gap: theme.spacing.md }}
      >
        <Button
          testID="voice-toggle-btn"
          label={listening ? "Stop Voice Capture" : "Start Voice Mode"}
          tone={listening ? "danger" : "contrast"}
          fullWidth
          onPress={toggleVoiceMode}
        />

        <TextField
          testID="grok-prompt-input"
          value={draft}
          placeholder="Ask Grok anything..."
          onChangeText={setDraft}
        />

        <Button
          testID="grok-send-btn"
          label={busy ? "Synthesizing..." : "Run Deep Research"}
          tone="primary"
          fullWidth
          disabled={busy}
          onPress={() => {
            void sendPrompt(draft, listening ? "voice" : "deep_research");
          }}
        />
      </GlassView>

      <View layout={{ gap: theme.spacing.sm }}>
        {(session?.messages ?? []).map((msg) => (
          <GlassView
            key={msg.id}
            cornerRadius={theme.radii.md}
            layout={{ padding: theme.spacing.md, gap: theme.spacing.xs }}
          >
            <Label fontSize={theme.typography.caption} color={theme.accent} monospace>
              {msg.role.toUpperCase()}
            </Label>
            <Label fontSize={theme.typography.body}>{msg.text}</Label>
          </GlassView>
        ))}
      </View>
    </ScrollView>
  );
}
