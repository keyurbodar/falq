/**
 * Authoritative Contract Exporter:
 * Walks ALL 285 WS RPCs in `WsRpcGroup` and ALL 74 HTTP endpoints in `EnvironmentHttpApi`
 * from pristine `@t3tools/contracts` and exports exact Effect v4 JSON Schemas + error tags
 * to `crates/falq-wire/contracts-ir.json`.
 */
import * as Schema from "effect/Schema";
import { WsRpcGroup } from "../src/rpc.ts";
import { EnvironmentHttpApi } from "../src/environmentHttp.ts";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

function safeToJsonSchema(schema: unknown): unknown {
  if (!schema || (typeof schema !== "object" && typeof schema !== "function")) return null;
  try {
    return Schema.toJsonSchemaDocument(schema as Schema.Top);
  } catch (err) {
    return { _schemaExportError: err instanceof Error ? err.message : String(err) };
  }
}

function extractErrorTags(doc: unknown): string[] {
  const tags = new Set<string>();
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    const props = obj.properties as Record<string, unknown> | undefined;
    if (props && typeof props === "object" && props._tag && typeof props._tag === "object") {
      const tagObj = props._tag as Record<string, unknown>;
      if (typeof tagObj.const === "string") tags.add(tagObj.const);
      if (Array.isArray(tagObj.enum)) {
        for (const e of tagObj.enum) if (typeof e === "string") tags.add(e);
      }
    }
    for (const v of Object.values(obj)) walk(v);
  };
  walk(doc);
  return [...tags].sort();
}

const wsRpcs: Record<
  string,
  {
    tag: string;
    isStream: boolean;
    errorTags: string[];
    payload: unknown;
    success: unknown;
    error: unknown;
  }
> = {};

const reqMap = WsRpcGroup.requests as ReadonlyMap<string, any>;
for (const [tag, rpc] of reqMap.entries()) {
  const payload = safeToJsonSchema(rpc.payloadSchema);
  const success = safeToJsonSchema(rpc.successSchema);
  const error = safeToJsonSchema(rpc.errorSchema);
  const isStream =
    Boolean(rpc.stream) ||
    Boolean(rpc.successSchema?.ast?._tag === "Transformation" && String(tag).includes("subscribe")) ||
    String(tag).startsWith("subscribe") ||
    String(tag).includes(".subscribe") ||
    tag === "terminal.attach" ||
    tag === "terminal.observe";
  wsRpcs[tag] = {
    tag,
    isStream,
    errorTags: extractErrorTags(error),
    payload,
    success,
    error,
  };
}

const httpEndpoints: Array<{
  group: string;
  name: string;
  method: string;
  path: string;
  payload: unknown;
  success: unknown;
  error: unknown;
  errorTags: string[];
}> = [];

for (const [groupName, group] of Object.entries(EnvironmentHttpApi.groups as Record<string, any>)) {
  for (const [epName, ep] of Object.entries((group.endpoints ?? {}) as Record<string, any>)) {
    const errorDoc = safeToJsonSchema(ep.errorSchema);
    httpEndpoints.push({
      group: groupName,
      name: epName,
      method: String(ep.method ?? "GET").toUpperCase(),
      path: String(ep.path ?? ""),
      payload: safeToJsonSchema(ep.payloadSchema),
      success: safeToJsonSchema(ep.successSchema),
      error: errorDoc,
      errorTags: extractErrorTags(errorDoc),
    });
  }
}

const ir = {
  sourceCommit: "d367c452072ab371f2734c9ec26d221a80097b0e",
  wsRpcCount: Object.keys(wsRpcs).length,
  httpEndpointCount: httpEndpoints.length,
  wsRpcs,
  httpEndpoints,
};

const outPath = resolve(import.meta.dir, "../../../../crates/falq-wire/contracts-ir.json");
writeFileSync(outPath, JSON.stringify(ir, null, 2) + "\n");
console.log(
  `Exported ${ir.wsRpcCount} WS RPCs + ${ir.httpEndpointCount} HTTP endpoints -> ${outPath}`,
);
