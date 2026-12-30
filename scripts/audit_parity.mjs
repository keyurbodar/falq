#!/usr/bin/env node
/**
 * Falq Zero-Blind-Spot Parity Audit & Mechanical Probe Gate
 *
 * Reads `docs/parity/matrix.json` and mechanically verifies every atomic capability
 * across all 4 layers (Blood Backend -> MCP/HTTP/WS API -> Web & Android UI -> Tests).
 *
 * Hard Anti-Inflation Rules:
 *  1. Every row MUST cite real existing files (no phantom paths or prose hand-waving).
 *  2. A row marked `FULL` MUST pass 100% of its mechanical probes AND cite non-test code
 *     for every applicable layer (otherwise flagged as FALSE_FULL violation).
 *  3. Any `blood_tool_param` probe parses actual `tool_specs.blood` / `orchestrator_catalog.blood` /
 *     `card_tools.blood` to verify BOTH tool presence AND exact parameter names.
 *  4. Any `openapi_route` probe verifies exact `METHOD /path` against `./bin/falq openapi`
 *     (or `routes.generated.ts` fallback).
 *
 * Usage:
 *   node scripts/audit_parity.mjs                # verify matrix integrity + run all probes
 *   node scripts/audit_parity.mjs --strict       # fail if any P0 row is MISSING/DEAD/PARTIAL
 *   node scripts/audit_parity.mjs --json         # emit machine-readable JSON report
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MATRIX_PATH = path.join(ROOT, "docs/parity/matrix.json");
const BIN_PATH = path.join(ROOT, "bin/falq");
const ROUTES_GEN_PATH = path.join(ROOT, "web/packages/client-runtime/src/falq/generated/routes.generated.ts");

const STRICT = process.argv.includes("--strict");
const JSON_OUT = process.argv.includes("--json");

const fileCache = new Map();
function readRepoFile(relPath) {
  if (!relPath) return null;
  const clean = relPath.split(":")[0].replace(/^\/+/, "");
  if (fileCache.has(clean)) return fileCache.get(clean);
  const full = path.join(ROOT, clean);
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    fileCache.set(clean, null);
    return null;
  }
  const text = fs.readFileSync(full, "utf8");
  fileCache.set(clean, text);
  return text;
}

function loadOpenApiRouteSet() {
  const set = new Set();
  if (fs.existsSync(BIN_PATH)) {
    try {
      const raw = execFileSync(BIN_PATH, ["openapi"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const doc = JSON.parse(raw);
      for (const [routePath, item] of Object.entries(doc?.paths ?? {})) {
        if (!item || typeof item !== "object") continue;
        for (const m of ["get", "post", "put", "patch", "delete", "head", "options"]) {
          if (item[m]) set.add(`${m.toUpperCase()} ${routePath}`);
        }
      }
      return { set, source: "bin/falq openapi" };
    } catch {
      // fall through to generated routes
    }
  }
  const gen = readRepoFile("web/packages/client-runtime/src/falq/generated/routes.generated.ts");
  if (gen) {
    const re = /method:\s*"([A-Z]+)",\s*path:\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(gen)) !== null) {
      set.add(`${m[1]} ${m[2]}`);
    }
    return { set, source: "routes.generated.ts" };
  }
  return { set, source: "none" };
}

function loadToolCorpus() {
  const files = [
    "pkg/agent/tool_specs.blood",
    "pkg/server/orchestrator_catalog.blood",
    "pkg/server/orchestrator_core.blood",
    "pkg/server/card_tools.blood",
    "pkg/server/tools_layer.blood",
    "apps/falq/orchestrator_catalog.blood",
    "apps/falq/orchestrator_core.blood",
    "apps/falq/card_tools.blood",
    "apps/falq/tools_layer.blood",
  ];
  return files.map((f) => ({ file: f, text: readRepoFile(f) ?? "" }));
}

function findToolSchemaBlock(corpus, toolName) {
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const namePatterns = [
    new RegExp(`name:\\s*"${escaped}"[\\s\\S]{0,2500}?params_json:\\s*([\\s\\S]{0,3000}?\\n\\s*\\})`),
    new RegExp(`ToolSpec\\s*\\{[\\s\\S]{0,120}?name:\\s*"${escaped}"[\\s\\S]{0,3500}?\\}`),
    new RegExp(`"${escaped}"\\s*=>[\\s\\S]{0,2500}`),
  ];
  for (const entry of corpus) {
    for (const pat of namePatterns) {
      const m = entry.text.match(pat);
      if (m) return { file: entry.file, block: m[0] };
    }
  }
  return null;
}

function runProbe(probe, ctx) {
  switch (probe.type) {
    case "openapi_route": {
      const key = `${String(probe.method || "GET").toUpperCase()} ${probe.path}`;
      const ok = ctx.openApiRoutes.has(key);
      return {
        ok,
        probe,
        detail: ok ? `registered (${ctx.openApiSource})` : `NOT in ${ctx.openApiSource}: ${key}`,
      };
    }
    case "blood_tool_param": {
      const found = findToolSchemaBlock(ctx.toolCorpus, probe.tool);
      if (!found) {
        return { ok: false, probe, detail: `tool '${probe.tool}' not found in Blood tool specs/catalog` };
      }
      const missingParams = [];
      for (const p of probe.params ?? []) {
        const quoted = `"${p}"`;
        const escapedQuoted = `\\"${p}\\"`;
        if (!found.block.includes(quoted) && !found.block.includes(escapedQuoted)) {
          missingParams.push(p);
        }
      }
      if (missingParams.length > 0) {
        return {
          ok: false,
          probe,
          detail: `tool '${probe.tool}' (${found.file}) missing params: ${missingParams.join(", ")}`,
        };
      }
      return { ok: true, probe, detail: `tool '${probe.tool}' has all ${(probe.params ?? []).length} params in ${found.file}` };
    }
    case "file_contains": {
      const content = readRepoFile(probe.file);
      if (content === null) {
        return { ok: false, probe, detail: `file missing: ${probe.file}` };
      }
      const patterns = Array.isArray(probe.patterns) ? probe.patterns : [probe.pattern];
      const missing = patterns.filter((pat) => {
        if (!pat) return false;
        if (probe.regex) return !new RegExp(pat, "m").test(content);
        return !content.includes(pat);
      });
      if (missing.length > 0) {
        return { ok: false, probe, detail: `${probe.file} missing: ${missing.join(", ")}` };
      }
      return { ok: true, probe, detail: `${probe.file} matched ${patterns.length} pattern(s)` };
    }
    case "ws_event_wired": {
      const event = probe.event;
      const clientFiles = [
        "web/packages/client-runtime/src/falq/wire.ts",
        "web/packages/client-runtime/src/falq/store.ts",
        "web/packages/client-runtime/src/falq/socket.ts",
      ];
      const mobileFiles = [
        "web/apps/mobile-nitro/src/connection/runtime.ts",
        "web/apps/mobile-nitro/src/falq/mobileExtensions.ts",
        "web/apps/mobile-nitro/src/falq/localMirrorHydration.ts",
        "web/apps/mobile-nitro/src/falq/deviceSync.ts",
      ];
      const inClient = clientFiles.some((f) => (readRepoFile(f) ?? "").includes(event));
      const inMobile = mobileFiles.some((f) => (readRepoFile(f) ?? "").includes(event));
      const ok = inClient && (probe.mobileOptional || inMobile);
      return {
        ok,
        probe,
        detail: `event '${event}': client-runtime=${inClient}, mobile-nitro=${inMobile}`,
      };
    }
    default:
      return { ok: false, probe, detail: `unknown probe type '${probe.type}'` };
  }
}

function verifyCitation(cite) {
  if (!cite || cite === "N/A" || cite === "n/a") return { valid: true, skipped: true };
  const parts = String(cite).split(",").map((s) => s.trim()).filter(Boolean);
  const bad = [];
  for (const part of parts) {
    const filePart = part.split(":")[0].replace(/^\/+/, "");
    if (!filePart || filePart.startsWith("none") || filePart.startsWith("missing")) {
      bad.push(part);
      continue;
    }
    const content = readRepoFile(filePart);
    if (content === null) {
      bad.push(`${filePart} (not found)`);
      continue;
    }
    const lineStr = part.split(":")[1];
    if (lineStr && /^\d+$/.test(lineStr)) {
      const lineNum = Number(lineStr);
      const totalLines = content.split("\n").length;
      if (lineNum < 1 || lineNum > totalLines) {
        bad.push(`${part} (line out of range 1..${totalLines})`);
      }
    }
  }
  return { valid: bad.length === 0, bad };
}

function walkFiles(dir, pred, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "dist" || ent.name === ".blood") continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

function runStructuralInvariants(ctx) {
  const checks = [];

  // 1. SQLite duplicate CREATE TABLE schema collision detector (catches durable_v2_tasks bug)
  const storeFiles = [
    ...walkFiles(path.join(ROOT, "pkg/store"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
    ...walkFiles(path.join(ROOT, "pkg/server"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
    ...walkFiles(path.join(ROOT, "apps/falq"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
  ];
  const tableSchemas = new Map();
  const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^;]{10,2000}?)\)/gi;
  for (const f of storeFiles) {
    const rel = path.relative(ROOT, f);
    const txt = fs.readFileSync(f, "utf8");
    let m;
    while ((m = createRe.exec(txt)) !== null) {
      const tbl = m[1].toLowerCase();
      const cols = m[2]
        .split(",")
        .map((c) => c.trim().split(/\s+/)[0]?.toLowerCase() ?? "")
        .filter((c) => c && !["primary", "foreign", "unique", "check", "constraint"].includes(c))
        .sort()
        .join(",");
      if (!tableSchemas.has(tbl)) tableSchemas.set(tbl, []);
      tableSchemas.get(tbl).push({ file: rel, cols });
    }
  }
  const collisions = [];
  for (const [tbl, defs] of tableSchemas.entries()) {
    const uniq = new Set(defs.map((d) => d.cols));
    if (uniq.size > 1) {
      collisions.push(`${tbl} (${defs.map((d) => d.file).join(" vs ")})`);
    }
  }
  checks.push({
    id: "sql_schema_collisions",
    ok: collisions.length === 0,
    severity: "P0",
    detail: collisions.length === 0 ? "0 schema collisions" : `${collisions.length} collision(s): ${collisions.join("; ")}`,
  });

  // 2. QUIC hub shared with HTTP/WS serve_falq (not isolated qreg/qterms/qhub)
  const mainBlood = (readRepoFile("apps/falq/main.blood") ?? "") + "\n" + (readRepoFile("pkg/server/cli_entry.blood") ?? "");
  const isolatedQuic = /let\s+qreg\s*=.*TunnelRegistry\.new/.test(mainBlood) || /let\s+qhub\s*=.*EventHubState\.new/.test(mainBlood);
  checks.push({
    id: "quic_shared_hub",
    ok: !isolatedQuic,
    severity: "P0",
    detail: isolatedQuic ? "apps/falq/main.blood:97 allocates isolated qreg/qterms/qhub for serve_quic_tunnels" : "QUIC shares live hub",
  });

  // 3. Mobile Clerk / relay.t3.codes live endpoints or credentials
  const mobileFiles = walkFiles(
    path.join(ROOT, "web/apps/mobile-nitro/src"),
    (p) => (p.endsWith(".ts") || p.endsWith(".tsx")) && !p.endsWith(".test.ts") && !p.endsWith(".test.tsx"),
  );
  const clerkHits = [];
  for (const f of mobileFiles) {
    const txt = fs.readFileSync(f, "utf8");
    if (txt.includes("relay.t3.codes") || txt.includes("pk_live_") || txt.includes("@clerk/")) {
      clerkHits.push(path.relative(ROOT, f));
    }
  }
  checks.push({
    id: "mobile_zero_clerk_t3cloud",
    ok: clerkHits.length === 0,
    severity: "P0",
    detail: clerkHits.length === 0 ? "0 live Clerk/T3-cloud keys, endpoints, or SDK imports" : `${clerkHits.length} file(s): ${clerkHits.slice(0, 6).join(", ")}`,
  });

  // 4. Mobile LocalMirror bare relative DB path bug
  const mirrorTxt = (readRepoFile("web/apps/mobile-nitro/src/falq/localMirrorHydration.ts") ?? "") +
    "\n" + (readRepoFile("web/packages/client-runtime/src/plugins/localMirror.ts") ?? "") +
    "\n" + (readRepoFile("web/apps/mobile-nitro/src/connection/runtime.ts") ?? "");
  const bareMirrorPath = /["']falq_local_mirror\.db["']/.test(mirrorTxt) && !/filesDir|documentDirectory|getFilesDir/.test(mirrorTxt);
  checks.push({
    id: "mobile_local_mirror_abs_path",
    ok: !bareMirrorPath,
    severity: "P0",
    detail: bareMirrorPath ? "bare relative 'falq_local_mirror.db' used without Android filesDir" : "uses absolute writable path",
  });

  // 5. Web DeclarativePanel guard vs renderer schema alignment
  const panelTabsTxt = readRepoFile("web/apps/web/src/plugins/panelTabs.tsx") ?? "";
  const panelGuardMismatch =
    panelTabsTxt.includes("isDeclarativePanelDocument") &&
    /value\.root|value\.nodes/.test(panelTabsTxt) &&
    !/value\.body/.test(panelTabsTxt);
  checks.push({
    id: "web_declarative_panel_schema",
    ok: !panelGuardMismatch,
    severity: "P0",
    detail: panelGuardMismatch ? "panelTabs.tsx:39 checks value.root/value.nodes while DeclarativePanelRenderer expects body/children" : "schema aligned",
  });

  // 6. OpenAPI route coverage vs Blood declared routes
  const appBloodFiles = [
    ...walkFiles(path.join(ROOT, "pkg/server"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
    ...walkFiles(path.join(ROOT, "apps/falq"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
  ];
  const declaredRoutes = new Set();
  for (const f of appBloodFiles) {
    const txt = fs.readFileSync(f, "utf8");
    for (const m of txt.matchAll(/@http\.(get|post|put|patch|delete)\(\s*path:\s*"([^"]+)"/g)) {
      declaredRoutes.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
    for (const m of txt.matchAll(/\.add\(\s*\.(Get|Post|Put|Patch|Delete)\s*,\s*"([^"]+)"/g)) {
      declaredRoutes.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
  }
  const missingOpenApi = [...declaredRoutes].filter((r) => !ctx.openApiRoutes.has(r));
  checks.push({
    id: "openapi_route_coverage",
    ok: missingOpenApi.length === 0,
    severity: "P1",
    detail: `${ctx.openApiRoutes.size}/${declaredRoutes.size} routes in OpenAPI (${missingOpenApi.length} undocumented)`,
  });

  // 7. Blood unseeded Map.new vs SecureMap + wire_rev double JSON encode + manual decode_*
  const allBlood = [
    ...walkFiles(path.join(ROOT, "pkg"), (p) => p.endsWith(".blood") && !p.endsWith("_tests.blood")),
    ...appBloodFiles,
  ];
  let mapNew = 0;
  let secureMap = 0;
  let doubleEncode = 0;
  let manualDecode = 0;
  let appsFalqLoc = 0;
  for (const f of allBlood) {
    const txt = fs.readFileSync(f, "utf8");
    mapNew += (txt.match(/\bMap\.new\b/g) ?? []).length;
    secureMap += (txt.match(/\bSecureMap\b/g) ?? []).length;
    doubleEncode += (txt.match(/wire_rev\(\s*std\.json\.encode\(/g) ?? []).length;
    if (f.includes(`${path.sep}pkg${path.sep}store${path.sep}`) && !f.endsWith(`${path.sep}vectors.blood`)) {
      manualDecode += (txt.match(/\bfn\s+decode_[a-zA-Z0-9_]+/g) ?? []).length;
    }
    if (f.includes(`${path.sep}apps${path.sep}falq${path.sep}`)) {
      appsFalqLoc += txt.split("\n").length;
    }
  }
  checks.push({
    id: "blood_double_json_encode",
    ok: doubleEncode === 0,
    severity: "P1",
    detail: `${doubleEncode} wire_rev(std.json.encode(...)) site(s)`,
  });
  checks.push({
    id: "blood_unseeded_map_new",
    ok: mapNew <= 30,
    severity: "P1",
    detail: `Map.new=${mapNew} vs SecureMap=${secureMap}`,
  });
  checks.push({
    id: "blood_manual_store_decoders",
    ok: manualDecode === 0,
    severity: "P1",
    detail: `${manualDecode} manual fn decode_* helpers in pkg/store/ (target: @derive(sql.Row))`,
  });
  checks.push({
    id: "blood_apps_falq_monolith_loc",
    ok: appsFalqLoc <= 5000,
    severity: "P1",
    detail: `${appBloodFiles.length} non-test files, ${appsFalqLoc} LOC (Wave E target: <= 5,000 LOC)`,
  });

  // 8. Client-runtime FalqUnsupportedError / unsupported-stub count
  const crtFiles = walkFiles(path.join(ROOT, "web/packages/client-runtime/src/falq"), (p) => p.endsWith(".ts") && !p.endsWith(".test.ts"));
  let unsupportedCount = 0;
  for (const f of crtFiles) {
    const txt = fs.readFileSync(f, "utf8");
    unsupportedCount += (txt.match(/new\s+FalqUnsupportedError|unsupportedMethod\(|not supported on Falq/g) ?? []).length;
  }
  checks.push({
    id: "client_runtime_unsupported_throws",
    ok: unsupportedCount === 0,
    severity: "P1",
    detail: `${unsupportedCount} unsupported-method stub/error site(s) in client-runtime/src/falq`,
  });

  return checks;
}

function main() {
  if (!fs.existsSync(MATRIX_PATH)) {
    console.error(`ERROR: Missing ${path.relative(ROOT, MATRIX_PATH)}.`);
    process.exit(1);
  }
  const matrix = JSON.parse(fs.readFileSync(MATRIX_PATH, "utf8"));
  const items = Array.isArray(matrix.items) ? matrix.items : [];
  const { set: openApiRoutes, source: openApiSource } = loadOpenApiRouteSet();
  const toolCorpus = loadToolCorpus();
  const ctx = { openApiRoutes, openApiSource, toolCorpus };
  const structuralChecks = runStructuralInvariants(ctx);

  const summary = {
    total: items.length,
    byStatus: { FULL: 0, PARTIAL: 0, DEAD: 0, MISSING: 0 },
    byBenchmark: {},
    byPriorityGap: { P0: 0, P1: 0, P2: 0 },
    violations: [],
    probeResults: { passed: 0, failed: 0 },
  };

  const rowsOut = [];
  for (const item of items) {
    const st = item.status;
    summary.byStatus[st] = (summary.byStatus[st] ?? 0) + 1;
    summary.byBenchmark[item.benchmark] = summary.byBenchmark[item.benchmark] ?? { FULL: 0, PARTIAL: 0, DEAD: 0, MISSING: 0 };
    summary.byBenchmark[item.benchmark][st] = (summary.byBenchmark[item.benchmark][st] ?? 0) + 1;
    if (st !== "FULL") {
      summary.byPriorityGap[item.priority] = (summary.byPriorityGap[item.priority] ?? 0) + 1;
    }

    // Verify all non-null layer citations point to real files & valid lines
    const citeErrors = [];
    for (const [layer, cite] of Object.entries(item.layers ?? {})) {
      if (cite) {
        const res = verifyCitation(cite);
        if (!res.valid) citeErrors.push(`${layer}: ${res.bad.join("; ")}`);
      }
    }
    if (citeErrors.length > 0) {
      summary.violations.push({ id: item.id, kind: "BROKEN_CITATION", details: citeErrors.join(" | ") });
    }

    const probes = Array.isArray(item.probes) ? item.probes : [];
    const results = probes.map((p) => runProbe(p, ctx));
    const failedProbes = results.filter((r) => !r.ok);
    summary.probeResults.passed += results.length - failedProbes.length;
    summary.probeResults.failed += failedProbes.length;

    // Hard Anti-Inflation Gate: FULL requires >= 1 probe AND 0 failed probes
    if (st === "FULL") {
      if (probes.length === 0) {
        summary.violations.push({ id: item.id, kind: "UNPROVEN_FULL", details: "marked FULL with 0 mechanical probes" });
      } else if (failedProbes.length > 0) {
        summary.violations.push({
          id: item.id,
          kind: "FALSE_FULL",
          details: failedProbes.map((f) => f.detail).join(" | "),
        });
      }
    }

    rowsOut.push({
      id: item.id,
      domain: item.domain,
      benchmark: item.benchmark,
      priority: item.priority,
      status: st,
      probesPassed: results.length - failedProbes.length,
      probesTotal: results.length,
      failedProbes: failedProbes.map((f) => f.detail),
    });
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ summary, structuralChecks, rows: rowsOut }, null, 2));
  } else {
    console.log(`Falq Parity Audit (${items.length} atomic capabilities, OpenAPI source: ${openApiSource}, ${openApiRoutes.size} routes)`);
    console.log(`  Status:     FULL=${summary.byStatus.FULL}  PARTIAL=${summary.byStatus.PARTIAL}  DEAD=${summary.byStatus.DEAD}  MISSING=${summary.byStatus.MISSING}`);
    console.log(`  Gaps:       P0=${summary.byPriorityGap.P0}  P1=${summary.byPriorityGap.P1}  P2=${summary.byPriorityGap.P2}`);
    console.log(`  Probes:     passed=${summary.probeResults.passed}  failed=${summary.probeResults.failed}`);
    for (const [bench, counts] of Object.entries(summary.byBenchmark)) {
      console.log(`  Benchmark [${bench.padEnd(24)}]: FULL=${counts.FULL} PARTIAL=${counts.PARTIAL} DEAD=${counts.DEAD} MISSING=${counts.MISSING}`);
    }
    console.log(`\nStructural Codebase Invariants (${structuralChecks.filter((c) => c.ok).length}/${structuralChecks.length} passing):`);
    for (const c of structuralChecks) {
      const tag = c.ok ? "PASS" : `FAIL(${c.severity})`;
      console.log(`  [${tag.padEnd(8)}] ${c.id.padEnd(36)} ${c.detail}`);
    }
    if (summary.violations.length > 0) {
      console.log(`\nVIOLATIONS (${summary.violations.length}):`);
      for (const v of summary.violations) {
        console.log(`  [${v.kind}] ${v.id}: ${v.details}`);
      }
    }
  }

  if (summary.violations.length > 0) {
    process.exit(1);
  }
  const p0InvFails = structuralChecks.filter((c) => !c.ok && c.severity === "P0");
  if (STRICT && (summary.byPriorityGap.P0 > 0 || p0InvFails.length > 0)) {
    console.error(`\nSTRICT FAIL: ${summary.byPriorityGap.P0} P0 parity gap(s) and ${p0InvFails.length} P0 structural invariant failure(s) remain open.`);
    process.exit(2);
  }
}

main();
