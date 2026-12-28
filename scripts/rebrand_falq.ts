#!/usr/bin/env bun
/**
 * Deterministic, idempotent Falq rebrand codemod.
 * Re-runnable after any upstream sync so zero `t3` package/brand identifiers leak into GitHub
 * while preserving upstream attribution cleanly in `NOTICE` / `LICENSE`.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const TARGET_DIRS = [
  join(ROOT, "web", "packages"),
  join(ROOT, "web", "apps", "web"),
  join(ROOT, "web", "apps", "mobile-nitro"),
];
const EXTRA_FILES = [join(ROOT, "web", "package.json")];

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".nitro",
  ".turbo",
  "build",
  "vendor",
  "Pods",
  "DerivedData",
]);

const TEXT_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".html",
  ".css",
  ".md",
  ".kt",
  ".java",
  ".swift",
  ".h",
  ".hpp",
  ".cpp",
  ".mm",
  ".m",
  ".xml",
  ".gradle",
  ".kts",
  ".plist",
  ".toml",
  ".yaml",
  ".yml",
]);

const REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  // Workspace package scopes
  [/@t3tools\/client-runtime/g, "@falq/client-runtime"],
  [/@t3tools\/contracts/g, "@falq/contracts"],
  [/@t3tools\/shared/g, "@falq/shared"],
  [/@t3tools\/terminal-ghostty/g, "@falq/terminal-ghostty"],
  [/@t3tools\/web/g, "@falq/web"],
  [/@t3tools\/mobile-nitro/g, "@falq/mobile-nitro"],
  // App bundle / package identifiers & URL schemes
  [/com\.t3tools\.nitrotrial/g, "sh.falq.mobile"],
  [/com\.t3tools\./g, "sh.falq."],
  [/t3nitro-dev:\/\//g, "falq-dev://"],
  [/t3nitro:\/\//g, "falq://"],
  // User-facing brand names (keep NOTICE/LICENSE untouched; those are outside TARGET_DIRS)
  [/\bT3 Code\b/g, "Falq"],
];

let filesScanned = 0;
let filesChanged = 0;

function processFile(filePath: string): void {
  const ext = extname(filePath);
  if (!TEXT_EXTS.has(ext)) return;
  filesScanned += 1;
  const orig = readFileSync(filePath, "utf8");
  let next = orig;
  for (const [pattern, replacement] of REPLACEMENTS) {
    next = next.replace(pattern, replacement);
  }
  if (next !== orig) {
    writeFileSync(filePath, next, "utf8");
    filesChanged += 1;
  }
}

function walk(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walk(full);
    } else if (st.isFile()) {
      processFile(full);
    }
  }
}

for (const dir of TARGET_DIRS) walk(dir);
for (const file of EXTRA_FILES) {
  try {
    if (statSync(file).isFile()) processFile(file);
  } catch {
    // ignore missing
  }
}

console.log(`[rebrand_falq] scanned=${filesScanned} changed=${filesChanged}`);
