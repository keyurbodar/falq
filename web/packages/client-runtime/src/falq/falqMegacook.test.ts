import { describe, expect, it } from "@effect/vitest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type FalqPreloadRegistry,
  FalqRequestCoalescer,
  hashFalqToken,
  makeFalqClient,
} from "./client.ts";
import { FalqTestServer, projectRow, threadRow } from "./falqTestServer.ts";
import { connect, driverLayer, eventually, followShell } from "./falqTestSession.ts";
import { FALQ_AUTH, falqDescriptor } from "./mapping.ts";
import { FalqStore } from "./store.ts";
import { decodeFalqEvent, FalqBootstrap } from "./wire.ts";

describe("Wave 14 Megacook client-runtime", () => {
  it("sets FALQ_AUTH.sessionCookieName to falq_session", () => {
    expect(FALQ_AUTH.sessionCookieName).toBe("falq_session");
  });

  describe("FalqRequestCoalescer", () => {
    it.live("deduplicates concurrent git/status, threadFamily, and workspace/metadata calls", () => {
      const server = new FalqTestServer();
      server.on("POST /api/v1/git/status", () => ({
        ok: true,
        cwd: "/repo",
        branch: "main",
        summary: { repo_root: "/repo", branch: "main", head_oid: "abc", changed_files: 0 },
      }));
      server.on("GET /api/v1/projects/p1/workspace/metadata", () => ({
        ok: true,
        path: "README.md",
        exists: true,
        is_file: true,
        is_dir: false,
        size_bytes: 42,
        mtime_ms: 1000,
      }));
      const coalescer = new FalqRequestCoalescer();
      const clientA = makeFalqClient({
        httpBaseUrl: "https://falq.test/",
        fetch: server.fetch,
        coalescer,
      });
      const clientB = makeFalqClient({
        httpBaseUrl: "https://falq.test/",
        fetch: server.fetch,
        coalescer,
      });

      return Effect.gen(function* () {
        const [s1, s2] = yield* Effect.all(
          [clientA.gitStatus("/repo"), clientB.gitStatus("/repo")],
          { concurrency: "unbounded" },
        );
        expect(s1.branch).toBe("main");
        expect(s2.branch).toBe("main");
        expect(server.requested("POST /api/v1/git/status")).toHaveLength(1);

        // Second call within TTL is served from cache.
        const s3 = yield* clientA.gitStatus("/repo");
        expect(s3.branch).toBe("main");
        expect(server.requested("POST /api/v1/git/status")).toHaveLength(1);

        // Concurrent threadFamily calls coalesce and stay cached for 3s.
        yield* Effect.all([clientA.threadFamily("t1"), clientB.threadFamily("t1")], {
          concurrency: "unbounded",
        });
        yield* clientA.threadFamily("t1");
        expect(server.requested("GET /api/v1/threads/t1/family")).toHaveLength(1);

        // Concurrent workspace/metadata calls coalesce and stay cached for 5s.
        yield* Effect.all(
          [
            clientA.pathMetadata("p1", { path: "README.md" }),
            clientB.pathMetadata("p1", { path: "README.md" }),
          ],
          { concurrency: "unbounded" },
        );
        yield* clientA.pathMetadata("p1", { path: "README.md" });
        expect(server.requested("GET /api/v1/projects/p1/workspace/metadata")).toHaveLength(1);
      });
    });

    it.live("adopts window.__falqPreload without issuing a duplicate HTTP request", () => {
      const server = new FalqTestServer();
      const token = "secret-token";
      const expectedHash = hashFalqToken(token);
      let consumedPath: string | null = null;
      const preloadedBootstrap = {
        epoch: "epoch-preload",
        server_time_ms: 9_000,
        sequence: 7,
        projects: [projectRow("p1")],
        threads: [threadRow("t1")],
      };
      const prev = (globalThis as { __falqPreload?: FalqPreloadRegistry }).__falqPreload;
      (globalThis as { __falqPreload?: FalqPreloadRegistry }).__falqPreload = {
        tokenHash: expectedHash,
        consume: (pathWithQuery, tokenHash) => {
          if (tokenHash !== expectedHash || pathWithQuery !== "/api/v1/bootstrap") return null;
          if (consumedPath !== null) return null;
          consumedPath = pathWithQuery;
          return {
            startedAtMs: Date.now(),
            promise: Promise.resolve({ status: 200, ok: true, json: preloadedBootstrap }),
          };
        },
      };

      const coalescer = new FalqRequestCoalescer();
      const client = makeFalqClient({
        httpBaseUrl: "https://falq.test/",
        token,
        fetch: server.fetch,
        coalescer,
      });

      return Effect.gen(function* () {
        const reply = yield* client.bootstrap;
        expect(reply.epoch).toBe("epoch-preload");
        expect(consumedPath).toBe("/api/v1/bootstrap");
        expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (prev === undefined) {
              delete (globalThis as { __falqPreload?: FalqPreloadRegistry }).__falqPreload;
            } else {
              (globalThis as { __falqPreload?: FalqPreloadRegistry }).__falqPreload = prev;
            }
          }),
        ),
      );
    });

    it.live("invalidates cached reads on mutating HTTP calls and WS events in FalqStore", () => {
      const server = new FalqTestServer();
      let branch = "main";
      server.on("POST /api/v1/git/status", () => ({
        ok: true,
        cwd: "/repo",
        branch,
        summary: { repo_root: "/repo", branch, head_oid: "abc", changed_files: 0 },
      }));
      server.on("POST /api/v1/git/checkout", () => {
        branch = "feat-a";
        return { ok: true };
      });
      const coalescer = new FalqRequestCoalescer();
      const client = makeFalqClient({
        httpBaseUrl: "https://falq.test/",
        fetch: server.fetch,
        coalescer,
      });
      const store = new FalqStore(
        falqDescriptor("https://falq.test/", { status: "ok", engine: "blood", version: "2.0.0" }),
      );
      store.setCoalescer(coalescer);

      return Effect.gen(function* () {
        expect((yield* client.gitStatus("/repo")).branch).toBe("main");
        expect(server.requested("POST /api/v1/git/status")).toHaveLength(1);

        // Mutating POST /api/v1/git/checkout invalidates /api/v1/git/.
        yield* client.gitCheckout("/repo", "feat-a");
        expect((yield* client.gitStatus("/repo")).branch).toBe("feat-a");
        expect(server.requested("POST /api/v1/git/status")).toHaveLength(2);

        // WS vcs_status_changed invalidates /api/v1/git/.
        branch = "feat-b";
        const event = decodeFalqEvent("vcs_status_changed", { cwd: "/repo", branch: "feat-b" });
        expect(event).not.toBeNull();
        store.applyEvent(event!, { epoch: "e1", offset: 1 });
        expect((yield* client.gitStatus("/repo")).branch).toBe("feat-b");
        expect(server.requested("POST /api/v1/git/status")).toHaveLength(3);
      });
    });

    it.live("supports pathMetadataBatch with fallback to pathMetadata on 404", () => {
      const server = new FalqTestServer();
      server.on("GET /api/v1/projects/p1/workspace/metadata", ({ url }) => {
        const path = new URL(url, "http://falq.test").searchParams.get("path") ?? "";
        return { ok: true, path, exists: true, is_file: true, is_dir: false, size_bytes: 10 };
      });
      const client = makeFalqClient({
        httpBaseUrl: "https://falq.test/",
        fetch: server.fetch,
        coalescer: new FalqRequestCoalescer(),
      });

      return Effect.gen(function* () {
        const fallback = yield* client.pathMetadataBatch("p1", {
          paths: ["README.md", "hello.py"],
        });
        expect(fallback.items.map((item) => item.path)).toEqual(["README.md", "hello.py"]);
        expect(server.requested("POST /api/v1/projects/p1/workspace/metadata/batch")).toHaveLength(
          1,
        );
        expect(server.requested("GET /api/v1/projects/p1/workspace/metadata")).toHaveLength(2);

        // Now with native batch endpoint supported.
        server.on("POST /api/v1/projects/p1/workspace/metadata/batch", () => ({
          ok: true,
          items: [
            { ok: true, path: "a.ts", exists: true, is_file: true, is_dir: false, size_bytes: 5 },
          ],
        }));
        const batched = yield* client.pathMetadataBatch("p1", { paths: ["a.ts"] });
        expect(batched.items).toHaveLength(1);
        expect(batched.items[0]?.path).toBe("a.ts");
      });
    });
  });

  describe("Frame-1 bootstrap decoding, zero-404 t3.json, and unified extension events", () => {
    it.live("populates branch_prs, project_t3_json (0 HTTP 404s), and bootstrap.extensions", () => {
      const server = new FalqTestServer();
      server.projects = [
        projectRow("p1", {
          cwd: "/repo",
          repository_identity: {
            canonical_key: "github.com/owner/repo",
            provider: "github",
            host: "github.com",
            owner: "owner",
            name: "repo",
            web_url: "https://github.com/owner/repo",
          },
        }),
        projectRow("p2", { cwd: "/other" }),
      ];
      server.threads = [threadRow("t1", { cwd: "/repo" })];
      const extListing = {
        epoch: 3,
        token_pins: { "sidebar-notes": "abc" },
        keybindings: {},
        extensions: [{ id: "notes", hash: "h1", has_css: true, enabled: true }],
      };
      server.on("GET /api/v1/bootstrap", () => ({
        epoch: server.epoch,
        server_time_ms: 5_000,
        sequence: 1,
        hostname: "dev-box",
        os: "linux",
        version: "2.1.0",
        projects: server.projects,
        threads: server.threads,
        thread_branches: { "/repo": "feat-pr" },
        branch_prs: {
          "/repo": {
            number: 42,
            title: "Megacook PR",
            url: "https://github.com/owner/repo/pull/42",
            base_ref: "main",
            head_ref: "feat-pr",
            state: "open",
            is_draft: false,
            updated_at: "2026-12-25T12:00:00Z",
          },
        },
        project_t3_json: {
          p1: '{"scripts":[]}',
        },
        extensions: extListing,
        harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      }));

      return Effect.gen(function* () {
        const { session } = yield* connect;
        const shell = yield* followShell(session);
        yield* eventually(() => expect(shell.status("t1")).toBe("idle"));

        // Frame 1 branch PR is already populated on the thread shell without git/status!
        const firstSnapshot = shell.items.find((item) => item.kind === "snapshot");
        expect(firstSnapshot?.kind).toBe("snapshot");
        const t1 =
          firstSnapshot?.kind === "snapshot"
            ? firstSnapshot.snapshot.threads.find((row) => row.id === "t1")
            : undefined;
        expect(t1?.branch).toBe("feat-pr");
        expect(t1?.branchPullRequest).toMatchObject({
          number: 42,
          repository: "owner/repo",
          url: "https://github.com/owner/repo/pull/42",
        });

        // subscribeVcsBranch seeds immediately from store.branchFor with 0 git/status calls!
        const firstBranch = yield* session.client[WS_METHODS.subscribeVcsBranch]({
          cwd: "/repo",
        }).pipe(Stream.runHead);
        expect(firstBranch._tag === "Some" ? firstBranch.value : null).toEqual({
          refName: "feat-pr",
          isRepo: true,
        });
        expect(server.requested("POST /api/v1/git/status")).toHaveLength(0);

        // Present t3.json resolves from bootstrap with 0 HTTP calls.
        const present = yield* session.client[WS_METHODS.projectsReadFile]({
          cwd: "/repo",
          relativePath: "t3.json",
          allowMissing: true,
        });
        expect(present).toMatchObject({ exists: true, contents: '{"scripts":[]}' });

        // Missing t3.json on p2 resolves { exists: false } with 0 HTTP 404s!
        const missing = yield* session.client[WS_METHODS.projectsReadFile]({
          cwd: "/other",
          relativePath: "t3.json",
          allowMissing: true,
        });
        expect(missing).toMatchObject({ exists: false, contents: "" });
        expect(server.requested("GET /api/v1/workspace/file")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
    });

    it("delivers bootstrap.extensions, live extension WS events, and hot-snapshot hydration", () => {
      const store = new FalqStore(
        falqDescriptor("https://falq.test/", { status: "ok", engine: "blood", version: "2.0.0" }),
      );
      store.httpBaseUrl = "https://falq.test/";

      const extSnapshots: Array<unknown> = [];
      const extEvents: Array<string> = [];
      const stopBoot = store.listenBootstrapExtensions((ext) => extSnapshots.push(ext));
      const stopEvents = store.listenExtensionEvents((ev) => extEvents.push(ev.event));

      const bootstrap = Schema.decodeUnknownSync(FalqBootstrap)({
        epoch: "epoch-hot",
        sequence: 10,
        projects: [projectRow("p1")],
        threads: [threadRow("t1")],
        extensions: { epoch: 1, extensions: [{ id: "notes" }] },
      });

      // Hydrating from hot snapshot populates state while keeping epoch="" so live bootstrap still runs.
      store.hydrateFromBootstrap(bootstrap);
      expect(store.epoch).toBe("");
      expect(store.threads()).toHaveLength(1);
      expect(extSnapshots).toEqual([{ epoch: 1, extensions: [{ id: "notes" }] }]);

      // Live extension WS events flow through the unified FalqStore parser.
      const reloaded = decodeFalqEvent("extensions_reloaded", { epoch: 2, reason: "watch" });
      const marks = decodeFalqEvent("marks_updated", { ext_id: "notes", kind: "thread", entity: "t1" });
      const kv = decodeFalqEvent("ext_kv_updated", { ext_id: "notes", key: "k1", deleted: false });
      expect(reloaded).not.toBeNull();
      expect(marks).not.toBeNull();
      expect(kv).not.toBeNull();

      store.applyEvent(reloaded!, { epoch: "epoch-hot", offset: 11 });
      store.applyEvent(marks!, { epoch: "epoch-hot", offset: 12 });
      store.applyEvent(kv!, { epoch: "epoch-hot", offset: 13 });
      expect(extEvents).toEqual(["extensions_reloaded", "marks_updated", "ext_kv_updated"]);

      const exported = store.exportHotSnapshot();
      expect(exported.v).toBe(1);
      expect(exported.projects).toHaveLength(1);
      expect(exported.threads).toHaveLength(1);
      expect(exported.extensions).toEqual({ epoch: 1, extensions: [{ id: "notes" }] });

      stopBoot();
      stopEvents();
    });
  });
});
