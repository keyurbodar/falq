/** What the app relies on from T3's own server and Falq has to give in its own way. */
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { GitActionProgressEvent } from "@t3tools/contracts/git";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadProjection,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  TerminalAttachStreamEvent,
  TerminalMetadataStreamEvent,
} from "@t3tools/contracts/terminal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { RpcSession } from "../rpc/session.ts";
import { falqVcsStatusFromRich } from "./git.ts";
import { falqThreadPrLink } from "./mapping.ts";
import { parseFalqGitStatus, parseFalqThreadPrLink } from "./wire.ts";
import {
  FalqTestServer,
  projectRow,
  type SeenRequest,
  threadRow,
  turnEnd,
  turnItem,
} from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  eventually,
  followShell,
  followThread,
  message,
  T1,
} from "./falqTestSession.ts";
import {
  falqDescriptor,
  falqEnvironmentId,
  falqLegacyEnvironmentId,
  falqThreadShell,
} from "./mapping.ts";
import { falqTagsJson } from "./organize.ts";
import { type FalqSettingsStorage, readFalqSettings } from "./settings.ts";
import { FalqStore } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import { FalqThreadModel } from "./thread.ts";
import {
  decodeFalqEvent,
  parseFalqBootstrap,
  parseFalqHealth,
  type FalqLineage,
  parseFalqLineage,
  parseFalqProject,
  parseFalqTerminal,
  parseFalqThread,
  parseFalqTurnItem,
} from "./wire.ts";

const TURN = "turn:t1:m1";
const NOW = 9_000;

const thread = (id: string, fields: object = {}) =>
  parseFalqThread(threadRow(id, fields));
const project = (id: string, fields: object = {}) =>
  parseFalqProject(projectRow(id, fields));
const lineage = (fields: object) =>
  parseFalqLineage({ thread_id: "t1", ...fields });
const event = (name: string, data: object) => decodeFalqEvent(name, data)!;
const ms = (time: DateTime.DateTime | null | undefined) =>
  time == null ? null : DateTime.toEpochMillis(time);

const withSession = <A, E>(
  server: FalqTestServer,
  test: (session: RpcSession) => Effect.Effect<A, E, Scope.Scope>,
  storage: FalqSettingsStorage | null = null,
) =>
  Effect.gen(function* () {
    const { session } = yield* connect;
    yield* session.initialConfig;
    return yield* test(session);
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server, null, storage)));

const memory = () => {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
};

const bodies = (server: FalqTestServer, route: string) =>
  server.requested(route).map(({ body }) => body);

/** A store that knows `threads`, and what it tells the sidebar. */
function storeOf(threads: ReadonlyArray<object>, projects = [projectRow("p1")]) {
  let nowMs = NOW;
  const store = new FalqStore(
    falqDescriptor("https://falq.test/", { status: "ok", engine: "blood", version: "2" }),
    () => nowMs,
  );
  store.applyBootstrap(
    parseFalqBootstrap({ epoch: "e", sequence: 0, projects, threads }),
    [],
  );
  const items: Array<OrchestrationV2ShellStreamItem> = [];
  store.listenShell((item) => items.push(item));
  items.length = 0;
  let offset = 0;
  return {
    store,
    items,
    at: (time: number) => {
      nowMs = time;
    },
    shells: (id: string): ReadonlyArray<OrchestrationV2ThreadShell> =>
      items.flatMap((item) =>
        item.kind === "thread.updated" && item.thread.id === id ? [item.thread] : [],
      ),
    shell: (id: string) => store.threadShell(store.thread(id)!),
    tell: (name: string, data: object) => {
      offset += 1;
      store.applyEvent(event(name, data), { epoch: "e", offset });
    },
  };
}

/** Whether the app shows a Done or Failed badge: it ended after the user last looked. */
const isUnread = (shell: OrchestrationV2ThreadShell) =>
  (ms(shell.latestRunCompletedAt) ?? 0) > (ms(shell.lastVisitedAt) ?? 0);

/** A server that keeps what `t1` is changed to. */
function patchable(fields: object = {}) {
  const server = new FalqTestServer();
  server.threads = [threadRow("t1", fields)];
  server.on("PATCH /api/v1/threads/t1", ({ body }) => {
    server.threads = server.threads.map((row) =>
      row.id === "t1" ? { ...row, ...(body as object) } : row,
    );
    return { ok: true, thread: server.threads[0] };
  });
  return server;
}

const latest = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>, id: string) =>
  items
    .flatMap((item) =>
      item.kind === "snapshot"
        ? item.snapshot.threads
        : item.kind === "thread.updated"
          ? [item.thread]
          : [],
    )
    .findLast((shell) => shell.id === id);

describe("the Done and Failed badges", () => {
  it("come with a shell no older than the run it tells of", () => {
    const { shell, tell, at } = storeOf([threadRow("t1", { updated_at: 2_000 })]);
    tell("turn_started", { thread_id: "t1", turn_id: TURN, prompt: "go", created_at: 8_000 });
    expect(ms(shell("t1").updatedAt)).toBe(NOW);
    at(12_000);
    tell("turn_settled", { thread_id: "t1", turn_id: TURN, phase: "failed", error: "no" });
    const failed = shell("t1");
    expect(failed.status).toBe("failed");
    expect(ms(failed.updatedAt)).toBe(12_000);
    expect(ms(failed.updatedAt)).toBeGreaterThanOrEqual(ms(failed.latestRunCompletedAt)!);
    expect(isUnread(failed)).toBe(true);
  });

  it("go at the first visit, even one an older clock stamps", () => {
    const { store, shell, shells, tell } = storeOf([threadRow("t1", { updated_at: 20_000 })]);
    tell("turn_settled", { thread_id: "t1", turn_id: TURN, phase: "done" });
    tell("thread_updated", { thread: threadRow("t1", { updated_at: 20_000, unread: true }) });
    expect(isUnread(shell("t1"))).toBe(true);
    store.visit("t1", 5_000);
    expect(store.thread("t1")?.unread).toBe(false);
    expect(isUnread(shells("t1").at(-1)!)).toBe(false);
    expect(ms(shell("t1").lastVisitedAt)).toBe(20_000);
  });

  it("come back for a thread marked unread, and go when another device reads it", () => {
    const { store, shell, shells, tell } = storeOf([threadRow("t1")]);
    tell("turn_settled", { thread_id: "t1", turn_id: TURN, phase: "done" });
    store.visit("t1", NOW);
    store.markUnread("t1");
    expect(isUnread(shells("t1").at(-1)!)).toBe(true);
    expect(ms(shell("t1").lastVisitedAt)).toBe(NOW - 1);
    tell("thread_updated", { thread: threadRow("t1", { unread: false }) });
    expect(isUnread(shell("t1"))).toBe(false);
  });

  it.live("are told before Falq answers, and put back when it refuses", () => {
    const server = patchable({ unread: true });
    let refuse = true;
    const accept = () => {
      server.threads = [threadRow("t1", { unread: false })];
      return { ok: true, thread: server.threads[0] };
    };
    server.on("PATCH /api/v1/threads/t1", () =>
      refuse ? Response.json({ code: "broken", message: "no" }, { status: 500 }) : accept(),
    );
    const visit = {
      type: "thread.visit" as const,
      threadId: T1,
      visitedAt: new Date(NOW).toISOString(),
    };
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        yield* eventually(() => expect(shell.snapshots()).toBe(1));
        yield* Effect.flip(dispatch(session, visit));
        yield* eventually(() => {
          const told = shell.items.flatMap((item) =>
            item.kind === "thread.updated" ? [isUnread(item.thread)] : [],
          );
          expect(told).toEqual([false, true]);
        });
        refuse = false;
        yield* dispatch(session, visit);
        yield* eventually(() => expect(isUnread(latest(shell.items, "t1")!)).toBe(false));
        refuse = true;
        yield* Effect.flip(dispatch(session, { type: "thread.mark-unread", threadId: T1 }));
        yield* eventually(() => expect(isUnread(latest(shell.items, "t1")!)).toBe(false));
      }),
    );
  });
});

describe("settings from before servers had an id", () => {
  const URL = "https://falq.test/";
  const LEGACY = falqLegacyEnvironmentId(URL);
  const STABLE = falqEnvironmentId(URL, "e3b433b4-d797-4c19-9a21-0123456789ab");

  it("are taken over once, and never over newer ones", () => {
    expect(LEGACY).toBe("falq-falq-test");
    expect(falqEnvironmentId(URL)).toBe(LEGACY);
    const storage = memory();
    storage.kept.set(`falq.settings.${LEGACY}`, '{"threadGroupsEnabled":true}');
    expect(readFalqSettings(storage, STABLE)).toEqual({});
    expect(readFalqSettings(storage, STABLE, LEGACY)).toEqual({ threadGroupsEnabled: true });
    expect(storage.kept.get(`falq.settings.${STABLE}`)).toBe('{"threadGroupsEnabled":true}');
    storage.kept.set(`falq.settings.${STABLE}`, '{"threadGroupsEnabled":false}');
    expect(readFalqSettings(storage, STABLE, LEGACY)).toEqual({ threadGroupsEnabled: false });
  });

  it("are read even when the browser has no room for the copy", () => {
    const storage = memory();
    storage.kept.set(`falq.settings.${LEGACY}`, '{"threadGroupsEnabled":true}');
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    expect(readFalqSettings(storage, STABLE, LEGACY)).toEqual({ threadGroupsEnabled: true });
  });

  it.live("keep the environment's name and look", () => {
    const storage = memory();
    const patch = {
      environmentName: "Workshop",
      sidebarAutoSettleAfterDays: 3,
      defaultTheme: "dark",
      defaultThemeSetAt: "2026-01-01T00:00:00.000Z",
    } as never;
    return Effect.gen(function* () {
      yield* withSession(
        new FalqTestServer(),
        (session) => session.client[WS_METHODS.serverUpdateSettings]({ patch }),
        storage,
      );
      yield* withSession(
        new FalqTestServer(),
        (session) =>
          Effect.gen(function* () {
            const config = yield* session.client[WS_METHODS.serverGetConfig]({});
            expect(config.settings).toMatchObject(patch);
            expect(config.environment.label).toBe("Workshop");
          }),
        storage,
      );
    });
  });
});

describe("going back to a checkpoint with its files", () => {
  const TURNS = ["m1", "m2", "m3"].map((id) => `turn:t1:${id}`);
  const server = () => {
    const made = new FalqTestServer();
    made.timeline.set(
      "t1",
      TURNS.flatMap((id) => [turnItem(id, "user", id), turnEnd(id, "ok")]),
    );
    for (const id of TURNS) {
      const path = `/api/v1/checkpoints/${encodeURIComponent(id)}`;
      // What the last turn changed can no longer be told; the one before it changed nothing.
      made.on(`GET ${path}/diff`, () =>
        id === TURNS[2] ? Response.json({ message: "gone" }, { status: 500 }) : { patch: "" },
      );
      made.on(`POST ${path}/undo`, () => ({ ok: true, restored_files: 0 }));
    }
    made.on("POST /api/v1/threads/t1/rewind", () => ({ ok: true }));
    return made;
  };
  const rollback = {
    type: "checkpoint.rollback" as const,
    threadId: T1,
    scopeId: CheckpointScopeId.make("falq:t1"),
    checkpointId: CheckpointId.make(TURNS[0]!),
  };
  const undone = ({ requests }: FalqTestServer) =>
    requests
      .filter(({ path }) => path.endsWith("/undo"))
      .map(({ path }) => decodeURIComponent(path.split("/").at(-2)!));

  it.live("undoes a turn whose files are unknown, then rewinds and reads the thread again", () => {
    const made = server();
    return withSession(made, (session) =>
      Effect.gen(function* () {
        const opened = yield* followThread(session);
        yield* eventually(() => {
          expect(opened.runs()).toHaveLength(3);
          expect(made.requests.filter(({ path }) => path.endsWith("/diff"))).toHaveLength(3);
        });
        yield* Effect.sleep("20 millis");
        const reads = made.requested("GET /api/v1/threads/t1/timeline").length;
        yield* dispatch(session, rollback);
        expect(undone(made)).toContain(TURNS[2]);
        expect(undone(made)).not.toContain(TURNS[0]);
        expect(bodies(made, "POST /api/v1/threads/t1/rewind")).toEqual([
          { keep_through_turn_id: TURNS[0] },
        ]);
        yield* eventually(() =>
          expect(made.requested("GET /api/v1/threads/t1/timeline").length).toBeGreaterThan(reads),
        );
      }),
    );
  });

  it.live("leaves the conversation alone when the files could not be put back", () => {
    const made = server();
    made.on(`POST /api/v1/checkpoints/${encodeURIComponent(TURNS[2]!)}/undo`, () => ({
      ok: false,
      error: "file changed since",
    }));
    return withSession(made, (session) =>
      Effect.gen(function* () {
        const opened = yield* followThread(session);
        yield* eventually(() => expect(opened.runs()).toHaveLength(3));
        const error = yield* Effect.flip(dispatch(session, rollback));
        expect(error.message).toContain("file changed since");
        expect(made.requested("POST /api/v1/threads/t1/rewind")).toHaveLength(0);
      }),
    );
  });
});

describe("what a link to a thread shows", () => {
  it.live("is read from Falq for a thread the sidebar leaves out", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1", { title: "Known" })];
    server.on("GET /api/v1/threads/far", () => ({
      found: true,
      thread: threadRow("far", { title: "", cwd: "/repo/web" }),
    }));
    server.on("GET /api/v1/threads/gone", () =>
      Response.json({ code: "not_found", message: "no" }, { status: 404 }),
    );
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        const metadata = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]({
          threadIds: ["t1", "far", "gone", "none"].map((id) => ThreadId.make(id)),
        });
        expect(metadata).toEqual({
          t1: { title: "Known", projectId: "p1" },
          far: { title: "New thread", projectId: "p1" },
        });
        expect(server.requested("GET /api/v1/threads/t1")).toHaveLength(0);
        expect(latest(shell.items, "far")).toBeUndefined();
      }),
    );
  });
});

describe("committing to a new feature branch", () => {
  const repository = (changed = 1) => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/git/branches", () => ({
      ok: true,
      branches: [
        { name: "main", current: true },
        { name: "feature/fix-the-login", current: false },
      ],
    }));
    server.on("POST /api/v1/git/status", () => ({
      ok: true,
      summary: { branch: "main", changed_files: changed },
    }));
    for (const action of ["branch/create", "stage", "commit", "push"]) {
      server.on(`POST /api/v1/git/${action}`, () => ({ ok: true, error: "" }));
    }
    return server;
  };
  const run = (session: RpcSession, action: "commit" | "commit_push") =>
    Effect.gen(function* () {
      const events: Array<GitActionProgressEvent> = [];
      yield* session.client[WS_METHODS.gitRunStackedAction]({
        actionId: "a1",
        cwd: "/repo",
        action,
        commitMessage: "Fix the login\n\nIt was broken.",
        featureBranch: true,
      }).pipe(Stream.runForEach((item) => Effect.sync(() => void events.push(item))));
      return events;
    });

  it.live("makes the branch first, under a name that is free, and pushes that one", () => {
    const server = repository();
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const events = yield* run(session, "commit_push");
        const made = (bodies(server, "POST /api/v1/git/branch/create") as Array<object>)[0] as {
          branch: string;
        };
        expect(made).toMatchObject({ dir: "/repo", switch_to: true });
        expect(made.branch).toContain("fix-the-login");
        expect(made.branch).not.toBe("feature/fix-the-login");
        expect(bodies(server, "POST /api/v1/git/push")).toMatchObject([{ branch: made.branch }]);
        const order = server.requests.map(({ path }) => path.replace("/api/v1/git/", ""));
        expect(order.indexOf("branch/create")).toBeLessThan(order.indexOf("commit"));
        expect(events[0]).toMatchObject({ phases: ["branch", "commit", "push"] });
        expect(events.at(-1)).toMatchObject({
          kind: "action_finished",
          result: {
            branch: { status: "created", name: made.branch },
            commit: { status: "created" },
            push: { status: "pushed", branch: made.branch },
          },
        });
      }),
    );
  });

  it.live("makes no branch when there is nothing to commit, and names one it leaves behind", () => {
    const clean = repository(0);
    const failing = repository();
    failing.on("POST /api/v1/git/commit", () => ({ ok: false, error: "hook failed" }));
    return Effect.gen(function* () {
      const nothing = yield* withSession(clean, (session) => run(session, "commit"));
      expect(nothing.at(-1)).toMatchObject({ kind: "action_failed", phase: "branch" });
      expect(clean.requested("POST /api/v1/git/branch/create")).toHaveLength(0);
      const failed = yield* withSession(failing, (session) => run(session, "commit"));
      expect(failed.at(-1)).toMatchObject({
        kind: "action_failed",
        phase: "commit",
        message: expect.stringContaining("hook failed"),
        createdBranch: expect.stringContaining("fix-the-login"),
      });
    });
  });
});

describe("a project's settings", () => {
  const update = (session: RpcSession, change: object) =>
    session.client[WS_METHODS.projectsMutate]({
      type: "project.update",
      commandId: CommandId.make("c"),
      projectId: ProjectId.make("p1"),
      ...change,
    } as never);

  it.live("that Falq has no place for stay in the browser", () => {
    const storage = memory();
    const script = { id: "s", name: "Test", command: "bun test", icon: "test" };
    return Effect.gen(function* () {
      yield* withSession(
        new FalqTestServer(),
        (session) =>
          Effect.gen(function* () {
            const changed = yield* update(session, {
              pinned: true,
              defaultThreadEnvMode: "worktree",
              scripts: [{ ...script, runOnWorktreeCreate: false }],
            });
            expect(changed).toMatchObject({
              title: "Repo",
              defaultThreadEnvMode: "worktree",
              pinnedAt: expect.any(String),
            });
          }),
        storage,
      );
      const server = new FalqTestServer();
      yield* withSession(
        server,
        (session) =>
          Effect.gen(function* () {
            const shell = yield* followShell(session);
            yield* eventually(() => expect(shell.snapshots()).toBe(1));
            const [first] = shell.items;
            expect(first?.kind === "snapshot" ? first.snapshot.projects[0] : null).toMatchObject({
              pinnedAt: expect.any(String),
              scripts: [script],
            });
            const unpinned = yield* update(session, { pinned: false });
            expect(unpinned).toMatchObject({ pinnedAt: null, scripts: [script] });
            const patchRequests = server.requests.filter(({ method }) => method === "PATCH");
            expect(patchRequests.length).toBeGreaterThanOrEqual(1);
            expect(patchRequests.at(-1)).toMatchObject({
              method: "PATCH",
              path: "/api/v1/projects/p1",
              body: {
                ui_meta_json: expect.stringContaining('"pinnedAt":null'),
              },
            });
          }),
        storage,
      );
    });
  });

  it.live("that need a server at work are refused, unless they turn it off", () =>
    withSession(new FalqTestServer(), (session) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(update(session, { autoPull: true }));
        expect(error.message).toContain("this project setting");
        expect(yield* update(session, { autoPull: false })).toMatchObject({ id: "p1" });
        expect(yield* update(session, {})).toMatchObject({ id: "p1" });
      }),
    ),
  );

  it.live("name no task folder", () =>
    withSession(new FalqTestServer(), (session) =>
      Effect.gen(function* () {
        const found = yield* session.client[WS_METHODS.workspaceTaskFolder]({
          threadId: T1,
        } as never);
        expect(found).toEqual({ taskFolder: null });
      }),
    ),
  );
});

describe("a thread's branch and worktree", () => {
  const shellOf = (cwd: string, from?: FalqLineage, branch: string | null = null) =>
    falqThreadShell(
      thread("t1", { cwd }),
      project("p1"),
      undefined,
      undefined,
      from,
      undefined,
      undefined,
      { branch },
    );

  it("come from where Falq made it work, or else from its folder", () => {
    const made = lineage({ worktree_path: "/trees/x", worktree_branch: "task/x" });
    expect(shellOf("/trees/x", made, "seen")).toMatchObject({
      worktreePath: "/trees/x",
      branch: "task/x",
    });
    // Moved back to the project since, so what was recorded no longer holds.
    expect(shellOf("/repo", made, "main")).toMatchObject({ worktreePath: null, branch: "main" });
    expect(shellOf("/repo.worktrees/x", undefined, "x")).toMatchObject({
      worktreePath: "/repo.worktrees/x",
      branch: "x",
    });
    // A folder inside the project has the project's own files.
    expect(shellOf("/repo/web")).toMatchObject({ worktreePath: null, branch: null });
  });

  it("follow git, telling only the threads it concerns", () => {
    const { store, items, shell, tell } = storeOf([
      threadRow("t1", { cwd: "/repo/" }),
      threadRow("t2", { cwd: "/repo/web" }),
      threadRow("t3", { cwd: "/repo.worktrees/x" }),
    ]);
    const told = () =>
      items.splice(0).flatMap((item) => (item.kind === "thread.updated" ? [item.thread.id] : []));
    tell("vcs_status_changed", { cwd: "/repo", branch: "main" });
    expect(told()).toEqual(["t1", "t2"]);
    store.setBranch("/repo/", "main");
    expect(told()).toEqual([]);
    store.setBranch("/repo.worktrees/x", "x");
    expect(told()).toEqual(["t3"]);
    expect(["t1", "t2", "t3"].map((id) => shell(id).branch)).toEqual(["main", "main", "x"]);
    store.setBranch("/repo", "HEAD");
    expect(shell("t1").branch).toBeNull();
  });

  it.live("follow the status the app asks for", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/git/status", () => ({
      ok: true,
      summary: { repo_root: "/repo", branch: "feat", changed_files: 0 },
    }));
    // Git counts no change, but the patch has a file it does not track yet.
    server.on("POST /api/v1/git/diff", () => ({
      ok: true,
      patch:
        "diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+x\n",
    }));
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        const status = yield* session.client[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo" });
        expect(status).toMatchObject({
          hasWorkingTreeChanges: true,
          workingTree: { files: [{ path: "new" }], fileCount: 1 },
        });
        yield* eventually(() => expect(latest(shell.items, "t1")?.branch).toBe("feat"));
      }),
    );
  });

  it.live("stay put when the app repeats the worktree it knows", () => {
    const server = patchable({ cwd: "/repo/web" });
    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "thread.metadata.update",
          threadId: T1,
          title: "Named",
          worktreePath: null,
        });
        expect(bodies(server, "PATCH /api/v1/threads/t1")).toEqual([{ title: "Named" }]);
      }),
    );
  });
});

describe("what runs in a terminal", () => {
  const key = { threadId: "t1", terminalId: "term-1" };
  const row = (fields: object = {}) =>
    parseFalqTerminal({ id: "t1--term-1", cwd: "/repo", ...fields });

  it("is told by Falq's listing, once per change", () => {
    const terminals = new FalqTerminals({ wsBaseUrl: "wss://falq.test/", now: () => NOW });
    const events: Array<TerminalMetadataStreamEvent> = [];
    terminals.listenMetadata((item) => events.push(item));
    expect(terminals.known).toBe(false);
    // An older server names no process at all.
    terminals.listed([row()]);
    expect(terminals.summary(key, "/repo")).toMatchObject({
      pid: null,
      hasRunningSubprocess: false,
    });
    events.length = 0;
    terminals.listed([row({ pid: 42, has_running_subprocess: true })]);
    terminals.listed([row({ pid: 42, has_running_subprocess: true })]);
    expect(events).toMatchObject([
      { type: "upsert", terminal: { ...key, pid: 42, hasRunningSubprocess: true } },
    ]);
    terminals.closed(key);
    expect(terminals.known).toBe(false);
  });

  it.live("reaches the panels and the list of terminals", () => {
    const server = new FalqTestServer();
    let busy = false;
    server.on("GET /api/v1/terminals", () => ({
      terminals: [{ id: "t1--term-1", cwd: "/repo", pid: 7, has_running_subprocess: busy }],
    }));
    return withSession(server, ({ client }) =>
      Effect.gen(function* () {
        const events: Array<TerminalMetadataStreamEvent> = [];
        const attached: Array<TerminalAttachStreamEvent> = [];
        yield* client[WS_METHODS.subscribeTerminalMetadata]({}).pipe(
          Stream.runForEach((item) => Effect.sync(() => void events.push(item))),
          Effect.forkScoped,
        );
        yield* eventually(() =>
          expect(events[0]).toMatchObject({
            type: "snapshot",
            terminals: [{ pid: 7, hasRunningSubprocess: false }],
          }),
        );
        yield* client[WS_METHODS.terminalAttach]({ ...key, cwd: "/repo", rows: 24, cols: 80 }).pipe(
          Stream.runForEach((item) => Effect.sync(() => void attached.push(item))),
          Effect.forkScoped,
        );
        yield* eventually(() =>
          expect(attached[0]).toMatchObject({ type: "snapshot", snapshot: { pid: 7 } }),
        );
        busy = true;
        server.publish("app:events", "terminal_updated", {
          terminal_id: "t1--term-1",
          kind: "opened",
          cwd: "/repo",
        });
        yield* eventually(() => {
          expect(events.at(-1)).toMatchObject({ terminal: { hasRunningSubprocess: true } });
          expect(attached.at(-1)).toMatchObject({ type: "activity", hasRunningSubprocess: true });
        });
      }),
    );
  });
});

describe("a thread's subagents in the sidebar", () => {
  it("are counted while they run, and told of only when the count changes", () => {
    const { shell, shells, tell, items } = storeOf([threadRow("t1")]);
    const task = (id: string) => ({ task_id: id, parent_thread_id: "t1" });
    expect(shell("t1").runningSubagentCount).toBe(0);
    tell("subagent_started", { ...task("a"), prompt: "x" });
    tell("subagent_started", { ...task("b"), prompt: "y" });
    expect(shells("t1").map((row) => row.runningSubagentCount)).toEqual([1, 2]);
    items.length = 0;
    tell("subagent_progress", { ...task("a"), progress: "half" });
    expect(shells("t1")).toEqual([]);
    tell("subagent_finished", { ...task("a"), status: "completed" });
    tell("subagent_finished", { ...task("b"), status: "failed", error: "no" });
    expect(shells("t1").map((row) => row.runningSubagentCount)).toEqual([1, 0]);
  });
});

describe("the times a thread was arranged", () => {
  it("are kept with it, apart from when its row last changed", () => {
    const organize = { active: "b", activeAt: 10, unsettledAt: 20, settledAt: 30, snoozedAt: 40 };
    const tags_json = falqTagsJson({ tags_json: "[]" }, { organize });
    const shellOf = (fields: object) =>
      falqThreadShell(thread("t1", { tags_json, ...fields }), project("p1"), undefined, undefined);
    const active = shellOf({});
    expect(active).toMatchObject({ settledOverride: "active", settledAt: null, snoozedAt: null });
    expect([ms(active.activeOrderAt), ms(active.unsettledAt)]).toEqual([10, 20]);
    const settled = shellOf({ settled: true, snoozed_until_ms: 99_000 });
    expect(settled).toMatchObject({ settledOverride: "settled", unsettledAt: null });
    expect([ms(settled.settledAt), ms(settled.snoozedAt)]).toEqual([30, 40]);
    // Settled by a client that keeps no times.
    const plain = falqThreadShell(
      thread("t1", { settled: true }),
      project("p1"),
      undefined,
      undefined,
    );
    expect(ms(plain.settledAt)).toBe(2_000);
  });

  it.live("are set by what the user does, and leave no place that outranks it", () => {
    const server = patchable();
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        const now = () => latest(shell.items, "t1")!;
        const before = Date.now();
        yield* dispatch(session, { type: "thread.active.reorder", threadId: T1, orderKey: "b" });
        yield* eventually(() => {
          expect(now().activeOrderKey).toBe("b");
          expect(ms(now().activeOrderAt)).toBeGreaterThanOrEqual(before);
        });
        yield* dispatch(session, { type: "thread.settle", threadId: T1 });
        yield* eventually(() => {
          expect(now()).toMatchObject({ settledOverride: "settled", activeOrderKey: null });
          expect(ms(now().settledAt)).toBeGreaterThanOrEqual(before);
        });
        yield* dispatch(session, { type: "thread.unsettle", threadId: T1, reason: "user" });
        yield* eventually(() => {
          expect(now()).toMatchObject({ settledOverride: "active", settledAt: null });
          expect(ms(now().unsettledAt)).toBeGreaterThanOrEqual(before);
        });
        yield* dispatch(session, {
          type: "thread.unsettle",
          threadId: T1,
          reason: "user",
          restoreUnsettledAt: null,
        });
        yield* eventually(() => expect(now()).toMatchObject({ settledOverride: null }));
        yield* dispatch(session, {
          type: "thread.snooze",
          threadId: T1,
          snoozedUntil: "2099-01-01T00:00:00.000Z",
        });
        yield* eventually(() => expect(ms(now().snoozedAt)).toBeGreaterThanOrEqual(before));
        yield* dispatch(session, {
          type: "thread.unsnooze",
          threadId: T1,
          reason: "user",
        });
        yield* eventually(() => expect(now().snoozedAt).toBeNull());
        expect(server.threads[0]).toMatchObject({ settled: false, tags_json: "[]" });
      }),
    );
  });
});

describe("the server's machine", () => {
  const health = (fields: object = {}) =>
    falqDescriptor(
      "https://box.example:8787/",
      parseFalqHealth({ engine: "blood", ...fields }),
    );

  it("names the environment", () => {
    expect(health({ hostname: "studio", os: "macos" })).toMatchObject({
      label: "studio",
      platform: { os: "darwin" },
    });
    expect(health()).toMatchObject({ label: "box.example", platform: { os: "linux" } });
    expect(health({ os: "windows" }).platform.os).toBe("windows");
    expect(health({ os: "plan9" }).platform.os).toBe("unknown");
  });
});

describe("whether a thread has started", () => {
  const started = (fields: object) => {
    const shell = falqThreadShell(thread("t1", fields), project("p1"), undefined, undefined);
    return [shell.activeProviderThreadId !== null, shell.itemCount > 0, shell.visibleItemCount > 0];
  };

  it("shows from its summary or its agent's session, not only from an unread reply", () => {
    expect(started({})).toEqual([false, false, false]);
    expect(started({ provider_session_ids_json: "" })).toEqual([false, false, false]);
    for (const fields of [
      { brief: "Fixed it" },
      { provider_session_ids_json: '{"claude":"s1"}' },
      { unread: true },
    ]) {
      expect(started(fields)).toEqual([true, true, true]);
    }
  });
});

/** An open thread by itself, with the time under the test's control. */
function modelOf(
  items: ReadonlyArray<object>,
  { row = {}, from }: { row?: object; from?: FalqLineage } = {},
) {
  const { store, at } = storeOf([threadRow("t1", row)]);
  if (from !== undefined) store.setLineage([from]);
  const model: FalqThreadModel = store.openModel("t1")!;
  const load = (rows: ReadonlyArray<object>, pending: ReadonlyArray<object> = []) =>
    model.load({
      items: rows.map((item, index) =>
        parseFalqTurnItem({ seq: index + 1, ...item }),
      ),
      pending: pending as never,
      cards: [],
      queue: { items: [], held: false },
      todos: [],
      held: [],
      since: [],
    });
  load(items);
  return {
    store,
    model,
    at,
    load,
    items: () => model.projection().turnItems,
    valid: () => {
      const encoded = Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(model.projection());
      expect(encoded._tag === "Failure" ? String(encoded.cause) : "").toBe("");
    },
  };
}

describe("a turn's timeline", () => {
  const call = (id: string, name: string, args: object, output: string, turn = TURN) => [
    turnItem(turn, "tool_call", JSON.stringify(args), { id: `call:${id}`, call_id: id, name }),
    turnItem(turn, "tool_result", output, { id: `result:${id}`, call_id: id, name }),
  ];

  it("says how long the agent thought and wrote", () => {
    const { model, at, items } = modelOf([]);
    at(10_000);
    model.start(TURN, { text: "go", atMs: 10_000 });
    model.apply(event("thinking_delta", { text: "h" }));
    at(13_000);
    model.apply(event("thinking_delta", { text: "m" }));
    const reasoning = () => items().find(({ type }) => type === "reasoning")!;
    expect([ms(reasoning().updatedAt), reasoning().completedAt]).toEqual([13_000, null]);
    at(14_000);
    model.apply(event("text_delta", { text: "So" }));
    expect([ms(reasoning().startedAt), ms(reasoning().completedAt)]).toEqual([10_000, 14_000]);
    at(16_000);
    model.apply(event("turn_settled", { turn_id: TURN, phase: "done", text: "So" }));
    const said = items().find(({ type }) => type === "assistant_message")!;
    expect([ms(said.startedAt), ms(said.updatedAt), ms(said.completedAt)]).toEqual([
      14_000, 16_000, 16_000,
    ]);
    expect(ms(model.projection().messages.at(-1)?.updatedAt)).toBe(16_000);
  });

  it("ends with why it was cut short", () => {
    const { model, items, valid } = modelOf(
      [turnItem("turn:t1:m0", "user", "first"), ...call("1", "bash", { command: "ls" }, "a")].map(
        (item) => ({ ...item, turn_id: "turn:t1:m0" }),
      ),
    );
    model.start(TURN, { text: "go", atMs: NOW });
    model.apply(event("text_delta", { text: "Wor" }));
    const events: Array<string> = [];
    model.listen({
      textDeltas: true,
      emit: (item) => {
        if (item.kind === "event" && item.event.type === "turn-item.updated") {
          events.push(item.event.payload.type);
        }
      },
    });
    model.apply(event("turn_settled", { turn_id: TURN, phase: "cancelled" }));
    expect(events).toContain("run_interrupt_result");
    const ends = items().filter((item) => item.type === "run_interrupt_result");
    expect(ends).toMatchObject([
      { runId: "turn:t1:m0", status: "interrupted", message: "Falq stopped while this ran" },
      { runId: TURN, status: "interrupted", message: "Stopped by user" },
    ]);
    expect(items().at(-1)?.id).toBe(ends[1]?.id);
    valid();
  });

  it("shows a file read with the lines it asked for, as the app tells a read", () => {
    const { items } = modelOf([
      turnItem(TURN, "user", "go"),
      ...call("1", "read_file", { path: "a.ts", offset: 5, limit: 10 }, "five"),
      ...call("2", "hashline_read", { file_path: "b.ts", start_line: 2, limit: 3 }, "2:ab|x"),
      turnEnd(TURN, "ok"),
    ]);
    expect(items().filter(({ type }) => type === "dynamic_tool")).toMatchObject([
      {
        toolName: "read_file",
        input: { path: "a.ts", start_line: 5, end_line: 14 },
        output: "five",
      },
      { toolName: "read_file", input: { path: "b.ts", start_line: 2, end_line: 4 } },
    ]);
  });

  it("shows what an edit by line hashes changed", () => {
    const args = { path: "a.ts", edits: [{ op: "replace", start_line: 1, content: "y" }] };
    const hunk = "@@ -1 +1 @@\n-x\n+y\n";
    const output = JSON.stringify({ updated: "y\n", diff: `--- a\n+++ b\n${hunk}`, applied: 1 });
    const { model, items } = modelOf([
      turnItem(TURN, "user", "go"),
      ...call("1", "hashline_edit", args, output),
      turnEnd(TURN, "ok"),
    ]);
    model.start("turn:t1:m2", { text: "more", atMs: NOW });
    model.apply(
      event("tool_started", {
        call_id: "2",
        name: "hashline_edit",
        args_json: JSON.stringify(args),
      }),
    );
    const changes = items().filter(({ type }) => type === "file_change");
    expect(changes).toMatchObject([
      { fileName: "a.ts", diffStr: hunk, status: "completed" },
      { fileName: "a.ts", newStr: "y", status: "running" },
    ]);
  });

  it("keeps a subagent's row one row, in its place, from its start to its end", () => {
    const { store, model, items, load } = modelOf([]);
    const task = { task_id: "sub", parent_thread_id: "t1" };
    model.start(TURN, { text: "go", atMs: NOW });
    model.apply(event("tool_started", { call_id: "d", name: "delegate_task" }));
    const row = () => {
      const rows = items().filter(({ type }) => type === "subagent");
      expect(rows).toHaveLength(1);
      return { id: rows[0]!.id, ordinal: rows[0]!.ordinal, status: rows[0]!.status };
    };
    store.setSubagents([{ ...task, status: "running" }]);
    const first = row();
    expect(first.id).toBe("falq:subagent:sub");
    model.apply(event("tool_finished", { call_id: "d", output: '{"task_id":"sub"}' }));
    model.apply(event("text_delta", { text: "Waiting" }));
    store.setSubagents([{ ...task, task_id: "other", status: "running" }]);
    expect(items().filter(({ type }) => type === "subagent")).toHaveLength(2);
    store.setSubagents([{ ...task, status: "completed", result_text: "ok" }]);
    const last = items().find(({ id }) => id === first.id)!;
    expect(last).toMatchObject({ ordinal: first.ordinal, status: "completed" });
    expect(new Set(items().map(({ ordinal }) => ordinal)).size).toBe(items().length);
    model.apply(event("turn_settled", { turn_id: TURN, phase: "done", text: "Waiting" }));
    // The stored history puts it after the same call.
    load([
      turnItem(TURN, "user", "go"),
      ...call("d", "delegate_task", {}, '{"task_id":"sub"}'),
      ...call("w", "wait_tasks", {}, '{"task_id":"sub","status":"completed"}'),
      turnEnd(TURN, "Waiting"),
    ]);
    expect(items().find(({ id }) => id === first.id)?.ordinal).toBe(first.ordinal);
  });

  it("marks where a fork leaves the thread it came from", () => {
    const parent = (id: string, text: string) => [
      turnItem(`turn:t0:${id}`, "user", text),
      turnEnd(`turn:t0:${id}`, "ok"),
    ];
    const from = lineage({
      parent_thread_id: "t0",
      relationship: "fork",
      forked_from_turn_id: "turn:t0:b",
    });
    const own = [turnItem(TURN, "user", "mine"), turnEnd(TURN, "ok")];
    const { model, valid, load, items } = modelOf(
      [...parent("a", "1"), ...parent("b", "2"), ...own],
      {
        from,
      },
    );
    const rows = model.projection().visibleTurnItems;
    const at = rows.findIndex(({ item }) => item.type === "fork");
    expect(rows[at]).toMatchObject({
      visibility: "synthetic",
      item: {
        source: { type: "run", threadId: "t0", runId: "turn:t0:b" },
        targetThreadId: "t1",
      },
    });
    expect(rows[at - 1]?.item.runId).toBe("turn:t0:b");
    expect(rows[at + 1]?.item.runId).toBe(TURN);
    valid();
    // Copies that lost their turns' ids still come before the fork's own.
    load([turnItem("", "user", "old", { id: "t1:1" }), ...own]);
    const types = items().map((item) => (item.type === "fork" ? "fork" : item.runId));
    expect(types).toEqual(["t1:1", "fork", TURN, TURN]);
    expect(
      modelOf(own)
        .items()
        .some(({ type }) => type === "fork"),
    ).toBe(false);
  });

  it("shows the fork's mark once its origin is known", () => {
    const { store, model } = modelOf([turnItem(TURN, "user", "x"), turnEnd(TURN, "ok")]);
    const snapshots: Array<boolean> = [];
    model.listen({
      textDeltas: true,
      emit: (item) => {
        if (item.kind !== "snapshot") return;
        snapshots.push(item.projection.turnItems.some(({ type }) => type === "fork"));
      },
    });
    store.setLineage([
      lineage({ parent_thread_id: "t0", relationship: "fork", forked_from_turn_id: "turn:t0:b" }),
    ]);
    expect(snapshots).toEqual([false, true]);
  });

  it("says which thread a merged message came from", () => {
    const { model, valid } = modelOf([
      turnItem(TURN, "user", "go", { meta_json: '{"harness":"adk","model":"a"}' }),
      turnEnd(TURN, "ok"),
      turnItem("", "user", "[Merged from fork Aside]\n\nFound it", {
        id: "merge:1:item",
        meta_json: JSON.stringify({
          subagent_event: "merge_back",
          child_thread_id: "t9",
          harness: "codex",
          model: "codex/gpt",
        }),
      }),
    ]);
    const projection = model.projection();
    expect(projection.contextTransfers).toMatchObject([
      {
        type: "merge_back",
        status: "consumed",
        sourceThreadId: "t9",
        targetThreadId: "t1",
        sourceProviderInstanceId: "codex",
      },
    ]);
    const merged = projection.turnItems.findLast(({ type }) => type === "user_message");
    expect(merged).toMatchObject({ text: "Found it", createdBy: "agent", senderThreadId: "t9" });
    // The agent that found it is not one this thread switched to.
    expect(merged).not.toHaveProperty("modelSwitch");
    expect(projection.runs.at(-1)?.providerInstanceId).toBe("adk");
    valid();
  });

  it("notes a change of model, effort or agent on the message that made it", () => {
    const said = (id: string, meta: object) => [
      turnItem(`turn:t1:${id}`, "user", id, { meta_json: JSON.stringify(meta) }),
      turnEnd(`turn:t1:${id}`, "ok"),
    ];
    const { items, valid } = modelOf([
      ...said("a", { harness: "adk", model: "gpt", reasoning_effort: "low" }),
      ...said("b", { harness: "adk", model: "gpt", reasoning_effort: "low" }),
      ...said("c", { harness: "adk", model: "gpt", reasoning_effort: "high" }),
      ...said("d", { harness: "adk", model: "mini", reasoning_effort: "high" }),
      ...said("e", { harness: "codex", model: "codex/x", reasoning_effort: "high" }),
      // Falq did not say what this one ran on.
      ...said("f", {}),
    ]);
    const switches = items().flatMap((item) =>
      item.type === "user_message" ? [item.modelSwitch] : [],
    );
    expect(switches).toMatchObject([
      undefined,
      undefined,
      { from: { options: [{ value: "low" }] }, to: { options: [{ value: "high" }] } },
      { from: { model: "gpt" }, to: { model: "mini" } },
      { from: { instanceId: "adk" }, to: { instanceId: "codex", model: "codex/x" } },
      undefined,
    ]);
    valid();
  });
});

describe("a message sent while the turn is only starting", () => {
  it.live("goes to that turn, not to another beside it", () => {
    const server = new FalqTestServer();
    const answers: Array<() => void> = [];
    server.on("POST /api/v1/threads/t1/send", async () => {
      await new Promise<void>((resolve) => answers.push(resolve));
      return { ok: true, turn_id: TURN };
    });
    server.on("POST /api/v1/threads/t1/steer", () => ({
      ok: true,
      steered: true,
      turn_id: TURN,
    }));
    const { type, ...rest } = message("m2", "and this");
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const opened = yield* followThread(session);
        yield* eventually(() => expect(opened.projection()).not.toBeNull());
        yield* Effect.forkScoped(dispatch(session, message("m1", "go")));
        yield* eventually(() => {
          expect(opened.runs()).toEqual(["starting"]);
          expect(answers).toHaveLength(1);
        });
        yield* dispatch(session, { type, ...rest });
        expect(server.requested("POST /api/v1/threads/t1/steer")).toHaveLength(1);
        expect(server.requests.filter(({ path }) => path.endsWith("/send"))).toHaveLength(1);
        for (const answer of answers) answer();
      }),
    );
  });
});

describe("ignored files", () => {
  const files = () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/workspace/entries", ({ path }: SeenRequest) => ({
      entries: path.includes("depth=0")
        ? [{ name: "a.ts", path: "web/a.ts", kind: "file" }]
        : [{ name: "web", path: "web", kind: "dir" }],
    }));
    server.on("GET /api/v1/workspace/search", () => ({ results: [{ path: "web/a.ts" }] }));
    server.on("GET /api/v1/projects/p1/workspace/ignored-files", () => ({
      ok: true,
      paths: [".env", "dist/a.js", "dist/b.js"],
    }));
    return server;
  };

  it.live("are listed and found only when asked for", () => {
    const server = files();
    return withSession(server, ({ client }) =>
      Effect.gen(function* () {
        const list = (input: object) =>
          client[WS_METHODS.projectsListEntries]({ cwd: "/repo", ...input }).pipe(
            Effect.map(({ entries }) => entries.map(({ path, kind }) => `${kind} ${path}`)),
          );
        const search = (input: object) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: "/repo",
            query: "A",
            limit: 20,
            ...input,
          }).pipe(Effect.map(({ entries }) => entries.map(({ path }) => path)));
        expect(yield* list({})).toEqual(["file web/a.ts"]);
        expect(yield* search({})).toEqual(["web/a.ts"]);
        expect(server.requests.some(({ path }) => path.includes("ignored"))).toBe(false);
        expect(yield* list({ includeIgnored: true })).toEqual([
          "file web/a.ts",
          "file .env",
          "file dist/a.js",
          "file dist/b.js",
        ]);
        expect(yield* list({ includeIgnored: true, directoryPath: "" })).toEqual([
          "directory web",
          "file .env",
          "directory dist",
        ]);
        expect(yield* search({ includeIgnored: true })).toEqual(["web/a.ts", "dist/a.js"]);
      }),
    );
  });

  it.live("are left out on a server that cannot list them", () => {
    const server = files();
    server.on(
      "GET /api/v1/projects/p1/workspace/ignored-files",
      () => new Response("Not Found\n", { status: 404 }),
    );
    return withSession(server, ({ client }) =>
      Effect.gen(function* () {
        const { entries } = yield* client[WS_METHODS.projectsListEntries]({
          cwd: "/repo",
          includeIgnored: true,
        } as never);
        expect(entries).toHaveLength(1);
      }),
    );
  });
});

describe("visited completion survives LRU model eviction", () => {
  it("does not resurrect Done after dropModel when app:events turn_settled lands slightly later", () => {
    const { store, shell, tell, at } = storeOf([threadRow("t1", { updated_at: 4_500, unread: false })]);
    const model = store.openModel("t1")!;
    model.load({ items: [], pending: [], cards: [], queue: { items: [], held: false }, todos: [], held: [], since: [] });

    at(5_000);
    store.updateModel("t1", (m) => {
      m.start("turn:t1:1", { text: "hi", atMs: 4_900 });
      m.apply(event("turn_settled", { thread_id: "t1", turn_id: "turn:t1:1", phase: "done", error: "" }));
    });
    store.visit("t1", 5_000);
    expect(isUnread(shell("t1"))).toBe(false);

    // app:events turn_settled arrives 50ms later; it must keep the earlier completedAtMs.
    at(5_050);
    tell("turn_settled", { thread_id: "t1", turn_id: "turn:t1:1", phase: "done", error: "" });

    // Evicting the loaded model falls back to #activity; Done must stay cleared.
    store.dropModel("t1");
    expect(isUnread(shell("t1"))).toBe(false);
  });
});

describe("Wave 13 Blood<->TS wire parity fixes", () => {
  it("decodes string refs_revision in FalqGitStatus and vcs_status_changed to NonNegativeInt", () => {
    const raw = {
      ok: true,
      cwd: "/repo",
      repo_root: "/repo",
      branch: "f",
      head_oid: "abc123",
      refs_revision: "1844674407370955161",
    };
    const decoded = parseFalqGitStatus(raw);
    const vcs = falqVcsStatusFromRich(decoded, decoded.summary);
    expect(typeof vcs.remote?.refsRevision).toBe("number");
    expect(vcs.remote?.refsRevision).toBeGreaterThan(0);

    const wsEvent = decodeFalqEvent("vcs_status_changed", {
      project_id: "p1",
      cwd: "/repo",
      branch: "f",
      refs_revision: "987654321012345",
    });
    expect(wsEvent?.event).toBe("vcs_status_changed");
  });

  it("parses Blood ThreadPrLink *_json fields into snapshot, stack, watch, and endedWatch", () => {
    const raw = parseFalqThreadPrLink({
      thread_id: "t1",
      host: "github.com",
      repository: "owner/repo",
      number: 7,
      url: "https://github.com/owner/repo/pull/7",
      repository_web_url: "https://github.com/owner/repo",
      source: "agent",
      linked_at_ms: 1_700_000_000_000,
      snapshot_json: JSON.stringify({ title: "Fix wire", state: "open", isDraft: false }),
      stack_json: JSON.stringify({ rootNumber: 7 }),
      watch_json: JSON.stringify({ startedAt: "2026-01-01T00:00:00Z", until: "merged" }),
      ended_watch_json: "",
    });
    const link = falqThreadPrLink(raw);
    expect(link?.snapshot).toMatchObject({ title: "Fix wire", state: "open" });
    expect(link?.stack).toMatchObject({ rootNumber: 7 });
    expect(link?.watch).toMatchObject({ until: "merged" });
    expect(link?.endedWatch).toBeUndefined();
  });
});
