import {
  CredentialStore,
  EnvironmentRegistry,
  type ConnectionCatalogEntry,
} from "@falq/client-runtime/connection";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Platform } from "nitro-ui-core";

import { loadOrCreateDeviceId } from "../connection/backgroundActivity.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { t3Platform } from "../platform/native.ts";

export type DevicePresenceState = "foreground" | "background";

export const PRESENCE_HEARTBEAT_INTERVAL_MS = 20_000;

const UNIFIED_PUSH_ENDPOINT_KEY = "falq.unifiedpush.endpoint";

let activeThreadId: string | null = null;
const activeSyncListeners = new Set<() => void>();
const activePushTargets = new Map<
  string,
  { readonly httpBaseUrl: string; readonly bearerToken: string | null }
>();

export function getFalqActiveThreadId(): string | null {
  return activeThreadId;
}

export function setFalqActiveThreadId(threadId: string | null): void {
  const normalized = threadId?.trim() ? threadId.trim() : null;
  if (normalized === activeThreadId) return;
  activeThreadId = normalized;
  for (const notify of activeSyncListeners) notify();
}

export function getFalqPushEndpoint(): string | null {
  try {
    const raw = t3Platform().getSecureItem(UNIFIED_PUSH_ENDPOINT_KEY);
    return raw?.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function setFalqPushEndpoint(endpoint: string | null): void {
  try {
    const trimmed = endpoint?.trim() ?? "";
    if (trimmed.length === 0) {
      t3Platform().removeSecureItem(UNIFIED_PUSH_ENDPOINT_KEY);
    } else {
      t3Platform().setSecureItem(UNIFIED_PUSH_ENDPOINT_KEY, trimmed);
    }
  } catch {
    // Ignore secure storage failures when platform bridge is unavailable in tests.
  }
}

export function appStateToPresenceState(appState: string): DevicePresenceState {
  return appState === "active" ? "foreground" : "background";
}

function normalizedBaseUrl(httpBaseUrl: string): string {
  return httpBaseUrl.replace(/\/+$/, "");
}

function authHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const trimmed = bearerToken?.trim();
  if (trimmed) {
    headers["Authorization"] = `Bearer ${trimmed}`;
  }
  return headers;
}

export interface RegisterPushEndpointParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId: string;
  readonly endpoint: string;
  readonly kind?: "unifiedpush" | "fcm" | "webhook";
  readonly label?: string;
}

/** Registers this device's UnifiedPush / FCM push endpoint with a Falq server. */
export async function registerFalqPushEndpoint(
  params: RegisterPushEndpointParams,
): Promise<boolean> {
  const base = normalizedBaseUrl(params.httpBaseUrl);
  const endpoint = params.endpoint.trim();
  if (!base || !endpoint) return false;
  try {
    const response = await platformFetch(`${base}/api/v1/push/register`, {
      method: "POST",
      headers: authHeaders(params.bearerToken),
      body: JSON.stringify({
        device_id: params.deviceId,
        platform: Platform.OS === "android" ? "android" : "ios",
        kind: params.kind ?? (Platform.OS === "android" ? "unifiedpush" : "fcm"),
        endpoint,
        token: endpoint,
        label: params.label ?? (Platform.OS === "android" ? "Falq Android" : "Falq iOS"),
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export interface SendPresenceHeartbeatParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId: string;
  readonly activeThreadId: string | null;
  readonly state: DevicePresenceState;
}

/** Sends a foreground/background presence heartbeat to a Falq server. */
export async function sendFalqPresenceHeartbeat(
  params: SendPresenceHeartbeatParams,
): Promise<boolean> {
  const base = normalizedBaseUrl(params.httpBaseUrl);
  if (!base) return false;
  try {
    const response = await platformFetch(`${base}/api/v1/presence`, {
      method: "POST",
      headers: authHeaders(params.bearerToken),
      body: JSON.stringify({
        device_id: params.deviceId,
        active_thread_id: params.activeThreadId ?? "",
        state: params.state,
        focused: params.state === "foreground",
        platform: Platform.OS === "android" ? "android" : "ios",
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export interface StartFalqDeviceSyncParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId?: string;
  readonly pushEndpoint?: string | null;
  readonly getActiveThreadId?: () => string | null;
  readonly intervalMs?: number;
}

/**
 * Saves an optional new UnifiedPush/FCM endpoint and immediately registers it with every
 * currently connected Falq environment via `POST /api/v1/push/register`.
 */
export async function syncPushRegistration(endpoint?: string | null): Promise<boolean> {
  if (endpoint !== undefined) {
    setFalqPushEndpoint(endpoint);
  }
  const resolvedEndpoint = endpoint === undefined ? getFalqPushEndpoint() : endpoint?.trim() || null;
  if (!resolvedEndpoint) return false;
  if (activePushTargets.size === 0) return true;

  const deviceId = (() => {
    try {
      return loadOrCreateDeviceId();
    } catch {
      return "ephemeral-mobile-device";
    }
  })();

  const results = await Promise.all(
    Array.from(activePushTargets.values()).map((target) =>
      registerFalqPushEndpoint({
        httpBaseUrl: target.httpBaseUrl,
        bearerToken: target.bearerToken,
        deviceId,
        endpoint: resolvedEndpoint,
      }),
    ),
  );
  return results.some(Boolean);
}

/**
 * Starts UnifiedPush token registration and a 20s foreground/background presence heartbeat
 * for a connected Falq environment. Returns a disposer that stops the heartbeat and listeners.
 */
export function startFalqDeviceSync(params: StartFalqDeviceSyncParams): () => void {
  const targetKey = `${normalizedBaseUrl(params.httpBaseUrl)}|${params.bearerToken ?? ""}`;
  activePushTargets.set(targetKey, {
    httpBaseUrl: params.httpBaseUrl,
    bearerToken: params.bearerToken ?? null,
  });
  const deviceId =
    params.deviceId ??
    (() => {
      try {
        return loadOrCreateDeviceId();
      } catch {
        return "ephemeral-mobile-device";
      }
    })();

  const readThreadId = params.getActiveThreadId ?? getFalqActiveThreadId;
  let stopped = false;
  let lastState: DevicePresenceState = appStateToPresenceState(currentAppState());

  const pushEndpoint = params.pushEndpoint ?? getFalqPushEndpoint();
  if (pushEndpoint) {
    void registerFalqPushEndpoint({
      httpBaseUrl: params.httpBaseUrl,
      bearerToken: params.bearerToken,
      deviceId,
      endpoint: pushEndpoint,
    });
  }

  const sendPresence = (state: DevicePresenceState) => {
    if (stopped) return;
    void sendFalqPresenceHeartbeat({
      httpBaseUrl: params.httpBaseUrl,
      bearerToken: params.bearerToken,
      deviceId,
      activeThreadId: readThreadId(),
      state,
    });
  };

  sendPresence(lastState);

  const stopAppState = onAppStateChange((nextAppState) => {
    const nextState = appStateToPresenceState(nextAppState);
    if (nextState === lastState) return;
    lastState = nextState;
    sendPresence(nextState);
  });

  const onThreadChange = () => sendPresence(lastState);
  activeSyncListeners.add(onThreadChange);

  const timer = setInterval(
    () => sendPresence(lastState),
    params.intervalMs ?? PRESENCE_HEARTBEAT_INTERVAL_MS,
  );

  return () => {
    stopped = true;
    activePushTargets.delete(targetKey);
    clearInterval(timer);
    stopAppState();
    activeSyncListeners.delete(onThreadChange);
  };
}

function entryHttpBaseUrl(entry: ConnectionCatalogEntry): string | null {
  if (!entry.enabled) return null;
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return entry.target.httpBaseUrl;
  }
  if (
    entry.target._tag === "BearerConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "BearerConnectionProfile"
  ) {
    return entry.profile.value.httpBaseUrl;
  }
  return null;
}

/**
 * Effect Layer that automatically maintains UnifiedPush registration and 20s presence
 * heartbeats for every connected Falq environment in the EnvironmentRegistry.
 */
export const layerFalqDeviceSync = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const credentialStore = yield* CredentialStore.ConnectionCredentialStore;
    const active = new Map<EnvironmentId, { readonly key: string; readonly stop: () => void }>();

    const reconcile = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
      Effect.gen(function* () {
        const nextIds = new Set<EnvironmentId>();
        for (const [environmentId, entry] of entries) {
          const httpBaseUrl = entryHttpBaseUrl(entry);
          if (httpBaseUrl === null) continue;
          nextIds.add(environmentId);

          let bearerToken: string | null = null;
          if (entry.target._tag === "BearerConnectionTarget") {
            const cred = yield* credentialStore
              .get(entry.target.connectionId)
              .pipe(Effect.catch(() => Effect.succeed(Option.none())));
            if (Option.isSome(cred)) {
              bearerToken =
                cred.value._tag === "BearerConnectionCredential"
                  ? cred.value.token
                  : cred.value.accessToken;
            }
          }

          const key = `${httpBaseUrl}|${bearerToken ?? ""}`;
          const existing = active.get(environmentId);
          if (existing?.key === key) continue;
          existing?.stop();
          const stop = startFalqDeviceSync({ httpBaseUrl, bearerToken });
          active.set(environmentId, { key, stop });
        }

        for (const [environmentId, running] of active) {
          if (!nextIds.has(environmentId)) {
            running.stop();
            active.delete(environmentId);
          }
        }
      });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const running of active.values()) running.stop();
        active.clear();
      }),
    );

    const initial = yield* SubscriptionRef.get(registry.entries);
    yield* reconcile(initial);

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) => reconcile(entries)),
      Effect.forkScoped,
    );
  }),
);
