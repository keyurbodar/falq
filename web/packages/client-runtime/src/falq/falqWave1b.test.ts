/**
 * Wave 1B unit tests:
 * - Corrected GitHub Issues URLs (`PATCH /api/v1/github/issues/:number` and `GET /api/v1/github/issues/:number/threads`)
 * - `WS_METHODS.guestShareList` RPC wiring + `guestShareList` capability
 * - All 8 live `/ws` `app_events` decoding & store absorption
 * - Push-first `subscribeResourceTelemetry` pausing HTTP polling when `/ws` is live
 */
import { describe, expect, it } from "@effect/vitest";
import { WS_METHODS } from "@falq/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { makeFalqClient } from "./client.ts";
import { projectRow, threadRow } from "./falqTestServer.ts";
import { falqDescriptor } from "./mapping.ts";
import { makeFalqMethods } from "./methods.ts";
import { FalqStore } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import { decodeFalqEvent, parseFalqBootstrap } from "./wire.ts";

interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body: unknown;
}

type MockResponder = (
  req: RecordedRequest,
) => { readonly status?: number; readonly body: unknown } | undefined;

function makeHarness(responder: MockResponder) {
  const requests: Array<RecordedRequest> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const recorded: RecordedRequest = { method, pathname: url.pathname, body };
    requests.push(recorded);
    const match = responder(recorded);
    if (match === undefined) {
      return new Response(
        JSON.stringify({ code: "not_found", message: `Unmocked ${method} ${url.pathname}` }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(match.body), {
      status: match.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };

  const baseUrl = "http://falq.test:7700";
  const client = makeFalqClient({ httpBaseUrl: baseUrl, fetch: mockFetch });
  const descriptor = falqDescriptor(baseUrl, {
    status: "ok",
    engine: "blood",
    version: "1.0.0",
    hostname: "falq-host",
    os: "linux",
  });
  const store = new FalqStore(descriptor, () => 1_750_000_000_000);
  store.applyBootstrap(
    parseFalqBootstrap({
      epoch: "ep-1b",
      sequence: 1,
      projects: [projectRow("proj-1", { path: "/repo" })],
      threads: [threadRow("thr-1", { cwd: "/repo", title: "Wave 1B Thread" })],
    }),
  );
  const terminals = new FalqTerminals({
    wsBaseUrl: "ws://falq.test:7700",
    now: () => 1_750_000_000_000,
  });
  const rpc = makeFalqMethods({
    client,
    store,
    terminals,
    delivered: new Set<string>(),
    openThread: () => Effect.succeed(true),
    assetUrl: (p) => Effect.succeed(p),
    run: () => undefined,
    onEvent: () => undefined,
    saveSettings: () => undefined,
    saveProjectFields: () => undefined,
  });
  return { client, store, rpc, requests, descriptor };
}

describe("Wave 1B client-runtime fixes", () => {
  it.effect("uses corrected GitHub issue PATCH and /threads URLs (no 404s)", () =>
    Effect.gen(function* () {
      const { client, requests } = makeHarness((req) => {
        if (req.method === "PATCH" && req.pathname === "/api/v1/github/issues/42") {
          return { body: { ok: true, state: "closed" } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/github/issues/42/threads") {
          return { body: { threads: [{ id: "thr-1", title: "Wave 1B Thread" }] } };
        }
        return undefined;
      });

      const stateReply = yield* client.githubIssueSetState("42", { state: "closed" });
      expect(stateReply.ok).toBe(true);

      const threadsReply = yield* client.githubIssueLinkedThreads("42");
      expect(Array.isArray(threadsReply.threads)).toBe(true);

      expect(requests).toEqual([
        { method: "PATCH", pathname: "/api/v1/github/issues/42", body: { state: "closed" } },
        { method: "GET", pathname: "/api/v1/github/issues/42/threads", body: undefined },
      ]);
    }),
  );

  it.effect("wires WS_METHODS.guestShareList and advertises guestShareList capability", () =>
    Effect.gen(function* () {
      const { rpc, requests, descriptor } = makeHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/guest-shares") {
          return {
            body: {
              shares: [
                {
                  thread_id: "thr-1",
                  share_id: "sh-active",
                  guest_name: "Alice",
                  revoked: false,
                },
                {
                  thread_id: "thr-2",
                  share_id: "sh-revoked",
                  guest_name: "Bob",
                  revoked: true,
                },
              ],
            },
          };
        }
        return undefined;
      });

      expect(descriptor.capabilities.guestShareList).toBe(true);

      const listed = yield* rpc[WS_METHODS.guestShareList]({});
      expect(listed.shares).toEqual([
        {
          threadId: "thr-1",
          shareId: "sh-active",
          title: "Wave 1B Thread",
          guestName: "Alice",
        },
      ]);
      expect(requests.some((r) => r.method === "GET" && r.pathname === "/api/v1/guest-shares")).toBe(
        true,
      );
    }),
  );

  it("decodes and absorbs all 8 live /ws app_events cleanly", () => {
    const { store } = makeHarness(() => ({ body: {} }));
    const receivedExtEvents: Array<string> = [];
    const receivedPressures: Array<Record<string, unknown>> = [];
    const receivedAlerts: Array<string> = [];
    const receivedBuildErrors: Array<string> = [];

    store.listenExtensionEvents((e) => receivedExtEvents.push(e.event));
    store.listenSystemPressure((p) => receivedPressures.push(p));
    store.listenRoutineAlerts((a) => receivedAlerts.push(a.title));
    store.listenExtensionBuildErrors((e) => receivedBuildErrors.push(e.ext_id));

    const events: ReadonlyArray<readonly [string, unknown]> = [
      ["theme_updated", { theme: "gruvbox", appearance: "dark" }],
      ["mode_open", { mode_id: "notes", path: "/app/notes" }],
      [
        "ext_ui_updated",
        {
          ext_id: "metrics",
          surface: "panel",
          thread_id: "thr-1",
          document: { version: 1, title: "Metrics", root: { type: "text", text: "ok" } },
        },
      ],
      [
        "system_pressure_updated",
        {
          available: true,
          level: "warn",
          cpu: { some_avg10: 42 },
          mem_total_kib: 16_000_000,
          mem_available_kib: 4_000_000,
        },
      ],
      [
        "routine_alert",
        {
          id: "alert-1",
          routine_id: "rt-1",
          thread_id: "thr-1",
          title: "Nightly build failed",
          message: "Exit code 1",
          severity: "warning",
          created_at_ms: 1_750_000_000_000,
        },
      ],
      ["mcp_tools_changed", { server: "linear", tools: [{ name: "list_issues" }] }],
      ["mcp_reloaded", { server: "linear", reason: "config_edit" }],
      ["config_reloaded", { reason: "toml_edit", settings_json: "{}" }],
      [
        "extensions_build_error",
        {
          ext_id: "broken-ext",
          message: "Syntax error",
          file: "index.ts",
          line: 12,
          column: 4,
          timestamp_ms: 1_750_000_000_000,
        },
      ],
      [
        "thread_issue_linked",
        { thread_id: "thr-1", issue_number: 42, repository: "acme/falq", action: "linked" },
      ],
    ];

    for (const [name, payload] of events) {
      const decoded = decodeFalqEvent(name, payload);
      expect(decoded, `event ${name} should decode`).not.toBeNull();
      store.applyEvent(decoded!, { epoch: "ep-1b", offset: store.nextSequence() });
    }

    expect(receivedExtEvents).toEqual([
      "theme_updated",
      "mode_open",
      "ext_ui_updated",
      "extensions_build_error",
    ]);
    expect(receivedPressures).toHaveLength(1);
    expect(store.systemPressure()?.level).toBe("warn");
    expect(receivedAlerts).toEqual(["Nightly build failed"]);
    expect(store.routineAlerts()).toHaveLength(1);
    expect(receivedBuildErrors).toEqual(["broken-ext"]);
    expect(store.extensionBuildErrors()).toHaveLength(1);
    expect(store.threadLinkedIssues("thr-1")).toEqual([42]);
  });

  it.live(
    "drives subscribeResourceTelemetry from live system_pressure_updated pushes without polling when WS is connected",
    () =>
      Effect.gen(function* () {
        let httpCalls = 0;
        const { store, rpc } = makeHarness((req) => {
          if (req.pathname === "/api/v1/system/pressure") {
            httpCalls += 1;
            return {
              body: {
                available: true,
                level: "ok",
                cpu: { some_avg10: 10 },
                mem_total_kib: 8_000_000,
                mem_available_kib: 6_000_000,
              },
            };
          }
          return undefined;
        });

        // Mark WS connected and seed initial cached pressure via live WS push
        store.setSocketConnected(true);
        store.setSystemPressure({
          available: true,
          level: "ok",
          cpu: { some_avg10: 15 },
          mem_total_kib: 8_000_000,
          mem_available_kib: 5_000_000,
        });

        const fiber = yield* Stream.runCollect(
          Stream.take(rpc[WS_METHODS.subscribeResourceTelemetry]({}), 2),
        ).pipe(Effect.forkChild);

        // Give subscriber a tick to attach, then push a live WS pressure update
        yield* Effect.sleep("20 millis");
        const pushEvent = decodeFalqEvent("system_pressure_updated", {
          available: true,
          level: "critical",
          cpu: { some_avg10: 88 },
          mem_total_kib: 8_000_000,
          mem_available_kib: 512_000,
        });
        expect(pushEvent).not.toBeNull();
        store.applyEvent(pushEvent!, { epoch: "ep-1b", offset: store.nextSequence() });

        const collected = Array.from(yield* Fiber.join(fiber));
        expect(collected).toHaveLength(2);
        expect(collected[0]?.power.thermalState).toBe("nominal");
        expect(collected[1]?.power.thermalState).toBe("critical");
        // Zero HTTP polling occurred while WS was live!
        expect(httpCalls).toBe(0);
      }),
  );
});
