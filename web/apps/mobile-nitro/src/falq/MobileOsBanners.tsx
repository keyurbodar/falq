import { useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import type { MobileServerConnection } from "./mobileExtensions.ts";

export const DISK_WARN_USED_PCT = 85;
export const DISK_CRITICAL_USED_PCT = 93;
export const DISK_WARN_AVAIL_BYTES = 5_368_709_120; // 5 GiB
export const DISK_CRITICAL_AVAIL_BYTES = 1_073_741_824; // 1 GiB

export type MobileDiskLevel = "ok" | "warn" | "critical";

export interface MobileDiskSpaceStatus {
  readonly disk_total_bytes: number;
  readonly disk_avail_bytes: number;
  readonly disk_used_pct: number;
  readonly low_disk_space: boolean;
  readonly disk_mount_path?: string;
  readonly level?: MobileDiskLevel;
}

export interface MobileAlertNotice {
  readonly id: string;
  readonly kind: "routine_alert" | "extensions_build_error";
  readonly title: string;
  readonly message: string;
  readonly createdAtMs: number;
}

let latestMobileSystemPressure: MobileDiskSpaceStatus | null = null;
const mobileSystemPressureListeners = new Set<(status: MobileDiskSpaceStatus) => void>();

let mobileAlerts: readonly MobileAlertNotice[] = [];
const mobileAlertsListeners = new Set<(alerts: readonly MobileAlertNotice[]) => void>();

export function getMobileAlerts(): readonly MobileAlertNotice[] {
  return mobileAlerts;
}

export function subscribeMobileAlerts(
  listener: (alerts: readonly MobileAlertNotice[]) => void,
): () => void {
  mobileAlertsListeners.add(listener);
  return () => {
    mobileAlertsListeners.delete(listener);
  };
}

export function dismissMobileAlert(id: string): void {
  mobileAlerts = mobileAlerts.filter((item) => item.id !== id);
  for (const listener of mobileAlertsListeners) listener(mobileAlerts);
}

export function clearMobileAlerts(): void {
  mobileAlerts = [];
  for (const listener of mobileAlertsListeners) listener(mobileAlerts);
}

function pushMobileAlert(notice: Omit<MobileAlertNotice, "id" | "createdAtMs">): MobileAlertNotice {
  const created: MobileAlertNotice = {
    ...notice,
    id: `${notice.kind}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
    createdAtMs: Date.now(),
  };
  mobileAlerts = [...mobileAlerts.slice(-9), created];
  for (const listener of mobileAlertsListeners) listener(mobileAlerts);
  return created;
}

/** Surfaces a live `/ws` `routine_alert` payload as a mobile alert/toast banner. */
export function applyRoutineAlertEvent(payload: unknown): MobileAlertNotice {
  const rec = isRecord(payload) ? payload : null;
  const title =
    (typeof rec?.title === "string" && rec.title.trim()) ||
    (typeof rec?.routine === "string" && `Routine alert: ${rec.routine.trim()}`) ||
    (typeof rec?.name === "string" && `Routine alert: ${rec.name.trim()}`) ||
    "Routine alert";
  const message =
    (typeof rec?.message === "string" && rec.message.trim()) ||
    (typeof rec?.body === "string" && rec.body.trim()) ||
    (typeof rec?.detail === "string" && rec.detail.trim()) ||
    (typeof payload === "string" && payload.trim()) ||
    "A scheduled routine reported an alert.";
  return pushMobileAlert({ kind: "routine_alert", title, message });
}

/** Surfaces a live `/ws` `extensions_build_error` payload as a mobile alert/toast banner. */
export function applyExtensionBuildErrorEvent(payload: unknown): MobileAlertNotice {
  const rec = isRecord(payload) ? payload : null;
  const extId =
    (typeof rec?.extension_id === "string" && rec.extension_id.trim()) ||
    (typeof rec?.ext_id === "string" && rec.ext_id.trim()) ||
    (typeof rec?.id === "string" && rec.id.trim()) ||
    "";
  const title = extId ? `Extension build error (${extId})` : "Extension build error";
  const message =
    (typeof rec?.error === "string" && rec.error.trim()) ||
    (typeof rec?.message === "string" && rec.message.trim()) ||
    (typeof payload === "string" && payload.trim()) ||
    "An extension failed to build on the Falq server.";
  return pushMobileAlert({ kind: "extensions_build_error", title, message });
}

/** Returns the latest live `system_pressure_updated` status received over `/ws`, if any. */
export function getLatestSystemPressure(): MobileDiskSpaceStatus | null {
  return latestMobileSystemPressure;
}

/** Subscribes to live `/ws` `system_pressure_updated` pushes for `MobileOsBanners`. */
export function subscribeSystemPressure(
  listener: (status: MobileDiskSpaceStatus) => void,
): () => void {
  mobileSystemPressureListeners.add(listener);
  return () => {
    mobileSystemPressureListeners.delete(listener);
  };
}

/** Applies a live `/ws` `system_pressure_updated` payload into mobile banner state immediately. */
export function applySystemPressureEvent(payload: unknown): MobileDiskSpaceStatus | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  const total = typeof rec.disk_total_bytes === "number" ? rec.disk_total_bytes : 0;
  const avail = typeof rec.disk_avail_bytes === "number" ? rec.disk_avail_bytes : 0;
  const usedPct = typeof rec.disk_used_pct === "number" ? rec.disk_used_pct : 0;
  const evaluated = evaluateDiskSpaceLevel({
    disk_total_bytes: total,
    disk_avail_bytes: avail,
    disk_used_pct: usedPct,
  });
  const levelRaw = rec.level;
  const level: MobileDiskLevel =
    levelRaw === "critical" || levelRaw === "warn" || levelRaw === "ok"
      ? levelRaw
      : evaluated.level;
  const lowDiskSpace =
    typeof rec.low_disk_space === "boolean" ? rec.low_disk_space : evaluated.low_disk_space;
  const next: MobileDiskSpaceStatus = {
    disk_total_bytes: total,
    disk_avail_bytes: avail,
    disk_used_pct: usedPct,
    low_disk_space: lowDiskSpace,
    level,
    ...(typeof rec.disk_mount_path === "string" ? { disk_mount_path: rec.disk_mount_path } : {}),
  };
  latestMobileSystemPressure = next;
  for (const listener of mobileSystemPressureListeners) listener(next);
  return next;
}

export interface MobileMissingDirectoryStatus {
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly recoverable?: boolean;
}

export type MobileDirectoryRecoveryAction = "recreate" | "rebind" | "move_to_scratch" | "archive";

export interface RecoverDirectoryPayload {
  readonly action: MobileDirectoryRecoveryAction;
  readonly path: string;
  readonly thread_id?: string;
  readonly project_id?: string;
  readonly new_path?: string;
}

export interface MobileStorageCleanupResult {
  readonly ok: boolean;
  readonly reclaimedBytes?: number;
  readonly error?: string;
}

export interface MobileDirectoryRecoveryResult {
  readonly ok: boolean;
  readonly action: MobileDirectoryRecoveryAction;
  readonly path?: string;
  readonly archived?: boolean;
  readonly error?: string;
}

export interface MobileTerminalAccessInput {
  readonly sessionStateTag: "Initial" | "Waiting" | "Success" | "Failure";
  readonly sessionAuthenticated: boolean;
  readonly sessionGrantsRead: boolean;
  readonly sessionGrantsOperate: boolean;
  readonly connectionPhase: string | null;
  readonly hasPreparedConnection: boolean;
  readonly isFalqTransport: boolean;
  readonly hasBearerAuth: boolean;
}

export interface MobileTerminalAccessResolution {
  readonly checked: boolean;
  readonly failed: boolean;
  readonly isAuthenticated: boolean;
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly shouldAutoRetry: boolean;
  readonly showRetryAction: boolean;
}

export function evaluateDiskSpaceLevel(status: {
  readonly disk_total_bytes: number;
  readonly disk_avail_bytes: number;
  readonly disk_used_pct: number;
}): { readonly level: MobileDiskLevel; readonly low_disk_space: boolean } {
  if (status.disk_total_bytes <= 0) {
    return { level: "ok", low_disk_space: false };
  }
  if (
    status.disk_used_pct >= DISK_CRITICAL_USED_PCT ||
    status.disk_avail_bytes < DISK_CRITICAL_AVAIL_BYTES
  ) {
    return { level: "critical", low_disk_space: true };
  }
  if (
    status.disk_used_pct >= DISK_WARN_USED_PCT ||
    status.disk_avail_bytes < DISK_WARN_AVAIL_BYTES
  ) {
    return { level: "warn", low_disk_space: true };
  }
  return { level: "ok", low_disk_space: false };
}

export function formatMobileBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
  if (bytes >= mib) return `${Math.round(bytes / mib)} MiB`;
  if (bytes >= kib) return `${Math.round(bytes / kib)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function buildRecoverDirectoryPayload(input: {
  readonly action: MobileDirectoryRecoveryAction;
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly newPath?: string | null;
}): RecoverDirectoryPayload {
  const threadId = input.threadId?.trim();
  const projectId = input.projectId?.trim();
  const newPath = input.newPath?.trim();
  return {
    action: input.action,
    path: input.path.trim(),
    ...(threadId ? { thread_id: threadId } : {}),
    ...(projectId ? { project_id: projectId } : {}),
    ...(newPath ? { new_path: newPath } : {}),
  };
}

/**
 * Resolves terminal access on mobile without getting stuck on `"Could not check terminal access"`
 * during transient reconnects or when connected to a verified Falq Bearer session.
 */
export function resolveMobileTerminalAccess(
  input: MobileTerminalAccessInput,
): MobileTerminalAccessResolution {
  const isReconnecting =
    input.connectionPhase === "connecting" || input.connectionPhase === "reconnecting";
  const isConnected = input.connectionPhase === "connected";
  const verifiedFalqBearer =
    input.hasPreparedConnection && (input.hasBearerAuth || input.isFalqTransport) && isConnected;

  // Explicit server session answer always wins when authenticated.
  if (input.sessionStateTag === "Success" && input.sessionAuthenticated) {
    return {
      checked: true,
      failed: false,
      isAuthenticated: true,
      canRead: input.sessionGrantsRead,
      canOperate: input.sessionGrantsOperate,
      shouldAutoRetry: false,
      showRetryAction: !input.sessionGrantsRead && !input.sessionGrantsOperate,
    };
  }

  // Explicit unauthenticated answer from server: do not bypass, offer 1-tap retry.
  if (input.sessionStateTag === "Success" && !input.sessionAuthenticated) {
    return {
      checked: true,
      failed: false,
      isAuthenticated: false,
      canRead: false,
      canOperate: false,
      shouldAutoRetry: false,
      showRetryAction: true,
    };
  }

  // Verified Falq Bearer / Falq transport connection is terminal-capable without blocking on T3's desktop auth probe.
  if (verifiedFalqBearer) {
    return {
      checked: true,
      failed: false,
      isAuthenticated: true,
      canRead: true,
      canOperate: true,
      shouldAutoRetry: false,
      showRetryAction: false,
    };
  }

  // Transient reconnect or initial/waiting state: keep waiting and auto-retry once connection settles.
  if (
    isReconnecting ||
    input.sessionStateTag === "Initial" ||
    input.sessionStateTag === "Waiting"
  ) {
    return {
      checked: false,
      failed: false,
      isAuthenticated: false,
      canRead: false,
      canOperate: false,
      shouldAutoRetry: input.sessionStateTag === "Failure" || isReconnecting,
      showRetryAction: false,
    };
  }

  // Disconnected or failed without verified Falq Bearer session: surface error with 1-tap Retry.
  return {
    checked: true,
    failed: true,
    isAuthenticated: false,
    canRead: false,
    canOperate: false,
    shouldAutoRetry: false,
    showRetryAction: true,
  };
}

function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function authHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const token = bearerToken?.trim();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function requestMobileStorageCleanup(
  connection: MobileServerConnection,
): Promise<MobileStorageCleanupResult> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return { ok: false, error: "Server URL is not configured." };
  const fetcher = connection.fetchFn ?? platformFetch;
  try {
    const res = await fetcher(`${base}/api/v1/storage/cleanup`, {
      method: "POST",
      headers: authHeaders(connection.bearerToken),
      body: JSON.stringify({}),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : `Storage cleanup failed (${res.status})`;
      return { ok: false, error: msg };
    }
    const reclaimed =
      isRecord(parsed) && typeof parsed.reclaimed_bytes === "number"
        ? parsed.reclaimed_bytes
        : undefined;
    return { ok: true, ...(reclaimed !== undefined ? { reclaimedBytes: reclaimed } : {}) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Storage cleanup request failed",
    };
  }
}

export async function requestMobileRecoverDirectory(input: {
  readonly connection: MobileServerConnection;
  readonly action: MobileDirectoryRecoveryAction;
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly newPath?: string | null;
}): Promise<MobileDirectoryRecoveryResult> {
  const base = normalizeBase(input.connection.httpBaseUrl);
  if (!base) return { ok: false, action: input.action, error: "Server URL is not configured." };
  const fetcher = input.connection.fetchFn ?? platformFetch;
  const payload = buildRecoverDirectoryPayload(input);
  try {
    const res = await fetcher(`${base}/api/v1/projects/recover-directory`, {
      method: "POST",
      headers: authHeaders(input.connection.bearerToken),
      body: JSON.stringify(payload),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : `Directory recovery failed (${res.status})`;
      return { ok: false, action: input.action, error: msg };
    }
    return {
      ok: true,
      action: input.action,
      ...(isRecord(parsed) && typeof parsed.path === "string" ? { path: parsed.path } : {}),
      ...(isRecord(parsed) && typeof parsed.archived === "boolean"
        ? { archived: parsed.archived }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      action: input.action,
      error: err instanceof Error ? err.message : "Directory recovery request failed",
    };
  }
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

  if (dismissed || !status.low_disk_space) return null;

  const evalResult = evaluateDiskSpaceLevel(status);
  const isCritical = status.level === "critical" || evalResult.level === "critical";
  const accentColor = isCritical ? theme.danger : theme.warning;
  const pctLabel = `${Math.round(status.disk_used_pct)}% full`;
  const availLabel = `${formatMobileBytesCompact(status.disk_avail_bytes)} remaining`;

  const handleCleanup = async () => {
    setBusy(true);
    setFeedback(null);
    const result = await requestMobileStorageCleanup(connection);
    setBusy(false);
    if (result.ok) {
      setFeedback(
        result.reclaimedBytes && result.reclaimedBytes > 0
          ? `Reclaimed ${formatMobileBytesCompact(result.reclaimedBytes)}.`
          : "Storage cleanup complete.",
      );
      onCleanedUp?.(result);
    } else {
      setFeedback(result.error ?? "Storage cleanup failed.");
    }
  };

  return (
    <View
      layout={{
        padding: 12,
        gap: 8,
        marginHorizontal: 12,
        marginVertical: 6,
        borderWidth: 1,
      }}
      style={{
        background: theme.card,
        cornerRadius: 12,
        borderColor: accentColor,
      }}
    >
      <View layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text fontSize={14} fontWeight="semibold" color={accentColor}>
          {isCritical ? "Critical disk space" : "Low disk space"} ({pctLabel}, {availLabel})
        </Text>
        <Pressable
          onPress={() => {
            setDismissed(true);
            onDismiss?.();
          }}
        >
          <Text fontSize={12} color={theme.muted}>
            Dismiss
          </Text>
        </Pressable>
      </View>
      <Text fontSize={13} color={theme.muted} numberOfLines={0}>
        {feedback ??
          `Free space${status.disk_mount_path ? ` on ${status.disk_mount_path}` : ""} to avoid interrupted turns or WAL write errors.`}
      </Text>
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          disabled={busy}
          onPress={() => void handleCleanup()}
          layout={{ paddingHorizontal: 12, paddingVertical: 6 }}
          style={{
            background: accentColor,
            cornerRadius: 8,
          }}
        >
          <Text fontSize={13} fontWeight="semibold" color={theme.screen}>
            {busy ? "Cleaning..." : "Free Space / Cleanup"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export interface MobileMissingDirectoryBannerProps {
  readonly status: MobileMissingDirectoryStatus;
  readonly connection: MobileServerConnection;
  readonly onRecovered?: (result: MobileDirectoryRecoveryResult) => void;
}

export function MobileMissingDirectoryBanner({
  status,
  connection,
  onRecovered,
}: MobileMissingDirectoryBannerProps) {
  const theme = useTheme();
  const [busyAction, setBusyAction] = useState<MobileDirectoryRecoveryAction | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const runAction = async (action: MobileDirectoryRecoveryAction) => {
    setBusyAction(action);
    setFeedback(null);
    const result = await requestMobileRecoverDirectory({
      connection,
      action,
      path: status.path,
      threadId: status.threadId,
      projectId: status.projectId,
    });
    setBusyAction(null);
    if (result.ok) {
      onRecovered?.(result);
    } else {
      setFeedback(result.error ?? "Directory recovery failed.");
    }
  };

  return (
    <View
      layout={{
        padding: 12,
        gap: 8,
        marginHorizontal: 12,
        marginVertical: 6,
        borderWidth: 1,
      }}
      style={{
        background: theme.card,
        cornerRadius: 12,
        borderColor: theme.warning,
      }}
    >
      <Text fontSize={14} fontWeight="semibold" color={theme.warning}>
        Folder removed on disk
      </Text>
      <Text fontSize={13} color={theme.muted} numberOfLines={0}>
        {feedback ??
          `${status.path} no longer exists. Thread history remains readable—recreate it, move to Scratch, or archive.`}
      </Text>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable
          disabled={busyAction !== null}
          onPress={() => void runAction("recreate")}
          layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
          style={{ background: theme.warning, cornerRadius: 8 }}
        >
          <Text fontSize={13} fontWeight="semibold" color={theme.screen}>
            {busyAction === "recreate" ? "Recreating..." : "Recreate Folder"}
          </Text>
        </Pressable>
        <Pressable
          disabled={busyAction !== null}
          onPress={() => void runAction("move_to_scratch")}
          layout={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1 }}
          style={{
            background: theme.screen,
            cornerRadius: 8,
            borderColor: theme.border,
          }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
            {busyAction === "move_to_scratch" ? "Moving..." : "Move to Scratch"}
          </Text>
        </Pressable>
        {status.threadId ? (
          <Pressable
            disabled={busyAction !== null}
            onPress={() => void runAction("archive")}
            layout={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1 }}
            style={{
              background: theme.screen,
              cornerRadius: 8,
              borderColor: theme.border,
            }}
          >
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {busyAction === "archive" ? "Archiving..." : "Archive Thread"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export interface MobileOsBannersProps {
  readonly connection?: MobileServerConnection | null;
  readonly missingDirectory?: MobileMissingDirectoryStatus | null;
  readonly onDirectoryRecovered?: (result: MobileDirectoryRecoveryResult) => void;
}

/**
 * Unified OS & server health banner stack for HomeScreen:
 * renders live `system_pressure_updated` low-disk warnings, missing-directory recovery banners,
 * and live `routine_alert` / `extensions_build_error` toasts.
 */
export function MobileOsBanners({
  connection,
  missingDirectory,
  onDirectoryRecovered,
}: MobileOsBannersProps) {
  const theme = useTheme();
  const [pressure, setPressure] = useState<MobileDiskSpaceStatus | null>(() =>
    getLatestSystemPressure(),
  );
  const [alerts, setAlerts] = useState<readonly MobileAlertNotice[]>(() => getMobileAlerts());
  const activeConnection = connection ?? null;

  useEffect(() => {
    setPressure(getLatestSystemPressure());
    const unsubPressure = subscribeSystemPressure(setPressure);
    setAlerts(getMobileAlerts());
    const unsubAlerts = subscribeMobileAlerts(setAlerts);
    return () => {
      unsubPressure();
      unsubAlerts();
    };
  }, []);

  const showDisk = pressure !== null && pressure.low_disk_space && activeConnection !== null;
  const showMissing = missingDirectory != null && activeConnection !== null;
  if (!showDisk && !showMissing && alerts.length === 0) return null;

  return (
    <View layout={{ flexDirection: "column", gap: 4 }}>
      {showDisk && pressure && activeConnection ? (
        <MobileLowDiskBanner status={pressure} connection={activeConnection} />
      ) : null}
      {showMissing && missingDirectory && activeConnection ? (
        <MobileMissingDirectoryBanner
          status={missingDirectory}
          connection={activeConnection}
          {...(onDirectoryRecovered ? { onRecovered: onDirectoryRecovered } : {})}
        />
      ) : null}
      {alerts.map((alert) => {
        const accent =
          alert.kind === "extensions_build_error" ? theme.danger : theme.warning;
        return (
          <View
            key={alert.id}
            layout={{
              padding: 10,
              gap: 4,
              marginHorizontal: 12,
              marginVertical: 4,
              borderWidth: 1,
            }}
            style={{
              background: theme.card,
              cornerRadius: 12,
              borderColor: accent,
            }}
          >
            <View
              layout={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Text fontSize={13} fontWeight="semibold" color={accent} layout={{ flex: 1 }}>
                {alert.title}
              </Text>
              <Pressable onPress={() => dismissMobileAlert(alert.id)}>
                <Text fontSize={12} color={theme.muted}>
                  Dismiss
                </Text>
              </Pressable>
            </View>
            <Text fontSize={12} color={theme.muted} numberOfLines={3}>
              {alert.message}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
