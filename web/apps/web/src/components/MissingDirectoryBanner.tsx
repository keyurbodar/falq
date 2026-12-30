import { FolderXIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "./ui/button";
import { Input } from "./ui/input";

export interface DirectoryStatusConnection {
  readonly baseUrl?: string;
  readonly bearerToken?: string | null;
  readonly fetchFn?: typeof fetch;
}

export interface DirectoryStatusResult {
  readonly exists: boolean;
  readonly missing: boolean;
  readonly path: string;
  readonly error?: string;
}

export type MissingDirectoryAction = "recreate" | "relocate";

export interface MissingDirectoryRecoveryResult {
  readonly ok: boolean;
  readonly action: MissingDirectoryAction;
  readonly path: string;
  readonly newPath?: string;
  readonly error?: string;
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

export async function fetchDirectoryStatus(
  path: string,
  connection: DirectoryStatusConnection = {},
): Promise<DirectoryStatusResult> {
  const trimmed = path.trim();
  if (!trimmed) {
    return { exists: true, missing: false, path: "" };
  }
  const fetcher = connection.fetchFn ?? fetch;
  const query = new URLSearchParams({ path: trimmed }).toString();
  const url = `${normalizeBaseUrl(connection.baseUrl)}/api/v1/projects/directory-status?${query}`;
  try {
    const res = await fetcher(url, {
      method: "GET",
      headers: buildHeaders(connection.bearerToken),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        exists: true,
        missing: false,
        path: trimmed,
        error:
          isRecord(parsed) && typeof parsed.message === "string"
            ? parsed.message
            : `Directory status check failed (${res.status})`,
      };
    }
    const missing =
      isRecord(parsed) &&
      (parsed.exists === false || parsed.missing === true);
    const resolvedPath =
      isRecord(parsed) && typeof parsed.path === "string" && parsed.path.trim().length > 0
        ? parsed.path
        : trimmed;
    return {
      exists: !missing,
      missing,
      path: resolvedPath,
    };
  } catch (err) {
    return {
      exists: true,
      missing: false,
      path: trimmed,
      error: err instanceof Error ? err.message : "Directory status request failed",
    };
  }
}

export async function recoverDirectory(input: {
  readonly action: MissingDirectoryAction;
  readonly path: string;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
  readonly newPath?: string;
  readonly connection?: DirectoryStatusConnection;
}): Promise<MissingDirectoryRecoveryResult> {
  const fetcher = input.connection?.fetchFn ?? fetch;
  const url = `${normalizeBaseUrl(input.connection?.baseUrl)}/api/v1/projects/recover-directory`;
  const payload: Record<string, unknown> = {
    action: input.action,
    path: input.path,
  };
  if (input.projectId) payload.project_id = input.projectId;
  if (input.threadId) payload.thread_id = input.threadId;
  if (input.action === "relocate" && input.newPath) {
    payload.new_path = input.newPath;
  }
  try {
    const res = await fetcher(url, {
      method: "POST",
      headers: buildHeaders(input.connection?.bearerToken),
      body: JSON.stringify(payload),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : `Directory recovery failed (${res.status})`;
      return { ok: false, action: input.action, path: input.path, error };
    }
    const newPath =
      isRecord(parsed) && typeof parsed.new_path === "string"
        ? parsed.new_path
        : input.newPath;
    return {
      ok: true,
      action: input.action,
      path: isRecord(parsed) && typeof parsed.path === "string" ? parsed.path : input.path,
      ...(newPath ? { newPath } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      action: input.action,
      path: input.path,
      error: err instanceof Error ? err.message : "Directory recovery request failed",
    };
  }
}

export interface MissingDirectoryBannerProps {
  readonly path: string | null | undefined;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
  readonly connection?: DirectoryStatusConnection;
  /** Optional override for tests or server-pushed state (skips polling when defined). */
  readonly initialMissing?: boolean;
  readonly onRecovered?: (result: MissingDirectoryRecoveryResult) => void;
  readonly onDismiss?: () => void;
}

export function MissingDirectoryBanner({
  path,
  projectId = null,
  threadId = null,
  connection,
  initialMissing,
  onRecovered,
  onDismiss,
}: MissingDirectoryBannerProps) {
  const normalizedPath = path?.trim() ?? "";
  const [checkedPath, setCheckedPath] = useState<string | null>(null);
  const [missing, setMissing] = useState<boolean>(initialMissing ?? false);
  const [dismissed, setDismissed] = useState(false);
  const [busyAction, setBusyAction] = useState<MissingDirectoryAction | null>(null);
  const [showRelocate, setShowRelocate] = useState(false);
  const [newPath, setNewPath] = useState(normalizedPath);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    setDismissed(false);
    setFeedback(null);
    setShowRelocate(false);
    setNewPath(normalizedPath);
    if (!normalizedPath) {
      setMissing(false);
      setCheckedPath(null);
      return;
    }
    if (initialMissing !== undefined) {
      setMissing(initialMissing);
      setCheckedPath(normalizedPath);
      return;
    }
    let cancelled = false;
    void fetchDirectoryStatus(normalizedPath, connection).then((status) => {
      if (cancelled) return;
      setCheckedPath(normalizedPath);
      setMissing(status.missing);
    });
    return () => {
      cancelled = true;
    };
  }, [normalizedPath, initialMissing, connection?.baseUrl, connection?.bearerToken]);

  if (!normalizedPath || dismissed || !missing || checkedPath !== normalizedPath) {
    return null;
  }

  const handleRecreate = async () => {
    setBusyAction("recreate");
    setFeedback(null);
    const result = await recoverDirectory({
      action: "recreate",
      path: normalizedPath,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(connection !== undefined ? { connection } : {}),
    });
    setBusyAction(null);
    if (result.ok) {
      setMissing(false);
      onRecovered?.(result);
    } else {
      setFeedback(result.error ?? "Could not recreate folder.");
    }
  };

  const handleRelocate = async () => {
    const target = newPath.trim();
    if (!target) {
      setFeedback("Enter a new folder path.");
      return;
    }
    setBusyAction("relocate");
    setFeedback(null);
    const result = await recoverDirectory({
      action: "relocate",
      path: normalizedPath,
      newPath: target,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(connection !== undefined ? { connection } : {}),
    });
    setBusyAction(null);
    if (result.ok) {
      setMissing(false);
      setShowRelocate(false);
      onRecovered?.(result);
    } else {
      setFeedback(result.error ?? "Could not relocate folder.");
    }
  };

  return (
    <div
      role="alert"
      data-missing-directory-banner=""
      className="flex flex-col gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2.5 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <FolderXIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0">
            <span className="font-medium">Project folder missing on disk</span>
            <span className="ml-2 break-all text-muted-foreground">
              {feedback ?? `${normalizedPath} no longer exists.`}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void handleRecreate()}
          >
            {busyAction === "recreate" ? "Recreating..." : "Recreate Folder"}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => setShowRelocate((open) => !open)}
          >
            Relocate Folder
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setDismissed(true);
              onDismiss?.();
            }}
          >
            Dismiss
          </Button>
        </div>
      </div>

      {showRelocate ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (busyAction === null) void handleRelocate();
          }}
        >
          <Input
            type="text"
            dir="ltr"
            aria-label="New project folder path"
            placeholder="/path/to/relocated/project"
            value={newPath}
            onChange={(event) => setNewPath(event.target.value)}
            disabled={busyAction !== null}
            className="h-7 min-w-56 flex-1 text-xs"
            spellCheck={false}
          />
          <Button type="submit" size="xs" disabled={busyAction !== null || !newPath.trim()}>
            {busyAction === "relocate" ? "Relocating..." : "Apply"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => {
              setShowRelocate(false);
              setFeedback(null);
            }}
          >
            Cancel
          </Button>
        </form>
      ) : null}
    </div>
  );
}
