import type { FalqPluginSdk } from "@falq/sdk";

import {
  type FakeThread,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { setAppPluginRuntimeForTests, setExtensionsSettled } from "./appRuntime";
import { runCoreCommand } from "./coreCommands";
import type { ExtensionErrorReport } from "./crashGuard";
import { emitExtensionEvent } from "./extensionEvents";
import { createPluginRuntime } from "./runtime";
import { ALL_CAPS } from "./testing";

export type Setup = (sdk: FalqPluginSdk) => void;

/** Serves `extensions` the way the server does, to the app's own loader. */
export function serveExtensions(
  initial: Readonly<Record<string, Setup>>,
  {
    safeMode = false,
    shown,
    user = {},
  }: {
    readonly safeMode?: boolean;
    readonly shown?: FakeThread;
    /** What the user's own config adds to the list. */
    readonly user?: {
      readonly token_pins?: Readonly<Record<string, string>>;
      readonly keybindings?: Readonly<Record<string, string>>;
    };
  } = {},
) {
  let extensions = initial;
  let version = 1;
  const asked: string[] = [];
  const imported: string[] = [];
  const reports: ExtensionErrorReport[] = [];
  const environment = installFakeEnvironment(
    [...(shown ? [shown] : []), threadWithHistory("alpha", 2), threadWithHistory("beta", 2)],
    { acceptCommands: true },
  );
  const serveRest = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      window.location.href,
    );
    if (pathname !== "/api/v1/extensions") return serveRest(input, init);
    asked.push(pathname);
    return Response.json({
      ...user,
      extensions: Object.keys(extensions).map((id) => ({
        id,
        enabled: true,
        bundle_hash: `h${version}`,
        lifecycle_state: "active",
        caps: ALL_CAPS,
      })),
    });
  };
  setExtensionsSettled(false);
  const runtime = createPluginRuntime({
    safeMode,
    runCoreCommand,
    sendErrorReport: async (report) => void reports.push(report),
    importModule: async (url) => {
      imported.push(url);
      const setup = extensions[url.split("/")[3] ?? ""];
      if (!setup) throw new Error(`Nothing is served at ${url}`);
      return { default: (sdk: FalqPluginSdk) => void setup(sdk) };
    },
  });
  setAppPluginRuntimeForTests(runtime);
  return {
    runtime,
    asked,
    imported,
    reports,
    /** Swaps what the server serves and says so over the socket. */
    reload: (next: Readonly<Record<string, Setup>>) => {
      extensions = next;
      version += 1;
      emitExtensionEvent({ name: "extensions_reloaded", data: null });
    },
    [Symbol.dispose]: () => environment[Symbol.dispose](),
  };
}
