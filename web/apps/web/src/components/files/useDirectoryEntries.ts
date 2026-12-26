import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { useAtomMount, useAtomSubscribe } from "@effect/atom-react";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { useMessages, msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { fetchFalqWorkspaceEntriesBatch } from "~/state/falqClient";
import { projectEnvironment } from "~/state/projects";

function readCachedDirectoryEntries(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath: string,
): readonly ProjectEntry[] | null {
  const atom = projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } });
  const result = appAtomRegistry
    .getNodes()
    .get(atom.initialValueTarget ?? atom)
    ?.valueOption();
  if (!result || Option.isNone(result) || result.value._tag !== "Success") return null;
  const entries = result.value.value.entries as readonly ProjectEntry[];
  return entries.filter(
    (entry) => entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === directoryPath,
  );
}

export function useDirectoryEntries(
  environmentId: EnvironmentId,
  cwd: string,
  initialDirectories?: ReadonlyArray<string>,
) {
  const m = useMessages();
  const initialSeed = useRef<Map<string, readonly ProjectEntry[]> | null>(null);
  if (initialSeed.current === null) {
    const seeded = new Map<string, readonly ProjectEntry[]>();
    const paths = ["", ...(initialDirectories ?? [])];
    for (const dir of paths) {
      const cached = readCachedDirectoryEntries(environmentId, cwd, dir);
      if (cached !== null) seeded.set(dir, cached);
    }
    initialSeed.current = seeded;
  }
  const hasSeededRoot = initialSeed.current.has("");
  const [directories, setDirectories] = useState(
    () => new Map<string, readonly ProjectEntry[]>(initialSeed.current ?? undefined),
  );
  const [errors, setErrors] = useState(new Map<string, string>());
  const [pending, setPending] = useState(hasSeededRoot ? 0 : 1);
  const [loadingDirectories, setLoadingDirectories] = useState<ReadonlySet<string>>(() =>
    hasSeededRoot ? new Set() : new Set([""]),
  );
  // Source of truth for `directories`, so a listing can purge folders it no longer holds.
  const listings = useRef(
    new Map<string, readonly ProjectEntry[]>(initialSeed.current ?? undefined),
  );
  const requests = useRef(new Map<string, Promise<void>>());
  const detachedRequests = useRef(new Map<string, Promise<void>>());
  const followUpRefreshes = useRef(new Map<string, Promise<void>>());
  const loaded = useRef(new Set<string>());
  const requested = useRef(new Set<string>(initialSeed.current.keys()));
  const prefetchedDirs = useRef(new Set<string>());
  // Listed folders a refresh has not read again yet. `revalidate` reads one once it is on screen.
  const stale = useRef(new Set<string>());
  const active = useRef(true);
  const running = useRef(0);
  const waiting = useRef<Array<() => void>>([]);

  // Speculatively batch-prefetch immediate non-ignored child folders via Blood's <1ms
  // POST /api/v1/workspace/entries/batch so clicking any folder expands at 0 ms with zero spinner.
  const prefetchChildDirectories = (entries: readonly ProjectEntry[]) => {
    const childDirs: string[] = [];
    for (const entry of entries) {
      if (entry.kind !== "directory" || entry.ignored) continue;
      if (
        listings.current.has(entry.path) ||
        requests.current.has(entry.path) ||
        prefetchedDirs.current.has(entry.path)
      ) {
        continue;
      }
      prefetchedDirs.current.add(entry.path);
      childDirs.push(entry.path);
      if (childDirs.length >= 24) break;
    }
    if (childDirs.length === 0) return;
    void fetchFalqWorkspaceEntriesBatch({ environmentId, cwd, paths: childDirs }).then((batch) => {
      if (!active.current || batch === null || batch.directories.length === 0) return;
      const next = new Map(listings.current);
      let changed = false;
      for (const dir of batch.directories) {
        const dirPath = dir.path;
        if (next.has(dirPath)) continue;
        const children: ProjectEntry[] = dir.entries
          .filter(
            (entry) =>
              entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === dirPath,
          )
          .map((entry) => ({
            path: entry.path,
            kind: entry.kind === "dir" ? "directory" : "file",
            ...(entry.ignored !== undefined ? { ignored: entry.ignored } : {}),
          }));
        next.set(dirPath, children);
        loaded.current.add(dirPath);
        requested.current.add(dirPath);
        changed = true;
      }
      if (changed) {
        listings.current = next;
        setDirectories(next);
      }
    });
  };

  const startRequest = (directoryPath: string, refresh: boolean): Promise<void> => {
    loaded.current.add(directoryPath);
    requested.current.add(directoryPath);
    stale.current.delete(directoryPath);
    const atom = projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } });
    const detached = detachedRequests.current.get(directoryPath);
    let readAgain = false;
    const request = (async () => {
      // A shared query still waiting would join the removed folder's read.
      if (detached) await detached;
      if (running.current >= 4) await new Promise<void>((resolve) => waiting.current.push(resolve));
      else running.current++;
      // A first read joins a listing already in flight, as one a closed explorer left behind,
      // which may predate the latest workspace mutation, so one fresh read follows it. A refresh
      // that joins one reads what another reader fetched for the same mutation.
      readAgain =
        !refresh &&
        active.current &&
        Option.exists(
          appAtomRegistry
            .getNodes()
            .get(atom.initialValueTarget ?? atom)
            ?.valueOption() ?? Option.none(),
          (result) => result.waiting,
        );
      const result = active.current
        ? await executeAtomQuery(appAtomRegistry, atom, {
            refresh: true,
            reportFailure: false,
            reportDefect: false,
          })
        : undefined;
      const next = waiting.current.shift();
      if (next) next();
      else running.current--;
      return result;
    })()
      .then((result) => {
        // A request is dropped from `requests` when its folder disappears, so its read is stale.
        if (!active.current || !result || requests.current.get(directoryPath) !== request) return;
        // Queued while this request is registered, so it shares a refresh already waiting on it.
        if (readAgain) void load(directoryPath, true);
        if (result._tag === "Success") {
          const children = result.value.entries.filter(
            (entry) =>
              entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === directoryPath,
          );
          const listed = listings.current.get(directoryPath);
          const next = new Map(listings.current).set(directoryPath, children);
          const childDirectories = new Set(
            children.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
          );
          const prefix = directoryPath === "" ? "" : `${directoryPath}/`;
          const removed = [...requested.current].filter((path) => {
            if (path === directoryPath || !path.startsWith(prefix)) return false;
            const slash = path.indexOf("/", prefix.length);
            return !childDirectories.has(slash === -1 ? path : path.slice(0, slash));
          });
          for (const path of removed) {
            next.delete(path);
            loaded.current.delete(path);
            requested.current.delete(path);
            stale.current.delete(path);
            const detachedRequest = requests.current.get(path);
            if (detachedRequest) detachedRequests.current.set(path, detachedRequest);
            requests.current.delete(path);
            followUpRefreshes.current.delete(path);
          }
          // A refresh that finds a folder as it was publishes nothing, so the tree is not rebuilt.
          const unchanged =
            removed.length === 0 &&
            listed?.length === children.length &&
            children.every((entry, index) => {
              const known = listed[index]!;
              return (
                entry.path === known.path &&
                entry.kind === known.kind &&
                entry.ignored === known.ignored
              );
            });
          if (!unchanged) {
            listings.current = next;
            setDirectories(next);
          }
          prefetchChildDirectories(children);
          if (removed.length > 0)
            setLoadingDirectories((previous) => {
              const remaining = new Set(previous);
              for (const path of removed) remaining.delete(path);
              return remaining;
            });
          setErrors((previous) => {
            const cleared = [directoryPath, ...removed].filter((path) => previous.has(path));
            if (cleared.length === 0) return previous;
            const remaining = new Map(previous);
            for (const path of cleared) remaining.delete(path);
            return remaining;
          });
        } else {
          loaded.current.delete(directoryPath);
          const cause = Cause.squash(result.cause);
          setErrors((previous) =>
            new Map(previous).set(
              directoryPath,
              thrownErrorMessage(cause, m) ?? m(msg("Unable to load folder.")),
            ),
          );
        }
      })
      .finally(() => {
        if (detachedRequests.current.get(directoryPath) === request)
          detachedRequests.current.delete(directoryPath);
        const current = requests.current.get(directoryPath) === request;
        if (current) requests.current.delete(directoryPath);
        if (!active.current) return;
        setPending((count) => count - 1);
        if (!refresh && current)
          setLoadingDirectories((previous) => {
            const next = new Set(previous);
            next.delete(directoryPath);
            return next;
          });
      });
    requests.current.set(directoryPath, request);
    return request;
  };

  const load = function loadDirectory(directoryPath: string, refresh = false): Promise<void> {
    const existing = requests.current.get(directoryPath);
    if (existing) {
      if (!refresh) return existing;
      let followUp = followUpRefreshes.current.get(directoryPath);
      if (!followUp) {
        followUp = existing.then(() => {
          if (followUpRefreshes.current.get(directoryPath) !== followUp) return;
          followUpRefreshes.current.delete(directoryPath);
          if (active.current && requested.current.has(directoryPath))
            return loadDirectory(directoryPath, true);
        });
        followUpRefreshes.current.set(directoryPath, followUp);
      }
      return followUp;
    }
    if (!refresh && loaded.current.has(directoryPath)) {
      const cachedChildren = listings.current.get(directoryPath);
      if (cachedChildren) prefetchChildDirectories(cachedChildren);
      return Promise.resolve();
    }
    setPending((count) => count + 1);
    if (!refresh) setLoadingDirectories((previous) => new Set(previous).add(directoryPath));
    return startRequest(directoryPath, refresh);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the root directory read on mount and marks the hook inactive so late reads are ignored
  useEffect(() => {
    active.current = true;
    const uncachedInitial = (initialDirectories ?? []).filter(
      (dir) => dir !== "" && !listings.current.has(dir) && !requests.current.has(dir),
    );
    if (uncachedInitial.length > 0) {
      const batchPaths = hasSeededRoot ? uncachedInitial : ["", ...uncachedInitial];
      void fetchFalqWorkspaceEntriesBatch({ environmentId, cwd, paths: batchPaths }).then(
        (batch) => {
          if (!active.current || batch === null || batch.directories.length === 0) return;
          const next = new Map(listings.current);
          let changed = false;
          for (const dir of batch.directories) {
            const dirPath = dir.path;
            const children: ProjectEntry[] = dir.entries
              .filter(
                (entry) =>
                  entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === dirPath,
              )
              .map((entry) => ({
                path: entry.path,
                kind: entry.kind === "dir" ? "directory" : "file",
                ...(entry.ignored !== undefined ? { ignored: entry.ignored } : {}),
              }));
            if (!next.has(dirPath)) {
              next.set(dirPath, children);
              requested.current.add(dirPath);
              changed = true;
            }
          }
          if (changed) {
            listings.current = next;
            setDirectories(next);
          }
        },
      );
    }
    if (!requests.current.has("") && !loaded.current.has("")) {
      if (hasSeededRoot) setPending((count) => count + 1);
      void startRequest("", hasSeededRoot);
    }
    return () => {
      active.current = false;
    };
  }, [cwd, environmentId, hasSeededRoot, initialDirectories, startRequest]);

  // A folder read fails at once while its environment is unreachable; read it again once a new
  // session is up rather than leaving the error until someone retries by hand.
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    for (const path of errors.keys()) void load(path);
  });

  const entries: ProjectEntry[] = [];
  const visit = (path: string) => {
    for (const entry of directories.get(path) ?? []) {
      entries.push(entry);
      if (entry.kind === "directory") visit(entry.path);
    }
  };
  visit("");

  const reachableDirectories = new Set([
    "",
    ...entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
  ]);

  // Reads the root and every failed folder with its ancestors, so Retry reaches collapsed folders.
  // Every other listed folder waits for `revalidate`, so a refresh costs what is on screen.
  const refresh = () => {
    if (!active.current) return;
    prefetchedDirs.current.clear();
    for (const path of requested.current) if (path !== "") stale.current.add(path);
    void load("", true);
    for (const path of errors.keys()) revalidate(path);
  };

  /** Reads again the stale listings that put a row on screen: `directoryPath` and its ancestors. */
  const revalidate = (directoryPath: string) => {
    if (!active.current) return;
    for (
      let end = directoryPath.length;
      end > 0 && stale.current.size > 0;
      end = directoryPath.lastIndexOf("/", end - 1)
    ) {
      const path = directoryPath.slice(0, end);
      if (stale.current.delete(path)) void load(path, true);
    }
  };

  return {
    entries,
    load,
    refresh,
    revalidate,
    isPending: pending > 0,
    loadingDirectories,
    ready: directories.has(""),
    error: [...errors].find(([path]) => reachableDirectories.has(path))?.[1] ?? null,
  };
}
