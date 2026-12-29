/**
 * Full `ServerSettings` persistence for a Falq server, synced to `/api/v1/settings` (`settings_json`)
 * and cached in browser storage.
 */
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import { OrchestrationProjectShell } from "@falq/contracts/orchestrationProject";
import { ServerSettings, type ServerSettingsPatch } from "@falq/contracts/settings";
import { applyServerSettingsPatch } from "@falq/shared/serverSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type FalqSettingsStorage = Pick<Storage, "getItem" | "setItem">;
/** Settings as stored, by name. */
export type FalqSettings = Readonly<Record<string, unknown>>;

const SERVER_SETTING_KEYS: ReadonlySet<string> = new Set(Object.keys(ServerSettings.fields));

const keyOf = (environmentId: EnvironmentId) => `falq.settings.${environmentId}`;
const decodeStored = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeSettings = Schema.decodeUnknownOption(ServerSettings);
const encodeSettings = Schema.encodeSync(ServerSettings);

/** `localStorage` can be missing, or refuse to be looked at. */
export function browserStorage(): FalqSettingsStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** A full storage must not take away what could still be read. */
function copyStored(storage: FalqSettingsStorage | null, key: string, json: string): void {
  try {
    storage?.setItem(key, json);
  } catch {
    // The next page reads the old key again.
  }
}

const pickKnown = (settings: FalqSettings): FalqSettings =>
  Object.fromEntries(
    Object.entries(settings).filter(([name]) => SERVER_SETTING_KEYS.has(name)),
  );

/**
 * What is kept for `environmentId`. Before servers had ids of their own the settings were kept
 * under `legacyEnvironmentId`, from where they are taken over once.
 */
export function readFalqSettings(
  storage: FalqSettingsStorage | null,
  environmentId: EnvironmentId,
  legacyEnvironmentId: EnvironmentId = environmentId,
): FalqSettings {
  try {
    let json = storage?.getItem(keyOf(environmentId)) ?? null;
    if (json === null && legacyEnvironmentId !== environmentId) {
      json = storage?.getItem(keyOf(legacyEnvironmentId)) ?? null;
      if (json !== null) copyStored(storage, keyOf(environmentId), json);
    }
    const stored = decodeStored(json ?? "{}");
    const known = Option.isSome(stored) ? pickKnown(stored.value) : {};
    // One setting this version cannot read must not take the whole configuration with it.
    return Option.isSome(decodeSettings(known)) ? known : {};
  } catch {
    return {};
  }
}

/** Decodes server-persisted `settings_json`, returning `null` when empty or invalid. */
export function decodeFalqSettingsJson(json: string | undefined): FalqSettings | null {
  if (json === undefined) return null;
  const trimmed = json.trim();
  if (trimmed === "" || trimmed === "{}") return null;
  try {
    const stored = decodeStored(trimmed);
    if (Option.isNone(stored)) return null;
    const known = pickKnown(stored.value);
    if (Object.keys(known).length === 0) return null;
    return Option.isSome(decodeSettings(known)) ? known : null;
  } catch {
    return null;
  }
}

export function encodeFalqSettingsJson(settings: FalqSettings): string {
  return JSON.stringify(pickKnown(settings));
}

/** False when the browser keeps nothing, so that the settings last only as long as the page. */
export function writeFalqSettings(
  storage: FalqSettingsStorage | null,
  environmentId: EnvironmentId,
  settings: FalqSettings,
): boolean {
  try {
    storage?.setItem(keyOf(environmentId), JSON.stringify(settings));
    return storage !== null;
  } catch {
    return false;
  }
}

/** Applies any valid `ServerSettingsPatch` to `current` and encodes the full settings record. */
export function changeFalqSettings(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): FalqSettings {
  return pickKnown(
    encodeSettings(applyServerSettingsPatch(current, patch)) as unknown as FalqSettings,
  );
}

// ---- projects ----

/** What the app shows of a project that Falq's rows have no columns for. */
const ProjectFields = Schema.Struct({
  projectIcon: Schema.optionalKey(OrchestrationProjectShell.fields.projectIcon),
  faviconPath: Schema.optionalKey(OrchestrationProjectShell.fields.faviconPath),
  defaultThreadEnvMode: Schema.optionalKey(OrchestrationProjectShell.fields.defaultThreadEnvMode),
  scripts: Schema.optionalKey(OrchestrationProjectShell.fields.scripts),
  pinnedAt: Schema.optionalKey(OrchestrationProjectShell.fields.pinnedAt),
  archivedAt: Schema.optionalKey(OrchestrationProjectShell.fields.archivedAt),
});
export type FalqProjectFields = typeof ProjectFields.Type;
/** By project id. */
export type FalqProjectFieldsById = Readonly<Record<string, FalqProjectFields>>;

const SingleProjectFieldsJson = Schema.fromJsonString(ProjectFields);
const decodeSingleProjectFields = Schema.decodeUnknownOption(SingleProjectFieldsJson);
const encodeSingleProjectFields = Schema.encodeSync(SingleProjectFieldsJson);
const ProjectFieldsJson = Schema.fromJsonString(Schema.Record(Schema.String, ProjectFields));
const decodeProjectFields = Schema.decodeUnknownOption(ProjectFieldsJson);
const encodeProjectFields = Schema.encodeSync(ProjectFieldsJson);
const projectsKeyOf = (environmentId: EnvironmentId) => `falq.projects.${environmentId}`;

/** Decodes server-persisted project `ui_meta_json`, returning `null` when empty or invalid. */
export function decodeFalqProjectUiMetaJson(json: string | undefined): FalqProjectFields | null {
  if (json === undefined) return null;
  const trimmed = json.trim();
  if (trimmed === "" || trimmed === "{}") return null;
  try {
    const decoded = decodeSingleProjectFields(trimmed);
    if (Option.isNone(decoded) || Object.keys(decoded.value).length === 0) return null;
    return decoded.value;
  } catch {
    return null;
  }
}

export function encodeFalqProjectUiMetaJson(fields: FalqProjectFields): string {
  return encodeSingleProjectFields(fields);
}

export function readFalqProjectFields(
  storage: FalqSettingsStorage | null,
  environmentId: EnvironmentId,
): FalqProjectFieldsById {
  try {
    const stored = decodeProjectFields(storage?.getItem(projectsKeyOf(environmentId)) ?? "{}");
    return Option.getOrElse(stored, () => ({}));
  } catch {
    return {};
  }
}

export function writeFalqProjectFields(
  storage: FalqSettingsStorage | null,
  environmentId: EnvironmentId,
  fields: FalqProjectFieldsById,
): void {
  try {
    storage?.setItem(projectsKeyOf(environmentId), encodeProjectFields(fields));
  } catch {
    // They then last as long as the page.
  }
}
