import {
  createFalqOsSingletonController,
  type FalqOsBridge,
  type FalqOsNativeModule,
  type OsSingletonOptions,
} from "@falq/client-runtime/plugins";
import type { FalqOS } from "app-falqos";
import { Platform } from "nitro-ui-core";

export type FalqOsSingleton = FalqOS & FalqOsBridge & FalqOsNativeModule;
export type EnsureFalqOsSingletonOptions = OsSingletonOptions;

const controller = createFalqOsSingletonController<FalqOsSingleton>({
  defaultIsAndroid: () => Platform.OS === "android",
  loadNative: async () => {
    const { getFalqOSNative } = await import("app-falqos");
    return getFalqOSNative();
  },
});

export const {
  loadFalqOsSingleton,
  ensureFalqOsSingleton,
  resetFalqOsSingletonForTest,
} = controller;
