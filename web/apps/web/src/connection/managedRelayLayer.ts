import { ManagedRelay } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * Inert ManagedRelay layer for Falq: T3 cloud relay & DPoP signing are disabled, keeping
 * `dpopKey`, `managedRelayClient`, and `remoteRuntime` completely out of the boot closure.
 */
const disabled = () => Effect.die("T3 managed relay is disabled in Falq.");

const layerRelayDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: disabled(),
    createProof: () => disabled(),
  }),
);

export const layer = (relayUrl: string) =>
  Layer.merge(
    Layer.succeed(
      ManagedRelay.ManagedRelayClient,
      ManagedRelay.ManagedRelayClient.of({
        relayUrl,
        listEnvironments: () => disabled(),
        listDevices: () => disabled(),
        createEnvironmentLinkChallenge: () => disabled(),
        linkEnvironment: () => disabled(),
        unlinkEnvironment: () => disabled(),
        getT3ChatLink: () => disabled(),
        listHostRequests: () => disabled(),
        approveHostRequest: () => disabled(),
        rejectHostRequest: () => disabled(),
        createT3ChatLinkRequest: () => disabled(),
        unlinkT3Chat: () => disabled(),
        getEnvironmentStatus: () => disabled(),
        connectEnvironment: () => disabled(),
        registerDevice: () => disabled(),
        unregisterDevice: () => disabled(),
        registerLiveActivity: () => disabled(),
        getAgentActivitySnapshot: () => disabled(),
        resetTokenCache: Effect.void,
      }),
    ),
    layerRelayDpopSigner,
  );
