import { falqEnvironments } from "@falq/client-runtime/falq";
import {
  API_VERSION,
  type FalqPluginLiveApi,
  type FalqPluginSdk,
  type JsonValue,
  Portal,
  SandboxedHtmlWidget,
  StatusBarItem,
  TitleBarItem,
  TitleBarTitle,
  Tokens,
  useLiveQuery,
  useLiveRow,
  usePreference,
  usePreHold,
  type UseTopic,
  useAnchoredPosition,
} from "@falq/sdk";

import type { CommandRunner } from "./commands";
import { validateKeybinding } from "./keybindingEngine";
import { createPageSlot, type PageSlotStore } from "./pageSlots";
import { type ExtensionRegistrations, rejectSealedCommand } from "./registry";
import type { TopicStore } from "./topics";
import type { ExtensionTransport } from "./transport";
import { pluginUi } from "./ui";

export interface SdkServices {
  readonly transport: ExtensionTransport;
  readonly topics: TopicStore;
  readonly useTopic: UseTopic;
  readonly pageSlots: PageSlotStore;
  readonly commands: CommandRunner;
}

/** The `sdk` one version of one extension gets. It cannot act as any other extension. */
export function createPluginSdk(
  registrations: ExtensionRegistrations,
  { transport, topics, useTopic, pageSlots, commands }: SdkServices,
): FalqPluginSdk {
  const { id: extId, versionHash } = registrations.meta;
  // `async`, so a missing capability rejects as every other failure of these calls does.
  const guarded =
    <Args extends readonly unknown[], Result>(
      capability: "kv" | "http" | "commands",
      action: string,
      call: (...args: Args) => Promise<Result>,
    ) =>
    async (...args: Args): Promise<Result> => {
      registrations.requireCap(capability, action);
      return call(...args);
    };

  const kvGet = guarded("kv", "use sdk.kv", (key: string) => transport.kvGet(extId, key));
  const activeThreadId = () => {
    const threadId = topics.get("activeThreadId");
    return typeof threadId === "string" ? threadId : null;
  };

  const activeLiveEnv = () => {
    for (const env of falqEnvironments.values()) {
      if (env.liveBridge || env.liveClient) return env;
    }
    return undefined;
  };
  const liveApi: FalqPluginLiveApi = Object.freeze<FalqPluginLiveApi>({
    useLiveQuery: <Row = Record<string, unknown>>(viewId: number | null, lingerMs?: number) =>
      useLiveQuery<Row>(activeLiveEnv()?.liveBridge, viewId, lingerMs),
    useLiveRow: <Row = Record<string, unknown>>(viewId: number | null, rowId: string | null) =>
      useLiveRow<Row>(activeLiveEnv()?.liveBridge, viewId, rowId),
    usePreHold: (lingerMs?: number) => usePreHold(activeLiveEnv()?.liveBridge, lingerMs),
    usePreference: <T = unknown>(key: string, fallback: T) =>
      usePreference<T>(activeLiveEnv()?.liveClient, extId, key, fallback),
    invokeAction: async (action: string, args?: Readonly<Record<string, unknown>>) => {
      const client = activeLiveEnv()?.liveClient;
      if (!client) throw new Error("No active Falq LiveGrid connection for sdk.live.invokeAction");
      return client.invokePluginAction(extId, action, args);
    },
  });

  return Object.freeze<FalqPluginSdk>({
    apiVersion: API_VERSION,
    extension: Object.freeze({ id: extId, versionHash }),

    wrap: (token, component, options) => registrations.addLayer("wrap", token, component, options),
    replace: (token, component, options) =>
      registrations.addLayer("replace", token, component, options),
    registerSlot: (slot, contribution, options) =>
      registrations.addSlot(slot, contribution, options),
    registerPage: (path, component, options) =>
      registrations.addRoute("page", path, component, options),
    registerApp: (path, component, options) =>
      registrations.addRoute("app", path, component, options),
    registerModal: (id, component) => registrations.addModal(id, component),
    registerToolCard: (key, component, options) =>
      registrations.addLayer("replace", Tokens.ToolCard, component, { ...options, key }),
    registerBlockRenderer: (key, component, options) =>
      registrations.addLayer("replace", Tokens.CodeBlock, component, { ...options, key }),
    registerFileViewer: (key, component, options) =>
      registrations.addLayer("replace", Tokens.FileViewer, component, { ...options, key }),
    registerCommand: (command) => registrations.addCommand(command),
    registerKeybinding: (keybinding) => {
      validateKeybinding(keybinding);
      return registrations.addKeybinding(keybinding);
    },

    // The result's shape is between the extension's two halves.
    rpc: async <Result>(
      method: string,
      params: Parameters<FalqPluginSdk["rpc"]>[1] = null,
      options: Parameters<FalqPluginSdk["rpc"]>[2] = {},
    ) => (await transport.rpc(extId, method, params, options.signal)) as Result,
    http: guarded("http", "use sdk.http", (path: string, init?: RequestInit) =>
      transport.http(extId, path, init),
    ),
    kv: Object.freeze<FalqPluginSdk["kv"]>({
      get: async <Value>(key: string) => (await kvGet(key)) as Value | null,
      set: guarded("kv", "use sdk.kv", (key, value) => transport.kvSet(extId, key, value)),
      delete: guarded("kv", "use sdk.kv", (key) => transport.kvDelete(extId, key)),
      list: guarded("kv", "use sdk.kv", (prefix = "") => transport.kvList(extId, prefix)),
    }),
    marks: Object.freeze<FalqPluginSdk["marks"]>({
      get: (target) => transport.marksGet(extId, target),
      set: (target, name, value) => transport.markSet(extId, target, name, value),
      delete: (target, name) => transport.markDelete(extId, target, name),
    }),
    use: useTopic,
    commands: Object.freeze<FalqPluginSdk["commands"]>({
      exec: guarded("commands", "run commands", async (id, args = null) => {
        rejectSealedCommand(id, extId);
        return commands.exec({
          id: id.includes(":") ? id : `${extId}:${id}`,
          args,
          threadId: activeThreadId(),
          extId,
        });
      }),
    }),
    pageSlot: <Value extends JsonValue>(key: string, initial: Value) =>
      createPageSlot(pageSlots, extId, key, initial),
    live: liveApi,

    ui: pluginUi,

    Portal,
    useAnchoredPosition,
    TitleBarItem,
    TitleBarTitle,
    StatusBarItem,
    SandboxedHtmlWidget,
  });
}
