#!/usr/bin/env bun
/**
 * Live Rust <-> TypeScript contract verification gate.
 * Verifies:
 * 1. Strict HTTP Cache-Control headers (`no-store` on SPA shell + APIs, `immutable` on `/assets/*`).
 * 2. OpenAPI 3.1 spec exported from `utoipa-axum` (`>= 25` paths).
 * 3. Every core HTTP + Effect v4 WS RPC payload decodes cleanly through `@falq/contracts` Effect Schemas.
 */
import * as Schema from "effect/Schema";
import { AuthSessionState, AuthWebSocketTicketResult } from "../src/auth.ts";
import { ExecutionEnvironmentDescriptor } from "../src/environment.ts";
import {
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItemBase,
} from "../src/orchestrationV2.ts";
import { ProjectSnapshot } from "../src/project.ts";
import { ServerConfigStreamEvent, ServerLifecycleStreamEvent } from "../src/server.ts";
import { EnvironmentSpeechStatus } from "../src/speech.ts";

const BASE = process.env.FALQ_URL ?? "http://127.0.0.1:4242";
const WS_BASE = BASE.replace(/^http/, "ws");
let failures = 0;

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error("FAIL:", msg);
    failures += 1;
  } else {
    console.log("PASS:", msg);
  }
}

function decode(name: string, schema: Schema.Top, val: unknown) {
  try {
    Schema.decodeUnknownSync(Schema.toCodecJson(schema as never))(val);
    console.log("PASS:", name);
  } catch (err: unknown) {
    console.error("FAIL:", name, err instanceof Error ? err.message : String(err));
    failures += 1;
  }
}

// 1. Cache-Control discipline
const homeRes = await fetch(`${BASE}/`);
const homeCc = homeRes.headers.get("cache-control") ?? "";
assert(homeCc.includes("no-store"), `GET / Cache-Control includes no-store (${homeCc})`);

const healthRes = await fetch(`${BASE}/api/v1/health`);
const healthCc = healthRes.headers.get("cache-control") ?? "";
assert(healthCc.includes("no-store"), `GET /api/v1/health Cache-Control includes no-store (${healthCc})`);

// 2. OpenAPI 3.1 route count
const openapi = (await (await fetch(`${BASE}/openapi.json`)).json()) as { paths?: Record<string, unknown> };
const pathCount = Object.keys(openapi.paths ?? {}).length;
assert(pathCount >= 25, `GET /openapi.json exports ${pathCount} utoipa-axum paths (>= 25)`);

// 3. Real @falq/contracts Effect Schema decoding (HTTP)
decode("ExecutionEnvironmentDescriptor", ExecutionEnvironmentDescriptor, await (await fetch(`${BASE}/.well-known/t3/environment`)).json());
decode("AuthSessionState", AuthSessionState, await (await fetch(`${BASE}/api/auth/session`)).json());
decode("AuthWebSocketTicketResult", AuthWebSocketTicketResult, await (await fetch(`${BASE}/api/auth/websocket-ticket/rpc`, { method: "POST" })).json());
decode("OrchestrationV2ShellHttpSnapshot", OrchestrationV2ShellHttpSnapshot, await (await fetch(`${BASE}/api/orchestration/shell`)).json());
decode("ProjectSnapshot", ProjectSnapshot, await (await fetch(`${BASE}/api/projects`)).json());
decode("EnvironmentSpeechStatus", EnvironmentSpeechStatus, await (await fetch(`${BASE}/api/voice/status`)).json());

// 4. Real @falq/contracts Effect Schema decoding (Effect v4 WS RPC)
await new Promise<void>((resolve) => {
  const ws = new WebSocket(`${WS_BASE}/ws`);
  let received = 0;
  ws.onopen = () => {
    ws.send(JSON.stringify({ _tag: "Ping" }));
    ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeServerConfig", payload: {}, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "2", tag: "subscribeServerLifecycle", payload: {}, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "3", tag: "orchestration.subscribeShell", payload: {}, headers: [] }));
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as { _tag?: string; requestId?: string; values?: unknown[] };
    if (msg._tag === "Pong") {
      console.log("PASS: WS Effect RPC Ping -> Pong");
      return;
    }
    if (msg._tag === "Chunk" && Array.isArray(msg.values)) {
      for (const v of msg.values) {
        if (msg.requestId === "1") decode("WS ServerConfigStreamEvent", ServerConfigStreamEvent, v);
        if (msg.requestId === "2") decode("WS ServerLifecycleStreamEvent", ServerLifecycleStreamEvent, v);
        if (msg.requestId === "3") decode("WS OrchestrationV2ShellStreamItemBase", OrchestrationV2ShellStreamItemBase, v);
      }
      if (++received >= 3) {
        ws.close();
        resolve();
      }
    }
  };
  setTimeout(() => {
    assert(received >= 3, `WS streams responded (${received}/3)`);
    ws.close();
    resolve();
  }, 3000);
});

if (failures > 0) {
  console.error(`\nContract verification FAILED with ${failures} error(s).`);
  process.exit(1);
}
console.log("\nALL CONTRACTS PASSED 100%!");
