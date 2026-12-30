import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId, ThreadId } from "@falq/contracts/baseSchemas";
import type { ProjectCloneListEvent } from "@falq/contracts/projectClone";
import { ProviderInstanceId } from "@falq/contracts/providerInstance";
import type { ProviderInstallState } from "@falq/contracts/providerSetup";
import { WS_METHODS } from "@falq/contracts/rpc";
import type { ScheduledTaskListResult } from "@falq/contracts/scheduledTask";
import type { DatabaseStorageStatus } from "@falq/contracts/settings";
import type { WorktreeSetupSnapshot } from "@falq/contracts/worktreeSetup";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { nextRoutineRun, readRoutineSchedule, writeRoutineSchedule } from "./routines.ts";
import { FalqTestServer, projectRow, threadRow } from "./falqTestServer.ts";
import { connect, driverLayer, eventually, followShell, T1 } from "./falqTestSession.ts";
import type { FalqSettingsStorage } from "./settings.ts";

type Session = Effect.Success<typeof connect>["session"];
type Client = Session["client"];

const withSession = <A, E>(
  server: FalqTestServer,
  test: (client: Client, session: Session) => Effect.Effect<A, E, Scope.Scope>,
  storage: FalqSettingsStorage | null = null,
) =>
  Effect.gen(function* () {
    const { session } = yield* connect;
    yield* session.initialConfig;
    return yield* test(session.client, session);
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server, null, storage)));

/** Everything a stream says, as it says it. */
const collect = <A, E>(stream: Stream.Stream<A, E>) =>
  Effect.gen(function* () {
    const seen: Array<A> = [];
    yield* stream.pipe(
      Stream.runForEach((item) => Effect.sync(() => void seen.push(item))),
      Effect.forkScoped,
    );
    return seen;
  });

const bodies = (server: FalqTestServer, route: string) =>
  server.requested(route).map(({ body }) => body);

const P1 = ProjectId.make("p1");

describe("a routine's schedule", () => {
  it("is read as the app's own kinds", () => {
    expect(readRoutineSchedule("every:90m", 0)).toEqual({ type: "interval", everyMs: 5_400_000 });
    expect(readRoutineSchedule("*/15 * * * *", 0)).toEqual({ type: "interval", everyMs: 900_000 });
    expect(readRoutineSchedule("5 * * * *", 0)).toEqual({ type: "interval", everyMs: 3_600_000 });
    expect(readRoutineSchedule("5 9 * * *", 0)).toEqual({ type: "fixed_time", timeOfDay: "09:05" });
    expect(readRoutineSchedule("0 18 * * 1-3,7", 0)).toEqual({
      type: "fixed_time",
      timeOfDay: "18:00",
      weekdays: [0, 1, 2, 3],
    });
    expect(readRoutineSchedule("once:0", 0)).toEqual({
      type: "once",
      runAt: "1970-01-01T00:00:00.000Z",
    });
    // A time without a zone is in the routine's own.
    expect(readRoutineSchedule("once:2026-01-01T10:00:00", 120)).toEqual({
      type: "once",
      runAt: "2026-01-01T08:00:00.000Z",
    });
  });

  it("is left alone when the app has no form for it", () => {
    for (const schedule of ["", "every:0s", "every:x", "once:soon", "0 9 1 * *", "*/7 * * * *"]) {
      expect(readRoutineSchedule(schedule, 0)).toBeNull();
    }
  });

  it("is written so that it reads back the same", () => {
    const schedules = [
      { type: "interval", everyMs: 60_000 },
      { type: "interval", everyMs: 7_200_000 },
      { type: "interval", everyMs: 90_000 },
      { type: "fixed_time", timeOfDay: "09:05" },
      { type: "fixed_time", timeOfDay: "23:59", weekdays: [1, 5] },
      { type: "once", runAt: "2026-01-01T08:00:00.000Z" },
    ] as const;
    for (const schedule of schedules) {
      expect(readRoutineSchedule(writeRoutineSchedule(schedule) ?? "", 0)).toEqual(schedule);
    }
    expect(writeRoutineSchedule({ type: "webhook", signature: null })).toBeNull();
  });

  it("tells the next run in the routine's own zone", () => {
    const friday = Date.parse("2026-12-25T10:00:00Z");
    const at = (weekdays?: ReadonlyArray<number>) => {
      const next = nextRoutineRun(
        { type: "fixed_time", timeOfDay: "11:30", ...(weekdays && { weekdays }) },
        60,
        friday,
      );
      return next === null ? null : new Date(next).toISOString();
    };
    expect(at()).toBe("2026-12-25T10:30:00.000Z");
    expect(at([1])).toBe("2026-12-28T10:30:00.000Z");
    expect(nextRoutineRun({ type: "interval", everyMs: 60_000 }, 0, friday + 1)).toBe(
      friday + 60_000,
    );
  });
});

describe("scheduled tasks", () => {
  const routine = (id: string, fields: object = {}) => ({
    id,
    name: `Task ${id}`,
    schedule: "every:1h",
    machine_id: "local",
    prompt: "check",
    last_hash: "",
    enabled: true,
    consecutive_failures: 0,
    updated_at: 1_000,
    watch_cmd: "",
    thread_id: "t1",
    timezone_offset_min: 0,
    last_output: "",
    ...fields,
  });
  const routines = (...rows: Array<ReturnType<typeof routine>>) => {
    const server = new FalqTestServer();
    let stored = rows;
    server.on("GET /api/v1/routines", () => ({ routines: stored }));
    server.on("POST /api/v1/routines", ({ body }) => {
      const row = body as ReturnType<typeof routine>;
      stored = [...stored.filter(({ id }) => id !== row.id), row];
      return { ok: true };
    });
    server.on("DELETE /api/v1/routines/r1", () => {
      stored = stored.filter(({ id }) => id !== "r1");
      return { ok: true };
    });
    server.on("POST /api/v1/routines/r1/run", () => ({ ok: true, turn_id: "x", thread_id: "t1" }));
    server.on("PATCH /api/v1/threads/t1", ({ body }) => ({
      ok: true,
      thread: threadRow("t1", body as object),
    }));
    server.on("POST /api/v1/threads", () => ({ ok: true }));
    return server;
  };
  const draft = {
    title: "Nightly",
    prompt: "Look at the build",
    enabled: true,
    schedule: { type: "interval" as const, everyMs: 3_600_000 },
    projectId: P1,
    workspaceStrategy: { type: "root" as const },
    modelSelection: { instanceId: ProviderInstanceId.make("adk"), model: "gpt" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };

  it.live("are Falq's routines, and follow what happens to them", () => {
    const server = routines(
      routine("r1", { consecutive_failures: 2 }),
      routine("monthly", { schedule: "0 9 1 * *" }),
    );
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const lists: ReadonlyArray<ScheduledTaskListResult> = yield* collect(
          client[WS_METHODS.scheduledTasksSubscribe]({}),
        );
        yield* eventually(() => expect(lists).toHaveLength(1));
        expect(lists[0]?.tasks).toMatchObject([
          {
            id: "r1",
            projectId: "p1",
            threadId: "t1",
            threadMode: "continue",
            schedule: { type: "interval", everyMs: 3_600_000 },
            lastRunStatus: "failed",
            lastRunAt: null,
          },
        ]);
        server.publish("app:events", "routine_fired", { routine_id: "r1", fired: true });
        yield* eventually(() => expect(lists.at(-1)?.tasks[0]?.lastRunAt).not.toBeNull());
        const id = ScheduledTaskId.make("r1");
        const { task } = yield* client[WS_METHODS.scheduledTasksSetEnabled]({ id, enabled: false });
        expect(task).toMatchObject({ enabled: false, nextRunAt: null });
        yield* client[WS_METHODS.scheduledTasksRunNow]({ id });
        expect(server.requested("POST /api/v1/routines/r1/run")).toHaveLength(1);
        yield* client[WS_METHODS.scheduledTasksDelete]({ id });
        yield* eventually(() => expect(lists.at(-1)?.tasks).toEqual([]));
      }),
    );
  });

  it.live("get a thread of their own, which carries the project and model", () => {
    const server = routines();
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const { task } = yield* client[WS_METHODS.scheduledTasksUpsert](draft);
        const [thread] = bodies(server, "POST /api/v1/threads") as Array<{ id: string }>;
        expect(thread).toMatchObject({ title: "Nightly", cwd: "/repo", model: "gpt" });
        expect(bodies(server, "POST /api/v1/routines")).toMatchObject([
          { name: "Nightly", schedule: "every:1h", thread_id: thread?.id, enabled: true },
        ]);
        expect(task).toMatchObject({ title: "Nightly", threadId: thread?.id, projectId: "p1" });
        // An edit keeps the thread, and takes the new model there.
        const edited = yield* client[WS_METHODS.scheduledTasksUpsert]({
          ...draft,
          id: task.id,
          prompt: "Again",
          threadId: T1,
        });
        expect(edited.task).toMatchObject({ id: task.id, prompt: "Again", threadId: "t1" });
        expect(bodies(server, "PATCH /api/v1/threads/t1")).toMatchObject([{ model: "gpt" }]);
      }),
    );
  });

  it.live("are refused on invalid edits and support fresh_session + gateScript", () => {
    const server = routines(routine("r1"));
    server.on("POST /api/v1/threads", () => ({ ok: true }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const refused = (change: object) =>
          client[WS_METHODS.scheduledTasksUpsert]({ ...draft, ...change }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        expect(yield* refused({ title: "Task r1" })).toContain("already named");
        expect(yield* refused({ id: "gone", requireExisting: true })).toContain("no longer");
        expect(server.requested("POST /api/v1/routines")).toHaveLength(0);

        const created = yield* client[WS_METHODS.scheduledTasksUpsert]({
          ...draft,
          title: "Fresh Guarded",
          threadMode: "fresh_session",
          gateScript: "test -f x",
        });
        expect(created.task.threadMode).toBe("fresh_session");
        expect(created.task.gateScript).toBe("test -f x");
        expect(bodies(server, "POST /api/v1/routines")).toMatchObject([
          {
            name: "Fresh Guarded",
            session_mode: "fresh",
            guard_command: "test -f x",
            interval_ms: 3_600_000,
          },
        ]);
      }),
    );
  });
});

describe("new projects", () => {
  it.live("are made by Falq and shown at once", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/projects/create-new", () => ({
      ok: true,
      project: projectRow("new", { name: "Site", cwd: "/home/u/Projects/Site" }),
    }));
    server.on("POST /api/v1/projects/ensure-scratch", () => ({
      ok: true,
      project: projectRow("scratch", { name: "Scratch", cwd: "/home/u/.falq/scratch" }),
      scratch_workspace_root: "/home/u/.falq/scratch",
    }));
    return withSession(server, (client, session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        expect(yield* client[WS_METHODS.projectsCreateNew]({ name: "Site" })).toEqual({
          projectId: "new",
          workspaceRoot: "/home/u/Projects/Site",
        });
        expect(yield* client[WS_METHODS.projectsEnsureScratch]({})).toEqual({
          projectId: "scratch",
        });
        yield* eventually(() => {
          const last = shell.items.findLast((item) => item.kind === "snapshot");
          expect(
            last?.kind === "snapshot" ? last.snapshot.projects.map(({ id }) => id) : [],
          ).toEqual(["p1", "new", "scratch"]);
        });
      }),
    );
  });

  it.live("say so when this Falq cannot make them", () =>
    withSession(new FalqTestServer(), (client) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(client[WS_METHODS.projectsEnsureScratch]({}));
        expect(error).toMatchObject({ _tag: "FalqRequestError", code: "unsupported" });
      }),
    ),
  );
});

describe("cloning a repository", () => {
  const input = {
    projectId: ProjectId.make("mine"),
    title: "Widgets",
    createdAt: "2026-01-01T00:00:00.000Z",
    destinationPath: "/home/u/code/widgets",
  };
  const cloning = () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/projects/clone", ({ body }) => {
      const { parent_dir: parent, name } = body as { parent_dir: string; name: string };
      return { ok: true, clone_id: "c1", path: `${parent}/${name}` };
    });
    server.on("POST /api/v1/projects/clone/c1/cancel", () => ({ ok: true }));
    server.on("POST /api/v1/projects", () => ({ ok: true }));
    server.on("DELETE /api/v1/projects/server-1", () => ({ ok: true }));
    return server;
  };
  const progress = (server: FalqTestServer, status: string, fields: object = {}) =>
    server.publish("app:events", "project_clone_progress", {
      clone_id: "c1",
      url: "https://example.com/acme/widgets.git",
      status,
      path: "/home/u/code/widgets",
      project_id: "",
      error: "",
      ...fields,
    });

  it.live("follows it until the project is there under the id the app chose", () => {
    const server = cloning();
    return withSession(server, (client, session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        const lists: ReadonlyArray<ProjectCloneListEvent> = yield* collect(
          client[WS_METHODS.subscribeProjectClones]({}),
        );
        const started = yield* client[WS_METHODS.projectCloneStart]({
          ...input,
          remoteUrl: "https://me:token@example.com/acme/widgets.git",
        });
        expect(started).toEqual({
          projectId: "mine",
          cwd: "/home/u/code/widgets",
          remoteUrl: "https://example.com/acme/widgets.git",
          repository: null,
        });
        expect(bodies(server, "POST /api/v1/projects/clone")).toEqual([
          {
            url: "https://me:token@example.com/acme/widgets.git",
            parent_dir: "/home/u/code",
            name: "widgets",
          },
        ]);
        progress(server, "cloning");
        yield* eventually(() =>
          expect(lists.at(-1)).toMatchObject([
            { projectId: "mine", phase: "running", stage: "receiving", endedAt: null },
          ]),
        );
        server.publish("app:events", "project_updated", {
          project: projectRow("server-1", { name: "widgets", cwd: "/home/u/code/widgets" }),
        });
        progress(server, "completed", { project_id: "server-1" });
        yield* eventually(() => expect(lists.at(-1)).toMatchObject([{ phase: "done" }]));
        yield* eventually(() => {
          expect(bodies(server, "POST /api/v1/projects")).toMatchObject([
            { id: "mine", name: "Widgets", cwd: "/home/u/code/widgets" },
          ]);
          expect(server.requested("DELETE /api/v1/projects/server-1")).toHaveLength(1);
          const last = shell.items.findLast((item) => item.kind === "snapshot");
          expect(
            last?.kind === "snapshot" ? last.snapshot.projects.map(({ id }) => id) : [],
          ).toEqual(["p1", "mine"]);
        });
      }),
    );
  });

  it.live("can be cancelled, fail and be tried again", () => {
    const server = cloning();
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const { projectId } = input;
        const lists: ReadonlyArray<ProjectCloneListEvent> = yield* collect(
          client[WS_METHODS.subscribeProjectClones]({}),
        );
        yield* client[WS_METHODS.projectCloneStart]({ ...input, repository: "acme/widgets" });
        expect(bodies(server, "POST /api/v1/projects/clone")).toMatchObject([
          { url: "https://github.com/acme/widgets.git" },
        ]);
        expect(yield* client[WS_METHODS.projectCloneCancel]({ projectId })).toEqual({
          applied: true,
        });
        progress(server, "failed", { error: "no such repository" });
        yield* eventually(() =>
          expect(lists.at(-1)).toMatchObject([{ phase: "failed", error: "no such repository" }]),
        );
        expect(yield* client[WS_METHODS.projectCloneCancel]({ projectId })).toEqual({
          applied: false,
        });
        expect(yield* client[WS_METHODS.projectCloneRetry]({ projectId })).toEqual({
          applied: true,
        });
        yield* eventually(() =>
          expect(lists.at(-1)).toMatchObject([{ phase: "running", error: null }]),
        );
        expect(server.requested("POST /api/v1/projects/clone")).toHaveLength(2);
      }),
    );
  });
});

describe("files and editors", () => {
  it.live("lists what git ignores below the asked folder", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/projects/p1/workspace/ignored-files", () => ({
      ok: true,
      paths: ["web/.env", "web/dist/a.js", ".env"],
      truncated: false,
    }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        expect(
          yield* client[WS_METHODS.projectsListIgnoredFiles]({ cwd: "/repo/web", query: "ENV" }),
        ).toEqual({ files: [{ path: ".env", byteLength: 0 }], truncated: false });
      }),
    );
  });

  it.live("describes paths inside a project and outside of all", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/projects/p1/workspace/metadata", ({ url }) => {
      const path = new URL(url, "http://falq.test").searchParams.get("path");
      return path === "a.ts"
        ? { ok: true, path, exists: true, is_file: true, size_bytes: 7 }
        : path === "src"
          ? { ok: true, path, exists: true, is_dir: true }
          : { ok: true, path, exists: false };
    });
    server.on("GET /api/v1/fs/browse", ({ url }) => {
      const path = new URL(url, "http://falq.test").searchParams.get("path") ?? "/home/u";
      return {
        path,
        entries: [{ name: "notes", path: "/home/u/notes", kind: "dir" }],
      };
    });
    return withSession(server, (client) =>
      Effect.gen(function* () {
        expect(
          yield* client[WS_METHODS.filesystemGetMetadata]({
            paths: ["/repo/a.ts", "/repo/src", "/repo/gone", "~/notes", "/home/u/other"],
          }),
        ).toEqual({
          entries: [
            { kind: "file", byteLength: 7 },
            { kind: "directory" },
            null,
            { kind: "directory" },
            null,
          ],
        });
      }),
    );
  });

  it.live("opens a file at its line in an editor Falq knows", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/shell/open-in-editor", () => ({ ok: true, editor: "code" }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const open = client[WS_METHODS.shellOpenInEditor];
        yield* open({ cwd: "/repo/a.ts", editor: "vscode", position: { line: 3 } });
        yield* open({ cwd: "/repo/a.ts:12:4", editor: "zed" });
        yield* open({ cwd: "/repo", editor: "cursor" });
        expect(bodies(server, "POST /api/v1/shell/open-in-editor")).toEqual([
          { path: "/repo/a.ts", editor: "code", line: 3 },
          { path: "/repo/a.ts", editor: "zed", line: 12 },
          { path: "/repo", editor: "cursor" },
        ]);
        yield* open({ cwd: "/repo", editor: "idea" });
        expect(bodies(server, "POST /api/v1/shell/open-in-editor").at(-1)).toEqual({
          path: "/repo",
          editor: "idea",
        });
      }),
    );
  });
});

describe("a worktree's branch and setup", () => {
  it.live("follows what is checked out, and looks again when asked", () => {
    const server = new FalqTestServer();
    let branch = "main";
    server.on("POST /api/v1/git/status", () => ({
      ok: true,
      summary: { branch, head_oid: "a", repo_root: "/repo" },
    }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const seen: ReadonlyArray<unknown> = yield* collect(
          client[WS_METHODS.subscribeVcsBranch]({ cwd: "/repo" }),
        );
        yield* eventually(() => expect(seen).toEqual([{ refName: "main", isRepo: true }]));
        branch = "next";
        server.publish("app:events", "vcs_status_changed", { cwd: "/repo" });
        yield* eventually(() => expect(seen.at(-1)).toEqual({ refName: "next", isRepo: true }));
        branch = "last";
        yield* client[WS_METHODS.vcsRefreshBranch]({ cwd: "/repo" });
        yield* eventually(() => expect(seen).toHaveLength(3));
        expect(seen.at(-1)).toEqual({ refName: "last", isRepo: true });
      }),
    );
  });

  it.live("shows what the script prints, and can end it", () => {
    const server = new FalqTestServer();
    server.projects = [projectRow("p1", { setup_script: "bun install\nbun run build" })];
    server.threads = [threadRow("t1", { cwd: "/repo.worktrees/x" })];
    server.on("DELETE /api/v1/terminals/acp-setup-1", () => ({ ok: true }));
    // Falq names the worktree, not always the thread.
    const setup = (status: string, fields: object = {}) =>
      server.publish("app:events", "worktree_setup", {
        project_id: "p1",
        path: "/repo",
        terminal_id: "acp-setup-1",
        thread_id: "",
        worktree_path: "/repo.worktrees/x",
        status,
        chunk: "",
        exit_code: null,
        error: "",
        ...fields,
      });
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const seen: ReadonlyArray<WorktreeSetupSnapshot | null> = yield* collect(
          client[WS_METHODS.subscribeWorktreeSetup]({ threadId: T1 }),
        );
        yield* eventually(() => expect(seen).toEqual([null]));
        setup("started");
        setup("output", { chunk: "\u001b[32mResolving\u001b[0m\r\nInst" });
        setup("output", { chunk: "alling\n" });
        yield* eventually(() => expect(seen).toHaveLength(4));
        expect(seen.at(-1)).toMatchObject({
          phase: "running",
          worktreePath: "/repo.worktrees/x",
          stages: [
            { id: "checkout", status: "done" },
            {
              id: "setup-script",
              status: "running",
              detail: "bun install",
              tail: ["Resolving", "Installing"],
            },
          ],
        });
        expect(yield* client[WS_METHODS.worktreeSetupCancel]({ threadId: T1 })).toEqual({
          cancelled: true,
        });
        // Falq then reports the killed script as failed.
        setup("failed", { exit_code: 137, error: "exit 137" });
        yield* eventually(() => expect(seen).toHaveLength(6));
        expect(seen.at(-1)).toMatchObject({ phase: "cancelled", error: null });
        expect(yield* client[WS_METHODS.worktreeSetupCancel]({ threadId: T1 })).toEqual({
          cancelled: false,
        });
      }),
    );
  });
});

describe("agents", () => {
  const CLAUDE = ProviderInstanceId.make("claude");
  const agents = () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/harnesses", () => ({
      harnesses: [
        { id: "adk", driver: "builtin", binary: "", installed: true, path: "" },
        { id: "claude", driver: "acp", binary: "claude", installed: true, path: "/bin/claude" },
      ],
    }));
    server.on("GET /api/v1/harnesses/status", () => ({
      harnesses: [{ harness_id: "claude", ok: true, version: "2.1.0" }],
    }));
    server.on("GET /api/v1/harnesses/claude/sessions", () => ({
      sessions: [
        { session_id: "s1", cwd: "/repo", title: "Fix it", updated_at: "2026-01-02T00:00:00Z" },
        { session_id: "s2", cwd: "/repo", title: "", updated_at: "" },
        { session_id: "s3", cwd: "/elsewhere", title: "Not here", updated_at: "" },
      ],
      next_cursor: "",
    }));
    server.on("POST /api/v1/threads", ({ body }) => {
      server.threads = [...server.threads, body as ReturnType<typeof threadRow>];
      return { ok: true };
    });
    server.on("POST /api/v1/harnesses/claude/sessions", ({ body }) => {
      const { thread_id: id, session_id: session } = body as Record<string, string>;
      server.threads = server.threads.map((row) =>
        row.id === id
          ? { ...row, provider_session_ids_json: JSON.stringify({ claude: session }) }
          : row,
      );
      return { ok: true, session_id: session, thread_id: id };
    });
    return server;
  };

  it.live("are installed, and offered once Falq knows them", () => {
    const server = agents();
    server.on("POST /api/v1/acp-registry/install", () => ({ ok: true }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const states: ReadonlyArray<ProviderInstallState> = yield* collect(
          client[WS_METHODS.providerInstallSubscribe]({ instanceId: CLAUDE }),
        );
        yield* eventually(() => expect(states).toHaveLength(1));
        yield* client[WS_METHODS.providerInstallStart]({ instanceId: CLAUDE });
        yield* eventually(() =>
          expect(states.map(({ phase }) => phase)).toEqual(["idle", "downloading", "succeeded"]),
        );
        expect(states.at(-1)?.installedVersion).toBe("2.1.0");
        const { providers } = yield* client[WS_METHODS.serverGetConfig]({});
        expect(providers.map(({ instanceId }) => instanceId)).toEqual(["adk", "claude"]);
      }),
    );
  });

  it.live("report an install that failed", () => {
    const server = agents();
    server.on("POST /api/v1/acp-registry/install", () => ({ ok: false, error: "disk full" }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          client[WS_METHODS.providerInstallStart]({ instanceId: CLAUDE }),
        );
        expect(error).toMatchObject({ _tag: "ProviderSetupError", detail: "disk full" });
      }),
    );
  });

  it.live("hand over the conversations they keep, each once", () => {
    const server = agents();
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const scan = yield* client[WS_METHODS.agentSessionsScan]({});
        expect(scan.candidates).toMatchObject([
          {
            path: "/repo",
            projectId: "p1",
            sources: ["claudeAgent"],
            threadCount: 2,
            lastActiveAt: "2026-01-02T00:00:00.000Z",
            alreadyImported: false,
          },
        ]);
        const importAll = client[WS_METHODS.agentSessionsImport]({ projectId: P1 });
        expect(yield* importAll).toEqual({ importedCount: 2, skippedCount: 0 });
        expect(yield* importAll).toEqual({ importedCount: 0, skippedCount: 2 });
        expect(server.threads.map(({ title }) => title)).toEqual([
          "Thread t1",
          "Fix it",
          "Imported conversation",
        ]);
        const listed = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
          instanceId: CLAUDE,
          projectId: P1,
        });
        expect(listed.sessions.map(({ importedThreadId }) => importedThreadId)).toEqual([
          server.threads[1]?.id,
          server.threads[2]?.id,
          null,
        ]);
      }),
    );
  });

  it.live("leave no thread behind when they refuse", () => {
    const server = agents();
    server.on("POST /api/v1/harnesses/claude/sessions", () => ({ ok: false, error: "busy" }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          client[WS_METHODS.serverImportAcpRegistrySession]({
            instanceId: CLAUDE,
            projectId: P1,
            sessionId: "s1",
          }),
        );
        expect(error.message).toBe("busy");
        const [made] = bodies(server, "POST /api/v1/threads") as Array<{ id: string }>;
        expect(server.requested(`DELETE /api/v1/threads/${made?.id}`)).toHaveLength(1);
      }),
    );
  });
});

describe("MCP servers", () => {
  it.live("are the ones whose tools Falq has, and can be signed in to", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/mcp/tools", () => ({
      lazy_mode: false,
      total_tools: 3,
      exposed_tools: [
        { server: "linear", name: "list" },
        { server: "github", name: "pr" },
        { server: "linear", name: "get" },
      ],
    }));
    server.on("POST /api/v1/mcp/linear/oauth/start", () => ({
      ok: true,
      authorize_url: "https://linear.app/oauth",
      state: "s",
      error: "",
    }));
    server.on("GET /api/v1/mcp/linear/oauth/callback", () => ({ ok: true }));
    server.on("DELETE /api/v1/vault/mcp%3Aoauth%3Alinear", () => ({ ok: true }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const { servers } = yield* client[WS_METHODS.mcpGatewayServers]({});
        expect(servers.map(({ name }) => name)).toEqual(["github", "linear"]);
        expect(yield* client[WS_METHODS.mcpGatewaySignInStart]({ server: "linear" })).toEqual({
          authorizationUrl: "https://linear.app/oauth",
        });
        const complete = (callbackUrl: string) =>
          client[WS_METHODS.mcpGatewaySignInComplete]({ server: "linear", callbackUrl });
        yield* complete("http://localhost/callback?code=c1&state=s");
        expect(server.requested("GET /api/v1/mcp/linear/oauth/callback")[0]?.path).toContain(
          "?code=c1&state=s",
        );
        const denied = yield* Effect.flip(complete("http://localhost/callback?error=denied"));
        expect(denied).toMatchObject({ _tag: "ProviderMcpSignInError", detail: "denied" });
        yield* client[WS_METHODS.mcpGatewaySignOut]({ server: "linear" });
        expect(server.requested("DELETE /api/v1/vault/mcp%3Aoauth%3Alinear")).toHaveLength(1);
      }),
    );
  });
});

describe("storage", () => {
  it.live("tells the database's size, again once space is reclaimed", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/storage/stats", () => ({ total_bytes: 100, reclaimable_bytes: 40 }));
    server.on("POST /api/v1/storage/reclaim", () => ({ total_bytes: 60, reclaimable_bytes: 0 }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const seen: ReadonlyArray<DatabaseStorageStatus | null> = yield* collect(
          client[WS_METHODS.serverGetDatabaseStorage]({}),
        );
        yield* eventually(() =>
          expect(seen).toMatchObject([{ databaseBytes: 100, reclaimableBytes: 40 }]),
        );
        yield* client[WS_METHODS.serverReclaimDatabaseSpace]({});
        yield* eventually(() =>
          expect(seen.at(-1)).toMatchObject({ databaseBytes: 60, reclaimableBytes: 0 }),
        );
      }),
    );
  });

  it.live("is unknown on a server that does not tell", () =>
    withSession(new FalqTestServer(), (client) =>
      Effect.gen(function* () {
        const seen = yield* client[WS_METHODS.serverGetDatabaseStorage]({}).pipe(Stream.runCollect);
        expect([...seen]).toEqual([null]);
      }),
    ),
  );
});

describe("the app's settings", () => {
  const memory = () => {
    const kept = new Map<string, string>();
    return {
      kept,
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    };
  };

  it.live("stay in the browser and come back with the next page", () => {
    const storage = memory();
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      yield* withSession(
        server,
        (client) =>
          Effect.gen(function* () {
            const seen: ReadonlyArray<unknown> = yield* collect(
              client[WS_METHODS.subscribeServerConfig]({}),
            );
            yield* eventually(() => expect(seen).toHaveLength(1));
            const settings = yield* client[WS_METHODS.serverUpdateSettings]({
              patch: { defaultRuntimeMode: "auto", threadGroupsEnabled: true },
            });
            expect(settings).toMatchObject({
              defaultRuntimeMode: "auto",
              threadGroupsEnabled: true,
            });
            yield* eventually(() =>
              expect(seen.at(-1)).toMatchObject({
                config: { settings: { threadGroupsEnabled: true } },
              }),
            );
          }),
        storage,
      );
      yield* withSession(
        server,
        (client) =>
          Effect.gen(function* () {
            expect(yield* client[WS_METHODS.serverGetSettings]({})).toMatchObject({
              defaultRuntimeMode: "auto",
              providerInstances: { adk: { enabled: true } },
            });
          }),
        storage,
      );
    });
  });

  it.live("accepts full ServerSettings keys without refusal", () => {
    const storage = memory();
    return withSession(
      new FalqTestServer(),
      (client) =>
        Effect.gen(function* () {
          const settings = yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { threadGroupsEnabled: true, enableDeviceSupport: true },
          });
          expect(settings.threadGroupsEnabled).toBe(true);
          expect(settings.enableDeviceSupport).toBe(true);
          expect(storage.kept.size).toBe(1);
        }),
      storage,
    );
  });

  it.live("start over when what the browser kept cannot be read", () => {
    const storage = memory();
    storage.getItem = () => '{"defaultRuntimeMode":"whatever"}';
    return withSession(
      new FalqTestServer(),
      (client) =>
        Effect.gen(function* () {
          const settings = yield* client[WS_METHODS.serverGetSettings]({});
          expect(settings.defaultRuntimeMode).not.toBe("whatever");
        }),
      storage,
    );
  });
});

describe("a pasted secret", () => {
  it.live("goes to Falq's vault", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/vault/set", () => ({ ok: true }));
    return withSession(server, (client) =>
      Effect.gen(function* () {
        const { file } = yield* client[WS_METHODS.secretsStorePasted]({
          threadId: ThreadId.make("t1"),
          value: "hunter2",
        });
        const [stored] = bodies(server, "POST /api/v1/vault/set") as Array<{ key: string }>;
        expect(stored).toMatchObject({ value: "hunter2" });
        expect(file).toBe(`vault:${stored?.key}`);
      }),
    );
  });
});
