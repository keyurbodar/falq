/** A Falq session over a `FalqTestServer`, and the app's view of it, for tests. */
import { vi } from "@effect/vitest";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import { PrimaryConnectionTarget } from "../connection/model.ts";
import { ConnectionResolver } from "../connection/resolver.ts";
import { type RpcSession, RpcSessionFactory } from "../rpc/session.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
  type ThreadStreamState,
} from "../state/threadStream.ts";
import type { FalqTestServer } from "./falqTestServer.ts";
import { falqEnvironmentId } from "./mapping.ts";
import { makeFalqTransport } from "./session.ts";
import type { FalqSettingsStorage } from "./settings.ts";

const BASE = "https://falq.test/";
export const T1 = ThreadId.make("t1");

export const target = new PrimaryConnectionTarget({
  environmentId: falqEnvironmentId(BASE),
  label: "Falq",
  httpBaseUrl: BASE,
  wsBaseUrl: "wss://falq.test/",
});
export const entry: ConnectionCatalogEntry = { target, profile: Option.none(), enabled: true };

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

export const driverLayer = (
  server: FalqTestServer,
  key: string | null = null,
  storage: FalqSettingsStorage | null = null,
) =>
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
            storage,
          }),
        ),
      ),
    ),
  );

export const connect = Effect.gen(function* () {
  const driver = yield* ConnectionDriver.ConnectionDriver;
  return yield* driver.connect(entry, () => Effect.void);
});

export const eventually = (check: () => void) =>
  Effect.promise(() => vi.waitFor(check, { interval: 5 }));

export const turnRow = (id: string, fields: object = {}) => ({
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
export const followShell = Effect.fnUntraced(function* (session: RpcSession) {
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

export const followThread = Effect.fnUntraced(function* (session: RpcSession, threadId = T1) {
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

type WithoutId<Command> = Command extends unknown ? Omit<Command, "commandId"> : never;

export const dispatch = (session: RpcSession, command: WithoutId<OrchestrationV2ServerCommand>) =>
  session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
    ...command,
    commandId: CommandId.make(crypto.randomUUID()),
  } as OrchestrationV2Command);

export const message = (id: string, text: string) => ({
  type: "message.dispatch" as const,
  threadId: T1,
  messageId: MessageId.make(id),
  text,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});
