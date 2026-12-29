import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionOnboarding,
  EnvironmentRegistry,
} from "@falq/client-runtime/connection";
import { createEnvironmentPresentationAtoms } from "@falq/client-runtime/state/presentation";
import { createRuntimeCommand } from "@falq/client-runtime/state/runtime";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
} from "@falq/client-runtime/state/shell";
import { createMcpFailuresAtom } from "@falq/client-runtime/tools-settings";
import { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { Platform } from "nitro-ui-core";

import { loadOrCreateDeviceId } from "../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { type ParsedPairLink, redeemFalqPairing } from "../falq/falqBridge.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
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
      return environmentId;
    }),
});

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
