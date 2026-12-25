import { useSyncExternalStore } from "react";

import { runCoreCommand } from "./coreCommands";
import { createPluginRuntime, type PluginRuntime } from "./runtime";

let runtime: PluginRuntime | null = null;

/** The app's plugin runtime, made on first use. There is one for the page, pop-outs included. */
export function appPluginRuntime(): PluginRuntime {
  return (runtime ??= createPluginRuntime({ runCoreCommand }));
}

/** Lets a test mount the real app over a runtime it controls. */
export function setAppPluginRuntimeForTests(next: PluginRuntime | null): void {
  runtime = next;
}

// Whether a plugin page that is not there yet may still arrive.
let settled = false;
const listeners = new Set<() => void>();

export function setExtensionsSettled(next: boolean): void {
  if (settled === next) return;
  settled = next;
  for (const listener of Array.from(listeners)) listener();
}

function subscribeSettled(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** False until the server's extensions were asked for once and the ones it named have loaded. */
export function useExtensionsSettled(): boolean {
  return useSyncExternalStore(subscribeSettled, () => settled);
}
