import { AuthEnvironmentScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { WsRpcClientGroup } from "./clientGroup.ts";
import type { ClientMsg, JsonValue, ServerMsg, WireRpcError } from "./falq.gen.ts";

export const makeWsRpcProtocolClient = RpcClient.make(WsRpcClientGroup);
type RpcClientFactory = typeof makeWsRpcProtocolClient;
export type WsRpcProtocolClient =
  RpcClientFactory extends Effect.Effect<infer Client, any, any> ? Client : never;

// Allow backgrounded browser tabs (which throttle JS timers) up to 120s before dropping.
export const PING_TIMEOUT = "120 seconds";

/** All streaming RPC methods (persistent subscriptions and one-shot streams). */
export const STREAM_RPC_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.chatGptHandoffSubscribe,
  WS_METHODS.providerAuthSubscribe,
  WS_METHODS.providerInstallSubscribe,
  WS_METHODS.serverUpdateServerWithProgress,
  WS_METHODS.serverGetStorageCleanupReport,
  WS_METHODS.serverGetDatabaseStorage,
  WS_METHODS.peerLinksSubscribeThread,
  WS_METHODS.cloudInstallRelayClient,
  WS_METHODS.pullRequestsSubscribeRefreshes,
  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
  WS_METHODS.subscribeProjectClones,
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.subscribeWorktreeSetup,
  WS_METHODS.gitRunStackedAction,
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalObserve,
  WS_METHODS.subscribePreviewEvents,
  WS_METHODS.subscribeHtmlPreviewTheme,
  WS_METHODS.subscribeDiscoveredLocalServers,
  WS_METHODS.subscribeDeviceState,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
  WS_METHODS.subscribeTerminalMetadata,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.workflowsSubscribe,
  WS_METHODS.workflowsCounts,
  WS_METHODS.scheduledTasksSubscribe,
  WS_METHODS.homeWidgetsSubscribe,
  WS_METHODS.subscribeAuthAccess,
  WS_METHODS.subscribeResourceTelemetry,
]);

export interface FalqWsRpcProtocolHooks {
  readonly onConnect?: Effect.Effect<void>;
  readonly onDisconnect?: Effect.Effect<void>;
  readonly onRequest?: () => void;
}

const isAuthEnvironmentScope = Schema.is(AuthEnvironmentScope);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWireRpcError(value: unknown): value is WireRpcError {
  return (
    isRecord(value) &&
    typeof value._tag === "string" &&
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    (value.requiredScope === undefined || typeof value.requiredScope === "string")
  );
}

function parseServerMsg(raw: string): ServerMsg | "ignore" | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  // Synthetic keepalive produced by joinSocketFrameParts for multi-part frames.
  if (parsed._tag === "Pong" && parsed.op === undefined) {
    return "ignore";
  }
  switch (parsed.op) {
    case "pong":
      return { op: "pong" };
    case "reply":
      if (typeof parsed.id !== "string" || !("value" in parsed)) return undefined;
      return { op: "reply", id: parsed.id, value: parsed.value as JsonValue };
    case "event":
      if (typeof parsed.id !== "string" || !("value" in parsed)) return undefined;
      return {
        op: "event",
        id: parsed.id,
        value: parsed.value as JsonValue,
        ...(typeof parsed.epoch === "string" ? { epoch: parsed.epoch } : {}),
        ...(typeof parsed.offset === "number" ? { offset: parsed.offset } : {}),
      };
    case "end":
      if (typeof parsed.id !== "string") return undefined;
      return { op: "end", id: parsed.id };
    case "error":
      if (typeof parsed.id !== "string" || !isWireRpcError(parsed.error)) return undefined;
      return { op: "error", id: parsed.id, error: parsed.error };
    default:
      return undefined;
  }
}

function mapWireRpcError(
  error: WireRpcError,
): EnvironmentAuthorizationError | RpcClientError.RpcClientError {
  if (
    error._tag === "EnvironmentAuthorizationError" &&
    error.requiredScope !== undefined &&
    isAuthEnvironmentScope(error.requiredScope)
  ) {
    return new EnvironmentAuthorizationError({
      message: error.message,
      requiredScope: error.requiredScope,
    });
  }
  return new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: error.message,
      cause: error,
    }),
  });
}

function toRpcSocketError(error: unknown): RpcClientError.RpcClientError {
  if (error instanceof RpcClientError.RpcClientError) {
    return error;
  }
  if (Socket.isSocketError(error)) {
    return new RpcClientError.RpcClientError({ reason: error.reason });
  }
  return new RpcClientError.RpcClientError({
    reason: new Socket.SocketReadError({ cause: error }),
  });
}

function makeClosedError(message: string): RpcClientError.RpcClientError {
  return new RpcClientError.RpcClientError({
    reason: new Socket.SocketCloseError({ code: 1006, closeReason: message }),
  });
}

function encodeClientMsg(msg: ClientMsg): string {
  return JSON.stringify(msg);
}

const DATETIME_KEYS: ReadonlySet<string> = new Set([
  "createdAt",
  "updatedAt",
  "archivedAt",
  "settledAt",
  "unsettledAt",
  "lastVisitedAt",
  "pinnedAt",
  "snoozedUntil",
  "snoozedAt",
  "lastSnoozeWakeAt",
  "autoSettleDisabledAt",
  "activeOrderAt",
  "lastResultAt",
  "latestUserMessageAt",
  "latestRunRequestedAt",
  "latestRunStartedAt",
  "latestRunCompletedAt",
  "activityRunStartedAt",
  "requestedAt",
  "startedAt",
  "completedAt",
  "occurredAt",
  "readAt",
  "sampledAt",
  "checkedAt",
  "fetchedAt",
  "scannedAt",
  "endedAt",
  "expiresAt",
  "firstSpanAt",
  "lastSpanAt",
  "lastSampleAt",
  "observedAt",
  "syncedAt",
]);

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function reviveDateTimes(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reviveDateTimes);
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] =
      DATETIME_KEYS.has(key) && typeof entry === "string" && ISO_8601_RE.test(entry)
        ? DateTime.makeUnsafe(entry)
        : reviveDateTimes(entry);
  }
  return out;
}

/**
 * Native Rust-owned `falq` WebSocket RPC client speaking `ClientMsg` / `ServerMsg`
 * from `falq.gen.ts` without Effect RPC schema decoding on every frame.
 */
export const makeFalqWsRpcProtocolClient = (
  socket: Socket.Socket,
  hooks?: FalqWsRpcProtocolHooks,
): Effect.Effect<WsRpcProtocolClient, never, Scope.Scope> =>
  Effect.gen(function* () {
    const writer = yield* socket.writer;
    const pendingCalls = new Map<string, Deferred.Deferred<unknown, unknown>>();
    const activeStreams = new Map<string, Queue.Queue<unknown, unknown | Cause.Done>>();
    let nextRequestSeq = 0;
    let closed = false;
    let closedError: RpcClientError.RpcClientError | undefined;

    const nextId = (): string => {
      nextRequestSeq += 1;
      return String(nextRequestSeq);
    };

    const failAllPending = (error: RpcClientError.RpcClientError): Effect.Effect<void> =>
      Effect.sync(() => {
        if (closed) return;
        closed = true;
        closedError = error;
        const calls = Array.from(pendingCalls.values());
        pendingCalls.clear();
        for (const deferred of calls) {
          Deferred.doneUnsafe(deferred, Exit.fail(error));
        }
        const streams = Array.from(activeStreams.values());
        activeStreams.clear();
        const cause = Cause.fail(error);
        for (const queue of streams) {
          Queue.failCauseUnsafe(queue, cause);
        }
      });

    const handleRawFrame = (raw: string): Effect.Effect<void> => {
      const msg = parseServerMsg(raw);
      if (msg === "ignore") {
        return Effect.void;
      }
      if (msg === undefined) {
        return Effect.logWarning("Ignoring malformed falq WebSocket frame.");
      }
      switch (msg.op) {
        case "pong":
          return Effect.void;
        case "reply": {
          const deferred = pendingCalls.get(msg.id);
          if (deferred !== undefined) {
            pendingCalls.delete(msg.id);
            Deferred.doneUnsafe(deferred, Exit.succeed(reviveDateTimes(msg.value)));
          }
          return Effect.void;
        }
        case "event": {
          const queue = activeStreams.get(msg.id);
          if (queue !== undefined) {
            Queue.offerUnsafe(queue, reviveDateTimes(msg.value));
          }
          return Effect.void;
        }
        case "end": {
          const queue = activeStreams.get(msg.id);
          if (queue !== undefined) {
            activeStreams.delete(msg.id);
            Queue.endUnsafe(queue);
          }
          return Effect.void;
        }
        case "error": {
          const err = mapWireRpcError(msg.error);
          const deferred = pendingCalls.get(msg.id);
          if (deferred !== undefined) {
            pendingCalls.delete(msg.id);
            Deferred.doneUnsafe(deferred, Exit.fail(err));
            return Effect.void;
          }
          const queue = activeStreams.get(msg.id);
          if (queue !== undefined) {
            activeStreams.delete(msg.id);
            Queue.failCauseUnsafe(queue, Cause.fail(err));
          }
          return Effect.void;
        }
      }
    };

    const readerLoop = Effect.gen(function* () {
      const reader = yield* socket.reader;
      if (hooks?.onConnect !== undefined) {
        yield* hooks.onConnect;
      }
      const textDecoder = new TextDecoder();
      for (;;) {
        const batch = yield* reader.pull;
        for (const chunk of batch) {
          const raw = typeof chunk === "string" ? chunk : textDecoder.decode(chunk);
          yield* handleRawFrame(raw);
        }
      }
    }).pipe(
      Effect.onExit((exit) => {
        const error = Exit.isFailure(exit)
          ? toRpcSocketError(Cause.squash(exit.cause))
          : makeClosedError("WebSocket connection closed.");
        return failAllPending(error).pipe(
          Effect.andThen(hooks?.onDisconnect !== undefined ? hooks.onDisconnect : Effect.void),
        );
      }),
    );

    yield* Effect.forkScoped(readerLoop);

    const callUnary = (method: string) => (payload: unknown) =>
      Effect.suspend(() => {
        const id = nextId();
        const deferred = Deferred.makeUnsafe<unknown, unknown>();
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            pendingCalls.set(id, deferred);
          }),
          () =>
            Effect.gen(function* () {
              if (closed) {
                return yield* Effect.fail(
                  closedError ?? makeClosedError("WebSocket connection closed."),
                );
              }
              hooks?.onRequest?.();
              const raw = encodeClientMsg({
                op: "call",
                id,
                method,
                params: (payload ?? {}) as JsonValue,
              });
              yield* writer.write(raw).pipe(Effect.mapError(toRpcSocketError));
              return yield* Deferred.await(deferred);
            }),
          () =>
            Effect.sync(() => {
              pendingCalls.delete(id);
            }),
        );
      });

    const subscribeStream = (method: string) => (payload: unknown) =>
      Stream.callback<unknown, unknown>((queue) =>
        Effect.gen(function* () {
          const id = nextId();
          activeStreams.set(id, queue);
          yield* Effect.addFinalizer(() => {
            const wasActive = activeStreams.delete(id);
            if (!wasActive || closed) {
              return Effect.void;
            }
            const raw = encodeClientMsg({ op: "unsubscribe", id });
            return writer.write(raw).pipe(Effect.ignore);
          });
          if (closed) {
            return yield* Effect.fail(
              closedError ?? makeClosedError("WebSocket connection closed."),
            );
          }
          hooks?.onRequest?.();
          const raw = encodeClientMsg({
            op: "subscribe",
            id,
            method,
            params: (payload ?? {}) as JsonValue,
            epoch: null,
            offset: null,
          });
          yield* writer.write(raw).pipe(Effect.mapError(toRpcSocketError));
        }),
      );

    // Explicit method table built from the contract group (zero Proxy).
    const client: Record<string, unknown> = Object.create(null);
    for (const method of WsRpcClientGroup.requests.keys()) {
      client[method] = STREAM_RPC_METHODS.has(method)
        ? subscribeStream(method)
        : callUnary(method);
    }

    return client as unknown as WsRpcProtocolClient;
  });
