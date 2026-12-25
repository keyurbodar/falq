import { type Disposer, Slots } from "@falq/sdk";
import { installHostBridge } from "@falq/sdk/host";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { type ReactNode, useEffect } from "react";

import { CommandRunner, type RunCoreCommand } from "./commands";
import {
  CrashGuard,
  ExtensionErrorReporter,
  reportUncaughtExtensionErrors,
  type SendErrorReport,
} from "./crashGuard";
import { KeybindingManager } from "./keybindingEngine";
import { KeybindingController, type ScopeCommands } from "./keybindings";
import { PluginLoader } from "./loader";
import { PluginModalOutlet, SlotOutlet } from "./outlets";
import { PageSlotStore } from "./pageSlots";
import {
  PluginPortal,
  PortalOutlet,
  PortalOutlets,
  StatusBarItem,
  TitleBarItem,
  TitleBarTitle,
} from "./portals";
import { PluginRegistry } from "./registry";
import { PluginRuntimeContext, type PluginRuntimeServices } from "./runtimeContext";
import { SandboxedHtmlWidget } from "./sandboxedWidget";
import { createPluginSdk } from "./sdkFactory";
import { SafeModeRecoveryBar } from "./sealedDialog";
import {
  InspectorState,
  SurfaceInspector,
  TOGGLE_INSPECTOR_COMMAND,
  TOGGLE_INSPECTOR_KEYS,
} from "./surfaceInspector";
import { installCascadeLayers } from "./themes";
import { createUseTopic, TopicStore } from "./topics";
import { createExtensionTransport } from "./transport";

export interface PluginRuntimeOptions {
  /** Origin of the Falq server; leave out for this page's own. */
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly safeMode?: boolean;
  readonly importModule?: (url: string) => Promise<unknown>;
  /** Runs `core:*` commands. It must check what the calling extension may do. */
  readonly runCoreCommand?: RunCoreCommand;
  /** Commands the app answers in the page. */
  readonly hostCommands?: ScopeCommands;
  /** More flags for `when` clauses, read at each key press. */
  readonly readFlags?: (event: KeyboardEvent) => Iterable<string>;
  readonly sendErrorReport?: SendErrorReport;
}

export interface PluginRuntime extends PluginRuntimeServices {
  readonly reporter: ExtensionErrorReporter;
  readonly pageSlots: PageSlotStore;
  readonly commands: CommandRunner;
  readonly loader: PluginLoader;
  readonly inspector: InspectorState;
  /** Listens for keys and stray errors in one window, until disposed. */
  readonly attach: (view: Window) => Disposer;
}

const bridgeComponents = {
  TitleBarItem,
  TitleBarTitle,
  StatusBarItem,
  Portal: PluginPortal,
  SandboxedHtmlWidget,
};

/** Builds the plugin runtime. The app makes one, before its first render. */
export function createPluginRuntime(options: PluginRuntimeOptions = {}): PluginRuntime {
  const { baseUrl, fetch, safeMode, importModule } = options;
  const server = {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(fetch === undefined ? {} : { fetch }),
  };
  installHostBridge({ components: bridgeComponents });
  installCascadeLayers();

  const transport = createExtensionTransport(server);
  const registry = new PluginRegistry();
  const reporter = new ExtensionErrorReporter(options.sendErrorReport ?? transport.reportError);
  const topics = new TopicStore();
  const useTopic = createUseTopic(topics);
  const pageSlots = new PageSlotStore();
  const commands = new CommandRunner(registry, reporter, options.runCoreCommand);
  const inspector = new InspectorState();
  const manager = new KeybindingManager({ isMac: isMacPlatform(navigator.platform) });
  manager.setDefaults([{ keys: TOGGLE_INSPECTOR_KEYS, command: TOGGLE_INSPECTOR_COMMAND }]);
  const keybindings = new KeybindingController({
    manager,
    registry,
    commands,
    topics,
    hostCommands: { ...options.hostCommands, [TOGGLE_INSPECTOR_COMMAND]: inspector.toggle },
    ...(options.readFlags ? { readFlags: options.readFlags } : {}),
  });
  const loader = new PluginLoader({
    registry,
    reporter,
    pageSlots,
    createSdk: (registrations) =>
      createPluginSdk(registrations, { transport, topics, useTopic, pageSlots, commands }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(safeMode === undefined ? {} : { safeMode }),
    ...(importModule === undefined ? {} : { importModule }),
  });

  return {
    registry,
    reporter,
    crashGuard: new CrashGuard(registry, reporter),
    portals: new PortalOutlets(),
    topics,
    pageSlots,
    commands,
    keybindings,
    loader,
    inspector,
    attach: (view) => {
      const stopKeys = keybindings.attach(view);
      const stopErrors = reportUncaughtExtensionErrors(reporter, view);
      return () => {
        stopKeys();
        stopErrors();
      };
    },
  };
}

/** Gives the app below it extensions. With none loaded it adds nothing visible to the page. */
export function PluginRuntimeProvider({
  runtime,
  children,
}: {
  readonly runtime: PluginRuntime;
  readonly children?: ReactNode;
}) {
  useEffect(() => runtime.attach(window), [runtime]);
  return (
    <PluginRuntimeContext value={runtime}>
      {children}
      <PortalOutlet name="overlay" />
      <SlotOutlet slot={Slots.Overlays} props={{}} />
      <PluginModalOutlet />
      <SurfaceInspector
        state={runtime.inspector}
        reporter={runtime.reporter}
        loader={runtime.loader}
      />
      {runtime.loader.safeMode && <SafeModeRecoveryBar />}
    </PluginRuntimeContext>
  );
}
