/**
 * The app's settings for a Falq server. Falq has no place for them, so those this app carries out by
 * itself are kept in the browser. None of them is a secret.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

const pickKept = (settings: FalqSettings): FalqSettings =>
  Object.fromEntries(KEPT.flatMap((name) => (name in settings ? [[name, settings[name]]] : [])));

export function readFalqSettings(
  storage: FalqSettingsStorage | null,
  environmentId: EnvironmentId,
): FalqSettings {
  try {
    const stored = decodeStored(storage?.getItem(keyOf(environmentId)) ?? "{}");
    const kept = Option.isSome(stored) ? pickKept(stored.value) : {};
    // One setting this version cannot read must not take the whole configuration with it.
    return Option.isSome(decodeSettings(kept)) ? kept : {};
  } catch {
    return {};
  }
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
