import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { AuthMcpClientAccess, AuthEnvironmentScope } from "./auth.ts";

/** What went wrong with one link, as a batch reports it per machine. */
export type PeerLinkFailureKind = "unreachable" | "code_refused" | "wrong_environment" | "other";

/**
 * A client of this environment asks it for a pairing code from one it links to, to link another
 * environment there with: the linked one mints it, so the user fetches none.
 */
export const PeerLinkLinkPairingInput = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
  /** The access the new link will have. */
  access: AuthMcpClientAccess,
});
export type PeerLinkLinkPairingInput = typeof PeerLinkLinkPairingInput.Type;

/** What a linking environment asks of the linked one, over the link, for one of its clients. */
export const PeerLinkClientPairingRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** The client's scopes on the linking environment. The credential never carries more. */
    scopes: Schema.Array(AuthEnvironmentScope),
    /** The client's name there, shown in Connections here. */
    clientLabel: TrimmedNonEmptyString,
    /**
     * Set when the pairing is for a link from another environment, not for the client itself: the
     * credential is then a link pairing code at this access, and `scopes` is not used.
     */
    link: Schema.optionalKey(Schema.Struct({ access: AuthMcpClientAccess })),
  }))();
export type PeerLinkClientPairingRequest = typeof PeerLinkClientPairingRequest.Type;

export const PeerLinkClientPairingCredential = /* @__PURE__ */ Schema.Struct({
  credential: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type PeerLinkClientPairingCredential = typeof PeerLinkClientPairingCredential.Type;
