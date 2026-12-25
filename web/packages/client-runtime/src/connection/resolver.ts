import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { lazyRemoteService } from "./loadRemoteRuntime.ts";
import type { ConnectionAttemptError, PreparedConnection } from "./model.ts";

export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      entry: ConnectionCatalogEntry,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
    /**
     * Authorizes a socket without the orchestration protocol gate, for hosts
     * too old to connect normally. Only update RPCs may run over it.
     */
    readonly prepareForUpdate: (entry: ConnectionCatalogEntry) => Effect.Effect<
      {
        readonly prepared: PreparedConnection;
        readonly descriptor: ExecutionEnvironmentDescriptor;
      },
      ConnectionAttemptError
    >;
  }
>()("@t3tools/client-runtime/connection/resolver/ConnectionResolver") {}

/** Prepares every connection that the primary transport does not, with code the first one loads. */
export const layer = Layer.effect(
  ConnectionResolver,
  Effect.gen(function* () {
    const service = yield* lazyRemoteService(({ RemoteResolver }) => RemoteResolver.make);
    return ConnectionResolver.of({
      prepare: (entry) => Effect.flatMap(service, (loaded) => loaded.prepare(entry)),
      prepareForUpdate: (entry) =>
        Effect.flatMap(service, (loaded) => loaded.prepareForUpdate(entry)),
    });
  }),
);
