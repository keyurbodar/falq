import { T3Voice } from "app-t3voice";
import * as Atom from "effect/reactivity/Atom";
import { Appearance } from "nitro-ui-renderer";

import { applyLanguage } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { applyLoadedConnectionTraces, setConnectionTracesEnabled } from "./connectionTraces.ts";
import {
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  type Preferences,
} from "./preferences.logic.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * The RN app keeps these in its own SQLite store, not in client-runtime, so the trial keeps them as
 * a file beside its environment caches. Clearing client storage leaves it alone.
 */
const PREFERENCES_FILE = "preferences.json";

export const preferencesAtom = Atom.make<Preferences>(DEFAULT_PREFERENCES).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:preferences"),
);

export const preferencesLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:preferences-loaded"),
);

/** The device's languages in preference order, for the "system" language setting. */
function systemLocales(): ReadonlyArray<string> {
  const locales: string[] = [];
  try {
    locales.push(...new T3Voice().preferredLocales());
  } catch {}
  // Android's T3Voice lists none; Hermes reports the device locale.
  try {
    locales.push(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {}
  return locales;
}

let loaded = false;
let writes: Promise<void> = Promise.resolve();

/**
 * UI preference keys that safely sync across devices via `bin/falq`'s `settings_json`.
 * Device-local caches (microphones, dismissed prompts, local search history, host watermarks)
 * remain per-device so syncing never clobbers hardware or local session state.
 */
export const SYNCABLE_PREFERENCE_KEYS = [
  "language",
  "theme",
  "lightThemeId",
  "darkThemeId",
  "toolCallVisibility",
  "fontId",
  "monoFontId",
  "baseFontSize",
  "codeFontSize",
  "codeWordBreak",
  "terminalFontSize",
  "followUpBehavior",
  "reviewDefaultSection",
  "composerEnterBehavior",
  "projectGroupingMode",
  "pullRequestMergeMethod",
  "pullRequestNewestFirst",
  "pullRequestSavedViews",
  "issueSavedViews",
  "sidebarThreadGroupTint",
  "workingShelfEnabled",
  "boringSidebarEnabled",
  "foldBackgroundUpdates",
  "useLastProjectForNewThreads",
  "navigationTabOrder",
  "hiddenNavigationTabs",
  "threadSwipes",
  "threadRowLayout",
  "threadRowLayoutSetAt",
  "dictationEnabled",
  "liveActivitiesEnabled",
  "notificationsOnlyWhenNeeded",
  "streamingHapticsEnabled",
  "resizeImageAttachments",
  "openThreadsAtLastUserMessage",
  "usageLimitsShowUsed",
] as const satisfies ReadonlyArray<keyof Preferences>;

export type SyncablePreferenceKey = (typeof SYNCABLE_PREFERENCE_KEYS)[number];
export type SyncablePreferencesValues = Pick<Preferences, SyncablePreferenceKey>;

export interface SyncedMobilePreferencesEnvelope {
  readonly version: 1;
  readonly updatedAtMs: number;
  readonly fieldUpdatedAt: Readonly<Partial<Record<SyncablePreferenceKey, number>>>;
  readonly values: Readonly<SyncablePreferencesValues>;
}

export interface MergeSyncedPreferencesOptions {
  /** Override the current local preference snapshot (defaults to `readPreferences()`). */
  readonly localPreferences?: Preferences;
  /** Override local per-field timestamps (defaults to in-memory tracked timestamps). */
  readonly localFieldUpdatedAt?: Readonly<Partial<Record<SyncablePreferenceKey, number>>>;
  /** When false, returns the merged result without mutating atoms or disk. Defaults to true. */
  readonly apply?: boolean;
}

export interface MergeSyncedPreferencesResult {
  readonly preferences: Preferences;
  readonly appliedKeys: ReadonlyArray<SyncablePreferenceKey>;
  readonly skippedStaleKeys: ReadonlyArray<SyncablePreferenceKey>;
}

const SYNCABLE_KEY_SET: ReadonlySet<string> = new Set<string>(SYNCABLE_PREFERENCE_KEYS);

const localFieldUpdatedAt: Partial<Record<SyncablePreferenceKey, number>> = {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSyncableKey(key: string): key is SyncablePreferenceKey {
  return SYNCABLE_KEY_SET.has(key);
}

function applyPreferenceSideEffects(patch: Partial<Preferences>): void {
  if (patch.theme !== undefined) {
    try {
      Appearance.setColorScheme(patch.theme);
    } catch {}
  }
  if (patch.language !== undefined) {
    try {
      void applyLanguage(patch.language, systemLocales());
    } catch {}
  }
  if (patch.connectionTracesEnabled !== undefined) {
    setConnectionTracesEnabled(patch.connectionTracesEnabled);
  }
}

function writePreferencesFile(next: Preferences): Promise<void> {
  writes = writes
    .catch(() => undefined)
    .then(() => {
      try {
        return t3Platform().writeCacheFile(PREFERENCES_FILE, encodePreferences(next));
      } catch {
        return undefined;
      }
    });
  return writes;
}

/**
 * Reads the saved preferences and applies the theme, once, before the app module loads. The
 * file is small and read synchronously, so the first render already has the saved shelves,
 * filters and theme, and nothing can save a preference before they are read.
 */
export function loadPreferences(): void {
  if (loaded) return;
  loaded = true;
  let raw: string | undefined;
  try {
    raw = t3Platform().readCacheFileSync(PREFERENCES_FILE);
  } catch {
    raw = undefined;
  }
  const preferences = raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw);
  if (preferences !== DEFAULT_PREFERENCES) appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  void applyLanguage(preferences.language, systemLocales());
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes the file after any earlier save. */
export function savePreferences(patch: Partial<Preferences>, nowMs: number = Date.now()): Promise<void> {
  const next = { ...readPreferences(), ...patch };
  for (const key of Object.keys(patch)) {
    if (patch[key as keyof Preferences] !== undefined && isSyncableKey(key)) {
      localFieldUpdatedAt[key] = nowMs;
    }
  }
  appAtomRegistry.set(preferencesAtom, next);
  applyPreferenceSideEffects(patch);
  return writePreferencesFile(next);
}

/**
 * Exports syncable mobile UI preferences with per-field timestamps so they round-trip cleanly
 * through `bin/falq`'s `settings_json` (e.g. under `{ mobilePreferences: exportPreferencesForSync() }`).
 */
export function exportPreferencesForSync(
  preferences: Preferences = readPreferences(),
  nowMs: number = Date.now(),
): SyncedMobilePreferencesEnvelope {
  const values: Record<string, unknown> = {};
  const fieldUpdatedAt: Partial<Record<SyncablePreferenceKey, number>> = {};
  let latestTs = 0;

  for (const key of SYNCABLE_PREFERENCE_KEYS) {
    values[key] = preferences[key];
    const ts = localFieldUpdatedAt[key];
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      fieldUpdatedAt[key] = ts;
      if (ts > latestTs) latestTs = ts;
    }
  }

  return {
    version: 1,
    updatedAtMs: latestTs > 0 ? latestTs : nowMs,
    fieldUpdatedAt,
    values: values as SyncablePreferencesValues,
  };
}

interface ParsedRemoteSyncPayload {
  readonly defaultUpdatedAtMs: number;
  readonly fieldUpdatedAt: Readonly<Partial<Record<SyncablePreferenceKey, number>>>;
  readonly rawValues: Readonly<Record<string, unknown>>;
}

function parseRemoteSyncInput(remote: unknown): ParsedRemoteSyncPayload | null {
  let decoded: unknown = remote;
  if (typeof decoded === "string") {
    const trimmed = decoded.trim();
    if (!trimmed) return null;
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isRecord(decoded)) return null;

  // Support `settings_json` wrapper `{ settings_json: "{...}" }`.
  if (typeof decoded.settings_json === "string") {
    return parseRemoteSyncInput(decoded.settings_json);
  }

  // Support `settings_json` object containing `{ mobilePreferences: { ... } }` or `{ mobile_preferences: { ... } }`.
  const container = isRecord(decoded.mobilePreferences)
    ? decoded.mobilePreferences
    : isRecord(decoded.mobile_preferences)
      ? decoded.mobile_preferences
      : decoded;

  const rawValues = isRecord(container.values) ? container.values : container;
  const defaultUpdatedAtMs =
    typeof container.updatedAtMs === "number" && Number.isFinite(container.updatedAtMs)
      ? container.updatedAtMs
      : typeof container.updated_at_ms === "number" && Number.isFinite(container.updated_at_ms)
        ? container.updated_at_ms
        : 0;

  const fieldUpdatedAt: Partial<Record<SyncablePreferenceKey, number>> = {};
  const rawFieldMap = isRecord(container.fieldUpdatedAt)
    ? container.fieldUpdatedAt
    : isRecord(container.field_updated_at)
      ? container.field_updated_at
      : null;
  if (rawFieldMap) {
    for (const [key, ts] of Object.entries(rawFieldMap)) {
      if (isSyncableKey(key) && typeof ts === "number" && Number.isFinite(ts) && ts >= 0) {
        fieldUpdatedAt[key] = ts;
      }
    }
  }

  return { defaultUpdatedAtMs, fieldUpdatedAt, rawValues };
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Merges synced preferences from `bin/falq`'s `settings_json` (either raw JSON string,
 * `{ mobilePreferences }` object, or a `SyncedMobilePreferencesEnvelope`) into local mobile
 * preferences without clobbering newer local choices.
 */
export function mergeSyncedPreferences(
  remote: unknown,
  options: MergeSyncedPreferencesOptions = {},
): MergeSyncedPreferencesResult {
  const current = options.localPreferences ?? readPreferences();
  const parsed = parseRemoteSyncInput(remote);
  if (!parsed) {
    return { preferences: current, appliedKeys: [], skippedStaleKeys: [] };
  }

  const localTimestamps = options.localFieldUpdatedAt ?? localFieldUpdatedAt;
  const presentKeys = SYNCABLE_PREFERENCE_KEYS.filter(
    (key) => Object.prototype.hasOwnProperty.call(parsed.rawValues, key) && parsed.rawValues[key] !== undefined,
  );
  if (presentKeys.length === 0) {
    return { preferences: current, appliedKeys: [], skippedStaleKeys: [] };
  }

  // Validate all candidate remote fields through the canonical decoder against current values as base.
  const candidateRecord: Record<string, unknown> = { ...current };
  for (const key of presentKeys) {
    candidateRecord[key] = parsed.rawValues[key];
  }
  const validated = decodePreferences(JSON.stringify(candidateRecord));

  const patch: Record<string, unknown> = {};
  const appliedKeys: SyncablePreferenceKey[] = [];
  const skippedStaleKeys: SyncablePreferenceKey[] = [];
  const nextLocalTimestamps: Partial<Record<SyncablePreferenceKey, number>> = {};

  for (const key of presentKeys) {
    const remoteTs = parsed.fieldUpdatedAt[key] ?? parsed.defaultUpdatedAtMs;
    const localTs = localTimestamps[key] ?? 0;

    if (localTs > remoteTs) {
      skippedStaleKeys.push(key);
      continue;
    }

    if (
      key === "threadRowLayout" &&
      current.threadRowLayoutSetAt.length > 0 &&
      validated.threadRowLayoutSetAt.length > 0 &&
      current.threadRowLayoutSetAt > validated.threadRowLayoutSetAt
    ) {
      skippedStaleKeys.push(key);
      continue;
    }

    const rawValue = parsed.rawValues[key];
    const nextValue = validated[key];
    const isNormalizedNumericField =
      (key === "baseFontSize" || key === "codeFontSize" || key === "terminalFontSize") &&
      typeof rawValue === "number" &&
      Number.isFinite(rawValue);
    if (
      !isNormalizedNumericField &&
      valuesEqual(nextValue, DEFAULT_PREFERENCES[key]) &&
      !valuesEqual(rawValue, DEFAULT_PREFERENCES[key])
    ) {
      // Decoder rejected an invalid remote value and fell back to default; preserve local value.
      continue;
    }
    if (!valuesEqual(current[key], nextValue)) {
      patch[key] = nextValue;
      appliedKeys.push(key);
    }
    if (remoteTs > localTs) {
      nextLocalTimestamps[key] = remoteTs;
    }
  }

  const nextPreferences: Preferences =
    appliedKeys.length > 0 ? { ...current, ...(patch as Partial<Preferences>) } : current;

  if (options.apply !== false && (appliedKeys.length > 0 || Object.keys(nextLocalTimestamps).length > 0)) {
    for (const [key, ts] of Object.entries(nextLocalTimestamps)) {
      if (isSyncableKey(key) && typeof ts === "number") {
        localFieldUpdatedAt[key] = ts;
      }
    }
    if (appliedKeys.length > 0) {
      appAtomRegistry.set(preferencesAtom, nextPreferences);
      applyPreferenceSideEffects(patch as Partial<Preferences>);
      void writePreferencesFile(nextPreferences);
    }
  }

  return {
    preferences: nextPreferences,
    appliedKeys,
    skippedStaleKeys,
  };
}
