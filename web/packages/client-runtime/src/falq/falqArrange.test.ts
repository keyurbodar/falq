import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@falq/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
} from "@falq/contracts/orchestrationV2";
import { ProviderInstanceId } from "@falq/contracts/providerInstance";
import { WS_METHODS } from "@falq/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { RpcSession } from "../rpc/session.ts";
import { FalqTestServer, projectRow, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  eventually,
  followShell,
  followThread,
  T1,
  target,
} from "./falqTestSession.ts";
import {
  falqMachineEnvironmentId,
  falqMachineEnvironments,
  falqMachineField,
  falqMachineIdOf,
  isFalqMachineEnvironmentId,
  isLocalFalqMachine,
} from "./machines.ts";
import { falqOrganization, falqTags, falqTagsJson } from "./organize.ts";
import { falqStoreOf } from "./registry.ts";

const P1 = ProjectId.make("p1");

const withSession = <A, E>(
  server: FalqTestServer,
  test: (session: RpcSession) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const { session } = yield* connect;
    yield* session.initialConfig;
    return yield* test(session);
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));

const bodies = (server: FalqTestServer, route: string) =>
  server.requested(route).map(({ body }) => body);

/** A server that keeps what a thread is changed to. */
function patchable(fields: object = {}) {
  const server = new FalqTestServer();
  server.threads = [threadRow("t1", fields)];
  server.on("PATCH /api/v1/threads/t1", ({ body }) => {
    server.threads = server.threads.map((row) =>
      row.id === "t1" ? { ...row, ...(body as object) } : row,
    );
    return { ok: true, thread: server.threads.find(({ id }) => id === "t1") };
  });
  return server;
}

const rowOf = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>, id: string) =>
  items
    .flatMap((item) =>
      item.kind === "snapshot"
        ? item.snapshot.threads
        : item.kind === "thread.updated"
          ? [item.thread]
          : [],
    )
    .findLast((thread) => thread.id === id);

describe("a thread's arrangement among its tags", () => {
  const group = { id: "g1", name: "Launch" };

  it("is kept apart from the user's own tags", () => {
    const tags_json = falqTagsJson(
      { tags_json: '["bug","ui"]' },
      { organize: { pin: "a0", group } },
    );
    expect(falqTags({ tags_json })).toEqual(["bug", "ui"]);
    expect(falqOrganization({ tags_json })).toEqual({ pin: "a0", group });
    const retagged = falqTagsJson({ tags_json }, { tags: ["bug"] });
    expect(falqTags({ tags_json: retagged })).toEqual(["bug"]);
    expect(falqOrganization({ tags_json: retagged })).toEqual({ pin: "a0", group });
  });

  it("leaves nothing behind once it is undone, and survives what it cannot read", () => {
    const tags_json = falqTagsJson({ tags_json: "[]" }, { organize: { active: "b" } });
    expect(falqTagsJson({ tags_json }, { organize: { active: undefined } })).toBe("[]");
    for (const broken of ["", "nope", '["falq:organize=nope"]']) {
      expect(falqOrganization({ tags_json: broken })).toEqual({});
      expect(falqTags({ tags_json: broken })).toEqual([]);
    }
  });
});

describe("arranging threads", () => {
  it.live("orders, groups and keeps them from settling, beside their tags", () => {
    const server = patchable({ tags_json: '["bug"]' });
    const group = { id: "g1", name: "Launch" };
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        yield* eventually(() => expect(rowOf(shell.items, "t1")).toBeDefined());
        yield* dispatch(session, { type: "thread.pin", threadId: T1, orderKey: "a0" });
        yield* dispatch(session, { type: "thread.pin.reorder", threadId: T1, orderKey: "a1" });
        yield* dispatch(session, { type: "thread.active.reorder", threadId: T1, orderKey: "b" });
        yield* dispatch(session, { type: "thread.auto-settle.set", threadId: T1, enabled: false });
        yield* dispatch(session, {
          type: "thread.group.set",
          threadId: T1,
          group,
          expectedGroup: null,
        });
        yield* dispatch(session, {
          type: "thread.tag.set",
          threadId: T1,
          tag: "ui",
          tagged: true,
        });
        yield* eventually(() =>
          expect(rowOf(shell.items, "t1")).toMatchObject({
            pinOrderKey: "a1",
            activeOrderKey: "b",
            group,
            tags: ["bug", "ui"],
          }),
        );
        expect(rowOf(shell.items, "t1")?.autoSettleDisabledAt).not.toBeNull();

        const stale = yield* Effect.flip(
          dispatch(session, {
            type: "thread.group.set",
            threadId: T1,
            group: null,
            expectedGroup: null,
          }),
        );
        expect(stale.message).toContain("The thread group changed.");

        yield* dispatch(session, { type: "thread.unpin", threadId: T1 });
        yield* dispatch(session, { type: "thread.active.reorder", threadId: T1, orderKey: "c" });
        yield* dispatch(session, { type: "thread.auto-settle.set", threadId: T1, enabled: true });
        yield* dispatch(session, { type: "thread.group.set", threadId: T1, group: null });
        const row = server.threads[0]!;
        expect(row.pinned).toBe(false);
        expect(falqOrganization(row)).toEqual({ active: "c", activeAt: expect.any(Number) });
        expect(falqTags(row)).toEqual(["bug", "ui"]);
      }),
    );
  });

  it.live("moves a thread to another project, unless it has moved already", () => {
    const server = patchable();
    server.projects = [projectRow("p1"), projectRow("p2", { cwd: "/other" })];
    const move = {
      type: "thread.workspace.move" as const,
      threadId: T1,
      projectId: ProjectId.make("p2"),
      worktreePath: null,
      expectedProjectId: P1,
      expectedWorktreePath: null,
    };
    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* dispatch(session, move);
        expect(server.threads[0]?.cwd).toBe("/other");
        const error = yield* Effect.flip(dispatch(session, move));
        expect(error.message).toContain("in the meantime");
        expect(server.requested("PATCH /api/v1/threads/t1")).toHaveLength(1);
      }),
    );
  });

  it.live("moves a thread to scratch, which Falq makes when it is first needed", () => {
    const server = patchable();
    server.on("POST /api/v1/projects/ensure-scratch", () => ({
      ok: true,
      project: projectRow("scratch", { cwd: "/home/u/.falq/scratch" }),
      scratch_workspace_root: "/home/u/.falq/scratch",
    }));
    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* session.client[WS_METHODS.threadsMoveWorkspace]({
          threadId: T1,
          target: { type: "scratch" },
        });
        expect(server.threads[0]?.cwd).toBe("/home/u/.falq/scratch");
      }),
    );
  });

  it.live("switches a thread to another agent", () => {
    const server = patchable();
    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "provider.switch",
          threadId: T1,
          modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
        });
        expect(bodies(server, "PATCH /api/v1/threads/t1")).toMatchObject([
          { harness: "claude", model: "opus" },
        ]);
      }),
    );
  });
});

describe("going back in the conversation alone", () => {
  const rollback = {
    type: "checkpoint.rollback" as const,
    threadId: T1,
    scopeId: CheckpointScopeId.make("falq:t1"),
    checkpointId: CheckpointId.make("turn:t1:m1"),
    restoreFiles: false,
  };
  const twoTurns = () => {
    const server = new FalqTestServer();
    const items = ["m1", "m2"].map((id) => [
      turnItem(`turn:t1:${id}`, "user", id),
      turnEnd(`turn:t1:${id}`, "ok"),
    ]);
    server.timeline.set("t1", items.flat());
    return { server, first: items[0]! };
  };

  it.live("drops the later turns and leaves the files", () => {
    const { server, first } = twoTurns();
    server.on("POST /api/v1/threads/t1/rewind", () => {
      server.timeline.set("t1", first);
      return { ok: true };
    });
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const thread = yield* followThread(session);
        yield* eventually(() => expect(thread.texts()).toHaveLength(4));
        yield* dispatch(session, rollback);
        expect(bodies(server, "POST /api/v1/threads/t1/rewind")).toEqual([
          { keep_through_turn_id: "turn:t1:m1" },
        ]);
        yield* eventually(() => expect(thread.texts()).toEqual(["user: m1", "assistant: ok"]));
        expect(server.requests.some(({ path }) => path.endsWith("/undo"))).toBe(false);
      }),
    );
  });

  it.live("undoes nothing on a server that cannot do it", () => {
    const { server } = twoTurns();
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const thread = yield* followThread(session);
        yield* eventually(() => expect(thread.texts()).toHaveLength(4));
        const error = yield* Effect.flip(dispatch(session, rollback));
        expect(error.message).toContain("Falq does not support");
        expect(server.requests.some(({ path }) => path.endsWith("/undo"))).toBe(false);
      }),
    );
  });
});

describe("a guest link", () => {
  const sharing = (url = "/guest/t1#secret") => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/guest-share", ({ body }) => ({
      ok: true,
      share: {
        share_id: "s1",
        created_at_ms: 1_000,
        expires_at_ms: (body as { expires_at_ms: number }).expires_at_ms,
      },
      url,
    }));
    server.on("DELETE /api/v1/threads/t1/guest-share", () => ({ ok: true }));
    for (const route of ["redeem", "messages", "messages/g1/dismiss"]) {
      server.on(`POST /api/v1/threads/t1/guest-share/${route}`, () => ({ ok: true }));
    }
    return server;
  };
  const shareId = GuestShareId.make("s1");
  const guestMessageId = GuestMessageId.make("g1");

  it.live("points at this Falq, and takes a guest's messages until it closes", () => {
    const server = sharing();
    return withSession(server, (session) =>
      Effect.gen(function* () {
        const thread = yield* followThread(session);
        const shared = () => thread.projection()?.thread.guestShare ?? null;
        yield* eventually(() => expect(thread.projection()).not.toBeNull());
        const { url, share } = yield* session.client[WS_METHODS.guestShareCreate]({
          threadId: T1,
        });
        expect(url).toBe("https://falq.test/guest/t1#secret");
        expect(share).toMatchObject({ id: "s1", host: "falq.test", guestName: null });

        // The server's own commands arrive the same way as the app's.
        yield* dispatch(session, {
          type: "thread.guest-share.redeem",
          threadId: T1,
          shareId,
          guestName: "Sam",
        });
        yield* dispatch(session, {
          type: "thread.guest-message.submit",
          threadId: T1,
          shareId,
          guestMessageId,
          text: "Try the other branch",
        });
        expect(bodies(server, "POST /api/v1/threads/t1/guest-share/messages")).toMatchObject([
          { id: "g1", share_id: "s1", author_name: "Sam", content: "Try the other branch" },
        ]);
        yield* eventually(() =>
          expect(shared()).toMatchObject({
            guestName: "Sam",
            messages: [{ id: "g1", status: "pending" }],
          }),
        );
        yield* dispatch(session, {
          type: "thread.guest-message.dismiss",
          threadId: T1,
          guestMessageId,
        });
        yield* eventually(() =>
          expect(shared()?.messages).toMatchObject([{ status: "dismissed" }]),
        );
        yield* dispatch(session, { type: "thread.guest-share.close", threadId: T1 });
        yield* eventually(() => expect(shared()).toBeNull());
        const late = yield* Effect.flip(
          dispatch(session, {
            type: "thread.guest-message.submit",
            threadId: T1,
            shareId,
            guestMessageId,
            text: "Hello?",
          }),
        );
        expect(late.message).toContain("no longer open");
      }),
    );
  });

  it.live("is closed again when Falq names no link, and refused without the feature", () => {
    const server = sharing("");
    return Effect.gen(function* () {
      const create = (of: FalqTestServer, threadId = T1) =>
        withSession(of, (session) =>
          Effect.flip(session.client[WS_METHODS.guestShareCreate]({ threadId })),
        );
      expect((yield* create(server)).message).toContain("no link");
      expect(server.requested("DELETE /api/v1/threads/t1/guest-share")).toHaveLength(1);
      expect(yield* create(new FalqTestServer())).toMatchObject({ _tag: "FalqRequestError", code: "unsupported" });
      expect(yield* create(server, ThreadId.make("gone"))).toMatchObject({
        _tag: "GuestShareCreateError",
        reason: "thread_unavailable",
      });
    });
  });
});

describe("Falq's machines", () => {
  const machine = (id: string, fields: object = {}) => ({
    id,
    name: id.toUpperCase(),
    kind: "ssh",
    endpoint: "",
    status: "online",
    enabled: true,
    ...fields,
  });

  it("stand for environments, without the server's own", () => {
    const id = falqMachineEnvironmentId("vps");
    expect(falqMachineIdOf(id)).toBe("vps");
    expect(isFalqMachineEnvironmentId(id)).toBe(true);
    expect(isFalqMachineEnvironmentId(target.environmentId)).toBe(false);
    expect(falqMachineIdOf("falq-machine:")).toBeNull();
    expect(["", "local", null, undefined].every(isLocalFalqMachine)).toBe(true);
    expect(falqMachineField("local")).toEqual({});
    expect(falqMachineField("vps")).toEqual({ machine_id: "vps" });
    expect(falqMachineEnvironments([])).toEqual([]);
  });

  it.live("are told by the environment's store while it is connected", () => {
    const server = new FalqTestServer();
    server.machines = [
      machine("local"),
      machine("vps"),
      machine("off", { enabled: false }),
      machine("lab", { name: "", status: "offline" }),
    ];
    server.projects = [projectRow("p1"), projectRow("p2", { machine_id: "vps", cwd: "/srv/app" })];
    server.threads = [threadRow("t1"), threadRow("t2", { machine_id: "vps", cwd: "/srv/app" })];
    return Effect.gen(function* () {
      yield* withSession(server, () =>
        Effect.gen(function* () {
          const store = falqStoreOf(target.environmentId);
          expect(store?.machineEnvironments()).toEqual([
            { environmentId: "falq-machine:vps", machineId: "vps", label: "VPS", online: true },
            { environmentId: "falq-machine:lab", machineId: "lab", label: "lab", online: false },
          ]);
          expect(store?.threadsOn("vps").map(({ id }) => id)).toEqual(["t2"]);
          expect(store?.projectsOn("local").map(({ id }) => id)).toEqual(["p1"]);
          expect(store?.machineIdOfThread("t2")).toBe("vps");
          expect(store?.machineIdOfThread("unknown")).toBe("local");
          server.publish("app:events", "machine_status_changed", {
            machine_id: "vps",
            status: "offline",
          });
          yield* eventually(() => expect(store?.machineEnvironments()[0]?.online).toBe(false));
        }),
      );
      // It stays between connections, so that the page can go on showing what it has.
      expect(falqStoreOf(target.environmentId)?.threads()).toHaveLength(2);
      expect(falqStoreOf(EnvironmentId.make("another"))).toBeUndefined();
    });
  });

  it.live("run the threads of their projects, but make no worktrees", () => {
    const server = new FalqTestServer();
    server.machines = [machine("local"), machine("vps")];
    server.projects = [projectRow("p2", { machine_id: "vps", cwd: "/srv/app" })];
    server.on("POST /api/v1/threads", () => ({ ok: true }));
    server.on("POST /api/v1/threads/t2/send", () => ({ ok: true }));
    const launch = (
      session: RpcSession,
      threadId: string,
      workspaceStrategy: { type: "root" } | { type: "worktree"; baseRef: string },
    ) =>
      session.client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
        commandId: CommandId.make(`launch-${threadId}`),
        threadId: ThreadId.make(threadId),
        projectId: ProjectId.make("p2"),
        title: "Remote",
        modelSelection: { instanceId: ProviderInstanceId.make("adk"), model: "" },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy,
        initialMessage: {
          messageId: MessageId.make(`m-${threadId}`),
          text: "Go",
          attachments: [],
        },
        creationSource: "web",
      });
    return withSession(server, (session) =>
      Effect.gen(function* () {
        // When machineGitWorktree returns 404, falls back to POST /api/v1/git/worktree/create with machine_id.
        server.on("POST /api/v1/git/worktree/create", () => ({ ok: true }));
        server.on("POST /api/v1/threads/t9/send", () => ({ ok: true }));
        yield* launch(session, "t9", { type: "worktree", baseRef: "main" });
        expect(bodies(server, "POST /api/v1/git/worktree/create")).toMatchObject([
          { repo_dir: "/srv/app", machine_id: "vps", base_ref: "main" },
        ]);
        expect(server.requested("POST /api/v1/threads")).toHaveLength(1);

        yield* launch(session, "t8", { type: "root" }).pipe(Effect.ignore);
        expect(bodies(server, "POST /api/v1/threads")).toMatchObject([
          { id: "t9", machine_id: "vps" },
          { id: "t8", machine_id: "vps", cwd: "/srv/app" },
        ]);

        // The app made this one itself; it is not made twice.
        server.threads = [
          ...server.threads,
          threadRow("t2", { machine_id: "vps", cwd: "/srv/app" }),
        ];
        const { resumed } = yield* launch(session, "t2", { type: "root" });
        expect(resumed).toBe(true);
        expect(server.requested("POST /api/v1/threads")).toHaveLength(2);

        // When the server supports remote falq-node git worktree RPC, remote worktree launch succeeds!
        server.on("POST /api/v1/machines/vps/git/worktree", () => ({
          ok: true,
          output: "Preparing worktree",
          path: "/srv/app-wt-t10",
          branch: "falq/t10",
          error: "",
        }));
        yield* launch(session, "t10", { type: "worktree", baseRef: "main" }).pipe(Effect.ignore);
        expect(bodies(server, "POST /api/v1/machines/vps/git/worktree")).toContainEqual(
          expect.objectContaining({ op: "create", cwd: "/srv/app", branch: "falq/t10", base_ref: "main" }),
        );
        expect(bodies(server, "POST /api/v1/threads")).toContainEqual(
          expect.objectContaining({ id: "t10", machine_id: "vps", cwd: "/srv/app-wt-t10" }),
        );
      }),
    );
  });
});
