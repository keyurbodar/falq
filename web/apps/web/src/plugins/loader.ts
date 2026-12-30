import {
  type ExtensionLoadState,
  isSafeMode,
  PluginLoader as BasePluginLoader,
  type PluginLoaderOptions,
  type UiExtensionDescriptor,
} from "@falq/client-runtime/plugins";
import * as FalqSdk from "@falq/sdk";
import type { FalqPluginSdk } from "@falq/sdk";
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as ReactJsxDevRuntime from "react/jsx-dev-runtime";
import * as ReactJsxRuntime from "react/jsx-runtime";

export { isSafeMode, type ExtensionLoadState, type PluginLoaderOptions, type UiExtensionDescriptor };

export interface FalqSdkGlobal {
  readonly apiVersion: string;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly ReactDOMClient: typeof ReactDOMClient;
  readonly ReactJsxRuntime: typeof ReactJsxRuntime;
  readonly ReactJsxDevRuntime: typeof ReactJsxDevRuntime;
  readonly sdk: typeof FalqSdk;
  readonly react: typeof React;
  readonly "react-dom": typeof ReactDOM;
  readonly "react-dom/client": typeof ReactDOMClient;
  readonly "react/jsx-runtime": typeof ReactJsxRuntime;
  readonly "react/jsx-dev-runtime": typeof ReactJsxDevRuntime;
  readonly "@falq/sdk": typeof FalqSdk;
  readonly namedContext: typeof FalqSdk.namedContext;
  readonly definePlugin: typeof FalqSdk.definePlugin;
  readonly defineFalqPlugin: typeof FalqSdk.defineFalqPlugin;
  readonly useLiveQuery: typeof FalqSdk.useLiveQuery;
  readonly useLiveRow: typeof FalqSdk.useLiveRow;
  readonly usePreference: typeof FalqSdk.usePreference;
  readonly usePreHold: typeof FalqSdk.usePreHold;
  readonly createSdk: (extId: string) => FalqPluginSdk;
}

declare global {
  var __FALQ_SDK__: FalqSdkGlobal | undefined;
}

let settingUp: FalqPluginSdk | null = null;

/** Hands this page's own React and SDK to extension bundles. Later calls change nothing. */
export function installSdkGlobal(): FalqSdkGlobal {
  if (globalThis.__FALQ_SDK__) return globalThis.__FALQ_SDK__;
  const jsxDevRuntime: typeof ReactJsxDevRuntime = {
    ...ReactJsxDevRuntime,
    jsxDEV:
      ReactJsxDevRuntime.jsxDEV ??
      ((type: React.ElementType, props: object, key?: React.Key) =>
        ReactJsxRuntime.jsx(type, props, key)),
  };
  const value: FalqSdkGlobal = Object.freeze<FalqSdkGlobal>({
    apiVersion: FalqSdk.API_VERSION,
    React,
    ReactDOM,
    ReactDOMClient,
    ReactJsxRuntime,
    ReactJsxDevRuntime: jsxDevRuntime,
    sdk: FalqSdk,
    react: React,
    "react-dom": ReactDOM,
    "react-dom/client": ReactDOMClient,
    "react/jsx-runtime": ReactJsxRuntime,
    "react/jsx-dev-runtime": jsxDevRuntime,
    "@falq/sdk": FalqSdk,
    namedContext: FalqSdk.namedContext,
    definePlugin: FalqSdk.definePlugin,
    defineFalqPlugin: FalqSdk.defineFalqPlugin,
    useLiveQuery: FalqSdk.useLiveQuery,
    useLiveRow: FalqSdk.useLiveRow,
    usePreference: FalqSdk.usePreference,
    usePreHold: FalqSdk.usePreHold,
    createSdk: (extId) => {
      if (settingUp?.extension.id !== extId) {
        throw new Error(`createSdk("${extId}") only works while that extension's setup runs.`);
      }
      return settingUp;
    },
  });
  Object.defineProperty(globalThis, "__FALQ_SDK__", { value, enumerable: true });
  return value;
}

export class PluginLoader extends BasePluginLoader {
  constructor(options: PluginLoaderOptions) {
    super({
      ...options,
      onInstallGlobal: installSdkGlobal,
      runWithSdk: async (sdk, fn) => {
        settingUp = sdk;
        try {
          return await fn();
        } finally {
          settingUp = null;
        }
      },
    });
  }
}
