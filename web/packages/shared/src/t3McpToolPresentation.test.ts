import { describe, expect, it } from "vite-plus/test";

import { resolveT3McpSummaryAction, resolveT3McpToolId } from "./t3McpToolPresentation.ts";

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

describe("resolveT3McpToolId", () => {
  it("resolves falq-orchestrator, ACP MCP Tool display titles, and bare html_render tool names", () => {
    expect(resolveT3McpToolId("mcp__falq-orchestrator__html_render")).toBe("html_render");
    expect(resolveT3McpToolId("mcp__falq_orchestrator__html_render")).toBe("html_render");
    expect(resolveT3McpToolId("mcp__falq__html_render")).toBe("html_render");
    expect(resolveT3McpToolId("falq-orchestrator:html_render")).toBe("html_render");
    expect(resolveT3McpToolId("MCP Tool html_render")).toBe("html_render");
    expect(resolveT3McpToolId("MCP Tool ask_user")).toBeNull();
    expect(resolveT3McpToolId("MCP Tool delegate_task")).toBe("delegate_task");
    expect(resolveT3McpToolId("html_render")).toBe("html_render");
  });
});
