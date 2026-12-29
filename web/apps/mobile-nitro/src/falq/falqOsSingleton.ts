import type { FalqOS } from "app-falqos";
import { Platform } from "nitro-ui-core";

import type { FalqOsNativeModule } from "./mobileSdk.ts";
import type { FalqOsBridge } from "./phoneRpcBridge.ts";

export type FalqOsSingleton = FalqOS & FalqOsBridge & FalqOsNativeModule;

interface FalqOsGlobalTarget {
  __FALQ_OS_NATIVE__?: FalqOsNativeModule | undefined;
  __FALQ_OS_BRIDGE__?: FalqOsBridge | undefined;
}

let cachedSingleton: FalqOsSingleton | null | undefined;
let pendingLoad: Promise<FalqOsSingleton | null> | null = null;

export interface EnsureFalqOsSingletonOptions {
  /** Override platform check (used in unit tests). Defaults to `Platform.OS === "android"`. */
  readonly isAndroid?: boolean;
  /** Override native factory (used in unit tests). */
  readonly createNative?: () => unknown;
  /** Force re-evaluation even if already cached. */
  readonly force?: boolean;
}

function readExistingGlobal(): FalqOsSingleton | null {
  const g = globalThis as FalqOsGlobalTarget;
  if (g.__FALQ_OS_NATIVE__ && typeof g.__FALQ_OS_NATIVE__ === "object") {
    return g.__FALQ_OS_NATIVE__ as FalqOsSingleton;
  }
  if (g.__FALQ_OS_BRIDGE__ && typeof g.__FALQ_OS_BRIDGE__ === "object") {
    return g.__FALQ_OS_BRIDGE__ as FalqOsSingleton;
  }
  return null;
}

function bindGlobals(instance: FalqOsSingleton): void {
  const g = globalThis as FalqOsGlobalTarget;
  if (!g.__FALQ_OS_NATIVE__) {
    g.__FALQ_OS_NATIVE__ = instance;
  }
  if (!g.__FALQ_OS_BRIDGE__) {
    g.__FALQ_OS_BRIDGE__ = instance;
  }
}

/**
 * Lazily loads the Android `FalqOS` Nitro HybridObject via dynamic import and binds it to both
 * `globalThis.__FALQ_OS_NATIVE__` and `globalThis.__FALQ_OS_BRIDGE__`.
 *
 * Guarded so iOS, web, and Vitest/Node runtimes without Nitro Modules never crash.
 */
export async function loadFalqOsSingleton(
  options?: EnsureFalqOsSingletonOptions,
): Promise<FalqOsSingleton | null> {
  if (!options?.force) {
    const existing = readExistingGlobal();
    if (existing) {
      bindGlobals(existing);
      cachedSingleton = existing;
      return existing;
    }
    if (cachedSingleton !== undefined) {
      return cachedSingleton;
    }
  }

  const isAndroid = options?.isAndroid ?? Platform.OS === "android";
  if (!isAndroid) {
    cachedSingleton = null;
    return null;
  }

  if (options?.createNative) {
    try {
      const instance = options.createNative();
      if (instance && typeof instance === "object") {
        const bound = instance as FalqOsSingleton;
        cachedSingleton = bound;
        bindGlobals(bound);
        return bound;
      }
    } catch {
      // Fall through to null.
    }
    cachedSingleton = null;
    return null;
  }

  if ((globalThis as { readonly NitroModulesProxy?: unknown }).NitroModulesProxy == null) {
    cachedSingleton = null;
    return null;
  }

  if (!pendingLoad || options?.force) {
    pendingLoad = import("app-falqos")
      .then(({ getFalqOSNative }) => {
        const native = getFalqOSNative();
        if (!native || typeof native !== "object") {
          cachedSingleton = null;
          return null;
        }
        const bound = native as unknown as FalqOsSingleton;
        cachedSingleton = bound;
        bindGlobals(bound);
        return bound;
      })
      .catch(() => {
        cachedSingleton = null;
        return null;
      })
      .finally(() => {
        pendingLoad = null;
      });
  }

  return pendingLoad;
}

/**
 * Synchronously returns an already-bound `FalqOS` singleton (or invokes `options.createNative`
 * when supplied) and kicks off the guarded Android lazy loader when not yet bound.
 */
export function ensureFalqOsSingleton(
  options?: EnsureFalqOsSingletonOptions,
): FalqOsSingleton | null {
  if (!options?.force) {
    const existing = readExistingGlobal();
    if (existing) {
      bindGlobals(existing);
      cachedSingleton = existing;
      return existing;
    }
    if (cachedSingleton !== undefined) {
      return cachedSingleton;
    }
  }

  const isAndroid = options?.isAndroid ?? Platform.OS === "android";
  if (!isAndroid) {
    cachedSingleton = null;
    return null;
  }

  if (options?.createNative) {
    try {
      const instance = options.createNative();
      if (instance && typeof instance === "object") {
        const bound = instance as FalqOsSingleton;
        cachedSingleton = bound;
        bindGlobals(bound);
        return bound;
      }
    } catch {
      // Fall through to null.
    }
    cachedSingleton = null;
    return null;
  }

  void loadFalqOsSingleton(options);
  return cachedSingleton ?? null;
}

export function resetFalqOsSingletonForTest(): void {
  cachedSingleton = undefined;
  pendingLoad = null;
}
