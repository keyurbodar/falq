import { useState, type ReactElement } from "react";
import {
  Button,
  definePlugin,
  GlassView,
  Label,
  ModalSheet,
  ScrollView,
  TextField,
  View,
} from "@falq/mobile-preview-shim";
import type { MobileScreenProps } from "@falq/mobile-preview-shim/sdk";

import { CapsuleCard } from "./components/CapsuleCard.tsx";
import { useMemory } from "./hooks/useMemory.ts";
import { PersonalAgentOverlay } from "./overlay.tsx";

export function PersonalAgentHome(props: MobileScreenProps): ReactElement {
  const { sdk, theme } = props;
  const memory = useMemory(sdk);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);

  const handleSave = async () => {
    if (!draftBody.trim()) return;
    await memory.addCapsule(draftTitle || "Quick Capture", draftBody, "mobile");
    sdk.os.haptic("success");
    setDraftTitle("");
    setDraftBody("");
    setComposerOpen(false);
  };

  const handlePinShortcut = async () => {
    await sdk.os.pinShortcut({
      id: "personal-agent-home",
      shortLabel: "Agent",
      longLabel: "Open Personal Agent",
      route: "/mode/personal-agent",
    });
    sdk.os.haptic("medium");
  };

  return (
    <ScrollView
      testID="personal-agent-root"
      layout={{ flex: 1, padding: theme.spacing.lg, gap: theme.spacing.md }}
    >
      <View layout={{ gap: theme.spacing.xs }}>
        <Label fontSize={theme.typography.title} fontWeight="bold">
          Personal Agent
        </Label>
        <Label fontSize={theme.typography.body} color={theme.muted}>
          On-device memory, screen-aware overlay, and quick actions.
        </Label>
      </View>

      <View layout={{ flexDirection: "row", gap: theme.spacing.sm }}>
        <Button
          testID="new-capsule-btn"
          label="New Capsule"
          tone="primary"
          onPress={() => setComposerOpen(true)}
        />
        <Button
          testID="pin-shortcut-btn"
          label="Pin Shortcut"
          tone="secondary"
          onPress={() => {
            void handlePinShortcut();
          }}
        />
      </View>

      {memory.error ? (
        <GlassView cornerRadius={theme.radii.md} layout={{ padding: theme.spacing.md }}>
          <Label color={theme.danger}>{memory.error}</Label>
        </GlassView>
      ) : null}

      <View layout={{ gap: theme.spacing.md }}>
        {memory.capsules.map((capsule) => (
          <CapsuleCard
            key={capsule.id}
            capsule={capsule}
            onTogglePin={(id) => {
              void memory.togglePin(id);
            }}
            onDelete={(id) => {
              void memory.removeCapsule(id);
            }}
          />
        ))}
      </View>

      <ModalSheet
        visible={composerOpen}
        title="New Memory Capsule"
        onClose={() => setComposerOpen(false)}
      >
        <TextField
          testID="capsule-title-input"
          value={draftTitle}
          placeholder="Title (e.g. Flight Confirmation)"
          onChangeText={setDraftTitle}
        />
        <TextField
          testID="capsule-body-input"
          value={draftBody}
          placeholder="What should Personal Agent remember?"
          multiline
          onChangeText={setDraftBody}
        />
        <View layout={{ flexDirection: "row", gap: theme.spacing.sm }}>
          <Button
            testID="capsule-save-btn"
            label="Save"
            tone="primary"
            onPress={() => {
              void handleSave();
            }}
          />
          <Button
            testID="capsule-cancel-btn"
            label="Cancel"
            tone="secondary"
            onPress={() => setComposerOpen(false)}
          />
        </View>
      </ModalSheet>
    </ScrollView>
  );
}

export default definePlugin((sdk) => {
  const disposeMode = sdk.registerMode({
    id: "personal-agent",
    title: "Personal Agent",
    chrome: "full",
    rootScreen: PersonalAgentHome,
  });

  const disposeOverlay = sdk.registerOverlay({
    id: "personal-agent-overlay",
    title: "Personal Agent Overlay",
    component: PersonalAgentOverlay,
  });

  return () => {
    disposeOverlay();
    disposeMode();
  };
});
