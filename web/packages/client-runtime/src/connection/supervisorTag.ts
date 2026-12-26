import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import type {
  ConnectionTarget,
  PreparedConnection,
  SupervisorConnectionState,
} from "./model.ts";
import type * as RpcSession from "../rpc/session.ts";

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: ConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    /** Socket that is synchronizing initial config; lets shell sync pipeline on open. */
    readonly openingSession?: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
    /** Verifies the live session's HTTP origin and switches to a ready alternate route if it stopped answering. */
    readonly checkHttpOrigin?: Effect.Effect<void>;
    readonly updateEntry?: (entry: ConnectionCatalogEntry) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/supervisor/EnvironmentSupervisor") {}
