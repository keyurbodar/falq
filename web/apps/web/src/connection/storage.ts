import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  lastConnectedRoutesFromCatalog,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  forgetRemovedConnectionsInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setLastConnectedRouteInCatalog,
  setRoutesInCatalog,
  replaceCatalogValue,
  Persistence,
  ThreadTriageOutboxStore,
} from "@falq/client-runtime/platform";
import { TokenStore } from "@falq/client-runtime/authorization";
import { getMessages, msg } from "gt-react";
import { translatableDetail, translatableMessage } from "@falq/client-runtime/errors";
import {
  ConnectionTransientError,
  ConnectionBlockedError,
  CredentialStore,
  ProfileStore,
  PullRequestRoutingPermissions,
  StoredPullRequestRoutingPermission,
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
} from "@falq/client-runtime/connection";
import { EnvironmentQueryStore } from "@falq/client-runtime/state/query-persistence";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import type { VcsListRefsResult } from "@falq/contracts/git";
import type { OrchestrationV2ThreadDetailSnapshot } from "@falq/contracts/orchestrationV2";
import type { ServerConfig } from "@falq/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { projectFaviconCache } from "../assets/projectFaviconCache";
import { browserThreadTriageOutboxStore } from "./threadTriageOutboxStore";

const CATALOG_KEY = "t3code:connection-catalog";
const CACHED_THREADS = 16;
const CACHED_VCS_REFS = 64;
const CACHED_QUERIES = 256;
const CACHED_QUERY_CHARS = 8 * 1024 * 1024;
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);

const CATALOG_FAILURE = {
  read: ({ cause }: { cause: string }) =>
    msg`Could not read the local connection catalog: ${{ cause }}`,
  write: ({ cause }: { cause: string }) =>
    msg`Could not write the local connection catalog: ${{ cause }}`,
  decode: ({ cause }: { cause: string }) =>
    msg`Could not decode the local connection catalog: ${{ cause }}`,
  encode: ({ cause }: { cause: string }) =>
    msg`Could not encode the local connection catalog: ${{ cause }}`,
  load: ({ cause }: { cause: string }) =>
    msg`Could not load the local connection catalog: ${{ cause }}`,
  save: ({ cause }: { cause: string }) =>
    msg`Could not save the local connection catalog: ${{ cause }}`,
  "save pull request routing permissions in": ({ cause }: { cause: string }) =>
    msg`Could not save pull request routing permissions in the local connection catalog: ${{ cause }}`,
};

function catalogError(operation: keyof typeof CATALOG_FAILURE, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    ...translatableDetail(CATALOG_FAILURE[operation]({ cause: String(cause) })),
  });
}

function catalogFailure(
  operation: keyof typeof CATALOG_FAILURE,
  cause: DOMException | null,
  fallback: string,
) {
  if (cause !== null) return Effect.fail(catalogError(operation, cause));
  return Effect.gen(function* () {
    const m = yield* Effect.promise(() => getMessages());
    return yield* catalogError(operation, m(fallback));
  });
}

const PERSISTENCE_FAILURE = {
  "list-targets": ({ cause }: { cause: string }) => msg`Could not list targets: ${{ cause }}`,
  "list-disabled-targets": ({ cause }: { cause: string }) =>
    msg`Could not list disabled targets: ${{ cause }}`,
  "list-pinned-targets": ({ cause }: { cause: string }) =>
    msg`Could not list pinned targets: ${{ cause }}`,
  "register-connection": ({ cause }: { cause: string }) =>
    msg`Could not register connection: ${{ cause }}`,
  "set-connection-routes": ({ cause }: { cause: string }) =>
    msg`Could not set connection routes: ${{ cause }}`,
  "remove-connection": ({ cause }: { cause: string }) =>
    msg`Could not remove connection: ${{ cause }}`,
  "set-connection-enabled": ({ cause }: { cause: string }) =>
    msg`Could not set connection enabled: ${{ cause }}`,
  "set-connection-pinned": ({ cause }: { cause: string }) =>
    msg`Could not set connection pinned: ${{ cause }}`,
};

function persistenceError(operation: keyof typeof PERSISTENCE_FAILURE, cause: unknown) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    ...translatableMessage(PERSISTENCE_FAILURE[operation]({ cause: String(cause) })),
  });
}

const decodeCatalog = Effect.fn("web.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("web.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly write: (
    raw: string,
    sshTunnelClaim?: string,
  ) => Effect.Effect<void, ConnectionTransientError>;
  readonly quarantine?: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
}

function makeCatalogBackend(): CatalogBackend {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    return {
      read: Effect.tryPromise({
        try: () => bridge.getConnectionCatalog(),
        catch: (cause) => catalogError("load", cause),
      }),
      write: (raw, sshTunnelClaim) =>
        Effect.tryPromise({
          try: () => bridge.setConnectionCatalog(raw, sshTunnelClaim),
          catch: (cause) => catalogError("save", cause),
        }).pipe(
          Effect.flatMap((stored) =>
            stored
              ? Effect.void
              : catalogFailure(
                  "save",
                  null,
                  msg("Desktop secure storage is unavailable in this system context."),
                ),
          ),
        ),
    };
  }

  const write = (key: string, raw: string) =>
    Effect.try({
      try: () => window.localStorage.setItem(key, raw),
      catch: (cause) => catalogError("write", cause),
    });
  return {
    read: Effect.try({
      try: () => window.localStorage.getItem(CATALOG_KEY),
      catch: (cause) => catalogError("read", cause),
    }).pipe(
      Effect.flatMap((raw) => (raw === null ? moveLegacyCatalog(write) : Effect.succeed(raw))),
    ),
    write: (raw) => write(CATALOG_KEY, raw),
    quarantine: (raw) => write(`${CATALOG_KEY}:corrupt`, raw),
  };
}

/**
 * Browsers that ran a version before the catalog moved to localStorage still have it in
 * IndexedDB. Runs once per browser: whatever it finds is saved, so the key exists from then on.
 */
const moveLegacyCatalog = Effect.fn("web.connectionStorage.moveLegacyCatalog")(function* (
  write: (key: string, raw: string) => Effect.Effect<void, ConnectionTransientError>,
) {
  const legacy = yield* Effect.tryPromise(() =>
    import("./legacyCatalog").then((module) => module.readLegacyCatalog()),
  ).pipe(Effect.result);
  if (legacy._tag === "Failure") {
    // Nothing is saved, so the next start tries again.
    yield* Effect.logWarning("Could not read the previous web connection catalog.", {
      error: legacy.failure,
    });
    return null;
  }
  const raw = legacy.success ?? (yield* encodeCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT));
  yield* write(CATALOG_KEY, raw);
  return raw;
});

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  /** Reads the stored document again, past this tab's cached copy. */
  readonly readStored: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
    sshTunnelClaim?: string,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const makeCatalogStore = Effect.fn("web.connectionStorage.makeCatalogStore")(function* (
  backend: CatalogBackend,
) {
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);

  // Other tabs and windows write this document too. `stored` skips the cached copy, so a write
  // here starts from their changes and does not undo them, such as a removal record.
  const loadUnlocked = Effect.fn("web.connectionStorage.loadCatalog")(function* (stored = false) {
    const cached = yield* Ref.get(state);
    if (!stored && Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* backend.read;
    let catalog = EMPTY_CONNECTION_CATALOG_DOCUMENT;
    if (raw !== null && raw.trim() !== "") {
      catalog = yield* decodeCatalog(raw).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Discarding a corrupt web connection catalog.", {
              error: error.message,
            });
            if (backend.quarantine !== undefined) {
              yield* backend.quarantine(raw).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not quarantine the corrupt web connection catalog.", {
                    error: cause.message,
                  }),
                ),
              );
            }
            const encoded = yield* encodeCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT);
            yield* backend.write(encoded).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not persist the recovered web connection catalog.", {
                  error: cause.message,
                }),
              ),
            );
            return EMPTY_CONNECTION_CATALOG_DOCUMENT;
          }),
        ),
      );
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const readStored = lock.withPermits(1)(loadUnlocked(true));
  const update: CatalogStore["update"] = Effect.fn("web.connectionStorage.updateCatalog")(
    function* (transform, sshTunnelClaim) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const next = transform(yield* loadUnlocked(true));
          yield* backend.write(yield* encodeCatalog(next), sshTunnelClaim);
          yield* Ref.set(state, Option.some(next));
        }),
      );
    },
  );

  return { read, readStored, update } satisfies CatalogStore;
});

// The stored names predate the rename and stay, so a tab still on an older version and an
// updated one read and revoke the same grants.
const PULL_REQUEST_ROUTING_KEY_PREFIX = "t3code:github-routing:";
const PULL_REQUEST_ROUTING_CHANGED = "t3code:github-routing-changed";
const isStoredPullRequestRoutingPermission = Schema.is(StoredPullRequestRoutingPermission);
const encodeStoredPullRequestRoutingPermission = Schema.encodeSync(
  Schema.fromJsonString(StoredPullRequestRoutingPermission),
);

/** Each grant has its own key so stale tabs and unrelated catalog saves cannot restore trust. */
export function makeBrowserPullRequestRoutingPermissions(
  browser: Pick<Window, "localStorage"> & EventTarget = window,
) {
  const read = (key: string): StoredPullRequestRoutingPermission | null => {
    try {
      const raw = browser.localStorage.getItem(key);
      const value: unknown = raw === null ? null : JSON.parse(raw);
      return isStoredPullRequestRoutingPermission(value) &&
        key === `${PULL_REQUEST_ROUTING_KEY_PREFIX}${value.environmentId}`
        ? value
        : null;
    } catch {
      return null;
    }
  };
  const readAll = (): ReadonlyArray<StoredPullRequestRoutingPermission> => {
    try {
      const values: StoredPullRequestRoutingPermission[] = [];
      const storage = browser.localStorage;
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(PULL_REQUEST_ROUTING_KEY_PREFIX)) {
          const value = read(key);
          if (value !== null) values.push(value);
        }
      }
      return values;
    } catch {
      return [];
    }
  };
  const write = (environmentId: EnvironmentId, value: StoredPullRequestRoutingPermission | null) =>
    Effect.try({
      try: () => {
        const key = `${PULL_REQUEST_ROUTING_KEY_PREFIX}${environmentId}`;
        if (value === null) browser.localStorage.removeItem(key);
        else browser.localStorage.setItem(key, encodeStoredPullRequestRoutingPermission(value));
        browser.dispatchEvent(new Event(PULL_REQUEST_ROUTING_CHANGED));
      },
      catch: (cause) => catalogError("save pull request routing permissions in", cause),
    });
  return PullRequestRoutingPermissions.of({
    get: Effect.fn("PullRequestRoutingPermissions.get")(function (entry) {
      return Effect.sync(() => {
        const value = read(`${PULL_REQUEST_ROUTING_KEY_PREFIX}${entry.target.environmentId}`);
        return pullRequestRoutingPermissionFor(entry, value === null ? [] : [value]);
      });
    }),
    changes: Stream.callback<ReadonlyArray<StoredPullRequestRoutingPermission>>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: Event) => {
            if (event.type === "storage") {
              const key = (event as StorageEvent).key;
              if (key !== null && !key?.startsWith(PULL_REQUEST_ROUTING_KEY_PREFIX)) return;
            }
            Queue.offerUnsafe(queue, readAll());
          };
          browser.addEventListener("storage", listener);
          browser.addEventListener(PULL_REQUEST_ROUTING_CHANGED, listener);
          Queue.offerUnsafe(queue, readAll());
          return listener;
        }),
        (listener) =>
          Effect.sync(() => {
            browser.removeEventListener("storage", listener);
            browser.removeEventListener(PULL_REQUEST_ROUTING_CHANGED, listener);
          }),
      ).pipe(Effect.asVoid),
    ),
    set: Effect.fn("PullRequestRoutingPermissions.set")(function* (entry, permission) {
      const connectionKey = pullRequestRoutingConnectionKey(entry);
      if (connectionKey === null)
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("This environment does not have a saved connection endpoint.")),
        });
      return yield* write(
        entry.target.environmentId,
        permission === "off"
          ? null
          : {
              environmentId: entry.target.environmentId,
              connectionKey,
              permission,
            },
      );
    }),
    forget: Effect.fn("PullRequestRoutingPermissions.forget")(function (environmentId) {
      return write(environmentId, null);
    }),
  });
}

/** Keeps the most recently used entries. The keys of one environment share its id as a prefix. */
function makeMemoryCache<A>(
  capacity: number,
  maxSize = Infinity,
  sizeOf: (value: A) => number = () => 0,
) {
  const entries = new Map<string, A>();
  let size = 0;
  const remove = (key: string) => {
    const value = entries.get(key);
    if (value === undefined) return;
    size -= sizeOf(value);
    entries.delete(key);
  };
  return {
    peek: (key: string) => entries.get(key),
    get: (key: string): Option.Option<A> => {
      const value = entries.get(key);
      if (value === undefined) return Option.none();
      entries.delete(key);
      entries.set(key, value);
      return Option.some(value);
    },
    set: (key: string, value: A) => {
      remove(key);
      entries.set(key, value);
      size += sizeOf(value);
      while (entries.size > capacity || size > maxSize) {
        const [oldest] = entries.keys();
        if (oldest === undefined) break;
        remove(oldest);
      }
    },
    remove,
    clear: (environmentId: EnvironmentId) => {
      for (const key of entries.keys()) {
        if (key.startsWith(`${environmentId}:`)) remove(key);
      }
    },
  };
}

/**
 * Snapshots live as long as the page. The Falq server answers a new page faster than IndexedDB
 * did, and `falqHotSnapshot` paints the first screen before that.
 */
function makeMemoryCaches() {
  const shells = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const serverConfigs = new Map<EnvironmentId, ServerConfig>();
  const threads = makeMemoryCache<OrchestrationV2ThreadDetailSnapshot>(CACHED_THREADS);
  const vcsRefs = makeMemoryCache<VcsListRefsResult>(CACHED_VCS_REFS);
  const queries = makeMemoryCache<string>(
    CACHED_QUERIES,
    CACHED_QUERY_CHARS,
    (payload) => payload.length,
  );
  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}:${key}`;

  const cacheStore = Persistence.EnvironmentCacheStore.of({
    loadShell: (environmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(shells.get(environmentId))),
    saveShell: (environmentId, snapshot, origin) =>
      Effect.sync(() => {
        shells.set(environmentId, origin === undefined ? snapshot : { ...snapshot, origin });
      }),
    loadServerConfig: (environmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(serverConfigs.get(environmentId))),
    saveServerConfig: (environmentId, config) =>
      Effect.sync(() => {
        serverConfigs.set(environmentId, config);
      }),
    loadThread: (environmentId, threadId) =>
      Effect.sync(() => threads.get(cacheKey(environmentId, threadId))),
    saveThread: (environmentId, snapshot) =>
      Effect.sync(() =>
        threads.set(cacheKey(environmentId, snapshot.projection.thread.id), snapshot),
      ),
    saveThreadIfNewer: (environmentId, snapshot, wanted) =>
      Effect.sync(() => {
        if (!wanted()) return false;
        const key = cacheKey(environmentId, snapshot.projection.thread.id);
        const stored = threads.peek(key);
        if (stored !== undefined && stored.snapshotSequence >= snapshot.snapshotSequence) {
          return false;
        }
        threads.set(key, snapshot);
        return true;
      }),
    removeThread: (environmentId, threadId) =>
      Effect.sync(() => threads.remove(cacheKey(environmentId, threadId))),
    loadVcsRefs: (environmentId, cwd) =>
      Effect.sync(() => vcsRefs.get(cacheKey(environmentId, cwd))),
    saveVcsRefs: (environmentId, cwd, refs) =>
      Effect.sync(() => vcsRefs.set(cacheKey(environmentId, cwd), refs)),
    removeVcsRefs: (environmentId, cwd) =>
      Effect.sync(() => vcsRefs.remove(cacheKey(environmentId, cwd))),
    clearVcsRefs: (environmentId) => Effect.sync(() => vcsRefs.clear(environmentId)),
    clear: Effect.fn("Persistence.EnvironmentCacheStore.clear")(function* (environmentId) {
      shells.delete(environmentId);
      serverConfigs.delete(environmentId);
      threads.clear(environmentId);
      vcsRefs.clear(environmentId);
      queries.clear(environmentId);
      yield* Effect.promise(() => projectFaviconCache.clearEnvironment(environmentId));
    }),
  });

  const queryStore: NonNullable<typeof EnvironmentQueryStore.Service> = {
    load: (environmentId, key) => Effect.sync(() => queries.get(cacheKey(environmentId, key))),
    save: (environmentId, key, payload) =>
      Effect.sync(() => queries.set(cacheKey(environmentId, key), payload)),
  };
  return { cacheStore, queryStore };
}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* makeCatalogStore(makeCatalogBackend());
    const pullRequestRoutingPermissions = makeBrowserPullRequestRoutingPermissions();

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((cause) => persistenceError("list-disabled-targets", cause)),
      ),
      listUnlisted: Effect.succeed([]),
      listRemoved: catalog.readStored.pipe(
        Effect.map((document) => document.removedEnvironmentIds ?? []),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError((cause) => persistenceError("list-pinned-targets", cause)),
      ),
      listLastConnectedRoutes: catalog.read.pipe(
        Effect.map(lastConnectedRoutesFromCatalog),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        function (registration, routes, sshTunnelClaim) {
          return catalog
            .update(
              (document) => registerConnectionInCatalog(document, registration, routes),
              sshTunnelClaim,
            )
            .pipe(Effect.mapError((cause) => persistenceError("register-connection", cause)));
        },
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        function (environmentId, routes) {
          return catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(Effect.mapError((cause) => persistenceError("set-connection-routes", cause)));
        },
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")(
        function (environmentId, options) {
          return catalog
            .update((document) => removeConnectionFromCatalog(document, environmentId, options))
            .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause)));
        },
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        function (environmentId, enabled) {
          return catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(Effect.mapError((cause) => persistenceError("set-connection-enabled", cause)));
        },
      ),
      forgetRemoved: catalog
        .update(forgetRemovedConnectionsInCatalog)
        .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause))),
      setPinned: Effect.fn("Persistence.ConnectionRegistrationStore.setPinned")(
        function (environmentId, pinned) {
          return catalog
            .update((document) => setConnectionPinnedInCatalog(document, environmentId, pinned))
            .pipe(Effect.mapError((cause) => persistenceError("set-connection-pinned", cause)));
        },
      ),
      setLastConnectedRoute: Effect.fn(
        "Persistence.ConnectionRegistrationStore.setLastConnectedRoute",
      )(function (environmentId, routeId) {
        return catalog
          .update((document) => setLastConnectedRouteInCatalog(document, environmentId, routeId))
          .pipe(Effect.mapError((cause) => persistenceError("set-connection-routes", cause)));
      }),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    const { cacheStore, queryStore } = makeMemoryCaches();

    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(PullRequestRoutingPermissions, pullRequestRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(Persistence.EnvironmentCacheStore, cacheStore),
      Context.add(ThreadTriageOutboxStore, browserThreadTriageOutboxStore),
      Context.add(EnvironmentQueryStore, queryStore),
    );
  }),
);
