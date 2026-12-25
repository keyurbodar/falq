import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { translatableDetail } from "../errors/translatable.ts";
import { ConnectionTransientError } from "./model.ts";

export type RemoteRuntime = typeof import("./remoteRuntime.ts");

let loaded: RemoteRuntime | undefined;

/**
 * Everything only a T3 Connect, paired, or SSH environment needs. The Falq server that serves the
 * app needs none of it, so nothing on the boot path may import it statically.
 */
export const loadRemoteRuntime: Effect.Effect<RemoteRuntime, ConnectionTransientError> =
  Effect.suspend(() =>
    loaded !== undefined
      ? Effect.succeed(loaded)
      : Effect.tryPromise({
          try: () => import("./remoteRuntime.ts"),
          catch: () =>
            new ConnectionTransientError({
              reason: "endpoint-unavailable",
              ...translatableDetail(
                msg("Could not load the code that connects to remote environments."),
              ),
              hop: "device",
            }),
        }).pipe(
          Effect.tap((runtime) =>
            Effect.sync(() => {
              loaded = runtime;
            }),
          ),
        ),
  );

/**
 * A remote service built on its first use, in the context and scope of the layer that asks for it.
 * A failed load is tried again by the next use.
 */
export const lazyRemoteService = Effect.fnUntraced(function* <S, R>(
  make: (runtime: RemoteRuntime) => Effect.Effect<S, never, R>,
) {
  const context = yield* Effect.context<R | Scope.Scope>();
  const lock = yield* Semaphore.make(1);
  let service: { readonly value: S } | undefined;
  return Effect.suspend(() =>
    service !== undefined
      ? Effect.succeed(service.value)
      : lock.withPermits(1)(
          Effect.gen(function* () {
            if (service !== undefined) return service.value;
            const runtime = yield* loadRemoteRuntime;
            // An interrupted caller must not leave half of the service's fibers in the layer scope.
            const value = yield* make(runtime).pipe(
              Effect.provideContext(context),
              Effect.uninterruptible,
            );
            service = { value };
            return value;
          }),
        ),
  );
});
