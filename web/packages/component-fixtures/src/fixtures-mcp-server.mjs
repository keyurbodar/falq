#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  listFixtures,
  runFixtureCheck,
  wrapFixtureHtmlDocument,
} from "./index.ts";
import { createDefaultFixtureRegistry } from "./builtin-fixtures.ts";

const MCP_TOOLS = [
  {
    name: "list_fixtures",
    description: "List registered Web and Mobile UI component fixtures with optional mode/query filters.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["web", "mobile"] },
        query: { type: "string" },
        tag: { type: "string" },
      },
    },
  },
  {
    name: "screenshot_fixture",
    description: "Render a component fixture via SSR (+ Playwright PNG when available) and run layout, mobile, and theme checks.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        theme: { type: "string", enum: ["dark", "light", "both"], default: "both" },
        outDir: { type: "string" },
      },
    },
  },
];

async function tryPlaywrightPng(html, pngPath, width, height) {
  try {
    const pw = await import("playwright");
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width, height } });
      await page.setContent(html, { waitUntil: "load" });
      await page.screenshot({ path: pngPath, fullPage: true });
      return pngPath;
    } finally {
      await browser.close();
    }
  } catch {
    return null;
  }
}

export async function handleFixturesMcpMessage(msg, registry = createDefaultFixtureRegistry()) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  const { id, method, params } = msg;

  // Notifications have no id and require no response.
  if (id === undefined && typeof method === "string" && method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "@falq/component-fixtures", version: "1.0.0" },
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

    if (toolName === "list_fixtures") {
      const items = listFixtures(registry, {
        ...(args.mode === "web" || args.mode === "mobile" ? { mode: args.mode } : {}),
        ...(typeof args.query === "string" ? { query: args.query } : {}),
        ...(typeof args.tag === "string" ? { tag: args.tag } : {}),
      });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ fixtures: items }) }],
          structuredContent: { fixtures: items },
        },
      };
    }

    if (toolName === "screenshot_fixture") {
      const fixtureId = typeof args.id === "string" ? args.id.trim() : "";
      const fixture = registry.get(fixtureId);
      if (!fixture) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: `fixture not found: ${fixtureId}` }) }],
          },
        };
      }
      const theme = args.theme === "dark" || args.theme === "light" ? args.theme : "both";
      const report = runFixtureCheck(fixture, { theme });
      const outDir = typeof args.outDir === "string" && args.outDir.trim()
        ? args.outDir.trim()
        : join(tmpdir(), "falq-component-fixtures");
      mkdirSync(outDir, { recursive: true });

      const artifacts = [];
      for (const themeRes of report.themes) {
        const docHtml = wrapFixtureHtmlDocument(fixture, themeRes);
        const htmlPath = join(outDir, `${fixture.id}.${themeRes.theme}.html`);
        writeFileSync(htmlPath, docHtml, "utf8");
        const pngCandidate = join(outDir, `${fixture.id}.${themeRes.theme}.png`);
        const pngPath = await tryPlaywrightPng(
          docHtml,
          pngCandidate,
          fixture.width,
          fixture.mode === "mobile" ? 844 : 720,
        );
        artifacts.push({
          theme: themeRes.theme,
          passed: themeRes.passed,
          htmlPath,
          pngPath,
          mobileAudit: themeRes.mobileAudit ?? null,
        });
      }

      const payload = {
        ok: report.passed,
        id: report.id,
        mode: report.mode,
        width: report.width,
        durationMs: report.durationMs,
        panelReport: report.panelReport ?? null,
        artifacts,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: !report.passed,
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown tool: ${String(toolName)}` },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}

export function startStdioMcpServer(registry = createDefaultFixtureRegistry()) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const reply = await handleFixturesMcpMessage(parsed, registry);
    if (reply !== null) {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
}

if (import.meta.main) {
  startStdioMcpServer();
}
