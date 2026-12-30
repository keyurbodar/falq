import {
  createEnvironmentWatcherLayer,
  createPhoneRpcController,
  type FalqOsBridge,
  getAvailablePhoneCapabilities,
  getFalqOsBridge,
  parsePhoneRpcRequest,
  PHONE_CAPABILITY_NAMES,
  PHONE_CAPABILITY_REFRESH_INTERVAL_MS,
  PHONE_RPC_POLL_INTERVAL_MS,
  type PhoneCapabilityName,
  type PhoneRpcContext,
  type PhoneRpcHandleResult,
  type PhoneRpcReplyPayload,
  type PhoneRpcRequestFrame,
  type PollPhoneRpcParams,
  type RegisterPhoneCapabilitiesParams,
  type RegisterPhoneCapabilitiesResult,
} from "@falq/client-runtime/plugins";
import { Platform } from "nitro-ui-core";

import { loadOrCreateDeviceId } from "../connection/backgroundActivity.ts";
import { platformFetch } from "../platform/globals.ts";

export {
  type FalqOsBridge,
  getAvailablePhoneCapabilities,
  getFalqOsBridge,
  parsePhoneRpcRequest,
  PHONE_CAPABILITY_NAMES,
  PHONE_CAPABILITY_REFRESH_INTERVAL_MS,
  PHONE_RPC_POLL_INTERVAL_MS,
  type PhoneCapabilityName,
  type PhoneRpcContext,
  type PhoneRpcHandleResult,
  type PhoneRpcReplyPayload,
  type PhoneRpcRequestFrame,
  type PollPhoneRpcParams,
  type RegisterPhoneCapabilitiesParams,
  type RegisterPhoneCapabilitiesResult,
};

declare global {
  var __FALQ_OS_BRIDGE__: FalqOsBridge | undefined;
}

const controller = createPhoneRpcController({
  fetchFn: platformFetch,
  getDeviceId: () => loadOrCreateDeviceId(),
  getPlatform: () => (Platform.OS === "android" ? "android" : "ios"),
});

export const {
  registerPhoneCapabilities,
  handlePhoneRpcRequest,
  pollPhoneRpcOnce,
  isPhoneRpcWsConnected,
  getPhoneRpcHostBoundaryState,
  setPhoneRpcWsConnected,
  startPhoneRpcBridgeForEnv,
} = controller;

export const layerPhoneRpcBridge = createEnvironmentWatcherLayer({
  bearerOnly: true,
  onActivate: ({ httpBaseUrl, bearerToken }) =>
    startPhoneRpcBridgeForEnv({ httpBaseUrl, bearerToken }),
});
