/** Connects the app to the Falq server it is served from, in place of a T3 RPC session. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import type { PrimaryTransport } from "../connection/driver.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  type PreparedConnection,
} from "../connection/model.ts";
import { translatableDetail } from "../errors/translatable.ts";
import type { RpcSession } from "../rpc/session.ts";
import { type FalqClient, makeFalqClient } from "./client.ts";
import { FalqRequestError, type FalqSocketClosedError } from "./errors.ts";
import { falqDescriptor } from "./mapping.ts";
import { makeFalqMethods } from "./methods.ts";
import { readFalqPatch } from "./patch.ts";
import {
  FALQ_TOKEN_EXPIRED_CLOSE,
  type FalqChannelListener,
  type FalqWebSocketConstructor,
  FalqWsTransport,
} from "./socket.ts";
import { FalqStore, NO_HOOKS } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import type { FalqThreadModel } from "./thread.ts";
import type { FalqChannelEvent } from "./turns.ts";
import { FALQ_APP_CHANNEL, falqThreadChannel } from "./wire.ts";
import { falqSocketUrl } from "./url.ts";

export interface FalqTransportOptions {
  /** The access key saved in this browser, if any. */
  readonly bearerToken: Effect.Effect<Option.Option<string>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly webSocket?: FalqWebSocketConstructor;
  readonly now?: () => number;
}

const PING_INTERVAL_MS = 10_000;
const PING_TIMEOUT_MS = 10_000;
const HOST_CHECK_TIMEOUT_MS = 2_500;
/** Finished turns whose changed files are read when a thread opens. */
const TURNS_WITH_FILES = 20;
/** Object URLs kept for a server that needs its key on every request. */
const KEPT_ASSET_URLS = 200;

const keyRefused = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg`Falq did not accept this browser's access key.`),
  });

function requestFailure(error: FalqRequestError): ConnectionAttemptError {
  if (error.status === 401 || error.status === 403) return keyRefused();
  return new ConnectionTransientError({
    reason: error.status === 0 ? "network" : "remote-unavailable",
    detail: error.message,
  });
}

const socketFailure = (error: FalqSocketClosedError): ConnectionAttemptError =>
  error.code === FALQ_TOKEN_EXPIRED_CLOSE
    ? keyRefused()
    : new ConnectionTransientError({ reason: "transport", detail: error.message });

const tokenOf = (prepared: PreparedConnection): string | null =>
  prepared.httpAuthorization?._tag === "Bearer" ? prepared.httpAuthorization.token : null;

/** What the server at `httpBaseUrl` says about itself, which it tells without an access key. */
export const fetchFalqDescriptor = (
  httpBaseUrl: string,
  options: Pick<FalqTransportOptions, "fetch"> = {},
): Effect.Effect<ExecutionEnvironmentDescriptor, ConnectionAttemptError> =>
  makeFalqClient({ httpBaseUrl, ...options }).health.pipe(
    Effect.map((health) => falqDescriptor(httpBaseUrl, health)),
    Effect.mapError(requestFailure),
  );

/** What outlives a connection, so that the next one resumes instead of loading again. */
interface Environment {
  readonly store: FalqStore;
  readonly steered: Set<string>;
  readonly assetUrls: Map<string, string>;
}

/** An `<img>` cannot send the access key, so a guarded file is read here and shown from memory. */
const guardedAssetUrl = (client: FalqClient, urls: Map<string, string>, path: string) =>
  client.bytes(path).pipe(
    Effect.map((bytes) => {
      const url = URL.createObjectURL(bytes);
      const previous = urls.get(path);
      urls.delete(path);
      urls.set(path, url);
      const [oldest] = urls;
      if (previous !== undefined) URL.revokeObjectURL(previous);
      else if (urls.size > KEPT_ASSET_URLS && oldest !== undefined) {
        urls.delete(oldest[0]);
        URL.revokeObjectURL(oldest[1]);
      }
      return url;
    }),
  );

type Run = (effect: Effect.Effect<unknown>) => unknown;

/** Follows the channels of the threads the app has open. */
function followThreads(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly socket: FalqWsTransport;
  readonly run: Run;
}) {
  const { client, store, socket, run } = context;
  interface Followed {
    readonly model: FalqThreadModel;
    readonly listener: FalqChannelListener;
    readonly ready: Deferred.Deferred<void, FalqRequestError>;
  }
  const followed = new Map<string, Followed>();

  const stop = (threadId: string) => {
    const current = followed.get(threadId);
    if (current === undefined) return;
    followed.delete(threadId);
    socket.unsubscribe(falqThreadChannel(threadId), current.listener);
  };

  const readFiles = (threadId: string, turnId: string) =>
    client.turnDiff(turnId).pipe(
      Effect.map(({ patch }) => {
        const files = readFalqPatch(patch).map((file) => ({
          path: file.path,
          kind: file.change,
          additions: file.additions,
          deletions: file.deletions,
        }));
        if (files.length > 0) store.updateModel(threadId, (model) => model.setFiles(turnId, files));
      }),
      // The turn's message stands without its list of changed files.
      Effect.ignore,
    );

  /** Reads the stored history, which `held` continues. */
  const load = Effect.fnUntraced(function* (
    threadId: string,
    held: () => ReadonlyArray<FalqChannelEvent>,
    loaded: () => void,
  ) {
    const [reply, { turns }] = yield* Effect.all([client.thread(threadId), client.pendingTurns], {
      concurrency: 2,
    });
    store.updateModel(threadId, (model) =>
      model.load({
        stored: reply.events,
        held: held(),
        pending: turns
          .filter((turn) => turn.thread_id === threadId)
          .map(({ id, prompt, phase, created_at }) => ({ id, prompt, phase, atMs: created_at })),
      }),
    );
    loaded();
    const recent = (store.model(threadId)?.turns ?? [])
      .filter((turn) => turn.completedAtMs !== null && turn.files === null)
      .slice(-TURNS_WITH_FILES);
    run(
      Effect.forEach(recent, (turn) => readFiles(threadId, turn.id), {
        concurrency: 4,
        discard: true,
      }),
    );
  });

  const follow = (threadId: string, model: FalqThreadModel): Followed => {
    const ready = Deferred.makeUnsafe<void, FalqRequestError>();
    // Null once the model has its history and takes events as they come.
    let held: Array<FalqChannelEvent> | null = model.loaded ? null : [];
    const listener: FalqChannelListener = {
      onEvent: (event, { offset }) => {
        if (held === null) store.updateModel(threadId, (current) => current.apply(event));
        else held.push({ event, offset });
      },
      onReset: () => {
        held = [];
      },
      onSynchronized: () => {
        if (held === null) {
          Deferred.doneUnsafe(ready, Effect.void);
          return;
        }
        run(
          load(
            threadId,
            () => held ?? [],
            () => {
              held = null;
              Deferred.doneUnsafe(ready, Effect.void);
            },
          ).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                // Its history is unknown now, so the next try starts over.
                store.dropModel(threadId);
                Deferred.doneUnsafe(ready, Effect.fail(error));
              }),
            ),
          ),
        );
      },
    };
    const entry = { model, listener, ready };
    followed.set(threadId, entry);
    socket.subscribe(falqThreadChannel(threadId), listener).catch((cause: unknown) => {
      if (followed.get(threadId) !== entry) return;
      stop(threadId);
      Deferred.doneUnsafe(
        ready,
        Effect.fail(
          new FalqRequestError({
            path: "/ws",
            status: 0,
            code: "subscribe_failed",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        ),
      );
    });
    return entry;
  };

  const open = Effect.fnUntraced(function* (threadId: string) {
    if (store.thread(threadId) === undefined) {
      // Falq announces no new threads, and its bootstrap lists only the latest.
      const { found, thread } = yield* client.thread(threadId);
      if (!found || thread == null) return false;
      store.setThread(thread);
    }
    const model = store.openModel(threadId);
    if (model === undefined) return false;
    const current = followed.get(threadId);
    const { ready } = current?.model === model ? current : follow(threadId, model);
    yield* Deferred.await(ready);
    return true;
  });

  /** Another client started a turn: its prompt is only in Falq's list of running turns. */
  const findTurn = (threadId: string) =>
    client.pendingTurns.pipe(
      Effect.map(({ turns }) => {
        for (const turn of turns.filter((candidate) => candidate.thread_id === threadId)) {
          if (turn.phase === "queued") continue;
          store.updateModel(threadId, (model) =>
            model.start(turn.id, { text: turn.prompt, atMs: turn.created_at }),
          );
        }
      }),
      Effect.ignore,
    );

  const readSteers = (threadId: string, turnId: string) =>
    client.thread(threadId).pipe(
      Effect.map(({ events }) =>
        store.updateModel(threadId, (model) => model.restoreSteers(turnId, events)),
      ),
      Effect.ignore,
    );

  return {
    open,
    hooks: {
      onUnknownTurn: (threadId: string) => void run(findTurn(threadId)),
      onTurnSettled: (threadId: string, turnId: string) => {
        run(readFiles(threadId, turnId));
        if (store.model(threadId)?.sent(turnId) === false) run(readSteers(threadId, turnId));
      },
      onModelDropped: stop,
    },
  };
}

const connectFalq = Effect.fnUntraced(function* (
  prepared: PreparedConnection,
  environment: Environment,
  options: FalqTransportOptions,
) {
  const { store, assetUrls } = environment;
  const token = tokenOf(prepared);
  const shared = {
    token,
    ...(options.webSocket === undefined ? {} : { webSocket: options.webSocket }),
  };
  const client = makeFalqClient({
    httpBaseUrl: prepared.httpBaseUrl,
    token,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const run = yield* FiberSet.makeRuntime<never>();
  const failed = yield* Deferred.make<never, ConnectionAttemptError>();
  const synchronized = yield* Deferred.make<void>();
  const fail = (error: ConnectionAttemptError) =>
    Effect.sync(() => void Deferred.doneUnsafe(failed, Effect.fail(error)));

  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () => new FalqWsTransport({ url: prepared.socketUrl, cursors: store.cursors, ...shared }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );
  yield* Effect.tryPromise({
    try: () => socket.opened,
    catch: (error) => socketFailure(error as FalqSocketClosedError),
  });
  run(Effect.promise(() => socket.closed).pipe(Effect.flatMap((e) => fail(socketFailure(e)))));

  const threads = followThreads({ client, store, socket, run });
  store.hooks = threads.hooks;
  const terminals = new FalqTerminals({
    ...shared,
    wsBaseUrl: prepared.socketUrl,
    now: () => store.now(),
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (store.hooks === threads.hooks) store.hooks = NO_HOOKS;
      terminals.dispose();
    }),
  );

  const readBootstrap = Effect.sync(() => store.holdEvents()).pipe(
    Effect.andThen(Effect.all([client.bootstrap, client.pendingTurns], { concurrency: 2 })),
    Effect.map(([bootstrap, { turns }]) => store.applyBootstrap(bootstrap, turns)),
    Effect.tapError(() =>
      Effect.sync(() => {
        store.releaseEvents();
        // What this holds may be out of date, so the next connection reads it again.
        store.epoch = "";
      }),
    ),
    Effect.mapError(requestFailure),
  );
  let reading = false;
  const appEvents: FalqChannelListener = {
    onEvent: (event, cursor) => store.applyEvent(event, cursor),
    onReset: () => {
      reading = true;
      // At once, so the replay that follows waits for the bootstrap that may cover it.
      store.holdEvents();
    },
    onSynchronized: () => {
      if (!reading) {
        Deferred.doneUnsafe(synchronized, Effect.void);
        return;
      }
      reading = false;
      run(
        readBootstrap.pipe(
          Effect.andThen(Deferred.succeed(synchronized, undefined)),
          Effect.catch(fail),
        ),
      );
    },
  };
  run(
    (store.epoch === "" ? readBootstrap : Effect.void).pipe(
      Effect.andThen(
        Effect.tryPromise({
          try: () => socket.subscribe(FALQ_APP_CHANNEL, appEvents),
          catch: (error) =>
            new ConnectionTransientError({
              reason: "transport",
              detail: error instanceof Error ? error.message : String(error),
            }),
        }),
      ),
      Effect.catch(fail),
    ),
  );

  const ping = Effect.tryPromise({
    try: () => socket.ping(),
    catch: (error) =>
      new ConnectionTransientError({
        reason: "transport",
        detail: error instanceof Error ? error.message : String(error),
      }),
  });
  // A browser does not report a connection that silently died.
  run(
    Effect.sleep(PING_INTERVAL_MS).pipe(
      Effect.andThen(ping),
      Effect.timeoutOrElse({
        duration: PING_INTERVAL_MS + PING_TIMEOUT_MS,
        orElse: () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "timeout",
              ...translatableDetail(msg`${{ host: prepared.label }} stopped responding.`),
            }),
          ),
      }),
      Effect.forever,
      Effect.catch(fail),
    ),
  );

  const methods = makeFalqMethods({
    client,
    store,
    terminals,
    steered: environment.steered,
    openThread: threads.open,
    assetUrl: (path) =>
      token === null ? Effect.succeed(path) : guardedAssetUrl(client, assetUrls, path),
  });
  const closed = Deferred.await(failed);
  const ready = Effect.raceFirst(Deferred.await(synchronized), closed);
  return {
    client: methods,
    ready,
    initialConfig: ready.pipe(Effect.map(() => store.config())),
    subscribeServerConfig: (input) =>
      Stream.unwrap(
        ready.pipe(
          Effect.match({
            onSuccess: () => methods[WS_METHODS.subscribeServerConfig](input ?? {}),
            // `closed` reports the failure, and the next session's subscription takes over.
            onFailure: () => Stream.never,
          }),
        ),
      ),
    probe: Effect.asVoid(ping),
    inboundFrames: Effect.sync(() => socket.inboundFrames),
    awaitingReply: Effect.sync(() => socket.awaitingReply),
    awaitRequest: Effect.promise(() => socket.awaitCall()),
    closed,
  } satisfies RpcSession;
});

/** The Falq transport of one page: every reconnect goes through it and resumes what it knows. */
export function makeFalqTransport(options: FalqTransportOptions): PrimaryTransport {
  const environments = new Map<EnvironmentId, Environment>();
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  const savedKey = options.bearerToken.pipe(Effect.map(Option.getOrNull));

  const environmentOf = (descriptor: ExecutionEnvironmentDescriptor): Environment => {
    const known = environments.get(descriptor.environmentId);
    if (known !== undefined) {
      // Falq can have been updated between two connections.
      known.store.descriptor = descriptor;
      return known;
    }
    const environment: Environment = {
      store: new FalqStore(descriptor, options.now),
      steered: new Set(),
      assetUrls: new Map(),
    };
    environments.set(descriptor.environmentId, environment);
    return environment;
  };

  return {
    prepare: Effect.fnUntraced(function* (target) {
      const { httpBaseUrl } = target;
      // A refused socket gives no reason, so the key is checked on a request first.
      const accepted = (token: string | null): Effect.Effect<string | null, FalqRequestError> =>
        makeFalqClient({ httpBaseUrl, token, ...fetchOption }).pendingTurns.pipe(
          Effect.as(token),
          Effect.catch((error) =>
            // The page can save the key from its own URL while this asks without one.
            Effect.flatMap(savedKey, (saved) =>
              error.status === 401 && saved !== token ? accepted(saved) : Effect.fail(error),
            ),
          ),
        );
      const [descriptor, token] = yield* Effect.all(
        [
          fetchFalqDescriptor(httpBaseUrl, fetchOption),
          savedKey.pipe(Effect.flatMap(accepted), Effect.mapError(requestFailure)),
        ],
        { concurrency: 2 },
      );
      return {
        transport: "falq",
        environmentId: target.environmentId,
        label: target.label,
        httpBaseUrl,
        socketUrl: falqSocketUrl(target.wsBaseUrl, "/ws"),
        httpAuthorization: token === null ? null : { _tag: "Bearer", token },
        target,
        descriptor: { ...descriptor, environmentId: target.environmentId },
      } satisfies PreparedConnection;
    }),
    connect: (prepared) =>
      Effect.suspend(() =>
        connectFalq(
          prepared,
          environmentOf(
            prepared.descriptor ??
              falqDescriptor(prepared.httpBaseUrl, { status: "", engine: "", version: "" }),
          ),
          options,
        ),
      ),
    check: ({ httpBaseUrl }) =>
      makeFalqClient({ httpBaseUrl, ...fetchOption }).health.pipe(
        Effect.timeout(HOST_CHECK_TIMEOUT_MS),
        Effect.match({ onSuccess: () => "answered" as const, onFailure: () => "silent" as const }),
      ),
  };
}
