import type { WsSubscribeServerConfigRpc, WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClientError from "effect/rpc/RpcClientError";

import { lazyRemoteService } from "../connection/loadRemoteRuntime.ts";
import type {
  ConnectionAttemptError,
  ConnectionTarget,
  PreparedConnection,
} from "../connection/model.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";

export type ServerConfigSubscriptionError =
  | Rpc.ErrorExit<typeof WsSubscribeServerConfigRpc>
  | RpcClientError.RpcClientError;
export type ServerConfigSubscription = Stream.Stream<
  ServerConfigStreamEvent,
  ServerConfigSubscriptionError
>;
export type ServerConfigSubscriptionInput = Parameters<
  WsRpcProtocolClient[typeof WS_METHODS.subscribeServerConfig]
>[0];
export interface RpcSession {
  readonly client: WsRpcProtocolClient;
  readonly initialConfig: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly subscribeServerConfig: (
    input?: ServerConfigSubscriptionInput,
  ) => ServerConfigSubscription;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  /** Frames received so far: proof the socket is alive that needs no reply. */
  readonly inboundFrames: Effect.Effect<number>;
  /** Whether a request went out after the last frame came in. */
  readonly awaitingReply: Effect.Effect<boolean>;
  /** Wakes the supervisor on the first request after a frame, including one already sent. */
  readonly awaitRequest?: Effect.Effect<void>;
  readonly closed: Effect.Effect<never, ConnectionAttemptError>;
}

export interface RpcSessionOptions {
  readonly omitKeybindings?: boolean;
  readonly keybindingsOverridesOnly?: boolean;
  readonly sparseSettings?: boolean;
  readonly environmentThemes?: boolean | ((target: ConnectionTarget) => boolean);
  readonly usageLimitSources?: boolean;
  readonly hostPressure?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly providerCatalogDigests?: boolean;
  readonly providerStatusDeltas?: boolean;
  readonly modelCapabilityProfiles?: boolean;
  readonly pingInterval?: Duration.Input;
  readonly onInitialConfig?: () => void;
}

export type ServerConfigSubscriptionDefaults = Omit<
  RpcSessionOptions,
  "pingInterval" | "onInitialConfig"
>;

/** Config subscription options the connection's sessions were opened with. */
export const ServerConfigSubscription = Context.Reference<ServerConfigSubscriptionDefaults>(
  "@t3tools/client-runtime/rpc/session/ServerConfigSubscription",
  { defaultValue: () => ({}) },
);

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@t3tools/client-runtime/rpc/session/RpcSessionFactory") {}

/** Opens T3 WebSocket sessions, with code the first one loads. Falq has its own transport. */
export const layer = (options: RpcSessionOptions) =>
  Layer.effect(
    RpcSessionFactory,
    Effect.gen(function* () {
      const service = yield* lazyRemoteService((runtime) =>
        runtime.RpcSessionFactory.make(options),
      );
      return RpcSessionFactory.of({
        connect: (connection) => Effect.flatMap(service, (loaded) => loaded.connect(connection)),
      });
    }),
  );
