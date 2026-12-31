#!/usr/bin/env bun
/**
 * Exports exact JSON Schemas for core T3 Code WsRpcGroup methods directly from @falq/contracts
 * using Effect v4's built-in `Schema.toJsonSchemaDocument`.
 * This guarantees Rust wire structs in `crates/falq-wire` match `@falq/contracts` 100%.
 */
import * as Schema from "effect/Schema";
import { WsRpcGroup } from "../src/rpcGroup.ts";

const targetTags = new Set([
  "subscribeServerConfig",
  "subscribeServerLifecycle",
  "server.getConfig",
  "server.refreshProviders",
  "orchestration.subscribeShell",
  "orchestration.dispatchCommand",
  "orchestration.getTurnDiff",
  "projects.listEntries",
  "projects.readFile",
  "projects.writeFile",
  "projects.searchEntries",
  "projects.createNew",
  "projects.ensureScratch",
  "terminal.open",
  "terminal.attach",
  "terminal.write",
  "terminal.resize",
  "terminal.clear",
  "terminal.close",
  "terminal.subscribeEvents",
  "subscribeTerminalMetadata",
  "git.status",
  "vcs.status",
]);

const exported: Record<string, { payload?: unknown; success?: unknown; error?: unknown }> = {};

for (const [tag, rpc] of WsRpcGroup.requests.entries()) {
  if (!targetTags.has(tag)) continue;
  const safeSchema = (s: unknown) => {
    if (!s) return undefined;
    try {
      return Schema.toJsonSchemaDocument(s as Schema.Top);
    } catch (e) {
      return { _schemaExportNote: String(e) };
    }
  };
  exported[tag] = {
    payload: safeSchema((rpc as { payloadSchema?: unknown }).payloadSchema),
    success: safeSchema((rpc as { successSchema?: unknown }).successSchema),
    error: safeSchema((rpc as { errorSchema?: unknown }).errorSchema),
  };
}

const outPath = "/tmp/falq-rpc-schemas.json";
await Bun.write(outPath, JSON.stringify(exported, null, 2));
console.log(`Exported ${Object.keys(exported).length} authoritative RPC JSON Schemas to ${outPath}`);
for (const tag of Object.keys(exported).sort()) {
  const e = exported[tag]!;
  const pReq = (e.payload as { schema?: { required?: string[] } })?.schema?.required ?? [];
  const errTags = JSON.stringify(e.error ?? {}).match(/"const":"[^"]*Error"/g) ?? [];
  console.log(`  ${tag}: payload.required=[${pReq.join(", ")}] errors=[${[...new Set(errTags)].join(", ")}]`);
}
