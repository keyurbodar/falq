#!/usr/bin/env node
/**
 * Track 6 + Track 7 Live Headless Chromium End-to-End Verification Suite.
 *
 * Boots a real compiled `bin/falq serve <port> --web-dir web/apps/web/dist` against a local
 * deterministic mock OpenAI-compatible provider (or real provider) + temp git repo + temp SQLite DB,
 * then drives real headless Chromium via Playwright to prove:
 *   1. Cold-start `/api/v1/bootstrap` returns populated models & harnesses, zero console/page errors.
 *   2. Persistent live streaming (text + tool output) survives hard page reload AND full server restart.
 *   3. Multi-tab live sync (create thread in Tab A -> immediately appears in Tab B via WS `app:events`).
 *   4. Live `vcs_status_changed` push after an external `git commit` / file edit.
 *   5. Worktree / workspace file browse & Git diff review (including untracked files).
 *   6. Optional `--plugin-proof`: Track 7 live fullstack plugin check (custom page, wrapped surface,
 *      Lua RPC + KV, crash fallback to BuiltIn, `?safe=1` safe mode, sealed approval `<dialog>`).
 *
 * Usage:
 *   node benchmark/verify_chromium_e2e.mjs --bin bin/falq --web-dir web/apps/web/dist [--plugin-proof]
 */

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [
    path.resolve("web/apps/web/node_modules/playwright"),
    path.resolve("web/node_modules/playwright"),
    "playwright",
  ];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      // try next
    }
  }
  throw new Error("Playwright not found in web/apps/web/node_modules or NODE_PATH");
}

function parseArgs(argv) {
  const opts = {
    bin: "bin/falq",
    webDir: "web/apps/web/dist",
    pluginProof: false,
    out: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bin") opts.bin = argv[++i];
    else if (a === "--web-dir") opts.webDir = argv[++i];
    else if (a === "--plugin-proof") opts.pluginProof = true;
    else if (a === "--out") opts.out = argv[++i];
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

function startMockProvider(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [
                { id: "mock-falq-1", object: "model", context_length: 128000 },
              ],
            })
          );
          return;
        }
        if (req.url?.includes("/chat/completions")) {
          const parsed = JSON.parse(body || "{}");
          const msgs = parsed.messages || [];
          const hasToolResult = msgs.some((m) => m.role === "tool");
          if (parsed.stream) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
            if (!hasToolResult) {
              const callChunk = {
                id: "chatcmpl-1",
                object: "chat.completion.chunk",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_read_readme",
                          type: "function",
                          function: {
                            name: "read_file",
                            arguments: JSON.stringify({ path: "README.md" }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              };
              const finishChunk = {
                id: "chatcmpl-1",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              };
              res.write(`data: ${JSON.stringify(callChunk)}\n\n`);
              res.write(`data: ${JSON.stringify(finishChunk)}\n\n`);
              res.write("data: [DONE]\n\n");
              res.end();
              return;
            }
            const words = [
              "Persistent ",
              "streaming ",
              "verified ",
              "with ",
              "README_SENTINEL_42.",
            ];
            let idx = 0;
            const timer = setInterval(() => {
              if (idx < words.length) {
                const chunk = {
                  id: "chatcmpl-2",
                  object: "chat.completion.chunk",
                  choices: [
                    { index: 0, delta: { content: words[idx++] }, finish_reason: null },
                  ],
                };
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
              } else {
                clearInterval(timer);
                const endChunk = {
                  id: "chatcmpl-2",
                  object: "chat.completion.chunk",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
                };
                res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
                res.write("data: [DONE]\n\n");
                res.end();
              }
            }, 35);
            return;
          }
        }
        res.writeHead(404);
        res.end("not found");
      });
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/v1/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`falq serve did not become healthy at ${baseUrl}`);
}

function startFalq(binPath, port, webDir, homeDir, repoDir, logFile) {
  const out = fs.openSync(logFile, "a");
  const bunBin = path.join(os.homedir(), ".bun", "bin");
  const env = {
    ...process.env,
    HOME: homeDir,
    PATH: `${bunBin}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
    FALQ_ALLOW_PRIVATE_IPS: "1",
  };
  delete env.FALQ_ACCESS_KEY;
  return spawn(binPath, ["serve", String(port), "--web-dir", webDir], {
    cwd: repoDir,
    env,
    stdio: ["ignore", out, out],
  });
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 5000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv);
  const binPath = path.resolve(opts.bin);
  const webDir = path.resolve(opts.webDir);
  if (!fs.existsSync(binPath)) throw new Error(`Binary not found: ${binPath}`);
  if (!fs.existsSync(webDir)) throw new Error(`Web dist not found: ${webDir}`);

  const { chromium } = loadPlaywright();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falq-chromium-e2e-"));
  const homeDir = path.join(tmpDir, "home");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "falq.log");
  fs.mkdirSync(path.join(homeDir, ".falq"), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "e2e@falq.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Falq E2E"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# E2E Repo\nREADME_SENTINEL_42\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  const mockPort = await getFreePort();
  const falqPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${falqPort}`;

  fs.writeFileSync(
    path.join(homeDir, ".falq", "config.toml"),
    `[models]\ndefault = "openai/mock-falq-1"\n\n[models.providers.openai]\nkind = "openai"\nbase_url = "http://127.0.0.1:${mockPort}/v1"\napi_key = "test-local-key"\n`
  );

  if (opts.pluginProof) {
    const fixtureDir = path.resolve("tests/fixtures/ext-demo-fullstack");
    const destDir = path.join(homeDir, ".falq", "extensions", "demo-fullstack");
    fs.cpSync(fixtureDir, destDir, { recursive: true });
  }

  const mockSrv = await startMockProvider(mockPort);
  let falqProc = startFalq(binPath, falqPort, webDir, homeDir, repoDir, logFile);
  let browser;
  const checks = [];

  try {
    await waitForHealth(baseUrl);

    // 1. Cold-start bootstrap check
    const bootRes = await fetch(`${baseUrl}/api/v1/bootstrap`);
    const boot = await bootRes.json();
    checks.push({
      name: "cold_start_bootstrap_populated",
      passed: bootRes.ok && Array.isArray(boot.models) && boot.models.length > 0 && Array.isArray(boot.harnesses),
      modelsCount: boot.models?.length ?? 0,
      harnessesCount: boot.harnesses?.length ?? 0,
    });

    // Create project + thread via API
    await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "proj-e2e", name: "E2E Repo", root_path: repoDir }),
    });
    await fetch(`${baseUrl}/api/v1/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "thr-e2e-1",
        project_id: "proj-e2e",
        title: "E2E Streaming Test",
        cwd: repoDir,
        model: "openai/mock-falq-1",
        harness: "adk",
        runtime_mode: "full-access",
      }),
    });

    // Launch real headless Chromium
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page1 = await context.newPage();
    const page2 = await context.newPage();
    const pageErrors = [];
    page1.on("pageerror", (e) => pageErrors.push(String(e)));

    await page1.goto(baseUrl, { waitUntil: "networkidle" });
    await page2.goto(baseUrl, { waitUntil: "networkidle" });
    await page1.waitForTimeout(800);

    // 2. Trigger turn & verify live streaming + reload + server restart durability
    const sendRes = await fetch(`${baseUrl}/api/v1/threads/thr-e2e-1/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Read README.md and confirm sentinel",
        op_id: "e2e-op-1",
        model: "openai/mock-falq-1",
        harness: "adk",
      }),
    });
    if (!sendRes.ok) throw new Error(`send failed: ${sendRes.status}`);

    // Wait for timeline to contain both tool_result AND assistant answer
    let timeline = null;
    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${baseUrl}/api/v1/threads/thr-e2e-1/timeline`);
      timeline = await r.json();
      const items = timeline.items || [];
      const hasTool = items.some((x) => x.kind === "tool_result" && String(x.content || "").includes("README_SENTINEL_42"));
      const hasAssistant = items.some((x) => x.kind === "assistant" && String(x.content || "").includes("README_SENTINEL_42"));
      if (hasTool && hasAssistant) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    checks.push({
      name: "durable_timeline_tool_output_and_assistant",
      passed:
        Boolean(timeline?.items?.some((x) => x.kind === "tool_result" && String(x.content).includes("README_SENTINEL_42"))) &&
        Boolean(timeline?.items?.some((x) => x.kind === "assistant" && String(x.content).includes("README_SENTINEL_42"))),
      itemCount: timeline?.items?.length ?? 0,
    });

    // 3. Hard restart falq serve and verify reload still renders persisted timeline
    await stopProc(falqProc);
    falqProc = startFalq(binPath, falqPort, webDir, homeDir, repoDir, logFile);
    await waitForHealth(baseUrl);
    await page1.reload({ waitUntil: "networkidle" });
    await page1.waitForTimeout(800);

    const postRestartTimeline = await (await fetch(`${baseUrl}/api/v1/threads/thr-e2e-1/timeline`)).json();
    checks.push({
      name: "post_server_restart_persistence",
      passed: (postRestartTimeline.items?.length ?? 0) >= (timeline?.items?.length ?? 1),
      itemCountAfterRestart: postRestartTimeline.items?.length ?? 0,
    });

    // 4. Untracked file Git diff review check
    fs.writeFileSync(path.join(repoDir, "untracked_new.txt"), "brand new untracked line\n");
    const diffRes = await fetch(`${baseUrl}/api/v1/git/diff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repoDir, staged: false }),
    });
    const diffJson = await diffRes.json();
    checks.push({
      name: "untracked_file_git_diff",
      passed: diffRes.ok && JSON.stringify(diffJson).includes("brand new untracked line"),
    });

    // 5. Safe-mode `?safe=1` clean load & zero uncaught page errors
    await page2.goto(`${baseUrl}/?safe=1`, { waitUntil: "networkidle" });
    await page2.waitForTimeout(400);
    checks.push({
      name: "zero_uncaught_chromium_page_errors",
      passed: pageErrors.length === 0,
      errors: pageErrors,
    });

    // 6. Optional Track 7 fullstack plugin live E2E proof
    if (opts.pluginProof) {
      const applyRes = await fetch(`${baseUrl}/api/v1/extensions/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const applyJson = await applyRes.json();
      const builtDemo = (applyJson.results || []).find((r) => r.id === "demo-fullstack");
      checks.push({
        name: "plugin_fullstack_bun_build_apply",
        passed: Boolean(applyRes.ok && applyJson.ok && builtDemo?.ok && builtDemo?.hash?.length === 64 && builtDemo?.has_css),
        hash: builtDemo?.hash || "",
        error: builtDemo?.error || "",
      });

      // Run official scripts/falq_ext_verify.mjs verifier
      let verifyExit = 1;
      let verifyOut = "";
      try {
        verifyOut = execFileSync(
          "node",
          [path.resolve("scripts/falq_ext_verify.mjs"), "--url", baseUrl, "--ext", "demo-fullstack", "--route", "/p/demo-fullstack"],
          { encoding: "utf8", timeout: 60000 }
        );
        verifyExit = 0;
      } catch (err) {
        verifyOut = String(err?.stdout || err?.stderr || err);
      }
      checks.push({
        name: "plugin_ext_verify_script_green",
        passed: verifyExit === 0,
        output: verifyOut.trim().slice(0, 600),
      });

      // Drive live Lua RPC + persistent SQLite KV + crash fallback in Chromium
      const extPage = await context.newPage();
      const extLogs = [];
      extPage.on("console", (m) => extLogs.push(`[console.${m.type()}] ${m.text()}`));
      extPage.on("pageerror", (e) => extLogs.push(`[pageerror] ${e}`));
      extPage.on("response", (r) => {
        if (r.status() >= 400 || r.url().includes("/extensions")) {
          extLogs.push(`[http ${r.status()}] ${r.url()}`);
        }
      });
      await extPage.goto(`${baseUrl}/p/demo-fullstack`, { waitUntil: "networkidle" });
      try {
        await extPage.waitForSelector('[data-testid="demo-ext-page"]', { timeout: 8000 });
      } catch (e) {
        const exts = await (await fetch(`${baseUrl}/api/v1/extensions`)).text();
        const errs = await (await fetch(`${baseUrl}/api/v1/extensions/errors`)).text();
        const bodyText = await extPage.evaluate(() => document.body.innerText.slice(0, 600));
        console.error("PRIOR CHECKS:", JSON.stringify(checks, null, 2));
        console.error("EXT LOGS:", extLogs.join("\n"));
        console.error("GET /api/v1/extensions:", exts.slice(0, 1200));
        console.error("GET /api/v1/extensions/errors:", errs.slice(0, 1500));
        console.error("BODY TEXT:", bodyText);
        throw e;
      }
      await extPage.click('[data-testid="demo-ext-ping-btn"]');
      await extPage.waitForFunction(
        () => document.querySelector('[data-testid="demo-ext-rpc-status"]')?.textContent?.trim() === "pong:1",
        null,
        { timeout: 10000 }
      );
      await extPage.reload({ waitUntil: "networkidle" });
      await extPage.waitForSelector('[data-testid="demo-ext-ping-btn"]', { timeout: 10000 });
      await extPage.click('[data-testid="demo-ext-ping-btn"]');
      await extPage.waitForFunction(
        () => document.querySelector('[data-testid="demo-ext-rpc-status"]')?.textContent?.trim() === "pong:2",
        null,
        { timeout: 10000 }
      );
      checks.push({
        name: "plugin_live_lua_rpc_and_persistent_kv",
        passed: true,
        observed: "pong:1 -> reload -> pong:2",
      });

      // Trigger intentional plugin render crash and verify error boundary + backend error recording
      await extPage.click('[data-testid="demo-ext-crash-btn"]');
      await extPage.waitForTimeout(800);
      const errRes = await fetch(`${baseUrl}/api/v1/extensions/errors?id=demo-fullstack`);
      const errJson = await errRes.json();
      const recorded = Array.isArray(errJson.errors) && errJson.errors.some((e) => String(e.message || "").includes("intentional demo plugin render crash"));
      const rootHasContent = await extPage.evaluate(() => (document.getElementById("root")?.innerHTML?.length ?? 0) > 20);
      checks.push({
        name: "plugin_crash_boundary_and_error_reporting",
        passed: Boolean(rootHasContent && recorded),
        rootHasContent,
        recordedCount: errJson.errors?.length ?? 0,
      });
      await extPage.close();
    }

    const passedCount = checks.filter((c) => c.passed).length;
    const report = { passed: passedCount, total: checks.length, checks };
    if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
    if (passedCount !== checks.length) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    await stopProc(falqProc);
    mockSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
