import { describe, expect, it } from "@effect/vitest";
import { ServerConfig } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

import { projectRow, threadRow } from "./falqTestServer.ts";
import { sessionCapabilitiesFor } from "./thread.ts";
import {
  FALQ_REASONING_OPTION,
  falqConfigOverrides,
  falqDescriptor,
  falqEnvironmentId,
  falqModelFields,
  falqProjectShell,
  falqServerConfig,
  falqThreadShell,
  falqUserMessageId,
  findFalqProject,
  matchFalqModelSlug,
  stripFalqModelHarnessPrefix,
  toFalqModes,
} from "./mapping.ts";
import { falqFilePatch, readFalqPatch, revertFalqPatch } from "./patch.ts";
import { parseFalqBootstrap, parseFalqProject, parseFalqThread, threadIdOfTurn } from "./wire.ts";

const thread = (id: string, fields: object = {}) =>
  parseFalqThread(threadRow(id, fields));
const project = (id: string, fields: object = {}) =>
  parseFalqProject(projectRow(id, fields));

describe("Falq bootstrap mapping", () => {
  const bootstrap = parseFalqBootstrap({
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
      {
        id: "claude/opus",
        provider: "claude",
        display_name: "Opus",
        owned_by: "claude",
        reasoning_efforts: ["low", "xhigh"],
      },
    ],
    commands: [
      { id: "skill:review", description: "Reviews a change", owner: "" },
      { id: "deploy", description: "Ships it", owner: "plugin" },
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
    expect(
      falqEnvironmentId(
        "https://4243.130.210.104.105.sslip.io/",
        "e3b433b4-d797-4c19-9a21-0123456789ab",
      ),
    ).toBe("e3b433b4-d797-4c19-9a21-0123456789ab");
    expect(
      falqDescriptor("https://4243.130.210.104.105.sslip.io/", {
        status: "ok",
        engine: "blood",
        version: "2.0.0",
        environment_id: "e3b433b4-d797-4c19-9a21-0123456789ab",
      }).environmentId,
    ).toBe("e3b433b4-d797-4c19-9a21-0123456789ab");
    expect(config.environment).toMatchObject({ label: "127.0.0.1", serverVersion: "2.0.0" });
    expect(Schema.encodeUnknownExit(ServerConfig)(config)._tag).toBe("Success");
  });

  it("reports per-driver active steering capabilities accurately", () => {
    for (const driver of ["adk", "pi", "antigravity", "opencode", "codex"]) {
      const caps = sessionCapabilitiesFor(ProviderDriverKind.make(driver));
      expect(caps.turns.supportsActiveSteering, driver).toBe(true);
      expect(caps.turns.supportsQueuedMessages, driver).toBe(true);
    }
    const claudeCaps = sessionCapabilitiesFor(ProviderDriverKind.make("claudeAgent"));
    expect(claudeCaps.turns.supportsActiveSteering).toBe(false);
    expect(claudeCaps.turns.supportsQueuedMessages).toBe(true);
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

  it("offers Falq's commands to its own agent, apart from the skills", () => {
    expect(
      config.providers.map(({ slashCommands }) => slashCommands.map(({ name }) => name)),
    ).toEqual([["compact", "deploy", "goal"], ["goal"], ["goal"]]);
    expect(config.providers[0]?.slashCommands[1]).toEqual({
      name: "deploy",
      description: "Ships it",
    });
  });

  it("maps harness_commands into antigravity and other harnesses and preserves real skill paths", () => {
    const withAcp = falqServerConfig({
      descriptor: falqDescriptor("http://falq.test", { status: "ok", engine: "blood", version: "1" }),
      cwd: "/repo",
      bootstrap: {
        ...bootstrap,
        harnesses: [
          ...bootstrap.harnesses,
          { id: "antigravity", driver: "acp", binary: "agy", installed: true, path: "/bin/agy" },
        ],
        commands: [
          {
            id: "skill:review",
            description: "Reviews a change",
            owner: "",
            path: "/repo/.agents/skills/review/SKILL.md",
            scope: "project",
          },
          { id: "deploy", description: "Ships it", owner: "" },
        ],
        harness_commands: {
          antigravity: [
            { name: "/goal", description: "Run an autonomous goal", input_hint: "goal text" },
            { name: "plan", description: "Plan before coding" },
          ],
          claude: [{ name: "/review", description: "Review PR" }],
        },
      },
    });
    const agy = withAcp.providers.find((provider) => provider.instanceId === "antigravity");
    const claude = withAcp.providers.find((provider) => provider.instanceId === "claude");
    expect(agy?.slashCommands).toEqual([
      { name: "goal", description: "Run an autonomous goal", input: { hint: "goal text" } },
      { name: "plan", description: "Plan before coding" },
    ]);
    expect(claude?.slashCommands).toEqual([
      { name: "review", description: "Review PR" },
      {
        name: "goal",
        description: "Pursue a long-running goal autonomously",
        input: { hint: "objective, pause, resume, or clear" },
      },
    ]);
    expect(agy?.skills).toEqual([
      {
        name: "review",
        path: "/repo/.agents/skills/review/SKILL.md",
        scope: "project",
        enabled: true,
        description: "Reviews a change",
      },
    ]);
  });

  it("offers the reasoning efforts a model takes, and forwards the one chosen", () => {
    const model = (slug: string) =>
      config.providers.flatMap(({ models }) => models).find((found) => found.slug === slug);
    expect(model("openai/gpt")?.capabilities).toBeNull();
    expect(model("claude/opus")?.capabilities?.optionDescriptors).toMatchObject([
      {
        id: FALQ_REASONING_OPTION,
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "xhigh", label: "Extra high" },
        ],
      },
    ]);
    const selection = { instanceId: ProviderInstanceId.make("claude"), model: "claude/opus" };
    expect(falqConfigOverrides(selection)).toBeUndefined();
    expect(
      falqConfigOverrides({
        ...selection,
        options: [
          { id: FALQ_REASONING_OPTION, value: "xhigh" },
          { id: "fast", value: true },
        ],
      }),
    ).toEqual({ [FALQ_REASONING_OPTION]: "xhigh", fast: "true" });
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
    expect(
      falqProjectShell(project("p", { default_harness: "claude" })).defaultModelSelection,
    ).toEqual({ instanceId: "claude", model: "default" });
  });

  it("maps the scratch project to No project with the dashed square icon", () => {
    expect(
      falqProjectShell(project("scratch", { name: "Scratch", cwd: "/home/me/.falq/scratch" })),
    ).toMatchObject({
      title: "No project",
      hasCustomTitle: false,
      projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
    });
    expect(
      falqProjectShell(
        project("p-scratch", { name: "Scratch", cwd: "/home/me/.falq/scratch/" }),
        {},
        null,
        "/home/me/.falq/scratch",
      ),
    ).toMatchObject({
      title: "No project",
      hasCustomTitle: false,
      projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
    });
    expect(
      falqProjectShell(
        project("scratch", { name: "My Sandbox", cwd: "/home/me/.falq/scratch" }),
        { projectIcon: { kind: "emoji", emoji: "🧪" } },
      ),
    ).toMatchObject({
      title: "My Sandbox",
      hasCustomTitle: true,
      projectIcon: { kind: "emoji", emoji: "🧪" },
    });
  });

  it("finds a thread's project by its folder", () => {
    const outer = project("outer", { cwd: "/repo" });
    const inner = project("inner", { cwd: "/repo/web" });
    const find = (cwd: string) => {
      const found = findFalqProject([outer, inner], cwd);
      return found === null ? null : [found.project.id, found.path];
    };
    expect(find("/repo")).toEqual(["outer", ""]);
    expect(find("/repo/web/src")).toEqual(["inner", "src"]);
    // A worktree has files of its own, so it is no path of the project.
    expect(find("/repo.worktrees/feat")).toEqual(["outer", null]);
    expect(find("/repo/.falq/worktrees/task")).toEqual(["outer", null]);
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

  it("tells a fork, a side chat and a subagent from a thread of its own", () => {
    const shell = (relationship: string, is_side_chat: boolean) =>
      falqThreadShell(thread("c"), project("p1"), undefined, undefined, {
        thread_id: "c",
        parent_thread_id: "t1",
        root_thread_id: "t0",
        relationship,
        is_side_chat,
        forked_from_turn_id: relationship === "fork" ? "turn:t1:m1" : "",
        worktree_path: "",
        worktree_branch: "",
      });
    expect(shell("fork", true)).toMatchObject({
      lineage: {
        rootThreadId: "t0",
        parentThreadId: "t1",
        relationshipToParent: "fork",
        sideChat: true,
      },
      forkedFrom: { type: "run", threadId: "t1", runId: "turn:t1:m1" },
    });
    expect(shell("subagent", false)).toMatchObject({
      lineage: { relationshipToParent: "subagent" },
      forkedFrom: null,
    });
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

describe("one file of a patch", () => {
  const before = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ""].join("\n");
  const after = ["0", "1", "2", "3", "4", "5", "6", "7", "nine", ""].join("\n");
  const file = `diff --git a/a b/a
--- a/a
+++ b/a
@@ -1,2 +1,3 @@
+0
 1
 2
@@ -7,3 +8,2 @@
 7
-8
-9
+nine
`;
  const other = "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+y\n";

  it("is cut out by its path", () => {
    expect(falqFilePatch(file + other, new Set(["a"]))).toBe(file);
    expect(falqFilePatch(file + other, new Set(["none"]))).toBe("");
  });

  it("is taken back to give what the file held before", () => {
    expect(revertFalqPatch(file, after)).toBe(before);
    const emptied = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +0,0 @@\n-x\n-y\n";
    expect(revertFalqPatch(emptied, "")).toBe("x\ny\n");
  });
});

describe("universal model slug, default effort, and capability inheritance", () => {
  it("normalizes <harness>/<raw> and <raw> slugs across all providers", () => {
    const cases = [
      ["claude/claude-sonnet-4-6", "claude-sonnet-4-6"],
      ["codex/gpt-5.4", "gpt-5.4"],
      ["antigravity/gemini-neon", "gemini-neon"],
      ["opencode/o3", "o3"],
      ["pi/claude-opus", "claude-opus"],
    ] as const;

    for (const [prefixed, raw] of cases) {
      expect(stripFalqModelHarnessPrefix(prefixed)).toBe(raw);
      expect(matchFalqModelSlug(prefixed, [raw])).toBe(raw);
      expect(matchFalqModelSlug(raw, [prefixed])).toBe(prefixed);
    }
  });

  it("marks isDefault on wire current/default effort, else medium, else middle/first, and inherits capabilities on default model", () => {
    const multiProviderBootstrap = parseFalqBootstrap({
      epoch: "e",
      sequence: 1,
      server_time_ms: 1_000,
      harnesses: [
        { id: "claude", driver: "acp", binary: "claude", installed: true, path: "/bin/claude" },
        { id: "codex", driver: "acp", binary: "codex", installed: true, path: "/bin/codex" },
        { id: "antigravity", driver: "acp", binary: "agy", installed: true, path: "/bin/agy" },
        { id: "opencode", driver: "acp", binary: "opencode", installed: true, path: "/bin/opencode" },
        { id: "pi", driver: "acp", binary: "pi", installed: true, path: "/bin/pi" },
      ],
      models: [
        {
          id: "claude/claude-sonnet-4-6",
          provider: "claude",
          display_name: "Claude Sonnet 4.6",
          owned_by: "claude",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          id: "codex/gpt-5.4",
          provider: "codex",
          display_name: "GPT-5.4",
          owned_by: "codex",
          reasoning_efforts: ["low", "high", "xhigh"],
          default_effort: "high",
        },
        {
          id: "antigravity/gemini-neon",
          provider: "antigravity",
          display_name: "Gemini Neon",
          owned_by: "antigravity",
          reasoning_efforts: ["low", "medium", "high"],
          default_effort: "medium",
          current_effort: "high",
        },
        {
          id: "opencode/o3",
          provider: "opencode",
          display_name: "o3",
          owned_by: "opencode",
          reasoning_efforts: ["low", "xhigh"],
        },
        {
          id: "pi/sonnet",
          provider: "pi",
          display_name: "Sonnet",
          owned_by: "pi",
          reasoning_efforts: ["minimal", "low", "high", "xhigh"],
        },
      ],
      commands: [],
    });

    const multiConfig = falqServerConfig({
      descriptor: falqDescriptor("http://127.0.0.1:8787/", {
        status: "ok",
        engine: "blood",
        version: "2.0.0",
      }),
      bootstrap: multiProviderBootstrap,
      cwd: "/repo",
    });

    const defaultOptionId = (providerId: string, modelSlug: string) => {
      const provider = multiConfig.providers.find((p) => p.instanceId === providerId);
      const model = provider?.models.find((m) => m.slug === modelSlug);
      const descriptor = model?.capabilities?.optionDescriptors?.find(
        (d) => d.id === FALQ_REASONING_OPTION && d.type === "select",
      );
      if (!descriptor || descriptor.type !== "select") return undefined;
      return descriptor.options.find((o) => o.isDefault)?.id;
    };

    expect(defaultOptionId("claude", "claude/claude-sonnet-4-6")).toBe("medium");
    expect(defaultOptionId("codex", "codex/gpt-5.4")).toBe("high");
    expect(defaultOptionId("antigravity", "antigravity/gemini-neon")).toBe("high");
    expect(defaultOptionId("opencode", "opencode/o3")).toBe("low");
    expect(defaultOptionId("pi", "pi/sonnet")).toBe("low");

    // "default" model inherits capabilities from the provider's first real capable model.
    expect(defaultOptionId("claude", "default")).toBe("medium");
    expect(defaultOptionId("codex", "default")).toBe("high");
    expect(defaultOptionId("antigravity", "default")).toBe("high");
    expect(defaultOptionId("opencode", "default")).toBe("low");
    expect(defaultOptionId("pi", "default")).toBe("low");
  });

  it("round-trips universal model_options_json across reload for any provider", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "antigravity/gemini-helium",
      options: [
        { id: FALQ_REASONING_OPTION, value: "low" },
        { id: "fast", value: true },
      ],
    };
    const fields = falqModelFields(selection);
    expect(fields).toEqual({
      harness: "antigravity",
      model: "antigravity/gemini-helium",
      model_options_json: JSON.stringify({ fast: true, [FALQ_REASONING_OPTION]: "low" }),
    });
    const parsedRow = parseFalqThread(threadRow("t-opt", fields));
    expect(parsedRow.model_options_json).toBe(fields.model_options_json);
    const hydrated = falqThreadShell(parsedRow, project("p1"), undefined, undefined);
    expect(hydrated.modelSelection).toEqual({
      instanceId: "antigravity",
      model: "antigravity/gemini-helium",
      options: [
        { id: "fast", value: true },
        { id: FALQ_REASONING_OPTION, value: "low" },
      ],
    });
  });
});
