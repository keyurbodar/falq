import {
  applyExtensionBuildErrorEvent,
  applyRoutineAlertEvent,
  applySystemPressureEvent,
  buildRecoverDirectoryPayload,
  clearMobileAlerts,
  DISK_CRITICAL_AVAIL_BYTES,
  DISK_CRITICAL_USED_PCT,
  DISK_WARN_AVAIL_BYTES,
  DISK_WARN_USED_PCT,
  dismissMobileAlert,
  evaluateDiskSpaceLevel,
  formatMobileBytesCompact,
  getLatestSystemPressure,
  getMobileAlerts,
  type MobileAlertNotice,
  type MobileDirectoryRecoveryAction,
  type MobileDirectoryRecoveryResult,
  type MobileDiskLevel,
  type MobileDiskSpaceStatus,
  type MobileMissingDirectoryStatus,
  type MobileStorageCleanupResult,
  type MobileTerminalAccessInput,
  type MobileTerminalAccessResolution,
  type RecoverDirectoryPayload,
  requestMobileRecoverDirectory as requestRecoverKernel,
  requestMobileStorageCleanup as requestCleanupKernel,
  resolveMobileTerminalAccess,
  subscribeMobileAlerts,
  subscribeSystemPressure,
} from "@falq/client-runtime/plugins";
import { useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import type { MobileServerConnection } from "./mobileExtensions.ts";

export {
  applyExtensionBuildErrorEvent,
  applyRoutineAlertEvent,
  applySystemPressureEvent,
  buildRecoverDirectoryPayload,
  clearMobileAlerts,
  DISK_CRITICAL_AVAIL_BYTES,
  DISK_CRITICAL_USED_PCT,
  DISK_WARN_AVAIL_BYTES,
  DISK_WARN_USED_PCT,
  dismissMobileAlert,
  evaluateDiskSpaceLevel,
  formatMobileBytesCompact,
  getLatestSystemPressure,
  getMobileAlerts,
  type MobileAlertNotice,
  type MobileDirectoryRecoveryAction,
  type MobileDirectoryRecoveryResult,
  type MobileDiskLevel,
  type MobileDiskSpaceStatus,
  type MobileMissingDirectoryStatus,
  type MobileStorageCleanupResult,
  type MobileTerminalAccessInput,
  type MobileTerminalAccessResolution,
  type RecoverDirectoryPayload,
  resolveMobileTerminalAccess,
  subscribeMobileAlerts,
  subscribeSystemPressure,
};

export function requestMobileStorageCleanup(
  connection: MobileServerConnection,
): Promise<MobileStorageCleanupResult> {
  return requestCleanupKernel(connection, platformFetch);
}

export function requestMobileRecoverDirectory(input: {
  readonly connection: MobileServerConnection;
  readonly action: MobileDirectoryRecoveryAction;
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly newPath?: string | null;
}): Promise<MobileDirectoryRecoveryResult> {
  return requestRecoverKernel(input, platformFetch);
}

export interface MobileLowDiskBannerProps {
  readonly status: MobileDiskSpaceStatus;
  readonly connection: MobileServerConnection;
  readonly onDismiss?: () => void;
  readonly onCleanedUp?: (result: MobileStorageCleanupResult) => void;
}

export function MobileLowDiskBanner({
  status,
  connection,
  onDismiss,
  onCleanedUp,
}: MobileLowDiskBannerProps) {
  const theme = useTheme();
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const evaluated = evaluateDiskSpaceLevel(status);
  const level = status.level ?? evaluated.level;
  if (dismissed || (!status.low_disk_space && level === "ok")) return null;
  const accent = level === "critical" ? theme.dangerForeground : theme.warningForeground;

  return (
    <View
      layout={{ padding: 12, gap: 6, borderWidth: 1 }}
      style={{ background: theme.groupedCard, borderColor: accent, cornerRadius: 12 }}
    >
      <Text fontSize={13} fontWeight="semibold" color={accent}>
        {level === "critical" ? "Critical low disk space" : "Low disk space"} ({status.disk_used_pct}% used,{" "}
        {formatMobileBytesCompact(status.disk_avail_bytes)} free)
      </Text>
      {feedback ? <Text fontSize={12} color={theme.muted}>{feedback}</Text> : null}
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          disabled={busy}
          layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
          style={{ background: accent, cornerRadius: 8 }}
          onPress={() => {
            setBusy(true);
            void requestMobileStorageCleanup(connection).then((res) => {
              setBusy(false);
              setFeedback(
                res.ok
                  ? `Reclaimed ${formatMobileBytesCompact(res.reclaimedBytes ?? 0)}`
                  : (res.error ?? "Cleanup failed"),
              );
              onCleanedUp?.(res);
            });
          }}
        >
          <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>
            {busy ? "Cleaning..." : "Clean up storage"}
          </Text>
        </Pressable>
        <Pressable
          layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
          style={{ background: theme.card, cornerRadius: 8 }}
          onPress={() => {
            setDismissed(true);
            onDismiss?.();
          }}
        >
          <Text fontSize={12} color={theme.foreground}>Dismiss</Text>
        </Pressable>
      </View>
    </View>
  );
}

export interface MobileMissingDirectoryBannerProps {
  readonly directory: MobileMissingDirectoryStatus;
  readonly connection: MobileServerConnection;
  readonly onRecovered?: (result: MobileDirectoryRecoveryResult) => void;
  readonly onDismiss?: () => void;
}

export function MobileMissingDirectoryBanner({
  directory,
  connection,
  onRecovered,
  onDismiss,
}: MobileMissingDirectoryBannerProps) {
  const theme = useTheme();
  const [busy, setBusy] = useState<MobileDirectoryRecoveryAction | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const runAction = (action: MobileDirectoryRecoveryAction) => {
    setBusy(action);
    void requestMobileRecoverDirectory({
      connection,
      action,
      path: directory.path,
      threadId: directory.threadId,
      projectId: directory.projectId,
    }).then((res) => {
      setBusy(null);
      setFeedback(res.ok ? `Done (${action})` : (res.error ?? "Recovery failed"));
      onRecovered?.(res);
    });
  };

  return (
    <View
      layout={{ padding: 12, gap: 6, borderWidth: 1 }}
      style={{ background: theme.groupedCard, borderColor: theme.warningForeground, cornerRadius: 12 }}
    >
      <Text fontSize={13} fontWeight="semibold" color={theme.warningForeground}>
        Missing workspace directory: {directory.path}
      </Text>
      {feedback ? <Text fontSize={12} color={theme.muted}>{feedback}</Text> : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {(["recreate", "move_to_scratch", "archive"] as const).map((action) => (
          <Pressable
            key={action}
            disabled={busy !== null}
            layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
            style={{ background: theme.card, cornerRadius: 8 }}
            onPress={() => runAction(action)}
          >
            <Text fontSize={12} color={theme.foreground}>
              {busy === action ? "Working..." : action.replace(/_/g, " ")}
            </Text>
          </Pressable>
        ))}
        {onDismiss ? (
          <Pressable layout={{ paddingHorizontal: 10, paddingVertical: 6 }} onPress={onDismiss}>
            <Text fontSize={12} color={theme.muted}>Dismiss</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export interface MobileOsBannersProps {
  readonly connection: MobileServerConnection | null;
  readonly diskStatus?: MobileDiskSpaceStatus | null;
  readonly missingDirectory?: MobileMissingDirectoryStatus | null;
  readonly onCleanedUp?: (result: MobileStorageCleanupResult) => void;
  readonly onRecovered?: (result: MobileDirectoryRecoveryResult) => void;
}

export function MobileOsBanners({
  connection,
  diskStatus,
  missingDirectory,
  onCleanedUp,
  onRecovered,
}: MobileOsBannersProps) {
  const theme = useTheme();
  const [livePressure, setLivePressure] = useState<MobileDiskSpaceStatus | null>(
    () => getLatestSystemPressure(),
  );
  const [alerts, setAlerts] = useState<readonly MobileAlertNotice[]>(() => getMobileAlerts());

  useEffect(() => subscribeSystemPressure(setLivePressure), []);
  useEffect(() => subscribeMobileAlerts(setAlerts), []);

  const effectiveDisk = diskStatus ?? livePressure;
  if (!effectiveDisk && !missingDirectory && alerts.length === 0) return null;

  return (
    <View layout={{ flexDirection: "column", gap: 8 }}>
      {effectiveDisk && connection ? (
        <MobileLowDiskBanner status={effectiveDisk} connection={connection} onCleanedUp={onCleanedUp} />
      ) : null}
      {missingDirectory && connection ? (
        <MobileMissingDirectoryBanner
          directory={missingDirectory}
          connection={connection}
          onRecovered={onRecovered}
        />
      ) : null}
      {alerts.map((alert) => (
        <View
          key={alert.id}
          layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 10, borderWidth: 1, gap: 8 }}
          style={{
            background: theme.groupedCard,
            borderColor: alert.kind === "extensions_build_error" ? theme.dangerForeground : theme.warningForeground,
            cornerRadius: 10,
          }}
        >
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>{alert.title}</Text>
            <Text fontSize={11} color={theme.muted}>{alert.message}</Text>
          </View>
          <Pressable layout={{ paddingHorizontal: 8, paddingVertical: 4 }} onPress={() => dismissMobileAlert(alert.id)}>
            <Text fontSize={11} color={theme.primaryText}>Dismiss</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}
