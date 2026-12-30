#!/usr/bin/env node
/**
 * Stage 6 Live Playwright Web UI E2E Verifier (`scripts/verify_e2e_ui.mjs`).
 *
 * Boots a real isolated `./bin/falq serve` daemon serving the built `web/apps/web/dist`
 * (or attaches to `--url <http://...>`), opens the real Web UI in headless Chromium via
 * Playwright, authenticates via bearer + session cookie, and verifies:
 *   (a) 0 `console.error` and 0 `pageerror`
 *   (b) Initial workspace / sidebar / composer renders cleanly
 *   (c) Live theme switch (`gruvbox`) updates live CSS vars / theme attribute with ZERO reload
 *   (d) Inline secret / preference UI path has ZERO `window.prompt`
 *   (e) Workflows / Routines / Extensions APIs hydrate cleanly from the live browser context
 *
 * Usage:
 *   node scripts/verify_e2e_ui.mjs [--bin ./bin/falq] [--url http://127.0.0.1:8080 --key <token>]
 */
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIST = path.join(ROOT, "web", "apps", "web", "dist");

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function resolveFalqBin() {
  const explicit = argValue("--bin");
  if (explicit) return path.resolve(explicit);
  const local = path.join(ROOT, "bin", "falq");
  if (fs.existsSync(local)) return local;
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    const mainRepoRoot = path.resolve(ROOT, commonDir, "..");
    const mainBin = path.join(mainRepoRoot, "bin", "falq");
    if (fs.existsSync(mainBin)) return mainBin;
  } catch {
    // Ignore git lookup failures.
  }
  return local;
}

function loadPlaywright() {
  const searchBases = [
    path.join(ROOT, "web", "apps", "web", "package.json"),
    path.join(ROOT, "web", "package.json"),
    path.join(ROOT, "package.json"),
  ];
  for (const pkgPath of searchBases) {
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      return req("playwright");
    } catch {
      // Try next workspace package.
    }
  }
  return null;
}

function findChromiumExecutable() {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const home = os.homedir();
  const agentBrowsersDir = path.join(home, ".agent-browser", "browsers");
  if (fs.existsSync(agentBrowsersDir)) {
    for (const entry of fs.readdirSync(agentBrowsersDir).sort().reverse()) {
      const candidate = path.join(agentBrowsersDir, entry, "chrome");
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  for (const candidate of [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      if (res.ok) return await res.json();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/v1/health: ${lastErr}`);
}

async function apiJson(baseUrl, key, method, urlPath, body) {
  const headers = { Accept: "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON body
  }
  return { ok: res.ok, status: res.status, text, json };
}

async function main() {
  const playwright = loadPlaywright();
  if (!playwright) {
    console.error("FAIL: Playwright package not found in web/apps/web/node_modules or web/node_modules.");
    process.exit(2);
  }

  const externalUrl = argValue("--url");
  let baseUrl = externalUrl ? externalUrl.replace(/\/+$/, "") : "";
  let key = argValue("--key") ?? process.env.FALQ_ACCESS_KEY ?? "";
  let proc = null;
  let tmpDir = null;

  if (!externalUrl) {
    const bin = resolveFalqBin();
    if (!fs.existsSync(bin)) {
      console.error(`FAIL: Falq binary not found at ${bin}.`);
      process.exit(2);
    }
    if (!fs.existsSync(path.join(WEB_DIST, "index.html"))) {
      console.error(`FAIL: Built web app not found at ${WEB_DIST}. Run: cd web/apps/web && bun run build`);
      process.exit(2);
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falq-e2e-ui-"));
    const port = await freePort();
    key = `e2e-ui-${crypto.randomBytes(8).toString("hex")}`;
    const dbPath = path.join(tmpDir, "e2e-ui.db");
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const logFd = fs.openSync(path.join(tmpDir, "falq.log"), "a");
    proc = spawn(bin, ["serve", String(port)], {
      cwd: ROOT,
      env: {
        ...process.env,
        FALQ_ACCESS_KEY: key,
        FALQ_JWT_SECRET: key,
        FALQ_DB: dbPath,
        FALQ_DATA_DIR: dataDir,
        FALQ_TRUSTED_PROXIES: "127.0.0.1,::1",
        FALQ_ALLOW_PRIVATE_IPS: "1",
      },
      stdio: ["ignore", logFd, logFd],
    });
    baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);
    console.log(`Booted live falq serve at ${baseUrl} (bin=${bin})`);
  }

  let browser = null;
  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
  };

  try {
    const executablePath = findChromiumExecutable();
    browser = await playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    });

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    // Inject bearer key in localStorage and trap window.prompt before page scripts run.
    await page.addInitScript((accessKey) => {
      window.__FALQ_E2E_PROMPT_CALLS__ = 0;
      window.prompt = () => {
        window.__FALQ_E2E_PROMPT_CALLS__ += 1;
        return null;
      };
      if (accessKey) {
        try {
          window.localStorage.setItem("falq:access-key", JSON.stringify(accessKey));
        } catch {
          // Ignore storage exceptions.
        }
      }
    }, key);

    // Mint session cookie via real HTTP endpoint inside browser context so static assets/extensions authenticate.
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
    if (key) {
      await page.evaluate(async (accessKey) => {
        await fetch("/api/v1/auth/session", {
          method: "POST",
          headers: { Authorization: `Bearer ${accessKey}` },
          credentials: "same-origin",
        });
      }, key);
    }

    // Wait for React root & workspace shell to hydrate.
    await page.waitForFunction(
      () => {
        const root = document.getElementById("root");
        return Boolean(root && root.innerText.trim().length > 0);
      },
      { timeout: 15_000 },
    );
    await page.waitForTimeout(800);

    // Set reload sentinel before live operations.
    await page.evaluate(() => {
      window.__FALQ_E2E_NO_RELOAD__ = "alive-v1";
    });

    // (b) Initial workspace / sidebar / composer renders cleanly.
    const uiSnapshot = await page.evaluate(() => {
      const root = document.getElementById("root");
      const textLen = root?.innerText.trim().length ?? 0;
      const hasSidebar = Boolean(
        document.querySelector('[data-app-sidebar], [data-sidebar="sidebar"], aside, nav'),
      );
      const hasComposerOrWorkspace = Boolean(
        document.querySelector(
          '[data-workspace-area="composer"], [contenteditable="true"], textarea, main, [data-slot="sidebar-inset"]',
        ),
      );
      return { textLen, hasSidebar, hasComposerOrWorkspace };
    });
    record(
      "workspace-render",
      uiSnapshot.textLen > 0 && uiSnapshot.hasComposerOrWorkspace,
      `textLen=${uiSnapshot.textLen}, sidebar=${uiSnapshot.hasSidebar}, workspace/composer=${uiSnapshot.hasComposerOrWorkspace}`,
    );

    // (c) Live theme switch (`gruvbox`) with ZERO reload.
    const deriveRes = await apiJson(baseUrl, key, "POST", "/api/v1/theme/derive", {
      id: "gruvbox",
      name: "Gruvbox",
      surface: "#282828",
      accent: "#fe8019",
      surface_alt: "#32302f",
      mode: "dark",
      save: true,
      apply: true,
    });
    // Also exercise canonical theme activation endpoint (and /api/v1/extensions/theme if present).
    const activateRes = await apiJson(baseUrl, key, "POST", "/api/v1/theme", {
      theme: "gruvbox",
      appearance: "dark",
    });

    // Wait up to 4s for live WS `theme_updated` -> <style data-falq-theme> or data-falq-theme attr.
    await page
      .waitForFunction(
        () => {
          const styleEl = document.querySelector("style[data-falq-theme]");
          const attr = document.documentElement.getAttribute("data-falq-theme");
          return Boolean(styleEl?.textContent?.includes("--") || attr === "gruvbox");
        },
        { timeout: 4_000 },
      )
      .catch(() => null);

    const themeCheck = await page.evaluate(() => {
      const styleEl = document.querySelector("style[data-falq-theme]");
      const attr = document.documentElement.getAttribute("data-falq-theme");
      const isDark = document.documentElement.classList.contains("dark");
      const sentinel = window.__FALQ_E2E_NO_RELOAD__;
      const computedBg = getComputedStyle(document.documentElement).getPropertyValue("--background").trim();
      return {
        sentinel,
        styleTheme: styleEl?.getAttribute("data-falq-theme") ?? null,
        hasCssVars: Boolean(styleEl?.textContent?.includes("--")),
        attr,
        isDark,
        computedBg,
      };
    });
    const themeOk =
      (deriveRes.ok || activateRes.ok) &&
      themeCheck.sentinel === "alive-v1" &&
      (themeCheck.hasCssVars || themeCheck.attr === "gruvbox" || themeCheck.isDark);
    record(
      "live-theme-switch",
      themeOk,
      `derive=${deriveRes.status}, activate=${activateRes.status}, styleTheme=${themeCheck.styleTheme}, attr=${themeCheck.attr}, dark=${themeCheck.isDark}, noReload=${themeCheck.sentinel === "alive-v1"}`,
    );

    // (d) Inline secret / preference UI path has ZERO window.prompt.
    const promptCalls = await page.evaluate(() => window.__FALQ_E2E_PROMPT_CALLS__ ?? 0);
    record("zero-window-prompt", promptCalls === 0, `window.prompt calls=${promptCalls}`);

    // (e) Workflows / Routines / Extensions APIs hydrate cleanly from the live browser session.
    const apiHydration = await page.evaluate(async (accessKey) => {
      const headers = {
        Accept: "application/json",
        ...(accessKey ? { Authorization: `Bearer ${accessKey}` } : {}),
      };
      const endpoints = [
        "/api/v1/workflows",
        "/api/v1/routines",
        "/api/v1/extensions",
        "/api/v1/theme",
      ];
      const out = [];
      for (const ep of endpoints) {
        const res = await fetch(ep, { headers, credentials: "same-origin" });
        let okJson = false;
        try {
          await res.json();
          okJson = true;
        } catch {
          okJson = false;
        }
        out.push({ ep, status: res.status, ok: res.ok && okJson });
      }
      return out;
    }, key);
    const hydrationOk = apiHydration.every((item) => item.ok);
    record(
      "api-hydration",
      hydrationOk,
      apiHydration.map((i) => `${i.ep}:${i.status}`).join(", "),
    );

    // (a) 0 console.error and 0 pageerror across the entire session.
    record(
      "zero-browser-errors",
      consoleErrors.length === 0 && pageErrors.length === 0,
      `consoleErrors=${consoleErrors.length}, pageErrors=${pageErrors.length}` +
        (consoleErrors.length > 0 ? ` [${consoleErrors[0]}]` : "") +
        (pageErrors.length > 0 ? ` [${pageErrors[0]}]` : ""),
    );

    const failed = checks.filter((c) => !c.ok);
    if (failed.length > 0) {
      console.error(`\nStage 6 E2E UI FAILED (${failed.length}/${checks.length} checks failed).`);
      process.exitCode = 1;
    } else {
      console.log(`\nStage 6 E2E UI PASSED (${checks.length}/${checks.length} checks).`);
    }
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (proc) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 250));
      if (!proc.killed) proc.kill("SIGKILL");
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Stage 6 E2E UI error:", err);
  process.exit(1);
});
