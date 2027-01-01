import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { WsRpcClientGroup } from "./clientGroup.ts";
import { makeFalqWsRpcProtocolClient, STREAM_RPC_METHODS } from "./protocol.ts";

function makeFakeSocket() {
  const sent: string[] = [];
  const inbound = Effect.runSync(Queue.unbounded<string, Socket.SocketError>());
  const opened = Effect.runSync(Deferred.make<void>());

  const socket = Socket.make({
    reader: Effect.gen(function* () {
      yield* Deferred.await(opened);
      return {
        upgrade: () => Effect.void,
        pull: Queue.take(inbound).pipe(Effect.map((frame) => [frame] as const)),
      };
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          if (typeof chunk === "string") {
            sent.push(chunk);
          }
        }),
      writeAll: (chunks) =>
        Effect.sync(() => {
          for (const chunk of chunks) {
            if (typeof chunk === "string") {
              sent.push(chunk);
            }
          }
        }),
    }),
  });

  return {
    socket,
    sent,
    open: () => Deferred.succeed(opened, undefined),
    push: (frame: unknown) => Queue.offer(inbound, JSON.stringify(frame)),
    close: (reason = "closed") =>
      Queue.fail(
        inbound,
        new Socket.SocketError({
          reason: new Socket.SocketCloseError({ code: 1006, closeReason: reason }),
        }),
      ),
  };
}

describe("makeFalqWsRpcProtocolClient", () => {
  it("matches every stream RPC in WsRpcClientGroup", () => {
    const expected = new Set<string>();
    for (const [name, rpc] of WsRpcClientGroup.requests.entries()) {
      if (RpcSchema.isStreamSchema(rpc.successSchema)) {
        expected.add(name);
      }
    }
    expect(STREAM_RPC_METHODS).toEqual(expected);
  });

  it("handles unary call/reply, keepalive frames, and null reply values", async () => {
    const fake = makeFakeSocket();
    let connected = false;
    let requests = 0;

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeFalqWsRpcProtocolClient(fake.socket, {
            onConnect: Effect.sync(() => {
              connected = true;
            }),
            onRequest: () => {
              requests += 1;
            },
          });
          yield* fake.open();
          const callFiber = yield* Effect.forkScoped(client[WS_METHODS.serverProbe]({}));
          yield* Effect.yieldNow;
          const req = JSON.parse(fake.sent[0] ?? "{}");
          expect(req).toEqual({
            op: "call",
            id: "1",
            method: WS_METHODS.serverProbe,
            params: {},
          });
          yield* fake.push({ op: "pong" });
          yield* fake.push({ _tag: "Pong" });
          yield* fake.push({ op: "reply", id: "1", value: { ok: true, serverTime: "2026-01-01" } });
          return yield* Fiber.join(callFiber);
        }),
      ),
    );

    expect(connected).toBe(true);
    expect(requests).toBe(1);
    expect(result).toEqual({ ok: true, serverTime: "2026-01-01" });
  });

  it("streams events until end without sending unsubscribe, and unsubscribes on early interrupt", async () => {
    const fake = makeFakeSocket();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeFalqWsRpcProtocolClient(fake.socket);
          yield* fake.open();

          const oneShotFiber = yield* Effect.forkScoped(
            Stream.runCollect(client[WS_METHODS.workflowsCounts]({})),
          );
          yield* Effect.yieldNow;
          expect(JSON.parse(fake.sent[0] ?? "{}")).toEqual({
            op: "subscribe",
            id: "1",
            method: WS_METHODS.workflowsCounts,
            params: {},
            epoch: null,
            offset: null,
          });
          yield* fake.push({ op: "event", id: "1", value: { total: 1 } });
          yield* fake.push({ op: "event", id: "1", value: { total: 2 } });
          yield* fake.push({ op: "end", id: "1" });
          const collected = yield* Fiber.join(oneShotFiber);
          expect(collected).toEqual([{ total: 1 }, { total: 2 }]);
          expect(fake.sent).toHaveLength(1);

          const liveFiber = yield* Effect.forkScoped(
            Stream.runCollect(
              client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.take(1)),
            ),
          );
          yield* Effect.yieldNow;
          yield* fake.push({ op: "event", id: "2", value: { kind: "synchronized" } });
          const liveCollected = yield* Fiber.join(liveFiber);
          expect(liveCollected).toEqual([{ kind: "synchronized" }]);
          expect(JSON.parse(fake.sent[2] ?? "{}")).toEqual({ op: "unsubscribe", id: "2" });
        }),
      ),
    );
  });

  it("revives only known ISO-8601 DateTime fields recursively without reshaping objects", async () => {
    const fake = makeFakeSocket();

    const [reply, events] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeFalqWsRpcProtocolClient(fake.socket);
          yield* fake.open();

          const callFiber = yield* Effect.forkScoped(client[WS_METHODS.serverProbe]({}));
          yield* Effect.yieldNow;
          yield* fake.push({
            op: "reply",
            id: "1",
            value: {
              createdAt: "2026-01-01T12:34:56.789Z",
              archivedAt: null,
              occurredAt: "not-an-iso-timestamp",
              serverTime: "2026-01-01T12:34:56.789Z",
              nested: [{ requestedAt: "2026-01-02T00:00:00+02:00", note: "kept" }],
            },
          });
          const unary = yield* Fiber.join(callFiber);

          const streamFiber = yield* Effect.forkScoped(
            Stream.runCollect(
              client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.take(1)),
            ),
          );
          yield* Effect.yieldNow;
          yield* fake.push({
            op: "event",
            id: "2",
            value: {
              kind: "snapshot",
              snapshot: {
                threads: [{ id: "t1", updatedAt: "2026-02-03T04:05:06Z" }],
              },
            },
          });
          const streamed = yield* Fiber.join(streamFiber);
          return [unary, streamed] as const;
        }),
      ),
    );

    const r = reply as Record<string, unknown>;
    expect(Object.keys(r)).toEqual([
      "createdAt",
      "archivedAt",
      "occurredAt",
      "serverTime",
      "nested",
    ]);
    expect(DateTime.isDateTime(r.createdAt)).toBe(true);
    expect(DateTime.formatIso(r.createdAt as DateTime.Utc)).toBe("2026-01-01T12:34:56.789Z");
    expect(r.archivedAt).toBeNull();
    expect(r.occurredAt).toBe("not-an-iso-timestamp");
    expect(r.serverTime).toBe("2026-01-01T12:34:56.789Z");
    const nested = r.nested as Array<Record<string, unknown>>;
    expect(DateTime.isDateTime(nested[0]?.requestedAt)).toBe(true);
    expect(nested[0]?.note).toBe("kept");

    const ev = events[0] as { kind: string; snapshot: { threads: Array<Record<string, unknown>> } };
    expect(Object.keys(ev.snapshot)).toEqual(["threads"]);
    expect(Object.keys(ev.snapshot.threads[0] ?? {})).toEqual(["id", "updatedAt"]);
    expect(DateTime.isDateTime(ev.snapshot.threads[0]?.updatedAt)).toBe(true);
  });

  it("maps WireRpcError tags and fails pending work immediately on socket close", async () => {
    const fake = makeFakeSocket();
    let disconnected = false;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeFalqWsRpcProtocolClient(fake.socket, {
            onDisconnect: Effect.sync(() => {
              disconnected = true;
            }),
          });
          yield* fake.open();

          const authFiber = yield* Effect.forkScoped(
            Effect.exit(client[WS_METHODS.serverProbe]({})),
          );
          yield* Effect.yieldNow;
          yield* fake.push({
            op: "error",
            id: "1",
            error: {
              _tag: "EnvironmentAuthorizationError",
              code: "forbidden",
              message: "missing scope",
              requiredScope: "orchestration:read",
            },
          });
          const authExit = yield* Fiber.join(authFiber);
          expect(Exit.isFailure(authExit)).toBe(true);
          if (Exit.isFailure(authExit)) {
            const first = authExit.cause.reasons[0];
            expect(first?._tag).toBe("Fail");
            if (first?._tag === "Fail") {
              expect(first.error).toBeInstanceOf(EnvironmentAuthorizationError);
            }
          }

          const pendingFiber = yield* Effect.forkScoped(
            Effect.exit(client[WS_METHODS.serverProbe]({})),
          );
          const streamFiber = yield* Effect.forkScoped(
            Effect.exit(Stream.runCollect(client[WS_METHODS.subscribeServerLifecycle]({}))),
          );
          yield* Effect.yieldNow;
          yield* fake.close("network lost");
          const pendingExit = yield* Fiber.join(pendingFiber);
          expect(Exit.isFailure(pendingExit)).toBe(true);
          if (Exit.isFailure(pendingExit)) {
            const first = pendingExit.cause.reasons[0];
            expect(first?._tag).toBe("Fail");
            if (first?._tag === "Fail") {
              expect(first.error).toBeInstanceOf(RpcClientError.RpcClientError);
            }
          }
          const streamExit = yield* Fiber.join(streamFiber);
          expect(Exit.isFailure(streamExit)).toBe(true);
          if (Exit.isFailure(streamExit)) {
            const first = streamExit.cause.reasons[0];
            expect(first?._tag).toBe("Fail");
            if (first?._tag === "Fail") {
              expect(first.error).toBeInstanceOf(RpcClientError.RpcClientError);
            }
          }
        }),
      ),
    );

    expect(disconnected).toBe(true);
  });
});
