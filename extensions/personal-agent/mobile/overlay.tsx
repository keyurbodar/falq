import { useState, type ReactElement } from "react";
import { Button, GlassView, Label, TextField, View } from "@falq/mobile-preview-shim";
import type { MobilePluginSdk, Theme } from "@falq/mobile-preview-shim/sdk";

export interface PersonalAgentOverlayProps {
  readonly sdk: MobilePluginSdk;
  readonly theme: Theme;
  readonly dismiss: () => void;
}

export function PersonalAgentOverlay(props: PersonalAgentOverlayProps): ReactElement {
  const { sdk, theme, dismiss } = props;
  const [quickPrompt, setQuickPrompt] = useState("");
  const [status, setStatus] = useState<string>("Ready to capture screen or save note");

  const handleCaptureAndAsk = async () => {
    setStatus("Inspecting active screen...");
    try {
      const snap = await sdk.os.captureScreen({ includeScreenshot: false });
      const summary = quickPrompt.trim() || `Captured ${snap.packageName} (${snap.nodes.length} nodes)`;
      await sdk.core.rpc("memory.add", {
        title: `Screen: ${snap.packageName}`,
        summary,
        tag: "overlay",
      });
      sdk.os.haptic("success");
      setQuickPrompt("");
      setStatus("Saved to Personal Agent memory");
    } catch (err: unknown) {
      setStatus(err instanceof Error ? err.message : "Screen capture unavailable");
    }
  };

  return (
    <GlassView
      testID="personal-agent-overlay"
      cornerRadius={theme.radii.lg}
      layout={{ padding: theme.spacing.lg, gap: theme.spacing.md }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme.spacing.sm,
        }}
      >
        <Label fontSize={theme.typography.subhead} fontWeight="bold">
          Personal Agent Overlay
        </Label>
        <Button testID="overlay-close" label="Close" tone="text" onPress={dismiss} />
      </View>

      <Label fontSize={theme.typography.caption} color={theme.muted}>
        {status}
      </Label>

      <TextField
        testID="overlay-input"
        value={quickPrompt}
        placeholder="Ask about this screen..."
        onChangeText={setQuickPrompt}
      />

      <Button
        testID="overlay-capture-btn"
        label="Capture & Remember"
        tone="primary"
        fullWidth
        onPress={() => {
          void handleCaptureAndAsk();
        }}
      />
    </GlassView>
  );
}
