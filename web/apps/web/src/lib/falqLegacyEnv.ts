import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const LEGACY_FALQ_PREFIX = "falq-";
const FALQ_SETTINGS_PREFIX = "falq.settings.";
const MIGRATION_MARKER_PREFIX = "falq:migrated-env:";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Known web UI localStorage keys that persist scoped environmentId references in JSON. */
export const FALQ_MIGRATABLE_UI_STORAGE_KEYS = [
  "t3code:ui-state:v1",
  "t3code:composer-drafts:v1",
  "t3code:terminal-state:v1",
  "t3code:right-panel-state:v2",
  "t3code:diff-panel-state:v1",
  "t3code:closed-views:v2",
  "t3code:worktree-repository-choices:v1",
  "t3code:thread-triage-outbox",
  "t3code:browser-history:v1",
] as const;

export type FalqLegacyStorageLike = Pick<Storage, "getItem" | "setItem">;

/**
 * Computes the legacy slug environment ID (`falq-<host>`) that older Falq builds
 * derived from `httpBaseUrl` before the server reported a persistent UUID `environment_id`.
 */
export function legacyFalqSlugOf(httpBaseUrl: string): EnvironmentId {
  const host = new URL(httpBaseUrl).host.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return EnvironmentId.make(`${LEGACY_FALQ_PREFIX}${host.replace(/^-+|-+$/g, "")}`);
}

export function tryLegacyFalqSlugOf(httpBaseUrl: string): EnvironmentId | null {
  try {
    return legacyFalqSlugOf(httpBaseUrl);
  } catch {
    return null;
  }
}

export function isUuidEnvironmentId(environmentId: string): boolean {
  return UUID_PATTERN.test(environmentId.trim());
}

/**
 * Resolves a legacy `falq-<host>` route environmentId to the connected primary Falq server's
 * persistent UUID `environmentId`, or returns `null` when no redirect should occur.
 */
export function resolveLegacyFalqRedirect(input: {
  readonly environmentId: EnvironmentId;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly primaryTransport?: "falq" | undefined;
}): EnvironmentId | null {
  const requested = input.environmentId;
  if (!requested.startsWith(LEGACY_FALQ_PREFIX)) {
    return null;
  }
  const existing = input.catalogEntries.get(requested);
  if (existing !== undefined && existing.enabled && existing.unsupportedReason === undefined) {
    return null;
  }

  let primaryEntry: ConnectionCatalogEntry | null = null;
  for (const entry of input.catalogEntries.values()) {
    if (entry.target._tag === "PrimaryConnectionTarget") {
      primaryEntry = entry;
      break;
    }
  }
  if (
    primaryEntry === null ||
    primaryEntry.target._tag !== "PrimaryConnectionTarget" ||
    !primaryEntry.enabled ||
    primaryEntry.unsupportedReason !== undefined
  ) {
    return null;
  }

  const primaryEnvId = primaryEntry.target.environmentId;
  if (primaryEnvId === requested) {
    return null;
  }

  const primaryIsFalq = input.primaryTransport === "falq" || isUuidEnvironmentId(primaryEnvId);
  if (!primaryIsFalq) {
    return null;
  }

  const expectedLegacySlug = tryLegacyFalqSlugOf(primaryEntry.target.httpBaseUrl);
  if (expectedLegacySlug !== null && requested === expectedLegacySlug) {
    return primaryEnvId;
  }

  // When the primary Falq server is the sole environment on this origin, redirect any
  // legacy `falq-*` slug (e.g. from an older port/alias bookmark) to its UUID.
  if (input.catalogEntries.size === 1) {
    return primaryEnvId;
  }

  return null;
}

function rewriteScopedString(value: string, legacyEnvId: string, newEnvId: string): string {
  if (value === legacyEnvId) {
    return newEnvId;
  }
  if (value.startsWith(`${legacyEnvId}:`)) {
    return `${newEnvId}:${value.slice(legacyEnvId.length + 1)}`;
  }
  if (value.startsWith(`${legacyEnvId}/`)) {
    return `${newEnvId}/${value.slice(legacyEnvId.length + 1)}`;
  }
  return value;
}

function rewriteLegacyEnvReferences(
  value: unknown,
  legacyEnvId: string,
  newEnvId: string,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    const next = rewriteScopedString(value, legacyEnvId, newEnvId);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const rewritten = rewriteLegacyEnvReferences(item, legacyEnvId, newEnvId);
      if (rewritten.changed) changed = true;
      return rewritten.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const originalKeys = Object.keys(record);
    let changed = false;
    const next: Record<string, unknown> = {};

    // First copy keys that do not change so existing UUID entries always win over legacy entries.
    for (const key of originalKeys) {
      const rewrittenKey = rewriteScopedString(key, legacyEnvId, newEnvId);
      if (rewrittenKey !== key) continue;
      const rewrittenValue = rewriteLegacyEnvReferences(record[key], legacyEnvId, newEnvId);
      if (rewrittenValue.changed) changed = true;
      next[key] = rewrittenValue.value;
    }

    // Then migrate legacy keys only when the target UUID key does not already exist.
    for (const key of originalKeys) {
      const rewrittenKey = rewriteScopedString(key, legacyEnvId, newEnvId);
      if (rewrittenKey === key) continue;
      changed = true;
      if (Object.prototype.hasOwnProperty.call(next, rewrittenKey)) {
        continue;
      }
      const rewrittenValue = rewriteLegacyEnvReferences(record[key], legacyEnvId, newEnvId);
      next[rewrittenKey] = rewrittenValue.value;
    }

    return { value: changed ? next : value, changed };
  }
  return { value, changed: false };
}

/**
 * Safely and idempotently migrates persisted per-environment web UI state and Falq settings
 * in `localStorage` from a legacy `falq-<host>` slug to the server's persistent UUID `environment_id`.
 *
 * Returns `true` when migration ran, or `false` if skipped (already migrated, identical IDs, or unavailable storage).
 */
export function migrateLegacyFalqEnvironmentStorage(
  storage: FalqLegacyStorageLike | null | undefined,
  legacyEnvId: string,
  newEnvId: string,
  storageKeys: ReadonlyArray<string> = FALQ_MIGRATABLE_UI_STORAGE_KEYS,
): boolean {
  if (!storage || !legacyEnvId || !newEnvId || legacyEnvId === newEnvId) {
    return false;
  }

  const markerKey = `${MIGRATION_MARKER_PREFIX}${legacyEnvId}`;
  try {
    if (storage.getItem(markerKey) === newEnvId) {
      return false;
    }
  } catch {
    return false;
  }

  // 1. Migrate Falq browser-persisted settings if the UUID key doesn't already exist.
  try {
    const legacySettingsKey = `${FALQ_SETTINGS_PREFIX}${legacyEnvId}`;
    const newSettingsKey = `${FALQ_SETTINGS_PREFIX}${newEnvId}`;
    const existingTarget = storage.getItem(newSettingsKey);
    if (existingTarget === null) {
      const legacySettings = storage.getItem(legacySettingsKey);
      if (legacySettings !== null) {
        storage.setItem(newSettingsKey, legacySettings);
      }
    }
  } catch {
    // Never let storage errors block app boot.
  }

  // 2. Rewrite scoped environmentId references in known JSON web UI stores (non-destructive).
  for (const key of storageKeys) {
    try {
      const raw = storage.getItem(key);
      if (raw === null || !raw.includes(legacyEnvId)) {
        continue;
      }
      const parsed: unknown = JSON.parse(raw);
      const rewritten = rewriteLegacyEnvReferences(parsed, legacyEnvId, newEnvId);
      if (rewritten.changed) {
        storage.setItem(key, JSON.stringify(rewritten.value));
      }
    } catch {
      // Ignore corrupt JSON or quota failures per key.
    }
  }

  try {
    storage.setItem(markerKey, newEnvId);
  } catch {
    // Ignore marker persistence errors.
  }

  return true;
}

export function safeBrowserLocalStorage(): FalqLegacyStorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}
