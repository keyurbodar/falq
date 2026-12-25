import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as Persistence from "../platform/persistence.ts";
import { lazyRemoteService, loadRemoteRuntime, type RemoteRuntime } from "./loadRemoteRuntime.ts";
import type { ConnectionAttemptError } from "./model.ts";

export interface PairingConnectionInput {
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface SshConnectionInput {
  readonly target: DesktopSshEnvironmentTarget;
  readonly label?: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface DirectPairingInput {
  readonly environmentId: EnvironmentId;
  /** A route T3 Connect found (`isRelayLearnedRoute`). */
  readonly routeId: string;
}

export interface BearerConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
}

export class ConnectionOnboarding extends Context.Service<
  ConnectionOnboarding,
  {
    readonly registerPairing: (
      input: PairingConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerSsh: (
      input: SshConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    /**
     * Pairs this device with an address T3 Connect found, using a code the host mints over the
     * live Connect session and binds to this device's key. The host lists the new session like
     * any paired device; a T3 Connect sign-out removes it from this device.
     */
    readonly pairDirectly: (
      input: DirectPairingInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    readonly updateBearer: (
      input: BearerConnectionUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    /** Whether `host` answers this device as `environmentId`. Nothing is sent but the question. */
    readonly reaches: (input: {
      readonly host: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<boolean>;
  }
>()("@t3tools/client-runtime/connection/onboarding/ConnectionOnboarding") {}

/** Whether a host can bind a pairing code to this device's key and renew what it redeems. */
export function supportsDirectPairing(
  descriptor: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | undefined,
): boolean {
  return (
    descriptor?.capabilities.sessionKeyPairing === true &&
    descriptor.capabilities.accessTokenRenewal === true
  );
}

/** What an address change would save, checked against the host behind the new address. */
export const prepareBearerConnectionUpdate = (
  ...input: Parameters<RemoteRuntime["RemoteOnboarding"]["prepareBearerConnectionUpdate"]>
) =>
  Effect.flatMap(loadRemoteRuntime, ({ RemoteOnboarding }) =>
    RemoteOnboarding.prepareBearerConnectionUpdate(...input),
  );

/** Adds and edits remote environments, with code the first request loads. */
export const layer = Layer.effect(
  ConnectionOnboarding,
  Effect.gen(function* () {
    const service = yield* lazyRemoteService(({ RemoteOnboarding }) => RemoteOnboarding.make);
    return ConnectionOnboarding.of({
      registerPairing: (input) =>
        Effect.flatMap(service, (loaded) => loaded.registerPairing(input)),
      registerSsh: (input) => Effect.flatMap(service, (loaded) => loaded.registerSsh(input)),
      pairDirectly: (input) => Effect.flatMap(service, (loaded) => loaded.pairDirectly(input)),
      updateBearer: (input) => Effect.flatMap(service, (loaded) => loaded.updateBearer(input)),
      reaches: (input) =>
        service.pipe(
          Effect.flatMap((loaded) => loaded.reaches(input)),
          Effect.orElseSucceed(() => false),
        ),
    });
  }),
);
