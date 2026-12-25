/** What every group of Falq's RPC handlers is written with. */
import type { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcSchema from "effect/rpc/RpcSchema";

type AnyRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;
type Answer<R extends Rpc.Any> =
  Rpc.SuccessSchema<R> extends RpcSchema.Stream<infer Item, infer _>
    ? Stream.Stream<Item["Type"], Error>
    : Effect.Effect<Rpc.Success<R>, Error>;
export type Handlers = {
  readonly [R in AnyRpc as R["_tag"]]?: (input: Rpc.Payload<R>) => Answer<R>;
};

/** A stream of what `listen` reports, for as long as it is read. */
export const listening = <Item>(
  listen: (emit: (item: Item) => void) => () => void,
): Stream.Stream<Item> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Item>();
      const stop = listen((item) => void Queue.offerUnsafe(queue, item));
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      return Stream.fromQueue(queue);
    }),
  );

/** What `read` answers, now and each time `listen` says that there is news. */
export const rereading = <A, E>(
  read: Effect.Effect<A, E>,
  listen: (notify: () => void) => () => void,
  /** News comes in bursts, which one read covers. */
  settleMs = 0,
): Stream.Stream<A, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const news = yield* Queue.unbounded<void>();
      // Listens before the first read, which may miss what changes meanwhile.
      const stop = listen(() => void Queue.offerUnsafe(news, undefined));
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      const changes = Stream.fromQueue(news).pipe(
        Stream.debounce(settleMs),
        Stream.mapEffect(() =>
          read.pipe(
            Effect.map((found): ReadonlyArray<A> => [found]),
            // The next news asks again.
            Effect.orElseSucceed((): ReadonlyArray<A> => []),
          ),
        ),
        Stream.flatMap((found) => Stream.fromIterable(found)),
      );
      return Stream.concat(Stream.fromEffect(read), changes);
    }),
  );

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** `text` as fields that must not be empty take it. */
export const orNull = (text: string) => (text.trim() === "" ? null : text.trim());
