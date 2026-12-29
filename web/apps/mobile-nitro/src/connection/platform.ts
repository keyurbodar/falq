import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  Wakeups,
} from "@falq/client-runtime/connection";
import { EnvironmentId } from "@falq/contracts/baseSchemas";
import { ClientCapabilities, Persistence, PlatformConnectionSource } from "@falq/client-runtime/platform";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@falq/client-runtime/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import type { NetworkPath } from "app-t3platform";

import { m as mNow } from "../i18n/messages.ts";
import {
  currentAppState,
  currentNetworkPath,
  lastBackgroundDurationMs,
  onAppStateChange,
  onNetworkPathChange,
} from "../platform/deviceSignals.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { resolveNitroApplicationActiveWakeup } from "./appStateWakeups.ts";
import * as EnvironmentCache from "./cache.ts";
import * as EnvironmentOwnedData from "./environmentOwnedData.ts";

const unsupported = (feature: string) =>
  new ConnectionBlockedError({
    reason: "unsupported",
    detail: `${feature} environments are only available in the desktop app.`,
  });

const CLERK_TOKEN_TIMEOUT = "15 seconds";

const networkStatus = (path: NetworkPath) =>
  path.status === "online" || path.status === "offline" ? path.status : "unknown";

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(() => networkStatus(currentNetworkPath())),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const offer = () => Queue.offerUnsafe(queue, networkStatus(currentNetworkPath()));
        const stopNetwork = onNetworkPathChange(offer);
        const stopAppState = onAppStateChange((state) => {
          if (state === "active") offer();
        });
        return () => {
          stopNetwork();
          stopAppState();
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.asVoid),
  ),
});

/** Wake on interface moves too; online/offline alone misses Wi-Fi to cellular. */
const networkPathChanges = Stream.callback<"network-changed">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let previous = currentNetworkPath();
      return onNetworkPathChange((path) => {
        if (
          path.status === "online" &&
          previous.status === "online" &&
          path.kind !== previous.kind
        ) {
          Queue.offerUnsafe(queue, "network-changed");
        }
        previous = path;
      });
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

// This module loads with the app, so it stands for when the process started.
const processStartedAtMs = Date.now();

const applicationActiveChanges = Stream.callback<
  "application-active-probe" | "application-active-long"
>((queue) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      let backgroundedAtMs = currentAppState() === "background" ? nowMs : null;
      // Only while the launch's own activation is still to come.
      let launchedAtMs: number | null = currentAppState() === "active" ? null : processStartedAtMs;
      return onAppStateChange((state) => {
        if (state === "background") {
          backgroundedAtMs = Date.now();
          return;
        }
        if (state !== "active") return;
        const wakeup = resolveNitroApplicationActiveWakeup({
          nativeBackgroundDurationMs: lastBackgroundDurationMs(),
          fallbackBackgroundedAtMs: backgroundedAtMs,
          nowMs: Date.now(),
          launchedAtMs,
        });
        backgroundedAtMs = null;
        launchedAtMs = null;
        if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
      });
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

const layerWakeups = Wakeups.layer({
  appState: { current: currentAppState, onChange: onAppStateChange },
  changes: Stream.mergeAll(
    [
      applicationActiveChanges,
      networkPathChanges,
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
    ],
    { concurrency: "unbounded" },
  ),
});

const layerCapabilities = Layer.succeedContext(
  Context.make(
    ClientCapabilities.CloudSession,
    ClientCapabilities.CloudSession.of({
      // Authorization compares sessions by reference, so this must return the atom's own object.
      identity: Effect.sync(() =>
        Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
      ),
      clerkToken: Effect.gen(function* () {
        const session = appAtomRegistry.get(managedRelaySessionAtom);
        if (session === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: mNow(msg`Sign in to ${{ product: "Falq" }} to connect this environment.`),
          });
        }
        const token = yield* session.readClerkToken().pipe(
          Effect.mapError(
            (error) => new ConnectionTransientError({ reason: "network", detail: error.message }),
          ),
          Effect.timeoutOrElse({
            duration: CLERK_TOKEN_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: mNow(msg`The ${{ product: "Falq" }} session is unavailable.`),
                }),
              ),
          }),
        );
        if (token === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: mNow(msg`The ${{ product: "Falq" }} session is unavailable.`),
          });
        }
        return token;
      }),
    }),
  ).pipe(
    Context.add(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({ bearerToken: Effect.succeedNone }),
    ),
    Context.add(ClientCapabilities.AnalyticsDevice, { id: Effect.succeedNone }),
    Context.add(
      ClientCapabilities.RelayDeviceIdentity,
      ClientCapabilities.RelayDeviceIdentity.of({ deviceId: Effect.succeedNone }),
    ),
    Context.add(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: {
          // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stored by the server
          label: "Falq Nitro",
          deviceType: "mobile",
          os: Platform.OS === "android" ? "Android" : "iOS",
          surface: "mobile",
        },
      }),
    ),
    Context.add(
      ClientCapabilities.SshEnvironmentGateway,
      ClientCapabilities.SshEnvironmentGateway.of({
        provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
          Effect.fail(unsupported("SSH")),
        ),
        prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
          Effect.fail(unsupported("SSH")),
        ),
        disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
          () => Effect.void,
        ),
      }),
    ),
  ),
);

declare const __DEV__: boolean | undefined;

const FALQ_LOCAL_HTTP = "http://127.0.0.1:4243";
const FALQ_LOCAL_WS = "ws://127.0.0.1:4243";

function isDevEnvironment(): boolean {
  return typeof __DEV__ !== "undefined" && __DEV__ === true;
}

const layerPlatformConnectionSource = Layer.effect(
  PlatformConnectionSource.PlatformConnectionSource,
  Effect.gen(function* () {
    const targetStore = yield* Persistence.ConnectionTargetStore;
    const savedTargets = yield* targetStore.list.pipe(Effect.catch(() => Effect.succeed([])));
    const registrations =
      isDevEnvironment() && savedTargets.length === 0
        ? [
            new PrimaryConnectionRegistration({
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make("69e90c5e-e76b-43b1-af91-7342515eaaa8"),
                label: "Falq Local",
                httpBaseUrl: FALQ_LOCAL_HTTP,
                wsBaseUrl: FALQ_LOCAL_WS,
              }),
            }),
          ]
        : [];
    return PlatformConnectionSource.PlatformConnectionSource.of({
      registrations: Stream.make(registrations),
    });
  }),
);

export const layer = Layer.mergeAll(
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  EnvironmentCache.layer,
  EnvironmentCache.queryStoreLayer,
  EnvironmentOwnedData.layer,
);
