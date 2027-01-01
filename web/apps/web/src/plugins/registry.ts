import { useClientSettings } from "../hooks/useSettings";
import { tilingWindowManagerPlugin } from "./tiling-window-manager";
import type { FalqUiPlugin } from "./types";

export { tilingWindowManagerPlugin };

/** Bundled UI plugins. The host reads this registry to decide what to mount. */
export const FALQ_UI_PLUGINS: ReadonlyArray<FalqUiPlugin> = [tilingWindowManagerPlugin];

/** Whether a bundled plugin is enabled in the current client settings. */
export function useFalqUiPluginEnabled(plugin: FalqUiPlugin): boolean {
  const key = plugin.enabledSettingKey;
  return useClientSettings((settings) => {
    if (key === undefined) return true;
    const value = settings[key];
    return typeof value === "boolean" ? value : true;
  });
}
