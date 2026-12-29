import { falqEnvironments } from "@falq/client-runtime/falq";
import { createPageSlot, type ExtensionRegistrations, type PageSlotStore } from "@falq/client-runtime/plugins";
import * as FalqSdk from "@falq/sdk";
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
  type TopicMap,
  useLiveQuery,
  useLiveRow,
  usePreference,
  usePreHold,
  type UseTopic,
} from "@falq/sdk";
import * as NitroUiCore from "nitro-ui-core";
import * as React from "react";
import { type ComponentType, useSyncExternalStore } from "react";
import * as ReactJsxDevRuntime from "react/jsx-dev-runtime";
import * as ReactJsxRuntime from "react/jsx-runtime";

import { getFalqCoreNative } from "./falqBridge.ts";
import { ensureFalqOsSingleton } from "./falqOsSingleton.ts";

/**
 * Capability-gated mobile OS namespaces exposed via `@falq/mobile-os` and `sdk.os`.
 * When `FalqOS` native module is not yet linked, calls return a structured unavailable fallback.
 */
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

declare global {
  var __FALQ_MOBILE_SDK__: FalqMobileSdkGlobal | undefined;
  var __FALQ_OS_NATIVE__: FalqOsNativeModule | undefined;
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

function getLinkedFalqOsNative(): FalqOsNativeModule | null {
  const fromNative = globalThis.__FALQ_OS_NATIVE__;
  if (fromNative && typeof fromNative === "object") {
    return fromNative;
  }
  const fromBridge = (globalThis as { readonly __FALQ_OS_BRIDGE__?: unknown }).__FALQ_OS_BRIDGE__;
  if (fromBridge && typeof fromBridge === "object") {
    return fromBridge as FalqOsNativeModule;
  }
  return null;
}

/**
 * Checks whether an extension's raw `[caps]` grant a mobile OS namespace.
 * Accepts `camera`, `os.camera`, `mobile.camera`, `os_camera`, or wildcard `os.*` / `mobile.*`.
 */
export function hasMobileOsCap(
  grantedCaps: ReadonlySet<string>,
  namespace: string,
): boolean {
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

/** Creates a capability-gated `@falq/mobile-os` proxy scoped to one extension's `[caps]`. */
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
        return hasMobileOsCap(frozenCaps, namespace) && native !== null && typeof native.invoke === "function";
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

/** DOM-free reactive topic store backing `sdk.use(...)` on mobile. */
export class MobileTopicStore {
  readonly #values = new Map<string, unknown>();
  readonly #listeners = new Map<string, Set<() => void>>();

  constructor(initial?: Partial<TopicMap>) {
    if (initial) {
      for (const [key, value] of Object.entries(initial)) {
        this.#values.set(key, value);
      }
    }
  }

  get(topic: string): unknown {
    return this.#values.get(topic);
  }

  publish(topic: string, value: unknown): void {
    if (Object.is(this.#values.get(topic), value)) return;
    this.#values.set(topic, value);
    const set = this.#listeners.get(topic);
    if (!set) return;
    for (const listener of Array.from(set)) listener();
  }

  subscribe(topic: string, listener: () => void): Disposer {
    let set = this.#listeners.get(topic);
    if (!set) {
      set = new Set();
      this.#listeners.set(topic, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.#listeners.delete(topic);
    };
  }

  createUseTopic(): UseTopic {
    const store = this;
    function useTopic(topic: string, selector?: (value: unknown) => unknown): unknown {
      const value = useSyncExternalStore(
        (onStoreChange) => store.subscribe(topic, onStoreChange),
        () => store.get(topic),
        () => store.get(topic),
      );
      return selector ? selector(value) : value;
    }
    return useTopic as UseTopic;
  }
}

export interface MobileDbResult {
  readonly rows: readonly Readonly<Record<string, JsonValue>>[];
  readonly rowsAffected?: number | undefined;
  readonly lastInsertRowid?: number | undefined;
}

export interface MobileExtensionTransport {
  readonly rpc: (
    extId: string,
    method: string,
    params?: JsonValue,
    signal?: AbortSignal,
  ) => Promise<JsonValue>;
  readonly dbQuery: (
    extId: string,
    sql: string,
    params?: readonly JsonValue[],
  ) => Promise<MobileDbResult>;
  readonly dbExec: (
    extId: string,
    sql: string,
    params?: readonly JsonValue[],
  ) => Promise<MobileDbResult>;
  readonly http: (extId: string, path: string, init?: RequestInit) => Promise<Response>;
  readonly coreCall: (
    extId: string,
    service: "vault" | "models" | "harnesses" | "scheduler" | "voice" | "push",
    method: string,
    params?: JsonValue,
  ) => Promise<JsonValue>;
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

/** Scoped per-extension Mobile SDK handed to an extension's `setup(sdk)`. */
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
  /** Bound LiveGrid (`useLiveQuery`, `useLiveRow`, `usePreHold`), declarative preferences, & TS plugin actions. */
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
  /** Alias for `wrapToken` (parity with `@falq/sdk`). */
  readonly wrap: <Id extends TokenId>(
    token: Token<Id>,
    component: TokenComponent<Id>,
    options?: { readonly key?: string | undefined; readonly priority?: number | undefined },
  ) => Disposer;
  /** Alias for `replaceToken` (parity with `@falq/sdk`). */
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
  readonly onLocalExec?: (extId: string, sql: string, params: readonly JsonValue[]) => void;
}

/** Creates the scoped `sdk` instance for one extension version. */
export function createMobilePluginSdk({
  registrations,
  rawCaps,
  pageSlots,
  topics,
  transport,
  resolveOsNative,
  onLocalExec,
}: CreateMobilePluginSdkParams): FalqMobilePluginSdk {
  const { id: extId, versionHash } = registrations.meta;
  const useTopic = topics.createUseTopic();
  const osProxy = createMobileOsProxy(extId, rawCaps, resolveOsNative);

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
        return getFalqCoreNative() !== null;
      },
      abiVersion: () => {
        const native = getFalqCoreNative();
        return native ? native.abiVersion() : null;
      },
      validateTheme: (id: string, json: string) => {
        const native = getFalqCoreNative();
        return native ? native.validateTheme(id, json) : undefined;
      },
      validateLuaUi: (json: string) => {
        const native = getFalqCoreNative();
        return native ? native.validateLuaUi(json) : undefined;
      },
      diffUnified: (oldText: string, newText: string, contextLines = 3) => {
        const native = getFalqCoreNative();
        return native ? native.diffUnified(oldText, newText, contextLines) : null;
      },
      highlightJson: (code: string, lang: string) => {
        const native = getFalqCoreNative();
        return native ? native.highlightJson(code, lang) : null;
      },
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
    if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>).rows)) {
      return {
        rows: (parsed as Record<string, unknown>).rows as readonly Readonly<Record<string, JsonValue>>[],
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
    live: liveApi,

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

/** Sealed host global exposed to mobile extension bundles via `globalThis.__FALQ_MOBILE_SDK__`. */
export interface FalqMobileSdkGlobal {
  readonly apiVersion: string;
  readonly React: typeof React;
  readonly ReactJsxRuntime: typeof ReactJsxRuntime;
  readonly ReactJsxDevRuntime: typeof ReactJsxDevRuntime;
  readonly NitroUiCore: typeof NitroUiCore;
  readonly sdk: typeof FalqSdk;
  readonly mobileOs: FalqMobileOsProxy;
  readonly react: typeof React;
  readonly "react/jsx-runtime": typeof ReactJsxRuntime;
  readonly "react/jsx-dev-runtime": typeof ReactJsxDevRuntime;
  readonly "nitro-ui-core": typeof NitroUiCore;
  readonly "@falq/sdk": typeof FalqSdk;
  readonly "@falq/mobile-os": FalqMobileOsProxy;
  readonly createSdk: (extId: string) => FalqMobilePluginSdk;
}

let activeSetupSdk: FalqMobilePluginSdk | null = null;

/** Runs `fn` while `globalThis.__FALQ_MOBILE_SDK__.createSdk(sdk.extension.id)` is bound to `sdk`. */
export async function runWithMobileSdkContext<T>(
  sdk: FalqMobilePluginSdk,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = activeSetupSdk;
  activeSetupSdk = sdk;
  try {
    return await fn();
  } finally {
    activeSetupSdk = previous;
  }
}

/**
 * Installs and freezes `globalThis.__FALQ_MOBILE_SDK__` as a non-writable, non-configurable
 * property so extension bundles share the host's exact React/Nitro/SDK instances and cannot tamper
 * with the global.
 */
export function installMobileSdkGlobal(): FalqMobileSdkGlobal {
  ensureFalqOsSingleton();
  if (globalThis.__FALQ_MOBILE_SDK__) return globalThis.__FALQ_MOBILE_SDK__;

  const jsxDevRuntime: typeof ReactJsxDevRuntime = Object.freeze({
    ...ReactJsxDevRuntime,
    jsxDEV:
      ReactJsxDevRuntime.jsxDEV ??
      ((type: React.ElementType, props: object, key?: React.Key) =>
        ReactJsxRuntime.jsx(type, props, key)),
  });

  // Dynamic capability-gated proxy for direct `import ... from "@falq/mobile-os"` in extension bundles:
  // routes to the currently active setup extension's scoped `sdk.os`, or denies outside setup.
  const defaultDeniedOs = createMobileOsProxy("unknown", new Set());
  const contextualOsProxy: FalqMobileOsProxy = new Proxy(defaultDeniedOs, {
    get(_target, prop, receiver) {
      const target = activeSetupSdk?.os ?? defaultDeniedOs;
      return Reflect.get(target, prop, receiver);
    },
  });

  const value: FalqMobileSdkGlobal = Object.freeze<FalqMobileSdkGlobal>({
    apiVersion: API_VERSION,
    React,
    ReactJsxRuntime,
    ReactJsxDevRuntime: jsxDevRuntime,
    NitroUiCore,
    sdk: FalqSdk,
    mobileOs: contextualOsProxy,
    react: React,
    "react/jsx-runtime": ReactJsxRuntime,
    "react/jsx-dev-runtime": jsxDevRuntime,
    "nitro-ui-core": NitroUiCore,
    "@falq/sdk": FalqSdk,
    "@falq/mobile-os": contextualOsProxy,
    createSdk: (extId: string) => {
      if (activeSetupSdk?.extension.id !== extId) {
        throw new Error(`createSdk("${extId}") only works while that extension's setup runs.`);
      }
      return activeSetupSdk;
    },
  });

  Object.defineProperty(globalThis, "__FALQ_MOBILE_SDK__", {
    value,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return value;
}
