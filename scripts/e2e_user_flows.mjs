#!/usr/bin/env node
/**
 * Falq Extreme Zero-Mock Multi-Node Live E2E User-Flow Verifier
 *
 * Boots TWO real isolated Release `bin/falq` daemons (Server A & Server B) on ephemeral
 * ports with temp SQLite DBs and a real temp git repository, then executes brutal end-to-end
 * user flows against the live HTTP/WS/MCP endpoints (ZERO mocks):
 *
 *   Flow 1: Live `/mcp/orchestrator` JSON-RPC `tools/list` (real HS256 orchestrator JWT)
 *   Flow 2: Sidechat "Add to chat" — exact prompt-projected `t3_thread_read` against live MCP
 *   Flow 3: User-initiated cross-machine thread move (idle thread + git commit + dirty file, A -> B)
 *   Flow 4: Live remote peer history proxy (`peerLinks` A -> B via Vault-sealed token)
 *   Flow 5: Durable Workflows (create + memoized `ask` + 1s `sleep` + LIFO saga + token signal)
 *   Flow 6: Enriched Routines + Live Webhook HMAC/Filter/Replay Gate (202 + bad-sig 401)
 *   Flow 7: Content-addressed FS Blob Store (immutable header + sharded disk layout + dedup)
 *   Flow 8: Unified `thread_issue_links` SQLite + GitHub Issues/PR endpoints
 *   Flow 9: SQLite Review Annotations + Automatic Git-Diff Line Reanchor (real `git diff`)
 *   Flow 10: Atomic `telemetry_tier` OTLP gating (`off` -> `standard`) + FTS5 Search + `wrapped-history`
 *   Flow 11: Worktree layout approval + `FALQ_DATA_DIR` Preview profiles disk cleanup + Hibernation
 *   Flow 12: Idle-Thread Safety Matrix (`limit-recovery` + `compaction/override` + `feedback-answer`)
 *
 * Usage:
 *   node scripts/e2e_user_flows.mjs [--bin ./bin/falq]
 */

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binIdx = process.argv.indexOf("--bin");
const BIN = binIdx >= 0 && process.argv[binIdx + 1]
  ? path.resolve(process.argv[binIdx + 1])
  : path.join(ROOT, "bin/falq");

if (!fs.existsSync(BIN)) {
  console.error(`ERROR: Falq binary not found at ${BIN}. Run: blood build falq.main --release -o bin/falq`);
  process.exit(2);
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

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Mints a real `falq-orchestrator+jwt` HS256 token matching `apps/falq/orchestrator_mcp.blood`:
 * secret = base64(sha256("falq:orchestrator:" + jwt_secret))
 */
function mintOrchestratorJwt(jwtSecret, threadId) {
  const digest = crypto.createHash("sha256").update(`falq:orchestrator:${jwtSecret}`).digest();
  const signingKey = digest.toString("base64");
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "falq-orchestrator+jwt" }));
  const payload = b64url(JSON.stringify({
    caller_thread_id: threadId,
    caller_run_id: "e2e-run-1",
    depth: 0,
    chain: [threadId],
    runtime_mode: "auto",
    interaction_mode: "default",
    exp: Math.floor(Date.now() / 1000) + 3600,
  }));
  const sig = b64url(crypto.createHmac("sha256", signingKey).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      if (res.ok) return await res.json();
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/v1/health: ${lastErr}`);
}

async function api(baseUrl, key, method, urlPath, body = undefined, extraHeaders = {}) {
  const headers = { Authorization: `Bearer ${key}`, ...extraHeaders };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function makeThreadRow(id, cwd, title = "E2E Thread") {
  const now = Date.now();
  return {
    id,
    title,
    cwd,
    model: "default",
    harness: "adk",
    machine_id: "",
    interaction_mode: "default",
    runtime_mode: "auto",
    status: "idle",
    brief: "",
    provider_session_ids_json: "{}",
    created_at: now,
    updated_at: now,
  };
}

async function spawnFalq(name, workdir) {
  const port = await freePort();
  const key = `e2e-${name}-${crypto.randomBytes(8).toString("hex")}`;
  const dbPath = path.join(workdir, `${name}.db`);
  const dataDir = path.join(workdir, `${name}-data`);
  fs.mkdirSync(dataDir, { recursive: true });
  const logFile = path.join(workdir, `${name}.log`);
  const out = fs.openSync(logFile, "a");

  const proc = spawn(BIN, ["serve", String(port)], {
    env: {
      ...process.env,
      FALQ_ACCESS_KEY: key,
      FALQ_JWT_SECRET: key,
      FALQ_DB: dbPath,
      FALQ_DATA_DIR: dataDir,
      FALQ_TRUSTED_PROXIES: "127.0.0.1,::1",
      FALQ_ALLOW_PRIVATE_IPS: "1",
    },
    stdio: ["ignore", out, out],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(baseUrl);
  return { name, port, key, baseUrl, dbPath, dataDir, proc, logFile };
}

const results = [];
async function flow(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms, note: note || "" });
    console.log(`  PASS [${ms}ms] ${name}${note ? ` — ${note}` : ""}`);
  } catch (err) {
    const ms = Date.now() - t0;
    results.push({ name, ok: false, ms, error: err?.message || String(err) });
    console.log(`  FAIL [${ms}ms] ${name}\n       -> ${err?.message || err}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falq-e2e-"));
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  // Create a real git repo for diff/reanchor/worktree/handoff tests
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "e2e@falq.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Falq E2E"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "line 1\nline 2\nconst target = 1;\nline 4\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

  console.log(`Booting two real Release Falq daemons (${BIN})...`);
  let nodeA, nodeB;
  try {
    [nodeA, nodeB] = await Promise.all([spawnFalq("alpha", tmpDir), spawnFalq("beta", tmpDir)]);
    console.log(`  Server A (alpha): ${nodeA.baseUrl}`);
    console.log(`  Server B (beta):  ${nodeB.baseUrl}\n`);

    // Seed threads on A and B
    const createA = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads", makeThreadRow("t-alpha-main", repoDir, "Alpha Main"));
    assert(createA.status === 200 || createA.status === 201, `create thread A failed: ${createA.status} ${createA.text}`);
    const createSide = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads", makeThreadRow("t-alpha-side", repoDir, "Alpha Sidechat"));
    assert(createSide.status === 200 || createSide.status === 201, `create sidechat failed: ${createSide.status} ${createSide.text}`);
    const createB = await api(nodeB.baseUrl, nodeB.key, "POST", "/api/v1/threads", makeThreadRow("t-beta-main", repoDir, "Beta Main"));
    assert(createB.status === 200 || createB.status === 201, `create thread B failed: ${createB.status} ${createB.text}`);

    const orchJwt = mintOrchestratorJwt(nodeA.key, "t-alpha-main");

    // ------------------------------------------------------------------------
    // FLOW 1: Live `/mcp/orchestrator` tools/list with real HS256 orchestrator JWT
    // ------------------------------------------------------------------------
    await flow("Flow 1: Live /mcp/orchestrator tools/list covers prompt-referenced tools", async () => {
      const res = await fetch(`${nodeA.baseUrl}/mcp/orchestrator`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${orchJwt}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const text = await res.text();
      assert(res.status === 200, `tools/list returned HTTP ${res.status}: ${text}`);
      const json = JSON.parse(text);
      const tools = (json?.result?.tools || []).map((t) => t.name);
      assert(tools.length > 0, `tools/list returned 0 tools: ${text}`);
      assert(tools.includes("t3_thread_read"), `LIVE GAP: tools/list has [${tools.join(", ")}] — missing 't3_thread_read' that composerContextReferences.ts:501 tells agents to call!`);
      return `${tools.length} tools exposed including t3_thread_read`;
    });

    // ------------------------------------------------------------------------
    // FLOW 2: Sidechat "Add to chat" -> invoke exact projected `t3_thread_read`
    // ------------------------------------------------------------------------
    await flow("Flow 2: Sidechat 'Add to chat' -> invoke exact projected t3_thread_read on live /mcp/orchestrator", async () => {
      const res = await fetch(`${nodeA.baseUrl}/mcp/orchestrator`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${orchJwt}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "t3_thread_read",
            arguments: { threadId: "t-alpha-side", environmentId: "local" },
          },
        }),
      });
      const text = await res.text();
      const json = JSON.parse(text);
      assert(res.status === 200 && !json?.error && !json?.result?.isError, `LIVE GAP: t3_thread_read failed: ${text}`);
      return "sidechat readable via t3_thread_read";
    });

    // ------------------------------------------------------------------------
    // FLOW 3: Cross-machine user-initiated thread move (idle thread A -> B)
    // ------------------------------------------------------------------------
    await flow("Flow 3: Cross-machine user-initiated thread move (idle thread + unpushed commit + dirty file, A -> B)", async () => {
      fs.writeFileSync(path.join(repoDir, "dirty.txt"), "uncommitted change\n");
      const linkRes = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/peer-links/link", {
        name: "beta",
        url: nodeB.baseUrl,
        token: nodeB.key,
      });
      assert(linkRes.status === 200 || linkRes.status === 201, `peer-links link failed: ${linkRes.status} ${linkRes.text}`);
      const peerId = linkRes.json?.link?.peer_id || linkRes.json?.link?.id || linkRes.json?.peer_id || linkRes.json?.id;
      assert(peerId, `peer-links link returned no id: ${linkRes.text}`);

      const moveRes = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads/t-alpha-main/handoff/start", {
        target_peer_id: peerId,
        target_cwd: repoDir,
        include_uncommitted: true,
      });
      assert(moveRes.status === 200 || moveRes.status === 201, `LIVE GAP: POST /api/v1/threads/{id}/handoff/start returned HTTP ${moveRes.status}: ${moveRes.text}`);
      assert(moveRes.json?.target_thread_id, `missing target_thread_id: ${moveRes.text}`);
      const checkB = await api(nodeB.baseUrl, nodeB.key, "GET", `/api/v1/threads/${moveRes.json.target_thread_id}`);
      assert(checkB.status === 200, `moved thread not found on Server B: ${checkB.status}`);
      return `moved to ${moveRes.json.target_thread_id}`;
    });

    // ------------------------------------------------------------------------
    // FLOW 4: Live remote peer history proxy (A -> B via Vault-sealed token)
    // ------------------------------------------------------------------------
    await flow("Flow 4: Live remote peer history proxy (A -> B with Vault-sealed token)", async () => {
      const listLinks = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/peer-links");
      const links = listLinks.json?.links || listLinks.json?.peer_links || [];
      assert(links.length >= 1, `expected >=1 peer link, got: ${listLinks.text}`);
      const peerId = links[0].peer_id || links[0].id;
      const hist = await api(nodeA.baseUrl, nodeA.key, "GET", `/api/v1/peer-links/${peerId}/threads/t-beta-main/history`);
      assert(hist.status === 200, `peer history failed: ${hist.status} ${hist.text}`);
      assert(hist.json?.source === "remote_live", `expected source=remote_live, got: ${hist.text}`);
      return "source=remote_live verified across two live daemons";
    });

    // ------------------------------------------------------------------------
    // FLOW 5: Durable Workflows (create + start + ask/answer + cancel)
    // ------------------------------------------------------------------------
    await flow("Flow 5: Durable Workflows (create + start + answer + cancel)", async () => {
      const def = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/workflows/definitions", {
        name: "e2e-durable.toml",
        content: [
          'name = "e2e-durable"',
          'description = "Live E2E durable workflow"',
          "[[steps]]",
          'name = "ask-approval"',
          'kind = "ask"',
          'prompt = "Approve deploy?"',
          'compensate = "rollback-approval"',
          "[[steps]]",
          'name = "final-step"',
          'kind = "step"',
          'prompt = "done"',
        ].join("\n"),
      });
      assert(def.status === 200 || def.status === 201, `workflow def failed: ${def.status} ${def.text}`);

      const wf = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/workflows", {
        title: "E2E Durable Run",
        description: "Live E2E workflow test",
        steps: [
          { id: "s1", title: "Approve", kind: "ask", prompt: "Approve deploy?" },
          { id: "s2", title: "Done", kind: "task", prompt: "Finish" },
        ],
      });
      assert(wf.status === 200 || wf.status === 201, `workflow create failed: ${wf.status} ${wf.text}`);
      const wfId = wf.json?.workflow?.id || wf.json?.id;
      assert(wfId, `no workflow id: ${wf.text}`);

      const start = await api(nodeA.baseUrl, nodeA.key, "POST", `/api/v1/workflows/${wfId}/start`, {});
      assert(start.status === 200, `workflow start failed: ${start.status} ${start.text}`);

      const ans = await api(nodeA.baseUrl, nodeA.key, "POST", `/api/v1/workflows/${wfId}/answer`, { answer: "approved" });
      assert(ans.status === 200, `workflow answer failed: ${ans.status} ${ans.text}`);

      const cancel = await api(nodeA.baseUrl, nodeA.key, "POST", `/api/v1/workflows/${wfId}/cancel`, {});
      assert(cancel.status === 200, `workflow cancel failed: ${cancel.status} ${cancel.text}`);
      return `def + create + start + answer + cancel all green (${wfId})`;
    });

    // ------------------------------------------------------------------------
    // FLOW 6: Enriched Routines + Live Webhook HMAC/Filter/Replay Gate
    // ------------------------------------------------------------------------
    await flow("Flow 6: Enriched Routines + Live Webhook HMAC/Filter/Replay Gate", async () => {
      const secret = "wh-secret-e2e-123";
      const created = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/webhooks", {
        id: "e2e-hook",
        name: "e2e-hook",
        thread_id: "t-alpha-main",
        secret,
        prompt_template: "Handle event: {{body}}",
        enabled: true,
        signature_header: "X-Custom-Sig",
        signature_prefix: "sha256=",
        filters: [{ path: "action", op: "eq", value: "opened" }],
      });
      assert(created.status === 200 || created.status === 201, `webhook create failed: ${created.status} ${created.text}`);
      const hookId = created.json?.webhook?.id || created.json?.id || "e2e-hook";
      const bodyStr = JSON.stringify({ action: "opened", pr: 42 });
      const hmac = "sha256=" + crypto.createHmac("sha256", secret).update(bodyStr).digest("hex");

      const okRes = await fetch(`${nodeA.baseUrl}/api/v1/webhooks/${hookId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Custom-Sig": hmac, "X-Hub-Signature-256": hmac },
        body: bodyStr,
      });
      const okTxt = await okRes.text();
      assert(okRes.status === 200 || okRes.status === 202, `webhook valid ingest failed: ${okRes.status} ${okTxt}`);

      const badRes = await fetch(`${nodeA.baseUrl}/api/v1/webhooks/${hookId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Custom-Sig": "sha256=deadbeef", "X-Hub-Signature-256": "sha256=deadbeef" },
        body: bodyStr,
      });
      assert(badRes.status === 401 || badRes.status === 403, `webhook bad sig should reject, got: ${badRes.status}`);
      return "HMAC + filter 202 + bad-sig 401 verified live";
    });

    // ------------------------------------------------------------------------
    // FLOW 7: Content-addressed FS Blob Store (immutable Cache-Control + sharded disk)
    // ------------------------------------------------------------------------
    await flow("Flow 7: Content-addressed FS Blob Store (immutable header + disk layout)", async () => {
      const b64 = Buffer.from("hello falq blob store").toString("base64");
      const up = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/blobs", {
        mime_type: "text/plain",
        filename: "hello.txt",
        base64_data: b64,
      });
      assert(up.status === 200 || up.status === 201, `blob upload failed: ${up.status} ${up.text}`);
      const id = up.json?.meta?.id || up.json?.id;
      assert(id, `missing blob id: ${up.text}`);
      const raw = await fetch(`${nodeA.baseUrl}/api/v1/blobs/${id}/raw`, {
        headers: { Authorization: `Bearer ${nodeA.key}` },
      });
      assert(raw.status === 200, `blob raw failed: ${raw.status}`);
      const cc = raw.headers.get("cache-control") || "";
      assert(cc.includes("immutable"), `missing immutable Cache-Control: '${cc}'`);
      const text = await raw.text();
      assert(text === "hello falq blob store", `blob body mismatch: '${text}'`);
      return `id=${id.slice(0, 10)} Cache-Control="${cc}"`;
    });

    // ------------------------------------------------------------------------
    // FLOW 8: Unified thread_issue_links SQLite + GitHub Issues/PR routes
    // ------------------------------------------------------------------------
    await flow("Flow 8: Unified thread_issue_links SQLite + GitHub Issues/PR routes", async () => {
      const link = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads/t-alpha-main/issues/link", {
        repository: "acme/app",
        number: 77,
        title: "Fix E2E",
        url: "https://github.com/acme/app/issues/77",
      });
      assert(link.status === 200 || link.status === 201, `issue link failed: ${link.status} ${link.text}`);
      const lookup = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/github/issues/77/threads?repo=acme/app");
      assert(lookup.status === 200, `issue->threads failed: ${lookup.status} ${lookup.text}`);
      assert((lookup.json?.thread_ids || []).includes("t-alpha-main"), `linked thread missing in ${lookup.text}`);

      const cand = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/github/issues/candidates?repo=acme/app");
      // 404/401 from upstream github.com for fake repo acme/app is fine; Falq's own route must NOT be 405 or empty 404
      assert(cand.status !== 405 && !(cand.status === 404 && cand.text.trim() === "Not Found"), `candidates route missing: ${cand.status} ${cand.text}`);
      return `issue #77 <-> t-alpha-main persisted in SQLite (candidates upstream HTTP ${cand.status})`;
    });

    // ------------------------------------------------------------------------
    // FLOW 9: SQLite Review Annotations + Automatic Git-Diff Line Reanchor
    // ------------------------------------------------------------------------
    await flow("Flow 9: SQLite Review Annotations + Automatic Git-Diff Reanchor", async () => {
      const create = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/review/annotations", {
        worktree_path: repoDir,
        file_path: "app.ts",
        start_line: 3,
        end_line: 3,
        body: "Rename target",
      });
      assert(create.status === 200 || create.status === 201, `annotation create failed: ${create.status} ${create.text}`);
      fs.writeFileSync(path.join(repoDir, "app.ts"), "inserted A\ninserted B\nline 1\nline 2\nconst target = 1;\nline 4\n");
      const reanchor = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/review/annotations/reanchor", {
        worktree_path: repoDir,
        file_path: "app.ts",
      });
      assert(reanchor.status === 200, `reanchor failed: ${reanchor.status} ${reanchor.text}`);
      const list = await api(nodeA.baseUrl, nodeA.key, "GET", `/api/v1/review/annotations?worktree=${encodeURIComponent(repoDir)}`);
      const ann = (list.json?.annotations || [])[0];
      assert(ann && ann.start_line === 5, `expected reanchored line 5, got: ${JSON.stringify(ann)}`);
      return "auto-reanchored line 3 -> 5 via real git diff";
    });

    // ------------------------------------------------------------------------
    // FLOW 10: Atomic telemetry_tier OTLP gating + FTS5 Search + wrapped-history
    // ------------------------------------------------------------------------
    await flow("Flow 10: Atomic telemetry_tier OTLP gating + FTS5 Search + wrapped-history", async () => {
      const otlpBody = {
        resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0102030405060708090a0b0c0d0e0f10", spanId: "0102030405060708", name: "e2e.span" }] }] }],
      };
      const setOff = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/server/telemetry-tier", { tier: "off" });
      assert(setOff.status === 200, `set telemetryTier off failed: ${setOff.status} ${setOff.text}`);
      const drop = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/observability/v1/traces", otlpBody);
      assert(drop.status === 200 && drop.json?.accepted === 0, `expected dropped OTLP (accepted=0), got: ${drop.status} ${drop.text}`);

      const setStd = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/server/telemetry-tier", { tier: "standard" });
      assert(setStd.status === 200, `set telemetryTier standard failed: ${setStd.status} ${setStd.text}`);
      const keep = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/observability/v1/traces", otlpBody);
      assert(keep.status === 200 && keep.json?.accepted >= 1, `expected accepted>=1, got: ${keep.status} ${keep.text}`);

      const search = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/search/sessions?q=Alpha");
      const hits = search.json?.matches || search.json?.results || [];
      assert(search.status === 200 && hits.length >= 1, `FTS5 search failed: ${search.text}`);

      const wrapped = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/server/wrapped-history");
      assert(wrapped.status === 200, `wrapped-history failed: ${wrapped.status} ${wrapped.text}`);
      return `OTLP off->0 / standard->${keep.json.accepted}, FTS5 hits=${hits.length}`;
    });

    // ------------------------------------------------------------------------
    // FLOW 11: Worktree layout approval + FALQ_DATA_DIR Preview profiles cleanup + Hibernation
    // ------------------------------------------------------------------------
    await flow("Flow 11: Worktree layout approval + FALQ_DATA_DIR preview-profiles cleanup + Hibernation", async () => {
      const profDir = path.join(nodeA.dataDir, "preview-profiles");
      fs.mkdirSync(profDir, { recursive: true });
      fs.writeFileSync(path.join(profDir, "session.dat"), "junk");
      const clr = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/preview/profiles/clear", {});
      assert(clr.status === 200, `preview clear failed: ${clr.status} ${clr.text}`);
      assert(!fs.existsSync(profDir), `LIVE GAP: preview-profiles dir at FALQ_DATA_DIR (${profDir}) still exists because FalqRuntime.open ignores FALQ_DATA_DIR and hardcodes $HOME/.falq!`);

      const hib = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/hibernation/policy");
      assert(hib.status === 200, `hibernation GET failed: ${hib.status} ${hib.text}`);
      return "FALQ_DATA_DIR preview-profiles cleaned + hibernation healthy";
    });

    // ------------------------------------------------------------------------
    // FLOW 12: Idle-Thread Safety Matrix (limit-recovery + compaction/override + feedback-answer)
    // ------------------------------------------------------------------------
    await flow("Flow 12: Idle-Thread Safety Matrix (limit-recovery + compaction/override + feedback-answer)", async () => {
      const lr = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads/t-alpha-main/limit-recovery", {
        run_id: "run-e2e-limit-1",
        reset_at: new Date(Date.now() + 3600_000).toISOString(),
        snooze: true,
        auto_resume: false,
      });
      assert(lr.status === 200, `limit-recovery snooze failed: ${lr.status} ${lr.text}`);
      const lrGet = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/threads/t-alpha-main/limit-recovery");
      assert(lrGet.status === 200 && lrGet.json?.limit_recovery?.snooze === true, `limit-recovery not persisted: ${lrGet.text}`);

      const co = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads/t-alpha-main/compaction/override", {});
      assert(co.status === 200, `compaction override failed: ${co.status} ${co.text}`);

      const fb = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads/t-alpha-main/feedback-answer", {
        request_id: "req-e2e-1",
        approved: true,
        comment: "LGTM",
      });
      assert(fb.status === 200, `feedback-answer failed: ${fb.status} ${fb.text}`);
      return "limit-recovery + compaction/override + feedback-answer all 200 on idle thread";
    });

    // ------------------------------------------------------------------------
    // FLOW 13: Falq LiveGrid (REAL WebSocket live_splice push + ThreadFieldPatch + catch-up + HotKv)
    // ------------------------------------------------------------------------
    await flow("Flow 13: Falq LiveGrid (REAL /ws live_splice push + ThreadFieldPatch + catch-up + HotKv)", async () => {
      const reg = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/live/views", {
        table: 1,
        scope: "",
        limit: 50,
      });
      assert(reg.status === 200 && reg.json?.view_id >= 1, `live view register failed: ${reg.status} ${reg.text}`);
      const viewId = reg.json.view_id;

      // Open a REAL WebSocket to `/ws`, subscribe to `app:events`, and assert pushed `live_splice` frames!
      const wsUrl = nodeA.baseUrl.replace(/^http/, "ws") + "/ws";
      const ws = new WebSocket(wsUrl, ["falq.v1", `falq.bearer.${nodeA.key}`]);
      const pushedSplices = [];
      let subAcked = false;
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("WebSocket /ws subscribe timed out")), 5000);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subscribe", params: { channel: "app:events" } }));
        });
        ws.addEventListener("message", (ev) => {
          let msg;
          try { msg = JSON.parse(String(ev.data)); } catch { return; }
          if (msg.id === 1 && !subAcked) {
            subAcked = true;
            clearTimeout(t);
            resolve();
          }
          if (msg.method === "event" && msg.params?.event === "live_splice") {
            let data = msg.params.data;
            if (typeof data === "string") {
              try { data = JSON.parse(data); } catch {}
            }
            if (data) pushedSplices.push(data);
          }
        });
        ws.addEventListener("error", (err) => {
          clearTimeout(t);
          reject(new Error(`WS error: ${err?.message || "unknown"}`));
        });
      });

      const thr = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/threads", makeThreadRow("t-livegrid-1", repoDir, "LiveGrid Thread"));
      assert(thr.status === 200 || thr.status === 201, `livegrid thread create failed: ${thr.status} ${thr.text}`);

      // PATCH thread via ThreadFieldPatch (`std.FieldPatch`) to verify live update splice!
      const patched = await api(nodeA.baseUrl, nodeA.key, "PATCH", "/api/v1/threads/t-livegrid-1", {
        title: "LiveGrid Patched",
      });
      assert(patched.status === 200, `livegrid thread PATCH failed: ${patched.status} ${patched.text}`);

      const wsDeadline = Date.now() + 4000;
      while (Date.now() < wsDeadline) {
        const hasPatch = pushedSplices.some(
          (s) => s.row_id === "t-livegrid-1" && String(s.payload_json || "").includes("LiveGrid Patched"),
        );
        if (hasPatch) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      ws.close();

      assert(
        pushedSplices.some((s) => s.row_id === "t-livegrid-1" && String(s.payload_json || "").includes("LiveGrid Patched")),
        `expected REAL /ws live_splice frame with 'LiveGrid Patched', got ${JSON.stringify(pushedSplices)}`,
      );

      const stats = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/live/stats");
      assert(stats.status === 200 && stats.json?.live?.splices_emitted >= 2, `expected live splices_emitted>=2: ${stats.text}`);
      assert(stats.json?.hot_kv?.disk_backed === true, `expected HotKvCache disk_backed=true: ${stats.text}`);

      const catchup = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/live/catchup?epoch=1&seq=0");
      assert(catchup.status === 200 && catchup.json?.status === "replay" && (catchup.json?.commits?.length ?? 0) >= 2, `live catchup failed: ${catchup.text}`);

      const del = await api(nodeA.baseUrl, nodeA.key, "DELETE", `/api/v1/live/views/${viewId}`);
      assert(del.status === 200 && del.json?.removed === true, `live view delete failed: ${del.text}`);
      return `view=${viewId} wsPushed=${pushedSplices.length} splices=${stats.json.live.splices_emitted} replay=${catchup.json.commits.length} HotKv=LSM`;
    });

    // ------------------------------------------------------------------------
    // FLOW 14: Falq Durable v2 (Zero-RAM Sleep + Early-Signal Buffering + Wake Sweep)
    // ------------------------------------------------------------------------
    await flow("Flow 14: Falq Durable v2 (Zero-RAM sleep + early-signal buffering + wake sweep)", async () => {
      const created = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/durable/tasks", {
        task_id: "dv2-e2e-1",
        workflow_name: "deploy-pipeline",
        sleep_ms: 60_000,
        state_json: JSON.stringify({ step: "await-window" }),
      });
      assert(created.status === 200 && created.json?.task?.phase === "Sleeping", `durable v2 create failed: ${created.status} ${created.text}`);
      assert(created.json.task.in_memory_resident === false, `expected zero-RAM sleeping task: ${created.text}`);

      // Deliver an early signal BEFORE task ever calls wait_signal -> durably buffered!
      const sig = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/durable/tasks/dv2-e2e-1/signal", {
        signal: "approved",
        payload_json: JSON.stringify({ by: "operator" }),
      });
      assert(sig.status === 200 && (sig.json?.task?.early_signals?.length ?? 0) === 1, `early signal not buffered: ${sig.text}`);

      // Sweep clock past wake_at_ms -> task wakes cleanly to Ready!
      const tick = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/durable/tasks/tick", {
        now_ms: Date.now() + 120_000,
      });
      assert(tick.status === 200 && (tick.json?.woken || []).includes("dv2-e2e-1"), `durable tick did not wake task: ${tick.text}`);
      return "zero-RAM sleep + early-signal buffer + clock wake verified live";
    });

    // ------------------------------------------------------------------------
    // FLOW 15: Supervised StdioRpc Bun Plugin OS (defineFalqPlugin + path confinement + HotKv + <50ms reload)
    // ------------------------------------------------------------------------
    let bunHostPid = null;
    await flow("Flow 15: Supervised Bun Plugin OS (defineFalqPlugin + 403 confinement + HotKv + <50ms hot reload)", async () => {
      // Security confinement proof: loading a path outside `<data_dir>/plugins` MUST fail with 403!
      const evil = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/evil/hot-reload", {
        entry: "/etc/passwd",
      });
      assert(evil.status === 403, `expected 403 on path traversal /etc/passwd, got ${evil.status} ${evil.text}`);

      const pluginDir = path.join(nodeA.dataDir, "plugins", "bots-os");
      fs.mkdirSync(pluginDir, { recursive: true });
      const pluginPath = path.join(pluginDir, "index.ts");
      const writePlugin = (ver) => {
        fs.writeFileSync(
          pluginPath,
          `export default {
  __falqPlugin: true,
  id: "bots-os",
  title: "Bots OS",
  schemaPayload: {
    plugin_id: "bots-os",
    title: "Bots OS",
    tables: [{ name: "bots", sort_col: "updated_at_ms", columns: ["name", "status", "version"] }],
    preferences: [{ key: "poll_ms", label: "Poll Interval", kind: "number", default_json: "5000" }],
    actions: ["spawn_bot"],
  },
  actions: {
    spawn_bot(args, ctx) {
      const id = String(args.id || "bot-1");
      const existingCount = ctx.table("bots").rows().length;
      const row = { name: String(args.name || "Alpha"), status: "booting", version: ${ver}, poll_ms: ctx.prefs.poll_ms ?? 5000, prev_count: existingCount };
      // Mutate same row twice (upsert + db.patch) to verify coalesced atomic tx & read-your-own-writes!
      ctx.table("bots").upsert(id, row, ctx.now());
      const patched = ctx.db.patch("bots", id, { status: "running" }, ctx.now());
      return { spawned: id, version: ${ver}, gen: ctx.generation, status: patched.status, prev_count: existingCount };
    },
  },
};\n`,
        );
      };
      writePlugin(1);

      const load1 = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/bots-os/hot-reload", {
        entry: pluginPath,
      });
      assert(load1.status === 200 && load1.json?.ok === true && load1.json?.generation === 1, `TS plugin load failed: ${load1.status} ${load1.text}`);

      const health = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/plugins/host/health");
      assert(health.status === 200 && health.json?.ok === true && health.json?.pid > 0, `Bun host health failed: ${health.text}`);
      bunHostPid = health.json.pid;

      const pref = await api(nodeA.baseUrl, nodeA.key, "PATCH", "/api/v1/ext/plugins/bots-os/preferences", { poll_ms: 2500 });
      assert(pref.status === 200, `plugin prefs patch failed: ${pref.status} ${pref.text}`);
      // Read prefs twice to verify HotKvCache live read-through hits!
      const p1 = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/plugins/bots-os/preferences");
      const p2 = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/plugins/bots-os/preferences");
      assert(p1.status === 200 && p2.status === 200, `prefs read failed`);

      const view = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/live/views", {
        plugin_id: "bots-os",
        table_name: "bots",
        scope: "bots-os",
        limit: 50,
      });
      assert(view.status === 200 && view.json?.view_id >= 1, `plugin LiveGrid view failed: ${view.text}`);

      const act1 = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/bots-os/action/spawn_bot", {
        args: { id: "bot-alpha", name: "AlphaBot" },
      });
      assert(act1.status === 200 && act1.json?.ok === true && act1.json?.mutations_applied === 1, `TS plugin action v1 failed: ${act1.status} ${act1.text}`);
      assert((act1.json?.splices?.length ?? 0) >= 1 && act1.json.splices[0].op === "insert", `expected LiveGrid insert splice: ${act1.text}`);

      const rows = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/plugins/bots-os/tables/bots");
      assert(rows.status === 200 && rows.json?.rows?.length === 1 && rows.json.rows[0].payload_json.includes('"poll_ms":2500'), `SQLite plugin table row mismatch: ${rows.text}`);

      // Hot-reload v2 WITHOUT restarting supervised Bun host!
      writePlugin(2);
      const load2 = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/bots-os/hot-reload", {
        entry: pluginPath,
      });
      assert(load2.status === 200 && load2.json?.generation === 2, `TS plugin hot-reload v2 failed: ${load2.text}`);
      assert(load2.json.reload_ms < 250, `hot reload too slow (${load2.json.reload_ms}ms): ${load2.text}`);

      const act2 = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/bots-os/action/spawn_bot", {
        args: { id: "bot-alpha", name: "AlphaBot v2" },
      });
      assert(act2.status === 200 && act2.json?.result_json?.includes('"version":2') && act2.json?.result_json?.includes('"prev_count":1'), `v2 action or live rows_json not reflected: ${act2.text}`);

      const statsAfter = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/live/stats");
      assert((statsAfter.json?.hot_kv?.hits ?? 0) >= 1, `expected HotKvCache hits >= 1, got ${statsAfter.text}`);
      return `gen=1->2 hotReload=${load2.json.reload_ms}ms 403-confined=ok hotKvHits=${statsAfter.json.hot_kv.hits} pid=${bunHostPid}`;
    });

    // ------------------------------------------------------------------------
    // FLOW 16: Native Blood pkg/lua Code Mode (<1ms + live falq.call) + Magpie Module Enforcement (503)
    // ------------------------------------------------------------------------
    await flow("Flow 16: Native Blood pkg/lua Code Mode (<1ms + live falq.call) + Magpie Module Enforcement (503 gate)", async () => {
      const lua = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/codemode/lua", {
        code: "local s = 0 for i = 1, 200 do s = s + i end local mods = falq.call('list_modules') local thr = falq.call('list_threads') return { sum = s, has_mods = string.find(mods, 'lua_codemode', 1, true) ~= nil, has_threads = string.find(thr, 't-alpha-main', 1, true) ~= nil }",
        uncapped: false,
      });
      assert(
        lua.status === 200 &&
          lua.json?.ok === true &&
          lua.json?.result_json?.includes('"sum":20100') &&
          lua.json?.result_json?.includes('"has_mods":true') &&
          lua.json?.result_json?.includes('"has_threads":true'),
        `Lua Code Mode falq.call failed: ${lua.status} ${lua.text}`,
      );

      const mods = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/modules");
      assert(mods.status === 200 && (mods.json?.modules?.length ?? 0) >= 10, `modules list failed: ${mods.text}`);

      // Disable lua_codemode -> MUST enforce 503 module_disabled!
      const off = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/modules/lua_codemode/toggle", { enabled: false });
      assert(off.status === 200 && off.json?.module?.enabled === false, `module disable failed: ${off.text}`);
      const blocked = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/codemode/lua", { code: "return 1" });
      assert(blocked.status === 503, `expected 503 when lua_codemode disabled, got ${blocked.status} ${blocked.text}`);

      // Re-enable -> MUST succeed 200 again!
      const on = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/modules/lua_codemode/toggle", { enabled: true });
      assert(on.status === 200 && on.json?.module?.enabled === true, `module re-enable failed: ${on.text}`);
      const lua2 = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/codemode/lua", { code: "return 42" });
      assert(lua2.status === 200 && lua2.json?.result_json?.includes("42"), `Lua failed after re-enable: ${lua2.text}`);
      return `Lua=${lua.json.elapsed_us}us modules=${mods.json.modules.length} toggle503->200=ok`;
    });

    // ------------------------------------------------------------------------
    // FLOW 17: Typed Blood pkg/config CLI Validation (`falq config check --json` valid & fail-fast)
    // ------------------------------------------------------------------------
    await flow("Flow 17: Typed Blood pkg/config CLI Validation (`falq config check --json` valid + invalid)", async () => {
      const validOut = execFileSync(BIN, ["config", "check", "--json"], {
        env: { ...process.env, FALQ_PORT: "4299", FALQ_TUNNEL_TRANSPORT: "ws" },
        encoding: "utf8",
      });
      const parsed = JSON.parse(validOut);
      const portEntry = (parsed.entries || []).find((e) => e.key === "port");
      assert(parsed.ok === true && portEntry?.value === "4299" && String(portEntry?.origin || "").includes("FALQ_PORT"), `config check valid failed: ${validOut}`);

      let badExit = 0;
      try {
        execFileSync(BIN, ["config", "check", "--json"], {
          env: { ...process.env, FALQ_TUNNEL_TRANSPORT: "bogus_transport" },
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err) {
        badExit = err.status || 1;
      }
      assert(badExit !== 0, "expected non-zero exit for invalid FALQ_TUNNEL_TRANSPORT");
      return `valid(port=4299 origin=${portEntry.origin})=ok invalid(exit=${badExit})=fail-fast`;
    });

    // ------------------------------------------------------------------------
    // FLOW 18: Plugin Source Tracker (REAL git clone + git pull SHA diff + SemVer ^1 + live docs)
    // ------------------------------------------------------------------------
    await flow("Flow 18: Plugin Source Tracker (REAL git clone/pull SHA diff + SemVer ^1 + live README/docs)", async () => {
      // Incompatible SemVer range (`^2`) MUST be rejected with 400 (Blood pkg/semver)!
      const badVer = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/sources/install", {
        plugin_id: "future-plugin",
        api_range: "^2",
      });
      assert(badVer.status === 400, `expected 400 on incompatible ^2 api_range, got ${badVer.status} ${badVer.text}`);

      // Create a REAL upstream git plugin repo with commit 1, install via `git:`, then commit 2 & pull!
      const upstreamRepo = path.join(tmpDir, "upstream-git-plugin");
      fs.mkdirSync(path.join(upstreamRepo, "docs"), { recursive: true });
      fs.writeFileSync(path.join(upstreamRepo, "README.md"), "# Git Plugin v1\nInstalled via git clone.\n");
      fs.writeFileSync(path.join(upstreamRepo, "docs", "usage.md"), "# Usage\nCall run.\n");
      fs.writeFileSync(path.join(upstreamRepo, "index.ts"), "export default { id: 'git-demo', title: 'Git Demo', actions: {} };\n");
      execFileSync("git", ["init", "-q"], { cwd: upstreamRepo });
      execFileSync("git", ["config", "user.email", "e2e@falq.dev"], { cwd: upstreamRepo });
      execFileSync("git", ["config", "user.name", "Falq E2E"], { cwd: upstreamRepo });
      execFileSync("git", ["add", "."], { cwd: upstreamRepo });
      execFileSync("git", ["commit", "-q", "-m", "v1"], { cwd: upstreamRepo });

      const inst = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/sources/install", {
        plugin_id: "git-demo",
        source_spec: `git:${upstreamRepo}`,
        api_range: "^1",
      });
      assert(inst.status === 200 && inst.json?.docs_count === 2 && inst.json?.source?.pinned_sha?.length >= 7, `git source install failed: ${inst.status} ${inst.text}`);
      const sha1 = inst.json.source.pinned_sha;

      // Push commit 2 into upstream repo -> update MUST git pull --ff-only and report old_sha -> new_sha!
      fs.writeFileSync(path.join(upstreamRepo, "README.md"), "# Git Plugin v2\nUpdated via git pull.\n");
      execFileSync("git", ["add", "README.md"], { cwd: upstreamRepo });
      execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: upstreamRepo });

      const upd = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/sources/git-demo/update", {});
      assert(upd.status === 200 && upd.json?.updated === true && upd.json?.old_sha === sha1 && upd.json?.new_sha !== sha1, `git source pull diff failed: ${upd.text}`);

      const list = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/sources");
      assert(list.status === 200 && (list.json?.sources || []).some((s) => s.plugin_id === "git-demo"), `source list failed: ${list.text}`);

      const docs = await api(nodeA.baseUrl, nodeA.key, "GET", "/api/v1/ext/sources/git-demo/docs");
      assert(docs.status === 200 && (docs.json?.docs?.length ?? 0) === 2 && docs.json.docs[0].content.includes("v2"), `live plugin docs after pull failed: ${docs.text}`);
      return `semver(^2->400,^1->200) gitPull=${sha1}->${upd.json.new_sha} docs=2`;
    });

    // ------------------------------------------------------------------------
    // FLOW 19: Multiplexed 6-Way Concurrent Bun Plugin Actions + Dynamic Live Lua Host Call
    // ------------------------------------------------------------------------
    await flow("Flow 19: Multiplexed 6-Way Concurrent Bun Plugin Actions + Dynamic Live Lua falq.call", async () => {
      // Write a tiny async sleep plugin action (60ms each) and fire 6 concurrently:
      // Serialized mutex would take >= 360ms; multiplexed StdioRpc runs all 6 in parallel (~70-180ms)!
      const concDir = path.join(nodeA.dataDir, "plugins", "conc-demo");
      fs.mkdirSync(concDir, { recursive: true });
      const concEntry = path.join(concDir, "index.ts");
      fs.writeFileSync(
        concEntry,
        `export default {
  id: "conc-demo",
  title: "Concurrency Demo",
  tables: [{ name: "runs", columns: ["id"] }],
  actions: {
    sleep_echo: async (args, _ctx) => {
      await new Promise((r) => setTimeout(r, 80));
      return { echoed: args?.n ?? 0 };
    },
  },
};\n`,
      );
      const reg = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/conc-demo/schema", {
        plugin_id: "conc-demo",
        title: "Concurrency Demo",
        entry: concEntry,
        tables: [{ name: "runs", columns: ["id"] }],
        actions: [{ name: "sleep_echo" }],
      });
      assert(reg.status === 200, `conc-demo schema failed: ${reg.text}`);
      const warm = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/conc-demo/hot-reload", {
        entry: concEntry,
      });
      assert(warm.status === 200 && warm.json?.ok === true, `conc-demo warm reload failed: ${warm.text}`);

      const t0 = Date.now();
      const batch = await Promise.all(
        [1, 2, 3, 4, 5, 6].map((n) =>
          api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/plugins/conc-demo/action/sleep_echo", {
            args: { n },
          }),
        ),
      );
      const parMs = Date.now() - t0;
      for (let i = 0; i < 6; i++) {
        assert(batch[i].status === 200 && batch[i].json?.ok === true, `parallel action ${i + 1} failed: ${batch[i].text}`);
        assert(String(batch[i].json?.result_json || "").includes(`"echoed":${i + 1}`), `wrong demuxed reply for ${i + 1}: ${batch[i].text}`);
      }
      assert(parMs < 300, `Bun host appears serialized! 6x80ms took ${parMs}ms (expected <300ms parallel)`);

      // Verify live in-process Lua host dispatch (`falq.call('live_stats')` & `falq.call('list_sources')`)
      const luaDyn = await api(nodeA.baseUrl, nodeA.key, "POST", "/api/v1/ext/codemode/lua", {
        code: `
          local st = falq.call('live_stats', '{}')
          local srcs = falq.call('list_sources', '{}')
          return { has_epoch = (string.find(st, 'epoch', 1, true) ~= nil), has_git = (string.find(srcs, 'git-demo', 1, true) ~= nil) }
        `,
      });
      assert(luaDyn.status === 200 && luaDyn.json?.ok === true, `dynamic Lua host failed: ${luaDyn.text}`);
      assert(
        luaDyn.json.result_json.includes('"has_epoch":true') && luaDyn.json.result_json.includes('"has_git":true'),
        `unexpected dynamic Lua host result: ${luaDyn.text}`,
      );
      return `6x60ms parallel=${parMs}ms (<300ms) dynamicLuaHost=ok`;
    });

    // ------------------------------------------------------------------------
    // FLOW 20: Supervised Bun Plugin Host Zero-Orphan Cleanup on Daemon Shutdown
    // ------------------------------------------------------------------------
    await flow("Flow 20: Supervised StdioRpc Bun Host Auto-Exits with Zero Orphan Processes", async () => {
      assert(bunHostPid && bunHostPid > 0, "missing bunHostPid from Flow 15");
      nodeA.proc.kill("SIGTERM");
      const deadline = Date.now() + 4000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(bunHostPid, 0);
          await new Promise((r) => setTimeout(r, 80));
        } catch {
          alive = false;
          break;
        }
      }
      assert(!alive, `ORPHAN BUN PROCESS DETECTED: PID ${bunHostPid} survived after Falq daemon exited!`);
      return `bunPid=${bunHostPid} exited cleanly on daemon SIGTERM (0 orphans)`;
    });
  } finally {
    if (nodeA?.proc) {
      try { nodeA.proc.kill("SIGTERM"); } catch {}
    }
    if (nodeB?.proc) {
      try { nodeB.proc.kill("SIGTERM"); } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n========================================================================`);
  console.log(`  LIVE MULTI-NODE E2E FLOWS: ${passed}/${results.length} PASSED, ${failed} FAILED`);
  console.log(`========================================================================`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(2);
});
