import {
  type ExtensionCapability,
  type FalqPluginSdk,
  type HeaderProps,
  type PluginSetup,
} from "@falq/sdk";
import { useState } from "react";
import { vi } from "vite-plus/test";

import type { ExtensionErrorReport } from "./crashGuard";
import type { UiExtensionDescriptor } from "./loader";
import { createPluginRuntime, type PluginRuntimeOptions } from "./runtime";

export const ALL_CAPS: readonly ExtensionCapability[] = [
  "kv",
  "http",
  "commands",
  "ui_slots",
  "ui_replace",
];

export const headerProps: HeaderProps = { title: "Falq", thread: null, project: null };
export const BuiltInHeader = ({ title }: HeaderProps) => <h1>{title}</h1>;

/** Counts its mounts and clicks, to show whether React kept it. */
export function Counter({ name }: { readonly name: string }) {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{`${name} ${count}`}</button>;
}

/** A runtime whose extensions are functions in the test, loaded the way real bundles are. */
export function createTestRuntime(options: PluginRuntimeOptions = {}) {
  const setups = new Map<string, PluginSetup>();
  const reports = vi.fn((_report: ExtensionErrorReport) => Promise.resolve());
  const runtime = createPluginRuntime({
    safeMode: false,
    sendErrorReport: reports,
    importModule: async (url) => {
      const setup = setups.get(url);
      if (!setup) throw new Error(`Nothing is served at ${url}`);
      return { default: setup };
    },
    ...options,
  });
  let enabled: readonly UiExtensionDescriptor[] = [];
  /** Adds or swaps one extension. Its code is `setup`, under the name `hash`. */
  const load = async (
    id: string,
    setup: (sdk: FalqPluginSdk) => void,
    { hash = "h1", ...rest }: Partial<UiExtensionDescriptor> = {},
  ) => {
    setups.set(`/extensions/ui/${id}/${hash}/index.js`, (sdk) => {
      // An arrow function in a test may return a disposer it did not mean to.
      setup(sdk);
    });
    enabled = [
      ...enabled.filter((extension) => extension.id !== id),
      { id, hash, caps: ALL_CAPS, ...rest },
    ];
    await runtime.loader.apply(enabled);
  };
  return { runtime, load, reports };
}
