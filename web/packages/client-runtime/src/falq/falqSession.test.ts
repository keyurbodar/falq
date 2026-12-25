import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { TerminalAttachStreamEvent } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as Connectivity from "../connection/connectivity.ts";
import { PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Wakeups from "../connection/wakeups.ts";
import { FalqTestServer, queuedRow, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  entry,
  eventually,
  followShell,
  followThread,
  message,
  T1,
  target,
  turnRow,
} from "./falqTestSession.ts";
import { falqDescriptor } from "./mapping.ts";
import { makeFalqTransport } from "./session.ts";
import { BoundedSet, FalqStore, LruMap } from "./store.ts";
import { decodeFalqEvent, FalqBootstrap } from "./wire.ts";
import * as Schema from "effect/Schema";

describe("connecting the primary environment to Falq", () => {
  it.live("goes through the driver without touching a T3 endpoint", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { prepared, session } = yield* connect;
      const config = yield* session.initialConfig;
      expect(config.providers.map(({ instanceId }) => instanceId)).toEqual(["adk"]);
      expect(prepared).toMatchObject({
        transport: "falq",
        socketUrl: "wss://falq.test/ws",
        httpAuthorization: null,
        environmentId: "falq-falq-test",
      });
      expect(new Set(server.requests.map(({ path }) => path))).toEqual(
        new Set(["/api/v1/bootstrap"]),
      );
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(1);
      expect(server.sockets).toHaveLength(1);
      expect(server.sockets[0]?.calls("subscribe").map(({ params }) => params)).toEqual([
        { channel: "app:events" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("sends the saved key on every request and on the socket", () => {
    const server = new FalqTestServer();
    server.key = "k3y";
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;
      expect(server.sockets[0]?.protocols).toContain("falq.bearer.k3y");
      expect(server.sockets[0]?.url).not.toContain("k3y");
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server, "k3y")));
  });

  it.live("stops at a refused key without opening a socket on a cold probe", () => {
    const server = new FalqTestServer();
    server.key = "k3y";
    const coldTarget = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("unknown"),
      label: "Falq",
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    });
    const transport = makeFalqTransport({
      bearerToken: Effect.succeed(Option.some("wrong")),
      fetch: server.fetch,
      webSocket: server.webSocket,
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(transport.prepare(coldTarget));
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });
      expect(server.sockets).toHaveLength(0);
    });
  });

  it.live("rejects a refused key on zero-probe reload boot", () => {
    const server = new FalqTestServer();
    server.key = "k3y";
    return Effect.gen(function* () {
      const error = yield* Effect.flip(connect);
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server, "wrong")));
  });

  it.live("uses a key that is saved while it asks without one", () => {
    const server = new FalqTestServer();
    server.key = "k3y";
    let saved = Option.none<string>();
    const coldTarget = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("unknown"),
      label: "Falq",
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    });
    const transport = makeFalqTransport({
      bearerToken: Effect.sync(() => saved),
      fetch: ((url: string, init?: RequestInit) => {
        const reply = server.fetch(url, init);
        saved = Option.some("k3y");
        return reply;
      }) as typeof fetch,
    });
    return Effect.gen(function* () {
      const prepared = yield* transport.prepare(coldTarget);
      expect(prepared.httpAuthorization).toEqual({ _tag: "Bearer", token: "k3y" });
    });
  });

  it.effect("ends a session whose server stops answering pings", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const [socket] = server.sockets;
      yield* TestClock.adjust("10 seconds");
      yield* eventually(() => expect(socket?.calls("ping")).toHaveLength(1));
      socket!.onSend = () => {};
      yield* TestClock.adjust("10 seconds");
      yield* TestClock.adjust("20 seconds");
      expect(yield* Effect.flip(session.closed)).toMatchObject({ reason: "timeout" });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

const supervised = (server: FalqTestServer) =>
  Effect.gen(function* () {
    const supervisor = yield* EnvironmentSupervisor.make(entry, { initiallyDesired: true });
    const live = (sockets: number) =>
      eventually(() => {
        expect(server.sockets).toHaveLength(sockets);
        expect(server.sockets.at(-1)?.calls("subscribe").length).toBeGreaterThan(0);
      }).pipe(
        Effect.andThen(
          SubscriptionRef.changes(supervisor.session).pipe(
            Stream.filter(Option.isSome),
            Stream.runHead,
          ),
        ),
        Effect.map((session) => Option.getOrThrow(Option.flatten(session))),
      );
    return { live };
  });
const supervisedLayer = (server: FalqTestServer) =>
  Layer.mergeAll(
    driverLayer(server),
    Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
    Wakeups.layer({ changes: Stream.never }),
  );

describe("staying current with Falq", () => {
  it.live("follows app events without reading the bootstrap again", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const shell = yield* followShell(session);
      yield* eventually(() => expect(shell.status("t1")).toBe("idle"));
      const turnId = "turn:t1:steer:3:3";
      server.publish("app:events", "turn_started", { turn_id: turnId, thread_id: "t1" });
      yield* eventually(() => expect(shell.status("t1")).toBe("running"));
      server.publish("app:events", "approval_pending", {
        thread_id: "t1",
        turn_id: turnId,
        call_id: "c",
        tool: "bash",
      });
      yield* eventually(() => expect(shell.status("t1")).toBe("waiting"));
      server.publish("app:events", "turn_settled", { turn_id: turnId, phase: "done" });
      yield* eventually(() => expect(shell.status("t1")).toBe("completed"));
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("reconnects once and resumes from its cursor when a connection drops", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { live } = yield* supervised(server);
      yield* live(1);
      server.publish("app:events", "thread_updated", { thread: threadRow("t1") });
      server.restart();
      server.publish("app:events", "thread_updated", {
        thread: threadRow("t1", { title: "Renamed meanwhile" }),
      });
      const session = yield* live(2);
      const shell = yield* followShell(session);
      yield* eventually(() => {
        const [first] = shell.items;
        expect(first?.kind === "snapshot" && first.snapshot.threads[0]?.title).toBe(
          "Renamed meanwhile",
        );
      });
      expect(server.sockets[1]?.calls("subscribe")[0]?.params).toEqual({
        channel: "app:events",
        epoch: "epoch-1",
        offset: 1,
      });
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(supervisedLayer(server)));
  });

  it.live("reads the bootstrap exactly once more after the server restarts", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { live } = yield* supervised(server);
      yield* live(1);
      server.restart("epoch-2");
      server.threads = [threadRow("t2")];
      server.publish("app:events", "thread_updated", { thread: threadRow("t2") });
      const session = yield* live(2);
      yield* session.ready;
      const shell = yield* followShell(session);
      yield* eventually(() => expect(shell.status("t2")).toBe("idle"));
      expect(shell.status("t1")).toBeUndefined();
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(2);
      expect(server.sockets).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(supervisedLayer(server)));
  });

  it.live("reads the bootstrap once more when its place in the history is gone", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { live } = yield* supervised(server);
      yield* live(1);
      server.publish("app:events", "thread_updated", { thread: threadRow("t1") });
      server.restart();
      for (let i = 0; i < 5; i += 1) {
        server.publish("app:events", "thread_updated", { thread: threadRow("t1") });
      }
      server.trim("app:events", 1);
      const session = yield* live(2);
      yield* session.ready;
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(2);
      server.publish("app:events", "turn_started", { turn_id: "turn:t1:x", thread_id: "t1" });
      const shell = yield* followShell(session);
      yield* eventually(() => expect(shell.status("t1")).toBe("running"));
    }).pipe(Effect.scoped, Effect.provide(supervisedLayer(server)));
  });
});

describe("a Falq thread across connections", () => {
  const TURN = "turn:t1:a";
  /** What the turn did while nobody listened. */
  const finish = (server: FalqTestServer) => {
    server.pending = [];
    server.timeline.set("t1", [
      turnItem(TURN, "user", "look"),
      turnItem(TURN, "tool_call", "{}", { id: "call", call_id: "c1", name: "grep" }),
      turnItem(TURN, "tool_result", "a.ts:1:x", { id: "result", call_id: "c1", name: "grep" }),
      turnEnd(TURN, "seen"),
    ]);
  };
  const cases = [
    {
      name: "restarted",
      drop: (server: FalqTestServer) => server.restart("epoch-2"),
    },
    {
      name: "no longer holds what was missed",
      drop: (server: FalqTestServer) => {
        server.restart();
        for (let index = 0; index < 5; index += 1) {
          server.publish("thread:t1", "text_delta", { text: "." });
        }
        server.publish("thread:t1", "turn_settled", { turn_id: TURN, phase: "done", text: "seen" });
        server.trim("thread:t1", 1);
      },
    },
  ];
  for (const { name, drop } of cases) {
    it.live(`reads its timeline again when the server ${name}`, () => {
      const server = new FalqTestServer();
      server.timeline.set("t1", [turnItem(TURN, "user", "look")]);
      server.pending = [turnRow(TURN, { prompt: "look" })];
      return Effect.gen(function* () {
        const { live } = yield* supervised(server);
        const before = yield* followThread(yield* live(1));
        yield* eventually(() => expect(before.runs()).toEqual(["running"]));
        server.publish("thread:t1", "text_delta", { text: "hal" });
        finish(server);
        drop(server);
        const after = yield* followThread(yield* live(2));
        yield* eventually(() => {
          expect(after.runs()).toEqual(["completed"]);
          expect(after.texts()).toEqual(["user: look", "assistant: seen"]);
          expect(JSON.stringify(after.projection()?.turnItems)).toContain("a.ts");
        });
      }).pipe(Effect.scoped, Effect.provide(supervisedLayer(server)));
    });
  }
});

describe("a Falq thread", () => {
  it.live("opens with its history and a turn already running, then streams", () => {
    const server = new FalqTestServer();
    server.timeline.set("t1", [
      turnItem("turn:t1:a", "user", "first"),
      turnEnd("turn:t1:a", "one"),
      turnItem("turn:t1:b", "user", "second"),
    ]);
    server.pending = [turnRow("turn:t1:b", { prompt: "second" })];
    server.publish("thread:t1", "text_delta", { text: "tw" });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() =>
        expect(thread.texts()).toEqual([
          "user: first",
          "assistant: one",
          "user: second",
          "assistant: tw",
        ]),
      );
      server.publish("thread:t1", "text_delta", { text: "o" });
      server.publish("thread:t1", "turn_settled", {
        turn_id: "turn:t1:b",
        phase: "done",
        text: "two",
      });
      yield* eventually(() => {
        expect(thread.texts()?.at(-1)).toBe("assistant: two");
        expect(thread.runs()).toEqual(["completed", "completed"]);
      });
      expect(server.sockets[0]?.calls("subscribe").map(({ params }) => params)).toEqual([
        { channel: "app:events" },
        { channel: "thread:t1" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  const TURN = "turn:t1:a";
  const calls = [
    turnItem(TURN, "user", "look"),
    turnItem(TURN, "tool_call", '{"path":"a.ts"}', {
      id: `${TURN}:call:c1`,
      call_id: "c1",
      name: "read_file",
    }),
    turnItem(TURN, "tool_result", "the file", {
      id: `${TURN}:result:c1`,
      call_id: "c1",
      name: "read_file",
      meta_json: '{"blocked":false}',
    }),
  ];
  const publishCall = (server: FalqTestServer) => {
    server.publish("thread:t1", "tool_started", {
      call_id: "c1",
      name: "read_file",
      args_json: '{"path":"a.ts"}',
    });
    server.publish("thread:t1", "tool_finished", {
      call_id: "c1",
      name: "read_file",
      output: "the file",
    });
  };
  const settle = { turn_id: TURN, thread_id: "t1", phase: "done", text: "seen" };
  const shown = (thread: { projection: () => { turnItems: ReadonlyArray<object> } | null }) =>
    JSON.stringify(
      thread
        .projection()
        ?.turnItems.map((item) => ({ ...item, updatedAt: 0, completedAt: 0, startedAt: 0 })),
    );

  it.live("looks the same after a reload as it did while it streamed", () => {
    const server = new FalqTestServer();
    server.timeline.set("t1", calls.slice(0, 1));
    server.pending = [turnRow(TURN, { prompt: "look" })];
    return Effect.gen(function* () {
      const live = yield* Effect.gen(function* () {
        const thread = yield* followThread((yield* connect).session);
        yield* eventually(() => expect(thread.runs()).toEqual(["running"]));
        publishCall(server);
        yield* eventually(() => expect(shown(thread)).toContain("the file"));
        server.publish("thread:t1", "turn_settled", settle);
        yield* eventually(() => expect(thread.runs()).toEqual(["completed"]));
        return { items: shown(thread), texts: thread.texts() };
      }).pipe(Effect.scoped);
      server.pending = [];
      server.timeline.set("t1", [...calls, turnEnd(TURN, "seen")]);
      server.trim("thread:t1", 0);
      const thread = yield* followThread((yield* connect).session);
      yield* eventually(() => expect(thread.texts()).toEqual(live.texts));
      expect(shown(thread)).toBe(live.items);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("reads a long history page by page", () => {
    const server = new FalqTestServer();
    server.timeline.set(
      "t1",
      Array.from({ length: 300 }, (_, index) => [
        turnItem(`turn:t1:${index}`, "user", `q${index}`),
        turnEnd(`turn:t1:${index}`, `a${index}`),
      ]).flat(),
    );
    return Effect.gen(function* () {
      const thread = yield* followThread((yield* connect).session);
      yield* eventually(() => expect(thread.runs()).toHaveLength(300));
      expect(thread.texts()?.at(-1)).toBe("assistant: a299");
      expect(
        server.requested("GET /api/v1/threads/t1/timeline").map(({ path }) => path.split("?")[1]),
      ).toEqual(["after_seq=0&limit=500", "after_seq=500&limit=500"]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live(
    "shows the cards that still wait after a reload, and names the files of a message",
    () => {
      const server = new FalqTestServer();
      server.timeline.set("t1", [turnItem(TURN, "user", "go", { attachment_ids_json: '["b1"]' })]);
      server.on(
        "GET /api/v1/blobs/b1/raw",
        () =>
          new Response("x", {
            status: 206,
            headers: { "content-type": "image/png", "content-range": "bytes 0-0/12" },
          }),
      );
      server.pending = [turnRow(TURN, { prompt: "go", pending_call_id: "c1" })];
      server.cards = [
        {
          thread_id: "t1",
          turn_id: TURN,
          call_id: "c1",
          kind: "approval",
          payload_json: '{"tool":"bash","args_json":"{\\"command\\":\\"ls\\"}"}',
          created_at: 3_500,
        } as never,
      ];
      return Effect.gen(function* () {
        const thread = yield* followThread((yield* connect).session);
        yield* eventually(() => {
          expect(thread.runs()).toEqual(["waiting"]);
          expect(thread.projection()?.runtimeRequests).toMatchObject([
            { id: "c1", status: "pending" },
          ]);
          expect(thread.projection()?.messages[0]?.attachments).toMatchObject([
            { type: "image", id: "b1", mimeType: "image/png", sizeBytes: 12 },
          ]);
        });
      }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
    },
  );

  it.live("sends, steers, queues and stops through Falq's endpoints", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/send", ({ body }) => ({
      ok: true,
      turn_id: `turn:t1:${(body as { op_id: string }).op_id}`,
      phase: "running",
    }));
    server.on("POST /api/v1/threads/t1/steer", () => ({
      ok: true,
      steered: true,
      turn_id: "turn:t1:m1",
    }));
    server.on("POST /api/v1/threads/t1/queue", ({ body }) => {
      const row = queuedRow("q1", (body as { content: string }).content);
      server.publish("thread:t1", "queue_updated", { thread_id: "t1", items: [row] });
      return row;
    });
    server.on("POST /api/v1/threads/t1/abort", () => ({ ok: true }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.texts()).toEqual([]));

      yield* dispatch(session, message("m1", "go"));
      server.publish("app:events", "turn_started", { turn_id: "turn:t1:m1", thread_id: "t1" });
      yield* eventually(() => expect(thread.runs()).toEqual(["running"]));
      yield* dispatch(session, {
        ...message("m2", "left a bit"),
        dispatchMode: { type: "steer_active", targetRunId: RunId.make("turn:t1:m1") },
      });
      yield* dispatch(session, {
        ...message("m3", "then this"),
        dispatchMode: { type: "queue_after_active" },
      });
      yield* eventually(() => {
        expect(thread.runs()).toEqual(["running", "queued"]);
        expect(thread.texts()).toEqual(
          expect.arrayContaining(["user: go", "user: left a bit", "user: then this"]),
        );
      });
      yield* session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: T1,
      });
      expect(
        server.requests
          .filter(({ method }) => method === "POST")
          .map(({ path, body }) => [path.split("/").at(-1), body]),
      ).toEqual([
        ["send", expect.objectContaining({ prompt: "go", op_id: "m1", sync: false })],
        ["steer", { prompt: "left a bit", op_id: "m2" }],
        ["queue", expect.objectContaining({ content: "then this", attachments_json: "[]" })],
        ["abort", { hold_queue: true }],
      ]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("takes a message back when Falq refuses it", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/send", () => ({ ok: false, error: "queue is full" }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.texts()).toEqual([]));
      const error = yield* Effect.flip(dispatch(session, message("m1", "go")));
      expect(error).toMatchObject({ message: "queue is full" });
      const now = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId: T1,
      });
      expect(now.messages).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("creates a thread in its project's folder and starts it", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads", ({ body }) => {
      server.threads.push(body as (typeof server.threads)[number]);
      return { ok: true };
    });
    server.on("POST /api/v1/threads/t9/send", () => {
      server.pending = [turnRow("turn:t9:m1", { thread_id: "t9", prompt: "go" })];
      server.timeline.set("t9", [turnItem("turn:t9:m1", "user", "go", { thread_id: "t9" })]);
      return { ok: true, turn_id: "turn:t9:m1", phase: "running" };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const launched = yield* session.client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
        commandId: CommandId.make("launch"),
        projectId: ProjectId.make("p1"),
        threadId: ThreadId.make("t9"),
        title: "Fix it",
        modelSelection: { instanceId: ProviderInstanceId.make("adk"), model: "openai/gpt" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: MessageId.make("m1"), text: "go", attachments: [] },
      });
      expect(launched).toMatchObject({ threadId: "t9", resumed: false });
      expect(launched.projection.messages.map(({ text }) => text)).toEqual(["go"]);
      expect(server.requested("POST /api/v1/threads")[0]?.body).toMatchObject({
        id: "t9",
        title: "Fix it",
        cwd: "/repo",
        harness: "adk",
        model: "openai/gpt",
        interaction_mode: "approval-required",
      });
      expect(server.requested("POST /api/v1/threads/t9/send")[0]?.body).toMatchObject({
        prompt: "go",
        op_id: "m1",
        model: "openai/gpt",
        interaction_mode: "approval-required",
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("keeps the first message of a thread whose turn fails at once", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/send", () => {
      const turn_id = "turn:t1:m1";
      server.publish("thread:t1", "turn_settled", { turn_id, phase: "failed", error: "no agent" });
      return { ok: true, turn_id, phase: "running" };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* dispatch(session, message("m1", "go"));
      const thread = yield* followThread(session);
      yield* eventually(() => {
        expect(thread.texts()).toEqual(["user: go"]);
        expect(thread.runs()).toEqual(["failed"]);
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

describe("the app's requests", () => {
  it.live("type into a terminal that shares one socket between panels", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { client } = (yield* connect).session;
      const key = { threadId: "t1", terminalId: "term-1" };
      const events: Array<TerminalAttachStreamEvent> = [];
      const attach = client[WS_METHODS.terminalAttach]({
        ...key,
        cwd: "/repo",
        rows: 24,
        cols: 80,
      });
      yield* attach.pipe(
        Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
        Effect.forkScoped,
      );
      // The app takes no keys and draws nothing until the terminal is running.
      yield* eventually(() =>
        expect(events).toMatchObject([{ type: "snapshot", snapshot: { status: "running" } }]),
      );
      const socket = server.sockets[1]!;
      expect(socket.url).toBe(
        "wss://falq.test/ws/terminals/t1--term-1?cwd=%2Frepo&rows=24&cols=80",
      );
      yield* client[WS_METHODS.terminalWrite]({ ...key, data: "ls\r" });
      yield* eventually(() => expect(socket.sent).toEqual(['{"type":"input","data":"ls\\r"}']));
      socket.receive(new TextEncoder().encode("a.ts").buffer);
      yield* eventually(() =>
        expect(events.at(-1)).toMatchObject({ type: "output", data: "a.ts" }),
      );
      const second = yield* attach.pipe(Stream.runHead);
      expect(Option.getOrThrow(second)).toMatchObject({ snapshot: { history: "a.ts" } });
      expect(server.sockets).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("stop with a clear error where Falq has no such feature", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { client } = (yield* connect).session;
      const before = server.requests.length;
      const error = yield* Effect.flip(
        client[WS_METHODS.serverUpdateSettings]({ patch: { enableDeviceSupport: true } }),
      );
      expect(error).toMatchObject({ _tag: "FalqUnsupportedError" });
      expect(server.requests).toHaveLength(before);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("fetches attachment metadata when a live queue_updated brings unknown blobs", () => {
    const server = new FalqTestServer();
    server.on(
      "GET /api/v1/blobs/b9/raw",
      () =>
        new Response("x", {
          status: 206,
          headers: { "content-type": "image/png", "content-range": "bytes 0-0/42" },
        }),
    );
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.texts()).toEqual([]));
      server.publish("thread:t1", "queue_updated", {
        thread_id: "t1",
        items: [queuedRow("q9", "with pic", { attachments_json: '["b9"]' })],
      });
      yield* eventually(() => {
        expect(thread.projection()?.messages[0]?.attachments).toMatchObject([
          { type: "image", id: "b9", mimeType: "image/png", sizeBytes: 42 },
        ]);
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("notifies config subscribers when machine_status_changed arrives", () => {
    const server = new FalqTestServer();
    server.machines = [
      { id: "m1", name: "Builder", endpoint: "https://m1.test", status: "online", enabled: true },
    ];
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const updates: Array<unknown> = [];
      yield* session.subscribeServerConfig({}).pipe(
        Stream.runForEach((event) => Effect.sync(() => void updates.push(event))),
        Effect.forkScoped,
      );
      yield* eventually(() => expect(updates).toHaveLength(1));
      server.publish("app:events", "machine_status_changed", {
        machine_id: "m1",
        status: "offline",
      });
      yield* eventually(() => expect(updates).toHaveLength(2));
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("retries finding an unknown turn after a transient pendingTurns failure", () => {
    const server = new FalqTestServer();
    let pendingCalls = 0;
    let failPending = false;
    server.on("GET /api/v1/turns/pending", () => {
      pendingCalls += 1;
      if (failPending) return new Response("unavailable", { status: 503 });
      return { turns: server.pending, pending_requests: server.cards };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.texts()).toEqual([]));
      const before = pendingCalls;
      failPending = true;
      server.publish("thread:t1", "text_delta", { text: "hel" });
      yield* eventually(() => expect(pendingCalls).toBe(before + 1));
      // Let the 503 rejection settle and clear the in-flight lookup flag before the next delta.
      yield* Effect.sleep("20 millis");
      failPending = false;
      server.pending = [turnRow("turn:t1:remote", { prompt: "from elsewhere" })];
      server.publish("thread:t1", "text_delta", { text: "lo" });
      yield* eventually(() =>
        expect(thread.texts()).toEqual(["user: from elsewhere", "assistant: hello"]),
      );
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

describe("FalqStore live frames and bounded caches", () => {
  const makeStore = () => {
    const descriptor = falqDescriptor("https://falq.test", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
    });
    const store = new FalqStore(descriptor, () => 1_000);
    store.applyBootstrap(
      Schema.decodeUnknownSync(FalqBootstrap)({
        epoch: "e1",
        sequence: 1,
        threads: [threadRow("t1")],
        machines: [{ id: "m1", name: "M1", status: "online" }],
      }),
      [],
    );
    return store;
  };

  it("routes btw_delta, btw_done, worktree_setup and machine_status_changed to listeners", () => {
    const store = makeStore();
    const model = store.openModel("t1")!;
    const btwEvents: Array<string> = [];
    const modelBtwEvents: Array<string> = [];
    const setupEvents: Array<string> = [];
    const machineEvents: Array<string> = [];
    store.listenBtw(({ threadId, event, state }) =>
      btwEvents.push(`${threadId}:${event.event}:${state.status}:${state.answer}`),
    );
    model.listenBtw((event, state) => modelBtwEvents.push(`${event.event}:${state.answer}`));
    store.listenWorktreeSetup((state) =>
      setupEvents.push(`${state.threadId}:${state.status}:${state.worktreePath}`),
    );
    store.listenMachines((machines) =>
      machineEvents.push(machines.map((m) => `${m.id}=${m.status}`).join(",")),
    );

    model.apply(
      decodeFalqEvent("btw_delta", {
        thread_id: "t1",
        topic_id: "top1",
        turn_id: "btw1",
        delta: "Part 1 ",
      })!,
    );
    model.apply(
      decodeFalqEvent("btw_done", {
        thread_id: "t1",
        topic_id: "top1",
        turn_id: "btw1",
        status: "complete",
        answer: "Part 1 Part 2",
        inject_text: "note",
        error: "",
      })!,
    );
    store.applyEvent(
      decodeFalqEvent("worktree_setup", {
        thread_id: "t1",
        worktree_path: "/repo.worktrees/wt1",
        status: "ready",
        error: "",
      })!,
      { epoch: "e1", offset: 2 },
    );
    store.applyEvent(
      decodeFalqEvent("machine_status_changed", { machine_id: "m1", status: "offline" })!,
      { epoch: "e1", offset: 3 },
    );

    expect(btwEvents).toEqual([
      "t1:btw_delta:streaming:Part 1 ",
      "t1:btw_done:complete:Part 1 Part 2",
    ]);
    expect(modelBtwEvents).toEqual(["btw_delta:Part 1 ", "btw_done:Part 1 Part 2"]);
    expect(model.btwTurn("btw1")).toMatchObject({
      status: "complete",
      answer: "Part 1 Part 2",
      injectText: "note",
    });
    expect(setupEvents).toEqual(["t1:ready:/repo.worktrees/wt1"]);
    expect(store.worktreeSetup("t1")).toMatchObject({
      worktreePath: "/repo.worktrees/wt1",
      status: "ready",
    });
    expect(model.worktreeSetup).toMatchObject({ worktreePath: "/repo.worktrees/wt1" });
    expect(machineEvents).toEqual(["m1=online", "m1=offline"]);
  });

  it("caps unclaimed turn events at 500 by evicting oldest entries", () => {
    const store = makeStore();
    const model = store.openModel("t1")!;
    for (let i = 0; i < 600; i += 1) {
      model.apply(decodeFalqEvent("text_delta", { text: `${i},` })!);
    }
    model.start("turn:t1:late", { text: "go", atMs: 1_000 });
    const textPart = model.turns[0]?.parts.find((part) => part.kind === "text");
    expect(textPart?.kind === "text" ? textPart.text.startsWith("100,") : false).toBe(true);
    expect(textPart?.kind === "text" ? textPart.text.endsWith("599,") : false).toBe(true);
  });

  it("bounds LruMap and BoundedSet to their max capacity", () => {
    const lru = new LruMap<string, number>(3);
    lru.set("a", 1).set("b", 2).set("c", 3);
    // Touch "a" so "b" becomes least recently used.
    expect(lru.get("a")).toBe(1);
    lru.set("d", 4);
    expect([...lru.keys()]).toEqual(["c", "a", "d"]);

    const set = new BoundedSet<string>(3);
    set.add("a").add("b").add("c").add("d");
    expect([...set]).toEqual(["b", "c", "d"]);
  });
});
