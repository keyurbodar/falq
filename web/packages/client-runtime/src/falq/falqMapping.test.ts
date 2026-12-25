import { describe, expect, it } from "@effect/vitest";
import { ServerConfig } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { projectRow, threadRow } from "./falqTestServer.ts";
import {
  falqDescriptor,
  falqEnvironmentId,
  falqProjectShell,
  falqServerConfig,
  falqThreadShell,
  falqUserMessageId,
  findFalqProject,
  toFalqModes,
} from "./mapping.ts";
import { readFalqPatch } from "./patch.ts";
import { FalqBootstrap, FalqProject, FalqThread, threadIdOfTurn } from "./wire.ts";

const thread = (id: string, fields: object = {}) =>
  Schema.decodeUnknownSync(FalqThread)(threadRow(id, fields));
const project = (id: string, fields: object = {}) =>
  Schema.decodeUnknownSync(FalqProject)(projectRow(id, fields));

describe("Falq bootstrap mapping", () => {
  const bootstrap = Schema.decodeUnknownSync(FalqBootstrap)({
    epoch: "e",
    sequence: 7,
    server_time_ms: 5_000,
    harnesses: [
      { id: "adk", driver: "builtin", binary: "", installed: true, path: "" },
      { id: "claude", driver: "acp", binary: "claude", installed: true, path: "/bin/claude" },
      { id: "codex", driver: "acp", binary: "codex", installed: false, path: "" },
    ],
    models: [
      { id: "openai/gpt", provider: "openai", display_name: "GPT", owned_by: "openai" },
      { id: "claude/opus", provider: "claude", display_name: "Opus", owned_by: "claude" },
    ],
    commands: [
      { id: "skill:review", description: "Reviews a change", owner: "" },
      { id: "help", description: "", owner: "" },
    ],
  });
  const config = falqServerConfig({
    descriptor: falqDescriptor("http://127.0.0.1:8787/", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
    }),
    bootstrap,
    cwd: "/repo",
  });

  it("fills in the fields an older or newer server leaves out", () => {
    expect(bootstrap).toMatchObject({ projects: [], threads: [], machines: [] });
  });

  it("makes an environment the app can name and store", () => {
    expect(falqEnvironmentId("http://127.0.0.1:8787/")).toBe("falq-127-0-0-1-8787");
    expect(falqEnvironmentId("https://Falq.Example/")).toBe("falq-falq-example");
    expect(config.environment).toMatchObject({ label: "Falq", serverVersion: "2.0.0" });
    expect(Schema.encodeUnknownExit(ServerConfig)(config)._tag).toBe("Success");
  });

  it("makes each harness a provider with its own models and the shared skills", () => {
    expect(
      config.providers.map(({ instanceId, driver, displayName, status, models }) => [
        instanceId,
        driver,
        displayName,
        status,
        models.map(({ slug }) => slug),
      ]),
    ).toEqual([
      ["adk", "adk", "Falq", "ready", ["default", "openai/gpt"]],
      ["claude", "claudeAgent", "Claude Code", "ready", ["default", "claude/opus"]],
      ["codex", "codex", "Codex", "disabled", ["default"]],
    ]);
    expect(config.providers[0]?.skills).toEqual([
      { name: "review", path: "skill:review", enabled: true, description: "Reviews a change" },
    ]);
  });

  it("lets the app offer every installed harness, and no other", () => {
    const enabled = config.providers.filter((provider) =>
      resolveReportedProviderEnabled(config.settings, null, provider),
    );
    expect(enabled.map(({ instanceId }) => instanceId)).toEqual(["adk", "claude"]);
  });

  it("names a project after its folder when it has no name", () => {
    expect(falqProjectShell(project("p", { name: "", cwd: "/home/me/app" }))).toMatchObject({
      title: "app",
      hasCustomTitle: false,
      workspaceRoot: "/home/me/app",
      defaultModelSelection: null,
    });
    expect(
      falqProjectShell(project("p", { default_model: "openai/gpt" })).defaultModelSelection,
    ).toEqual({ instanceId: "adk", model: "openai/gpt" });
  });

  it("finds a thread's project by its folder", () => {
    const outer = project("outer", { cwd: "/repo" });
    const inner = project("inner", { cwd: "/repo/web" });
    const find = (cwd: string) => findFalqProject([outer, inner], cwd)?.project.id ?? null;
    expect(find("/repo")).toBe("outer");
    expect(find("/repo/web/src")).toBe("inner");
    expect(find("/repo.worktrees/feat")).toBe("outer");
    expect(find("/repository")).toBeNull();
  });

  it("maps a thread's row, and what runs in it, to the sidebar's shape", () => {
    const idle = falqThreadShell(thread("t1"), project("p1"), undefined, undefined);
    expect(idle).toMatchObject({ id: "t1", projectId: "p1", status: "idle", worktreePath: null });

    const waiting = falqThreadShell(
      thread("t1", {
        cwd: "/repo.worktrees/x",
        harness: "claude",
        model: "claude/opus",
        interaction_mode: "plan",
        tags_json: '["a"]',
        pinned: true,
      }),
      project("p1"),
      {
        turnId: "turn:t1:m",
        status: "waiting",
        requestedAtMs: 3_000,
        completedAtMs: null,
        error: null,
        request: { callId: "c1", kind: "command", atMs: 3_500 },
      },
      undefined,
    );
    expect(waiting).toMatchObject({
      status: "waiting",
      activeRunId: "turn:t1:m",
      worktreePath: "/repo.worktrees/x",
      modelSelection: { instanceId: "claude", model: "claude/opus" },
      interactionMode: "plan",
      tags: ["a"],
      pendingRuntimeRequest: { id: "c1", kind: "command" },
    });
    expect(Schema.encodeUnknownExit(OrchestrationV2ThreadShell)(waiting)._tag).toBe("Success");
  });

  it("asks for approval through the interaction mode Falq's agent reads", () => {
    expect(toFalqModes("default", "approval-required")).toEqual({
      interaction_mode: "approval-required",
      runtime_mode: "approval-required",
    });
    expect(toFalqModes("plan", "full-access")).toEqual({
      interaction_mode: "plan",
      runtime_mode: "full-access",
    });
  });
});

describe("Falq turn ids", () => {
  it("find their thread when the operation has colons of its own", () => {
    const known = (id: string) => id === "t1" || id === "sub:t1";
    expect(threadIdOfTurn("turn:t1:m1", known)).toBe("t1");
    expect(threadIdOfTurn("turn:t1:steer:10:10", known)).toBe("t1");
    expect(threadIdOfTurn("turn:sub:t1:m1", known)).toBe("sub:t1");
    expect(threadIdOfTurn("turn:other:m1", known)).toBeNull();
    expect(threadIdOfTurn("t1:m1", known)).toBeNull();
  });

  it("give each turn's message an id of its own", () => {
    expect(falqUserMessageId("t1", "turn:t1:m1")).toBe("m1");
    expect(falqUserMessageId("t1", "turn:t1:steer:10:10")).toBe("steer:10:10");
    expect(falqUserMessageId("", "turn:t1:m1")).toBe("turn:t1:m1");
  });
});

describe("readFalqPatch", () => {
  it("counts each file's lines and reads renames, new files and odd names", () => {
    const patch = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,3 @@
 same
--- not a header
+++ not one either
+new
diff --git a/old name b/new name
similarity index 100%
rename from old name
rename to new name
diff --git a/made b/made
new file mode 100644
--- /dev/null
+++ b/made
@@ -0,0 +1 @@
+one
`;
    expect(readFalqPatch(patch)).toEqual([
      { path: "a.txt", previousPath: null, change: "modified", additions: 2, deletions: 1 },
      { path: "new name", previousPath: "old name", change: "renamed", additions: 0, deletions: 0 },
      { path: "made", previousPath: null, change: "added", additions: 1, deletions: 0 },
    ]);
  });
});
