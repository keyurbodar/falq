import { msg } from "gt-react";
import { MarkedText, translatableMessage } from "@falq/client-runtime/errors";
import { DpopProof } from "@falq/client-runtime/relay";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@falq/shared/dpop";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

interface BrowserDpopKey {
  readonly privateKey: CryptoKey;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

class BrowserDpopError extends Schema.TaggedError<BrowserDpopError>()("BrowserDpopError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isBrowserDpopError = Schema.is(BrowserDpopError);

const DPOP_DATABASE_NAME = "t3code:cloud-auth";
const DPOP_DATABASE_VERSION = 1;
const DPOP_KEY_STORE_NAME = "keys";
const DPOP_KEY_ID = "relay-dpop-proof-key";
const decodeDpopPublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

function dpopError(message: string, cause?: unknown) {
  return new BrowserDpopError({
    ...translatableMessage(message),
    ...(cause === undefined ? {} : { cause }),
  });
}

function openDpopDatabase(): Effect.Effect<IDBDatabase, BrowserDpopError> {
  return Effect.callback<IDBDatabase, BrowserDpopError>((resume) => {
    const request = indexedDB.open(DPOP_DATABASE_NAME, DPOP_DATABASE_VERSION);
    request.addEventListener("error", () =>
      resume(
        Effect.fail(dpopError(msg("Could not open DPoP key storage."), request.error ?? undefined)),
      ),
    );
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(DPOP_KEY_STORE_NAME)) {
        request.result.createObjectStore(DPOP_KEY_STORE_NAME);
      }
    });
    request.addEventListener("success", () => resume(Effect.succeed(request.result)));
  });
}

function readStoredBrowserDpopKey(): Effect.Effect<BrowserDpopKey | null, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.succeed(null);
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<BrowserDpopKey | null, BrowserDpopError>((resume) => {
        const request = database
          .transaction(DPOP_KEY_STORE_NAME, "readonly")
          .objectStore(DPOP_KEY_STORE_NAME)
          .get(DPOP_KEY_ID);
        request.addEventListener("error", () =>
          resume(
            Effect.fail(dpopError(msg("Could not read DPoP key."), request.error ?? undefined)),
          ),
        );
        request.addEventListener("success", () =>
          resume(Effect.succeed((request.result as BrowserDpopKey | undefined) ?? null)),
        );
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

function writeStoredBrowserDpopKey(key: BrowserDpopKey): Effect.Effect<void, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.void;
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<void, BrowserDpopError>((resume) => {
        const transaction = database.transaction(DPOP_KEY_STORE_NAME, "readwrite");
        transaction.addEventListener("error", () =>
          resume(
            Effect.fail(
              dpopError(msg("Could not write DPoP key."), transaction.error ?? undefined),
            ),
          ),
        );
        transaction.addEventListener("complete", () => resume(Effect.void));
        transaction.objectStore(DPOP_KEY_STORE_NAME).put(key, DPOP_KEY_ID);
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

const generateBrowserDpopKey = Effect.gen(function* () {
  const generated = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ]) as Promise<CryptoKeyPair>,
    catch: (cause) => dpopError(msg("Could not generate DPoP proof key."), cause),
  });
  const privateJwk = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", generated.privateKey),
    catch: (cause) => dpopError(msg("Could not export DPoP private key."), cause),
  });
  const publicJwk = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", generated.publicKey),
    catch: (cause) => dpopError(msg("Could not export DPoP public key."), cause),
  }).pipe(
    Effect.flatMap((jwk) => decodeDpopPublicJwk(jwk)),
    Effect.mapError((cause) =>
      isBrowserDpopError(cause)
        ? cause
        : dpopError(msg("Generated DPoP public key is invalid."), cause),
    ),
  );
  const privateKey = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
      ]),
    catch: (cause) => dpopError(msg("Could not import DPoP private key."), cause),
  });
  return {
    privateKey,
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
  };
});

/** The stored key, or a new one persisted on first use, as a DPoP proof key. */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const stored = yield* readStoredBrowserDpopKey();
  const browserKey = stored ?? (yield* generateBrowserDpopKey);
  if (stored === null) yield* writeStoredBrowserDpopKey(browserKey);
  return {
    publicJwk: browserKey.publicJwk,
    sign: (signingInput) =>
      Effect.tryPromise({
        try: () =>
          crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            browserKey.privateKey,
            Uint8Array.from(signingInput),
          ),
        catch: (cause) =>
          new DpopProof.DpopProofError({
            message: `Could not sign DPoP proof: ${String(cause)}`,
          }),
      }).pipe(Effect.map((signature) => new Uint8Array(signature))),
  } satisfies DpopProof.DpopProofKey;
});
