import React from "react";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { Button, Label, View } from "@falq/mobile-preview-shim";
import {
  defineFixture,
  FixtureRegistry,
  listFixtures,
  runFixtureCheck,
} from "./index.ts";
import { createDefaultFixtureRegistry } from "./builtin-fixtures.ts";
import { handleFixturesMcpMessage } from "./fixtures-mcp-server.mjs";

describe("@falq/component-fixtures", () => {
  it("defines fixtures with sensible defaults and filters by mode, query, and tag", () => {
    const webFx = defineFixture({
      title: "Diff Review Card",
      tags: ["review", "web"],
      render: ({ theme }) => React.createElement("div", { "data-theme": theme }, "Diff"),
    });
    const mobileFx = defineFixture({
      id: "mobile-composer",
      title: "Mobile Composer",
      mode: "mobile",
      theme: "dark",
      tags: ["composer", "mobile"],
      render: () => React.createElement(View, null, React.createElement(Label, null, "Compose")),
    });

    expect(webFx.id).toBe("diff-review-card");
    expect(webFx.mode).toBe("web");
    expect(webFx.width).toBe(1024);
    expect(webFx.theme).toBe("both");

    expect(mobileFx.width).toBe(390);

    const registry = new FixtureRegistry([webFx, mobileFx]);
    expect(listFixtures(registry, { mode: "mobile" }).map((f) => f.id)).toEqual(["mobile-composer"]);
    expect(listFixtures(registry, { query: "diff" }).map((f) => f.id)).toEqual(["diff-review-card"]);
    expect(listFixtures(registry, { tag: "composer" }).map((f) => f.id)).toEqual(["mobile-composer"]);
  });

  it("renders Web SSR fixtures across both themes and validates declarative panels", () => {
    const validWeb = defineFixture({
      id: "web-valid-panel",
      mode: "web",
      theme: "both",
      panel: {
        placement: "panel",
        body: {
          type: "card",
          title: "Metrics",
          children: [{ type: "stat", label: "Latency", value: "12ms" }],
        },
      },
      render: ({ theme }) =>
        React.createElement("article", { "data-theme": theme }, "Metrics: 12ms"),
    });

    const result = runFixtureCheck(validWeb);
    expect(result.passed).toBe(true);
    expect(result.panelReport?.ok).toBe(true);
    expect(result.themes).toHaveLength(2);
    expect(result.themes[0]?.html).toContain("Metrics: 12ms");
    expect(result.themes[0]?.theme).toBe("dark");
    expect(result.themes[1]?.theme).toBe("light");

    const invalidPanel = defineFixture({
      id: "web-invalid-panel",
      mode: "web",
      theme: "dark",
      panel: {
        placement: "panel",
        body: {
          // Intentionally invalid component kind to verify panel validator integration.
          type: "nonexistent_widget" as never,
        },
      },
      render: () => React.createElement("div", null, "Fallback"),
    });

    const invalidResult = runFixtureCheck(invalidPanel);
    expect(invalidResult.passed).toBe(false);
    expect(invalidResult.panelReport?.ok).toBe(false);
  });

  it("runs mobile layout audit catching >390dp overflow and <44dp touch targets", () => {
    const goodMobile = defineFixture({
      id: "mobile-good",
      mode: "mobile",
      width: 390,
      theme: "dark",
      render: () =>
        React.createElement(
          View,
          { layout: { padding: 16, gap: 12 } },
          React.createElement(Label, null, "Mobile OK"),
          React.createElement(Button, { label: "Continue", tone: "primary", onPress: () => {} }),
        ),
    });
    const goodCheck = runFixtureCheck(goodMobile);
    expect(goodCheck.passed).toBe(true);
    expect(goodCheck.themes[0]?.mobileAudit?.passed).toBe(true);

    const badMobile = defineFixture({
      id: "mobile-bad",
      mode: "mobile",
      width: 390,
      theme: "dark",
      render: () =>
        React.createElement(
          View,
          { layout: { padding: 16, gap: 8 } },
          React.createElement(View, {
            testID: "wide-box",
            layout: { width: 460, height: 48 },
          }),
          React.createElement(Button, {
            testID: "tiny-btn",
            label: "X",
            layout: { width: 28, height: 28 },
            onPress: () => {},
          }),
        ),
    });

    const badCheck = runFixtureCheck(badMobile);
    expect(badCheck.passed).toBe(false);
    const audit = badCheck.themes[0]?.mobileAudit;
    expect(audit?.passed).toBe(false);
    expect(audit?.overflows.some((o) => o.id === "wide-box" && o.rightEdge > 390)).toBe(true);
    expect(audit?.smallTouchTargets.some((t) => t.id === "tiny-btn" && t.height < 44)).toBe(true);
  });

  it("serves MCP JSON-RPC tools/list and tools/call for list_fixtures and screenshot_fixture", async () => {
    const registry = createDefaultFixtureRegistry();

    const listResp = await handleFixturesMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      registry,
    );
    expect(listResp?.error).toBeUndefined();
    const tools = (listResp?.result?.["tools"] as Array<{ name: string }> | undefined) ?? [];
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toEqual(["list_fixtures", "screenshot_fixture"]);

    const callListResp = await handleFixturesMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_fixtures", arguments: { mode: "mobile" } },
      },
      registry,
    );
    const listContent = callListResp?.result?.["structuredContent"] as { fixtures: Array<{ id: string }> } | undefined;
    expect(listContent?.fixtures).toHaveLength(1);
    expect(listContent?.fixtures[0]?.id).toBe("mobile-action-sheet");

    const callShotResp = await handleFixturesMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "screenshot_fixture",
          arguments: { id: "mobile-action-sheet", theme: "dark" },
        },
      },
      registry,
    );
    const shot = callShotResp?.result?.["structuredContent"] as {
      ok: boolean;
      artifacts: Array<{ htmlPath: string; mobileAudit?: { passed: boolean } }>;
    } | undefined;
    expect(shot?.ok).toBe(true);
    expect(shot?.artifacts).toHaveLength(1);
    expect(existsSync(shot?.artifacts[0]?.htmlPath ?? "")).toBe(true);
    expect(shot?.artifacts[0]?.mobileAudit?.passed).toBe(true);
  });
});
