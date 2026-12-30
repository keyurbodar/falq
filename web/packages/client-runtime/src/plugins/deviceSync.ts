export type DevicePresenceState = "foreground" | "background";

export const PRESENCE_HEARTBEAT_INTERVAL_MS = 20_000;

const UNIFIED_PUSH_ENDPOINT_KEY = "falq.unifiedpush.endpoint";

export interface RegisterPushEndpointParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null | undefined;
  readonly deviceId: string;
  readonly endpoint: string;
  readonly kind?: "unifiedpush" | "fcm" | "webhook" | undefined;
  readonly label?: string | undefined;
}

export interface SendPresenceHeartbeatParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null | undefined;
  readonly deviceId: string;
  readonly activeThreadId: string | null;
  readonly state: DevicePresenceState;
}

export interface StartFalqDeviceSyncParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null | undefined;
  readonly deviceId?: string | undefined;
  readonly pushEndpoint?: string | null | undefined;
  readonly getActiveThreadId?: (() => string | null) | undefined;
  readonly intervalMs?: number | undefined;
}

export interface DeviceSyncPlatformAdapter {
  readonly fetchFn: typeof globalThis.fetch;
  readonly getPlatform: () => "android" | "ios";
  readonly getDeviceId: () => string;
  readonly getCurrentAppState: () => string;
  readonly onAppStateChange: (listener: (state: string) => void) => () => void;
  readonly getSecureItem: (key: string) => string | null | undefined;
  readonly setSecureItem: (key: string, value: string) => void;
  readonly removeSecureItem: (key: string) => void;
}

export function appStateToPresenceState(appState: string): DevicePresenceState {
  return appState === "active" ? "foreground" : "background";
}

function normalizedBaseUrl(httpBaseUrl: string): string {
  return httpBaseUrl.replace(/\/+$/, "");
}

function authHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const trimmed = bearerToken?.trim();
  if (trimmed) headers["Authorization"] = `Bearer ${trimmed}`;
  return headers;
}

export function createDeviceSyncController(adapter: DeviceSyncPlatformAdapter) {
  let activeThreadId: string | null = null;
  const activeSyncListeners = new Set<() => void>();
  const activePushTargets = new Map<
    string,
    { readonly httpBaseUrl: string; readonly bearerToken: string | null }
  >();
  const liveDeviceSyncWsOrigins = new Set<string>();
  const deviceSyncWsListeners = new Set<(baseUrl: string, connected: boolean) => void>();

  const getFalqActiveThreadId = (): string | null => activeThreadId;

  const setFalqActiveThreadId = (threadId: string | null): void => {
    const normalized = threadId?.trim() ? threadId.trim() : null;
    if (normalized === activeThreadId) return;
    activeThreadId = normalized;
    for (const notify of activeSyncListeners) notify();
  };

  const getFalqPushEndpoint = (): string | null => {
    try {
      const raw = adapter.getSecureItem(UNIFIED_PUSH_ENDPOINT_KEY);
      return raw?.trim() ? raw.trim() : null;
    } catch {
      return null;
    }
  };

  const setFalqPushEndpoint = (endpoint: string | null): void => {
    try {
      const trimmed = endpoint?.trim() ?? "";
      if (trimmed.length === 0) adapter.removeSecureItem(UNIFIED_PUSH_ENDPOINT_KEY);
      else adapter.setSecureItem(UNIFIED_PUSH_ENDPOINT_KEY, trimmed);
    } catch {
      // Ignore secure storage failures in test environments.
    }
  };

  const registerFalqPushEndpoint = async (params: RegisterPushEndpointParams): Promise<boolean> => {
    const base = normalizedBaseUrl(params.httpBaseUrl);
    const endpoint = params.endpoint.trim();
    if (!base || !endpoint) return false;
    const platform = adapter.getPlatform();
    try {
      const response = await adapter.fetchFn(`${base}/api/v1/push/register`, {
        method: "POST",
        headers: authHeaders(params.bearerToken),
        body: JSON.stringify({
          device_id: params.deviceId,
          platform,
          kind: params.kind ?? (platform === "android" ? "unifiedpush" : "fcm"),
          endpoint,
          token: endpoint,
          label: params.label ?? (platform === "android" ? "Falq Android" : "Falq iOS"),
        }),
      });
      return response.ok;
    } catch {
      return false;
    }
  };

  const sendFalqPresenceHeartbeat = async (
    params: SendPresenceHeartbeatParams,
  ): Promise<boolean> => {
    const base = normalizedBaseUrl(params.httpBaseUrl);
    if (!base) return false;
    try {
      const response = await adapter.fetchFn(`${base}/api/v1/presence`, {
        method: "POST",
        headers: authHeaders(params.bearerToken),
        body: JSON.stringify({
          device_id: params.deviceId,
          active_thread_id: params.activeThreadId ?? "",
          state: params.state,
          focused: params.state === "foreground",
          platform: adapter.getPlatform(),
        }),
      });
      return response.ok;
    } catch {
      return false;
    }
  };

  const syncPushRegistration = async (endpoint?: string | null): Promise<boolean> => {
    if (endpoint !== undefined) setFalqPushEndpoint(endpoint);
    const resolvedEndpoint =
      endpoint === undefined ? getFalqPushEndpoint() : endpoint?.trim() || null;
    if (!resolvedEndpoint) return false;
    if (activePushTargets.size === 0) return true;
    const deviceId = (() => {
      try {
        return adapter.getDeviceId();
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
  };

  const isDeviceSyncWsConnected = (httpBaseUrl: string): boolean =>
    liveDeviceSyncWsOrigins.has(normalizedBaseUrl(httpBaseUrl));

  const setDeviceSyncWsConnected = (httpBaseUrl: string, connected: boolean): void => {
    const key = normalizedBaseUrl(httpBaseUrl);
    const had = liveDeviceSyncWsOrigins.has(key);
    if (connected) liveDeviceSyncWsOrigins.add(key);
    else liveDeviceSyncWsOrigins.delete(key);
    if (had !== connected) {
      for (const listener of deviceSyncWsListeners) listener(key, connected);
    }
  };

  const startFalqDeviceSync = (params: StartFalqDeviceSyncParams): (() => void) => {
    const baseKey = normalizedBaseUrl(params.httpBaseUrl);
    const targetKey = `${baseKey}|${params.bearerToken ?? ""}`;
    activePushTargets.set(targetKey, {
      httpBaseUrl: params.httpBaseUrl,
      bearerToken: params.bearerToken ?? null,
    });
    const deviceId =
      params.deviceId ??
      (() => {
        try {
          return adapter.getDeviceId();
        } catch {
          return "ephemeral-mobile-device";
        }
      })();
    const readThreadId = params.getActiveThreadId ?? getFalqActiveThreadId;
    const fallbackIntervalMs = params.intervalMs ?? PRESENCE_HEARTBEAT_INTERVAL_MS;
    let stopped = false;
    let lastState: DevicePresenceState = appStateToPresenceState(adapter.getCurrentAppState());
    let timer: ReturnType<typeof setInterval> | null = null;

    const pushEndpoint = params.pushEndpoint ?? getFalqPushEndpoint();
    if (pushEndpoint) {
      void registerFalqPushEndpoint({
        httpBaseUrl: params.httpBaseUrl,
        bearerToken: params.bearerToken,
        deviceId,
        endpoint: pushEndpoint,
      });
    }

    const sendNow = (state: DevicePresenceState = lastState) => {
      if (stopped) return;
      void sendFalqPresenceHeartbeat({
        httpBaseUrl: params.httpBaseUrl,
        bearerToken: params.bearerToken,
        deviceId,
        activeThreadId: readThreadId(),
        state,
      });
    };

    const syncFallbackTimer = (connected: boolean) => {
      if (stopped) return;
      if (connected) {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        return;
      }
      if (timer === null) {
        timer = setInterval(() => sendNow(), fallbackIntervalMs);
      }
    };

    const onWsChange = (changedBase: string, connected: boolean) => {
      if (changedBase !== baseKey) return;
      syncFallbackTimer(connected);
      if (connected) sendNow();
    };
    deviceSyncWsListeners.add(onWsChange);

    const onThreadChange = () => sendNow();
    activeSyncListeners.add(onThreadChange);

    const stopAppState = adapter.onAppStateChange((nextAppState) => {
      const next = appStateToPresenceState(nextAppState);
      if (next !== lastState) {
        lastState = next;
        sendNow(next);
      }
    });

    sendNow();
    syncFallbackTimer(isDeviceSyncWsConnected(baseKey));

    return () => {
      stopped = true;
      activePushTargets.delete(targetKey);
      activeSyncListeners.delete(onThreadChange);
      deviceSyncWsListeners.delete(onWsChange);
      stopAppState();
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
  };

  return {
    getFalqActiveThreadId,
    setFalqActiveThreadId,
    getFalqPushEndpoint,
    setFalqPushEndpoint,
    registerFalqPushEndpoint,
    sendFalqPresenceHeartbeat,
    syncPushRegistration,
    isDeviceSyncWsConnected,
    setDeviceSyncWsConnected,
    startFalqDeviceSync,
  };
}
