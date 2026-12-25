import { isReservedCommandId } from "@falq/sdk";
import { use, useSyncExternalStore } from "react";

import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";

import { publicTargetId } from "./hostModels";
import type { PluginCommand } from "./registry";
import { PluginRuntimeContext } from "./runtimeContext";

export interface ExtensionPaletteCommand {
  readonly id: string;
  readonly title: string;
  readonly group: string | undefined;
  readonly extId: string;
  readonly run: () => Promise<void>;
}

const NO_COMMANDS: ReadonlyMap<string, PluginCommand> = new Map();
const neverChanges = () => () => {};

/** Extensions' commands for the palette. Ids the app keeps for itself never come from one. */
export function useExtensionPaletteCommands(): readonly ExtensionPaletteCommand[] {
  const runtime = use(PluginRuntimeContext);
  const threadId = publicTargetId(useThreadRouteTarget());
  const commands = useSyncExternalStore(
    runtime?.registry.subscribe ?? neverChanges,
    () => runtime?.registry.getCommands() ?? NO_COMMANDS,
  );
  return Array.from(commands.values())
    .filter(({ id }) => !isReservedCommandId(id))
    .map(({ id, title, group, extId }) => ({
      id,
      title,
      group,
      extId,
      run: async () => {
        await runtime?.commands.exec({ id, args: null, threadId, extId: null });
      },
    }));
}
