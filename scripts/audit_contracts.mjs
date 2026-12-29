#!/usr/bin/env node
/**
 * Falq Extreme Cross-Layer Contract Auditor (8 Layers — Zero-Noise Edition)
 *
 * Catches the exact classes of bugs that unit tests & mocked tests miss:
 *   Layer 1: Prompt/Shared MCP tool names vs actual Blood orchestrator MCP registry
 *   Layer 2: Authoritative `ExecutionEnvironmentCapabilities` schema vs `mapping.ts` + SKIP list
 *   Layer 3: Client-Runtime / Web / Mobile / CLI `/api/...` calls & HTTP methods vs Blood mounted routes
 *   Layer 4: `WS_METHODS` completeness + real silent no-op / stub / non-SKIP refusal detector
 *   Layer 5: Write-only `falq_meta` keys & unqueried/unwritten SQLite tables in Blood backend
 *   Layer 6: Backend `publish_live` / `publish_thread_event` vs `wire.ts`, `store.ts`, & Mobile handlers
 *   Layer 7: Authoritative `OrchestrationV2Command` union vs `client-runtime/src/falq/commands.ts`
 *   Layer 8: Authoritative `OrchestrationV2TurnItem` (chat card) union vs `turns.ts` & Mobile renderers
 *
 * Usage:
 *   node scripts/audit_contracts.mjs [--json] [--strict]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STRICT = process.argv.includes("--strict");
const JSON_OUT = process.argv.includes("--json");

// Explicitly skipped features per LEFT.md SKIP section (intentional non-goals)
const SKIP_CAPABILITIES = new Set([
  // T3 Cloud Relay / Clerk / Managed Hosting / Browser Cloud Voice
  "cloudRelay",
  "relay",
  "clerkAuth",
  "managedHosting",
  "cloudVoiceTranscription",
  // Electron Desktop / npm self-updater / boot-service updater
  "electronDesktop",
  "desktopAppUpdate",
  "desktopAppChannelSwitch",
  "serverSelfUpdate",
  "serverSelfUpdateProgress",
  "serverInstallation",
  "serverUpdateStaging",
  "npmReleaseLookup",
  "autoUpdate",
  "nativeMenus",
  "desktopNotifications",
  // Windows-only drive paths (Falq daemon targets Linux/macOS/Android)
  "windowsDrivePaths",
  // Expo / Simlock / iOS Simulator
  "simlock",
  "iosSimulator",
  // ChatGPT web-cookie handoff
  "chatgptHandoff",
  "chatgptWebHandoff",
  // Non-GitHub issue trackers & forges (Linear / Jira / GitLab / Bitbucket)
  "linear",
  "jira",
  "gitlab",
  "gitLabIssueSummaries",
  "issueTrackerAccounts",
  "bitbucket",
  "azureDevops",
  "forgejo",
  // Deferred features
  "designMode",
  "visualDesignMode",
  "multiAccountFailover",
  "slackBot",
  "telegramBot",
  "discordBot",
]);

const SKIP_WS_METHODS = new Set([
  // T3 Cloud / Relay / Clerk / Electron / Self-update / npm release
  "server.updateServer",
  "server.updateServerWithProgress",
  "server.restartServer",
  "server.checkForUpdates",
  "server.getNpmRelease",
  "server.commitDesktopUpdate",
  "cloud.getRelayClientStatus",
  "cloud.installRelayClient",
  "auth.exchangeClerkToken",
  "auth.refreshCloudSession",
  // ChatGPT web-cookie handoff
  "provider.chatgpt.reconnect-profile",
  "provider.chatgpt.import-profile",
  "provider.chatgpt.handoff.subscribe",
  // Expo EAS / Simlock (iOS simulator)
  "device.easAccount",
  "device.simlockIdentity",
  // Non-GitHub external issue trackers (Linear / Jira)
  "issueTrackers.list",
  "issueTrackers.connect",
  "issueTrackers.bindProject",
]);

function walkFiles(dir, exts, excludeDirs = new Set(["node_modules", ".git", "dist", "build", ".nitro", ".blood", "android"])) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (excludeDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts, excludeDirs));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function rel(p) {
  return path.relative(ROOT, p);
}

function isTestFile(p) {
  return (
    p.endsWith("_tests.blood") ||
    p.endsWith(".test.ts") ||
    p.endsWith(".test.tsx") ||
    p.endsWith(".browser.test.ts") ||
    p.endsWith(".browser.test.tsx") ||
    p.includes("/__tests__/")
  );
}

/** Extracts a balanced `{ ... }` block starting at the first `{` at or after `startIdx`. */
function extractBalancedBraces(src, startIdx) {
  const openIdx = src.indexOf("{", startIdx);
  if (openIdx === -1) return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") { i++; continue; }
      if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inTemplate = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return null;
}

/** Extracts top-level property keys from a JS/TS object literal or Schema.Struct body. */
function extractTopLevelKeys(block) {
  const keys = new Set();
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let lineBuf = "";

  const flushLine = () => {
    if (depth === 0) {
      const m = lineBuf.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/);
      if (m) keys.add(m[1]);
    }
    lineBuf = "";
  };

  for (let i = 0; i < block.length; i++) {
    const ch = block[i];
    const next = block[i + 1];
    if (inLineComment) {
      if (ch === "\n") { inLineComment = false; flushLine(); }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") { inBlockComment = false; i++; }
      continue;
    }
    if (inSingle) { if (ch === "\\") { i++; continue; } if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === "\\") { i++; continue; } if (ch === '"') inDouble = false; continue; }
    if (inTemplate) { if (ch === "\\") { i++; continue; } if (ch === "`") inTemplate = false; continue; }
    if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inTemplate = true; continue; }
    if (ch === "\n") { flushLine(); continue; }
    if (depth === 0) lineBuf += ch;
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
  }
  flushLine();
  return keys;
}

const findings = [];
function addFinding(layer, severity, title, location, detail) {
  findings.push({ layer, severity, title, location, detail });
}

// ============================================================================
// LAYER 1: Prompt / Shared MCP Tool Names vs Actual Blood MCP Registry
// ============================================================================
function auditLayer1Tools() {
  const bloodFiles = [
    ...walkFiles(path.join(ROOT, "apps/falq"), [".blood"]),
    ...walkFiles(path.join(ROOT, "pkg/agent"), [".blood"]),
  ].filter((f) => !isTestFile(f));
  const registeredTools = new Set();

  for (const f of bloodFiles) {
    if (!(f.includes("orchestrator") || f.includes("mcp") || f.includes("sync_api") || f.includes("tools_layer") || f.includes("ext_api") || f.includes("tool_specs"))) {
      continue;
    }
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:\bname:\s*"([a-z][a-z0-9_-]{2,})"|\btool_def\(\s*"([a-z][a-z0-9_-]{2,})"|"(falq_[a-z0-9_]+|t3_[a-z0-9_]+|phone_[a-z0-9_]+)")/g)) {
      const name = m[1] || m[2] || m[3];
      if (name) registeredTools.add(name);
    }
  }

  // Only scan prompt/context/system-instruction files and string literals (skip WASM C-FFI bindings in falqCompute.ts)
  const tsSearchDirs = [
    path.join(ROOT, "web/packages/shared/src"),
    path.join(ROOT, "web/packages/client-runtime/src/falq"),
    path.join(ROOT, "web/apps/web/src"),
    path.join(ROOT, "web/apps/mobile-nitro/src"),
  ];

  const referencedTools = new Map();
  // Match MCP tool call instructions in strings/prompts: e.g. `t3_thread_read(...)`, `falq_foo(...)`, `phone_act(...)`
  const PROMPT_TOOL_RE = /[`"'][^`"']*\b((?:t3|phone)_[a-z][a-z0-9_]{2,})\s*\(/g;
  const BACKTICK_TOOL_RE = /`((?:t3|falq|phone)_[a-z][a-z0-9_]{2,})\s*\(/g;

  for (const dir of tsSearchDirs) {
    for (const f of walkFiles(dir, [".ts", ".tsx"]).filter((p) => !isTestFile(p))) {
      if (f.endsWith("falqCompute.ts")) continue; // WASM C-FFI exports, not MCP tools
      const lines = fs.readFileSync(f, "utf8").split("\n");
      lines.forEach((line, idx) => {
        for (const re of [PROMPT_TOOL_RE, BACKTICK_TOOL_RE]) {
          for (const m of line.matchAll(re)) {
            const tool = m[1];
            if (!referencedTools.has(tool)) referencedTools.set(tool, new Set());
            referencedTools.get(tool).add(`${rel(f)}:${idx + 1}`);
          }
        }
      });
    }
  }

  // Also scan Blood system prompts for `t3_*` / `phone_*` tool call instructions!
  for (const f of bloodFiles) {
    if (f.includes("orchestrator_core") || f.includes("orchestrator_catalog")) continue;
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (line.trim().startsWith("//")) return;
      for (const m of line.matchAll(/`((?:t3|phone)_[a-z][a-z0-9_]{2,})\s*\(/g)) {
        const tool = m[1];
        if (!referencedTools.has(tool)) referencedTools.set(tool, new Set());
        referencedTools.get(tool).add(`${rel(f)}:${idx + 1}`);
      }
    });
  }

  for (const [tool, locs] of referencedTools.entries()) {
    if (!registeredTools.has(tool)) {
      addFinding(
        "L1:Prompt-MCP-Tool",
        "P0",
        `Prompt instructs agent to call unregistered MCP tool '${tool}'`,
        [...locs].slice(0, 3).join(", "),
        `Not found in Falq's Blood orchestrator/MCP tool registry (apps/falq/orchestrator_*.blood).`,
      );
    }
  }

  return { registeredTools: registeredTools.size, referencedTools: referencedTools.size };
}

// ============================================================================
// LAYER 2: Authoritative ExecutionEnvironmentCapabilities vs mapping.ts
// ============================================================================
function auditLayer2Capabilities() {
  const envSchemaPath = path.join(ROOT, "web/packages/contracts/src/environment.ts");
  const envSrc = fs.readFileSync(envSchemaPath, "utf8");
  const schemaAnchor = envSrc.indexOf("export const ExecutionEnvironmentCapabilities = Schema.Struct(");
  const schemaBlock = schemaAnchor >= 0 ? extractBalancedBraces(envSrc, schemaAnchor) : null;
  const schemaCaps = schemaBlock ? extractTopLevelKeys(schemaBlock) : new Set();

  const mappingPath = path.join(ROOT, "web/packages/client-runtime/src/falq/mapping.ts");
  const mappingSrc = fs.readFileSync(mappingPath, "utf8");
  const mapAnchor = mappingSrc.indexOf("export function falqDescriptor(");
  const capAnchor = mapAnchor >= 0 ? mappingSrc.indexOf("capabilities:", mapAnchor) : -1;
  const capBlock = capAnchor >= 0 ? extractBalancedBraces(mappingSrc, capAnchor) : null;
  const declaredCaps = capBlock ? extractTopLevelKeys(capBlock) : new Set();

  for (const flag of schemaCaps) {
    if (SKIP_CAPABILITIES.has(flag)) continue;
    if (!declaredCaps.has(flag)) {
      // Check if Web or Mobile UI or client-runtime/state actually gates behavior on this capability
      const uiFiles = [
        ...walkFiles(path.join(ROOT, "web/apps/web/src"), [".ts", ".tsx"]),
        ...walkFiles(path.join(ROOT, "web/apps/mobile-nitro/src"), [".ts", ".tsx"]),
        ...walkFiles(path.join(ROOT, "web/packages/client-runtime/src/state"), [".ts"]),
      ].filter((p) => !isTestFile(p));
      const uiRe = new RegExp(`capabilities\\??\\.${flag}\\b`);
      const uiRefs = [];
      for (const uf of uiFiles) {
        const uLines = fs.readFileSync(uf, "utf8").split("\n");
        uLines.forEach((ul, ui) => {
          if (uiRe.test(ul)) uiRefs.push(`${rel(uf)}:${ui + 1}`);
        });
      }
      if (uiRefs.length > 0) {
        addFinding(
          "L2:Capabilities-GatingUI",
          "P1",
          `UI gates behavior on 'capabilities.${flag}' (${uiRefs.length} refs) but mapping.ts omits it`,
          uiRefs.slice(0, 3).join(", "),
          `Omitted from falqDescriptor().capabilities — hides or disables live UI unless enabled or added to SKIP_CAPABILITIES.`,
        );
      } else {
        addFinding(
          "L2:Capabilities-Unused",
          "P2",
          `Contract capability '${flag}' is omitted from falqDescriptor().capabilities (0 UI refs)`,
          "web/packages/client-runtime/src/falq/mapping.ts",
          `Defined in ExecutionEnvironmentCapabilities (environment.ts); check if server-only or SKIP.`,
        );
      }
    }
  }

  // Also flag any declared capability in mapping.ts that isn't in the schema (stale/typo)
  for (const flag of declaredCaps) {
    if (!schemaCaps.has(flag)) {
      addFinding(
        "L2:Capabilities",
        "P2",
        `mapping.ts declares unknown capability '${flag}' not in ExecutionEnvironmentCapabilities`,
        "web/packages/client-runtime/src/falq/mapping.ts",
        `Check for typo or removed contract field.`,
      );
    }
  }

  return { schemaCaps: schemaCaps.size, declaredCaps: declaredCaps.size };
}

// ============================================================================
// LAYER 3: HTTP Route & Method Matrix (Client-Runtime / Web / Mobile / CLI vs Blood)
// ============================================================================
function normalizeRoutePath(raw) {
  let p = raw.split("?")[0].trim();
  p = p.replace(/\$\{[^}]+\}/g, "{}").replace(/\{[^}]+\}/g, "{}").replace(/:[a-zA-Z0-9_]+/g, "{}");
  p = p.replace(/\/+/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function routeMatchesSet(norm, mountedSet) {
  if (mountedSet.has(norm)) return true;
  const callSegs = norm.split("/");
  for (const m of mountedSet) {
    if (m.endsWith("/*")) {
      const prefix = m.slice(0, -2);
      if (norm === prefix || norm.startsWith(prefix + "/")) return true;
    }
    const mSegs = m.split("/");
    if (mSegs.length !== callSegs.length) continue;
    let ok = true;
    for (let i = 0; i < mSegs.length; i++) {
      if (mSegs[i] !== "{}" && callSegs[i] !== "{}" && mSegs[i] !== callSegs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function auditLayer3Routes() {
  const bloodFiles = walkFiles(path.join(ROOT, "apps/falq"), [".blood"]).filter((f) => !isTestFile(f));
  const mountedByMethod = new Map([
    ["GET", new Set()],
    ["POST", new Set()],
    ["PUT", new Set()],
    ["PATCH", new Set()],
    ["DELETE", new Set()],
  ]);
  const allMountedPaths = new Set();

  for (const f of bloodFiles) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/@http\.(get|post|put|patch|delete)\(\s*path:\s*"([^"]+)"/g)) {
      const meth = m[1].toUpperCase();
      const norm = normalizeRoutePath(m[2]);
      mountedByMethod.get(meth)?.add(norm);
      allMountedPaths.add(norm);
    }
    for (const m of src.matchAll(/\.add\(\s*\.(Get|Post|Put|Patch|Delete)\s*,\s*"([^"]+)"/g)) {
      const meth = m[1].toUpperCase();
      const norm = normalizeRoutePath(m[2]);
      mountedByMethod.get(meth)?.add(norm);
      allMountedPaths.add(norm);
    }
  }
  // Wildcard handlers handled explicitly by prefix dispatch in ext_api.blood / api.blood
  for (const extra of [
    ["GET", "/api/v1/ext/{}/assets/*"],
    ["GET", "/api/v1/extensions/{}/assets/*"],
  ]) {
    mountedByMethod.get(extra[0])?.add(extra[1]);
    allMountedPaths.add(extra[1]);
  }

  const callerFiles = [
    ...walkFiles(path.join(ROOT, "web/packages/client-runtime/src/falq"), [".ts"]),
    ...walkFiles(path.join(ROOT, "web/apps/web/src"), [".ts", ".tsx"]),
    ...walkFiles(path.join(ROOT, "web/apps/mobile-nitro/src"), [".ts", ".tsx"]),
    path.join(ROOT, "apps/falq/cli_json.blood"),
  ].filter((f) => fs.existsSync(f) && !isTestFile(f));

  const seenMissing = new Set();
  for (const f of callerFiles) {
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.startsWith("///")) return;
      for (const m of line.matchAll(/["'`](\/api\/(?:v1\/|pull-requests\/|observability\/)[a-zA-Z0-9_/${}.:?&=-]+)["'`]/g)) {
        const rawPath = m[1];
        if (rawPath.includes("...") || rawPath.endsWith("/") || line.includes("startsWith") || line.includes("starts_with")) continue;
        const norm = normalizeRoutePath(rawPath);
        if (/^\/api\/v1\/(threads|projects|machines|extensions|ext|workflows|webhooks|review|github|blobs|peer-links|devices)\/\{\}$/.test(norm)) {
          if (line.includes("+") || line.includes("suffix") || line.includes("tail")) continue;
        }
        if (!routeMatchesSet(norm, allMountedPaths)) {
          if (!seenMissing.has(norm)) {
            seenMissing.add(norm);
            addFinding(
              "L3:HTTP-Route",
              "P0",
              `Unmounted HTTP route called: ${norm}`,
              `${rel(f)}:${idx + 1}`,
              `Literal '${rawPath}' does not match any mounted route in apps/falq/*.blood.`,
            );
          }
          continue;
        }
        // Check explicit HTTP method strictly within the same single call expression
        const urlIdx = line.indexOf(rawPath);
        const tailOfLine = line.slice(urlIdx + rawPath.length);
        // Only pull next line if the current line has an unclosed `{` or `(` right after the URL
        const opensObj = tailOfLine.includes("{") && !tailOfLine.includes("}");
        const sameCall = opensObj ? `${tailOfLine} ${lines[idx + 1] ?? ""}` : tailOfLine;
        const beforeUrl = line.slice(Math.max(0, urlIdx - 40), urlIdx);
        const methMatch =
          sameCall.match(/method:\s*["'](GET|POST|PUT|PATCH|DELETE)["']/) ||
          beforeUrl.match(/cli_http_json\(\s*"(GET|POST|PUT|PATCH|DELETE)"/);
        if (methMatch) {
          const meth = (methMatch[1] || methMatch[2]).toUpperCase();
          const set = mountedByMethod.get(meth);
          if (set && !routeMatchesSet(norm, set)) {
            const key = `${meth} ${norm}`;
            if (!seenMissing.has(key)) {
              seenMissing.add(key);
              const allowed = [...mountedByMethod.entries()]
                .filter(([, s]) => routeMatchesSet(norm, s))
                .map(([k]) => k)
                .join(", ");
              addFinding(
                "L3:HTTP-Method",
                "P0",
                `HTTP method mismatch: ${meth} ${norm} (server only mounts: ${allowed})`,
                `${rel(f)}:${idx + 1}`,
                `Will fail with HTTP 405 Method Not Allowed at runtime.`,
              );
            }
          }
        }
      }
    });
  }

  return { mountedPaths: allMountedPaths.size, checkedFiles: callerFiles.length };
}

// ============================================================================
// LAYER 4: WS_METHODS Completeness & Real Silent Stub Detector
// ============================================================================
function auditLayer4WsMethods() {
  const rpcPath = path.join(ROOT, "web/packages/contracts/src/rpc.ts");
  const rpcSrc = fs.readFileSync(rpcPath, "utf8");

  const wsBlock = rpcSrc.match(/export const WS_METHODS\s*=\s*\{([\s\S]*?)\}\s*as const/);
  const allMethods = new Map();
  if (wsBlock) {
    for (const m of wsBlock[1].matchAll(/^\s*([a-zA-Z0-9_]+)\s*:\s*"([^"]+)"/gm)) {
      allMethods.set(m[1], m[2]);
    }
  }

  const falqFiles = walkFiles(path.join(ROOT, "web/packages/client-runtime/src/falq"), [".ts"]).filter((p) => !isTestFile(p));
  const implementedKeys = new Set();
  const stubCandidates = [];

  for (const f of falqFiles) {
    const lines = fs.readFileSync(f, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*\[WS_METHODS\.([a-zA-Z0-9_]+)\]\s*:(.*)$/);
      if (!m) continue;
      const key = m[1];
      implementedKeys.add(key);
      const methodStr = allMethods.get(key) ?? key;
      if (SKIP_WS_METHODS.has(methodStr)) continue;

      // Only inspect the direct top-level handler expression (first 3 lines after key)
      const head = [m[2], lines[i + 1] ?? "", lines[i + 2] ?? ""].join(" ").replace(/\s+/g, " ").trim();
      if (/^\([^)]*\)\s*=>\s*Effect\.void\b/.test(head)) {
        stubCandidates.push({ key, methodStr, loc: `${rel(f)}:${i + 1}`, reason: "top-level handler is `() => Effect.void` silent no-op" });
      } else if (/^\([^)]*\)\s*=>\s*Stream\.(never|empty)\b/.test(head)) {
        stubCandidates.push({ key, methodStr, loc: `${rel(f)}:${i + 1}`, reason: "top-level handler is `() => Stream.never/empty`" });
      } else if (/^\([^)]*\)\s*=>\s*Effect\.fail\(\s*new\s+FalqUnsupportedError/.test(head)) {
        stubCandidates.push({ key, methodStr, loc: `${rel(f)}:${i + 1}`, reason: "unconditionally fails with `FalqUnsupportedError`" });
      }
    }
  }

  for (const [key, methodStr] of allMethods.entries()) {
    if (SKIP_WS_METHODS.has(methodStr)) continue;
    if (!implementedKeys.has(key)) {
      addFinding(
        "L4:WS-Method",
        "P1",
        `Unwired WS_METHODS.${key} ("${methodStr}")`,
        "web/packages/client-runtime/src/falq/",
        `No handler registered in client-runtime/src/falq/*.ts (falls through to Proxy -> FalqUnsupportedError).`,
      );
    }
  }

  for (const s of stubCandidates) {
    addFinding(
      "L4:WS-Stub",
      "P1",
      `Stub/No-op handler for WS_METHODS.${s.key} ("${s.methodStr}")`,
      s.loc,
      s.reason,
    );
  }

  return { totalWsMethods: allMethods.size, implemented: implementedKeys.size };
}

// ============================================================================
// LAYER 5: Blood Write-Only `falq_meta` Keys & Unqueried/Unwritten SQLite Tables
// ============================================================================
function auditLayer5BloodStorage() {
  const bloodFiles = [
    ...walkFiles(path.join(ROOT, "apps/falq"), [".blood"]),
    ...walkFiles(path.join(ROOT, "pkg/store"), [".blood"]),
  ].filter((f) => !isTestFile(f));

  const fullProdCode = bloodFiles.map((f) => ({ f, src: fs.readFileSync(f, "utf8") }));
  const allCodeText = fullProdCode.map((x) => x.src).join("\n");

  // Resolve `const FOO_KEY: str = "..."` definitions so we catch const meta keys too
  const constMap = new Map();
  for (const { src } of fullProdCode) {
    for (const m of src.matchAll(/\bconst\s+([A-Z][A-Z0-9_]+)\s*:\s*str\s*=\s*"([^"]+)"/g)) {
      constMap.set(m[1], m[2]);
    }
  }

  // 1. Check both `s.set_meta("key", val)` / `s.set_meta(CONST, val)` AND `w*_set_meta(fx, "key"|CONST, val)`
  const writtenMetaKeys = new Map(); // resolvedKey -> { loc, constName? }
  for (const { f, src } of fullProdCode) {
    const lines = src.split("\n");
    lines.forEach((line, idx) => {
      // Method call form: `.set_meta("key", ...)` or `.set_meta(CONST, ...)`
      for (const m of line.matchAll(/\.set_meta\(\s*(?:"([a-zA-Z0-9_.:-]+?)(?:\$\{|")|([A-Z][A-Z0-9_]+)\s*,)/g)) {
        const key = m[1] || constMap.get(m[2]);
        const constName = m[2] || null;
        if (key && !writtenMetaKeys.has(key)) {
          writtenMetaKeys.set(key, { loc: `${rel(f)}:${idx + 1}`, constName });
        }
      }
      // Helper call form: `w3_set_meta(fx, "key"|CONST, ...)`
      for (const m of line.matchAll(/\bw\d_set_meta\(\s*[^,]+,\s*(?:"([a-zA-Z0-9_.:-]+?)(?:\$\{|")|([A-Z][A-Z0-9_]+)\s*,)/g)) {
        const key = m[1] || constMap.get(m[2]);
        const constName = m[2] || null;
        if (key && !writtenMetaKeys.has(key)) {
          writtenMetaKeys.set(key, { loc: `${rel(f)}:${idx + 1}`, constName });
        }
      }
    });
  }

  for (const [key, info] of writtenMetaKeys.entries()) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const constPat = info.constName ? `|${info.constName}` : "";
    const readRe = new RegExp(`(?:get_meta|w\\d_get_meta|list_meta|key\\s*=\\s*'|LIKE\\s*')[^\\n]*(?:${escaped}${constPat})`);
    if (!readRe.test(allCodeText)) {
      addFinding(
        "L5:WriteOnly-Meta",
        "P1",
        `Write-only falq_meta key/prefix '${key}'`,
        info.loc,
        `Written via set_meta but never read by any production get_meta call in apps/falq or pkg/store.`,
      );
    }
  }

  // 2. Check CREATE TABLE tables are both written and selected in production
  const tables = new Map();
  for (const { f, src } of fullProdCode) {
    const lines = src.split("\n");
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z][a-z0-9_]*)/gi)) {
        const t = m[1];
        if (!tables.has(t)) tables.set(t, `${rel(f)}:${idx + 1}`);
      }
    });
  }

  for (const [table, loc] of tables.entries()) {
    const hasSelect = new RegExp(`FROM\\s+${table}\\b|JOIN\\s+${table}\\b`, "i").test(allCodeText);
    const hasWrite = new RegExp(`INTO\\s+${table}\\b|UPDATE\\s+${table}\\b`, "i").test(allCodeText);
    if (!hasSelect || !hasWrite) {
      addFinding(
        "L5:SQLite-Table",
        "P2",
        `SQLite table '${table}' is ${!hasSelect ? "never queried" : "never written"} in production`,
        loc,
        `hasSelect=${hasSelect}, hasWrite=${hasWrite}`,
      );
    }
  }

  return { checkedMetaKeys: writtenMetaKeys.size, checkedTables: tables.size };
}

// ============================================================================
// LAYER 6: Live `/ws` Event Symmetry (Blood -> wire.ts -> store.ts & Mobile)
// ============================================================================
function auditLayer6LiveEvents() {
  const bloodFiles = walkFiles(path.join(ROOT, "apps/falq"), [".blood"]).filter((f) => !isTestFile(f));
  const emittedEvents = new Map();

  for (const f of bloodFiles) {
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(/(?:publish_live|publish_thread_event)\s*\([^,]+,[^,]+,\s*"([a-z][a-z0-9_:-]+)"/g)) {
        const ev = m[1];
        if (!emittedEvents.has(ev)) emittedEvents.set(ev, `${rel(f)}:${idx + 1}`);
      }
    });
  }

  const wireSrc = fs.readFileSync(path.join(ROOT, "web/packages/client-runtime/src/falq/wire.ts"), "utf8");
  const falqConsumersSrc = walkFiles(path.join(ROOT, "web/packages/client-runtime/src/falq"), [".ts"])
    .filter((p) => !isTestFile(p) && !p.endsWith("/wire.ts"))
    .map((p) => fs.readFileSync(p, "utf8"))
    .join("\n");
  const mobileRuntimeSrc = fs.readFileSync(path.join(ROOT, "web/apps/mobile-nitro/src/connection/runtime.ts"), "utf8");
  const mobileFalqSrc = walkFiles(path.join(ROOT, "web/apps/mobile-nitro/src/falq"), [".ts", ".tsx"])
    .filter((p) => !isTestFile(p))
    .map((p) => fs.readFileSync(p, "utf8"))
    .join("\n");

  const THREAD_STREAM_EVENTS = new Set([
    "delta", "thinking", "tool_start", "tool_done", "turn_settled", "turn_started",
    "card_resolved", "pending_request", "usage_update", "compaction_started",
    "compaction_completed", "run_interrupt_result", "btw_delta", "btw_done",
  ]);

  for (const [ev, loc] of emittedEvents.entries()) {
    const inWire = new RegExp(`\\b${ev}\\s*:|["']${ev}["']`).test(wireSrc);
    if (!inWire) {
      addFinding(
        "L6:LiveEvent-Wire",
        "P1",
        `Backend emits live event '${ev}' but wire.ts does not decode it`,
        loc,
        `Not present in web/packages/client-runtime/src/falq/wire.ts eventParsers.`,
      );
    } else if (!THREAD_STREAM_EVENTS.has(ev)) {
      const inConsumers = falqConsumersSrc.includes(`"${ev}"`) || falqConsumersSrc.includes(`'${ev}'`);
      if (!inConsumers) {
        addFinding(
          "L6:LiveEvent-Consumer",
          "P1",
          `wire.ts decodes '${ev}' but no consumer in client-runtime/src/falq/*.ts handles it`,
          loc,
          `Decoded on the wire but dropped before updating state/streams.`,
        );
      }
    }

    if (!THREAD_STREAM_EVENTS.has(ev) && !mobileRuntimeSrc.includes(`"${ev}"`) && !mobileFalqSrc.includes(`"${ev}"`)) {
      addFinding(
        "L6:LiveEvent-Mobile",
        "P2",
        `Backend emits app event '${ev}' but mobile-nitro has no listener`,
        loc,
        `Emitted on server; unhandled in web/apps/mobile-nitro/src/connection/runtime.ts & src/falq/.`,
      );
    }
  }

  return { emittedEvents: emittedEvents.size };
}

// ============================================================================
// LAYER 7: Authoritative OrchestrationV2Command Union vs commands.ts
// ============================================================================
function auditLayer7OrchestrationCommands() {
  const orchPath = path.join(ROOT, "web/packages/contracts/src/orchestrationV2.ts");
  const orchSrc = fs.readFileSync(orchPath, "utf8");
  const cmdStart = orchSrc.indexOf("export const OrchestrationV2Command = Schema.Union([");
  const cmdEnd = orchSrc.indexOf("]);", cmdStart);
  const cmdBlock = cmdStart >= 0 && cmdEnd > cmdStart ? orchSrc.slice(cmdStart, cmdEnd) : "";

  const SERVER_INTERNAL_OR_NESTED = new Set([
    // Nested dispatchMode literals inside message.dispatch
    "defer_start", "steer_active", "restart_active", "queue_after_active", "start_immediately",
    // Server-internal orchestration actor commands (never dispatched by Web/Mobile clients)
    "prepared-run.release", "prepared-run.progress", "prepared-run.fail", "prepared-run.retry",
    "notification.delivery.accept",
    "delegated_task.request", "delegated_task.wake-policy",
    "delegated_task.completion-delivery.acknowledge", "delegated_task.completion-delivery.dispose",
    "thread.created.record",
  ]);

  const contractCommands = new Set();
  for (const m of cmdBlock.matchAll(/type:\s*Schema\.Literal\(\s*"([^"]+)"\s*\)/g)) {
    if (!SERVER_INTERNAL_OR_NESTED.has(m[1])) contractCommands.add(m[1]);
  }

  const commandsPath = path.join(ROOT, "web/packages/client-runtime/src/falq/commands.ts");
  const commandsSrc = fs.readFileSync(commandsPath, "utf8");
  const handledCommands = new Set();
  for (const m of commandsSrc.matchAll(/case\s+"([^"]+)"\s*:/g)) {
    handledCommands.add(m[1]);
  }

  for (const cmd of contractCommands) {
    if (!handledCommands.has(cmd)) {
      addFinding(
        "L7:OrchV2-Command",
        "P1",
        `OrchestrationV2Command '${cmd}' has no case in commands.ts`,
        "web/packages/client-runtime/src/falq/commands.ts",
        `Defined in web/packages/contracts/src/orchestrationV2.ts but unhandled in Falq command dispatcher.`,
      );
    }
  }

  return { contractCommands: contractCommands.size, handledCommands: handledCommands.size };
}

// ============================================================================
// LAYER 8: Authoritative OrchestrationV2TurnItem (Chat Cards) vs turns.ts
// ============================================================================
function auditLayer8ChatCards() {
  const orchPath = path.join(ROOT, "web/packages/contracts/src/orchestrationV2.ts");
  const orchSrc = fs.readFileSync(orchPath, "utf8");

  // Locate TurnItem union (around lines 2295..2565)
  const itemStart = orchSrc.indexOf('type: Schema.Literal("notification")');
  const itemEnd = orchSrc.indexOf('type: Schema.Literal("thread.created")');
  const itemBlock = itemStart >= 0 && itemEnd > itemStart ? orchSrc.slice(itemStart - 200, itemEnd) : "";

  const cardTypes = new Set();
  for (const m of itemBlock.matchAll(/type:\s*Schema\.Literal\(\s*"([a-z][a-z0-9_]+)"\s*\)/g)) {
    // Skip nested reference union types like run/node/provider_thread
    if (["run", "node", "provider_thread", "file", "image", "thread", "text"].includes(m[1])) continue;
    cardTypes.add(m[1]);
  }

  const turnsSrc = fs.readFileSync(path.join(ROOT, "web/packages/client-runtime/src/falq/turns.ts"), "utf8");
  const threadSrc = fs.readFileSync(path.join(ROOT, "web/packages/client-runtime/src/falq/thread.ts"), "utf8");
  const falqAll = turnsSrc + "\n" + threadSrc;

  for (const card of cardTypes) {
    if (!falqAll.includes(`"${card}"`)) {
      addFinding(
        "L8:ChatCard-Mapper",
        "P1",
        `TurnItem chat card '${card}' is never produced by Falq turns.ts/thread.ts`,
        "web/packages/client-runtime/src/falq/turns.ts",
        `Defined in OrchestrationV2TurnItem contract but never emitted by Falq projection.`,
      );
    }
  }

  return { contractCards: cardTypes.size };
}

// ============================================================================
// RUN ALL 8 LAYERS
// ============================================================================
const stats = {
  L1: auditLayer1Tools(),
  L2: auditLayer2Capabilities(),
  L3: auditLayer3Routes(),
  L4: auditLayer4WsMethods(),
  L5: auditLayer5BloodStorage(),
  L6: auditLayer6LiveEvents(),
  L7: auditLayer7OrchestrationCommands(),
  L8: auditLayer8ChatCards(),
};

const sevRank = { P0: 0, P1: 1, P2: 2 };
findings.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) || a.layer.localeCompare(b.layer));

if (JSON_OUT) {
  console.log(JSON.stringify({ stats, total: findings.length, findings }, null, 2));
} else {
  console.log("========================================================================");
  console.log("  FALQ EXTREME 8-LAYER CONTRACT AUDIT REPORT");
  console.log("========================================================================");
  console.log("Stats:", JSON.stringify(stats));
  console.log(
    `Total findings: ${findings.length} (P0=${findings.filter((f) => f.severity === "P0").length}, P1=${findings.filter((f) => f.severity === "P1").length}, P2=${findings.filter((f) => f.severity === "P2").length})\n`,
  );

  const byLayer = new Map();
  for (const f of findings) {
    if (!byLayer.has(f.layer)) byLayer.set(f.layer, []);
    byLayer.get(f.layer).push(f);
  }

  for (const [layer, items] of byLayer.entries()) {
    console.log(`\n### ${layer} (${items.length})`);
    for (const item of items) {
      console.log(`  [${item.severity}] ${item.title}`);
      console.log(`       at: ${item.location}`);
      console.log(`       -> ${item.detail}`);
    }
  }
}

if (STRICT && findings.some((f) => f.severity === "P0" || f.severity === "P1")) {
  process.exit(1);
}
