import type {
  RelayAgentActivitySnapshotResponse,
  RelayClientDeviceRecord,
  RelayClientEnvironmentRecord,
  RelayDeviceRegistrationRequest,
  RelayDpopAccessTokenScope,
  RelayEnvironmentConnectResponse,
  RelayEnvironmentLinkChallengeRequest,
  RelayEnvironmentLinkChallengeResponse,
  RelayEnvironmentLinkRequest,
  RelayEnvironmentLinkResponse,
  RelayEnvironmentStatusResponse,
  RelayHostRequest,
  RelayHostRequestId,
  RelayLiveActivityRegistrationRequest,
  RelayOkResponse,
  RelayPublicClientId,
  RelayT3ChatLinkRequestResponse,
  RelayT3ChatLinkResponse,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpMethod from "effect/http/HttpMethod";

import { lazyRemoteService } from "../connection/loadRemoteRuntime.ts";
import type { DpopProofKey } from "./dpopProof.ts";
import type {
  ManagedRelayClientError,
  ManagedRelayDpopKeyLoadError,
  ManagedRelayDpopProofCreationError,
} from "./managedRelayClient.ts";

export interface ManagedRelayDpopProofInput {
  readonly method: HttpMethod.HttpMethod;
  readonly url: string;
  readonly accessToken?: string;
}

export class ManagedRelayDpopSigner extends Context.Service<
  ManagedRelayDpopSigner,
  {
    readonly thumbprint: Effect.Effect<string, ManagedRelayDpopKeyLoadError>;
    readonly createProof: (
      input: ManagedRelayDpopProofInput,
    ) => Effect.Effect<string, ManagedRelayDpopProofCreationError>;
  }
>()("@t3tools/client-runtime/relay/managedRelay/ManagedRelayDpopSigner") {}

export interface ManagedRelayAccessTokenCacheEntry {
  readonly accountId: string;
  readonly clientId: RelayPublicClientId;
  readonly relayUrl: string;
  readonly thumbprint: string;
  readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
  readonly accessToken: string;
  readonly expiresAtMillis: number;
}

export interface ManagedRelayAccessTokenStore {
  readonly load: Effect.Effect<ReadonlyArray<ManagedRelayAccessTokenCacheEntry>>;
  readonly save: (entries: ReadonlyArray<ManagedRelayAccessTokenCacheEntry>) => Effect.Effect<void>;
  readonly clear: Effect.Effect<void>;
}

export interface ManagedRelayAuthorization {
  readonly accessToken: string;
  readonly proof: string;
  readonly thumbprint: string;
}

export interface ManagedRelayClientLayerOptions {
  readonly relayUrl: string;
  readonly clientId: RelayPublicClientId;
  readonly accessTokenStore?: ManagedRelayAccessTokenStore;
}

export class ManagedRelayClient extends Context.Service<
  ManagedRelayClient,
  {
    readonly relayUrl: string;
    readonly listEnvironments: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientEnvironmentRecord>, ManagedRelayClientError>;
    readonly listDevices: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, ManagedRelayClientError>;
    readonly createEnvironmentLinkChallenge: (input: {
      readonly clerkToken: string;
      readonly payload: RelayEnvironmentLinkChallengeRequest;
    }) => Effect.Effect<RelayEnvironmentLinkChallengeResponse, ManagedRelayClientError>;
    readonly linkEnvironment: (input: {
      readonly clerkToken: string;
      readonly payload: RelayEnvironmentLinkRequest;
    }) => Effect.Effect<RelayEnvironmentLinkResponse, ManagedRelayClientError>;
    readonly unlinkEnvironment: (input: {
      readonly clerkToken: string;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getT3ChatLink: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayT3ChatLinkResponse, ManagedRelayClientError>;
    /** Pending and approved requests addressed to the signed-in account. */
    readonly listHostRequests: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayHostRequest>, ManagedRelayClientError>;
    /** Approves only while pending and only for the key the approver was shown. */
    readonly approveHostRequest: (input: {
      readonly clerkToken: string;
      readonly requestId: RelayHostRequestId;
      readonly hostKeyThumbprint: string;
    }) => Effect.Effect<RelayHostRequest, ManagedRelayClientError>;
    readonly rejectHostRequest: (input: {
      readonly clerkToken: string;
      readonly requestId: RelayHostRequestId;
    }) => Effect.Effect<RelayHostRequest, ManagedRelayClientError>;
    readonly createT3ChatLinkRequest: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayT3ChatLinkRequestResponse, ManagedRelayClientError>;
    readonly unlinkT3Chat: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getEnvironmentStatus: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
    }) => Effect.Effect<RelayEnvironmentStatusResponse, ManagedRelayClientError>;
    readonly connectEnvironment: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly deviceId?: string;
    }) => Effect.Effect<RelayEnvironmentConnectResponse, ManagedRelayClientError>;
    readonly registerDevice: (input: {
      readonly clerkToken: string;
      readonly payload: RelayDeviceRegistrationRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly unregisterDevice: (input: {
      readonly clerkToken: string;
      readonly deviceId: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly registerLiveActivity: (input: {
      readonly clerkToken: string;
      readonly payload: RelayLiveActivityRegistrationRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getAgentActivitySnapshot: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayAgentActivitySnapshotResponse, ManagedRelayClientError>;
    readonly resetTokenCache: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/managedRelay/ManagedRelayClient") {}

/** The relay client, loaded by the first request that a signed-in account makes. */
export const layer = (options: ManagedRelayClientLayerOptions) =>
  Layer.effect(
    ManagedRelayClient,
    Effect.gen(function* () {
      const load = yield* lazyRemoteService(({ ManagedRelayClient: relay }) => relay.make(options));
      const client = Effect.orDie(load);
      const lazy =
        <Input, A, E>(
          call: (service: ManagedRelayClient["Service"], input: Input) => Effect.Effect<A, E>,
        ) =>
        (input: Input) =>
          Effect.flatMap(client, (service) => call(service, input));
      return ManagedRelayClient.of({
        relayUrl: options.relayUrl,
        listEnvironments: lazy((service, input) => service.listEnvironments(input)),
        listDevices: lazy((service, input) => service.listDevices(input)),
        createEnvironmentLinkChallenge: lazy((service, input) =>
          service.createEnvironmentLinkChallenge(input),
        ),
        linkEnvironment: lazy((service, input) => service.linkEnvironment(input)),
        unlinkEnvironment: lazy((service, input) => service.unlinkEnvironment(input)),
        getT3ChatLink: lazy((service, input) => service.getT3ChatLink(input)),
        listHostRequests: lazy((service, input) => service.listHostRequests(input)),
        approveHostRequest: lazy((service, input) => service.approveHostRequest(input)),
        rejectHostRequest: lazy((service, input) => service.rejectHostRequest(input)),
        createT3ChatLinkRequest: lazy((service, input) => service.createT3ChatLinkRequest(input)),
        unlinkT3Chat: lazy((service, input) => service.unlinkT3Chat(input)),
        getEnvironmentStatus: lazy((service, input) => service.getEnvironmentStatus(input)),
        connectEnvironment: lazy((service, input) => service.connectEnvironment(input)),
        registerDevice: lazy((service, input) => service.registerDevice(input)),
        unregisterDevice: lazy((service, input) => service.unregisterDevice(input)),
        registerLiveActivity: lazy((service, input) => service.registerLiveActivity(input)),
        getAgentActivitySnapshot: lazy((service, input) => service.getAgentActivitySnapshot(input)),
        resetTokenCache: Effect.flatMap(client, (service) => service.resetTokenCache),
      });
    }),
  );

export interface DpopSignerOptions<E, R> {
  readonly keyStore: ManagedRelayDpopKeyLoadError["keyStore"];
  readonly loadOrCreateKey: Effect.Effect<DpopProofKey, E, R>;
}

/** A DPoP signer that loads its key, and the code that signs with it, on the first proof. */
export const layerDpopSigner = <E, R>(options: DpopSignerOptions<E, R>) =>
  Layer.effect(
    ManagedRelayDpopSigner,
    Effect.gen(function* () {
      const load = yield* lazyRemoteService(({ DpopProof }) => DpopProof.makeSigner(options));
      const signer = Effect.orDie(load);
      return ManagedRelayDpopSigner.of({
        thumbprint: Effect.flatMap(signer, (service) => service.thumbprint),
        createProof: (input) => Effect.flatMap(signer, (service) => service.createProof(input)),
      });
    }),
  );
