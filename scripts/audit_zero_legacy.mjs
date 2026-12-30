#!/usr/bin/env node
/**
 * Falq Zero-Legacy Monotonic Ratchet Auditor (`scripts/audit_zero_legacy.mjs`).
 *
 * Measures all 14 legacy engineering metrics directly from source files and enforces
 * `scripts/zero-legacy-budget.json` so legacy counts can ONLY decrease across waves.
 *
 * Usage:
 *   node scripts/audit_zero_legacy.mjs           # Enforce current wave budget
 *   node scripts/audit_zero_legacy.mjs --final   # Enforce final zero-legacy targets
 *   node scripts/audit_zero_legacy.mjs --json    # Machine-readable JSON output
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUDGET_PATH = path.join(ROOT, "scripts", "zero-legacy-budget.json");

function walkFiles(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".nitro" || entry.name === "dist" || entry.name === ".blood") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function countLines(files) {
  let total = 0;
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    if (content.length === 0) continue;
    total += content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
  }
  return total;
}

function countMatches(files, regex) {
  let total = 0;
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    const m = content.match(regex);
    if (m) total += m.length;
  }
  return total;
}

function measure() {
  const appsFalqNonTest = walkFiles(
    path.join(ROOT, "apps/falq"),
    (_full, name) => name.endsWith(".blood") && !name.endsWith("_tests.blood"),
  );
  const pkgServerNonTest = walkFiles(
    path.join(ROOT, "pkg/server"),
    (_full, name) => name.endsWith(".blood") && !name.endsWith("_tests.blood"),
  );
  const serverAndAppNonTest = [...appsFalqNonTest, ...pkgServerNonTest];
  const allPkgManifests = [
    ...walkFiles(path.join(ROOT, "pkg"), (_full, name) => name === "package.blood"),
    ...walkFiles(path.join(ROOT, "apps"), (_full, name) => name === "package.blood"),
  ];
  const pkgStoreNonTest = walkFiles(
    path.join(ROOT, "pkg/store"),
    (_full, name) => name.endsWith(".blood") && !name.endsWith("_tests.blood"),
  );
  const pkgTitleNonTest = walkFiles(
    path.join(ROOT, "pkg/title"),
    (_full, name) => name.endsWith(".blood") && !name.endsWith("_tests.blood"),
  );
  const allProdBlood = [
    ...appsFalqNonTest,
    ...walkFiles(path.join(ROOT, "pkg"), (_full, name) => name.endsWith(".blood") && !name.endsWith("_tests.blood")),
  ];

  const pkgBlood = fs.readFileSync(path.join(ROOT, "apps/falq/package.blood"), "utf8");
  const appsFalqDeps = (pkgBlood.match(/\bDep\s*\{/g) || []).length;

  const clientRuntimeFalq = walkFiles(
    path.join(ROOT, "web/packages/client-runtime/src/falq"),
    (full, name) =>
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !full.includes(`${path.sep}generated${path.sep}`),
  );
  const webPlugins = walkFiles(
    path.join(ROOT, "web/apps/web/src/plugins"),
    (_full, name) => (name.endsWith(".ts") || name.endsWith(".tsx")) && !name.includes(".test."),
  );
  const mobileFalq = walkFiles(
    path.join(ROOT, "web/apps/mobile-nitro/src/falq"),
    (_full, name) => (name.endsWith(".ts") || name.endsWith(".tsx")) && !name.includes(".test."),
  );

  // Check uncalled FalqCoreBridge.nativeLive* / nativeMirror* methods
  const bridgePath = path.join(
    ROOT,
    "web/apps/mobile-nitro/Modules/FalqCore/android/src/main/java/sh/falq/core/FalqCoreBridge.kt",
  );
  let uncalledJni = 0;
  if (fs.existsSync(bridgePath)) {
    const bridgeSrc = fs.readFileSync(bridgePath, "utf8");
    const declared = [...bridgeSrc.matchAll(/external fun (native(?:Live|Mirror)\w+)\(/g)].map((m) => m[1]);
    const kotlinCallers = walkFiles(
      path.join(ROOT, "web/apps/mobile-nitro/Modules/FalqCore/android/src/main/java/com"),
      (_full, name) => name.endsWith(".kt"),
    );
    const callerBlob = kotlinCallers.map((f) => fs.readFileSync(f, "utf8")).join("\n");
    for (const fn of declared) {
      if (!callerBlob.includes(fn)) uncalledJni += 1;
    }
  }

  // Check peer_links_devices_api.blood curl usage
  const peerFile = fs.existsSync(path.join(ROOT, "pkg/server/peer_links_devices_api.blood"))
    ? path.join(ROOT, "pkg/server/peer_links_devices_api.blood")
    : path.join(ROOT, "apps/falq/peer_links_devices_api.blood");
  const peerCurlCalls = fs.existsSync(peerFile) ? countMatches([peerFile], /program:\s*"curl"/g) : 0;

  // Check window.prompt usage in Falq Web components
  const webComponents = walkFiles(
    path.join(ROOT, "web/apps/web/src/components"),
    (_full, name) => (name.endsWith(".ts") || name.endsWith(".tsx")) && !name.includes(".test."),
  );
  const webWindowPrompt = countMatches(webComponents, /\bwindow\.prompt\s*\(/g);

  return {
    apps_falq_loc: countLines(appsFalqNonTest),
    apps_falq_files: appsFalqNonTest.length,
    apps_falq_deps: appsFalqDeps,
    bsqlite_refs: countMatches([...pkgStoreNonTest, ...serverAndAppNonTest, ...allPkgManifests], /\bbsqlite\.|name:\s*"bsqlite"/g),
    manual_route_consts: countMatches(serverAndAppNonTest, /\bconst\s+ROUTE_[A-Z0-9_]+/g),
    shared_with_mutex: countMatches(allProdBlood, /\bShared\.with_mutex\b/g),
    map_new: countMatches(allProdBlood, /\bMap\.new\b/g),
    json_writer_new: countMatches(serverAndAppNonTest, /\bstd\.json\.Writer\.new\b/g),
    peer_curl_calls: peerCurlCalls,
    pkg_title_loc: countLines(pkgTitleNonTest),
    client_runtime_falq_loc: countLines(clientRuntimeFalq),
    web_mobile_plugin_loc: countLines([...webPlugins, ...mobileFalq]),
    uncalled_falqcore_jni: uncalledJni,
    web_window_prompt: webWindowPrompt,
  };
}

const args = new Set(process.argv.slice(2));
const useFinal = args.has("--final");
const asJson = args.has("--json");

const budgetDoc = JSON.parse(fs.readFileSync(BUDGET_PATH, "utf8"));
const budget = useFinal ? budgetDoc.final_targets : budgetDoc.current_budget;
const measured = measure();

const failures = [];
for (const [key, limit] of Object.entries(budget)) {
  const actual = measured[key];
  if (typeof actual !== "number") continue;
  if (actual > limit) {
    failures.push({ key, actual, limit, delta: actual - limit });
  }
}

if (asJson) {
  console.log(JSON.stringify({ ok: failures.length === 0, mode: useFinal ? "final" : "ratchet", measured, budget, failures }, null, 2));
} else {
  console.log(`Zero-Legacy Audit (${useFinal ? "FINAL TARGETS" : `RATCHET ${budgetDoc.wave}`}):`);
  for (const [key, limit] of Object.entries(budget)) {
    const actual = measured[key];
    const ok = actual <= limit;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${key.padEnd(26)} actual=${String(actual).padStart(6)}  budget<=${String(limit).padStart(6)}`);
  }
}

if (failures.length > 0) {
  console.error(`\nFAILED: ${failures.length} zero-legacy metric(s) exceeded budget.`);
  process.exit(1);
}
