import type { ClientConnectionMethod, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";

import { lazyRemoteService } from "../connection/loadRemoteRuntime.ts";
import type {
  ConnectionAttemptError,
  DirectDpopConnection,
  PreparedHttpAuthorization,
} from "../connection/model.ts";

export interface AuthorizedRemoteEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

export interface RemoteEnvironmentAuthorizationOptions {
  /**
   * Send Bearer authorization directly on the WebSocket upgrade instead of minting a ticket first.
   * Only enable when the runtime `Socket.WebSocketConstructor` accepts a `{ headers }` options object.
   */
  readonly directWebSocketHeaders?: boolean;
}

export interface AuthorizedRemoteHttpEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly httpAuthorization: Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>;
}

export class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeBearer: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      /**
       * The access token is not bound to an origin, and each proof is minted
       * for the URL it signs, so a token from the relay also works on the
       * environment's LAN or tailnet address.
       */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /** A saved address paired with this device's DPoP key, which renews with the host itself. */
    readonly authorizeDirectDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly connectionId: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDirectDpopHttp: (
      connection: DirectDpopConnection,
      rejectedAccessToken?: string,
    ) => Effect.Effect<
      Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>,
      ConnectionAttemptError
    >;
    readonly authorizeDpopHttp: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly rejectedAccessToken?: string;
      readonly directHttpBaseUrl?: string;
    }) => Effect.Effect<AuthorizedRemoteHttpEnvironment, ConnectionAttemptError>;
    /**
     * Lets the next direct authorization of this address skip its own descriptor
     * read. Kept only where the address reaches the same machine on every network.
     */
    readonly rememberCheckedDescriptor: (
      httpBaseUrl: string,
      descriptor: Option.Option<ExecutionEnvironmentDescriptor>,
      keepsItsHost: boolean,
    ) => Effect.Effect<void>;
    /**
     * Renews a live socket's token before it expires, so the server moves the
     * socket to the new session instead of closing it. Runs until interrupted.
     */
    readonly renewDpopBeforeExpiry: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly expiresAtEpochMs: number;
      /** A learned route still needs cloud bootstrap, unlike a directly paired connection. */
      readonly directHttpBaseUrl?: string;
      readonly directConnection?: DirectDpopConnection;
    }) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

/** Authorizes remote environments with code that the first of them loads. */
export const layerWithOptions = (options: RemoteEnvironmentAuthorizationOptions = {}) =>
  Layer.effect(
    RemoteEnvironmentAuthorization,
    Effect.gen(function* () {
      // The cloud session's grace period runs from the start of the app, not from the load.
      const startedAt = yield* Clock.monotonicTimeNanos;
      const service = yield* lazyRemoteService(({ RemoteAuthorization }) =>
        RemoteAuthorization.makeWithOptions(options, startedAt),
      );
      return RemoteEnvironmentAuthorization.of({
        authorizeBearer: (input) =>
          Effect.flatMap(service, (loaded) => loaded.authorizeBearer(input)),
        authorizeDpop: (input) => Effect.flatMap(service, (loaded) => loaded.authorizeDpop(input)),
        authorizeDirectDpop: (input) =>
          Effect.flatMap(service, (loaded) => loaded.authorizeDirectDpop(input)),
        authorizeDirectDpopHttp: (connection, rejectedAccessToken) =>
          Effect.flatMap(service, (loaded) =>
            loaded.authorizeDirectDpopHttp(connection, rejectedAccessToken),
          ),
        authorizeDpopHttp: (input) =>
          Effect.flatMap(service, (loaded) => loaded.authorizeDpopHttp(input)),
        rememberCheckedDescriptor: (httpBaseUrl, descriptor, keepsItsHost) =>
          service.pipe(
            Effect.flatMap((loaded) =>
              loaded.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
            ),
            Effect.ignore,
          ),
        renewDpopBeforeExpiry: (input) =>
          Effect.flatMap(service, (loaded) => loaded.renewDpopBeforeExpiry(input)),
      });
    }),
  );
