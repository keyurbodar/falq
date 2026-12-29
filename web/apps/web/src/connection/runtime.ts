import * as ClientState from "@falq/client-runtime/state/client-state";
import type { ConnectionTarget } from "@falq/client-runtime/connection";
import { falqLayerWithOptions } from "@falq/client-runtime/connection/falq-layer";
import { makeFalqTransport } from "@falq/client-runtime/falq";
import { ClientCapabilities } from "@falq/client-runtime/platform";
import type { ServerConfigSubscriptionOptions } from "@falq/client-runtime/state/server";
import { ShellSnapshotLoader } from "@falq/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@falq/client-runtime/state/threads";
import { PullRequestDiffLoader } from "@falq/client-runtime/state/pull-requests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { handlePrimaryAuthRejected } from "../environments/primary/auth";
import { readPrimaryBearerToken, readStoredAccessKey } from "../environments/primary/accessKey";
import { isLocalEnvironmentDisabled } from "../localEnvironment";

import * as Runtime from "../lib/runtime";
import { observeExtensionEvents } from "../plugins/extensionEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { observeFalqMachineEvents } from "../state/falqMachines";
import * as BackgroundActivityReporter from "../lib/backgroundActivityReporter";
import {
  clearHotSnapshot,
  readServerInlinedBoot,
} from "./falqHotSnapshot";
import * as ConnectionPlatform from "./platform";

type FalqTransportOptions = Parameters<typeof makeFalqTransport>[0];
type FalqSocket = ReturnType<NonNullable<FalqTransportOptions["webSocket"]>>;

/** The transport's own socket, which extension events are also read from. */
const openFalqSocket = (url: string, protocols: ReadonlyArray<string>): FalqSocket => {
  const socket = new WebSocket(url, [...protocols]);
  observeExtensionEvents(socket);
  observeFalqMachineEvents(socket);
  return socket as unknown as FalqSocket;
};

/** Only the local machine's environment feeds theme palettes; skip remote theme streams unless local is off and host lookup runs asynchronously. */
export function shouldSubscribeEnvironmentThemes(target: ConnectionTarget): boolean {
  return target._tag === "PrimaryConnectionTarget" || isLocalEnvironmentDisabled();
}

export const WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS = {
  keybindingsOverridesOnly: true,
  sparseSettings: true,
  environmentThemes: shouldSubscribeEnvironmentThemes,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} satisfies ServerConfigSubscriptionOptions;

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerSnapshotLoader = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
  PullRequestDiffLoader.layer,
  Layer.succeed(ClientCapabilities.TimelineHistoryGaps, true),
);

const layerClientState = ClientState.layer();

const layerFalqConnection = falqLayerWithOptions({
  ...WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
  pingInterval: "10 seconds",
  primaryTransport: makeFalqTransport({
    atomRegistry: appAtomRegistry,
    bearerToken: Effect.promise(readPrimaryBearerToken).pipe(Effect.map(Option.fromNullishOr)),
    webSocket: openFalqSocket,
    onAuthRejected: (rejectedToken) => {
      handlePrimaryAuthRejected(rejectedToken);
      // The key is kept when a newer one was saved meanwhile.
      if (readStoredAccessKey() === null) clearHotSnapshot();
    },
    serverInlinedBoot: (owner) => readServerInlinedBoot(owner),
  }),
});

type ConnectionLayerSource =
  | typeof layerClientState
  | typeof layerFalqConnection
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivityReporter.layerObserver
  | typeof BackgroundActivityReporter.layer;

const layerProvidedClientConnection = layerClientState.pipe(
  Layer.provideMerge(layerSnapshotLoader),
  Layer.provideMerge(layerFalqConnection),
  Layer.provideMerge(
    Layer.mergeAll(
      Runtime.layer,
      layerProvidedConnectionPlatform,
      BackgroundActivityReporter.layerObserver,
    ),
  ),
);

const layerConnection = BackgroundActivityReporter.layer.pipe(
  Layer.provideMerge(layerProvidedClientConnection),
);

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = Atom.runtime(layerConnection);
