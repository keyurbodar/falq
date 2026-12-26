/**
 * The app's settings for a Falq server. Falq has no place for them, so those this app carries out by
 * itself are kept in the browser. None of them is a secret.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ServerSettings, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FalqUnsupportedError } from "./errors.ts";

export type FalqSettingsStorage = Pick<Storage, "getItem" | "setItem">;
/** Settings as stored, by name. */
export type FalqSettings = Readonly<Record<string, unknown>>;

const KEPT = [
  "favorites",
  "providerModelPreferences",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "threadGroupsEnabled",
  "guestSharingEnabled",
  "defaultModelSelection",
  "fallbackModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "addProjectBaseDirectory",
  "dismissedMcpSignIns",
  "githubStarPromptDismissed",
  "environmentIcon",
  "environmentName",
  "sidebarAutoSettleAfterDays",
  // Each default goes with the time it was set, which tells a device whether it is news.
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  "defaultSidebarRowLayout",
  "defaultSidebarRowLayoutSetAt",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

/** Changes to one entry of a kept setting. */
const KEPT_CHANGES = [
  "migrateModelPreferences",
  "setModelFavorites",
  "setModelsHidden",
  "setProviderModelOrder",
] as const satisfies ReadonlyArray<keyof ServerSettingsPatch>;

const CHANGEABLE: ReadonlySet<string> = new Set([...KEPT, ...KEPT_CHANGES]);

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

const pickKept = (settings: FalqSettings): FalqSettings =>
  Object.fromEntries(KEPT.flatMap((name) => (name in settings ? [[name, settings[name]]] : [])));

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
    const kept = Option.isSome(stored) ? pickKept(stored.value) : {};
    // One setting this version cannot read must not take the whole configuration with it.
    return Option.isSome(decodeSettings(kept)) ? kept : {};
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
    const kept = pickKept(stored.value);
    if (Object.keys(kept).length === 0) return null;
    return Option.isSome(decodeSettings(kept)) ? kept : null;
  } catch {
    return null;
  }
}

export function encodeFalqSettingsJson(settings: FalqSettings): string {
  return JSON.stringify(pickKept(settings));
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

/** `current` after `patch`, or the error that names what of it Falq cannot do. */
export function changeFalqSettings(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): FalqSettings | FalqUnsupportedError {
  const refused = Object.keys(patch).filter((name) => !CHANGEABLE.has(name));
  if (refused.length > 0) {
    return new FalqUnsupportedError({ method: `changing ${refused.join(", ")}` });
  }
  return pickKept(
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
