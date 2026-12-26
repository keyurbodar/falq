import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString, EnvironmentId } from "./baseSchemas.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";

export const RelayManagedEndpointProviderKind = /* @__PURE__ */ Schema.Literals([
  "manual",
  "cloudflare_tunnel",
  "t3_relay",
]);
export type RelayManagedEndpointProviderKind = typeof RelayManagedEndpointProviderKind.Type;

export const RelayManagedEndpoint = /* @__PURE__ */ Schema.Struct({
  httpBaseUrl: TrimmedNonEmptyString,
  wsBaseUrl: TrimmedNonEmptyString,
  providerKind: RelayManagedEndpointProviderKind,
});
export type RelayManagedEndpoint = typeof RelayManagedEndpoint.Type;

export const RelayManagedEndpointOrigin = /* @__PURE__ */ (() =>
  Schema.Struct({
    localHttpHost: TrimmedNonEmptyString,
    localHttpPort: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(65_535),
    ),
  }))();
export type RelayManagedEndpointOrigin = typeof RelayManagedEndpointOrigin.Type;

export const RelayManagedEndpointRuntimeConfig = /* @__PURE__ */ (() =>
  Schema.Struct({
    providerKind: RelayManagedEndpointProviderKind,
    connectorToken: TrimmedNonEmptyString,
    tunnelId: Schema.optional(TrimmedNonEmptyString),
    tunnelName: Schema.optional(TrimmedNonEmptyString),
  }))();
export type RelayManagedEndpointRuntimeConfig = typeof RelayManagedEndpointRuntimeConfig.Type;

export const RelayLinkProofRequest = /* @__PURE__ */ Schema.Struct({
  challenge: Schema.String,
  relayIssuer: Schema.String,
  endpoint: RelayManagedEndpoint,
  origin: RelayManagedEndpointOrigin,
});
export type RelayLinkProofRequest = typeof RelayLinkProofRequest.Type;

export const RelayEnvironmentConfigRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    relayUrl: Schema.String,
    relayIssuer: Schema.optional(Schema.String),
    cloudUserId: Schema.String,
    environmentCredential: Schema.String,
    cloudMintPublicKey: Schema.String,
    endpointRuntime: Schema.NullOr(RelayManagedEndpointRuntimeConfig),
  }))();
export type RelayEnvironmentConfigRequest = typeof RelayEnvironmentConfigRequest.Type;

export const RelayEnvironmentLinkProof = TrimmedNonEmptyString;
export type RelayEnvironmentLinkProof = typeof RelayEnvironmentLinkProof.Type;

/**
 * Which part of the path from the relay to the environment failed. `tunnel_down`
 * means Cloudflare has no live connector for the tunnel; `origin_unreachable`
 * means the tunnel answered but T3 Code behind it did not. Optional on the wire
 * so old relays and old clients keep working.
 */
export const RelayEnvironmentEndpointFailure = /* @__PURE__ */ Schema.Literals([
  "tunnel_down",
  "origin_unreachable",
  "dns",
  "tls",
  "refused",
  "timeout",
  "invalid_response",
  "unknown",
]);
export type RelayEnvironmentEndpointFailure = typeof RelayEnvironmentEndpointFailure.Type;

export const RelayCloudMintCredentialProof = TrimmedNonEmptyString;
export type RelayCloudMintCredentialProof = typeof RelayCloudMintCredentialProof.Type;

export const RelayCloudMintCredentialRequest = /* @__PURE__ */ Schema.Struct({
  proof: RelayCloudMintCredentialProof,
});
export type RelayCloudMintCredentialRequest = typeof RelayCloudMintCredentialRequest.Type;

export const RelayCloudEnvironmentHealthProof = TrimmedNonEmptyString;
export type RelayCloudEnvironmentHealthProof = typeof RelayCloudEnvironmentHealthProof.Type;

export const RelayCloudEnvironmentHealthRequest = /* @__PURE__ */ Schema.Struct({
  proof: RelayCloudEnvironmentHealthProof,
});
export type RelayCloudEnvironmentHealthRequest = typeof RelayCloudEnvironmentHealthRequest.Type;

export const RelayEnvironmentHealthResponse = /* @__PURE__ */ (() =>
  Schema.Struct({
    environmentId: EnvironmentId,
    status: Schema.Literal("online"),
    descriptor: ExecutionEnvironmentDescriptor,
    checkedAt: TrimmedNonEmptyString,
    proof: TrimmedNonEmptyString,
  }))();
export type RelayEnvironmentHealthResponse = typeof RelayEnvironmentHealthResponse.Type;

export const RelayEnvironmentMintResponse = /* @__PURE__ */ Schema.Struct({
  credential: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
  proof: TrimmedNonEmptyString,
});
export type RelayEnvironmentMintResponse = typeof RelayEnvironmentMintResponse.Type;
