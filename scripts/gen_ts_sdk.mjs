#!/usr/bin/env node
/**
 * Falq OpenAPI 3.1 -> TypeScript Route Contract Generator.
 *
 * Single source of truth: Blood `@derive(http.Api)` contracts exported by `./bin/falq openapi`.
 * Usage:
 *   node scripts/gen_ts_sdk.mjs          # regenerate routes.generated.ts
 *   node scripts/gen_ts_sdk.mjs --check  # exit 1 if routes.generated.ts is out of date
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin/falq");
const OUT_FILE = path.join(ROOT, "web/packages/client-runtime/src/falq/generated/routes.generated.ts");
const CHECK_ONLY = process.argv.includes("--check");

function readOpenApiJson() {
  const inputIdx = process.argv.indexOf("--input");
  if (inputIdx >= 0 && process.argv[inputIdx + 1]) {
    return fs.readFileSync(path.resolve(process.argv[inputIdx + 1]), "utf8");
  }
  if (!fs.existsSync(BIN)) {
    throw new Error(`Missing Release binary ${BIN}. Build with 'blood build falq.main --release -o bin/falq' first.`);
  }
  return execFileSync(BIN, ["openapi"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function generateTs(doc) {
  const pathsObj = doc?.paths && typeof doc.paths === "object" ? doc.paths : {};
  const entries = [];
  const methods = ["get", "post", "put", "patch", "delete", "head", "options"];

  for (const [routePath, pathItem] of Object.entries(pathsObj).sort(([a], [b]) => a.localeCompare(b))) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const m of methods) {
      const op = pathItem[m];
      if (!op || typeof op !== "object") continue;
      entries.push({
        method: m.toUpperCase(),
        path: routePath,
        summary: typeof op.summary === "string" ? op.summary : "",
      });
    }
  }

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
  return { content: lines.join("\n"), count: entries.length };
}

const raw = readOpenApiJson();
const doc = JSON.parse(raw);
const { content, count } = generateTs(doc);

if (CHECK_ONLY) {
  const existing = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, "utf8") : "";
  if (existing !== content) {
    console.error(`FAIL: ${path.relative(ROOT, OUT_FILE)} is out of date with './bin/falq openapi'. Run 'node scripts/gen_ts_sdk.mjs'.`);
    process.exit(1);
  }
  console.log(`ok: ${path.relative(ROOT, OUT_FILE)} is fresh (${count} OpenAPI routes).`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, content, "utf8");
console.log(`Generated ${path.relative(ROOT, OUT_FILE)} (${count} OpenAPI routes).`);
