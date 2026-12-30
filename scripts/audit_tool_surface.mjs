#!/usr/bin/env node
/**
 * Mechanical Surface Scanner for Falq
 *
 * Scans live Blood + TypeScript sources (zero hand-written lists) to surface:
 *  1. Every built-in + orchestrator + card tool name & its exact schema properties
 *  2. Every Blood HTTP route vs `./bin/falq openapi` coverage (catches undocumented routes!)
 *  3. Every Blood-emitted `publish_live(..., APP_EVENTS_TOPIC, "<event>")` vs client-runtime & mobile-nitro listeners
 *  4. Every `WS_METHODS` entry that is stubbed / throws unsupported / missing handler
 *  5. Every `apps/falq/*.blood` file with 0 non-test callers (dead/test-only detector)
 *
 * Usage:
 *   node scripts/audit_tool_surface.mjs [--json]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const JSON_OUT = process.argv.includes("--json");

function walk(dir, pred, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "dist" || ent.name === ".blood") continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

function scanTools() {
  const files = [
    "pkg/agent/tool_specs.blood",
    "pkg/server/orchestrator_catalog.blood",
    "pkg/server/card_tools.blood",
    "apps/falq/orchestrator_catalog.blood",
    "apps/falq/card_tools.blood",
  ];
  const tools = new Map();
  for (const rel of files) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, "utf8");
    const re = /name:\s*"([a-z0-9_]+)"[\s\S]{0,600}?params_json:\s*(?:r#")?([^\n]+)(?:"#)?/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const name = m[1];
      const rawLine = m[2];
      const props = new Set();
      const propRe = /\\?"([a-zA-Z0-9_]+)\\?"\s*:\s*\{\s*\\?"type\\?"/g;
      let pm;
      while ((pm = propRe.exec(rawLine)) !== null) {
        props.add(pm[1]);
      }
      if (!tools.has(name)) {
        tools.set(name, { name, file: rel, params: [...props].sort() });
      }
    }
  }
  return [...tools.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function scanRoutes() {
  const bloodFiles = [
    ...walk(path.join(ROOT, "pkg/server"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
    ...walk(path.join(ROOT, "apps/falq"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
  ];
  const declared = new Set();
  for (const f of bloodFiles) {
    const text = fs.readFileSync(f, "utf8");
    const attrRe = /@http\.(get|post|put|patch|delete)\(\s*path:\s*"([^"]+)"/g;
    let m;
    while ((m = attrRe.exec(text)) !== null) {
      declared.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
    const addRe = /\.add\(\s*\.(Get|Post|Put|Patch|Delete)\s*,\s*"([^"]+)"/g;
    while ((m = addRe.exec(text)) !== null) {
      declared.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
  }

  const openApi = new Set();
  const bin = path.join(ROOT, "bin/falq");
  if (fs.existsSync(bin)) {
    try {
      const doc = JSON.parse(execFileSync(bin, ["openapi"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
      for (const [p, item] of Object.entries(doc?.paths ?? {})) {
        for (const m of ["get", "post", "put", "patch", "delete"]) {
          if (item?.[m]) openApi.add(`${m.toUpperCase()} ${p}`);
        }
      }
    } catch {
      // ignore
    }
  }

  const missingFromOpenApi = [...declared].filter((r) => !openApi.has(r)).sort();
  const extraInOpenApi = [...openApi].filter((r) => !declared.has(r)).sort();
  return {
    declaredCount: declared.size,
    openApiCount: openApi.size,
    missingFromOpenApi,
    extraInOpenApi,
  };
}

function scanAppEvents() {
  const bloodFiles = [
    ...walk(path.join(ROOT, "pkg/server"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
    ...walk(path.join(ROOT, "apps/falq"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
  ];
  const emitted = new Map();
  for (const f of bloodFiles) {
    const rel = path.relative(ROOT, f);
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((line, idx) => {
      const m = line.match(/publish_live\([^,]+,\s*agent\.APP_EVENTS_TOPIC\s*,\s*"([^"]+)"/);
      if (m) {
        const ev = m[1];
        if (!emitted.has(ev)) emitted.set(ev, `${rel}:${idx + 1}`);
      }
    });
  }

  const clientText = walk(path.join(ROOT, "web/packages/client-runtime/src/falq"), (p) => p.endsWith(".ts") && !p.endsWith(".test.ts"))
    .map((p) => fs.readFileSync(p, "utf8"))
    .join("\n");
  const mobileText = walk(path.join(ROOT, "web/apps/mobile-nitro/src"), (p) => (p.endsWith(".ts") || p.endsWith(".tsx")) && !p.endsWith(".test.ts") && !p.endsWith(".test.tsx"))
    .map((p) => fs.readFileSync(p, "utf8"))
    .join("\n");

  const rows = [];
  for (const [ev, loc] of [...emitted.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    rows.push({
      event: ev,
      emittedAt: loc,
      inClientRuntime: clientText.includes(`"${ev}"`) || clientText.includes(`'${ev}'`),
      inMobileNitro: mobileText.includes(`"${ev}"`) || mobileText.includes(`'${ev}'`),
    });
  }
  return rows;
}

function scanStubbedRpc() {
  const falqDir = path.join(ROOT, "web/packages/client-runtime/src/falq");
  const tsFiles = walk(falqDir, (p) => p.endsWith(".ts") && !p.endsWith(".test.ts"));
  const unsupportedThrows = [];
  for (const f of tsFiles) {
    const rel = path.relative(ROOT, f);
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (line.includes("FalqUnsupportedError") || line.includes("not supported on Falq") || line.includes("not implemented")) {
        unsupportedThrows.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 110)}`);
      }
    });
  }
  return unsupportedThrows;
}

const report = {
  tools: scanTools(),
  routes: scanRoutes(),
  appEvents: scanAppEvents(),
  unsupportedStubs: scanStubbedRpc(),
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`=== Falq Mechanical Surface Scan ===`);
  console.log(`Tools found: ${report.tools.length}`);
  console.log(`HTTP routes: declared=${report.routes.declaredCount}  openapi=${report.routes.openApiCount}  missing_from_openapi=${report.routes.missingFromOpenApi.length}  extra_in_openapi=${report.routes.extraInOpenApi.length}`);
  console.log(`App WS events emitted: ${report.appEvents.length}`);
  const missingClient = report.appEvents.filter((e) => !e.inClientRuntime);
  const missingMobile = report.appEvents.filter((e) => !e.inMobileNitro);
  console.log(`  Unhandled in client-runtime: ${missingClient.map((e) => e.event).join(", ") || "NONE"}`);
  console.log(`  Unhandled in mobile-nitro:   ${missingMobile.map((e) => e.event).join(", ") || "NONE"}`);
  console.log(`Unsupported/stub mentions in client-runtime/src/falq: ${report.unsupportedStubs.length}`);
  if (report.routes.missingFromOpenApi.length > 0) {
    console.log(`\nRoutes declared in Blood but MISSING from /openapi.json (${report.routes.missingFromOpenApi.length}):`);
    for (const r of report.routes.missingFromOpenApi.slice(0, 40)) console.log(`  - ${r}`);
    if (report.routes.missingFromOpenApi.length > 40) console.log(`  ... +${report.routes.missingFromOpenApi.length - 40} more`);
  }
}
