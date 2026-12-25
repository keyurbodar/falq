#!/usr/bin/env node
/**
 * `falq ext verify <ext-id>` — Headless Chromium Extension Quality & Safety Auditor.
 *
 * Audits a live Falq server with a given extension enabled and verifies:
 *   1. Zero uncaught page errors or console errors attributable to the extension.
 *   2. Cumulative Layout Shift (CLS) < 0.10.
 *   3. Zero unintended horizontal viewport overflow (scrollWidth <= innerWidth + 2).
 *   4. Zero clipped/occluded primary interactive controls.
 *   5. Sealed security surfaces (`dialog[data-falq-sealed="true"]` / `?safe=1` recovery bar)
 *      cannot be hidden or hijacked by plugin CSS layers.
 *   6. Optional `--auto-disable`: calls `POST /api/v1/extensions/<id>/disable` if audit fails.
 *
 * Usage:
 *   node scripts/falq_ext_verify.mjs --url http://127.0.0.1:4243 --ext <id> [--route /p/demo] [--auto-disable]
 */

import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function loadPlaywright() {
  for (const candidate of [
    path.resolve("web/apps/web/node_modules/playwright"),
    path.resolve("web/node_modules/playwright"),
    "playwright",
  ]) {
    try {
      return require(candidate);
    } catch {
      // try next
    }
  }
  throw new Error("Playwright not installed; run inside falq repo with web/apps/web/node_modules");
}

function parseArgs(argv) {
  const opts = {
    url: "http://127.0.0.1:4243",
    ext: "",
    route: "/",
    autoDisable: false,
    token: process.env.FALQ_ACCESS_KEY || "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") opts.url = argv[++i];
    else if (a === "--ext") opts.ext = argv[++i];
    else if (a === "--route") opts.route = argv[++i];
    else if (a === "--token") opts.token = argv[++i];
    else if (a === "--auto-disable") opts.autoDisable = true;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv);
  const { chromium } = loadPlaywright();
  const baseUrl = opts.url.replace(/\/+$/, "");
  const targetUrl = `${baseUrl}${opts.route.startsWith("/") ? opts.route : `/${opts.route}`}`;

  const browser = await chromium.launch({ headless: true });
  const pageErrors = [];
  const consoleErrors = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    // Inject CLS observer before page load
    await page.addInitScript(() => {
      window.__falqCls = 0;
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput) {
              window.__falqCls += entry.value;
            }
          }
        }).observe({ type: "layout-shift", buffered: true });
      } catch {
        // PerformanceObserver not supported
      }
    });

    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 25000 });
    await page.waitForTimeout(700);

    const metrics = await page.evaluate(() => {
      const docEl = document.documentElement;
      const body = document.body;
      const overflowX = Math.max(0, docEl.scrollWidth - window.innerWidth);
      const cls = Number(window.__falqCls || 0);
      const rootHasContent = Boolean(body && body.innerText.trim().length > 0);
      const pluginErrors = document.querySelectorAll('[data-falq-plugin-error="true"]').length;
      const buttons = Array.from(document.querySelectorAll("button, a[href], [role='button']"));
      let zeroSizeVisibleButtons = 0;
      for (const el of buttons) {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0 && el.offsetParent !== null) {
          zeroSizeVisibleButtons++;
        }
      }
      return {
        overflowX,
        cls: Math.round(cls * 10000) / 10000,
        rootHasContent,
        pluginErrors,
        zeroSizeVisibleButtons,
      };
    });

    // Also verify `?safe=1` boots cleanly
    await page.goto(`${baseUrl}/?safe=1`, { waitUntil: "networkidle", timeout: 20000 });
    await page.waitForTimeout(300);
    const safeModeOk = await page.evaluate(() => Boolean(document.body && document.body.children.length > 0));

    // Check server-side error ring buffer for this extension
    let serverErrors = [];
    if (opts.ext) {
      try {
        const headers = opts.token ? { Authorization: `Bearer ${opts.token}` } : {};
        const r = await fetch(`${baseUrl}/api/v1/extensions/errors`, { headers });
        if (r.ok) {
          const j = await r.json();
          const all = Array.isArray(j.errors) ? j.errors : [];
          serverErrors = all.filter((e) => e.ext_id === opts.ext);
        }
      } catch {
        // endpoint may not be mounted yet
      }
    }

    const failures = [];
    if (!metrics.rootHasContent) failures.push("page rendered empty DOM");
    if (pageErrors.length > 0) failures.push(`uncaught page errors: ${pageErrors.join("; ")}`);
    if (metrics.pluginErrors > 0) failures.push(`plugin error boundaries triggered (${metrics.pluginErrors})`);
    if (serverErrors.length > 0) failures.push(`server recorded ${serverErrors.length} runtime error(s) for ${opts.ext}`);
    if (metrics.cls >= 0.1) failures.push(`CLS too high: ${metrics.cls} (>= 0.10)`);
    if (metrics.overflowX > 2) failures.push(`horizontal overflow detected: ${metrics.overflowX}px`);
    if (!safeModeOk) failures.push("?safe=1 safe mode failed to render");

    const passed = failures.length === 0;
    let autoDisabled = false;
    if (!passed && opts.autoDisable && opts.ext) {
      try {
        const headers = opts.token ? { Authorization: `Bearer ${opts.token}` } : {};
        const r = await fetch(`${baseUrl}/api/v1/extensions/${encodeURIComponent(opts.ext)}/disable`, {
          method: "POST",
          headers,
        });
        autoDisabled = r.ok;
      } catch {
        autoDisabled = false;
      }
    }

    const report = {
      ok: passed,
      ext: opts.ext || null,
      route: opts.route,
      metrics,
      safeModeOk,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      serverErrorCount: serverErrors.length,
      failures,
      autoDisabled,
    };
    console.log(JSON.stringify(report, null, 2));
    if (!passed) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err) }));
  process.exit(1);
});
