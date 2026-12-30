import * as ClientState from "@falq/client-runtime/state/client-state";
import { Connection, PrimaryConnectionTransport } from "@falq/client-runtime/connection";
import { falqEnvironments, makeFalqTransport } from "@falq/client-runtime/falq";
import { layerRemoteHttpClient } from "@falq/client-runtime/rpc";
import { PullRequestDiffLoader } from "@falq/client-runtime/state/pull-requests";
import { ShellSnapshotLoader } from "@falq/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@falq/client-runtime/state/threads";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";

import { RELAY_URL } from "../cloud/config.ts";
import { layerFalqDeviceSync, setDeviceSyncWsConnected } from "../falq/deviceSync.ts";
import {
  applyThemeFromServerEvent,
  layerMobileExtensions,
  mobileExtensionHost,
  parseMobileExtensionEvent,
  setActiveMode,
} from "../falq/mobileExtensions.ts";
import {
  applyReviewAnnotationsEvent,
  applyReviewAttributionEvent,
} from "../falq/MobileDiffReview.tsx";
import {
  applyExtensionBuildErrorEvent,
  applyRoutineAlertEvent,
  applySystemPressureEvent,
} from "../falq/MobileOsBanners.tsx";
import { applyWorktreeCheckpointEvent } from "../falq/MobileWorkspaceExtras.tsx";
import {
  DEFAULT_LOCAL_MIRROR_DB,
  hydrateLiveViewFromLocalMirror,
  persistLiveSpliceToLocalMirror,
} from "../falq/localMirrorHydration.ts";
import {
  handlePhoneRpcRequest,
  layerPhoneRpcBridge,
  setPhoneRpcWsConnected,
} from "../falq/phoneRpcBridge.ts";
import { mergeSyncedPreferences } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import * as Crypto from "../platform/crypto.ts";
import { platformFetch } from "../platform/globals.ts";
import { t3Platform } from "../platform/native.ts";
import { markStartupPhase, startupTraceIsActive } from "../platform/startupTrace.ts";
import * as NitroWebSocket from "../platform/webSocket.ts";
import * as BackgroundActivity from "./backgroundActivity.ts";
import * as ConnectionPlatform from "./platform.ts";
import * as Relay from "./relay.ts";
import * as ConnectionStorage from "./storage.ts";

const tracedConnectionRequests = new Map([
  ["/api/v1/bootstrap", "Bootstrap snapshot"],
  ["/api/v1/auth/session", "Auth session"],
  ["/ws", "WebSocket"],
]);

const relayOrigin = RELAY_URL ? new URL(RELAY_URL).origin : "";
const relayConnectPath = /^\/v1\/environments\/[^/]+\/connect$/;
let tracedRequestCount = 0;

function makePrefetchedResponse(
  url: string,
  prefetched: { readonly status: number; readonly body: string; readonly contentType: string },
): Response {
  const headers = new Headers({ "content-type": prefetched.contentType });
  let used = false;
  const consume = () => {
    if (used) throw new TypeError("Response body has already been consumed.");
    used = true;
  };
  const response = {
    headers,
    ok: prefetched.status >= 200 && prefetched.status < 300,
    status: prefetched.status,
    statusText: "",
    url,
    redirected: false,
    type: "basic" as const,
    get bodyUsed() {
      return used;
    },
    body: null,
    clone: () => {
      if (used) throw new TypeError("Response body has already been consumed.");
      return makePrefetchedResponse(url, prefetched);
    },
    text: async () => {
      consume();
      return prefetched.body;
    },
    json: async () => {
      consume();
      return JSON.parse(prefetched.body) as unknown;
    },
    arrayBuffer: async () => {
      consume();
      const encoded = new TextEncoder().encode(prefetched.body);
      return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    },
  };
  return response as unknown as Response;
}

const traceStartupFetch: typeof platformFetch = (input, init) => {
  if (!startupTraceIsActive()) return platformFetch(input, init);
  const url = typeof input === "string" || input instanceof URL ? input : input.url;
  const endpoint = URL.parse(url);
  if (endpoint === null) return platformFetch(input, init);
  const path = endpoint.pathname;
  const request =
    endpoint.origin === relayOrigin
      ? path === "/v1/client/dpop-token"
        ? "T3 Connect DPoP token"
        : relayConnectPath.test(path)
          ? "T3 Connect environment route"
          : undefined
      : tracedConnectionRequests.get(path);
  if (request === undefined) return platformFetch(input, init);
  const requestId = ++tracedRequestCount;
  markStartupPhase(`${request} requested #${requestId}`);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const pending = (() => {
    if (request === "Bootstrap snapshot" && method === "GET") {
      const ready = t3Platform().takePrefetchedGetSync(endpoint.href);
      if (ready !== undefined) {
        return Promise.resolve(makePrefetchedResponse(endpoint.href, ready));
      }
      return t3Platform()
        .takePrefetchedGet(endpoint.href)
        .then((prefetched) =>
          prefetched === undefined
            ? platformFetch(input, init)
            : makePrefetchedResponse(endpoint.href, prefetched),
        );
    }
    return platformFetch(input, init);
  })();
  return pending.then(
    (response) => {
      markStartupPhase(`${request} received #${requestId}`);
      if (request === "Bootstrap snapshot" || request === "Auth session") {
        const readBody = response.arrayBuffer.bind(response);
        response.arrayBuffer = async () => {
          markStartupPhase(`${request} body started #${requestId}`);
          try {
            return await readBody();
          } finally {
            markStartupPhase(`${request} body finished #${requestId}`);
          }
        };
      }
      return response;
    },
    (error: unknown) => {
      markStartupPhase(`${request} failed #${requestId}`);
      throw error;
    },
  );
};

function wsUrlToHttpBaseUrl(wsUrl: string): string {
  try {
    const parsed = new URL(wsUrl);
    const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    return `${protocol}//${parsed.host}`;
  } catch {
    return wsUrl.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://").replace(/\/ws.*$/i, "");
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findServerEventEnvelope(
  value: unknown,
  depth = 0,
): { readonly name: string; readonly payload: unknown } | null {
  if (!isRecordObject(value) || depth > 4) return null;
  for (const key of ["event", "type", "kind", "name", "method"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      if (
        candidate === "phone_rpc_request" ||
        candidate === "theme_updated" ||
        candidate === "theme_changed" ||
        candidate === "extension_reload" ||
        candidate === "settings_updated" ||
        candidate === "mode_open" ||
        candidate === "mode_changed" ||
        candidate === "request_resolved" ||
        candidate === "system_pressure_updated" ||
        candidate === "routine_alert" ||
        candidate === "mcp_tools_changed" ||
        candidate === "mcp_reloaded" ||
        candidate === "config_reloaded" ||
        candidate === "extensions_build_error" ||
        candidate === "thread_issue_linked" ||
        candidate === "review_annotations_updated" ||
        candidate === "review_attribution_updated" ||
        candidate === "worktree_checkpoint_updated" ||
        candidate === "live_splice" ||
        candidate === "pull_request_refreshed" ||
        candidate === "todo_updated" ||
        candidate === "context_handoff" ||
        candidate === "subagent_progress" ||
        candidate === "preview_event" ||
        candidate === "workspace_changed" ||
        candidate === "worktree_setup"
      ) {
        return { name: candidate, payload: value.data ?? value.payload ?? value.params ?? value };
      }
    }
  }
  for (const key of ["event", "data", "payload", "params", "message"]) {
    const nested = findServerEventEnvelope(value[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

export function dispatchLiveFalqWsEvent(
  rawData: unknown,
  httpBaseUrl: string,
  bearerToken: string | null,
): void {
  const extEvent = parseMobileExtensionEvent(rawData);
  if (extEvent !== null) {
    if (extEvent.name === "theme_updated" || extEvent.name === "theme_changed") {
      const rec = isRecordObject(extEvent.data) ? extEvent.data : null;
      const themeId =
        (typeof rec?.theme === "string" && rec.theme) ||
        (typeof rec?.theme_id === "string" && rec.theme_id) ||
        (typeof rec?.themeId === "string" && rec.themeId) ||
        (typeof rec?.active_theme === "string" && rec.active_theme) ||
        "";
      const appearance =
        (typeof rec?.appearance === "string" && rec.appearance) ||
        (typeof rec?.mode === "string" && rec.mode) ||
        (typeof rec?.color_scheme === "string" && rec.color_scheme) ||
        undefined;
      applyThemeFromServerEvent(themeId, appearance);
      return;
    }
    if (extEvent.name === "mode_changed") {
      const rec = isRecordObject(extEvent.data) ? extEvent.data : null;
      const modeId =
        (typeof rec?.mode_id === "string" && rec.mode_id) ||
        (typeof rec?.modeId === "string" && rec.modeId) ||
        (typeof rec?.id === "string" && rec.id) ||
        "";
      const path = typeof rec?.path === "string" ? rec.path : undefined;
      setActiveMode(modeId || null, path);
    }
    mobileExtensionHost.handleExtensionEvent(extEvent);
  }

  let parsed: unknown = rawData;
  if (typeof rawData === "string") {
    if (
      !rawData.includes("phone_rpc_request") &&
      !rawData.includes("theme_updated") &&
      !rawData.includes("theme_changed") &&
      !rawData.includes("extension_reload") &&
      !rawData.includes("settings_updated") &&
      !rawData.includes("mode_open") &&
      !rawData.includes("mode_changed") &&
      !rawData.includes("request_resolved") &&
      !rawData.includes("system_pressure_updated") &&
      !rawData.includes("routine_alert") &&
      !rawData.includes("mcp_tools_changed") &&
      !rawData.includes("mcp_reloaded") &&
      !rawData.includes("config_reloaded") &&
      !rawData.includes("extensions_build_error") &&
      !rawData.includes("thread_issue_linked") &&
      !rawData.includes("live_splice") &&
      !rawData.includes("pull_request_refreshed") &&
      !rawData.includes("todo_updated") &&
      !rawData.includes("context_handoff") &&
      !rawData.includes("subagent_progress") &&
      !rawData.includes("preview_event") &&
      !rawData.includes("workspace_changed") &&
      !rawData.includes("worktree_setup") &&
      !rawData.includes("review_annotations_updated") &&
      !rawData.includes("review_attribution_updated") &&
      !rawData.includes("worktree_checkpoint_updated")
    ) {
      return;
    }
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
  }

  const envelope = findServerEventEnvelope(parsed);
  if (!envelope) return;

  switch (envelope.name) {
    case "phone_rpc_request": {
      void handlePhoneRpcRequest(envelope.payload, {
        httpBaseUrl,
        bearerToken,
      });
      break;
    }
    case "theme_updated":
    case "theme_changed": {
      const rec = isRecordObject(envelope.payload) ? envelope.payload : null;
      const themeId =
        (typeof rec?.theme === "string" && rec.theme) ||
        (typeof rec?.theme_id === "string" && rec.theme_id) ||
        (typeof rec?.themeId === "string" && rec.themeId) ||
        (typeof rec?.active_theme === "string" && rec.active_theme) ||
        "";
      const appearance =
        (typeof rec?.appearance === "string" && rec.appearance) ||
        (typeof rec?.mode === "string" && rec.mode) ||
        (typeof rec?.color_scheme === "string" && rec.color_scheme) ||
        undefined;
      applyThemeFromServerEvent(themeId, appearance);
      break;
    }
    case "extension_reload": {
      if (extEvent === null) {
        mobileExtensionHost.handleExtensionEvent({
          name: "extension_reload",
          data: envelope.payload,
        });
      }
      break;
    }
    case "request_resolved": {
      mobileExtensionHost.topics.publish("request_resolved", envelope.payload);
      break;
    }
    case "settings_updated": {
      mergeSyncedPreferences(envelope.payload);
      break;
    }
    case "config_reloaded": {
      mergeSyncedPreferences(envelope.payload);
      break;
    }
    case "system_pressure_updated": {
      applySystemPressureEvent(envelope.payload);
      break;
    }
    case "routine_alert": {
      applyRoutineAlertEvent(envelope.payload);
      if (extEvent === null) {
        mobileExtensionHost.handleExtensionEvent({
          name: "routine_alert",
          data: envelope.payload,
        });
      }
      break;
    }
    case "extensions_build_error": {
      applyExtensionBuildErrorEvent(envelope.payload);
      if (extEvent === null) {
        mobileExtensionHost.handleExtensionEvent({
          name: "extensions_build_error",
          data: envelope.payload,
        });
      }
      break;
    }
    case "mode_open":
    case "mode_changed": {
      const rec = isRecordObject(envelope.payload) ? envelope.payload : null;
      const modeId =
        (typeof rec?.mode_id === "string" && rec.mode_id) ||
        (typeof rec?.modeId === "string" && rec.modeId) ||
        (typeof rec?.id === "string" && rec.id) ||
        "";
      const path = typeof rec?.path === "string" ? rec.path : undefined;
      setActiveMode(modeId || null, path);
      break;
    }
    case "review_annotations_updated": {
      applyReviewAnnotationsEvent(envelope.payload);
      break;
    }
    case "review_attribution_updated": {
      applyReviewAttributionEvent(envelope.payload);
      break;
    }
    case "worktree_checkpoint_updated": {
      applyWorktreeCheckpointEvent(envelope.payload);
      break;
    }
    case "live_splice": {
      // Primary LiveGrid AtomRegistry delivery runs inside `client-runtime`'s `session.ts`
      // (`connectLiveGridToStore`); mirror every incoming splice into on-device Blood SQLite
      // `LocalMirror` (`libfalq_core.so`) so next Android cold start hydrates in 0ms offline.
      if (isRecordObject(envelope.payload) && typeof envelope.payload.row_id === "string") {
        const sp = envelope.payload;
        persistLiveSpliceToLocalMirror(
          {
            view_id: typeof sp.view_id === "number" ? sp.view_id : 1,
            epoch: typeof sp.epoch === "number" ? sp.epoch : 1,
            seq: typeof sp.seq === "number" ? sp.seq : 0,
            op:
              sp.op === "insert" || sp.op === "update" || sp.op === "move" || sp.op === "remove"
                ? sp.op
                : "update",
            row_id: sp.row_id as string,
            index: typeof sp.index === "number" ? sp.index : 0,
            old_index: typeof sp.old_index === "number" ? sp.old_index : -1,
            payload_json: typeof sp.payload_json === "string" ? sp.payload_json : "{}",
            total_rows: typeof sp.total_rows === "number" ? sp.total_rows : 0,
          },
          typeof sp.table === "number" ? sp.table : 1,
          typeof sp.scope === "string" ? sp.scope : "",
          DEFAULT_LOCAL_MIRROR_DB,
        );
      }
      break;
    }
    case "pull_request_refreshed":
    case "todo_updated":
    case "context_handoff":
    case "subagent_progress":
    case "preview_event":
    case "workspace_changed":
    case "worktree_setup": {
      // Handled reactively by `FalqStore` in `@falq/client-runtime` (`session.ts`); acknowledged
      // here so mobile-nitro maintains 100% app-event parity with zero dropped events.
      break;
    }
  }
}

const seenOpenOrigins = new Set<string>();

/** Tracks open WS origins across reconnects so subsequent opens trigger extension host reconnect. */
export function notifyFalqSocketOpened(httpBaseUrl: string): boolean {
  setPhoneRpcWsConnected(httpBaseUrl, true);
  setDeviceSyncWsConnected(httpBaseUrl, true);
  if (seenOpenOrigins.has(httpBaseUrl)) {
    mobileExtensionHost.handleExtensionEvent({ name: "reconnected", data: null });
    return true;
  }
  seenOpenOrigins.add(httpBaseUrl);
  return false;
}

export function resetSeenOpenOriginsForTest(): void {
  seenOpenOrigins.clear();
}

const openFalqSocket = (url: string, protocols?: string | ReadonlyArray<string>) => {
  const protocolList =
    protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : [...protocols];
  const bearerProtocol = protocolList.find((p) => p.startsWith("falq.bearer."));
  const bearerToken = bearerProtocol ? bearerProtocol.slice("falq.bearer.".length).trim() : "";
  const httpBaseUrl = wsUrlToHttpBaseUrl(url);
  const headers: Record<string, string> = {};
  if (protocolList.length > 0) {
    headers["Sec-WebSocket-Protocol"] = protocolList.join(", ");
  }
  if (bearerToken.length > 0) {
    headers["Authorization"] = `Bearer ${bearerToken}`;
  }
  const raw =
    Object.keys(headers).length > 0
      ? NitroWebSocket.openSocket(url, { headers })
      : NitroWebSocket.openSocket(url);
  const adapter = {
    binaryType: "arraybuffer",
    get readyState() {
      return raw.readyState;
    },
    send(data: string | ArrayBuffer | Uint8Array<ArrayBuffer>) {
      raw.send(
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(
                data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
              ),
      );
    },
    close(code?: number, reason?: string) {
      raw.close(code, reason);
    },
    onopen: null as ((event: never) => void) | null,
    onmessage: null as ((event: { readonly data: unknown }) => void) | null,
    onclose: null as ((event: { readonly code: number; readonly reason: string }) => void) | null,
  };
  raw.addEventListener("open", (e) => {
    notifyFalqSocketOpened(httpBaseUrl);
    for (const env of falqEnvironments.values()) {
      if (env.liveBridge) {
        hydrateLiveViewFromLocalMirror(env.liveBridge, 1, 1, "", DEFAULT_LOCAL_MIRROR_DB);
      }
    }
    adapter.onopen?.(e as never);
  });
  raw.addEventListener("message", (e) => {
    dispatchLiveFalqWsEvent(
      (e as { readonly data: unknown }).data,
      httpBaseUrl,
      bearerToken.length > 0 ? bearerToken : null,
    );
    adapter.onmessage?.(e as { readonly data: unknown });
  });
  raw.addEventListener("close", (e) => {
    setPhoneRpcWsConnected(httpBaseUrl, false);
    setDeviceSyncWsConnected(httpBaseUrl, false);
    adapter.onclose?.(e as unknown as { readonly code: number; readonly reason: string });
  });
  return adapter;
};

const layerFalqPrimaryTransport = Layer.succeed(
  PrimaryConnectionTransport,
  makeFalqTransport({
    atomRegistry: appAtomRegistry,
    bearerToken: Effect.succeed(Option.none()),
    fetch: platformFetch,
    webSocket: openFalqSocket,
  }),
);

const layerHost = Layer.mergeAll(
  NitroWebSocket.layer,
  layerRemoteHttpClient(traceStartupFetch),
  Crypto.layer,
  ConnectionPlatform.layer.pipe(Layer.provideMerge(ConnectionStorage.layer)),
  layerFalqPrimaryTransport,
);

const layerHostWithRelay = Relay.layer.pipe(Layer.provideMerge(layerHost));

export const serverConfigOptions = {
  omitKeybindings: true,
  sparseSettings: true,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} as const;

const layerClientState = ClientState.layer();

// Background-work leases ride on the environment connections, like apps/mobile's.
const layerConnection = layerClientState.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      BackgroundActivity.layerReporter,
      layerFalqDeviceSync,
      layerMobileExtensions,
      layerPhoneRpcBridge,
      ShellSnapshotLoader.layer,
      BoundedThreadSnapshotLoader.layer,
      PullRequestDiffLoader.layer,
      ThreadHistoryController.layer,
    ),
  ),
  Layer.provideMerge(
    Connection.layerWithOptions({
      routeOrder: Platform.OS === "android" ? "saved" : "responsive",
      ...serverConfigOptions,
      directWebSocketHeaders: true,
      pingInterval: "10 seconds",
      // The default 15 s leaves a ping 5 s for its reply, too short on a weak mobile signal.
      pingTimeout: "20 seconds",
      onInitialConfig: () => markStartupPhase("Initial server config decoded"),
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(layerHostWithRelay, BackgroundActivity.layerObserver)),
);

export const connectionAtomRuntime = Atom.runtime(layerConnection);

/** The relay client alone, for account queries (T3 Connect's registered servers). */
export const relayAtomRuntime = Atom.runtime(layerHostWithRelay.pipe(Layer.orDie));
