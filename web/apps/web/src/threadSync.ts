import type { ThreadSyncPhase } from "@t3tools/client-runtime/state/threads";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

const STALE_THREAD_ERROR_RE =
  /\b404\b|not[\s_-]*found|unknown\s+thread|no\s+such\s+thread|does\s+not\s+exist/i;

function extractErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof record.status === "number") parts.push(String(record.status));
    if (typeof record.statusCode === "number") parts.push(String(record.statusCode));
    if (typeof record.code === "string") parts.push(record.code);
    if (typeof record.message === "string") parts.push(record.message);
    if (typeof record.detail === "string") parts.push(record.detail);
    if (parts.length > 0) return parts.join(" ");
  }
  return "";
}

/**
 * Returns true when a sync/family error indicates the thread no longer exists on the server
 * (for example after a Falq server restarts with a fresh database and returns 404).
 */
export function isStaleThreadError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (record.status === 404 || record.statusCode === 404) return true;
  }
  const text = extractErrorText(error);
  return text.length > 0 && STALE_THREAD_ERROR_RE.test(text);
}

export function threadSyncLabel(
  phase: ThreadSyncPhase,
  resolve: MessageResolver = mSource,
  options?: { readonly staleThread?: boolean },
): string {
  if (phase === "failed" && options?.staleThread) {
    return resolve(msg("This thread is no longer on the server."));
  }
  switch (phase) {
    case "loading":
      return resolve(msg("Loading messages..."));
    case "syncing":
      return resolve(msg("Syncing messages..."));
    case "failed":
      return resolve(msg("Could not sync messages"));
  }
}
