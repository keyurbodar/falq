import type { ClientSettings } from "@t3tools/contracts/settings";

/** The subset of the Falq plugin manifest the web plugin host reads. */
export interface FalqUiPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly entry?: string;
  readonly defaultState?: "on" | "off";
  readonly uiSlots?: ReadonlyArray<string>;
}

/** A bundled web UI plugin registered with the app shell. */
export interface FalqUiPlugin {
  readonly manifest: FalqUiPluginManifest;
  /** Client setting that turns the plugin on and off; omitted plugins stay on. */
  readonly enabledSettingKey?: keyof ClientSettings;
}
