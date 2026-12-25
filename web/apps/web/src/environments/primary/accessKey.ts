import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { readDesktopPrimaryBearerToken } from "./desktopAuth";

const ACCESS_KEY_STORAGE_KEY = "falq:access-key";

export function readStoredAccessKey(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return getLocalStorageItem(ACCESS_KEY_STORAGE_KEY, Schema.String);
  } catch {
    // With storage blocked there is no saved key, and a server without one needs none.
    return null;
  }
}

const keyListeners = new Set<() => void>();

/** Calls `listener` whenever this tab saves a key, which a refused connection waits for. */
export function onAccessKeyStored(listener: () => void): () => void {
  keyListeners.add(listener);
  return () => void keyListeners.delete(listener);
}

export function storeAccessKey(key: string): void {
  setLocalStorageItem(ACCESS_KEY_STORAGE_KEY, key, Schema.String);
  for (const listener of keyListeners) listener();
}

export function clearStoredAccessKey(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(ACCESS_KEY_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

/** The key this app sends to the Falq server it is served from, or null when it has none. */
export async function readPrimaryBearerToken(): Promise<string | null> {
  return (await readDesktopPrimaryBearerToken()) ?? readStoredAccessKey();
}
