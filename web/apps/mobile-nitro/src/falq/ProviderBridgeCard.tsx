import { Text, View } from "nitro-ui-renderer";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";

export interface ProviderBridgePresentation {
  readonly label: string;
  readonly icon_glyph?: string;
  readonly tint?: string;
  readonly detail?: string;
}

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined);

export function parseProviderBridgePresentation(raw: unknown): ProviderBridgePresentation | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const label = optStr(r.label);
  return label ? { label, icon_glyph: optStr(r.icon_glyph), tint: optStr(r.tint), detail: optStr(r.detail) } : null;
}

export interface ProviderBridgeCardProps {
  readonly presentation: ProviderBridgePresentation;
  readonly status?: "pending" | "approved" | "denied" | "info";
  readonly onApprove?: () => void;
  readonly onDeny?: () => void;
  readonly onPress?: () => void;
}

export function ProviderBridgeCard({ presentation, status = "info", onApprove, onDeny, onPress }: ProviderBridgeCardProps) {
  const theme = useTheme();
  const accent = presentation.tint ?? theme.accent;
  const statusColor = status === "approved" ? theme.successForeground : status === "denied" ? theme.dangerForeground : status === "pending" ? theme.warningForeground : accent;
  const content = (
    <View layout={{ padding: 12, gap: 6, borderWidth: 1 }} style={{ background: theme.groupedCard, borderColor: status === "pending" ? statusColor : theme.border, cornerRadius: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {presentation.icon_glyph ? <Text fontSize={16} color={accent}>{presentation.icon_glyph}</Text> : null}
        <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>{presentation.label}</Text>
      </View>
      {presentation.detail ? <Text fontSize={12} color={theme.muted}>{presentation.detail}</Text> : null}
      {(onApprove || onDeny) && status === "pending" ? (
        <View layout={{ flexDirection: "row", gap: 8, marginTop: 4 }}>
          {onApprove ? <Pressable onPress={onApprove} layout={{ paddingHorizontal: 12, paddingVertical: 6 }} style={{ background: accent, cornerRadius: 8 }}><Text fontSize={12} fontWeight="semibold" color="#ffffff">Approve</Text></Pressable> : null}
          {onDeny ? <Pressable onPress={onDeny} layout={{ paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }}><Text fontSize={12} color={theme.foreground}>Deny</Text></Pressable> : null}
        </View>
      ) : null}
    </View>
  );
  return onPress ? <Pressable onPress={onPress}>{content}</Pressable> : content;
}
