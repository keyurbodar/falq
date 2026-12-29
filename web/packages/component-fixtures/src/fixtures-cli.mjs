#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import {
  listFixtures,
  runFixtureCheck,
  wrapFixtureHtmlDocument,
} from "./index.ts";
import { createDefaultFixtureRegistry } from "./builtin-fixtures.ts";

function parseCliArgs(argv) {
  const opts = {
    list: false,
    check: false,
    once: "",
    theme: "both",
    out: "",
    mode: "",
    query: "",
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--list") opts.list = true;
    else if (a === "--check") opts.check = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--once" && i + 1 < argv.length) {
      opts.once = argv[++i];
    } else if (a.startsWith("--once=")) {
      opts.once = a.slice("--once=".length);
    } else if (a === "--theme" && i + 1 < argv.length) {
      opts.theme = argv[++i];
    } else if (a.startsWith("--theme=")) {
      opts.theme = a.slice("--theme=".length);
    } else if (a === "--out" && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (a.startsWith("--out=")) {
      opts.out = a.slice("--out=".length);
    } else if (a === "--mode" && i + 1 < argv.length) {
      opts.mode = argv[++i];
    } else if (a === "--query" && i + 1 < argv.length) {
      opts.query = argv[++i];
    }
  }
  return opts;
}

async function tryPlaywrightScreenshot(html, pngPath, width, height) {
  try {
    const pw = await import("playwright");
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width, height } });
      await page.setContent(html, { waitUntil: "load" });
      await page.screenshot({ path: pngPath, fullPage: true });
      return { captured: true, pngPath };
    } finally {
      await browser.close();
    }
  } catch {
    return { captured: false, pngPath: null };
  }
}

export async function runFixturesCli(argv, registry = createDefaultFixtureRegistry()) {
  const opts = parseCliArgs(argv);
  const theme = opts.theme === "dark" || opts.theme === "light" ? opts.theme : "both";

  if (opts.list) {
    const items = listFixtures(registry, {
      ...(opts.mode === "web" || opts.mode === "mobile" ? { mode: opts.mode } : {}),
      ...(opts.query ? { query: opts.query } : {}),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, fixtures: items }, null, 2)}\n`);
    return 0;
  }

  const targets = opts.once
    ? [registry.get(opts.once)].filter(Boolean)
    : registry.all();

  if (opts.once && targets.length === 0) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: `fixture not found: ${opts.once}` })}\n`);
    return 1;
  }

  const outDir = opts.out ? resolve(opts.out) : "";
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
  }

  const results = [];
  let allPassed = true;

  for (const fixture of targets) {
    const report = runFixtureCheck(fixture, { theme });
    if (!report.passed) allPassed = false;
    const artifacts = [];
    if (outDir) {
      for (const themeRes of report.themes) {
        const docHtml = wrapFixtureHtmlDocument(fixture, themeRes);
        const htmlPath = join(outDir, `${fixture.id}.${themeRes.theme}.html`);
        writeFileSync(htmlPath, docHtml, "utf8");
        const pngPath = join(outDir, `${fixture.id}.${themeRes.theme}.png`);
        const shot = await tryPlaywrightScreenshot(
          docHtml,
          pngPath,
          fixture.width,
          fixture.mode === "mobile" ? 844 : 720,
        );
        artifacts.push({
          theme: themeRes.theme,
          htmlPath,
          pngPath: shot.captured ? shot.pngPath : null,
        });
      }
    }
    results.push({ ...report, artifacts });
  }

  process.stdout.write(`${JSON.stringify({ ok: allPassed, results }, null, 2)}\n`);
  return allPassed ? 0 : 1;
}

if (import.meta.main) {
  const code = await runFixturesCli(process.argv.slice(2));
  process.exit(code);
}
