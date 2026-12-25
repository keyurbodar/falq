// RFC 9449 DPoP proofs for relay requests. Platforms supply the key: web keeps a
// non-extractable WebCrypto key, mobile signs with the platform's P-256 through a native module.
import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import { normalizeDpopHtu, type DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";

import {
  type DpopSignerOptions,
  ManagedRelayDpopKeyLoadError,
  ManagedRelayDpopProofCreationError,
  ManagedRelayDpopSigner,
} from "./managedRelayClient.ts";

export class DpopProofError extends Schema.TaggedError<DpopProofError>()("DpopProofError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A P-256 proof key. `sign` returns the raw `r‖s` ES256 signature over the JWS signing input. */
export interface DpopProofKey {
  readonly publicJwk: DpopPublicJwk;
  readonly sign: (signingInput: Uint8Array) => Effect.Effect<Uint8Array, unknown>;
}

const utf8 = (value: string) => new TextEncoder().encode(value);
const encodeSegment = (value: unknown) => Base64Url.encode(utf8(JSON.stringify(value)));

const sha256Base64Url = (data: Uint8Array) =>
  Effect.tryPromise(() => crypto.subtle.digest("SHA-256", Uint8Array.from(data))).pipe(
    Effect.map((hash) => Base64Url.encode(new Uint8Array(hash))),
  );

/** RFC 7638 thumbprint: SHA-256 over the required members in lexicographic order. */
export const thumbprint = (jwk: DpopPublicJwk) =>
  sha256Base64Url(utf8(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })));

export const createProof = Effect.fn("DpopProof.createProof")(function* (input: {
  readonly method: string;
  readonly url: string;
  readonly accessToken?: string | undefined;
  readonly key: DpopProofKey;
}) {
  const htu = normalizeDpopHtu(input.url);
  if (htu === null)
    return yield* new DpopProofError(translatableMessage(msg("DPoP URL is invalid.")));
  const header = encodeSegment({ typ: "dpop+jwt", alg: "ES256", jwk: input.key.publicJwk });
  const payload = encodeSegment({
    htm: input.method.toUpperCase(),
    htu,
    jti: crypto.randomUUID(),
    iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    ...(input.accessToken ? { ath: yield* sha256Base64Url(utf8(input.accessToken)) } : {}),
  });
  const signature = yield* input.key.sign(utf8(`${header}.${payload}`));
  return `${header}.${payload}.${Base64Url.encode(signature)}`;
});

/** A relay DPoP signer that loads its key once and keeps it; a failed load is retried. */
export const makeSigner = <E, R>(options: DpopSignerOptions<E, R>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const keyCache = yield* Cache.makeWith(
      () =>
        options.loadOrCreateKey.pipe(
          Effect.flatMap((key) =>
            thumbprint(key.publicJwk).pipe(Effect.map((value) => ({ key, thumbprint: value }))),
          ),
          Effect.provideContext(context),
        ),
      {
        capacity: 1,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );
    const loadKey = Cache.get(keyCache, undefined);
    return ManagedRelayDpopSigner.of({
      thumbprint: loadKey.pipe(
        Effect.map((loaded) => loaded.thumbprint),
        Effect.mapError(
          (cause) => new ManagedRelayDpopKeyLoadError({ keyStore: options.keyStore, cause }),
        ),
        Effect.withSpan("managedRelayDpopSigner.loadThumbprint"),
      ),
      createProof: Effect.fn("managedRelayDpopSigner.createProof")(function* (input) {
        const creationError = (cause: unknown) =>
          new ManagedRelayDpopProofCreationError({ method: input.method, url: input.url, cause });
        const loaded = yield* loadKey.pipe(Effect.mapError(creationError));
        return yield* createProof({ ...input, key: loaded.key }).pipe(
          Effect.mapError(creationError),
        );
      }),
    });
  });
