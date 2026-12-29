import type { ReactElement } from "react";
import { Button, GlassView, Label, useTheme, View } from "@falq/mobile-preview-shim";

import type { MemoryCapsule } from "../hooks/useMemory.ts";

export interface CapsuleCardProps {
  readonly capsule: MemoryCapsule;
  readonly onTogglePin: (id: string) => void;
  readonly onDelete: (id: string) => void;
}

export function CapsuleCard(props: CapsuleCardProps): ReactElement {
  const theme = useTheme();
  const { capsule } = props;

  return (
    <GlassView
      testID={`capsule-${capsule.id}`}
      cornerRadius={theme.radii.lg}
      layout={{ padding: theme.spacing.lg, gap: theme.spacing.sm }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme.spacing.sm,
        }}
      >
        <Label fontSize={theme.typography.subhead} fontWeight="semibold" layout={{ flex: 1 }}>
          {capsule.title}
        </Label>
        <Label fontSize={theme.typography.caption} color={theme.accent} monospace>
          #{capsule.tag}
        </Label>
      </View>

      <Label fontSize={theme.typography.body} color={theme.muted}>
        {capsule.summary}
      </Label>

      <View layout={{ flexDirection: "row", gap: theme.spacing.sm, marginTop: theme.spacing.xs }}>
        <Button
          testID={`pin-${capsule.id}`}
          label={capsule.pinned ? "Pinned" : "Pin"}
          tone={capsule.pinned ? "primary" : "secondary"}
          onPress={() => props.onTogglePin(capsule.id)}
        />
        <Button
          testID={`delete-${capsule.id}`}
          label="Dismiss"
          tone="danger"
          onPress={() => props.onDelete(capsule.id)}
        />
      </View>
    </GlassView>
  );
}
