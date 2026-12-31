#!/usr/bin/env bun
/**
 * Live Rust <-> TypeScript contract verification gate.
 * Verifies HTTP Cache-Control, OpenAPI 3.1 export, and Effect v4 Schema decoding
 * across HTTP + WS (config/providers, files, terminals, errors, shell).
 */
import * as Schema from "effect/Schema";
import { AuthSessionState, AuthWebSocketTicketResult } from "../src/auth.ts";
import { ExecutionEnvironmentDescriptor } from "../src/environment.ts";
import {
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItemBase,
} from "../src/orchestrationV2.ts";
import {
  ProjectListEntriesResult,
  ProjectReadFileResult,
  ProjectSnapshot,
  ProjectWriteFileResult,
} from "../src/project.ts";
import { ServerConfigStreamEvent, ServerLifecycleStreamEvent } from "../src/server.ts";
import { EnvironmentSpeechStatus } from "../src/speech.ts";
import { TerminalSessionSnapshot } from "../src/terminal.ts";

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

// 3. HTTP Effect Schemas
decode("ExecutionEnvironmentDescriptor", ExecutionEnvironmentDescriptor, await (await fetch(`${BASE}/.well-known/t3/environment`)).json());
decode("AuthSessionState", AuthSessionState, await (await fetch(`${BASE}/api/auth/session`)).json());
decode("AuthWebSocketTicketResult", AuthWebSocketTicketResult, await (await fetch(`${BASE}/api/auth/websocket-ticket/rpc`, { method: "POST" })).json());
decode("OrchestrationV2ShellHttpSnapshot", OrchestrationV2ShellHttpSnapshot, await (await fetch(`${BASE}/api/orchestration/shell`)).json());
decode("ProjectSnapshot", ProjectSnapshot, await (await fetch(`${BASE}/api/projects`)).json());
decode("EnvironmentSpeechStatus", EnvironmentSpeechStatus, await (await fetch(`${BASE}/api/voice/status`)).json());

// 4. Effect v4 WS RPC Streams + Unary Typed File/Terminal/Error Contracts
await new Promise<void>((resolve) => {
  const ws = new WebSocket(`${WS_BASE}/ws`);
  const done = new Set<string>();
  const expected = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

  ws.onopen = () => {
    ws.send(JSON.stringify({ _tag: "Ping" }));
    ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeServerConfig", payload: {}, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "2", tag: "subscribeServerLifecycle", payload: {}, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "3", tag: "orchestration.subscribeShell", payload: {}, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "4", tag: "projects.listEntries", payload: { cwd: "/tmp" }, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "5", tag: "projects.writeFile", payload: { cwd: "/tmp", relativePath: "falq-contract-test.txt", contents: "hello falq" }, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "7", tag: "terminal.open", payload: { threadId: "thr-contract-1", terminalId: "term-contract-1", cwd: "/tmp" }, headers: [] }));
    ws.send(JSON.stringify({ _tag: "Request", id: "8", tag: "projects.listEntries", payload: { cwd: "/nonexistent-falq-dir-xyz" }, headers: [] }));
    ws.send(JSON.stringify({
      _tag: "Request",
      id: "9",
      tag: "orchestration.dispatchCommand",
      payload: {
        type: "thread.create",
        commandId: `cmd-${Date.now()}`,
        threadId: `thr-contract-${Date.now()}`,
        projectId: "proj-contract",
        title: "Contract test thread",
        createdBy: "user",
        creationSource: "web",
        modelSelection: { provider: "opencode", model: "opencode/muse-ember-1.1-free" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
      headers: [],
    }));
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as {
      _tag?: string;
      requestId?: string;
      values?: unknown[];
      exit?: { _tag?: string; value?: unknown; cause?: Array<{ error?: { _tag?: string } }> };
    };
    if (msg._tag === "Pong") {
      console.log("PASS: WS Effect RPC Ping -> Pong");
      return;
    }
    const rid = String(msg.requestId ?? "");
    if (msg._tag === "Chunk" && Array.isArray(msg.values)) {
      for (const v of msg.values) {
        if (rid === "1") {
          decode("WS ServerConfigStreamEvent", ServerConfigStreamEvent, v);
          const providers = ((v as { config?: { providers?: unknown[] } })?.config?.providers ?? []);
          assert(providers.length >= 1, `Live providers discovered (${providers.length})`);
        }
        if (rid === "2") decode("WS ServerLifecycleStreamEvent", ServerLifecycleStreamEvent, v);
        if (rid === "3") decode("WS OrchestrationV2ShellStreamItemBase", OrchestrationV2ShellStreamItemBase, v);
      }
      done.add(rid);
    } else if (msg._tag === "Exit" && msg.exit) {
      if (rid === "4") decode("WS projects.listEntries", ProjectListEntriesResult, msg.exit.value);
      if (rid === "5") {
        decode("WS projects.writeFile", ProjectWriteFileResult, msg.exit.value);
        ws.send(JSON.stringify({ _tag: "Request", id: "6", tag: "projects.readFile", payload: { cwd: "/tmp", relativePath: "falq-contract-test.txt" }, headers: [] }));
      }
      if (rid === "6") decode("WS projects.readFile", ProjectReadFileResult, msg.exit.value);
      if (rid === "7") decode("WS terminal.open", TerminalSessionSnapshot, msg.exit.value);
      if (rid === "8") {
        const errTag = msg.exit.cause?.[0]?.error?._tag;
        assert(errTag === "ProjectListEntriesError", `WS error carries exact _tag=ProjectListEntriesError (got ${String(errTag)})`);
      }
      if (rid === "9") {
        const seq = (msg.exit.value as { sequence?: unknown })?.sequence;
        assert(typeof seq === "number", `WS orchestration.dispatchCommand (flat thread.create) returned sequence=${String(seq)}`);
      }
      done.add(rid);
    }
    if (expected.every((k) => done.has(k))) {
      ws.close();
      resolve();
    }
  };

  setTimeout(() => {
    assert(done.size === expected.length, `All WS contracts answered (${done.size}/${expected.length})`);
    ws.close();
    resolve();
  }, 4000);
});

if (failures > 0) {
  console.error(`\nContract verification FAILED with ${failures} error(s).`);
  process.exit(1);
}
console.log("\nALL CONTRACTS PASSED 100%!");
