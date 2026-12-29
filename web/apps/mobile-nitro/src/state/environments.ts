import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionOnboarding,
  CredentialStore,
  EnvironmentRegistry,
} from "@falq/client-runtime/connection";
import { createEnvironmentPresentationAtoms } from "@falq/client-runtime/state/presentation";
import { createRuntimeCommand, runAtomCommand } from "@falq/client-runtime/state/runtime";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
} from "@falq/client-runtime/state/shell";
import { createMcpFailuresAtom } from "@falq/client-runtime/tools-settings";
import { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Platform } from "nitro-ui-core";

import { loadOrCreateDeviceId } from "../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { type ParsedPairLink, redeemFalqPairing } from "../falq/falqBridge.ts";
import {
  getEnvironmentRoutes,
  raceFalqRoutes,
  type RacedFalqRoute,
  saveEnvironmentRoutes,
} from "../falq/routeRacing.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";

export { environmentCatalog };

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom(environmentPresentations);

export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

/** Changes the address of a paired environment; its server sets its name. */
export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:update-bearer",
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: { readonly environmentId: EnvironmentId; readonly httpBaseUrl: string }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-pairing-url",
  concurrency: { mode: "singleFlight", key: (pairingUrl: string) => pairingUrl },
  execute: (pairingUrl: string) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing({ pairingUrl })),
    ),
});

function deriveWsUrl(httpBaseUrl: string): string {
  const normalized = httpBaseUrl.replace(/\/+$/, "");
  if (normalized.startsWith("https://")) return `wss://${normalized.slice("https://".length)}`;
  if (normalized.startsWith("http://")) return `ws://${normalized.slice("http://".length)}`;
  return normalized;
}

function hostLabelFromUrl(httpBaseUrl: string): string {
  try {
    return new URL(httpBaseUrl).host || "Falq";
  } catch {
    return "Falq";
  }
}

/** Redeems a `falq://pair?url=...&token=...` link and saves the self-hosted Falq environment. */
export const connectFalqPairing = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-falq-pairing",
  concurrency: {
    mode: "singleFlight",
    key: (link: ParsedPairLink) => `${link.server_url}|${link.token}`,
  },
  execute: (link: ParsedPairLink) =>
    Effect.gen(function* () {
      const deviceId = (() => {
        try {
          return loadOrCreateDeviceId();
        } catch {
          return "ephemeral-mobile-device";
        }
      })();
      const platform = Platform.OS === "android" ? "android" : "ios";
      const redeemed = yield* Effect.tryPromise({
        try: () =>
          redeemFalqPairing(link, {
            deviceId,
            platform,
            label: platform === "android" ? "Falq Android" : "Falq iOS",
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      });
      const httpBaseUrl = redeemed.server_url.replace(/\/+$/, "");
      const wsBaseUrl = deriveWsUrl(httpBaseUrl);
      const environmentId = EnvironmentId.make(redeemed.environment_id);
      const connectionId = randomUUID();
      const label = hostLabelFromUrl(httpBaseUrl);
      const registration = new BearerConnectionRegistration({
        target: new BearerConnectionTarget({ environmentId, label, connectionId }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId,
          label,
          httpBaseUrl,
          wsBaseUrl,
        }),
        credential: new BearerConnectionCredential({ token: redeemed.access_key }),
      });
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      yield* registry.register(registration);
      yield* registry
        .setEnabled(environmentId, true)
        .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
      const candidateRoutes =
        redeemed.routes && redeemed.routes.length > 0 ? redeemed.routes : [httpBaseUrl];
      saveEnvironmentRoutes(environmentId, candidateRoutes);
      return environmentId;
    }),
});

/** Reads the primary enabled Falq environment's HTTP base URL and Bearer token from `CredentialStore`. */
export const readPrimaryFalqConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:read-primary-falq-connection",
  execute: () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const credentialStore = yield* CredentialStore.ConnectionCredentialStore;
      const entries = yield* SubscriptionRef.get(registry.entries);
      for (const entry of entries.values()) {
        if (!entry.enabled) continue;
        if (entry.target._tag === "PrimaryConnectionTarget") {
          return {
            httpBaseUrl: entry.target.httpBaseUrl,
            bearerToken: null as string | null,
          };
        }
        if (
          entry.target._tag === "BearerConnectionTarget" &&
          Option.isSome(entry.profile) &&
          entry.profile.value._tag === "BearerConnectionProfile"
        ) {
          const cred = yield* credentialStore
            .get(entry.target.connectionId)
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          const bearerToken = Option.isSome(cred)
            ? cred.value._tag === "BearerConnectionCredential"
              ? cred.value.token
              : cred.value.accessToken
            : null;
          return {
            httpBaseUrl: entry.profile.value.httpBaseUrl,
            bearerToken,
          };
        }
      }
      return { httpBaseUrl: null as string | null, bearerToken: null as string | null };
    }),
});

/**
 * Races all saved LAN/Tailscale/HTTPS candidate routes for `environmentId` and switches the
 * environment's active `httpBaseUrl` to the fastest reachable route if it changed.
 */
export async function resolveFastestFalqRoute(
  environmentId: EnvironmentId,
  options?: { readonly signal?: AbortSignal; readonly fetchFn?: typeof globalThis.fetch },
): Promise<RacedFalqRoute | null> {
  const routes = getEnvironmentRoutes(environmentId);
  if (routes.length === 0) return null;
  const fetcher = options?.fetchFn ?? platformFetch;
  const winner = await raceFalqRoutes(
    routes,
    async (url, signal) => {
      try {
        const res = await fetcher(`${url}/api/v1/health`, { method: "GET", signal });
        return res.ok || res.status === 401;
      } catch {
        return false;
      }
    },
    options?.signal ? { signal: options.signal } : {},
  );
  if (!winner) return null;

  try {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const entry = catalog.entries.get(environmentId);
    const currentUrl =
      entry &&
      entry.target._tag === "BearerConnectionTarget" &&
      entry.profile._tag === "Some" &&
      entry.profile.value._tag === "BearerConnectionProfile"
        ? entry.profile.value.httpBaseUrl.replace(/\/+$/, "")
        : null;
    if (currentUrl && currentUrl !== winner.url) {
      void runAtomCommand(appAtomRegistry, updateBearerConnection, {
        environmentId,
        httpBaseUrl: winner.url,
      });
    }
  } catch {
    // Ignore catalog lookup failures in isolated test environments.
  }

  return winner;
}

function readCurrentNetworkType(): string | null {
  try {
    const bridge = (
      globalThis as {
        readonly __FALQ_OS_BRIDGE__?: { readonly getNetworkType?: () => string };
        readonly __FALQ_OS_NATIVE__?: { readonly getNetworkType?: () => string };
      }
    );
    const getter = bridge.__FALQ_OS_BRIDGE__?.getNetworkType ?? bridge.__FALQ_OS_NATIVE__?.getNetworkType;
    return typeof getter === "function" ? getter() : null;
  } catch {
    return null;
  }
}

let lastObservedNetworkType: string | null = readCurrentNetworkType();
let routeRacingListenerInstalled = false;

/** Subscribes to foreground resume & network type changes (Wi-Fi <-> 5G) to re-race saved Falq routes. */
export function ensureFalqRouteRacingObserver(): void {
  if (routeRacingListenerInstalled) return;
  routeRacingListenerInstalled = true;
  try {
    onAppStateChange((nextState) => {
      if (nextState !== "active") return;
      const nextNet = readCurrentNetworkType();
      const networkChanged = nextNet !== null && nextNet !== lastObservedNetworkType;
      lastObservedNetworkType = nextNet;
      try {
        const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
        for (const [envId, entry] of catalog.entries) {
          if (!entry.enabled) continue;
          const routes = getEnvironmentRoutes(envId);
          if (routes.length > 1 || (networkChanged && routes.length > 0)) {
            void resolveFastestFalqRoute(envId);
          }
        }
      } catch {
        // Ignore when catalog is not initialized.
      }
    });
  } catch {
    // Non-fatal in headless test environments.
  }
}

ensureFalqRouteRacingObserver();

export const connectExpectedPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-expected-pairing-url",
  concurrency: {
    mode: "singleFlight",
    key: (input: { readonly pairingUrl: string; readonly expectedEnvironmentId: EnvironmentId }) =>
      input.pairingUrl,
  },
  execute: (input: {
    readonly pairingUrl: string;
    readonly expectedEnvironmentId: EnvironmentId;
  }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:pair-route-directly",
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});
