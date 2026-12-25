import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeThreadProjectionFixture } from "../test-fixtures";
import { readLegacyCatalog } from "./legacyCatalog";
import * as ConnectionStorage from "./storage";

describe("query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("previous IndexedDB catalog", () => {
  it("is read back, and a missing database is not created", async () => {
    const name = "t3code:connection-runtime";
    const remove = () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.addEventListener("success", () => resolve());
        request.addEventListener("error", () => reject(request.error));
      });
    await remove();
    expect(await readLegacyCatalog()).toBeNull();
    // Browsers without `databases()` have to open it to find out.
    const databases = indexedDB.databases;
    Object.defineProperty(indexedDB, "databases", { value: undefined, configurable: true });
    try {
      expect(await readLegacyCatalog()).toBeNull();
    } finally {
      Object.defineProperty(indexedDB, "databases", { value: databases, configurable: true });
    }
    expect((await indexedDB.databases()).map((database) => database.name)).not.toContain(name);

    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 5);
      request.addEventListener("upgradeneeded", () =>
        request.result.createObjectStore("catalog").put("saved", "document"),
      );
      request.addEventListener("error", () => reject(request.error));
      request.addEventListener("success", () => {
        request.result.close();
        resolve();
      });
    });
    expect(await readLegacyCatalog()).toBe("saved");
    await remove();
  });
});
