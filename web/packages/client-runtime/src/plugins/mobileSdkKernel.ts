import {
  API_VERSION,
  CapabilityDeniedError,
  type CommandDefinition,
  type Disposer,
  type ExtensionCapability,
  type FalqPluginLiveApi,
  type JsonValue,
  type ModalComponentProps,
  type ModalHandle,
  type PageSlot,
  type PriorityOptions,
  type RouteComponentProps,
  type RpcOptions,
  type Slot,
  type SlotContributionMap,
  type SlotId,
  type SlotOptions,
  type Token,
  type TokenComponent,
  type TokenId,
  Tokens,
  useLiveQuery,
  useLiveRow,
  usePreference,
  usePreHold,
  type UseTopic,
} from "@falq/sdk";
import type { ComponentType } from "react";

import { falqEnvironments } from "../falq/index.ts";
import { createPageSlot, type PageSlotStore } from "./pageSlots.ts";
import type { ExtensionRegistrations } from "./registry.ts";
import type { MobileTopicStore } from "./topics.ts";
import type { MobileDbResult, MobileExtensionTransport } from "./transport.ts";

export type MobileOsNamespace =
  | "notifications"
  | "haptics"
  | "clipboard"
  | "share"
  | "biometrics"
  | "camera"
  | "photos"
  | "location"
  | "calendar"
  | "contacts"
  | "sensors"
  | "filesystem"
  | "audio"
  | "widgets"
  | "intents";

export interface MobileOsFallbackResult {
  readonly ok: false;
  readonly available: false;
  readonly namespace: string;
  readonly method: string;
  readonly reason: string;
}

export interface FalqOsNativeModule {
  invoke?(namespace: string, method: string, paramsJson: string): Promise<string> | string;
  hasCapability?(capability: string): boolean;
  localDbQuery?(modeId: string, sql: string, paramsJson: string): Promise<string> | string;
  localDbExec?(modeId: string, sql: string, paramsJson: string): Promise<string> | string;
  queryModeDb?(modeId: string, sql: string, paramsJson: string): Promise<string> | string;
  execModeDb?(modeId: string, sql: string, paramsJson: string): Promise<string> | string;
}

export class LocalDbUnavailableError extends Error {
  override readonly name = "LocalDbUnavailableError";
  readonly extId: string;

  constructor(extId: string, method: "localQuery" | "localExec") {
    super(
      `LocalModeDb native bridge (FalqOS.localDbQuery / localDbExec) is unavailable for extension "${extId}" during sdk.db.${method}.`,
    );
    this.extId = extId;
  }
}

export class MobileCapabilityDeniedError extends Error {
  override readonly name = "MobileCapabilityDeniedError";
  readonly capability: string;
  readonly extId: string;

  constructor(capability: string, extId: string, action: string) {
    super(`Extension "${extId}" needs "${capability} = true" under [caps] to ${action}.`);
    this.capability = capability;
    this.extId = extId;
  }
}

export interface MobileOsNamespaceApi {
  readonly available: boolean;
  readonly invoke: <Result = JsonValue>(
    method: string,
    params?: JsonValue,
  ) => Promise<Result | MobileOsFallbackResult>;
}

export interface FalqMobileOsProxy {
  readonly available: boolean;
  readonly capabilities: ReadonlySet<string>;
  readonly invoke: <Result = JsonValue>(
    namespace: MobileOsNamespace | string,
    method: string,
    params?: JsonValue,
  ) => Promise<Result | MobileOsFallbackResult>;
  readonly notifications: MobileOsNamespaceApi;
  readonly haptics: MobileOsNamespaceApi;
  readonly clipboard: MobileOsNamespaceApi;
  readonly share: MobileOsNamespaceApi;
  readonly biometrics: MobileOsNamespaceApi;
  readonly camera: MobileOsNamespaceApi;
  readonly photos: MobileOsNamespaceApi;
  readonly location: MobileOsNamespaceApi;
  readonly calendar: MobileOsNamespaceApi;
  readonly contacts: MobileOsNamespaceApi;
  readonly sensors: MobileOsNamespaceApi;
  readonly filesystem: MobileOsNamespaceApi;
  readonly audio: MobileOsNamespaceApi;
  readonly widgets: MobileOsNamespaceApi;
  readonly intents: MobileOsNamespaceApi;
}

const MOBILE_OS_NAMESPACES: readonly MobileOsNamespace[] = [
  "notifications",
  "haptics",
  "clipboard",
  "share",
  "biometrics",
  "camera",
  "photos",
  "location",
  "calendar",
  "contacts",
  "sensors",
  "filesystem",
  "audio",
  "widgets",
  "intents",
];

export function getLinkedFalqOsNative(): FalqOsNativeModule | null {
  const g = globalThis as {
    readonly __FALQ_OS_NATIVE__?: unknown;
    readonly __FALQ_OS_BRIDGE__?: unknown;
  };
  if (g.__FALQ_OS_NATIVE__ && typeof g.__FALQ_OS_NATIVE__ === "object") {
    return g.__FALQ_OS_NATIVE__ as FalqOsNativeModule;
  }
  if (g.__FALQ_OS_BRIDGE__ && typeof g.__FALQ_OS_BRIDGE__ === "object") {
    return g.__FALQ_OS_BRIDGE__ as FalqOsNativeModule;
  }
  return null;
}

export function hasMobileOsCap(grantedCaps: ReadonlySet<string>, namespace: string): boolean {
  const normalized = namespace.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return (
    grantedCaps.has(normalized) ||
    grantedCaps.has(`os.${normalized}`) ||
    grantedCaps.has(`os_${normalized}`) ||
    grantedCaps.has(`mobile.${normalized}`) ||
    grantedCaps.has(`mobile_${normalized}`) ||
    grantedCaps.has("os.*") ||
    grantedCaps.has("mobile.*")
  );
}

export function createMobileOsProxy(
  extId: string,
  grantedCaps: ReadonlySet<string>,
  resolveNative: () => FalqOsNativeModule | null = getLinkedFalqOsNative,
): FalqMobileOsProxy {
  const frozenCaps: ReadonlySet<string> = new Set(grantedCaps);

  const invoke = async <Result = JsonValue>(
    namespace: string,
    method: string,
    params: JsonValue = null,
  ): Promise<Result | MobileOsFallbackResult> => {
    const capName = `os.${namespace}`;
    if (!hasMobileOsCap(frozenCaps, namespace)) {
      throw new MobileCapabilityDeniedError(capName, extId, `call os.${namespace}.${method}`);
    }
    const native = resolveNative();
    if (!native || typeof native.invoke !== "function") {
      return {
        ok: false,
        available: false,
        namespace,
        method,
        reason: "FalqOS native module is not linked in this build.",
      };
    }
    const raw = await native.invoke(namespace, method, JSON.stringify(params ?? null));
    if (typeof raw !== "string" || raw.length === 0) {
      return null as Result;
    }
    return JSON.parse(raw) as Result;
  };

  const namespaceApi = (namespace: MobileOsNamespace): MobileOsNamespaceApi =>
    Object.freeze({
      get available(): boolean {
        const native = resolveNative();
        return (
          hasMobileOsCap(frozenCaps, namespace) &&
          native !== null &&
          typeof native.invoke === "function"
        );
      },
      invoke: <Result = JsonValue>(method: string, params?: JsonValue) =>
        invoke<Result>(namespace, method, params),
    });

  const api: Record<string, unknown> = {
    get available(): boolean {
      const native = resolveNative();
      return native !== null && typeof native.invoke === "function";
    },
    capabilities: frozenCaps,
    invoke,
  };
  for (const ns of MOBILE_OS_NAMESPACES) {
    api[ns] = namespaceApi(ns);
  }
  return Object.freeze(api) as unknown as FalqMobileOsProxy;
}

export interface MobileNativeCoreAdapter {
  readonly abiVersion: () => number | null;
  readonly validateTheme: (id: string, json: string) => string | undefined;
  readonly validateLuaUi: (json: string) => string | undefined;
  readonly diffUnified: (oldText: string, newText: string, contextLines?: number) => string | null;
  readonly highlightJson: (code: string, lang: string) => string | null;
}

export interface MobileCoreServices {
  readonly vault: {
    readonly get: (key: string) => Promise<JsonValue>;
    readonly set: (key: string, value: JsonValue) => Promise<void>;
    readonly delete: (key: string) => Promise<void>;
    readonly list: (prefix?: string) => Promise<readonly string[]>;
  };
  readonly models: {
    readonly list: () => Promise<JsonValue>;
    readonly complete: (params: JsonValue) => Promise<JsonValue>;
  };
  readonly harnesses: {
    readonly list: () => Promise<JsonValue>;
    readonly run: (params: JsonValue) => Promise<JsonValue>;
  };
  readonly scheduler: {
    readonly list: () => Promise<JsonValue>;
    readonly schedule: (params: JsonValue) => Promise<JsonValue>;
    readonly cancel: (id: string) => Promise<void>;
  };
  readonly voice: {
    readonly speak: (text: string, options?: JsonValue) => Promise<JsonValue>;
    readonly transcribe: (params: JsonValue) => Promise<JsonValue>;
  };
  readonly push: {
    readonly send: (params: JsonValue) => Promise<JsonValue>;
    readonly status: () => Promise<JsonValue>;
  };
  readonly native: {
    readonly available: boolean;
    readonly abiVersion: () => number | null;
    readonly validateTheme: (id: string, json: string) => string | undefined;
    readonly validateLuaUi: (json: string) => string | undefined;
    readonly diffUnified: (oldText: string, newText: string, contextLines?: number) => string | null;
    readonly highlightJson: (code: string, lang: string) => string | null;
  };
}

export interface FalqMobilePluginSdk {
  readonly apiVersion: string;
  readonly extension: {
    readonly id: string;
    readonly versionHash: string;
  };

  readonly use: UseTopic;
  readonly rpc: <Result = JsonValue>(
    method: string,
    params?: JsonValue,
    options?: RpcOptions,
  ) => Promise<Result>;
  readonly db: {
    readonly query: (sql: string, params?: readonly JsonValue[]) => Promise<MobileDbResult>;
    readonly exec: (sql: string, params?: readonly JsonValue[]) => Promise<MobileDbResult>;
    readonly localQuery: (sql: string, params?: readonly JsonValue[]) => Promise<MobileDbResult>;
    readonly localExec: (sql: string, params?: readonly JsonValue[]) => Promise<MobileDbResult>;
  };
  readonly http: (path: string, init?: RequestInit) => Promise<Response>;
  readonly core: MobileCoreServices;
  readonly os: FalqMobileOsProxy;
  readonly live: FalqPluginLiveApi;

  readonly registerApp: (
    path: string,
    component: ComponentType<RouteComponentProps>,
    options?: { readonly chrome?: "app" | "full"; readonly title?: string },
  ) => Disposer;
  readonly registerPage: (
    path: string,
    component: ComponentType<RouteComponentProps>,
    options?: { readonly title?: string },
  ) => Disposer;
  readonly registerSlot: <Id extends SlotId>(
    slot: Slot<Id>,
    contribution: SlotContributionMap[Id],
    options?: SlotOptions,
  ) => Disposer;
  readonly wrapToken: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => Disposer;
  readonly replaceToken: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => Disposer;
  readonly wrap: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => Disposer;
  readonly replace: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => Disposer;
  readonly registerOverlay: <Props extends object = Record<never, never>>(
    id: string,
    component: ComponentType<ModalComponentProps<Props>>,
  ) => ModalHandle<Props>;
  readonly registerModal: <Props extends object = Record<never, never>>(
    id: string,
    component: ComponentType<ModalComponentProps<Props>>,
  ) => ModalHandle<Props>;
  readonly registerCommand: (command: CommandDefinition) => Disposer;
  readonly registerToolCard: (
    toolName: string,
    component: TokenComponent<"renderer.toolCard">,
    options?: PriorityOptions,
  ) => Disposer;
  readonly registerBlockRenderer: (
    language: string,
    component: TokenComponent<"renderer.codeBlock">,
    options?: PriorityOptions,
  ) => Disposer;
  readonly registerFileViewer: (
    extension: string,
    component: TokenComponent<"renderer.fileViewer">,
    options?: PriorityOptions,
  ) => Disposer;
  readonly pageSlot: <Value extends JsonValue>(key: string, initial: Value) => PageSlot<Value>;
}

export interface CreateMobilePluginSdkParams {
  readonly registrations: ExtensionRegistrations;
  readonly rawCaps: ReadonlySet<string>;
  readonly pageSlots: PageSlotStore;
  readonly topics: MobileTopicStore;
  readonly transport: MobileExtensionTransport;
  readonly resolveOsNative?: () => FalqOsNativeModule | null;
  readonly resolveCoreNative?: () => MobileNativeCoreAdapter | null;
  readonly onLocalExec?: (extId: string, sql: string, params: readonly JsonValue[]) => void;
}

export function createBoundLiveApi(extId: string): FalqPluginLiveApi {
  const activeLiveEnv = () => {
    for (const env of falqEnvironments.values()) {
      if (env.liveBridge || env.liveClient) return env;
    }
    return undefined;
  };
  return Object.freeze<FalqPluginLiveApi>({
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
}

export function createMobilePluginSdk({
  registrations,
  rawCaps,
  pageSlots,
  topics,
  transport,
  resolveOsNative,
  resolveCoreNative,
  onLocalExec,
}: CreateMobilePluginSdkParams): FalqMobilePluginSdk {
  const { id: extId, versionHash } = registrations.meta;
  const useTopic = topics.createUseTopic();
  const osProxy = createMobileOsProxy(extId, rawCaps, resolveOsNative);
  const getCoreNative = resolveCoreNative ?? (() => null);

  const requireStdCap = (cap: ExtensionCapability, action: string): void => {
    if (!registrations.meta.caps.has(cap)) {
      throw new CapabilityDeniedError(cap, extId, action);
    }
  };

  const requireRawCap = (cap: string, action: string): void => {
    if (!rawCaps.has(cap) && !registrations.meta.caps.has(cap as ExtensionCapability)) {
      throw new MobileCapabilityDeniedError(cap, extId, action);
    }
  };

  const core: MobileCoreServices = Object.freeze({
    vault: Object.freeze({
      get: async (key: string) => {
        requireStdCap("vault", "read sdk.core.vault");
        return transport.coreCall(extId, "vault", "get", { key });
      },
      set: async (key: string, value: JsonValue) => {
        requireStdCap("vault", "write sdk.core.vault");
        await transport.coreCall(extId, "vault", "set", { key, value });
      },
      delete: async (key: string) => {
        requireStdCap("vault", "delete from sdk.core.vault");
        await transport.coreCall(extId, "vault", "delete", { key });
      },
      list: async (prefix = "") => {
        requireStdCap("vault", "list sdk.core.vault");
        const res = await transport.coreCall(extId, "vault", "list", { prefix });
        return Array.isArray(res) ? res.filter((v): v is string => typeof v === "string") : [];
      },
    }),
    models: Object.freeze({
      list: () => transport.coreCall(extId, "models", "list"),
      complete: (params: JsonValue) => transport.coreCall(extId, "models", "complete", params),
    }),
    harnesses: Object.freeze({
      list: () => transport.coreCall(extId, "harnesses", "list"),
      run: (params: JsonValue) => transport.coreCall(extId, "harnesses", "run", params),
    }),
    scheduler: Object.freeze({
      list: () => transport.coreCall(extId, "scheduler", "list"),
      schedule: (params: JsonValue) => transport.coreCall(extId, "scheduler", "schedule", params),
      cancel: async (id: string) => {
        await transport.coreCall(extId, "scheduler", "cancel", { id });
      },
    }),
    voice: Object.freeze({
      speak: (text: string, options: JsonValue = null) =>
        transport.coreCall(extId, "voice", "speak", { text, options }),
      transcribe: (params: JsonValue) => transport.coreCall(extId, "voice", "transcribe", params),
    }),
    push: Object.freeze({
      send: (params: JsonValue) => transport.coreCall(extId, "push", "send", params),
      status: () => transport.coreCall(extId, "push", "status"),
    }),
    native: Object.freeze({
      get available(): boolean {
        return getCoreNative() !== null;
      },
      abiVersion: () => getCoreNative()?.abiVersion() ?? null,
      validateTheme: (id: string, json: string) => getCoreNative()?.validateTheme(id, json),
      validateLuaUi: (json: string) => getCoreNative()?.validateLuaUi(json),
      diffUnified: (oldText: string, newText: string, contextLines = 3) =>
        getCoreNative()?.diffUnified(oldText, newText, contextLines) ?? null,
      highlightJson: (code: string, lang: string) =>
        getCoreNative()?.highlightJson(code, lang) ?? null,
    }),
  });

  const wrapLayer = <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => registrations.addLayer("wrap", token, component, options);

  const replaceLayer = <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => registrations.addLayer("replace", token, component, options);

  const registerOverlay = <Props extends object = Record<never, never>>(
    id: string,
    component: ComponentType<ModalComponentProps<Props>>,
  ) => registrations.addModal(id, component);

  const resolveOs = resolveOsNative ?? getLinkedFalqOsNative;

  const parseLocalQueryResult = (raw: string): MobileDbResult => {
    if (!raw || raw.trim().length === 0) return { rows: [] };
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return { rows: parsed as readonly Readonly<Record<string, JsonValue>>[] };
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as Record<string, unknown>).rows)
    ) {
      return {
        rows: (parsed as Record<string, unknown>).rows as readonly Readonly<
          Record<string, JsonValue>
        >[],
      };
    }
    return { rows: [] };
  };

  const parseLocalExecResult = (raw: string): MobileDbResult => {
    if (!raw || raw.trim().length === 0) return { rows: [] };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { rows: [] };
    }
    const rec = parsed as Record<string, unknown>;
    const rows = Array.isArray(rec.rows)
      ? (rec.rows as readonly Readonly<Record<string, JsonValue>>[])
      : [];
    const rowsAffected =
      typeof rec.rowsAffected === "number"
        ? rec.rowsAffected
        : typeof rec.changes === "number"
          ? rec.changes
          : undefined;
    const lastInsertRowid =
      typeof rec.lastInsertRowid === "number"
        ? rec.lastInsertRowid
        : typeof rec.lastInsertRowId === "number"
          ? rec.lastInsertRowId
          : undefined;
    return {
      rows,
      ...(rowsAffected === undefined ? {} : { rowsAffected }),
      ...(lastInsertRowid === undefined ? {} : { lastInsertRowid }),
    };
  };

  const requireLocalDbCap = (action: string): void => {
    if (
      rawCaps.has("db") ||
      rawCaps.has("local_db") ||
      rawCaps.has("sqlite") ||
      registrations.meta.caps.has("kv")
    ) {
      return;
    }
    requireRawCap("db", action);
  };

  return Object.freeze<FalqMobilePluginSdk>({
    apiVersion: API_VERSION,
    extension: Object.freeze({ id: extId, versionHash }),

    use: useTopic,
    rpc: async <Result = JsonValue>(
      method: string,
      params: JsonValue = null,
      options: RpcOptions = {},
    ) => (await transport.rpc(extId, method, params, options.signal)) as Result,
    db: Object.freeze({
      query: async (sql: string, params: readonly JsonValue[] = []) => {
        if (rawCaps.has("db") || registrations.meta.caps.has("kv")) {
          return transport.dbQuery(extId, sql, params);
        }
        requireRawCap("db", "run sdk.db.query");
        return transport.dbQuery(extId, sql, params);
      },
      exec: async (sql: string, params: readonly JsonValue[] = []) => {
        if (rawCaps.has("db") || registrations.meta.caps.has("kv")) {
          return transport.dbExec(extId, sql, params);
        }
        requireRawCap("db", "run sdk.db.exec");
        return transport.dbExec(extId, sql, params);
      },
      localQuery: async (sql: string, params: readonly JsonValue[] = []) => {
        requireLocalDbCap("run sdk.db.localQuery");
        const native = resolveOs();
        const queryFn = native?.localDbQuery ?? native?.queryModeDb;
        if (!native || typeof queryFn !== "function") {
          throw new LocalDbUnavailableError(extId, "localQuery");
        }
        const raw = await queryFn.call(native, extId, sql, JSON.stringify(params));
        return parseLocalQueryResult(raw);
      },
      localExec: async (sql: string, params: readonly JsonValue[] = []) => {
        requireLocalDbCap("run sdk.db.localExec");
        const native = resolveOs();
        const execFn = native?.localDbExec ?? native?.execModeDb;
        if (!native || typeof execFn !== "function") {
          throw new LocalDbUnavailableError(extId, "localExec");
        }
        const raw = await execFn.call(native, extId, sql, JSON.stringify(params));
        const result = parseLocalExecResult(raw);
        onLocalExec?.(extId, sql, params);
        return result;
      },
    }),
    http: async (path: string, init?: RequestInit) => {
      requireStdCap("http", "use sdk.http");
      return transport.http(extId, path, init);
    },
    core,
    os: osProxy,
    live: createBoundLiveApi(extId),

    registerApp: (path, component, options) =>
      registrations.addRoute("app", path, component, options),
    registerPage: (path, component, options) =>
      registrations.addRoute("page", path, component, options),
    registerSlot: (slot, contribution, options) =>
      registrations.addSlot(slot, contribution, options),
    wrapToken: wrapLayer,
    replaceToken: replaceLayer,
    wrap: wrapLayer,
    replace: replaceLayer,
    registerOverlay,
    registerModal: registerOverlay,
    registerCommand: (command) => registrations.addCommand(command),
    registerToolCard: (key, component, options) =>
      registrations.addLayer("replace", Tokens.ToolCard, component, { ...options, key }),
    registerBlockRenderer: (key, component, options) =>
      registrations.addLayer("replace", Tokens.CodeBlock, component, { ...options, key }),
    registerFileViewer: (key, component, options) =>
      registrations.addLayer("replace", Tokens.FileViewer, component, { ...options, key }),
    pageSlot: <Value extends JsonValue>(key: string, initial: Value) =>
      createPageSlot(pageSlots, extId, key, initial),
  });
}

let activeMobileSetupSdk: FalqMobilePluginSdk | null = null;

export function getActiveMobileSetupSdk(): FalqMobilePluginSdk | null {
  return activeMobileSetupSdk;
}

export async function runWithMobileSdkContext<T>(
  sdk: FalqMobilePluginSdk,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = activeMobileSetupSdk;
  activeMobileSetupSdk = sdk;
  try {
    return await fn();
  } finally {
    activeMobileSetupSdk = previous;
  }
}

export type MobilePluginSetup = (
  sdk: FalqMobilePluginSdk,
) => void | Disposer | Promise<void | Disposer>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractMobilePluginSetup(exported: unknown): MobilePluginSetup {
  if (typeof exported === "function") return exported as MobilePluginSetup;
  if (isPlainRecord(exported)) {
    if (typeof exported.setup === "function") return exported.setup as MobilePluginSetup;
    if (typeof exported.default === "function") return exported.default as MobilePluginSetup;
    if (isPlainRecord(exported.default) && typeof exported.default.setup === "function") {
      return exported.default.setup as MobilePluginSetup;
    }
  }
  throw new Error("Mobile extension bundle did not export a setup function or definePlugin(...).");
}

export function evaluateMobileBundleWithGlobal(
  code: string,
  sdkGlobal: unknown,
): MobilePluginSetup {
  const wrapper = new Function(
    "__FALQ_MOBILE_SDK__",
    `
      const exports = {};
      const module = { exports };
      const __result = (function(__FALQ_MOBILE_SDK__, module, exports) {
        ${code}
      })(__FALQ_MOBILE_SDK__, module, exports);
      return __result !== undefined ? __result : module.exports;
    `,
  ) as (globalSdk: unknown) => unknown;
  return extractMobilePluginSetup(wrapper(sdkGlobal));
}
