import {
  appStateToPresenceState,
  createDeviceSyncController,
  createEnvironmentWatcherLayer,
  type DevicePresenceState,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  type RegisterPushEndpointParams,
  type SendPresenceHeartbeatParams,
  type StartFalqDeviceSyncParams,
} from "@falq/client-runtime/plugins";
import { Platform } from "nitro-ui-core";

import { loadOrCreateDeviceId } from "../connection/backgroundActivity.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { t3Platform } from "../platform/native.ts";

export {
  appStateToPresenceState,
  type DevicePresenceState,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  type RegisterPushEndpointParams,
  type SendPresenceHeartbeatParams,
  type StartFalqDeviceSyncParams,
};

const controller = createDeviceSyncController({
  fetchFn: platformFetch,
  getPlatform: () => (Platform.OS === "android" ? "android" : "ios"),
  getDeviceId: () => loadOrCreateDeviceId(),
  getCurrentAppState: () => currentAppState(),
  onAppStateChange: (listener) => onAppStateChange(listener),
  getSecureItem: (key) => t3Platform().getSecureItem(key),
  setSecureItem: (key, value) => t3Platform().setSecureItem(key, value),
  removeSecureItem: (key) => t3Platform().removeSecureItem(key),
});

export const {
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
} = controller;

export const layerFalqDeviceSync = createEnvironmentWatcherLayer({
  onActivate: ({ httpBaseUrl, bearerToken }) =>
    startFalqDeviceSync({ httpBaseUrl, bearerToken }),
});
