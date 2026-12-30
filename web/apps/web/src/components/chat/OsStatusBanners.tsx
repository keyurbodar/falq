import { FolderXIcon, HardDriveIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export type DiskPressureLevel = "ok" | "warn" | "critical";

export interface DiskSpaceStatus {
  readonly disk_total_bytes: number;
  readonly disk_avail_bytes: number;
  readonly disk_used_pct: number;
  readonly low_disk_space: boolean;
  readonly disk_mount_path?: string;
  readonly level?: DiskPressureLevel;
}

export interface MissingDirectoryStatus {
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly recoverable?: boolean;
}

export type DirectoryRecoveryAction = "recreate" | "rebind" | "move_to_scratch" | "archive";

export interface OsApiConnection {
  readonly baseUrl?: string;
  readonly bearerToken?: string | null;
  readonly fetchFn?: typeof fetch;
}

export interface StorageCleanupResult {
  readonly ok: boolean;
  readonly reclaimedBytes?: number;
  readonly error?: string;
}

export interface DirectoryRecoveryResult {
  readonly ok: boolean;
  readonly action: DirectoryRecoveryAction;
  readonly path?: string;
  readonly archived?: boolean;
  readonly error?: string;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
  if (bytes >= mib) return `${Math.round(bytes / mib)} MiB`;
  if (bytes >= kib) return `${Math.round(bytes / kib)} KiB`;
  return `${Math.round(bytes)} B`;
}

function normalizeBaseUrl(baseUrl?: string): string {
  if (!baseUrl) return "";
  return baseUrl.trim().replace(/\/+$/, "");
}

function buildHeaders(bearerToken?: string | null): Record<string, string> {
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

export async function requestStorageCleanup(
  connection: OsApiConnection = {},
): Promise<StorageCleanupResult> {
  const fetcher = connection.fetchFn ?? fetch;
  const url = `${normalizeBaseUrl(connection.baseUrl)}/api/v1/storage/cleanup`;
  try {
    const res = await fetcher(url, {
      method: "POST",
      headers: buildHeaders(connection.bearerToken),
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
        : isRecord(parsed) && typeof parsed.wal_reclaimed_bytes === "number"
          ? parsed.wal_reclaimed_bytes
          : undefined;
    return {
      ok: true,
      ...(reclaimed !== undefined ? { reclaimedBytes: reclaimed } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Storage cleanup request failed",
    };
  }
}

export async function requestRecoverDirectory(input: {
  readonly action: DirectoryRecoveryAction;
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly newPath?: string;
  readonly connection?: OsApiConnection;
}): Promise<DirectoryRecoveryResult> {
  const fetcher = input.connection?.fetchFn ?? fetch;
  const url = `${normalizeBaseUrl(input.connection?.baseUrl)}/api/v1/projects/recover-directory`;
  try {
    const res = await fetcher(url, {
      method: "POST",
      headers: buildHeaders(input.connection?.bearerToken),
      body: JSON.stringify({
        action: input.action,
        path: input.path,
        ...(input.threadId ? { thread_id: input.threadId } : {}),
        ...(input.projectId ? { project_id: input.projectId } : {}),
        ...(input.newPath ? { new_path: input.newPath } : {}),
      }),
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

export interface LowDiskSpaceBannerProps {
  readonly status: DiskSpaceStatus;
  readonly connection?: OsApiConnection;
  readonly detached?: boolean;
  readonly onDismiss?: () => void;
  readonly onCleanedUp?: (result: StorageCleanupResult) => void;
}

export function LowDiskSpaceBanner({
  status,
  connection,
  detached = false,
  onDismiss,
  onCleanedUp,
}: LowDiskSpaceBannerProps) {
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  if (dismissed || !status.low_disk_space) return null;

  const isCritical =
    status.level === "critical" ||
    status.disk_used_pct >= 93 ||
    status.disk_avail_bytes < 1_073_741_824;
  const pctLabel = `${Math.round(status.disk_used_pct)}% full`;
  const availLabel = `${formatBytesCompact(status.disk_avail_bytes)} remaining`;
  const mountSuffix = status.disk_mount_path ? ` on ${status.disk_mount_path}` : "";

  const handleCleanup = async () => {
    setBusy(true);
    setFeedback(null);
    const result = await requestStorageCleanup(connection);
    setBusy(false);
    if (result.ok) {
      setFeedback(
        result.reclaimedBytes && result.reclaimedBytes > 0
          ? `Reclaimed ${formatBytesCompact(result.reclaimedBytes)}.`
          : "Storage cleanup complete.",
      );
      onCleanedUp?.(result);
    } else {
      setFeedback(result.error ?? "Could not clean up storage.");
    }
  };

  return (
    <ComposerBanner.Root
      role="alert"
      variant={isCritical ? "error" : "warning"}
      detached={detached}
      density="comfortable"
    >
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon>
          <HardDriveIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="items-baseline">
          <span className="font-medium">
            {isCritical ? "Critical disk space" : "Low disk space"} ({pctLabel}, {availLabel})
          </span>
          <span className="text-muted-foreground">
            {feedback ?? `Free space${mountSuffix} to avoid interrupted turns or WAL write errors.`}
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => void handleCleanup()}>
            {busy ? "Cleaning..." : "Free Space / Cleanup"}
          </Button>
          <ComposerBanner.Dismiss
            aria-label="Dismiss disk space warning"
            onClick={() => {
              setDismissed(true);
              onDismiss?.();
            }}
          />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

export interface MissingDirectoryBannerProps {
  readonly status: MissingDirectoryStatus;
  readonly connection?: OsApiConnection;
  readonly detached?: boolean;
  readonly onRecovered?: (result: DirectoryRecoveryResult) => void;
}

export function MissingDirectoryBanner({
  status,
  connection,
  detached = false,
  onRecovered,
}: MissingDirectoryBannerProps) {
  const [busyAction, setBusyAction] = useState<DirectoryRecoveryAction | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const runAction = async (action: DirectoryRecoveryAction) => {
    setBusyAction(action);
    setFeedback(null);
    const result = await requestRecoverDirectory({
      action,
      path: status.path,
      ...(status.threadId !== undefined ? { threadId: status.threadId } : {}),
      ...(status.projectId !== undefined ? { projectId: status.projectId } : {}),
      ...(connection !== undefined ? { connection } : {}),
    });
    setBusyAction(null);
    if (result.ok) {
      onRecovered?.(result);
    } else {
      setFeedback(result.error ?? "Recovery failed.");
    }
  };

  return (
    <ComposerBanner.Root
      role="alert"
      variant="warning"
      detached={detached}
      density="comfortable"
    >
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon>
          <FolderXIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="items-baseline">
          <span className="font-medium">Folder removed on disk</span>
          <span className="text-muted-foreground">
            {feedback ??
              `${status.path} no longer exists. Thread history remains readable—recreate it, move to Scratch, or archive.`}
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button
            size="xs"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => void runAction("recreate")}
          >
            {busyAction === "recreate" ? "Recreating..." : "Recreate Folder"}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => void runAction("move_to_scratch")}
          >
            {busyAction === "move_to_scratch" ? "Moving..." : "Move to Scratch"}
          </Button>
          {status.threadId ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busyAction !== null}
              onClick={() => void runAction("archive")}
            >
              {busyAction === "archive" ? "Archiving..." : "Archive Thread"}
            </Button>
          ) : null}
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

export function buildLowDiskBannerItem(input: {
  readonly status: DiskSpaceStatus;
  readonly busy: boolean;
  readonly feedback: string | null;
  readonly onCleanup: () => void;
  readonly onDismiss: () => void;
}): ComposerBannerStackItem {
  const { status, busy, feedback, onCleanup, onDismiss } = input;
  const isCritical =
    status.level === "critical" ||
    status.disk_used_pct >= 93 ||
    status.disk_avail_bytes < 1_073_741_824;
  const pctLabel = `${Math.round(status.disk_used_pct)}% full`;
  const availLabel = `${formatBytesCompact(status.disk_avail_bytes)} remaining`;
  const mountSuffix = status.disk_mount_path ? ` on ${status.disk_mount_path}` : "";

  return {
    id: `os-low-disk:${status.disk_mount_path ?? "root"}`,
    variant: isCritical ? "error" : "warning",
    group: "environment",
    icon: <HardDriveIcon />,
    title: `${isCritical ? "Critical disk space" : "Low disk space"} (${pctLabel}, ${availLabel})`,
    description:
      feedback ?? `Free space${mountSuffix} to avoid interrupted turns or WAL write errors.`,
    actions: (
      <Button size="xs" variant="ghost" disabled={busy} onClick={onCleanup}>
        {busy ? "Cleaning..." : "Free Space / Cleanup"}
      </Button>
    ),
    dismissLabel: "Dismiss disk space warning",
    onDismiss,
  };
}

export function buildMissingDirectoryBannerItem(input: {
  readonly status: MissingDirectoryStatus;
  readonly busyAction: DirectoryRecoveryAction | null;
  readonly feedback: string | null;
  readonly onAction: (action: DirectoryRecoveryAction) => void;
}): ComposerBannerStackItem {
  const { status, busyAction, feedback, onAction } = input;
  const actions: ReactNode = (
    <>
      <Button
        size="xs"
        variant="ghost"
        disabled={busyAction !== null}
        onClick={() => onAction("recreate")}
      >
        {busyAction === "recreate" ? "Recreating..." : "Recreate Folder"}
      </Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={busyAction !== null}
        onClick={() => onAction("move_to_scratch")}
      >
        {busyAction === "move_to_scratch" ? "Moving..." : "Move to Scratch"}
      </Button>
      {status.threadId ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={busyAction !== null}
          onClick={() => onAction("archive")}
        >
          {busyAction === "archive" ? "Archiving..." : "Archive Thread"}
        </Button>
      ) : null}
    </>
  );

  return {
    id: `os-missing-directory:${status.path}`,
    variant: "warning",
    group: "environment",
    icon: <FolderXIcon />,
    title: "Folder removed on disk",
    description:
      feedback ??
      `${status.path} no longer exists. History remains readable—recreate it, move to Scratch, or archive.`,
    actions,
  };
}
