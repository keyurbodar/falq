import {
  createMobileOsProxy,
  createMobilePluginSdk as createMobilePluginSdkKernel,
  type CreateMobilePluginSdkParams,
  type FalqMobileOsProxy,
  type FalqMobilePluginSdk,
  type FalqOsNativeModule,
  getActiveMobileSetupSdk,
  hasMobileOsCap,
  LocalDbUnavailableError,
  MobileCapabilityDeniedError,
  type MobileCoreServices,
  type MobileDbResult,
  type MobileExtensionTransport,
  type MobileOsFallbackResult,
  type MobileOsNamespace,
  type MobileOsNamespaceApi,
  MobileTopicStore,
  runWithMobileSdkContext,
} from "@falq/client-runtime/plugins";
import * as FalqSdk from "@falq/sdk";
import { API_VERSION } from "@falq/sdk";
import * as NitroUiCore from "nitro-ui-core";
import * as React from "react";
import * as ReactJsxDevRuntime from "react/jsx-dev-runtime";
import * as ReactJsxRuntime from "react/jsx-runtime";

import { getFalqCoreNative } from "./falqBridge.ts";
import { ensureFalqOsSingleton } from "./falqOsSingleton.ts";

export {
  createMobileOsProxy,
  type CreateMobilePluginSdkParams,
  type FalqMobileOsProxy,
  type FalqMobilePluginSdk,
  type FalqOsNativeModule,
  hasMobileOsCap,
  LocalDbUnavailableError,
  MobileCapabilityDeniedError,
  type MobileCoreServices,
  type MobileDbResult,
  type MobileExtensionTransport,
  type MobileOsFallbackResult,
  type MobileOsNamespace,
  type MobileOsNamespaceApi,
  MobileTopicStore,
  runWithMobileSdkContext,
};

declare global {
  var __FALQ_MOBILE_SDK__: FalqMobileSdkGlobal | undefined;
  var __FALQ_OS_NATIVE__: FalqOsNativeModule | undefined;
}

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

export function createMobilePluginSdk(params: CreateMobilePluginSdkParams): FalqMobilePluginSdk {
  return createMobilePluginSdkKernel({
    ...params,
    resolveCoreNative: params.resolveCoreNative ?? getFalqCoreNative,
  });
}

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

  const defaultDeniedOs = createMobileOsProxy("unknown", new Set());
  const contextualOsProxy: FalqMobileOsProxy = new Proxy(defaultDeniedOs, {
    get(_target, prop, receiver) {
      const target = getActiveMobileSetupSdk()?.os ?? defaultDeniedOs;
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
      const active = getActiveMobileSetupSdk();
      if (active?.extension.id !== extId) {
        throw new Error(`createSdk("${extId}") only works while that extension's setup runs.`);
      }
      return active;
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
