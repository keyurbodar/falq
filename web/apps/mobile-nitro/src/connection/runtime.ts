import * as ClientState from "@falq/client-runtime/state/client-state";
import { Connection, PrimaryConnectionTransport } from "@falq/client-runtime/connection";
import { makeFalqTransport } from "@falq/client-runtime/falq";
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
import { layerFalqDeviceSync } from "../falq/deviceSync.ts";
import {
  layerMobileExtensions,
  mobileExtensionHost,
  parseMobileExtensionEvent,
} from "../falq/mobileExtensions.ts";
import { layerPhoneRpcBridge } from "../falq/phoneRpcBridge.ts";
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
  ["/.well-known/t3/environment", "Environment descriptor"],
  ["/api/auth/session", "Auth session"],
  ["/api/auth/websocket-ticket", "WebSocket ticket"],
  ["/api/auth/websocket-ticket/rpc", "WebSocket ticket"],
  ["/api/orchestration/shell", "HTTP shell snapshot"],
]);

const relayOrigin = new URL(RELAY_URL).origin;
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
    if (request === "Environment descriptor" && method === "GET") {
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
      if (
        request === "Environment descriptor" ||
        request === "WebSocket ticket" ||
        request === "HTTP shell snapshot"
      ) {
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

const openFalqSocket = (url: string, protocols?: string | ReadonlyArray<string>) => {
  const protocolList =
    protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : [...protocols];
  const bearerProtocol = protocolList.find((p) => p.startsWith("falq.bearer."));
  const bearerToken = bearerProtocol ? bearerProtocol.slice("falq.bearer.".length).trim() : "";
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
    send(data: string | Uint8Array<ArrayBuffer>) {
      raw.send(typeof data === "string" ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    },
    close(code?: number, reason?: string) {
      raw.close(code, reason);
    },
    onopen: null as ((event: never) => void) | null,
    onmessage: null as ((event: { readonly data: unknown }) => void) | null,
    onclose: null as ((event: { readonly code: number; readonly reason: string }) => void) | null,
  };
  let openedOnce = false;
  raw.addEventListener("open", (e) => {
    if (openedOnce) {
      mobileExtensionHost.handleExtensionEvent({ name: "reconnected", data: null });
    }
    openedOnce = true;
    adapter.onopen?.(e as never);
  });
  raw.addEventListener("message", (e) => {
    const extEvent = parseMobileExtensionEvent((e as { readonly data: unknown }).data);
    if (extEvent !== null) {
      mobileExtensionHost.handleExtensionEvent(extEvent);
    }
    adapter.onmessage?.(e as { readonly data: unknown });
  });
  raw.addEventListener("close", (e) =>
    adapter.onclose?.(e as unknown as { readonly code: number; readonly reason: string }),
  );
  return adapter;
};

const layerFalqPrimaryTransport = Layer.succeed(
  PrimaryConnectionTransport,
  makeFalqTransport({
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
