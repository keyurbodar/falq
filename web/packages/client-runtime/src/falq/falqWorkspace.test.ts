import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  TerminalAttachStreamEvent,
  TerminalMetadataStreamEvent,
} from "@t3tools/contracts/terminal";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { FalqTestServer, type SeenRequest, threadRow } from "./falqTestServer.ts";
import { connect, driverLayer, eventually } from "./falqTestSession.ts";

type Client = Effect.Success<typeof connect>["session"]["client"];

const withClient = <A, E>(
  server: FalqTestServer,
  test: (client: Client) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    return yield* test((yield* connect).session.client);
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));

const asked = (server: FalqTestServer, route: string) =>
  server
    .requested(route)
    .map(({ url, body }) =>
      route.startsWith("GET")
        ? Object.fromEntries(new URL(url, "http://falq.test").searchParams)
        : body,
    );

const WORKTREES = {
  ok: true,
  worktrees: [
    { path: "/repo", head: "a", branch: "main" },
    { path: "/repo.worktrees/x", head: "b", branch: "x" },
    { path: "/far/away", head: "c", branch: "y" },
  ],
};

describe("a project's files", () => {
  const files = () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/git/worktrees", ({ body }) =>
      (body as { dir: string }).dir === "/nowhere" ? { ok: false, error: "no repo" } : WORKTREES,
    );
    server.on("GET /api/v1/workspace/entries", () => ({
      entries: [
        { name: "web", path: "web", kind: "dir" },
        { name: "a.ts", path: "web/a.ts", kind: "file" },
      ],
      truncated: true,
    }));
    server.on("GET /api/v1/workspace/search", () => ({ results: [{ path: "web/a.ts" }] }));
    server.on("GET /api/v1/workspace/grep", () => ({
      matches: [{ path: "web/a.ts", line: 2, column: 1, snippet: "Tab tab" }],
      truncated: true,
    }));
    server.on("GET /api/v1/workspace/file", () => ({
      ok: true,
      path: "web/a.ts",
      content: "x",
      size_bytes: 1,
    }));
    server.on("GET /api/v1/workspace/raw", () => new Response("x", { status: 206 }));
    server.on("PUT /api/v1/workspace/file", () => ({ ok: true }));
    return server;
  };
  const contents = {
    query: "tab",
    limit: 10,
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  };

  it.live("are read and written through the project that holds the folder", () => {
    const server = files();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const cwd = "/repo/web";
        expect(yield* client[WS_METHODS.projectsSearchContents]({ cwd, ...contents })).toEqual({
          truncated: true,
          matches: [
            {
              path: "a.ts",
              lineNumber: 2,
              lineContent: "Tab tab",
              matchRanges: [
                { start: 0, end: 3 },
                { start: 4, end: 7 },
              ],
            },
          ],
        });
        const relativePath = "a.ts";
        expect(yield* client[WS_METHODS.projectsReadFile]({ cwd, relativePath })).toMatchObject({
          contents: "x",
          exists: true,
          truncated: false,
        });
        yield* client[WS_METHODS.projectsWriteFile]({ cwd, relativePath, contents: "y" });
        expect(asked(server, "PUT /api/v1/workspace/file")).toEqual([
          { project_id: "p1", path: "web/a.ts", content: "y" },
        ]);
      }),
    );
  });

  for (const cwd of ["/repo.worktrees/x", "/far/away"]) {
    it.live(`are those of the worktree in ${cwd}`, () => {
      const server = files();
      server.threads = [threadRow("t1", { cwd })];
      return withClient(server, (client) =>
        Effect.gen(function* () {
          const relativePath = "web/a.ts";
          const listed = yield* client[WS_METHODS.projectsListEntries]({ cwd });
          expect(listed.truncated).toBe(true);
          yield* client[WS_METHODS.projectsSearchEntries]({ cwd, query: "a", limit: 5 });
          yield* client[WS_METHODS.projectsSearchContents]({ cwd, ...contents });
          yield* client[WS_METHODS.projectsReadFile]({ cwd, relativePath });
          yield* client[WS_METHODS.projectsWriteFile]({ cwd, relativePath, contents: "y" });
          const asset = yield* client[WS_METHODS.assetsCreateUrl]({
            resource: {
              _tag: "workspace-file",
              threadId: ThreadId.make("t1"),
              path: relativePath,
            },
          });
          expect(asset.relativeUrl).toContain(`cwd=${encodeURIComponent(cwd)}`);
          for (const route of [
            "GET /api/v1/workspace/entries",
            "GET /api/v1/workspace/search",
            "GET /api/v1/workspace/grep",
            "GET /api/v1/workspace/file",
            "PUT /api/v1/workspace/file",
            "GET /api/v1/workspace/raw",
          ]) {
            expect(asked(server, route)[0], route).toMatchObject({ project_id: "p1", cwd });
          }
        }),
      );
    });
  }

  it.live("name the folder itself when it belongs to no project", () => {
    const server = files();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        yield* client[WS_METHODS.projectsListEntries]({ cwd: "/nowhere" });
        expect(asked(server, "GET /api/v1/workspace/entries")).toMatchObject([
          { project_id: "folder:/nowhere", cwd: "/nowhere" },
        ]);
      }),
    );
  });

  it.live("are not written over a version the app has not seen", () => {
    const server = files();
    const seen = fileContentRevision("x");
    server.on("PUT /api/v1/workspace/file", ({ body }) => {
      const { if_revisions: revs } = body as { if_revisions?: ReadonlyArray<string> };
      if (revs !== undefined && !revs.includes(seen)) {
        return Response.json({ code: "conflict", message: "Changed on disk" }, { status: 409 });
      }
      return { ok: true };
    });
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const write = (ifRevisions: ReadonlyArray<string>) =>
          client[WS_METHODS.projectsWriteFile]({
            cwd: "/repo",
            relativePath: "web/a.ts",
            contents: "y",
            ifRevisions,
          });
        expect(yield* Effect.flip(write([fileContentRevision("older")]))).toMatchObject({
          failure: "changed_on_disk",
        });
        expect(asked(server, "GET /api/v1/workspace/file")).toEqual([]);
        yield* write([seen]);
        expect(asked(server, "PUT /api/v1/workspace/file")).toMatchObject([
          { if_revisions: [fileContentRevision("older")] },
          { if_revisions: [seen] },
        ]);
      }),
    );
  });

  it.live("over Falq's limit are read as far as the app shows them", () => {
    const server = files();
    server.on("GET /api/v1/workspace/file", () => ({
      ok: false,
      size_bytes: 9_000_000,
      error: "too large",
    }));
    server.on("GET /api/v1/workspace/raw", () => new Response("the start", { status: 206 }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const file = yield* client[WS_METHODS.projectsReadFile]({
          cwd: "/repo",
          relativePath: "big.log",
        });
        expect(file).toMatchObject({
          contents: "the start",
          byteLength: 9_000_000,
          truncated: true,
        });
      }),
    );
  });
});

describe("folders of the server", () => {
  it.live("are listed as their names are typed, from home too", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/fs/browse", ({ url }) => {
      const path = new URL(url, "http://falq.test").searchParams.get("path") ?? "/home/me";
      if (path === "/gone") {
        return Response.json({ code: "not_found", message: "gone" }, { status: 404 });
      }
      const entry = (name: string, kind: string) => ({ name, path: `${path}/${name}`, kind });
      return {
        path,
        entries: [entry("code", "dir"), entry("cat.txt", "file"), entry(".config", "dir")],
      };
    });
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const browse = (partialPath: string, cwd?: string) =>
          client[WS_METHODS.filesystemBrowse]({
            partialPath,
            ...(cwd === undefined ? {} : { cwd }),
          });
        expect(yield* browse("/srv/c")).toEqual({
          parentPath: "/srv",
          entries: [{ name: "code", fullPath: "/srv/code" }],
        });
        expect((yield* browse("~/")).parentPath).toBe("/home/me");
        expect((yield* browse("/srv/.")).entries).toEqual([
          { name: ".config", fullPath: "/srv/.config" },
        ]);
        expect((yield* browse("../", "/repo/web")).parentPath).toBe("/repo");
        expect(yield* Effect.flip(browse("c"))).toMatchObject({
          failure: "current_project_required",
        });
        expect(yield* Effect.flip(browse("/gone/"))).toMatchObject({
          failure: "read_directory_failed",
          pathMissing: true,
        });
      }),
    );
  });
});

const PATCH = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n";
const OTHER = "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1,2 @@\n x\n+z\n";

/** A repository on branch `feat`, two commits ahead of the remote's and with one file changed. */
function repository() {
  const server = new FalqTestServer();
  const state = { branch: "feat", changed: 1, ahead: 2, head: "c3", patch: PATCH };
  const git = (action: string, reply: (body: Record<string, unknown>) => object) =>
    server.on(`POST /api/v1/git/${action}`, ({ body }: SeenRequest) =>
      reply(body as Record<string, unknown>),
    );
  git("status", () => ({
    ok: true,
    summary: {
      repo_root: "/repo",
      branch: state.branch,
      head_oid: state.head,
      changed_files: state.changed,
    },
  }));
  git("upstream", () => ({
    ok: true,
    status: {
      has_primary_remote: true,
      has_upstream: true,
      upstream_ref: "origin/feat",
      ahead: state.ahead,
      behind: 1,
    },
    remote_branches: ["origin/HEAD", "origin/main", "origin/feat", "origin/fix/it"],
  }));
  git("branches", () => ({
    ok: true,
    branches: [
      { name: "feat", current: true },
      { name: "main", current: false },
    ],
  }));
  git("worktrees", () => WORKTREES);
  git("log", () => ({
    ok: true,
    commits: ["c3", "c2", "c1"].map((hash) => ({
      hash,
      subject: `Subject ${hash}`,
      date: "2026-01-01T00:00:00+00:00",
    })),
  }));
  git("diff", ({ base_ref, commit_sha }) => ({
    ok: true,
    patch: base_ref === undefined && commit_sha === undefined ? state.patch : PATCH + OTHER,
  }));
  git("file-at-ref", ({ git_ref, path }) => ({ ok: true, content: `${path} at ${git_ref}\n` }));
  for (const action of [
    "init",
    "checkout",
    "branch/create",
    "worktree/create",
    "worktree/remove",
    "pull",
  ]) {
    git(action, () => ({ ok: true }));
  }
  return { server, state };
}

describe("git status", () => {
  it.live("tells how the branch and its remote compare", () => {
    const { server } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        expect(yield* client[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo" })).toMatchObject({
          isRepo: true,
          refName: "feat",
          hasPrimaryRemote: true,
          hasWorkingTreeChanges: true,
          workingTree: { files: [{ path: "a", insertions: 1, deletions: 1 }] },
          hasUpstream: true,
          aheadCount: 2,
          behindCount: 1,
        });
      }),
    );
  });

  it.live("claims no remote when Falq names none", () => {
    const { server } = repository();
    server.on("POST /api/v1/git/upstream", () => ({ ok: true, status: null }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        expect(yield* client[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo" })).toMatchObject({
          hasPrimaryRemote: false,
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
        });
        server.on("POST /api/v1/git/status", () => ({ ok: false, error: "not a repository" }));
        expect(yield* client[WS_METHODS.vcsRefreshStatus]({ cwd: "/tmp" })).toMatchObject({
          isRepo: false,
        });
      }),
    );
  });

  it.live("follows Falq's file and git events, and only those of its folder", () => {
    const { server, state } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const events: Array<VcsStatusStreamEvent> = [];
        yield* client[WS_METHODS.subscribeVcsStatus]({ cwd: "/repo/web" }).pipe(
          Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
          Effect.forkChild,
        );
        yield* eventually(() => expect(events).toHaveLength(1));
        expect(events[0]).toMatchObject({
          _tag: "snapshot",
          local: { refName: "feat" },
          remote: { aheadCount: 2 },
        });

        const reads = () => server.requested("POST /api/v1/git/status").length;
        const before = reads();
        server.publish("app:events", "workspace_changed", { workspace_id: "p2", path: "/other/a" });
        server.publish("app:events", "vcs_status_changed", { project_id: "p2", cwd: "/other" });
        yield* Effect.sleep("400 millis");
        expect(reads()).toBe(before);

        // A burst of changes is read once.
        state.patch = PATCH + OTHER;
        state.changed = 2;
        for (const name of ["a", "b"]) {
          server.publish("app:events", "workspace_changed", {
            workspace_id: "p1",
            path: `/repo/${name}`,
            kind: "modify",
          });
        }
        yield* eventually(() => expect(events).toHaveLength(2));
        expect(events[1]).toMatchObject({
          _tag: "localUpdated",
          local: { workingTree: { files: [{ path: "a" }, { path: "b" }] } },
        });
        expect(reads()).toBe(before + 1);

        state.head = "c4";
        state.ahead = 3;
        server.publish("app:events", "vcs_status_changed", { project_id: "p1", cwd: "/repo" });
        yield* eventually(() => expect(events).toHaveLength(4));
        expect(events.slice(2)).toMatchObject([
          { _tag: "localUpdated", local: { headSha: "c4" } },
          { _tag: "remoteUpdated", remote: { aheadCount: 3 } },
        ]);
      }),
    );
  });
});

describe("branches and worktrees", () => {
  it.live("list local and remote ones, each once", () => {
    const { server } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const list = (input: object = {}) =>
          client[WS_METHODS.vcsListRefs]({ cwd: "/repo", ...input }).pipe(
            Effect.map(({ refs, ...rest }) => ({ ...rest, names: refs.map(({ name }) => name) })),
          );
        expect(yield* list()).toEqual({
          isAtRepositoryRoot: true,
          isRepo: true,
          hasPrimaryRemote: true,
          names: ["feat", "main", "origin/fix/it"],
          nextCursor: null,
          totalCount: 3,
        });
        expect((yield* list({ refKind: "remote" })).names).toEqual([
          "origin/main",
          "origin/feat",
          "origin/fix/it",
        ]);
        expect(yield* list({ limit: 2 })).toMatchObject({ names: ["feat", "main"], nextCursor: 2 });
        expect(yield* list({ limit: 2, cursor: 2 })).toMatchObject({
          names: ["origin/fix/it"],
          nextCursor: null,
        });
      }),
    );
  });

  it.live("are made, checked out and removed", () => {
    const { server } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const cwd = "/repo";
        yield* client[WS_METHODS.vcsInit]({ cwd: "/new" });
        yield* client[WS_METHODS.vcsCreateRef]({ cwd, refName: "next", switchRef: true });
        yield* client[WS_METHODS.vcsSwitchRef]({ cwd, refName: "main" });
        const tracked = yield* client[WS_METHODS.vcsSwitchRef]({ cwd, refName: "origin/fix/it" });
        expect(tracked).toEqual({ refName: "fix/it" });
        const made = yield* client[WS_METHODS.vcsCreateWorktree]({
          cwd,
          refName: "main",
          newRefName: "task",
          baseRefName: "origin/main",
          path: null,
        });
        expect(made).toEqual({ worktree: { path: "/repo.worktrees/task", refName: "task" } });
        const taken = yield* Effect.flip(
          client[WS_METHODS.vcsCreateWorktree]({
            cwd,
            refName: "main",
            newRefName: "feat",
            path: null,
          }),
        );
        expect(taken).toMatchObject({ message: "A branch named 'feat' already exists." });
        yield* client[WS_METHODS.vcsRemoveWorktree]({ cwd, path: "/far/away", force: true });

        expect(asked(server, "POST /api/v1/git/init")).toEqual([{ dir: "/new" }]);
        expect(asked(server, "POST /api/v1/git/branch/create")).toEqual([
          { dir: cwd, branch: "next", switch_to: true },
          { dir: cwd, branch: "fix/it", base_ref: "origin/fix/it", switch_to: true },
        ]);
        expect(asked(server, "POST /api/v1/git/checkout")).toMatchObject([{ branch: "main" }]);
        expect(asked(server, "POST /api/v1/git/worktree/create")).toEqual([
          { repo_dir: cwd, path: "/repo.worktrees/task", branch: "task", base_ref: "origin/main" },
        ]);
        expect(asked(server, "POST /api/v1/git/worktree/remove")).toMatchObject([
          { repo_dir: cwd, path: "/far/away", force: true },
        ]);
      }),
    );
  });
});

describe("reviewing changes", () => {
  it.live("shows what is not committed and what the branch added, each on its own", () => {
    const { server } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const { sources } = yield* client[WS_METHODS.reviewGetDiffPreview]({ cwd: "/repo" });
        expect(
          sources.map(({ kind, baseRef, files }) => [
            kind,
            baseRef,
            files?.map(({ path }) => path),
          ]),
        ).toEqual([
          ["working-tree", "HEAD", ["a"]],
          ["branch-range", "origin/main", ["a", "b"]],
        ]);
        expect(asked(server, "POST /api/v1/git/diff")).toEqual([
          { dir: "/repo" },
          { dir: "/repo", base_ref: "origin/main" },
        ]);
      }),
    );
  });

  it.live("shows one commit, or one file", () => {
    const { server } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const preview = client[WS_METHODS.reviewGetDiffPreview];
        const commit = yield* preview({ cwd: "/repo", commitSha: "c2" });
        expect(commit.sources).toMatchObject([
          { kind: "commit", headRef: "c2", commitSubject: "Subject c2" },
        ]);
        const file = yield* preview({
          cwd: "/repo",
          sourceKind: "branch-range",
          baseRef: "main",
          file: { path: "b", sourceKind: "branch-range" } as never,
        });
        expect(file.sources).toMatchObject([
          { kind: "branch-range", baseRef: "main", diff: OTHER, files: [{ path: "b" }] },
        ]);
      }),
    );
  });

  it.live("lists the commits the upstream lacks, and says when it cannot count them", () => {
    const { server } = repository();
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const list = client[WS_METHODS.reviewGetBranchCommits];
        const own = yield* list({ cwd: "/repo", baseRef: "origin/feat" });
        expect(own).toMatchObject({ commits: [{ sha: "c3" }, { sha: "c2" }], truncated: false });
        const other = yield* list({ cwd: "/repo", baseRef: "main" });
        expect(other).toMatchObject({ truncated: true });
        expect(other.commits).toHaveLength(3);
      }),
    );
  });

  it.live("bounds feature-branch commits against baseRef without an upstream tracking branch", () => {
    const { server } = repository();
    server.on("POST /api/v1/git/upstream", () => ({
      ok: true,
      status: { has_primary_remote: true, has_upstream: false, upstream_ref: "", ahead: 0, behind: 0 },
      remote_branches: ["origin/main"],
    }));
    server.on("POST /api/v1/git/worktrees", () => ({
      ok: true,
      worktrees: [
        { path: "/repo", head: "babe1234", branch: "main" },
        { path: "/repo.worktrees/feat", head: "feed2222", branch: "feat" },
      ],
    }));
    const manyCommits = [
      { hash: "feed2222", subject: "feat 2", date: "2026-01-03T00:00:00Z" },
      { hash: "feed1111", subject: "feat 1", date: "2026-01-02T00:00:00Z" },
      { hash: "babe1234", subject: "main tip", date: "2026-01-01T00:00:00Z" },
      ...Array.from({ length: 50 }, (_, i) => ({
        hash: `01d0${String(i).padStart(4, "0")}`,
        subject: `old ${i}`,
        date: "2025-12-01T00:00:00Z",
      })),
    ];
    server.on("POST /api/v1/git/log", () => ({ ok: true, commits: manyCommits }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const list = client[WS_METHODS.reviewGetBranchCommits];
        const byBranch = yield* list({ cwd: "/repo.worktrees/feat", baseRef: "main" });
        expect(byBranch).toMatchObject({
          commits: [{ sha: "feed2222" }, { sha: "feed1111" }],
          truncated: false,
        });
        const bySha = yield* list({ cwd: "/repo.worktrees/feat", baseRef: "babe1234" });
        expect(bySha).toMatchObject({
          commits: [{ sha: "feed2222" }, { sha: "feed1111" }],
          truncated: false,
        });
        // Unresolvable baseRef with non-empty diff caps fallback instead of dumping 50+ commits.
        const capped = yield* list({ cwd: "/repo.worktrees/feat", baseRef: "origin/main" });
        expect(capped.truncated).toBe(true);
        expect(capped.commits).toHaveLength(20);
      }),
    );
  });

  it.live("invalidates checkouts cache on worktree mutations", () => {
    const { server } = repository();
    server.on("GET /api/v1/workspace/entries", () => ({ entries: [], truncated: false }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const cwd = "/repo.worktrees/x";
        yield* client[WS_METHODS.projectsListEntries]({ cwd });
        const afterFirst = server.requested("POST /api/v1/git/worktrees").length;
        // Cached on second call.
        yield* client[WS_METHODS.projectsListEntries]({ cwd });
        expect(server.requested("POST /api/v1/git/worktrees")).toHaveLength(afterFirst);
        // Removing a worktree invalidates the checkouts cache.
        yield* client[WS_METHODS.vcsRemoveWorktree]({ cwd: "/repo", path: cwd, force: true });
        yield* client[WS_METHODS.projectsListEntries]({ cwd });
        expect(server.requested("POST /api/v1/git/worktrees")).toHaveLength(afterFirst + 1);
      }),
    );
  });

  it.live("gives both versions of a file", () => {
    const { server } = repository();
    server.on("GET /api/v1/workspace/file", () => ({ ok: true, content: "y\n", size_bytes: 2 }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const read = client[WS_METHODS.reviewGetDiffFileContents];
        const file = { cwd: "/repo", changeType: "change", oldPath: "a", newPath: "a" } as const;
        expect(
          yield* read({ ...file, sourceKind: "working-tree", baseRef: "HEAD", headRef: null }),
        ).toEqual({ oldContents: "a at HEAD\n", newContents: "y\n" });
        server.on("POST /api/v1/git/file-at-ref", () => ({ ok: true, content: "y\n" }));
        expect(
          yield* read({ ...file, sourceKind: "branch-range", baseRef: "main", headRef: "HEAD" }),
        ).toEqual({ oldContents: "x\n", newContents: "y\n" });
        server.on("POST /api/v1/git/file-at-ref", () => ({ ok: false, error: "no text file" }));
        const missing = yield* Effect.flip(
          read({ ...file, sourceKind: "branch-range", baseRef: "main", headRef: "HEAD" }),
        );
        expect(missing).toMatchObject({ message: "no text file" });
      }),
    );
  });
});

describe("terminals", () => {
  const key = { threadId: "t1", terminalId: "term-1" };

  it.live("are cleared for whoever attaches next, on the server too", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/terminals/t1--term-1/clear", () => ({ ok: true }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const events: Array<TerminalAttachStreamEvent> = [];
        yield* client[WS_METHODS.terminalAttach]({ ...key, cwd: "/repo", rows: 24, cols: 80 }).pipe(
          Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
          Effect.forkChild,
        );
        yield* eventually(() => expect(events).toHaveLength(1));
        server.sockets[1]!.receive(new TextEncoder().encode("a.ts").buffer);
        yield* client[WS_METHODS.terminalClear](key);
        yield* eventually(() => expect(events.at(-1)).toMatchObject({ type: "cleared" }));
        expect(server.requested("POST /api/v1/terminals/t1--term-1/clear")).toHaveLength(1);
        // One that already ended has nothing to clear.
        server.on("POST /api/v1/terminals/t1--term-1/clear", () => ({
          ok: false,
          error: "terminal not found",
        }));
        yield* client[WS_METHODS.terminalClear](key);
      }),
    );
  });

  it.live("appear when another client opens one", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/terminals", () => ({ terminals: [] }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const events: Array<TerminalMetadataStreamEvent> = [];
        yield* client[WS_METHODS.subscribeTerminalMetadata]({}).pipe(
          Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
          Effect.forkChild,
        );
        yield* eventually(() => expect(events).toHaveLength(1));
        const terminal_id = "t1--term-2";
        server.publish("app:events", "terminal_updated", {
          terminal_id,
          kind: "opened",
          cwd: "/r",
        });
        yield* eventually(() =>
          expect(events.at(-1)).toMatchObject({
            type: "upsert",
            terminal: { threadId: "t1", terminalId: "term-2" },
          }),
        );
        server.publish("app:events", "terminal_updated", { terminal_id, kind: "closed" });
        yield* eventually(() => expect(events.at(-1)).toMatchObject({ type: "remove" }));
      }),
    );
  });
});

describe("searching threads", () => {
  it.live("finds titles alone, or where in a thread the words were said", () => {
    const server = new FalqTestServer();
    server.threads = [
      threadRow("t1", { title: "Fix the parser" }),
      threadRow("t2", { title: "Other", brief: "about a parser" }),
    ];
    server.on("POST /api/v1/threads/search", () => ({ threads: server.threads }));
    server.on("GET /api/v1/threads/t2", () => ({
      found: true,
      thread: server.threads[1],
      events: [
        { id: "1", author: "user", text: "hello", created_at: 1_000 },
        { id: "2", author: "assistant", text: "The  parser\nfails", created_at: 2_000 },
      ],
    }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const search = client[ORCHESTRATION_V2_WS_METHODS.searchThreads];
        const titles = yield* search({ query: "parser", titlesOnly: true });
        expect(titles).toMatchObject({ matches: [], threads: [{ id: "t1" }] });
        const { matches } = yield* search({ query: "parser" });
        expect(matches).toMatchObject([
          { threadId: "t1", source: "user", snippet: "Fix the parser", messageCreatedAt: null },
          {
            threadId: "t2",
            source: "assistant",
            snippet: "The parser fails",
            messageCreatedAt: "1970-01-01T00:00:02.000Z",
          },
        ]);
      }),
    );
  });
});

describe("the ACP registry", () => {
  it.live("is searched, and its agents installed", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/acp-registry", () => ({
      agents: [
        { id: "gemini", name: "Gemini CLI", version: "1.0", distribution: "npx" },
        { id: "other", name: "Other", distribution: "binary" },
      ],
    }));
    server.on("POST /api/v1/acp-registry/install", () => ({ ok: true }));
    return withClient(server, (client) =>
      Effect.gen(function* () {
        const { agents } = yield* client[WS_METHODS.serverSearchAcpRegistry]({
          query: "gem",
          limit: 5,
        });
        expect(agents).toMatchObject([{ id: "gemini", website: null, integrity: "registry" }]);
        const prepared = yield* client[WS_METHODS.serverPrepareAcpRegistryAgent]({
          agentId: "gemini",
        } as never);
        expect(prepared).toMatchObject({ agentId: "gemini", version: "1.0", prepared: true });
        expect(asked(server, "POST /api/v1/acp-registry/install")).toEqual([{ id: "gemini" }]);
      }),
    );
  });
});
