import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionOnboarding,
  EnvironmentRegistry,
} from "@falq/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@falq/client-runtime/state/runtime";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import { resolveRemotePairingTarget } from "@falq/shared/remote";
import * as Effect from "effect/Effect";

import {
  prepareRemoteFalqConnection,
  probeRemoteFalqEndpoint,
} from "../environments/remote/falqDetect";
import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

export interface RemoteFalqOnboardingDeps {
  readonly prepareRemoteFalq?: typeof prepareRemoteFalqConnection;
  readonly probeRemoteFalq?: typeof probeRemoteFalqEndpoint;
}

function normalizeHostToHttpBaseUrl(host: string): string | null {
  const trimmed = host.trim();
  if (!trimmed) return null;
  const withoutSlashes = trimmed.replace(/^\/+/, "");
  const normalized = /^[a-zA-Z][a-zA-Z\d+-]*:\/\//.test(withoutSlashes)
    ? withoutSlashes
    : `https://${withoutSlashes}`;
  try {
    const url = new URL(normalized);
    if (url.protocol === "ws:") url.protocol = "http:";
    else if (url.protocol === "wss:") url.protocol = "https:";
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.pathname = "/";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Attempts to prepare and register a remote Falq endpoint (`engine: "falq-blood"`) during
 * pairing onboarding. Returns the registered `EnvironmentId` when the target is a Falq server,
 * or `null` so callers can fall through to standard T3 pairing.
 */
export const tryRegisterRemoteFalqPairing = Effect.fn(
  "web.connection.onboarding.tryRegisterRemoteFalqPairing",
)(function* (
  input: ConnectionOnboarding.PairingConnectionInput,
  deps?: RemoteFalqOnboardingDeps,
) {
  let target: ReturnType<typeof resolveRemotePairingTarget>;
  try {
    target = resolveRemotePairingTarget(input);
  } catch {
    return null;
  }

  const prepare = deps?.prepareRemoteFalq ?? prepareRemoteFalqConnection;
  const prepared = yield* Effect.promise(() =>
    prepare({
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
      token: target.credential,
    }),
  );
  if (prepared === null) {
    return null;
  }

  if (
    input.expectedEnvironmentId !== undefined &&
    prepared.environmentId !== input.expectedEnvironmentId
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `That address reaches ${prepared.label}, a different machine. Add it as its own environment instead.`,
    });
  }

  const connectionId = `bearer:${prepared.environmentId}:${new URL(prepared.httpBaseUrl).origin}`;
  const registration = new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: prepared.environmentId,
      label: prepared.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: prepared.environmentId,
      label: prepared.label,
      httpBaseUrl: prepared.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({
      token: target.credential,
    }),
  });

  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const knownAddressOnly = input.expectedEnvironmentId === undefined;
  if (!(yield* registry.register(registration, { knownAddressOnly }))) {
    return prepared.environmentId;
  }
  yield* registry.setCompatibility(prepared.environmentId, null);
  yield* registry
    .setEnabled(prepared.environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return prepared.environmentId;
});

/**
 * Checks whether `host` reaches a Falq endpoint matching `environmentId`.
 */
export async function reachesRemoteFalqEnvironment(
  input: { readonly host: string; readonly environmentId: EnvironmentId },
  deps?: RemoteFalqOnboardingDeps,
): Promise<boolean> {
  const httpBaseUrl = normalizeHostToHttpBaseUrl(input.host);
  if (httpBaseUrl === null) return false;
  const probe = deps?.probeRemoteFalq ?? probeRemoteFalqEndpoint;
  const detected = await probe(httpBaseUrl);
  return detected !== null && detected.descriptor.environmentId === input.environmentId;
}

export const connectPairing = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-pairing",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.PairingConnectionInput) => JSON.stringify(input),
  },
  execute: (input: ConnectionOnboarding.PairingConnectionInput) =>
    Effect.gen(function* () {
      const falqEnvironmentId = yield* tryRegisterRemoteFalqPairing(input);
      if (falqEnvironmentId !== null) {
        return falqEnvironmentId;
      }
      const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
      return yield* onboarding.registerPairing(input);
    }),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    Effect.gen(function* () {
      const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
      const reachedT3 = yield* onboarding.reaches(input);
      if (reachedT3) {
        return true;
      }
      return yield* Effect.promise(() => reachesRemoteFalqEnvironment(input));
    }),
});

export const connectSshEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-ssh",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly target: { readonly hostname?: string; readonly alias?: string } }) =>
      JSON.stringify(input.target),
  },
  execute: (input: ConnectionOnboarding.SshConnectionInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerSsh(input)),
    ),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:pair-route-directly",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});
