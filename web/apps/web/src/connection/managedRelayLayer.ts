import { ManagedRelay } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const layerRelayDpopSigner = ManagedRelay.layerDpopSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: Effect.tryPromise(() => import("./dpopKey")).pipe(
    Effect.flatMap(({ loadOrCreateProofKey }) => loadOrCreateProofKey()),
  ),
});

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({ relayUrl, clientId: "t3-web" }).pipe(
    Layer.provideMerge(layerRelayDpopSigner),
  );
