import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Connectivity from "../connection/connectivity.ts";
// Loaded here so the import does not count against a test's time limit.
import "../connection/remoteRuntime.ts";
import { ConnectionBlockedError, type NetworkStatus } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RelayEnvironmentDiscovery from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";

const RECORD: RelayClientEnvironmentRecord = {
  environmentId: EnvironmentId.make("relay-host"),
  label: "Relay host",
  endpoint: {
    httpBaseUrl: "https://host.test",
    wsBaseUrl: "wss://host.test",
    providerKind: "cloudflare_tunnel",
  },
  linkedAt: "2026-01-01T00:00:00.000Z",
};

const setup = Effect.gen(function* () {
  let status: NetworkStatus = "online";
  // A queue keeps a change that arrives before discovery subscribes.
  const network = yield* Queue.unbounded<NetworkStatus>();
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  let account: string | null = null;
  let listed = 0;
  const layer = Layer.mergeAll(
    Layer.succeed(
      ClientCapabilities.CloudSession,
      ClientCapabilities.CloudSession.of({
        identity: Effect.sync(() =>
          account === null ? Option.none() : Option.some({ accountId: account }),
        ),
        clerkToken: Effect.suspend(() =>
          account === null
            ? Effect.fail(
                new ConnectionBlockedError({ reason: "authentication", detail: "Signed out" }),
              )
            : Effect.succeed("token"),
        ),
      }),
    ),
    Connectivity.layer({
      status: Effect.sync(() => status),
      changes: Stream.fromQueue(network),
    }),
    Layer.succeed(ConnectionWakeups.ConnectionWakeups, { changes: Stream.fromQueue(wakeups) }),
    Layer.succeed(ManagedRelay.ManagedRelayClient, {
      listEnvironments: () =>
        Effect.sync(() => {
          listed += 1;
          return [RECORD];
        }),
      getEnvironmentStatus: () =>
        Effect.succeed({
          environmentId: RECORD.environmentId,
          endpoint: RECORD.endpoint,
          status: "online",
          checkedAt: "2026-01-01T00:00:00.000Z",
        }),
    } as unknown as ManagedRelay.ManagedRelayClient["Service"]),
  );
  const discovery = yield* RelayEnvironmentDiscovery.make({
    readRelayGeneration: Effect.succeed(3),
  }).pipe(Effect.provide(layer));
  const stateWhere = (
    matches: (state: RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState) => boolean,
  ) =>
    SubscriptionRef.changes(discovery.state).pipe(
      Stream.filter(matches),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return {
    discovery,
    setNetwork: (next: NetworkStatus) =>
      Effect.suspend(() => {
        status = next;
        return Queue.offer(network, next);
      }),
    wakeups,
    stateWhere,
    signIn: () => {
      account = "account";
    },
    signOut: () => {
      account = null;
    },
    listed: () => listed,
  };
});

describe("relay discovery before an account signs in", () => {
  it.effect("settles to an empty, unlisted state and follows the network", () =>
    Effect.gen(function* () {
      const { discovery, setNetwork, stateWhere, listed } = yield* setup;
      yield* discovery.refresh;
      expect(yield* SubscriptionRef.get(discovery.state)).toEqual({
        ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
        relayGeneration: 3,
      });
      yield* setNetwork("offline");
      yield* stateWhere((state) => state.offline);
      yield* setNetwork("online");
      yield* stateWhere((state) => !state.offline);
      expect(listed()).toBe(0);
    }),
  );

  it.effect("hands over to the relay once an account signs in, and empties on sign-out", () =>
    Effect.gen(function* () {
      const { discovery, wakeups, stateWhere, signIn, signOut, listed } = yield* setup;
      yield* discovery.refresh;
      signIn();
      yield* Queue.offer(wakeups, "credentials-changed");
      const state = yield* stateWhere((current) => current.listed && !current.refreshing);
      expect([...state.environments.keys()]).toEqual([RECORD.environmentId]);
      expect(listed()).toBe(1);

      signOut();
      yield* Queue.offer(wakeups, "credentials-changed");
      const emptied = yield* stateWhere((current) => !current.listed && !current.refreshing);
      expect(emptied.environments.size).toBe(0);
      expect(listed()).toBe(1);
    }),
  );
});
