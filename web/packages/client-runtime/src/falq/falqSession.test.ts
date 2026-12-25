import { describe, expect, it, vi } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { TerminalAttachStreamEvent } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import { PrimaryConnectionTarget } from "../connection/model.ts";
import { ConnectionResolver } from "../connection/resolver.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Wakeups from "../connection/wakeups.ts";
import { type RpcSession, RpcSessionFactory } from "../rpc/session.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
  type ThreadStreamState,
} from "../state/threadStream.ts";
import { FalqTestServer, threadRow } from "./falqTestServer.ts";
import { falqEnvironmentId } from "./mapping.ts";
import { makeFalqTransport } from "./session.ts";

const BASE = "https://falq.test/";
const T1 = ThreadId.make("t1");

const target = new PrimaryConnectionTarget({
  environmentId: falqEnvironmentId(BASE),
  label: "Falq",
  httpBaseUrl: BASE,
  wsBaseUrl: "wss://falq.test/",
});
const entry: ConnectionCatalogEntry = { target, profile: Option.none(), enabled: true };

/** Any use of a T3 server's own transport is a defect here. */
const forbidden = (what: string) => () => Effect.die(new Error(`T3's ${what} was used.`));
const noT3 = Layer.mergeAll(
  Layer.succeed(
    ConnectionResolver,
    ConnectionResolver.of({
      prepare: forbidden("connection resolver"),
      prepareForUpdate: forbidden("connection resolver"),
    }),
  ),
  Layer.succeed(RpcSessionFactory, RpcSessionFactory.of({ connect: forbidden("RPC session") })),
  Layer.succeed(
    RemoteEnvironmentAuthorization,
    RemoteEnvironmentAuthorization.of({
      authorizeBearer: forbidden("remote authorization"),
      authorizeDpop: forbidden("remote authorization"),
      authorizeDirectDpop: forbidden("remote authorization"),
      authorizeDirectDpopHttp: forbidden("remote authorization"),
      authorizeDpopHttp: forbidden("remote authorization"),
      rememberCheckedDescriptor: forbidden("remote authorization"),
      renewDpopBeforeExpiry: forbidden("remote authorization"),
    }),
  ),
  FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, () => {
        throw new Error("T3's HTTP client was used.");
      }),
    ),
  ),
);

const driverLayer = (server: FalqTestServer, key: string | null = null) =>
  ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        noT3,
        Layer.succeed(
          ConnectionDriver.PrimaryConnectionTransport,
          makeFalqTransport({
            bearerToken: Effect.succeed(Option.fromNullishOr(key)),
            fetch: server.fetch,
            webSocket: server.webSocket,
          }),
        ),
      ),
    ),
  );

const connect = Effect.gen(function* () {
  const driver = yield* ConnectionDriver.ConnectionDriver;
  return yield* driver.connect(entry, () => Effect.void);
});

const eventually = (check: () => void) => Effect.promise(() => vi.waitFor(check, { interval: 5 }));

const turnRow = (id: string, fields: object = {}) => ({
  id,
  thread_id: "t1",
  op_id: "",
  phase: "running",
  prompt: "do it",
  created_at: 3_000,
  updated_at: 3_000,
  ...fields,
});

/** Follows the sidebar's rows, as the app's shell state does. */
const followShell = Effect.fnUntraced(function* (session: RpcSession) {
  const items: Array<OrchestrationV2ShellStreamItem> = [];
  yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
    Stream.runForEach((item) => Effect.sync(() => void items.push(item))),
    Effect.forkScoped,
  );
  return {
    items,
    snapshots: () => items.filter((item) => item.kind === "snapshot").length,
    status: (id: string) => {
      const row = items
        .flatMap((item) =>
          item.kind === "snapshot"
            ? item.snapshot.threads
            : item.kind === "thread.updated"
              ? [item.thread]
              : [],
        )
        .findLast((thread) => thread.id === id);
      return row?.status;
    },
  };
});

const followThread = Effect.fnUntraced(function* (session: RpcSession, threadId = T1) {
  let state: ThreadStreamState = initialThreadStreamState;
  yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
    threadId,
    acceptTextDeltas: true,
  }).pipe(
    Stream.runForEach((item) =>
      Effect.sync(() => {
        state = applyThreadStreamItem(state, item);
      }),
    ),
    Effect.forkScoped,
  );
  return {
    texts: () => state.projection?.messages.map(({ role, text }) => `${role}: ${text}`),
    runs: () => state.projection?.runs.map(({ status }) => status),
    projection: () => state.projection,
  };
});

const dispatch = (
  session: RpcSession,
  command: Omit<Extract<OrchestrationV2Command, { type: "message.dispatch" }>, "commandId">,
) =>
  session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
    ...command,
    commandId: CommandId.make(crypto.randomUUID()),
  });

const message = (id: string, text: string) => ({
  type: "message.dispatch" as const,
  threadId: T1,
  messageId: MessageId.make(id),
  text,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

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
        new Set(["/api/v1/health", "/api/v1/turns/pending", "/api/v1/bootstrap"]),
      );
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(1);
      expect(server.sockets).toHaveLength(1);
      expect(server.sockets[0]?.calls("subscribe").map(({ params }) => params)).toEqual([
        { channel: "app:events", epoch: "epoch-1", offset: 0 },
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

  it.live("stops at a refused key without opening a socket", () => {
    const server = new FalqTestServer();
    server.key = "k3y";
    return Effect.gen(function* () {
      const error = yield* Effect.flip(connect);
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });
      expect(server.sockets).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server, "wrong")));
  });

  it.live("uses a key that is saved while it asks without one", () => {
    const server = new FalqTestServer();
    server.key = "k3y";
    let saved = Option.none<string>();
    const transport = makeFalqTransport({
      bearerToken: Effect.sync(() => saved),
      fetch: ((url: string, init?: RequestInit) => {
        const reply = server.fetch(url, init);
        saved = Option.some("k3y");
        return reply;
      }) as typeof fetch,
    });
    return Effect.gen(function* () {
      const prepared = yield* transport.prepare(target);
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

describe("a Falq thread", () => {
  const stored = (id: string, author: string, text: string) => ({
    id,
    thread_id: "t1",
    author,
    text,
    created_at: 1_500,
  });

  it.live("opens with its history and a turn already running, then streams", () => {
    const server = new FalqTestServer();
    server.stored.set("t1", [
      stored("turn:t1:a:u", "user", "first"),
      stored("turn:t1:a:a", "assistant", "one"),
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
        { channel: "app:events", epoch: "epoch-1", offset: 0 },
        { channel: "thread:t1" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("finds the steers of a turn it joined once the turn is over", () => {
    const server = new FalqTestServer();
    const id = "turn:t1:b";
    server.pending = [turnRow(id, { prompt: "go" })];
    server.publish("thread:t1", "text_delta", { text: "Hello." });
    server.publish("thread:t1", "text_delta", { text: "Hel" });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.texts()).toEqual(["user: go", "assistant: Hello.Hel"]));
      server.stored.set("t1", [
        stored(`${id}:u`, "user", "go"),
        stored(`${id}:s0`, "user", "again"),
        stored(`${id}:a`, "assistant", "Hello."),
      ]);
      server.publish("thread:t1", "text_delta", { text: "lo." });
      server.publish("thread:t1", "turn_settled", { turn_id: id, phase: "done", text: "Hello." });
      yield* eventually(() =>
        expect(thread.texts()).toEqual([
          "user: go",
          "assistant: Hello.",
          "user: again",
          "assistant: Hello.",
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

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
        ["steer", { prompt: "left a bit" }],
        ["send", expect.objectContaining({ prompt: "then this", op_id: "m3" })],
        ["abort", undefined],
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
  it.live("read and write files through the project that holds the folder", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/workspace/grep", () => ({
      matches: [{ path: "web/a.ts", line: 2, column: 1, snippet: "Tab tab" }],
    }));
    server.on("GET /api/v1/workspace/file", () => ({
      ok: true,
      path: "web/a.ts",
      content: "x",
      size_bytes: 1,
    }));
    server.on("PUT /api/v1/workspace/file", () => ({ ok: true }));
    return Effect.gen(function* () {
      const { client } = (yield* connect).session;
      const found = yield* client[WS_METHODS.projectsSearchContents]({
        cwd: "/repo/web",
        query: "tab",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(found.matches).toEqual([
        {
          path: "a.ts",
          lineNumber: 2,
          lineContent: "Tab tab",
          matchRanges: [
            { start: 0, end: 3 },
            { start: 4, end: 7 },
          ],
        },
      ]);
      const file = yield* client[WS_METHODS.projectsReadFile]({
        cwd: "/repo/web",
        relativePath: "a.ts",
      });
      expect(file).toMatchObject({ contents: "x", exists: true });
      yield* client[WS_METHODS.projectsWriteFile]({
        cwd: "/repo/web",
        relativePath: "a.ts",
        contents: "y",
      });
      expect(server.requested("PUT /api/v1/workspace/file")[0]?.body).toEqual({
        project_id: "p1",
        path: "web/a.ts",
        content: "y",
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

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

  it.live("show uncommitted changes, and refuse comparisons Falq cannot make", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/git/diff", ({ body }) => ({
      ok: true,
      patch: (body as { staged: boolean }).staged
        ? ""
        : "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n",
    }));
    return Effect.gen(function* () {
      const { client } = (yield* connect).session;
      const { sources } = yield* client[WS_METHODS.reviewGetDiffPreview]({
        cwd: "/repo",
        sourceKind: "branch-range",
      });
      expect(sources).toMatchObject([
        {
          kind: "branch-range",
          baseRef: "HEAD",
          files: [{ path: "a", additions: 1, deletions: 1 }],
        },
      ]);
      const error = yield* Effect.flip(
        client[WS_METHODS.reviewGetDiffPreview]({ cwd: "/repo", baseRef: "main" }),
      );
      expect(error).toMatchObject({ _tag: "FalqUnsupportedError" });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("stop with a clear error where Falq has no such feature", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { client } = (yield* connect).session;
      const before = server.requests.length;
      const error = yield* Effect.flip(client[WS_METHODS.filesystemBrowse]({ partialPath: "/" }));
      expect(error).toMatchObject({ _tag: "FalqUnsupportedError" });
      expect(server.requests).toHaveLength(before);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});
