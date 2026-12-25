import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Connectivity from "../connection/connectivity.ts";
import { lazyRemoteService } from "../connection/loadRemoteRuntime.ts";
import type { ConnectionAttemptError } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

export type RelayEnvironmentAvailability = "checking" | "online" | "offline" | "error";

export interface RelayDiscoveredEnvironment {
  readonly environment: RelayClientEnvironmentRecord;
  readonly availability: RelayEnvironmentAvailability;
  readonly status: Option.Option<RelayEnvironmentStatusResponse>;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export interface RelayEnvironmentDiscoveryState {
  readonly environments: ReadonlyMap<string, RelayDiscoveredEnvironment>;
  // Only a loaded account list distinguishes a missing registration from an unknown one.
  readonly listed: boolean;
  readonly refreshing: boolean;
  readonly offline: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
  // Captured when the refresh starts, before reading credentials or listing.
  readonly relayGeneration?: number;
}

export class RelayEnvironmentDiscovery extends Context.Service<
  RelayEnvironmentDiscovery,
  {
    readonly state: SubscriptionRef.SubscriptionRef<RelayEnvironmentDiscoveryState>;
    readonly refresh: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/discovery/RelayEnvironmentDiscovery") {}

export const EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE: RelayEnvironmentDiscoveryState = {
  environments: new Map(),
  listed: false,
  refreshing: false,
  offline: false,
  error: Option.none(),
};

export type RelayEnvironmentRegistration = "registered" | "unregistered" | "unknown";

export function relayEnvironmentRegistration(
  state: RelayEnvironmentDiscoveryState,
  environmentId: string,
): RelayEnvironmentRegistration {
  if (state.environments.has(environmentId)) return "registered";
  return state.listed ? "unregistered" : "unknown";
}

export interface RelayEnvironmentDiscoveryOptions {
  readonly readRelayGeneration?: Effect.Effect<number>;
}

/**
 * Lists nothing, and loads nothing, until an account is signed in. The first refresh with an
 * account hands over to the full service, which then owns `state`.
 */
export const make = Effect.fn("RelayEnvironmentDiscovery.make")(function* (
  options?: RelayEnvironmentDiscoveryOptions,
) {
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  let handedOver = false;
  let hasRefreshed = false;
  const service = yield* lazyRemoteService(({ RelayDiscovery }) =>
    RelayDiscovery.make({ ...options, state }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          handedOver = true;
        }),
      ),
    ),
  );

  const setOffline = SubscriptionRef.update(state, (current) => ({
    ...current,
    refreshing: false,
    offline: true,
  }));

  const refreshSignedOut = Effect.gen(function* () {
    if ((yield* connectivity.status) === "offline") return yield* setOffline;
    const relayGeneration =
      options?.readRelayGeneration === undefined ? undefined : yield* options.readRelayGeneration;
    yield* SubscriptionRef.set(state, {
      ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
      ...(relayGeneration === undefined ? {} : { relayGeneration }),
    });
  });

  const refresh = Effect.gen(function* () {
    hasRefreshed = true;
    if (!handedOver && Option.isNone(yield* session.identity)) return yield* refreshSignedOut;
    yield* service.pipe(
      Effect.flatMap((loaded) => loaded.refresh),
      Effect.catch((error) =>
        SubscriptionRef.update(state, (current) => ({
          ...current,
          refreshing: false,
          error: Option.some(error),
        })),
      ),
    );
  });

  yield* connectivity.changes.pipe(
    Stream.changes,
    Stream.runForEach((networkStatus) =>
      Effect.suspend(() => {
        if (handedOver) return Effect.void;
        if (networkStatus === "offline") return setOffline;
        return hasRefreshed ? refresh : Effect.void;
      }),
    ),
    Effect.forkScoped,
  );
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      Effect.suspend(() =>
        handedOver || reason !== "credentials-changed"
          ? Effect.void
          : SubscriptionRef.set(state, EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE).pipe(
              Effect.andThen(refresh.pipe(Effect.forkScoped)),
              Effect.asVoid,
            ),
      ),
    ),
    Effect.forkScoped,
  );

  return RelayEnvironmentDiscovery.of({ state, refresh });
});

export const layer = Layer.effect(RelayEnvironmentDiscovery, make());
