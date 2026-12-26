import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { FalqTestServer, queuedRow, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  eventually,
  followShell,
  followThread,
  message,
  T1,
  turnRow,
} from "./falqTestSession.ts";

const TURN = "turn:t1:m1";
const RUN = RunId.make(TURN);
const T2 = ThreadId.make("t2");

/** A server whose thread `t1` has a turn running. */
function runningServer() {
  const server = new FalqTestServer();
  server.timeline.set("t1", [turnItem(TURN, "user", "go")]);
  server.pending = [turnRow(TURN, { prompt: "go" })];
  return server;
}

/** Runs `test` on a session of `server` with `t1` open. */
const onThread = <A, E>(
  server: FalqTestServer,
  test: (opened: {
    readonly session: Effect.Success<typeof connect>["session"];
    readonly thread: Effect.Success<ReturnType<typeof followThread>>;
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const { session } = yield* connect;
    const thread = yield* followThread(session);
    yield* eventually(() => expect(thread.projection()).not.toBeNull());
    return yield* test({ session, thread });
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));

const bodies = (server: FalqTestServer, route: string) =>
  server.requested(route).map(({ body }) => body);

/** Falq's queue endpoints over `server.queues`, which tell `t1`'s channel of each change. */
function serveQueue(server: FalqTestServer, ...contents: ReadonlyArray<string>) {
  server.queues.set(
    "t1",
    contents.map((content, index) => queuedRow(`q${index + 1}`, content, { position: index + 1 })),
  );
  const change = (items: ReturnType<typeof server.queues.get>) => {
    server.queues.set("t1", items ?? []);
    server.publish("thread:t1", "queue_updated", { thread_id: "t1", items });
    return { items };
  };
  const rows = () => server.queues.get("t1") ?? [];
  for (const { id } of rows()) {
    server.on(`PATCH /api/v1/threads/t1/queue/${id}`, ({ body }) => {
      const patch = body as { content?: string; reorder?: boolean; before_id?: string };
      const edited = rows().map((row) =>
        row.id === id ? { ...row, content: patch.content ?? row.content } : row,
      );
      if (patch.reorder !== true) return change(edited);
      const moved = edited.find((row) => row.id === id)!;
      const others = edited.filter((row) => row.id !== id);
      const before = others.findIndex((row) => row.id === patch.before_id);
      return change(others.toSpliced(before === -1 ? others.length : before, 0, moved));
    });
    server.on(`DELETE /api/v1/threads/t1/queue/${id}`, () => {
      change(rows().filter((row) => row.id !== id));
      return { ok: true };
    });
  }
  return { change, rows };
}

describe("follow-ups", () => {
  const queued = (thread: { projection: () => { runs: ReadonlyArray<{ id: string }> } | null }) =>
    thread
      .projection()
      ?.runs.map(({ id }) => id)
      .filter((id) => id.startsWith("turn:t1:q"));
  const queuedRun = (id: string) => RunId.make(`turn:t1:${id}`);

  it.live("show in order, and are edited, moved and cancelled", () => {
    const server = runningServer();
    serveQueue(server, "one", "two", "three");
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        expect(queued(thread)).toEqual(["turn:t1:q1", "turn:t1:q2", "turn:t1:q3"]);
        expect(thread.projection()?.runs.at(-1)).toMatchObject({
          status: "queued",
          queuePosition: 3,
          queueHeld: false,
        });
        yield* dispatch(session, {
          type: "queued-run.edit",
          threadId: T1,
          runId: queuedRun("q2"),
          text: "2",
        });
        yield* eventually(() => expect(thread.texts()).toContain("user: 2"));
        yield* dispatch(session, {
          type: "queued-run.reorder",
          threadId: T1,
          runId: queuedRun("q3"),
          beforeRunId: queuedRun("q1"),
        });
        yield* eventually(() =>
          expect(queued(thread)).toEqual(["turn:t1:q3", "turn:t1:q1", "turn:t1:q2"]),
        );
        yield* dispatch(session, {
          type: "queued-run.cancel",
          threadId: T1,
          runId: queuedRun("q1"),
        });
        yield* eventually(() => expect(queued(thread)).toEqual(["turn:t1:q3", "turn:t1:q2"]));
        expect(bodies(server, "PATCH /api/v1/threads/t1/queue/q2")).toEqual([{ content: "2" }]);
        expect(bodies(server, "PATCH /api/v1/threads/t1/queue/q3")).toEqual([
          { reorder: true, before_id: "q1" },
        ]);
      }),
    );
  });

  it.live("are sent into the running turn, and only once however often the app asks", () => {
    const server = runningServer();
    const { change, rows } = serveQueue(server, "one", "two");
    server.on("POST /api/v1/threads/t1/queue/q1/promote", () => {
      change(rows().slice(1));
      const event = { thread_id: "t1", turn_id: TURN, text: "one", created_at: 4_500 };
      server.publish("thread:t1", "turn_steered", event);
      return { ok: true, mode: "steered" };
    });
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "queued-message.promote-to-steer",
          threadId: T1,
          queuedRunId: queuedRun("q1"),
          targetRunId: RUN,
        });
        yield* eventually(() => {
          expect(queued(thread)).toEqual(["turn:t1:q2"]);
          expect(thread.texts()?.filter((text) => text === "user: one")).toHaveLength(1);
        });
      }),
    );
  });

  it.live("start on their own when the thread is idle", () => {
    const server = new FalqTestServer();
    const { change } = serveQueue(server, "one");
    server.on("POST /api/v1/threads/t1/queue/q1/promote", () => {
      change([]);
      const started = { turn_id: "turn:t1:q1", thread_id: "t1", prompt: "one", created_at: 5_000 };
      server.publish("app:events", "turn_started", started);
      return { ok: true, mode: "started" };
    });
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "queued-run.start",
          threadId: T1,
          runId: queuedRun("q1"),
        });
        yield* eventually(() => {
          expect(thread.runs()).toEqual(["running"]);
          expect(thread.texts()).toEqual(["user: one"]);
        });
      }),
    );
  });

  it.live("wait once held until the queue is resumed", () => {
    const server = runningServer();
    serveQueue(server, "one");
    server.on("POST /api/v1/threads/t1/abort", () => {
      server.publish("thread:t1", "queue_held", { thread_id: "t1", held: true });
      server.publish("thread:t1", "turn_settled", { turn_id: TURN, phase: "cancelled" });
      return { ok: true };
    });
    server.on("POST /api/v1/threads/t1/queue/resume", () => {
      server.publish("thread:t1", "queue_held", { thread_id: "t1", held: false });
      return { items: server.queues.get("t1"), held: false };
    });
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "run.interrupt",
          threadId: T1,
          runId: RUN,
          holdQueue: true,
        });
        yield* eventually(() => {
          expect(thread.runs()).toEqual(["interrupted", "queued"]);
          expect(thread.projection()?.runs.at(-1)?.queueHeld).toBe(true);
        });
        yield* dispatch(session, { type: "queue.resume", threadId: T1 });
        expect(server.requested("POST /api/v1/threads/t1/queue/resume")).toHaveLength(1);
        expect(server.requested("POST /api/v1/threads/t1/queue/q1/promote")).toHaveLength(0);
        yield* dispatch(session, {
          type: "run.interrupt",
          threadId: T1,
          runId: RUN,
          holdQueue: false,
        });
        expect(bodies(server, "POST /api/v1/threads/t1/abort")).toEqual([
          { hold_queue: true },
          { hold_queue: false },
        ]);
      }),
    );
  });

  it.live("resume with the first one on a server that has no hold", () => {
    const server = new FalqTestServer();
    serveQueue(server, "one", "two");
    server.on("POST /api/v1/threads/t1/queue/q1/promote", () => ({ ok: true, mode: "started" }));
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        yield* dispatch(session, { type: "queue.resume", threadId: T1 });
        expect(server.requested("POST /api/v1/threads/t1/queue/q1/promote")).toHaveLength(1);
      }),
    );
  });

  it.live("stay released when a message restarts the turn", () => {
    const server = runningServer();
    const asked: Array<string> = [];
    const answer = (route: string, reply: object) =>
      server.on(`POST /api/v1/threads/t1/${route}`, () => {
        asked.push(route);
        return reply;
      });
    answer("abort", { ok: true });
    answer("send", { ok: true, turn_id: "turn:t1:m2", phase: "queued" });
    answer("queue/resume", { items: [], held: false });
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          ...message("m2", "instead"),
          dispatchMode: { type: "restart_active", targetRunId: RUN },
        });
        expect(asked).toEqual(["abort", "send", "queue/resume"]);
      }),
    );
  });
});

describe("sending", () => {
  const selection: ModelSelection = {
    instanceId: ProviderInstanceId.make("adk"),
    model: "openai/gpt",
    options: [{ id: "thought_level", value: "high" }],
  };

  it.live("forwards the settings chosen for the model, then and after", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1", { model: "openai/gpt" })];
    server.on("PATCH /api/v1/threads/t1", ({ body }) => {
      const patch = body as Record<string, unknown>;
      const updated = { ...server.threads[0]!, ...patch };
      server.threads = [updated];
      return { ok: true, thread: updated };
    });
    server.on("POST /api/v1/threads/t1/send", ({ body }) => {
      const turn_id = `turn:t1:${(body as { op_id: string }).op_id}`;
      server.publish("thread:t1", "turn_settled", { turn_id, phase: "done", text: "ok" });
      return { ok: true, turn_id, phase: "running" };
    });
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, { ...message("m1", "go"), modelSelection: selection });
        yield* eventually(() => expect(thread.runs()).toEqual(["completed"]));
        yield* dispatch(session, message("m2", "more"));
        const overrides = { thought_level: "high" };
        expect(bodies(server, "PATCH /api/v1/threads/t1")).toEqual([
          {
            harness: "adk",
            model: "openai/gpt",
            model_options_json: JSON.stringify(overrides),
          },
        ]);
        expect(bodies(server, "POST /api/v1/threads/t1/send")).toMatchObject([
          { model: "openai/gpt", config_overrides: overrides },
          { config_overrides: overrides },
        ]);
        expect(thread.projection()?.thread.modelSelection).toEqual(selection);
      }),
    );
  });

  it.live("compacts on `/compact`, which another agent gets as it is", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1"), threadRow("t2", { harness: "claude" })];
    server.on("POST /api/v1/threads/t1/compact", () => ({ ok: true, turn_id: "x" }));
    server.on("POST /api/v1/threads/t2/send", () => ({ ok: true, turn_id: "turn:t2:m2" }));
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        yield* dispatch(session, message("m1", "/compact keep the names"));
        yield* dispatch(session, { ...message("m2", "/compact"), threadId: T2 });
        expect(bodies(server, "POST /api/v1/threads/t1/compact")).toEqual([
          { instructions: "keep the names" },
        ]);
        expect(bodies(server, "POST /api/v1/threads/t2/send")).toMatchObject([
          { prompt: "/compact" },
        ]);
      }),
    );
  });
});

describe("what waits for the user", () => {
  const FORM = JSON.stringify({
    message: "Before I start",
    fields: [
      { kind: "Text", name: "name", title: "Name", required: true },
      { kind: "Bool", name: "fast", title: "Fast?" },
    ],
  });
  const card = (call_id: string, kind: string, payload: object) => ({
    thread_id: "t1",
    turn_id: TURN,
    call_id,
    kind,
    payload_json: JSON.stringify(payload),
    created_at: 3_500,
  });
  const waitingServer = (...cards: ReadonlyArray<ReturnType<typeof card>>) => {
    const server = runningServer();
    server.cards = [...cards];
    server.on("POST /api/v1/threads/t1/confirm", () => ({ ok: true }));
    server.on("POST /api/v1/threads/t1/answer", () => ({ ok: true }));
    server.on("POST /api/v1/threads/t1/abort", () => ({ ok: true }));
    return server;
  };
  const approval = card("c1", "approval", { tool: "bash", args_json: '{"command":"ls"}' });
  const respond = {
    type: "runtime-request.respond" as const,
    threadId: T1,
    requestId: RuntimeRequestId.make("c1"),
  };

  const decisions = [
    ["accept", { approved: true, decision: "accept" }],
    ["acceptForSession", { approved: true, decision: "accept_for_session" }],
    ["acceptAlways", { approved: true, decision: "accept_always" }],
    ["decline", { approved: false, decision: "decline", feedback: "use rg" }],
    ["cancel", { approved: false, decision: "cancel" }],
  ] as const;
  for (const [decision, body] of decisions) {
    it.live(`takes '${decision}' for an approval`, () => {
      const server = waitingServer(approval);
      return onThread(server, ({ session, thread }) =>
        Effect.gen(function* () {
          expect(thread.runs()).toEqual(["waiting"]);
          yield* dispatch(session, {
            ...respond,
            decision,
            ...("feedback" in body ? { feedback: body.feedback } : {}),
          });
          expect(bodies(server, "POST /api/v1/threads/t1/confirm")).toEqual([
            { call_id: "c1", ...body },
          ]);
          yield* eventually(() =>
            expect(thread.projection()?.runtimeRequests).toMatchObject([
              { status: "resolved", decision: body.approved ? "accept" : "decline" },
            ]),
          );
          expect(server.requested("POST /api/v1/threads/t1/abort")).toHaveLength(
            decision === "cancel" ? 1 : 0,
          );
        }),
      );
    });
  }

  it.live("sends the answer to a plain question as text", () => {
    const server = waitingServer(card("c1", "question", { question: "Which?", options: ["a"] }));
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, { ...respond, answers: { answer: "a" } });
        expect(bodies(server, "POST /api/v1/threads/t1/answer")).toEqual([
          { call_id: "c1", answer: "a" },
        ]);
        yield* eventually(() =>
          expect(thread.projection()?.runtimeRequests).toMatchObject([
            { status: "resolved", answers: { answer: "a" } },
          ]),
        );
      }),
    );
  });

  it.live("asks a form field by field and answers them together", () => {
    const server = waitingServer(card("c1", "question", { question: FORM, options: [] }));
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        const item = thread
          .projection()
          ?.turnItems.find((row) => row.type === "user_input_request");
        expect(item).toMatchObject({
          questions: [
            { id: "name", header: "Name", required: true, allowCustomAnswer: true },
            { id: "fast", options: [{ value: "true" }, { value: "false" }] },
          ],
        });
        const answers = { name: "Ada", fast: "true" };
        yield* dispatch(session, { ...respond, answers });
        const [body] = bodies(server, "POST /api/v1/threads/t1/answer");
        expect(JSON.parse((body as { answers_json: string }).answers_json)).toEqual(answers);
      }),
    );
  });

  it.live("closes a question without an answer", () => {
    const server = waitingServer(card("c1", "question", { question: "Which?", options: [] }));
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "thread.user-input.dismiss",
          threadId: T1,
          requestId: respond.requestId,
        });
        expect(bodies(server, "POST /api/v1/threads/t1/answer")).toEqual([
          { call_id: "c1", answer: "", dismissed: true },
        ]);
        yield* eventually(() =>
          expect(thread.projection()?.runtimeRequests).toMatchObject([{ status: "cancelled" }]),
        );
      }),
    );
  });
});

describe("threads that come from others", () => {
  it.live("are forked from a turn, and merged back into it", () => {
    const server = new FalqTestServer();
    server.timeline.set("t1", [turnItem(TURN, "user", "go"), turnEnd(TURN, "one")]);
    server.on("POST /api/v1/threads/t1/fork", () => ({ ok: true, thread: threadRow("t2") }));
    server.on("POST /api/v1/threads/t2/merge-back", () => {
      server.timeline.set("t1", [
        turnItem(TURN, "user", "go"),
        turnEnd(TURN, "one"),
        turnItem("merge:1", "assistant", "What the side chat found"),
      ]);
      return { ok: true, parent_thread_id: "t1", message: "What the side chat found" };
    });
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        yield* eventually(() => expect(shell.snapshots()).toBe(1));
        yield* dispatch(session, {
          type: "thread.fork",
          sourceThreadId: T1,
          targetThreadId: T2,
          sourcePoint: { type: "run", runId: RUN },
          title: "Aside",
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });
        expect(bodies(server, "POST /api/v1/threads/t1/fork")).toEqual([
          { new_id: "t2", title: "Aside", side_chat: true, up_to_turn_id: TURN },
        ]);
        yield* eventually(() => {
          const rows = shell.items.flatMap((item) =>
            item.kind === "thread.updated" && item.thread.id === "t2" ? [item.thread] : [],
          );
          expect(rows[0]).toMatchObject({
            lineage: { parentThreadId: "t1", relationshipToParent: "fork", sideChat: true },
          });
        });
        yield* dispatch(session, {
          type: "thread.merge_back",
          sourceThreadId: T2,
          targetThreadId: T1,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* eventually(() =>
          expect(thread.texts()?.at(-1)).toBe("assistant: What the side chat found"),
        );
      }),
    );
  });

  it.live("show what was merged into a thread at work once its turn ends", () => {
    const server = runningServer();
    server.threads.push(threadRow("t2"));
    server.on("POST /api/v1/threads/t2/merge-back", () => ({ ok: true, parent_thread_id: "t1" }));
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "thread.merge_back",
          sourceThreadId: T2,
          targetThreadId: T1,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        });
        server.pending = [];
        server.timeline.set("t1", [
          turnItem(TURN, "user", "go"),
          turnItem("merge:1", "assistant", "Merged"),
          turnEnd(TURN, "done"),
        ]);
        server.publish("thread:t1", "turn_settled", { turn_id: TURN, phase: "done", text: "done" });
        yield* eventually(() => expect(thread.texts()).toContain("assistant: Merged"));
        expect(server.requested("GET /api/v1/threads/t1/timeline")).toHaveLength(2);
      }),
    );
  });

  it.live("name each other in the family Falq tells", () => {
    const server = new FalqTestServer();
    const lineage = (thread_id: string, parent_thread_id: string) => ({
      thread_id,
      parent_thread_id,
      root_thread_id: "t1",
      relationship: parent_thread_id === "" ? "" : "subagent",
    });
    server.on("GET /api/v1/threads/t1/family", () => ({
      threads: [
        { thread: threadRow("t1"), lineage: lineage("t1", "") },
        { thread: threadRow("t2"), lineage: lineage("t2", "t1") },
      ],
    }));
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        const { threads } = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadFamily]({
          threadId: T1,
        });
        expect(threads).toMatchObject([
          { id: "t1", lineage: { parentThreadId: null } },
          { id: "t2", lineage: { parentThreadId: "t1", relationshipToParent: "subagent" } },
        ]);
      }),
    );
  });

  it.live("report as subagents while they work, and can be stopped", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/subagents/t2/cancel", () => ({ ok: true }));
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        const task = { task_id: "t2", parent_thread_id: "t1" };
        server.publish("app:events", "subagent_started", { ...task, prompt: "look into it" });
        server.publish("app:events", "subagent_progress", { ...task, progress: "halfway" });
        yield* eventually(() =>
          expect(thread.projection()?.subagents).toMatchObject([
            { childThreadId: "t2", status: "running", prompt: "look into it", progress: "halfway" },
          ]),
        );
        yield* dispatch(session, {
          type: "subagent.stop",
          threadId: T1,
          runId: RUN,
          subagentId: NodeId.make("t2"),
        });
        expect(server.requested("POST /api/v1/subagents/t2/cancel")).toHaveLength(1);
        server.publish("app:events", "subagent_finished", {
          ...task,
          status: "completed",
          result_text: "found it",
        });
        yield* eventually(() =>
          expect(thread.projection()?.subagents).toMatchObject([
            { status: "completed", result: "found it" },
          ]),
        );
      }),
    );
  });
});

describe("a thread's place", () => {
  const rollback = (turn: string) => ({
    type: "checkpoint.rollback" as const,
    threadId: T1,
    scopeId: CheckpointScopeId.make("falq:t1"),
    checkpointId: CheckpointId.make(turn),
  });

  it.live("goes back to a checkpoint by undoing the later turns, newest first", () => {
    const server = new FalqTestServer();
    const turns = ["m1", "m2", "m3"].map((id) => `turn:t1:${id}`);
    server.timeline.set(
      "t1",
      turns.flatMap((id) => [turnItem(id, "user", id), turnEnd(id, "ok")]),
    );
    for (const id of turns) {
      const path = `/api/v1/checkpoints/${encodeURIComponent(id)}`;
      server.on(`GET ${path}/diff`, () => ({
        patch: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n",
      }));
      server.on(`POST ${path}/undo`, () => ({ ok: true, restored_files: 1 }));
    }
    server.on("POST /api/v1/threads/t1/rewind", () => {
      server.timeline.set("t1", server.timeline.get("t1")!.slice(0, 2));
      return { ok: true };
    });
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        yield* eventually(() => expect(thread.projection()?.checkpoints).toHaveLength(3));
        yield* dispatch(session, rollback(thread.projection()!.checkpoints[0]!.id));
        expect(
          server.requests
            .filter(({ path }) => path.endsWith("/undo"))
            .map(({ path }) => decodeURIComponent(path.split("/").at(-2)!)),
        ).toEqual([turns[2], turns[1]]);
        // The files come first, and then the conversation goes back too.
        expect(server.requests.findIndex(({ path }) => path.endsWith("/rewind"))).toBeGreaterThan(
          server.requests.findLastIndex(({ path }) => path.endsWith("/undo")),
        );
        expect(bodies(server, "POST /api/v1/threads/t1/rewind")).toEqual([
          { keep_through_turn_id: turns[0] },
        ]);
        yield* eventually(() => expect(thread.runs()).toHaveLength(1));
        const error = yield* Effect.flip(dispatch(session, rollback("turn:t1:none")));
        expect(error.message).toContain("no such checkpoint");
      }),
    );
  });

  const patchable = (server: FalqTestServer, fields: ReadonlyArray<string>) =>
    server.on("PATCH /api/v1/threads/t1", ({ body }) => {
      const known = Object.entries(body as object).filter(([name]) => fields.includes(name));
      server.threads = [{ ...server.threads[0]!, ...Object.fromEntries(known) }];
      return { ok: true, thread: server.threads[0] };
    });

  it.live("moves to a worktree or back, and has its title written again", () => {
    const server = new FalqTestServer();
    patchable(server, ["cwd", "title"]);
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        yield* dispatch(session, {
          type: "thread.metadata.update",
          threadId: T1,
          worktreePath: "/repo.worktrees/x",
          regenerateTitle: true,
        });
        const moved = yield* session.client[WS_METHODS.threadsMoveWorkspace]({
          threadId: T1,
          target: { type: "project", projectId: "p1" as never },
        });
        expect(moved).toEqual({ projectId: "p1", cwd: "/repo" });
        expect(bodies(server, "PATCH /api/v1/threads/t1")).toEqual([
          { cwd: "/repo.worktrees/x" },
          { regenerate_title: true },
          { cwd: "/repo" },
        ]);
      }),
    );
  });

  it.live("says so when the server leaves it where it was", () => {
    const server = new FalqTestServer();
    patchable(server, ["title"]);
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          session.client[WS_METHODS.threadsMoveWorkspace]({
            threadId: T1,
            target: { type: "directory", path: "/elsewhere" } as never,
          }),
        );
        expect(error).toMatchObject({ _tag: "FalqUnsupportedError" });
      }),
    );
  });
});

describe("force stop", () => {
  const force = { threadId: T1 };

  it.live("ends what runs, and is content when nothing does", () => {
    const server = runningServer();
    let running = true;
    server.on("POST /api/v1/threads/t1/force-stop", () => {
      const ok = running;
      running = false;
      return { ok };
    });
    return onThread(server, ({ session }) =>
      Effect.gen(function* () {
        const stop = session.client[ORCHESTRATION_V2_WS_METHODS.forceStopThread];
        expect(yield* stop({ ...force, runId: RUN })).toMatchObject({ outcome: "killed" });
        expect(yield* stop(force)).toMatchObject({ outcome: "released" });
        const newer = yield* Effect.flip(stop({ ...force, runId: RunId.make("turn:t1:old") }));
        expect(newer).toMatchObject({ reason: "superseded" });
      }),
    );
  });
});

describe("live thread news", () => {
  it.live("fits the app's contract, whatever a thread holds", () => {
    const server = runningServer();
    const call = (id: string, name: string, args: object, output: string) => [
      turnItem("turn:t1:m0", "tool_call", JSON.stringify(args), {
        id: `call:${id}`,
        call_id: id,
        name,
      }),
      turnItem("turn:t1:m0", "tool_result", output, { id: `result:${id}`, call_id: id, name }),
    ];
    server.timeline.set("t1", [
      turnItem("turn:t1:m0", "user", "all of it"),
      turnItem("turn:t1:m0", "thinking", "hm"),
      ...call("1", "bash", { command: "ls" }, "a.ts"),
      ...call("2", "edit_file", { path: "a.ts", old_string: "x", new_string: "y" }, "ok"),
      ...call("3", "grep", { pattern: "x" }, "a.ts:3:let x\nb.ts"),
      ...call("4", "web_search", { query: "x" }, "found"),
      ...call("5", "delegate_task", { prompt: "go" }, '{"task_id":"t2"}'),
      ...call("6", "ask_user", { question: "Which?", options: ["a"] }, "a"),
      turnItem("turn:t1:m0", "compaction", "Short", { meta_json: '{"before_tokens":9}' }),
      turnEnd("turn:t1:m0", "no credit", "failed"),
      turnItem(TURN, "user", "go"),
    ]);
    server.subagents = [
      { task_id: "t2", parent_thread_id: "t1", prompt: "go", status: "running" },
    ];
    server.cards = [
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "s",
        kind: "secret",
        payload_json: '{"key":"TOKEN","prompt":"To log in"}',
      } as never,
    ];
    serveQueue(server, "one", "two");
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        server.publish("thread:t1", "step_finished", {
          usage: { input_tokens: 50, output_tokens: 5 },
          cumulative: { input_tokens: 80, output_tokens: 9 },
        });
        server.publish("thread:t1", "todo_updated", {
          thread_id: "t1",
          todos: [{ id: "1", content: "Read", status: "pending" }],
        });
        yield* eventually(() => {
          expect(thread.projection()?.plans).toHaveLength(1);
          expect(thread.projection()?.subagents).toHaveLength(1);
        });
        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        const encoded = Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection);
        expect(encoded._tag === "Failure" ? String(encoded.cause) : "").toBe("");
        expect(projection.turnItems.map(({ type }) => type)).toEqual([
          "user_message",
          "reasoning",
          "command_execution",
          "file_change",
          "file_search",
          "web_search",
          "dynamic_tool",
          "subagent",
          "user_input_request",
          "compaction",
          "error",
          "user_message",
          "secret_request",
          "user_message",
          "user_message",
        ]);
      }),
    );
  });

  it.live("keeps the to-do list, the title and the sidebar current", () => {
    const server = new FalqTestServer();
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        yield* eventually(() => expect(shell.status("t1")).toBe("idle"));
        server.publish("thread:t1", "todo_updated", {
          thread_id: "t1",
          todos: [
            { id: "1", content: "Read", status: "completed" },
            { id: "2", content: "Write", status: "in_progress" },
          ],
        });
        server.publish("app:events", "thread_updated", {
          thread: threadRow("t1", { title: "Named by the model" }),
        });
        yield* eventually(() => {
          expect(thread.projection()?.plans).toMatchObject([
            { kind: "todo_list", steps: [{ status: "completed" }, { status: "running" }] },
          ]);
          expect(thread.projection()?.thread.title).toBe("Named by the model");
        });
        server.publish("app:events", "thread_updated", { thread: threadRow("t3") });
        yield* eventually(() => expect(shell.status("t3")).toBe("idle"));
        server.publish("app:events", "thread_removed", { thread_id: "t3" });
        yield* eventually(() =>
          expect(shell.items.at(-1)).toMatchObject({ kind: "thread.removed", threadId: "t3" }),
        );
      }),
    );
  });

  it.live("shows a turn another client started, with its prompt and its steers", () => {
    const server = new FalqTestServer();
    return onThread(server, ({ thread }) =>
      Effect.gen(function* () {
        const started = { turn_id: TURN, thread_id: "t1", prompt: "from afar", created_at: 5_000 };
        server.publish("app:events", "turn_started", started);
        yield* eventually(() => expect(thread.texts()).toEqual(["user: from afar"]));
        server.publish("thread:t1", "turn_steered", {
          thread_id: "t1",
          turn_id: TURN,
          text: "and this",
          created_at: 5_100,
        });
        server.publish("thread:t1", "compaction_completed", {
          thread_id: "t1",
          turn_id: TURN,
          summary: "So far",
          before_tokens: 900,
          after_tokens: 100,
        });
        yield* eventually(() => {
          expect(thread.texts()).toEqual(["user: from afar", "user: and this"]);
          expect(thread.projection()?.turnItems.at(-1)).toMatchObject({
            type: "compaction",
            summary: "So far",
            beforeTokenCount: 900,
          });
        });
      }),
    );
  });

  it.live(
    "persists per-turn provider/model, context handoff dividers, and rewind providerThreads",
    () => {
      const server = new FalqTestServer();
      server.threads = [threadRow("t1", { harness: "antigravity", model: "antigravity/helium" })];
      server.timeline.set("t1", [
        turnItem("turn:t1:m1", "user", "first", {
          meta_json: JSON.stringify({
            harness: "opencode",
            model: "opencode/sonnet",
            reasoning_effort: "high",
          }),
        }),
        turnEnd("turn:t1:m1", "from opencode"),
        turnItem("turn:t1:m2", "handoff", "Switched to Antigravity", {
          id: "handoff-1",
          meta_json: JSON.stringify({
            from_harness: "opencode",
            from_model: "opencode/sonnet",
            to_harness: "antigravity",
            to_model: "antigravity/helium",
            status: "completed",
          }),
        }),
        turnItem("turn:t1:m2", "user", "second", {
          meta_json: JSON.stringify({
            harness: "antigravity",
            model: "antigravity/helium",
          }),
        }),
        turnEnd("turn:t1:m2", "from antigravity"),
      ]);
      return onThread(server, ({ thread }) =>
        Effect.gen(function* () {
          yield* eventually(() => expect(thread.runs()).toHaveLength(2));
          const projection = thread.projection()!;
          expect(projection.runs[0]).toMatchObject({
            providerInstanceId: "opencode",
            modelSelection: {
              instanceId: "opencode",
              model: "opencode/sonnet",
              options: [{ id: "thought_level", value: "high" }],
            },
          });
          expect(projection.runs[1]).toMatchObject({
            providerInstanceId: "antigravity",
            modelSelection: { instanceId: "antigravity", model: "antigravity/helium" },
            contextHandoffId: "handoff-1",
          });
          expect(projection.contextHandoffs).toMatchObject([
            { id: "handoff-1", status: "ready", summaryText: "Switched to Antigravity" },
          ]);
          expect(projection.turnItems.find((item) => item.type === "handoff")).toMatchObject({
            type: "handoff",
            status: "completed",
            fromProviderInstanceIds: ["opencode"],
            toProviderInstanceId: "antigravity",
            toModel: "antigravity/helium",
          });
          expect(projection.thread.activeProviderThreadId).toBe("falq:t1");
          expect(projection.providerThreads).toMatchObject([
            {
              id: "falq:t1",
              providerSessionId: "falq:t1",
              providerInstanceId: "antigravity",
              firstRunOrdinal: 1,
              lastRunOrdinal: 2,
              handoffIds: ["handoff-1"],
            },
          ]);
        }),
      );
    },
  );

  it.live(
    "emits inline subagent turn items with real child harness icons, titles, and models",
    () => {
      const server = new FalqTestServer();
      server.threads = [threadRow("t1", { harness: "claude", model: "claude/opus" })];
      server.timeline.set("t1", [
        turnItem("turn:t1:m1", "user", "delegate"),
        turnEnd("turn:t1:m1", "ok"),
      ]);
      return onThread(server, ({ thread }) =>
        Effect.gen(function* () {
          yield* eventually(() => expect(thread.runs()).toHaveLength(1));
          server.publish("app:events", "thread_updated", {
            thread: threadRow("sub-1", {
              title: "Codex Reviewer",
              harness: "codex",
              model: "codex/gpt-5",
            }),
          });
          server.publish("app:events", "subagent_started", {
            task_id: "sub-1",
            parent_thread_id: "t1",
            prompt: "review the diff",
            harness: "codex",
            model: "codex/gpt-5",
            title: "Codex Reviewer",
          });
          yield* eventually(() => {
            const projection = thread.projection()!;
            expect(projection.subagents).toMatchObject([
              {
                id: "sub-1",
                driver: "codex",
                providerInstanceId: "codex",
                title: "Codex Reviewer",
                model: "codex/gpt-5",
              },
            ]);
            expect(projection.turnItems.find((item) => item.type === "subagent")).toMatchObject({
              type: "subagent",
              subagentId: "sub-1",
              driver: "codex",
              providerInstanceId: "codex",
              title: "Codex Reviewer",
              childThreadId: "sub-1",
            });
          });
        }),
      );
    },
  );

  it.live("forks optimistically at 0 ms and rolls back when POST /fork fails", () => {
    const server = new FalqTestServer();
    server.timeline.set("t1", [
      turnItem("turn:t1:m1", "user", "keep"),
      turnEnd("turn:t1:m1", "kept"),
    ]);
    let resolveFork: ((value: { ok: boolean; error: string }) => void) | undefined;
    server.on(
      "POST /api/v1/threads/t1/fork",
      () =>
        new Promise<{ ok: boolean; error: string }>((resolve) => {
          resolveFork = resolve;
        }),
    );
    return onThread(server, ({ session, thread }) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        yield* eventually(() => expect(thread.runs()).toHaveLength(1));
        const forkFiber = yield* Effect.forkChild(
          dispatch(session, {
            type: "thread.fork",
            sourceThreadId: T1,
            targetThreadId: ThreadId.make("fork-opt"),
            title: "Fast Fork",
            sourcePoint: { type: "latest_stable" },
            createdBy: "user",
            creationSource: "web",
          }),
        );
        // Before POST /fork resolves, the child thread is already in the shell with lineage!
        yield* eventually(() =>
          expect(
            shell.items.some(
              (item) => item.kind === "thread.updated" && item.thread.id === "fork-opt",
            ),
          ).toBe(true),
        );
        // Reject POST /fork and verify rollback removes the optimistic thread.
        resolveFork!({ ok: false, error: "fork failed" });
        const failed = yield* Effect.flip(Fiber.join(forkFiber));
        expect(failed.message).toContain("fork failed");
        yield* eventually(() =>
          expect(
            shell.items.some(
              (item) => item.kind === "thread.removed" && item.threadId === "fork-opt",
            ),
          ).toBe(true),
        );
      }),
    );
  });
});
