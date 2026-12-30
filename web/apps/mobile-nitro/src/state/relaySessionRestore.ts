import type { ConnectionCatalogEntry } from "@falq/client-runtime/connection";

import { t3Platform } from "../platform/native.ts";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

/**
 * Self-hosted Falq mobile connects directly to servers via bearer pairing (no cloud relay restore).
 */
export function restoreRelaySession(_entries: Iterable<ConnectionCatalogEntry>): void {}

/** Records an optional account marker for callers expecting the legacy hook. */
export function rememberRelayAccount(accountId: string, _read: () => Promise<string | null>): void {
  try {
    if (t3Platform().getSecureItem(RELAY_ACCOUNT_KEY) !== accountId) {
      t3Platform().setSecureItem(RELAY_ACCOUNT_KEY, accountId);
    }
  } catch {
    // Best effort on self-hosted builds.
  }
}

/** Clears any stale legacy relay account marker. */
export function forgetRelayAccount(): void {
  try {
    t3Platform().removeSecureItem(RELAY_ACCOUNT_KEY);
  } catch {
    // Best effort on self-hosted builds.
  }
}
