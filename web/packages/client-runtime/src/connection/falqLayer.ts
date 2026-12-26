/**
 * Lightweight Falq-only connection layer.
 *
 * Connects directly to the primary Falq server via `primaryTransport` (`makeFalqTransport`),
 * pulling in ZERO T3 cloud relay, DPoP proof, legacy multi-route supervisor, or WS-RPC code.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  type PlatformConnectionRegistration,
  connectionRegistrationCatalogEntry,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import type { PrimaryTransport } from "./driver.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  type NetworkStatus,
  NO_REFUSED_ROUTES,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import { ConnectionOnboarding } from "./onboarding.ts";
import {
  EnvironmentNotRegisteredError,
  EnvironmentRegistry,
  PlatformEnvironmentRemovalError,
} from "./registryTag.ts";
import { ConnectionResolver } from "./resolver.ts";
import { EnvironmentSupervisor } from "./supervisorTag.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import {
  EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
  RelayEnvironmentDiscovery,
} from "../relay/discovery.ts";
import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import {
  type RpcSession,
  type RpcSessionOptions,
  ServerConfigSubscription,
} from "../rpc/session.ts";

export interface FalqConnectionLayerOptions extends RpcSessionOptions {
  readonly primaryTransport: PrimaryTransport;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

const remoteUnsupported = () =>
  Effect.fail(
    new ConnectionBlockedError({
      reason: "unsupported",
      detail: "T3 remote relay connections are disabled in Falq.",
    }),
  );

function availableState(
  network: NetworkStatus,
  desired: boolean,
  generation: number,
): SupervisorConnectionState {
  return {
    desired,
    network,
    phase: "available",
    stage: null,
    attempt: 0,
    generation,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: NO_REFUSED_ROUTES,
  };
}

interface FalqEnvHandle {
  entry: ConnectionCatalogEntry;
  readonly supervisor: EnvironmentSupervisor["Service"];
  readonly scope: Scope.Closeable;
}

const makeFalqSupervisor = Effect.fn("FalqConnection.makeSupervisor")(function* (
  initialEntry: ConnectionCatalogEntry,
  primaryTransport: PrimaryTransport,
  connectivity: Connectivity.Connectivity["Service"],
  wakeups: ConnectionWakeups.ConnectionWakeups["Service"],
) {
  const supervisorScope = yield* Scope.Scope;
  let currentEntry = initialEntry;
  let generation = 0;
  let desired = currentEntry.enabled;
  const network = yield* connectivity.status;
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
    availableState(network, desired, generation),
  );
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.none());
  const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.none());
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());

  type Signal = "connect" | "disconnect" | "retry";
  const signals = yield* Queue.unbounded<Signal>();

  const setState = (next: SupervisorConnectionState) => SubscriptionRef.set(state, next);

  const runLoop = Effect.gen(function* () {
    let attempt = 0;
    while (true) {
      if (!desired) {
        yield* SubscriptionRef.set(session, Option.none());
        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* setState(availableState(yield* connectivity.status, false, generation));
        const sig = yield* Queue.take(signals);
        if (sig === "connect" || sig === "retry") desired = true;
        continue;
      }

      attempt += 1;
      generation += 1;
      yield* setState({
        desired: true,
        network: yield* connectivity.status,
        phase: "connecting",
        stage: "preparing",
        attempt,
        generation,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: NO_REFUSED_ROUTES,
      });

      const target = currentEntry.target;
      const profile = Option.getOrUndefined(currentEntry.profile);
      const primaryTarget =
        target._tag === "PrimaryConnectionTarget"
          ? target
          : new PrimaryConnectionTarget({
              environmentId: target.environmentId,
              label: target.label,
              httpBaseUrl: profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : "",
              wsBaseUrl: profile?._tag === "BearerConnectionProfile" ? profile.wsBaseUrl : "",
            });

      const leaseScope = yield* Scope.fork(supervisorScope);
      const outcome: Exit.Exit<RpcSession, ConnectionAttemptError> = yield* Effect.gen(
        function* () {
          const prep = yield* primaryTransport.prepare(primaryTarget);
          yield* SubscriptionRef.set(prepared, Option.some(prep));
          yield* setState({
            desired: true,
            network: yield* connectivity.status,
            phase: "connecting",
            stage: "opening",
            attempt,
            generation,
            lastFailure: null,
            retryAt: null,
            refusedRouteIds: NO_REFUSED_ROUTES,
          });
          const rpc = yield* primaryTransport.connect(prep).pipe(Scope.provide(leaseScope));
          yield* SubscriptionRef.set(openingSession, Option.some(rpc));
          yield* setState({
            desired: true,
            network: yield* connectivity.status,
            phase: "connecting",
            stage: "synchronizing",
            attempt,
            generation,
            lastFailure: null,
            retryAt: null,
            refusedRouteIds: NO_REFUSED_ROUTES,
          });
          yield* rpc.ready;
          return rpc;
        },
      ).pipe(Effect.exit);

      if (Exit.isSuccess(outcome)) {
        const rpc = outcome.value;
        attempt = 0;
        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* SubscriptionRef.set(session, Option.some(rpc));
        yield* setState({
          desired: true,
          network: yield* connectivity.status,
          phase: "connected",
          stage: null,
          attempt: 0,
          generation,
          lastFailure: null,
          retryAt: null,
          refusedRouteIds: NO_REFUSED_ROUTES,
        });

        const stop = yield* Effect.raceFirst(
          rpc.closed.pipe(
            Effect.catch((error) => Effect.succeed({ _tag: "closed" as const, error })),
          ),
          Queue.take(signals).pipe(Effect.map((sig) => ({ _tag: "signal" as const, sig }))),
        );
        yield* SubscriptionRef.set(session, Option.none());
        yield* Scope.close(leaseScope, Exit.void);
        if (stop._tag === "signal" && stop.sig === "disconnect") {
          desired = false;
        }
        continue;
      }

      yield* SubscriptionRef.set(openingSession, Option.none());
      yield* Scope.close(leaseScope, Exit.void);
      const failure = outcome.cause;
      const error =
        failure.reasons.find((r) => r._tag === "Fail")?.error ??
        new ConnectionTransientError({
          reason: "network",
          detail: "Could not connect to Falq.",
        });

      if (error._tag === "ConnectionBlockedError") {
        yield* setState({
          desired: true,
          network: yield* connectivity.status,
          phase: "blocked",
          stage: null,
          attempt,
          generation,
          lastFailure: error,
          retryAt: null,
          refusedRouteIds: NO_REFUSED_ROUTES,
        });
        const sig = yield* Queue.take(signals);
        if (sig === "disconnect") desired = false;
        else attempt = 0;
        continue;
      }

      const delayMs = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 5), RETRY_MAX_MS);
      const nowMs = yield* Clock.currentTimeMillis;
      yield* setState({
        desired: true,
        network: yield* connectivity.status,
        phase: "backoff",
        stage: null,
        attempt,
        generation,
        lastFailure: error,
        retryAt: nowMs + delayMs,
        refusedRouteIds: NO_REFUSED_ROUTES,
      });

      const next = yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(delayMs)).pipe(Effect.as<"timeout">("timeout")),
        Queue.take(signals),
      );
      if (next === "disconnect") desired = false;
      else if (next === "retry") attempt = 0;
    }
  });

  yield* runLoop.pipe(Effect.forkIn(supervisorScope));

  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      reason === "credentials-changed"
        ? Queue.offer(signals, "retry").pipe(Effect.asVoid)
        : Effect.void,
    ),
    Effect.forkIn(supervisorScope),
  );

  return EnvironmentSupervisor.of({
    target: initialEntry.target,
    state,
    session,
    openingSession,
    prepared,
    connect: Effect.suspend(() => {
      desired = true;
      return Queue.offer(signals, "connect").pipe(Effect.asVoid);
    }),
    disconnect: Effect.suspend(() => {
      desired = false;
      return Queue.offer(signals, "disconnect").pipe(Effect.asVoid);
    }),
    retryNow: Effect.suspend(() => {
      desired = true;
      return Queue.offer(signals, "retry").pipe(Effect.asVoid);
    }),
    updateEntry: (entry) =>
      Effect.sync(() => {
        currentEntry = entry;
      }),
  });
});

export function falqLayerWithOptions(options: FalqConnectionLayerOptions) {
  const layerRegistry = Layer.effect(
    EnvironmentRegistry,
    Effect.gen(function* () {
      const registryScope = yield* Scope.Scope;
      const connectivity = yield* Connectivity.Connectivity;
      const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map());
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(yield* connectivity.status);
      const handles = new Map<EnvironmentId, FalqEnvHandle>();

      yield* connectivity.changes.pipe(
        Stream.runForEach((status) => SubscriptionRef.set(networkStatus, status)),
        Effect.forkIn(registryScope),
      );

      const syncEntries = () =>
        SubscriptionRef.set(
          entries,
          new Map([...handles.entries()].map(([id, h]) => [id, h.entry])),
        );

      const ensureHandle = Effect.fn("FalqRegistry.ensureHandle")(function* (
        entry: ConnectionCatalogEntry,
      ) {
        const id = entry.target.environmentId;
        const existing = handles.get(id);
        if (existing !== undefined) {
          existing.entry = entry;
          yield* existing.supervisor.updateEntry?.(entry) ?? Effect.void;
          yield* syncEntries();
          return existing;
        }
        const envScope = yield* Scope.fork(registryScope);
        const supervisor = yield* makeFalqSupervisor(
          entry,
          options.primaryTransport,
          connectivity,
          wakeups,
        ).pipe(Scope.provide(envScope));
        const handle: FalqEnvHandle = { entry, supervisor, scope: envScope };
        handles.set(id, handle);
        yield* syncEntries();
        return handle;
      });

      const getHandle = (
        environmentId: EnvironmentId,
      ): Effect.Effect<FalqEnvHandle, EnvironmentNotRegisteredError> =>
        Effect.suspend(() => {
          const handle = handles.get(environmentId);
          return handle === undefined
            ? Effect.fail(new EnvironmentNotRegisteredError({ environmentId }))
            : Effect.succeed(handle);
        });

      const reconcilePlatform = Effect.fn("FalqRegistry.reconcilePlatform")(function* (
        registrations: ReadonlyArray<PlatformConnectionRegistration>,
      ) {
        const nextIds = new Set(registrations.map((r) => r.target.environmentId));
        for (const [id, handle] of [...handles]) {
          if (handle.entry.target._tag === "PrimaryConnectionTarget" && !nextIds.has(id)) {
            handles.delete(id);
            yield* Scope.close(handle.scope, Exit.void);
          }
        }
        for (const registration of registrations) {
          const entry = connectionRegistrationCatalogEntry(registration);
          yield* ensureHandle(entry);
        }
        yield* syncEntries();
      });

      const register = Effect.fn("FalqRegistry.register")(function* (
        registration: ConnectionRegistration,
      ) {
        const id = registration.target.environmentId;
        if (handles.get(id)?.entry.target._tag === "PrimaryConnectionTarget") return false;
        const entry = connectionRegistrationCatalogEntry(registration);
        yield* ensureHandle(entry);
        return true;
      });

      const remove = Effect.fn("FalqRegistry.remove")(function* (environmentId: EnvironmentId) {
        const handle = yield* getHandle(environmentId);
        if (handle.entry.target._tag === "PrimaryConnectionTarget") {
          return yield* new PlatformEnvironmentRemovalError({ environmentId });
        }
        handles.delete(environmentId);
        yield* Scope.close(handle.scope, Exit.void);
        yield* syncEntries();
      });

      return EnvironmentRegistry.of({
        entries,
        networkStatus,
        start: Effect.void,
        register,
        relayGeneration: Effect.succeed(0),
        assertKnownAddress: () => Effect.void,
        reconcilePlatform,
        remove,
        removeRoute: (environmentId) => remove(environmentId),
        reorderRoutes: () => Effect.void,
        followServerLabel: (environmentId, label) =>
          Effect.gen(function* () {
            const handle = handles.get(environmentId);
            if (handle === undefined) return Option.none();
            const target =
              handle.entry.target._tag === "PrimaryConnectionTarget"
                ? new PrimaryConnectionTarget({ ...handle.entry.target, label })
                : handle.entry.target;
            handle.entry = { ...handle.entry, target };
            yield* syncEntries();
            return Option.some(handle.entry);
          }),
        removeRelayEnvironments: () => Effect.void,
        retryNow: (environmentId) =>
          Effect.gen(function* () {
            const handle = handles.get(environmentId);
            if (handle !== undefined) yield* handle.supervisor.retryNow;
          }),
        setEnabled: (environmentId, enabled) =>
          Effect.gen(function* () {
            const handle = yield* getHandle(environmentId);
            handle.entry = { ...handle.entry, enabled };
            yield* enabled ? handle.supervisor.connect : handle.supervisor.disconnect;
            yield* syncEntries();
          }),
        setPinned: (environmentId, pinned) =>
          Effect.gen(function* () {
            const handle = yield* getHandle(environmentId);
            handle.entry = { ...handle.entry, pinned };
            yield* syncEntries();
          }),
        setCompatibility: (environmentId, error) =>
          Effect.gen(function* () {
            const handle = handles.get(environmentId);
            if (handle === undefined) return;
            const { unsupportedReason: _u, serverUpdateRequired: _s, ...base } = handle.entry;
            handle.entry =
              error === null
                ? base
                : { ...base, unsupportedReason: error.detail, serverUpdateRequired: true };
            yield* syncEntries();
          }),
        state: (environmentId) =>
          getHandle(environmentId).pipe(
            Effect.flatMap((h) => SubscriptionRef.get(h.supervisor.state)),
          ),
        stateChanges: (environmentId) =>
          Stream.unwrap(
            getHandle(environmentId).pipe(
              Effect.map((h) => SubscriptionRef.changes(h.supervisor.state)),
            ),
          ),
        run: (environmentId, effect) =>
          getHandle(environmentId).pipe(
            Effect.flatMap((h) =>
              Effect.provideService(effect, EnvironmentSupervisor, h.supervisor),
            ),
          ),
        runStream: (environmentId, stream) =>
          Stream.unwrap(
            getHandle(environmentId).pipe(
              Effect.map((h) =>
                Stream.provideService(stream, EnvironmentSupervisor, h.supervisor),
              ),
            ),
          ) as never,
        followStream: (environmentId, stream, followOptions) =>
          SubscriptionRef.changes(entries).pipe(
            Stream.map((map) => map.has(environmentId)),
            Stream.changes,
            Stream.switchMap((present) => {
              if (!present) return followOptions?.onRemoved ?? Stream.empty;
              const handle = handles.get(environmentId);
              if (handle === undefined) return followOptions?.onRemoved ?? Stream.empty;
              return Stream.provideService(stream, EnvironmentSupervisor, handle.supervisor);
            }),
          ),
      });
    }),
  );

  const layerDiscovery = Layer.effect(
    RelayEnvironmentDiscovery,
    SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE).pipe(
      Effect.map((state) =>
        RelayEnvironmentDiscovery.of({
          state,
          refresh: Effect.void,
        }),
      ),
    ),
  );

  const layerOnboarding = Layer.succeed(
    ConnectionOnboarding,
    ConnectionOnboarding.of({
      registerPairing: () => remoteUnsupported(),
      registerSsh: () => remoteUnsupported(),
      pairDirectly: () => remoteUnsupported(),
      updateBearer: () => remoteUnsupported(),
      reaches: () => Effect.succeed(false),
    }),
  );

  const layerResolver = Layer.succeed(
    ConnectionResolver,
    ConnectionResolver.of({
      prepare: () => remoteUnsupported(),
      prepareForUpdate: () => remoteUnsupported(),
    }),
  );

  const layerRemoteAuth = Layer.succeed(
    RemoteEnvironmentAuthorization,
    RemoteEnvironmentAuthorization.of({
      authorizeBearer: () => remoteUnsupported(),
      authorizeDpop: () => remoteUnsupported(),
      authorizeDirectDpop: () => remoteUnsupported(),
      authorizeDirectDpopHttp: () => remoteUnsupported(),
      authorizeDpopHttp: () => remoteUnsupported(),
      rememberCheckedDescriptor: () => Effect.void,
      renewDpopBeforeExpiry: () => remoteUnsupported(),
    }),
  );

  const layerStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry;
      const platformSource = yield* PlatformConnectionSource.PlatformConnectionSource;
      const platformApplied = yield* Deferred.make<void>();
      const markPlatformApplied = Deferred.succeed(platformApplied, undefined);
      yield* platformSource.registrations.pipe(
        Stream.runForEach((registrations) =>
          registry
            .reconcilePlatform(registrations)
            .pipe(Effect.andThen(registrations.length > 0 ? markPlatformApplied : Effect.void)),
        ),
        Effect.ensuring(markPlatformApplied),
        Effect.forkScoped,
      );
    }).pipe(Effect.withSpan("clientRuntime.connection.falq.start")),
  );

  const layerServerConfigSubscription = Layer.succeed(ServerConfigSubscription, options);

  return layerStartup.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerRegistry,
        layerDiscovery,
        layerOnboarding,
        layerResolver,
        layerServerConfigSubscription,
        layerRemoteAuth,
      ),
    ),
  );
}
