import { createContext, use } from "react";

import type { CommandRunner } from "./commands";
import type { CrashGuard, ExtensionErrorReporter } from "./crashGuard";
import type { KeybindingController } from "./keybindings";
import type { PortalOutlets } from "./portals";
import type { PluginRegistry } from "./registry";
import type { TopicStore } from "./topics";

/** What outlets and scopes need of the plugin runtime. */
export interface PluginRuntimeServices {
  readonly registry: PluginRegistry;
  readonly crashGuard: CrashGuard;
  readonly reporter: ExtensionErrorReporter;
  readonly commands: CommandRunner;
  readonly portals: PortalOutlets;
  readonly topics: TopicStore;
  readonly keybindings: KeybindingController;
}

/** Null where no runtime is mounted. Outlets then draw Falq's own component and nothing else. */
export const PluginRuntimeContext = createContext<PluginRuntimeServices | null>(null);

export function usePluginRuntime(): PluginRuntimeServices {
  const runtime = use(PluginRuntimeContext);
  if (runtime === null) throw new Error("This needs a <PluginRuntimeProvider> above it.");
  return runtime;
}
