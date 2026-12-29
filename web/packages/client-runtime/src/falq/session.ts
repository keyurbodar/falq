/** Connects the app to the Falq server it is served from, in place of a T3 RPC session. */
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@falq/contracts/environment";
import { WS_METHODS } from "@falq/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
import { falqRejection, FalqRequestError, type FalqSocketClosedError } from "./errors.ts";
import { falqDescriptor, falqLegacyEnvironmentId, isOpenRun } from "./mapping.ts";
import { makeFalqMethods } from "./methods.ts";
import { readFalqPatch } from "./patch.ts";
import {
  browserStorage,
  decodeFalqProjectUiMetaJson,
  decodeFalqSettingsJson,
  encodeFalqProjectUiMetaJson,
  encodeFalqSettingsJson,
  type FalqSettingsStorage,
  readFalqProjectFields,
  readFalqSettings,
  writeFalqProjectFields,
  writeFalqSettings,
} from "./settings.ts";
import {
  type FalqThreadTail,
  falqAttachment,
  loadFalqThreadTail,
  readFalqThreadRest,
  readFalqThreadTail,
} from "./snapshot.ts";
import {
  FALQ_TOKEN_EXPIRED_CLOSE,
  type FalqChannelListener,
  type FalqWebSocketConstructor,
  FalqWsTransport,
} from "./socket.ts";
import {
  falqEnvironments,
  type FalqEnvironment,
  getFalqClientForEnvironment,
  getFalqLiveBridgeForEnvironment,
  getFalqLiveClientForEnvironment,
} from "./registry.ts";
import { createLiveGridBridge } from "../state/liveHolds.ts";
import { connectLiveGridToStore, createLiveExtClient } from "./liveExtClient.ts";
import { BoundedSet, FalqStore, MAX_CACHE_ENTRIES, NO_HOOKS } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import type { FalqThreadModel } from "./thread.ts";
import {
  FALQ_APP_CHANNEL,
  type FalqEvent,
  type FalqTerminal,
  falqThreadChannel,
  type FalqTurnItem,
  parseFalqBootstrap,
  readJsonStrings,
  tryDecode,
} from "./wire.ts";
import { falqSocketUrl } from "./url.ts";

export interface FalqTransportOptions {
  /** The access key saved in this browser, if any. */
  readonly bearerToken: Effect.Effect<Option.Option<string>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly webSocket?: FalqWebSocketConstructor;
  readonly now?: () => number;
  /** Optional shared Effect `AtomRegistry` so LiveGrid atoms integrate directly into React's RegistryContext. */
  readonly atomRegistry?: AtomRegistry.AtomRegistry;
  /** Where the app's settings are kept; the browser's own storage without it. */
  readonly storage?: FalqSettingsStorage | null;
  /** Called whenever Falq rejects the bearer token (401/403 or close 4001), with the rejected token. */
  readonly onAuthRejected?: (rejectedToken: string | null) => void;
  /**
   * Optional 0-RTT server-inlined bootstrap payload (e.g. from `<script id="__FALQ_BOOT__">`).
   * When present and valid, hydrates `FalqStore` synchronously on frame 1 and skips the redundant
   * initial `GET /api/v1/bootstrap` HTTP RTT while still opening `/ws` from `epoch`/`sequence`.
   */
  readonly serverInlinedBoot?: (owner: {
    readonly httpBaseUrl: string;
    readonly environmentId: string;
  }) => unknown | null;
  /** Optional local hot-snapshot cache for synchronous 0ms reload hydration. */
  readonly hotSnapshot?: {
    readonly read: (owner: {
      readonly httpBaseUrl: string;
      readonly environmentId: string;
    }) => {
      readonly epoch: string;
      readonly sequence: number;
      readonly projects: ReadonlyArray<unknown>;
      readonly threads: ReadonlyArray<unknown>;
      readonly threadBranches: Readonly<Record<string, string>>;
      readonly branchPrs: Readonly<Record<string, unknown>>;
      readonly activeThread?: { readonly threadId: string; readonly snapshot: unknown } | null;
      readonly extensions?: unknown;
      readonly models?: ReadonlyArray<unknown>;
      readonly harnesses?: ReadonlyArray<unknown>;
      readonly pending_turns?: ReadonlyArray<unknown>;
      readonly pending_requests?: ReadonlyArray<unknown>;
      readonly thread_pull_requests?: ReadonlyArray<unknown>;
      readonly waiting_thread_ids?: ReadonlyArray<unknown>;
      readonly project_t3_json?: Readonly<Record<string, unknown>>;
    } | null;
    readonly save: (
      owner: { readonly httpBaseUrl: string; readonly environmentId: string },
      patch: Record<string, unknown>,
    ) => void;
  };
}

export { getFalqClientForEnvironment, getFalqLiveBridgeForEnvironment, getFalqLiveClientForEnvironment };

const HOT_SNAPSHOT_MUTATION_DEBOUNCE_MS = 500;
const HOT_SNAPSHOT_MUTATING_EVENTS = new Set<string>([
  "thread_updated",
  "thread_created",
  "thread_deleted",
  "thread_removed",
  "project_updated",
  "project_removed",
  "turn_started",
  "turn_settled",
  "models_updated",
  "harness_updated",
  "request_pending",
  "request_resolved",
  "git_status_updated",
  "branch_updated",
  "pr_updated",
  "thread_pull_requests_updated",
  "thread_issue_linked",
  "config_reloaded",
  "goal_updated",
]);

const PING_INTERVAL_MS = 10_000;
const PING_TIMEOUT_MS = 10_000;
const HOST_CHECK_TIMEOUT_MS = 2_500;
/** Finished turns whose changed files are read when a thread opens. */
const TURNS_WITH_FILES = 20;
/** The most rows Falq answers a timeline request with. */
const TIMELINE_PAGE = 500;
/** Falq tells a file's name only along with its bytes, so a larger one is shown without its own. */
const NAMED_FILE_MAX_BYTES = 1024 * 1024;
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
interface Environment extends FalqEnvironment {
  readonly storage: FalqSettingsStorage | null;
  readonly delivered: Set<string>;
  readonly assetUrls: Map<string, string>;
  bootTerminals?: ReadonlyArray<FalqTerminal> | undefined;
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

/** What Falq stored as blob `id`, as the app shows a message's file. Null once it is deleted. */
const describeFalqFile = Effect.fnUntraced(function* (client: FalqClient, id: string) {
  const info = yield* client.blobInfo(id);
  if (info === null || info.sizeBytes < 1) return null;
  const named =
    info.mimeType.startsWith("image/") || info.sizeBytes > NAMED_FILE_MAX_BYTES
      ? ""
      : (yield* client.blob(id)).meta?.filename;
  return falqAttachment(id, { ...info, name: named ?? "" });
});

type Run = (effect: Effect.Effect<unknown>) => unknown;

/** Follows the channels of the threads the app has open. */
function followThreads(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly socket: FalqWsTransport;
  readonly run: Run;
  readonly onActiveThreadLoaded?: () => void;
}) {
  const { client, store, socket, run, onActiveThreadLoaded } = context;
  interface Followed {
    readonly model: FalqThreadModel;
    readonly listener: FalqChannelListener;
    readonly ready: Deferred.Deferred<void, FalqRequestError>;
    /** Reads the history again, unless a turn runs: its events so far are not kept. */
    readonly reload: () => void;
    /** A turn has ended, which a reload may have waited for. */
    readonly settled: () => void;
    /** Reads the turns before those the thread opened with, on demand. */
    readonly loadEarlier: () => Effect.Effect<boolean>;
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

  const timeline = Effect.fnUntraced(function* (threadId: string) {
    const items: Array<FalqTurnItem> = [];
    let after = 0;
    while (true) {
      const page = yield* client.timeline(threadId, after, TIMELINE_PAGE);
      items.push(...page.items);
      const last = page.items.at(-1);
      if (last === undefined || page.items.length < TIMELINE_PAGE) {
        return { items, cards: page.pending_requests };
      }
      after = last.seq;
    }
  });

  /** Learns what the files are that a thread's rows name by id. */
  const readAttachments = (ids: ReadonlyArray<string>) =>
    Effect.forEach(
      new Set(ids.filter((id) => !store.attachments.has(id))),
      (id) =>
        describeFalqFile(client, id).pipe(
          Effect.map((file) => {
            if (file !== null) store.attachments.set(id, file);
          }),
          // The message stands without it.
          Effect.ignore,
        ),
      { concurrency: 4, discard: true },
    );

  const readFamily = (threadId: string) =>
    client.threadFamily(threadId).pipe(
      Effect.map(({ threads }) => store.setLineage(threads.map(({ lineage }) => lineage))),
      Effect.ignore,
    );

  const readContext = (threadId: string) =>
    client.threadContext(threadId).pipe(
      Effect.map(({ breakdown }) => {
        const used = breakdown?.total_tokens ?? 0;
        if (used > 0) store.updateModel(threadId, (model) => model.setContextUsage(used));
      }),
      Effect.ignore,
    );

  /** Whether this Falq tells a thread's end with one request; an older one never does. */
  let hasSnapshots = true;
  const readTail = (threadId: string) =>
    hasSnapshots
      ? readFalqThreadTail(
          client,
          store,
          threadId,
          store.model(threadId)?.staleFromCache
            ? new Set()
            : new Set(store.model(threadId)?.turns.map(({ id }) => id)),
        ).pipe(
          Effect.catchTag("FalqUnsupportedError", () =>
            Effect.sync(() => {
              hasSnapshots = false;
              return null;
            }),
          ),
        )
      : Effect.succeed(null);

  /**
   * Reads the thread's history, which `held` continues. `loaded` is told what its end leaves out,
   * or null when that is nothing.
   */
  const load = Effect.fnUntraced(function* (
    threadId: string,
    held: () => ReadonlyArray<FalqEvent>,
    loaded: (rest: FalqThreadTail["rest"]) => void,
  ) {
    const from = held().length;
    const tail = yield* readTail(threadId);
    if (tail !== null) {
      if (tail.snapshot.thread == null) {
        store.removeThread(threadId);
        return yield* falqRejection(`Falq has no thread '${threadId}'.`);
      }
      yield* readAttachments(
        held()
          .slice(from)
          .flatMap((event) =>
            event.event === "queue_updated"
              ? event.data.items.flatMap((item) => readJsonStrings(item.attachments_json))
              : [],
          ),
      );
      loadFalqThreadTail(store, threadId, tail, { held, from });
      store.setActiveThreadSnapshot(threadId, tail.snapshot);
      onActiveThreadLoaded?.();
      loaded(tail.rest);
      return;
    }
    const [{ items, cards }, pending, queue, todos] = yield* Effect.all(
      [timeline(threadId), client.pendingTurns, client.queue(threadId), client.todos(threadId)],
      { concurrency: 4 },
    );
    const sinceQueue = held()
      .slice(from)
      .flatMap((event) =>
        event.event === "queue_updated"
          ? event.data.items.flatMap((item) => readJsonStrings(item.attachments_json))
          : [],
      );
    yield* readAttachments([
      ...items.flatMap((item) => readJsonStrings(item.attachment_ids_json)),
      ...queue.items.flatMap((item) => readJsonStrings(item.attachments_json)),
      ...sinceQueue,
    ]);
    store.updateModel(threadId, (model) =>
      model.load({
        items,
        cards: [
          ...cards,
          ...pending.pending_requests.filter((card) => card.thread_id === threadId),
        ],
        pending: pending.turns.filter((turn) => turn.thread_id === threadId),
        queue,
        todos: todos.todos,
        held: held(),
        since: held().slice(from),
      }),
    );
    loaded(null);
    run(readFamily(threadId));
    run(readContext(threadId));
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
    let held: Array<FalqEvent> | null = model.loaded && !model.staleFromCache ? null : [];
    // What is still to be read before the turns the model has. Null once it has them all.
    let rest: FalqThreadTail["rest"] = null;
    let reading = false;
    let loadingEarlier = false;
    const loadEarlier = (): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        const asked = rest;
        if (asked === null || loadingEarlier) return Effect.succeed(false);
        loadingEarlier = true;
        return readFalqThreadRest(client, store, threadId, asked).pipe(
          Effect.map((items) => {
            if (rest !== asked || held !== null || store.model(threadId) !== model) return false;
            rest = null;
            store.updateModel(threadId, (current) => {
              current.setHistoryPagination(false, null);
              current.prepend(items);
            });
            return true;
          }),
          Effect.catch(() => Effect.succeed(false)),
          Effect.ensuring(
            Effect.sync(() => {
              loadingEarlier = false;
            }),
          ),
        );
      });
    const read = () => {
      if (reading) return;
      reading = true;
      // A thread that has all its turns keeps those before the ones it reads again.
      const isWhole = model.loaded && !model.staleFromCache && rest === null && !model.hasMoreHistory;
      return run(
        load(
          threadId,
          () => held ?? [],
          (missing) => {
            rest = isWhole ? null : missing;
            model.setHistoryPagination(
              rest !== null,
              rest === null ? null : String(rest.beforeSeq),
            );
            held = null;
            reading = false;
            Deferred.doneUnsafe(ready, Effect.void);
          },
        ).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              reading = false;
              if (error.status === 404) {
                store.removeThread(threadId);
              } else {
                // Its history is unknown now, so the next try starts over.
                store.dropModel(threadId);
              }
              Deferred.doneUnsafe(ready, Effect.fail(error));
            }),
          ),
        ),
      );
    };
    const listener: FalqChannelListener = {
      onEvent: (event) => {
        if (event.event === "goal_updated") {
          store.setThreadGoal(event.data.thread_id || threadId, event.data.goal);
        }
        if (event.event === "guest_message_added") {
          reload();
          return;
        }
        if (held !== null) {
          held.push(event);
          return;
        }
        store.updateModel(threadId, (current) => current.apply(event));
        if (event.event === "queue_updated") {
          const missing = event.data.items
            .flatMap((item) => readJsonStrings(item.attachments_json))
            .filter((id) => !store.attachments.has(id));
          if (missing.length > 0) {
            run(
              readAttachments(missing).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (missing.some((id) => store.attachments.has(id))) {
                      store.updateModel(threadId, (current) => current.refreshAttachments());
                    }
                  }),
                ),
              ),
            );
          }
        }
      },
      onReset: () => {
        held = [];
      },
      onSynchronized: () => {
        if (held === null) {
          Deferred.doneUnsafe(ready, Effect.void);
        } else if (!reading) {
          read();
        }
      },
    };
    let stale = false;
    // A running turn is told by its events, so its thread is read again once that has ended.
    const reload = () => {
      stale = true;
      settled();
    };
    const settled = () => {
      if (!stale || held !== null || model.turns.some((turn) => isOpenRun(turn.status))) return;
      stale = false;
      held = [];
      read();
    };
    const entry = { model, listener, ready, reload, settled, loadEarlier };
    followed.set(threadId, entry);
    // Launch snapshot read in parallel with channel subscription so we don't wait for an extra RTT.
    if (held !== null) read();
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
      // The bootstrap lists only the latest threads.
      const reply = yield* client.thread(threadId).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.succeed({ found: false, thread: null, events: [] }),
        ),
      );
      if (!reply.found || reply.thread == null) return false;
      store.setThread(reply.thread);
    }
    const model = store.openModel(threadId);
    if (model === undefined) return false;
    const current = followed.get(threadId);
    const { ready } = current?.model === model ? current : follow(threadId, model);
    yield* Deferred.await(ready).pipe(
      Effect.catchIf(
        (error) => error.status === 404 || store.thread(threadId) === undefined,
        () => Effect.void,
      ),
    );
    if (store.thread(threadId) === undefined) return false;
    return true;
  });

  const loadEarlier = (threadId: string): Effect.Effect<boolean> =>
    followed.get(threadId)?.loadEarlier() ?? Effect.succeed(false);

  /** Another client started a turn: its prompt is only in Falq's list of running turns. */
  const findTurn = (threadId: string) =>
    client.pendingTurns.pipe(
      Effect.map(({ turns }) => {
        let found = false;
        for (const turn of turns.filter((candidate) => candidate.thread_id === threadId)) {
          if (turn.phase === "queued") continue;
          found = true;
          store.updateModel(threadId, (model) =>
            model.start(turn.id, { text: turn.prompt, atMs: turn.created_at }),
          );
        }
        if (!found) store.model(threadId)?.clearUnknownTurnLookup();
      }),
      Effect.catch(() =>
        Effect.sync(() => {
          store.model(threadId)?.clearUnknownTurnLookup();
        }),
      ),
    );

  return {
    open,
    loadEarlier,
    hooks: {
      onUnknownTurn: (threadId: string) => void run(findTurn(threadId)),
      onTurnSettled: (threadId: string, turnId: string) => {
        run(readFiles(threadId, turnId));
        followed.get(threadId)?.settled();
      },
      onReload: (threadId: string) => followed.get(threadId)?.reload(),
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
  store.httpBaseUrl = prepared.httpBaseUrl;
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
  environment.client = client;
  store.setCoalescer(client.coalescer);
  const saveHotSnapshotNow = () => {
    if (options.hotSnapshot === undefined || store.epoch === "") return;
    const hot = store.exportHotSnapshot();
    options.hotSnapshot.save(
      { httpBaseUrl: prepared.httpBaseUrl, environmentId: prepared.environmentId },
      {
        epoch: hot.epoch,
        sequence: hot.sequence,
        projects: hot.projects,
        threads: hot.threads,
        threadBranches: hot.threadBranches,
        branchPrs: hot.branchPrs,
        activeThread: hot.activeThread,
        ...(hot.extensions != null ? { extensions: hot.extensions } : {}),
        ...(hot.models != null ? { models: hot.models } : {}),
        ...(hot.harnesses != null ? { harnesses: hot.harnesses } : {}),
        ...(hot.pending_turns != null ? { pending_turns: hot.pending_turns } : {}),
        ...(hot.pending_requests != null ? { pending_requests: hot.pending_requests } : {}),
        ...(hot.thread_pull_requests != null
          ? { thread_pull_requests: hot.thread_pull_requests }
          : {}),
        ...(hot.waiting_thread_ids != null
          ? { waiting_thread_ids: hot.waiting_thread_ids }
          : {}),
        ...(hot.project_t3_json != null ? { project_t3_json: hot.project_t3_json } : {}),
      },
    );
  };
  let hotSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleHotSnapshotSave = () => {
    if (options.hotSnapshot === undefined || store.epoch === "") return;
    if (hotSnapshotTimer !== null) clearTimeout(hotSnapshotTimer);
    hotSnapshotTimer = setTimeout(() => {
      hotSnapshotTimer = null;
      saveHotSnapshotNow();
    }, HOT_SNAPSHOT_MUTATION_DEBOUNCE_MS);
  };
  const run = yield* FiberSet.makeRuntime<never>();
  const failed = yield* Deferred.make<never, ConnectionAttemptError>();
  const synchronized = yield* Deferred.make<void>();
  const notifyAuthRejected = (error: ConnectionAttemptError): ConnectionAttemptError => {
    if (error._tag === "ConnectionBlockedError" && error.reason === "authentication") {
      options.onAuthRejected?.(token);
    }
    return error;
  };
  const fail = (error: ConnectionAttemptError) =>
    Effect.sync(() => void Deferred.doneUnsafe(failed, Effect.fail(notifyAuthRejected(error))));

  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () => new FalqWsTransport({ url: prepared.socketUrl, cursors: store.cursors, ...shared }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );
  const terminals = new FalqTerminals({
    ...shared,
    wsBaseUrl: prepared.socketUrl,
    now: () => store.now(),
  });
  if (environment.bootTerminals !== undefined && environment.bootTerminals.length > 0) {
    terminals.listed(environment.bootTerminals);
    environment.bootTerminals = undefined;
  }
  const needsBootstrap = store.epoch === "";
  const bootstrapDone = yield* Deferred.make<void, ConnectionAttemptError>();
  const readBootstrap = Effect.sync(() => store.holdEvents()).pipe(
    Effect.andThen(client.bootstrap),
    Effect.map((bootstrap) => {
      store.applyBootstrap(bootstrap, bootstrap.pending_turns, bootstrap.pending_requests);
      // Hydrate localStorage cache from SQLite or perform one-time migration push when server is empty.
      if (decodeFalqSettingsJson(bootstrap.settings_json) !== null) {
        writeFalqSettings(environment.storage, prepared.environmentId, store.settings);
      } else if (Object.keys(store.settings).length > 0) {
        run(client.saveSettings(encodeFalqSettingsJson(store.settings)).pipe(Effect.ignore));
      }
      let hydratedProjectUiMeta = false;
      for (const project of bootstrap.projects) {
        if (decodeFalqProjectUiMetaJson(project.ui_meta_json) !== null) {
          hydratedProjectUiMeta = true;
        } else {
          const localFields = store.projectFields[project.id];
          if (localFields !== undefined && Object.keys(localFields).length > 0) {
            run(
              client
                .patchProject(project.id, {
                  ui_meta_json: encodeFalqProjectUiMetaJson(localFields),
                })
                .pipe(Effect.ignore),
            );
          }
        }
      }
      if (hydratedProjectUiMeta) {
        writeFalqProjectFields(environment.storage, prepared.environmentId, store.projectFields);
      }
      if (bootstrap.terminals.length > 0) terminals.listed(bootstrap.terminals);
      saveHotSnapshotNow();
    }),
    Effect.tapError(() =>
      Effect.sync(() => {
        store.releaseEvents();
        // What this holds may be out of date, so the next connection reads it again.
        store.epoch = "";
      }),
    ),
    Effect.mapError(requestFailure),
  );
  if (needsBootstrap) {
    // Launch bootstrap immediately in parallel with WS handshake (1 RTT instead of sequential).
    store.holdEvents();
    run(
      readBootstrap.pipe(
        Effect.matchEffect({
          onSuccess: () => Deferred.succeed(bootstrapDone, undefined),
          onFailure: (error) =>
            Deferred.fail(bootstrapDone, error).pipe(Effect.andThen(fail(error))),
        }),
      ),
    );
  } else {
    Deferred.doneUnsafe(bootstrapDone, Effect.void);
  }
  yield* Effect.tryPromise({
    try: () => socket.opened,
    catch: (error) => socketFailure(error as FalqSocketClosedError),
  }).pipe(
    Effect.catch((socketError) =>
      socketError._tag === "ConnectionBlockedError"
        ? Effect.fail(notifyAuthRejected(socketError))
        : client.pendingTurns.pipe(
            Effect.asVoid,
            Effect.andThen(Effect.fail(socketError)),
            Effect.catch((probeError) =>
              probeError._tag === "FalqRequestError" &&
              (probeError.status === 401 || probeError.status === 403)
                ? Effect.fail(notifyAuthRejected(keyRefused()))
                : Effect.fail(socketError),
            ),
          ),
    ),
  );
  run(
    Effect.promise(() => socket.closed).pipe(
      Effect.tap(() => Effect.sync(() => store.setSocketConnected(false))),
      Effect.flatMap((e) => fail(socketFailure(e))),
    ),
  );
  store.setSocketConnected(true);

  const threads = followThreads({
    client,
    store,
    socket,
    run,
    onActiveThreadLoaded: scheduleHotSnapshotSave,
  });
  store.hooks = threads.hooks;

  // Multi-device presence heartbeat (20s TTL refresh + focus/visibility) & monotonic read watermark sync.
  const presenceStorage = typeof globalThis.window !== "undefined" ? browserStorage() : null;
  const presenceDeviceId = (() => {
    const key = "falq:device-id";
    const existing = presenceStorage?.getItem(key)?.trim();
    if (existing) return existing;
    const generated =
      typeof globalThis.crypto?.randomUUID === "function"
        ? `web-${globalThis.crypto.randomUUID()}`
        : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      presenceStorage?.setItem(key, generated);
    } catch {
      // Best-effort persistence only.
    }
    return generated;
  })();
  let activePresenceThreadId = "";
  let presenceFocused =
    typeof document === "undefined" ? true : document.visibilityState === "visible";
  const lastReadSentByThread = new Map<string, number>();
  const pushPresence = (force = false) => {
    if (!force && !activePresenceThreadId) return;
    run(
      client
        .updatePresence({
          device_id: presenceDeviceId,
          platform: "web",
          active_thread_id: activePresenceThreadId,
          focused: presenceFocused,
        })
        .pipe(Effect.ignore),
    );
  };
  const syncThreadRead = (threadId: string) => {
    const seq = Math.max(store.sequence, store.thread(threadId)?.last_read_seq ?? 0);
    if (seq <= 0) return;
    if ((lastReadSentByThread.get(threadId) ?? 0) >= seq) return;
    lastReadSentByThread.set(threadId, seq);
    run(client.markThreadRead(threadId, seq).pipe(Effect.ignore));
  };
  let presenceTimer: ReturnType<typeof setInterval> | null = null;
  const presenceCleanups: Array<() => void> = [];
  if (typeof globalThis.window !== "undefined" && typeof document !== "undefined") {
    const onVisibility = () => {
      presenceFocused = document.visibilityState === "visible";
      pushPresence(true);
    };
    const onFocus = () => {
      presenceFocused = true;
      pushPresence(true);
    };
    const onBlur = () => {
      presenceFocused = false;
      pushPresence(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    globalThis.window.addEventListener("focus", onFocus);
    globalThis.window.addEventListener("blur", onBlur);
    presenceCleanups.push(() => {
      document.removeEventListener("visibilitychange", onVisibility);
      globalThis.window.removeEventListener("focus", onFocus);
      globalThis.window.removeEventListener("blur", onBlur);
    });
    presenceTimer = setInterval(() => {
      if (presenceFocused && activePresenceThreadId) pushPresence(false);
    }, 20_000);
  }

  const eventStops: Array<() => void> = [];
  const liveBridge =
    environment.liveBridge ??
    createLiveGridBridge(
      options.atomRegistry ?? AtomRegistry.make(),
      options.now !== undefined ? { now: options.now } : undefined,
    );
  environment.liveBridge = liveBridge;
  const liveClient = createLiveExtClient({
    baseUrl: prepared.httpBaseUrl,
    authHeader: () => (token === null ? null : `Bearer ${token}`),
    ...(options.fetch !== undefined ? { fetchImpl: options.fetch } : {}),
  });
  environment.liveClient = liveClient;
  eventStops.push(connectLiveGridToStore(store, liveBridge));
  const closed = Deferred.await(failed);
  const ready = Effect.raceFirst(Deferred.await(synchronized), closed);
  const openThread = (threadId: string) =>
    ready.pipe(
      Effect.andThen(threads.open(threadId)),
      Effect.tap((opened) =>
        Effect.sync(() => {
          if (!opened) return;
          activePresenceThreadId = threadId;
          pushPresence(true);
          syncThreadRead(threadId);
        }),
      ),
      Effect.raceFirst(closed),
    );
  environment.openThread = openThread;
  environment.loadEarlier = threads.loadEarlier;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      store.setSocketConnected(false);
      if (store.hooks === threads.hooks) store.hooks = NO_HOOKS;
      if (environment.openThread === openThread) environment.openThread = null;
      if (environment.loadEarlier === threads.loadEarlier) environment.loadEarlier = null;
      if (environment.client === client) environment.client = null;
      if (environment.liveClient === liveClient) environment.liveClient = null;
      if (hotSnapshotTimer !== null) {
        clearTimeout(hotSnapshotTimer);
        hotSnapshotTimer = null;
      }
      if (presenceTimer !== null) {
        clearInterval(presenceTimer);
        presenceTimer = null;
      }
      for (const cleanup of presenceCleanups) cleanup();
      terminals.dispose();
      for (const stop of eventStops) stop();
    }),
  );

  const readHarnesses = Effect.all(
    [
      client.harnesses.pipe(
        Effect.map(({ harnesses }) => store.setHarnesses(harnesses)),
        Effect.ignore,
      ),
      client.harnessStatuses.pipe(
        Effect.map((reply) => {
          if (reply === null) return;
          const byHarness: Record<string, NonNullable<(typeof reply.harnesses)[number]["commands"]>> = {};
          for (const status of reply.harnesses) {
            if (status.commands !== undefined && status.commands.length > 0) {
              byHarness[status.harness_id] = status.commands;
            }
          }
          store.mergeHarnessCommands(byHarness);
        }),
        Effect.ignore,
      ),
      client.providerUsageLimits().pipe(
        Effect.tap((reply) =>
          Effect.sync(() => store.setProviderUsageLimits(reply as Record<string, unknown>)),
        ),
        Effect.ignore,
      ),
    ],
    { concurrency: "unbounded" },
  );
  let reading = false;
  const appEvents: FalqChannelListener = {
    onEvent: (event, cursor) => {
      store.applyEvent(event, cursor);
      // The event says only that there is news of the agent.
      if (
        event.event === "harness_updated" ||
        event.event === "mcp_tools_changed" ||
        event.event === "mcp_reloaded"
      ) {
        run(readHarnesses);
      }
      if (event.event === "config_reloaded") {
        run(readBootstrap.pipe(Effect.ignore));
        run(readHarnesses);
      }
      if (event.event === "thread_issue_linked" && event.data.thread_id !== "") {
        run(
          client.thread(event.data.thread_id).pipe(
            Effect.map((reply) => {
              if (reply.found && reply.thread != null) {
                store.setThread(reply.thread);
              }
            }),
            Effect.ignore,
          ),
        );
      }
      if (event.event === "provider_usage_limits_updated") {
        if (event.data && typeof event.data === "object" && Object.keys(event.data).length > 0) {
          store.setProviderUsageLimits(event.data as Record<string, unknown>);
        } else {
          run(
            client.providerUsageLimits().pipe(
              Effect.tap((reply) =>
                Effect.sync(() => store.setProviderUsageLimits(reply as Record<string, unknown>)),
              ),
              Effect.ignore,
            ),
          );
        }
      }
      if (HOT_SNAPSHOT_MUTATING_EVENTS.has(event.event)) {
        scheduleHotSnapshotSave();
      }
    },
    onReset: () => {
      reading = true;
      // At once, so the replay that follows waits for the bootstrap that may cover it.
      store.holdEvents();
    },
    onSynchronized: () => {
      if (!reading) {
        run(
          Deferred.await(bootstrapDone).pipe(
            Effect.andThen(Deferred.succeed(synchronized, undefined)),
            Effect.catch(fail),
          ),
        );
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
    Effect.tryPromise({
      try: () => socket.subscribe(FALQ_APP_CHANNEL, appEvents),
      catch: (error) =>
        new ConnectionTransientError({
          reason: "transport",
          detail: error instanceof Error ? error.message : String(error),
        }),
    }).pipe(Effect.catch(fail)),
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
    delivered: environment.delivered,
    openThread: threads.open,
    run,
    onEvent: (listener) => void eventStops.push(store.listenEvents(listener)),
    saveSettings: (settings) => {
      writeFalqSettings(environment.storage, prepared.environmentId, settings);
      run(client.saveSettings(encodeFalqSettingsJson(settings)).pipe(Effect.ignore));
    },
    saveProjectFields: (fields, changedProjectId) => {
      writeFalqProjectFields(environment.storage, prepared.environmentId, fields);
      if (changedProjectId !== undefined) {
        const changed = fields[changedProjectId];
        run(
          client
            .patchProject(changedProjectId, {
              ui_meta_json:
                changed !== undefined ? encodeFalqProjectUiMetaJson(changed) : "{}",
            })
            .pipe(Effect.ignore),
        );
      }
    },
    assetUrl: (path) =>
      token === null ? Effect.succeed(path) : guardedAssetUrl(client, assetUrls, path),
  });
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

  const environmentOf = (
    descriptor: ExecutionEnvironmentDescriptor,
    httpBaseUrl: string,
  ): Environment => {
    const known = environments.get(descriptor.environmentId);
    if (known !== undefined) {
      // Falq can have been updated between two connections.
      known.store.descriptor = descriptor;
      return known;
    }
    const environment: Environment = {
      store: new FalqStore(descriptor, options.now),
      liveBridge: createLiveGridBridge(
        options.atomRegistry ?? AtomRegistry.make(),
        options.now !== undefined ? { now: options.now } : undefined,
      ),
      liveClient: null,
      delivered: new BoundedSet<string>(MAX_CACHE_ENTRIES),
      assetUrls: new Map(),
      openThread: null,
      storage: options.storage === undefined ? browserStorage() : options.storage,
    };
    environment.store.setSettings(
      readFalqSettings(
        environment.storage,
        descriptor.environmentId,
        falqLegacyEnvironmentId(httpBaseUrl),
      ),
    );
    environment.store.setProjectFields(
      readFalqProjectFields(environment.storage, descriptor.environmentId),
    );
    const inlinedBootRaw = options.serverInlinedBoot?.({
      httpBaseUrl,
      environmentId: descriptor.environmentId,
    });
    let hydratedFromServerBoot = false;
    if (inlinedBootRaw !== null && inlinedBootRaw !== undefined) {
      const decodedBoot = tryDecode(parseFalqBootstrap, inlinedBootRaw);
      if (decodedBoot !== null && decodedBoot.epoch !== "") {
        environment.store.httpBaseUrl = httpBaseUrl;
        environment.store.applyBootstrap(
          decodedBoot,
          decodedBoot.pending_turns,
          decodedBoot.pending_requests,
        );
        if (decodeFalqSettingsJson(decodedBoot.settings_json) !== null) {
          writeFalqSettings(
            environment.storage,
            descriptor.environmentId,
            environment.store.settings,
          );
        }
        if (decodedBoot.terminals.length > 0) {
          environment.bootTerminals = decodedBoot.terminals;
        }
        hydratedFromServerBoot = true;
      }
    }
    if (!hydratedFromServerBoot) {
      const cachedHot = options.hotSnapshot?.read({
        httpBaseUrl,
        environmentId: descriptor.environmentId,
      });
      if (cachedHot !== null && cachedHot !== undefined) {
        environment.store.hydrateFromHotSnapshot(cachedHot);
      }
    }
    environments.set(descriptor.environmentId, environment);
    falqEnvironments.set(descriptor.environmentId, environment);
    return environment;
  };

  return {
    prepare: Effect.fnUntraced(function* (target) {
      const { httpBaseUrl } = target;
      const known = environments.get(target.environmentId);
      const envId = String(target.environmentId).trim();
      const hasKnownEnvId =
        envId !== "" &&
        envId.toLowerCase() !== "unknown" &&
        envId.toLowerCase() !== "placeholder" &&
        envId.toLowerCase() !== "pending" &&
        envId.toLowerCase() !== "default";
      if (known !== undefined || hasKnownEnvId) {
        const token = yield* savedKey;
        let descriptor: ExecutionEnvironmentDescriptor;
        if (known !== undefined) {
          descriptor = { ...known.store.descriptor, environmentId: target.environmentId };
        } else {
          const inlinedRaw = options.serverInlinedBoot?.({
            httpBaseUrl,
            environmentId: target.environmentId,
          });
          const inlined =
            inlinedRaw !== null && inlinedRaw !== undefined
              ? tryDecode(parseFalqBootstrap, inlinedRaw)
              : null;
          descriptor = {
            ...falqDescriptor(httpBaseUrl, {
              status: "ok",
              engine: "blood",
              version: inlined?.version ?? "",
              ...(inlined?.hostname ? { hostname: inlined.hostname } : {}),
              ...(inlined?.os ? { os: inlined.os } : {}),
            }),
            environmentId: target.environmentId,
            ...(inlined?.hostname
              ? { label: inlined.hostname.trim() }
              : target.label.trim() !== ""
                ? { label: target.label.trim() }
                : {}),
          };
        }
        return {
          transport: "falq",
          environmentId: target.environmentId,
          label: target.label,
          httpBaseUrl,
          socketUrl: falqSocketUrl(target.wsBaseUrl, "/ws"),
          httpAuthorization: token === null ? null : { _tag: "Bearer", token },
          target,
          descriptor,
        } satisfies PreparedConnection;
      }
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
      let lastAttemptedToken: string | null = null;
      const [descriptor, token] = yield* Effect.all(
        [
          fetchFalqDescriptor(httpBaseUrl, fetchOption),
          savedKey.pipe(
            Effect.tap((k) => Effect.sync(() => { lastAttemptedToken = k; })),
            Effect.flatMap(accepted),
            Effect.mapError((error) => {
              const failure = requestFailure(error);
              if (failure._tag === "ConnectionBlockedError" && failure.reason === "authentication") {
                options.onAuthRejected?.(lastAttemptedToken);
              }
              return failure;
            }),
          ),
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
    prepareBearer: Effect.fnUntraced(function* ({
      target,
      httpBaseUrl,
      wsBaseUrl,
      bearerToken,
    }) {
      const normalizedHttp = httpBaseUrl.replace(/\/+$/, "");
      const normalizedWs = wsBaseUrl.replace(/\/+$/, "");
      const fallbackToken = yield* savedKey;
      const token =
        bearerToken !== null && bearerToken.trim() !== "" ? bearerToken.trim() : fallbackToken;
      const known = environments.get(target.environmentId);
      const envId = String(target.environmentId).trim();
      const hasKnownEnvId =
        envId !== "" &&
        envId.toLowerCase() !== "unknown" &&
        envId.toLowerCase() !== "placeholder" &&
        envId.toLowerCase() !== "pending" &&
        envId.toLowerCase() !== "default";
      if (known !== undefined || hasKnownEnvId) {
        const descriptor: ExecutionEnvironmentDescriptor =
          known !== undefined
            ? { ...known.store.descriptor, environmentId: target.environmentId }
            : {
                ...falqDescriptor(normalizedHttp, {
                  status: "ok",
                  engine: "blood",
                  version: "",
                }),
                environmentId: target.environmentId,
                ...(target.label.trim() !== "" ? { label: target.label.trim() } : {}),
              };
        return {
          transport: "falq",
          environmentId: target.environmentId,
          label: target.label,
          httpBaseUrl: normalizedHttp,
          socketUrl: falqSocketUrl(normalizedWs, "/ws"),
          httpAuthorization: token === null ? null : { _tag: "Bearer", token },
          target,
          descriptor,
        } satisfies PreparedConnection;
      }
      const [descriptor] = yield* Effect.all(
        [
          fetchFalqDescriptor(normalizedHttp, fetchOption),
          makeFalqClient({ httpBaseUrl: normalizedHttp, token, ...fetchOption }).pendingTurns.pipe(
            Effect.mapError((error) => {
              const failure = requestFailure(error);
              if (failure._tag === "ConnectionBlockedError" && failure.reason === "authentication") {
                options.onAuthRejected?.(token);
              }
              return failure;
            }),
          ),
        ],
        { concurrency: 2 },
      );
      return {
        transport: "falq",
        environmentId: target.environmentId,
        label: target.label,
        httpBaseUrl: normalizedHttp,
        socketUrl: falqSocketUrl(normalizedWs, "/ws"),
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
            prepared.httpBaseUrl,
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
