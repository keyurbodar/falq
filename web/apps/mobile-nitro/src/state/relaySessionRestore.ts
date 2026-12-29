import { type ConnectionCatalogEntry, hasRelayRoute } from "@falq/client-runtime/connection";
import { setManagedRelaySession } from "@falq/client-runtime/relay";

import { t3Platform } from "../platform/native.ts";
import { markPerf } from "../platform/startupTrace.ts";
import { appAtomRegistry } from "./registry.ts";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

type ClerkTokenReader = () => Promise<string | null>;

const readNoToken: ClerkTokenReader = async () => null;

let pendingHandoff:
  | { readonly accountId: string; readonly resolve: (read: ClerkTokenReader) => void }
  | undefined;
let restored = false;
let clerkLoaded = false;

function cancelHandoff(): void {
  pendingHandoff?.resolve(readNoToken);
  pendingHandoff = undefined;
}

/**
 * Activates the relay session of the account that was signed in when the app last ran, before
 * Clerk loads. A saved environment token for that account connects at once; a connect that
 * needs a new token waits until Clerk names the same account and hands over its token reader.
 */
export function restoreRelaySession(_entries: Iterable<ConnectionCatalogEntry>): void {
  // Falq mobile connects directly to self-hosted Falq servers via bearer pairing (no Clerk/T3 Relay).
  restored = true;
}

/** Records the signed-in account for the next launch and hands its reader to waiting reads. */
export function rememberRelayAccount(accountId: string, read: ClerkTokenReader): void {
  clerkLoaded = true;
  // Another account's reads never get this account's token.
  pendingHandoff?.resolve(pendingHandoff.accountId === accountId ? read : readNoToken);
  pendingHandoff = undefined;
  try {
    if (t3Platform().getSecureItem(RELAY_ACCOUNT_KEY) !== accountId) {
      t3Platform().setSecureItem(RELAY_ACCOUNT_KEY, accountId);
    }
  } catch {
    // Without the record the next launch waits for Clerk, as it did before.
  }
}

/** The account left: nothing restores it at the next launch, and waiting reads get no token. */
export function forgetRelayAccount(): void {
  clerkLoaded = true;
  cancelHandoff();
  try {
    t3Platform().removeSecureItem(RELAY_ACCOUNT_KEY);
  } catch {
    // A stale record only restores a session Clerk replaces or ends once it loads.
  }
}
