import { Text, View } from "nitro-ui-renderer";

import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";

export interface ProviderBridgePresentation {
  readonly label: string;
  readonly icon_glyph?: string;
  readonly tint?: string;
  readonly detail?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses a declarative `ProviderBridge` presentation payload without executing any plugin JS.
 */
export function parseProviderBridgePresentation(
  raw: unknown,
): ProviderBridgePresentation | null {
  if (!isRecord(raw)) return null;
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (label.length === 0) return null;
  const icon_glyph =
    typeof raw.icon_glyph === "string" && raw.icon_glyph.trim().length > 0
      ? raw.icon_glyph.trim()
      : undefined;
  const tint =
    typeof raw.tint === "string" && raw.tint.trim().length > 0 ? raw.tint.trim() : undefined;
  const detail =
    typeof raw.detail === "string" && raw.detail.trim().length > 0
      ? raw.detail.trim()
      : undefined;
  return { label, icon_glyph, tint, detail };
}

export interface ProviderBridgeCardProps {
  readonly presentation: ProviderBridgePresentation;
  readonly status?: "pending" | "approved" | "denied" | "info";
  readonly onApprove?: () => void;
  readonly onDeny?: () => void;
  readonly onPress?: () => void;
}

/**
 * Native Android card renderer for declarative `ProviderBridge` items and approvals.
 * Zero plugin JavaScript is evaluated on-device.
 */
export function ProviderBridgeCard({
  presentation,
  status = "info",
  onApprove,
  onDeny,
  onPress,
}: ProviderBridgeCardProps) {
  const theme = useTheme();
  const accent = presentation.tint ?? theme.accent;
  const statusColor =
    status === "approved"
      ? theme.successForeground
      : status === "denied"
        ? theme.dangerForeground
        : status === "pending"
          ? theme.warningForeground
          : accent;

  const content = (
    <View
      layout={{ padding: 12, gap: 6, borderWidth: 1 }}
      style={{
        background: theme.groupedCard,
        borderColor: status === "pending" ? statusColor : theme.border,
        cornerRadius: 12,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {presentation.icon_glyph ? (
          <Text fontSize={16} color={accent}>
            {presentation.icon_glyph}
          </Text>
        ) : null}
        <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
          {presentation.label}
        </Text>
      </View>
      {presentation.detail ? (
        <Text fontSize={12} color={theme.muted}>
          {presentation.detail}
        </Text>
      ) : null}
      {(onApprove || onDeny) && status === "pending" ? (
        <View layout={{ flexDirection: "row", gap: 8, marginTop: 4 }}>
          {onApprove ? (
            <Pressable
              onPress={onApprove}
              layout={{ paddingHorizontal: 12, paddingVertical: 6 }}
              style={{ background: accent, cornerRadius: 8 }}
            >
              <Text fontSize={12} fontWeight="semibold" color="#ffffff">
                Approve
              </Text>
            </Pressable>
          ) : null}
          {onDeny ? (
            <Pressable
              onPress={onDeny}
              layout={{ paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1 }}
              style={{ borderColor: theme.border, cornerRadius: 8 }}
            >
              <Text fontSize={12} color={theme.foreground}>
                Deny
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  if (onPress) {
    return <Pressable onPress={onPress}>{content}</Pressable>;
  }
  return content;
}
