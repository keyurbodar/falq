import {
  AuthEnvironmentScope,
  legacyScopes,
  AuthStandardClientScopes,
  AuthRelayConfigureScope,
  AuthClientMetadataDeviceType,
  AuthMcpClientAccess,
  authScopeResponseFields,
  ServerAuthSessionMethod,
} from "./authCore.ts";
import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  ClientSurface,
  ClientWebDeployment,
  AuthSessionId,
} from "./baseSchemas.ts";

export function authScopeResponse(scopes: ReadonlyArray<AuthEnvironmentScope>) {
  return { scopes: scopes.filter((scope) => legacyScopes.has(scope)), permissions: scopes };
}

export const AuthAdministrativeClientScopes = /* @__PURE__ */ (() =>
  [...AuthStandardClientScopes, AuthRelayConfigureScope] as const)();

export const AuthClientPresentationMetadata = /* @__PURE__ */ (() =>
  Schema.Struct({
    label: Schema.optionalKey(TrimmedNonEmptyString),
    deviceType: Schema.optionalKey(AuthClientMetadataDeviceType),
    os: Schema.optionalKey(TrimmedNonEmptyString),
    osMajorVersion: Schema.optionalKey(Schema.Int),
    deviceModel: Schema.optionalKey(TrimmedNonEmptyString),
    surface: Schema.optionalKey(ClientSurface),
    webDeployment: Schema.optionalKey(ClientWebDeployment),
    browser: Schema.optionalKey(TrimmedNonEmptyString),
    appVersion: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type AuthClientPresentationMetadata = typeof AuthClientPresentationMetadata.Type;

/** The random part of a one-time pairing code: this many characters from this alphabet. */
export const PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIRING_CODE_LENGTH = 12;

const MCP_APPROVAL_CODE_PREFIXES = {
  "read-only": "READ",
  "approval-required": "SUPERVISED",
  "auto-accept-edits": "EDITS",
  auto: "AUTO",
  "full-access": "FULL",
} as const satisfies Record<AuthMcpClientAccess, string>;

const MCP_APPROVAL_CODE_PATTERN = /* @__PURE__ */ (() =>
  new RegExp(
    `^(${Object.values(MCP_APPROVAL_CODE_PREFIXES).join("|")})-([${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}})$`,
    "i",
  ))();

/** A pairing code that approves one agent sign-in at `access`, such as `AUTO-Q8RZ3NWD5KTC`. */
export const mcpApprovalCode = (access: AuthMcpClientAccess, token: string): string =>
  `${MCP_APPROVAL_CODE_PREFIXES[access]}-${token}`;

/** The level a code approves and the code as issued, or undefined for any other code. */
export function parseMcpApprovalCode(
  code: string,
): { readonly access: AuthMcpClientAccess; readonly code: string } | undefined {
  const match = MCP_APPROVAL_CODE_PATTERN.exec(code.trim());
  if (match === null) return undefined;
  const prefix = match[1]!.toUpperCase();
  const access = AuthMcpClientAccess.literals.find(
    (level) => MCP_APPROVAL_CODE_PREFIXES[level] === prefix,
  );
  return access && { access, code: mcpApprovalCode(access, match[2]!.toUpperCase()) };
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * A short code both sides show for a T3 Connect device, read from its proof key thumbprint.
 * The waiting device and the approver compare it so an approval lands on the device in hand.
 */
export function connectDeviceVerificationCode(proofKeyThumbprint: string): string {
  let code = "";
  for (const character of proofKeyThumbprint.slice(0, 8)) {
    const value = Math.max(0, BASE64URL_ALPHABET.indexOf(character));
    code += PAIRING_CODE_ALPHABET[value % PAIRING_CODE_ALPHABET.length]!;
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export const AuthClientMetadata = /* @__PURE__ */ (() =>
  Schema.Struct({
    label: Schema.optionalKey(TrimmedNonEmptyString),
    ipAddress: Schema.optionalKey(TrimmedNonEmptyString),
    userAgent: Schema.optionalKey(TrimmedNonEmptyString),
    deviceType: AuthClientMetadataDeviceType,
    os: Schema.optionalKey(TrimmedNonEmptyString),
    browser: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type AuthClientMetadata = typeof AuthClientMetadata.Type;

/** A T3 Connect device waiting for someone on this environment to approve it. */
export const AuthConnectDeviceRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    verificationCode: TrimmedNonEmptyString,
    /** What the device said about itself when it first asked. Absent until it does. */
    client: Schema.optionalKey(AuthClientMetadata),
  }))();
export type AuthConnectDeviceRequest = typeof AuthConnectDeviceRequest.Type;

export const AuthPairingLink = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    ...authScopeResponseFields,
    subject: TrimmedNonEmptyString,
    label: Schema.optionalKey(TrimmedNonEmptyString),
    createdAt: Schema.DateTimeUtc,
    expiresAt: Schema.DateTimeUtc,
    /** Set while a T3 Connect device waits for approval. Older servers never send it. */
    connectDeviceRequest: Schema.optionalKey(AuthConnectDeviceRequest),
  }))();
export type AuthPairingLink = typeof AuthPairingLink.Type;

/** A T3 Connect device key this environment trusts to connect without asking again. */
export const AuthConnectDevice = /* @__PURE__ */ (() =>
  Schema.Struct({
    proofKeyThumbprint: TrimmedNonEmptyString,
    verificationCode: TrimmedNonEmptyString,
    client: Schema.optionalKey(AuthClientMetadata),
    approvedAt: Schema.DateTimeUtc,
  }))();
export type AuthConnectDevice = typeof AuthConnectDevice.Type;

export const AuthClientSession = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessionId: AuthSessionId,
    subject: TrimmedNonEmptyString,
    ...authScopeResponseFields,
    method: ServerAuthSessionMethod,
    client: AuthClientMetadata,
    issuedAt: Schema.DateTimeUtc,
    expiresAt: Schema.DateTimeUtc,
    lastConnectedAt: Schema.NullOr(Schema.DateTimeUtc),
    connected: Schema.Boolean,
    current: Schema.Boolean,
    /**
     * The device key the session is bound to, which `AuthConnectDevice` names too. Revoking a session
     * that has one ends every session of that key. Absent without a key, and from older servers.
     */
    proofKeyThumbprint: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type AuthClientSession = typeof AuthClientSession.Type;

export const AuthAccessSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    pairingLinks: Schema.Array(AuthPairingLink),
    clientSessions: Schema.Array(AuthClientSession),
    /** Older servers omit it; they have no device approval. */
    connectDevices: Schema.optionalKey(Schema.Array(AuthConnectDevice)),
  }))();
export type AuthAccessSnapshot = typeof AuthAccessSnapshot.Type;

export const AuthAccessStreamSnapshotEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    revision: Schema.Number,
    type: Schema.Literal("snapshot"),
    payload: AuthAccessSnapshot,
  }))();
export type AuthAccessStreamSnapshotEvent = typeof AuthAccessStreamSnapshotEvent.Type;

export const AuthAccessStreamPairingLinkUpsertedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    revision: Schema.Number,
    type: Schema.Literal("pairingLinkUpserted"),
    payload: AuthPairingLink,
  }))();
export type AuthAccessStreamPairingLinkUpsertedEvent =
  typeof AuthAccessStreamPairingLinkUpsertedEvent.Type;

export const AuthAccessStreamPairingLinkRemovedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    revision: Schema.Number,
    type: Schema.Literal("pairingLinkRemoved"),
    payload: Schema.Struct({
      id: TrimmedNonEmptyString,
    }),
  }))();
export type AuthAccessStreamPairingLinkRemovedEvent =
  typeof AuthAccessStreamPairingLinkRemovedEvent.Type;

export class AuthAccessStreamError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AuthAccessStreamError>()("AuthAccessStreamError", {
      message: Schema.String,
    }))() {}

export const AuthAccessStreamClientUpsertedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    revision: Schema.Number,
    type: Schema.Literal("clientUpserted"),
    payload: AuthClientSession,
  }))();
export type AuthAccessStreamClientUpsertedEvent = typeof AuthAccessStreamClientUpsertedEvent.Type;

export const AuthAccessStreamClientRemovedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    revision: Schema.Number,
    type: Schema.Literal("clientRemoved"),
    payload: Schema.Struct({
      sessionId: AuthSessionId,
    }),
  }))();
export type AuthAccessStreamClientRemovedEvent = typeof AuthAccessStreamClientRemovedEvent.Type;

export const AuthAccessStreamEvent = /* @__PURE__ */ Schema.Union([
  AuthAccessStreamSnapshotEvent,
  AuthAccessStreamPairingLinkUpsertedEvent,
  AuthAccessStreamPairingLinkRemovedEvent,
  AuthAccessStreamClientUpsertedEvent,
  AuthAccessStreamClientRemovedEvent,
]);
export type AuthAccessStreamEvent = typeof AuthAccessStreamEvent.Type;

/**
 * The `software_id` another T3 Code environment registers with when it links
 * to this one. Its session is then a peer link: the work it starts here stays
 * within that link. Claiming it only ever adds limits.
 */
export const MCP_PEER_LINK_SOFTWARE_ID = "t3code-peer-link";
