#!/usr/bin/env node
/**
 * Falq Live Preview Browser & Design-Mode Driver (Playwright / Chromium CDP).
 *
 * Reads a single JSON command from stdin:
 *   { url, width?, height?, action, selector?, text?, script?, x?, y?, screenshotPath?, timeoutMs? }
 *
 * Supported actions:
 *   snapshot | navigate | click | type | eval | console | network | screenshot | design_inspect
 *
 * Emits a single JSON response on stdout.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

async function loadPlaywright() {
  const candidates = [
    "playwright-core",
    "playwright",
    path.resolve(process.cwd(), "web/node_modules/playwright-core"),
    path.resolve(process.cwd(), "web/node_modules/playwright"),
  ];
  for (const id of candidates) {
    try {
      return require(id);
    } catch {
      // try next
    }
  }
  return null;
}

function findChromiumExecutable() {
  const envBin = process.env.FALQ_CHROMIUM_BIN || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const fixed = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  for (const p of fixed) {
    if (fs.existsSync(p)) return p;
  }
  const cacheDir = path.join(process.env.HOME || "/root", ".cache/ms-playwright");
  if (fs.existsSync(cacheDir)) {
    for (const ent of fs.readdirSync(cacheDir).sort().reverse()) {
      if (!ent.startsWith("chromium")) continue;
      for (const rel of [
        "chrome-linux/chrome",
        "chrome-linux64/chrome",
        "chrome-headless-shell-linux64/chrome-headless-shell",
      ]) {
        const full = path.join(cacheDir, ent, rel);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return undefined;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = (process.argv[2] ? String(process.argv[2]) : await readStdin()).trim();
  const cmd = raw ? JSON.parse(raw) : {};
  const url = String(cmd.url || "").trim();
  const action = String(cmd.action || "snapshot").trim().toLowerCase();
  const width = Number.isFinite(cmd.width) && cmd.width > 0 ? Math.min(3840, Math.max(200, Math.trunc(cmd.width))) : 1280;
  const height = Number.isFinite(cmd.height) && cmd.height > 0 ? Math.min(2160, Math.max(200, Math.trunc(cmd.height))) : 800;
  const timeoutMs = Number.isFinite(cmd.timeoutMs) && cmd.timeoutMs > 0 ? Math.min(30000, cmd.timeoutMs) : 12000;

  if (!/^https?:\/\//i.test(url)) {
    console.log(JSON.stringify({ ok: false, error: "valid http(s) url is required" }));
    process.exit(0);
  }

  const pw = await loadPlaywright();
  if (!pw?.chromium) {
    console.log(JSON.stringify({ ok: false, error: "playwright-core not installed on host" }));
    process.exit(0);
  }

  const executablePath = findChromiumExecutable();
  const browser = await pw.chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", "--disable-gpu"],
  });

  const consoleLogs = [];
  const networkLogs = [];

  try {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    page.on("console", (msg) => {
      if (consoleLogs.length < 200) {
        consoleLogs.push({ type: msg.type(), text: msg.text().slice(0, 2000) });
      }
    });
    page.on("pageerror", (err) => {
      if (consoleLogs.length < 200) {
        consoleLogs.push({ type: "pageerror", text: String(err?.message || err).slice(0, 2000) });
      }
    });
    page.on("response", (res) => {
      if (networkLogs.length < 200) {
        networkLogs.push({
          url: res.url().slice(0, 500),
          status: res.status(),
          method: res.request().method(),
          resourceType: res.request().resourceType(),
        });
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await page.waitForTimeout(250);

    let result = null;
    if (action === "click") {
      if (cmd.selector) {
        await page.locator(String(cmd.selector)).first().click({ timeout: timeoutMs });
      } else if (Number.isFinite(cmd.x) && Number.isFinite(cmd.y)) {
        await page.mouse.click(Number(cmd.x), Number(cmd.y));
      } else {
        throw new Error("click requires selector or (x, y)");
      }
      await page.waitForTimeout(200);
      result = { clicked: true };
    } else if (action === "type") {
      if (!cmd.selector) throw new Error("type requires selector");
      await page.locator(String(cmd.selector)).first().fill(String(cmd.text ?? ""), { timeout: timeoutMs });
      result = { typed: true };
    } else if (action === "eval") {
      const expr = String(cmd.script || "").trim();
      if (!expr) throw new Error("eval requires script");
      result = await page.evaluate((code) => (0, eval)(code), expr);
    } else if (action === "screenshot") {
      const buf = await page.screenshot({ type: "png", fullPage: Boolean(cmd.fullPage) });
      if (cmd.screenshotPath && typeof cmd.screenshotPath === "string") {
        fs.mkdirSync(path.dirname(cmd.screenshotPath), { recursive: true });
        fs.writeFileSync(cmd.screenshotPath, buf);
        result = { path: cmd.screenshotPath, bytes: buf.length };
      } else {
        result = { mime: "image/png", bytes: buf.length, base64: buf.toString("base64") };
      }
    } else if (action === "design_inspect") {
      result = await page.evaluate(({ sel, px, py }) => {
        const el = sel
          ? document.querySelector(sel)
          : (typeof px === "number" && typeof py === "number" ? document.elementFromPoint(px, py) : document.body);
        if (!el) return null;
        const cs = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const parts = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && parts.length < 6) {
          let seg = cur.tagName.toLowerCase();
          if (cur.id) { seg += `#${cur.id}`; parts.unshift(seg); break; }
          if (cur.className && typeof cur.className === "string") {
            const cls = cur.className.trim().split(/\s+/).slice(0, 2).join(".");
            if (cls) seg += `.${cls}`;
          }
          parts.unshift(seg);
          cur = cur.parentElement;
        }
        const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
        let componentName = "";
        if (fiberKey) {
          let fiber = el[fiberKey];
          while (fiber && !componentName) {
            if (typeof fiber.type === "function") componentName = fiber.type.displayName || fiber.type.name || "";
            fiber = fiber.return;
          }
        }
        return {
          tag: el.tagName.toLowerCase(),
          selector: parts.join(" > "),
          component: componentName,
          text: (el.textContent || "").trim().slice(0, 300),
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
          styles: {
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            fontSize: cs.fontSize,
            fontFamily: cs.fontFamily,
            padding: cs.padding,
            margin: cs.margin,
            display: cs.display,
            borderRadius: cs.borderRadius,
          },
        };
      }, { sel: cmd.selector || null, px: cmd.x ?? null, py: cmd.y ?? null });
    } else if (action === "console") {
      result = consoleLogs;
    } else if (action === "network") {
      result = networkLogs;
    } else {
      const text = await page.evaluate(() => (document.body?.innerText || "").slice(0, 16000));
      result = { text };
    }

    const title = await page.title().catch(() => "");
    console.log(JSON.stringify({
      ok: true,
      action,
      url: page.url(),
      title,
      result,
      console_count: consoleLogs.length,
      network_count: networkLogs.length,
      console: action === "console" ? consoleLogs : consoleLogs.slice(-20),
      network: action === "network" ? networkLogs : networkLogs.slice(-20),
    }));
  } catch (err) {
    console.log(JSON.stringify({
      ok: false,
      action,
      error: String(err?.message || err),
      console: consoleLogs.slice(-20),
      network: networkLogs.slice(-20),
    }));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(0);
});
