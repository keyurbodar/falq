import type { FalqUiPlugin, FalqUiPluginManifest } from "../types";
import manifestJson from "./falq.plugin.json";

export const manifest = manifestJson as FalqUiPluginManifest;
export const tilingWindowManagerPlugin: FalqUiPlugin = {
  manifest,
  enabledSettingKey: "tilingWindowManagerEnabled",
};
