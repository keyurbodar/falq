import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ConnectionCatalogDocument, Persistence } from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );

  it.effect("a write keeps what another tab stored after this tab last read", () =>
    Effect.gen(function* () {
      let stored = encodeCatalog(emptyCatalog);
      const backend = {
        read: Effect.sync(() => stored),
        write: (raw: string) => Effect.sync(() => void (stored = raw)),
      };
      const first = yield* ConnectionStorage.makeCatalogStore(backend);
      const second = yield* ConnectionStorage.makeCatalogStore(backend);
      yield* second.read;
      const removed = EnvironmentId.make("removed");

      yield* first.update((document) => ({ ...document, removedEnvironmentIds: [removed] }));
      yield* second.update((document) => ({ ...document, disabledEnvironmentIds: [removed] }));

      expect(decodeCatalog(stored)).toMatchObject({
        disabledEnvironmentIds: [removed],
        removedEnvironmentIds: [removed],
      });
      expect((yield* first.read).disabledEnvironmentIds).toEqual([]);
      expect((yield* first.readStored).disabledEnvironmentIds).toEqual([removed]);
    }),
  );
});

const makeLocalStorage = (entries: ReadonlyArray<readonly [string, string]> = []): Storage => {
  const values = new Map(entries);
  return {
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => {
      values.clear();
    },
  };
};

const CATALOG_KEY = "t3code:connection-catalog";

/** Just enough of an IndexedDB that holds one version 5 catalog. */
const legacyIndexedDb = (raw: string) => {
  const answer = (result: unknown) => {
    const request = Object.assign(new EventTarget(), { result, error: null });
    queueMicrotask(() => request.dispatchEvent(new Event("success")));
    return request;
  };
  const database = {
    close: vi.fn(),
    objectStoreNames: { contains: (name: string) => name === "catalog" },
    transaction: () => ({ objectStore: () => ({ get: () => answer(raw) }) }),
  };
  return {
    database,
    indexedDB: {
      databases: async () => [{ name: "t3code:connection-runtime", version: 5 }],
      open: vi.fn(() => answer(database)),
    },
  };
};

const listDisabled = Effect.gen(function* () {
  return yield* (yield* Persistence.ConnectionTargetStore).listDisabled;
}).pipe(Effect.provide(ConnectionStorage.layer));

describe("browser connection catalog", () => {
  const environmentId = EnvironmentId.make("saved");
  const savedCatalog = encodeCatalog({ ...emptyCatalog, disabledEnvironmentIds: [environmentId] });

  it.effect("starts from localStorage without touching IndexedDB", () =>
    Effect.gen(function* () {
      const indexedDB = { databases: vi.fn(), open: vi.fn() };
      vi.stubGlobal("indexedDB", indexedDB);
      const localStorage = makeLocalStorage([[CATALOG_KEY, savedCatalog]]);
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));

      yield* Effect.gen(function* () {
        const targets = yield* Persistence.ConnectionTargetStore;
        const registrations = yield* Persistence.ConnectionRegistrationStore;
        const cache = yield* Persistence.EnvironmentCacheStore;
        expect(yield* targets.listDisabled).toEqual([environmentId]);
        expect(yield* cache.loadShell(environmentId)).toEqual(Option.none());
        yield* registrations.setPinned(environmentId, true);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(decodeCatalog(localStorage.getItem(CATALOG_KEY)!)).toMatchObject({
        disabledEnvironmentIds: [environmentId],
        pinnedEnvironmentIds: [environmentId],
      });
      expect(indexedDB.databases).not.toHaveBeenCalled();
      expect(indexedDB.open).not.toHaveBeenCalled();
    }),
  );

  it.effect("moves the catalog out of IndexedDB once", () =>
    Effect.gen(function* () {
      const legacy = legacyIndexedDb(savedCatalog);
      vi.stubGlobal("indexedDB", legacy.indexedDB);
      const localStorage = makeLocalStorage();
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));

      expect(yield* listDisabled).toEqual([environmentId]);
      expect(localStorage.getItem(CATALOG_KEY)).toBe(savedCatalog);
      expect(yield* listDisabled).toEqual([environmentId]);
      expect(legacy.indexedDB.open).toHaveBeenCalledOnce();
      expect(legacy.database.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("saves an empty catalog when this browser never had one", () =>
    Effect.gen(function* () {
      const indexedDB = { databases: vi.fn(async () => []), open: vi.fn() };
      vi.stubGlobal("indexedDB", indexedDB);
      const localStorage = makeLocalStorage();
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));

      expect(yield* listDisabled).toEqual([]);
      expect(decodeCatalog(localStorage.getItem(CATALOG_KEY)!)).toEqual(emptyCatalog);
      expect(indexedDB.open).not.toHaveBeenCalled();
    }),
  );

  it.effect("starts empty and tries again next time when the old catalog cannot be read", () =>
    Effect.gen(function* () {
      vi.stubGlobal("indexedDB", { databases: () => Promise.reject(new Error("blocked")) });
      const localStorage = makeLocalStorage();
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));

      expect(yield* listDisabled).toEqual([]);
      expect(localStorage.getItem(CATALOG_KEY)).toBeNull();
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const localStorage = makeLocalStorage();
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});
