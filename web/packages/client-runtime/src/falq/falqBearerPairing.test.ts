/**
 * End-to-end regression test proving saved `BearerConnectionTarget` environments (paired on mobile)
 * route through `makeFalqTransport` in `ConnectionDriver`, use each environment's own paired
 * `BearerConnectionCredential` even when `options.bearerToken` is `Option.none()`, pass
 * `falq.bearer.<token>` to `/ws`, and never probe T3's `/.well-known/t3-environment`.
 */
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
} from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import * as ConnectionResolver from "../connection/resolver.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Stream from "effect/Stream";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { FalqTestServer, projectRow, threadRow } from "./falqTestServer.ts";
import { makeFalqTransport } from "./session.ts";

describe("ConnectionDriver + makeFalqTransport bearer pairing", () => {
  it.live(
    "connects a paired BearerConnectionTarget with per-environment token and zero /.well-known probes",
    () =>
      Effect.gen(function* () {
        const server = new FalqTestServer();
        server.projects = [projectRow("p1", { name: "falq", path: "/repo/falq" })];
        server.threads = [threadRow("t1", { project_id: "p1", title: "Mobile paired thread" })];

        const observedRequests: string[] = [];
        const observedWsProtocols: Array<ReadonlyArray<string>> = [];

        const wrappedFetch: typeof fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          observedRequests.push(new URL(url).pathname);
          return server.fetch(input, init);
        };

        const transport = makeFalqTransport({
          // Exact mobile-nitro config: no global bearer token; must read per-environment credential.
          bearerToken: Effect.succeed(Option.none()),
          fetch: wrappedFetch,
          webSocket: (url, protocols) => {
            observedWsProtocols.push(protocols);
            return server.webSocket(url, protocols);
          },
          storage: null,
        });

        const environmentId = EnvironmentId.make("env-paired-mobile");
        const connectionId = "conn-mobile-1";
        const credentials = new Map<string, BearerConnectionCredential>([
          [connectionId, new BearerConnectionCredential({ token: "paired-secret-key-42" })],
        ]);

        const layer = ConnectionDriver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ConnectionDriver.PrimaryConnectionTransport, transport),
              Layer.succeed(
                ConnectionCredentialStore.ConnectionCredentialStore,
                ConnectionCredentialStore.make({
                  get: (id) => Effect.succeed(Option.fromUndefinedOr(credentials.get(id))),
                  put: (id, cred) =>
                    Effect.sync(() => {
                      if (cred._tag === "BearerConnectionCredential") credentials.set(id, cred);
                    }),
                  remove: (id) =>
                    Effect.sync(() => {
                      credentials.delete(id);
                    }),
                }),
              ),
              Layer.succeed(
                ConnectionResolver.ConnectionResolver,
                ConnectionResolver.ConnectionResolver.of({
                  prepare: () =>
                    Effect.die(new Error("T3 resolver must NOT be called for Falq Bearer targets")),
                  prepareForUpdate: () =>
                    Effect.die(new Error("T3 resolver must NOT be called for Falq Bearer targets")),
                }),
              ),
              Layer.succeed(
                RpcSession.RpcSessionFactory,
                RpcSession.RpcSessionFactory.of({
                  connect: () =>
                    Effect.die(new Error("T3 RpcSession must NOT be called for Falq Bearer targets")),
                }),
              ),
              Layer.succeed(
                RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
                RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
                  authorizeDpop: () => Effect.die(new Error("unused")),
                  authorizeDirectDpop: () => Effect.die(new Error("unused")),
                  authorizeDirectBearer: () => Effect.die(new Error("unused")),
                  renewDpopBeforeExpiry: () => Effect.void,
                } as unknown as RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]),
              ),
              FetchHttpClient.layer,
              Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.empty }),
              ConnectionWakeups.layer({ changes: Stream.empty }),
            ),
          ),
        );

        const target = new BearerConnectionTarget({
          environmentId,
          label: "falq.example",
          connectionId,
        });
        const profile = new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: "falq.example",
          httpBaseUrl: "https://falq.example",
          wsBaseUrl: "wss://falq.example",
        });
        const entry: ConnectionCatalogEntry = {
          target,
          profile: Option.some(profile),
          enabled: true,
        };

        const lease = yield* Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            const preflight = yield* driver.preflight(entry, { target, profile: Option.some(profile) });
            expect(preflight).toBe("ready");

            const connected = yield* driver.connect(entry, () => Effect.void);
            expect(connected.prepared.transport).toBe("falq");
            expect(connected.prepared.httpAuthorization).toEqual({
              _tag: "Bearer",
              token: "paired-secret-key-42",
            });
            const hostCheck = yield* driver.checkHost(connected.prepared);
            expect(hostCheck).toBe("answered");
            return connected.prepared.environmentId;
          }),
        ).pipe(Effect.provide(layer));

        expect(lease).toBe(environmentId);
        expect(observedRequests).toContain("/api/v1/health");
        expect(observedRequests).toContain("/api/v1/bootstrap");
        expect(observedRequests.some((p) => p.includes("well-known"))).toBe(false);
        expect(observedWsProtocols[0]).toContain("falq.bearer.paired-secret-key-42");
      }),
  );
});
