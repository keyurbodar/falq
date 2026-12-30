#!/usr/bin/env node
/**
 * Falq OpenAPI 3.1 -> TypeScript Route + Typed Client + Schema Codegen.
 *
 * Single source of truth: Blood `@derive(http.Api)` / `@derive(std.JsonSchema)` contracts
 * exported by `./bin/falq openapi`.
 * Usage:
 *   node scripts/gen_ts_sdk.mjs                 # regenerate routes.generated.ts & client.generated.ts
 *   node scripts/gen_ts_sdk.mjs --check         # exit 1 if any generated file is out of date
 *   node scripts/gen_ts_sdk.mjs --input <file>  # read OpenAPI JSON from a file
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin/falq");
const GEN_DIR = path.join(ROOT, "web/packages/client-runtime/src/falq/generated");
const ROUTES_FILE = path.join(GEN_DIR, "routes.generated.ts");
const CLIENT_FILE = path.join(GEN_DIR, "client.generated.ts");
const WIRE_FILE = path.join(GEN_DIR, "wire.generated.ts");
const ENDPOINTS_FILE = path.join(GEN_DIR, "endpoints.generated.ts");
const CHECK_ONLY = process.argv.includes("--check");

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

function readOpenApiJson() {
  const inputIdx = process.argv.indexOf("--input");
  if (inputIdx >= 0 && process.argv[inputIdx + 1]) {
    return fs.readFileSync(path.resolve(process.argv[inputIdx + 1]), "utf8");
  }
  if (!fs.existsSync(BIN)) {
    throw new Error(
      `Missing Release binary ${BIN}. Build with 'blood build falq.main --release -o bin/falq' first.`,
    );
  }
  return execFileSync(BIN, ["openapi"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function collectRoutes(doc) {
  const pathsObj = doc?.paths && typeof doc.paths === "object" ? doc.paths : {};
  const entries = [];
  for (const [routePath, pathItem] of Object.entries(pathsObj).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const m of HTTP_METHODS) {
      const op = pathItem[m];
      if (!op || typeof op !== "object") continue;
      entries.push({
        method: m.toUpperCase(),
        path: routePath,
        summary: typeof op.summary === "string" ? op.summary : "",
        operationId: typeof op.operationId === "string" ? op.operationId : "",
      });
    }
  }
  return entries;
}

function generateRoutesTs(doc, entries) {
  const lines = [
    "// AUTO-GENERATED from `./bin/falq openapi` (Blood @derive(http.Api) contracts).",
    "// DO NOT EDIT BY HAND — regenerate with `node scripts/gen_ts_sdk.mjs`.",
    "",
    `export const FALQ_OPENAPI_VERSION = ${JSON.stringify(String(doc?.openapi ?? "3.1.0"))} as const;`,
    "",
    "export interface FalqOpenApiRoute {",
    '  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";',
    "  readonly path: string;",
    "  readonly summary: string;",
    "}",
    "",
    "export const FALQ_ROUTES = [",
    ...entries.map(
      (e) =>
        `  { method: ${JSON.stringify(e.method)}, path: ${JSON.stringify(e.path)}, summary: ${JSON.stringify(e.summary)} },`,
    ),
    "] as const satisfies ReadonlyArray<FalqOpenApiRoute>;",
    "",
    'export type FalqRouteMethod = (typeof FALQ_ROUTES)[number]["method"];',
    'export type FalqRoutePath = (typeof FALQ_ROUTES)[number]["path"];',
    "",
    "export const FALQ_ROUTE_COUNT = FALQ_ROUTES.length;",
    "",
    "export const FALQ_ROUTE_SET: ReadonlySet<string> = new Set(",
    "  FALQ_ROUTES.map((r) => `${r.method} ${r.path}`),",
    ");",
    "",
    "export function isKnownFalqRoute(method: string, routePath: string): boolean {",
    "  return FALQ_ROUTE_SET.has(`${method.toUpperCase()} ${routePath}`);",
    "}",
    "",
  ];
  return lines.join("\n");
}

function sanitizeIdent(name) {
  const cleaned = String(name).replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

function schemaToTsType(schema, indent = "  ") {
  if (!schema || typeof schema !== "object") return "unknown";
  if (typeof schema.$ref === "string") {
    const refName = schema.$ref.split("/").pop();
    return refName ? sanitizeIdent(refName) : "unknown";
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return schema.oneOf.map((s) => schemaToTsType(s, indent)).join(" | ");
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return schema.anyOf.map((s) => schemaToTsType(s, indent)).join(" | ");
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return schema.allOf.map((s) => schemaToTsType(s, indent)).join(" & ");
  }
  const typeField = schema.type;
  if (Array.isArray(typeField)) {
    return typeField
      .map((t) => schemaToTsType({ ...schema, type: t }, indent))
      .join(" | ");
  }
  switch (typeField) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const itemType = schemaToTsType(schema.items, indent);
      return `ReadonlyArray<${itemType}>`;
    }
    case "object": {
      const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
      if (props && Object.keys(props).length > 0) {
        const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
        const nextIndent = `${indent}  `;
        const fields = Object.entries(props)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => {
            const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
            const opt = reqSet.has(k) ? "" : "?";
            return `${nextIndent}readonly ${key}${opt}: ${schemaToTsType(v, nextIndent)};`;
          });
        return `{\n${fields.join("\n")}\n${indent}}`;
      }
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        return `Readonly<Record<string, ${schemaToTsType(schema.additionalProperties, indent)}>>`;
      }
      return "Readonly<Record<string, unknown>>";
    }
    default:
      if (schema.properties && typeof schema.properties === "object") {
        return schemaToTsType({ ...schema, type: "object" }, indent);
      }
      return "unknown";
  }
}

function generateComponentSchemas(doc) {
  const schemas = doc?.components?.schemas;
  if (!schemas || typeof schemas !== "object") {
    return { names: [], lines: [] };
  }
  const names = Object.keys(schemas).sort((a, b) => a.localeCompare(b));
  const lines = [];
  for (const rawName of names) {
    const schema = schemas[rawName];
    const ident = sanitizeIdent(rawName);
    if (
      schema &&
      typeof schema === "object" &&
      (schema.type === "object" || (schema.properties && typeof schema.properties === "object")) &&
      !Array.isArray(schema.oneOf) &&
      !Array.isArray(schema.anyOf) &&
      !Array.isArray(schema.enum)
    ) {
      const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
      const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
      lines.push(`export interface ${ident} {`);
      for (const [k, v] of Object.entries(props).sort(([a], [b]) => a.localeCompare(b))) {
        const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
        const opt = reqSet.has(k) ? "" : "?";
        lines.push(`  readonly ${key}${opt}: ${schemaToTsType(v, "  ")};`);
      }
      lines.push("}");
      lines.push("");
    } else {
      lines.push(`export type ${ident} = ${schemaToTsType(schema, "  ")};`);
      lines.push("");
    }
  }
  return { names: names.map(sanitizeIdent), lines };
}

function generateClientTs(doc, entries) {
  const byMethod = new Map();
  for (const e of entries) {
    if (!byMethod.has(e.method)) byMethod.set(e.method, []);
    byMethod.get(e.method).push(e.path);
  }
  const orderedMethods = [...byMethod.keys()].sort((a, b) => a.localeCompare(b));
  const { names: schemaNames, lines: schemaLines } = generateComponentSchemas(doc);

  const lines = [
    "// AUTO-GENERATED from `./bin/falq openapi` (Blood @derive(http.Api) contracts).",
    "// DO NOT EDIT BY HAND — regenerate with `node scripts/gen_ts_sdk.mjs`.",
    'import type { FalqRouteMethod } from "./routes.generated.ts";',
    "",
    "export type FalqRouteQueryValue = string | number | boolean | undefined;",
    "export type FalqRouteQuery = Readonly<Record<string, FalqRouteQueryValue>>;",
    "",
    "export interface GeneratedFalqRequestOptions {",
    "  readonly query?: FalqRouteQuery;",
    "  readonly json?: unknown;",
    "  readonly body?: BodyInit;",
    "  readonly headers?: Readonly<Record<string, string>>;",
    "}",
    "",
    "export interface GeneratedFalqTransport {",
    "  request<T = unknown>(",
    "    method: FalqRouteMethod,",
    "    path: string,",
    "    opts?: GeneratedFalqRequestOptions,",
    "  ): Promise<T>;",
    "}",
    "",
    "export interface FalqRoutesByMethod {",
    ...orderedMethods.map((method) => {
      const paths = [...new Set(byMethod.get(method))].sort((a, b) => a.localeCompare(b));
      return `  readonly ${method}:\n    | ${paths.map((p) => JSON.stringify(p)).join("\n    | ")};`;
    }),
    "}",
    "",
    "export type FalqMethodName = keyof FalqRoutesByMethod;",
    "export type FalqPathForMethod<M extends FalqMethodName> = FalqRoutesByMethod[M];",
    "",
    "type ExtractPathParamNames<P extends string> =",
    "  P extends `${string}{${infer Param}}${infer Rest}`",
    "    ? Param | ExtractPathParamNames<Rest>",
    "    : never;",
    "",
    "export type FalqPathParams<P extends string> =",
    "  [ExtractPathParamNames<P>] extends [never]",
    "    ? Readonly<Record<string, never>> | undefined",
    "    : { readonly [K in ExtractPathParamNames<P>]: string | number };",
    "",
    "export function interpolateFalqPath<P extends string>(",
    "  templatePath: P,",
    "  params?: Readonly<Record<string, string | number>>,",
    "): string {",
    "  return templatePath.replace(/\\{([^}]+)\\}/g, (_, key: string) => {",
    "    const val = params?.[key];",
    "    if (val === undefined) {",
    "      throw new Error(`Missing required Falq route parameter '${key}' for '${templatePath}'.`);",
    "    }",
    "    return encodeURIComponent(String(val));",
    "  });",
    "}",
    "",
    "export function appendFalqQuery(path: string, query?: FalqRouteQuery): string {",
    "  if (!query) return path;",
    "  const search = new URLSearchParams();",
    "  for (const [k, v] of Object.entries(query)) {",
    "    if (v !== undefined) search.set(k, String(v));",
    "  }",
    "  const qs = search.toString();",
    "  if (qs === \"\") return path;",
    "  return path.includes(\"?\") ? `${path}&${qs}` : `${path}?${qs}`;",
    "}",
    "",
    "export function buildFalqRoutePath<",
    "  M extends FalqMethodName,",
    "  P extends FalqPathForMethod<M>,",
    ">(",
    "  _method: M,",
    "  templatePath: P,",
    "  params?: FalqPathParams<P>,",
    "  query?: FalqRouteQuery,",
    "): string {",
    "  const interpolated = interpolateFalqPath(",
    "    templatePath,",
    "    params as Readonly<Record<string, string | number>> | undefined,",
    "  );",
    "  return appendFalqQuery(interpolated, query);",
    "}",
    "",
    "export function callRoute<",
    "  M extends FalqMethodName,",
    "  P extends FalqPathForMethod<M>,",
    "  T = unknown,",
    ">(",
    "  transport: GeneratedFalqTransport,",
    "  method: M,",
    "  templatePath: P,",
    "  params?: FalqPathParams<P>,",
    "  opts?: GeneratedFalqRequestOptions,",
    "): Promise<T> {",
    "  const fullPath = buildFalqRoutePath(method, templatePath, params, opts?.query);",
    "  const forwardOpts =",
    "    opts === undefined",
    "      ? undefined",
    "      : {",
    "          ...(opts.json !== undefined ? { json: opts.json } : {}),",
    "          ...(opts.body !== undefined ? { body: opts.body } : {}),",
    "          ...(opts.headers !== undefined ? { headers: opts.headers } : {}),",
    "        };",
    "  return transport.request<T>(method, fullPath, forwardOpts);",
    "}",
    "",
    `export const FALQ_GENERATED_SCHEMA_NAMES = [${schemaNames.map((n) => JSON.stringify(n)).join(", ")}] as const;`,
    "",
    ...schemaLines,
  ];
  return lines.join("\n");
}

const raw = readOpenApiJson();
const doc = JSON.parse(raw);
const entries = collectRoutes(doc);
const targets = [
  { file: ROUTES_FILE, content: generateRoutesTs(doc, entries) },
  { file: CLIENT_FILE, content: generateClientTs(doc, entries) },
];

if (CHECK_ONLY) {
  let stale = false;
  for (const { file, content } of targets) {
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (existing !== content) {
      console.error(
        `FAIL: ${path.relative(ROOT, file)} is out of date with './bin/falq openapi'. Run 'node scripts/gen_ts_sdk.mjs'.`,
      );
      stale = true;
    }
  }
  for (const extra of [WIRE_FILE, ENDPOINTS_FILE]) {
    if (!fs.existsSync(extra)) {
      console.error(`FAIL: ${path.relative(ROOT, extra)} is missing.`);
      stale = true;
    }
  }
  if (stale) process.exit(1);
  console.log(
    `ok: ${targets.map((t) => path.relative(ROOT, t.file)).join(", ")} are fresh (${entries.length} OpenAPI routes).`,
  );
  process.exit(0);
}

fs.mkdirSync(GEN_DIR, { recursive: true });
for (const { file, content } of targets) {
  fs.writeFileSync(file, content, "utf8");
  console.log(`Generated ${path.relative(ROOT, file)} (${entries.length} OpenAPI routes).`);
}
