import { describe, expect, it } from "@effect/vitest";
import { CommandId, MessageId, ThreadId } from "@falq/contracts/baseSchemas";
import {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@falq/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@falq/contracts/providerInstance";
import { ServerConfig } from "@falq/contracts/server";
import { sentMessageFromToolItem } from "@falq/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "../state/contextWindow.ts";
import {
  deriveReportedModelSelection,
  deriveThreadRuntime,
  presentPendingBackgroundWork,
  providerGoalControls,
} from "../state/threadExecution.ts";
import { workEntriesViewedImages } from "../work-log/presentation.ts";
import { extractToolActivityPresentation } from "../work-log/toolPresentation.ts";
import { makeFalqClient } from "./client.ts";
import { dispatchFalqCommand } from "./commands.ts";
import { FalqTestServer, projectRow, threadRow } from "./falqTestServer.ts";
import {
  falqDescriptor,
  falqGoalFromJson,
  falqGoalToContract,
  falqServerConfig,
  falqSlashCommands,
} from "./mapping.ts";
import { FalqStore } from "./store.ts";
import {
  decodeFalqEvent,
  parseFalqBootstrap,
  parseFalqGoal,
  parseFalqThread,
  tryDecode,
} from "./wire.ts";

const DESCRIPTOR = falqDescriptor("http://127.0.0.1:8787/", {
  status: "ok",
  engine: "blood",
  version: "2.0.0",
});

function makeStore(nowMs = 10_000) {
  let clock = nowMs;
  const store = new FalqStore(DESCRIPTOR, () => clock);
  store.applyBootstrap(
    parseFalqBootstrap({
      epoch: "e1",
      sequence: 1,
      server_time_ms: nowMs,
      projects: [projectRow("p1", { cwd: "/repo" })],
      threads: [
        threadRow("t1", {
          cwd: "/repo",
          harness: "antigravity",
          model: "antigravity/gemini-neon",
          updated_at: nowMs,
        }),
      ],
      harnesses: [
        { id: "adk", driver: "builtin", binary: "", installed: true, path: "" },
        { id: "antigravity", driver: "acp", binary: "agy", installed: true, path: "/bin/agy" },
        { id: "claude", driver: "acp", binary: "claude", installed: true, path: "/bin/claude" },
      ],
      models: [
        {
          id: "antigravity/gemini-neon",
          provider: "antigravity",
          display_name: "Gemini Neon",
          owned_by: "antigravity",
          context_length: 200_000,
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      commands: [],
    }),
  );
  return {
    store,
    advance(ms: number) {
      clock += ms;
      return clock;
    },
  };
}

describe("WT-CHAT-PARITY-WEB: 100% In-Chat UI Parity", () => {
  describe("1. Goal Pursuit lifecycle, wire decoding, slash commands, and controls", () => {
    it("decodes snake_case and camelCase FalqGoal payloads and converts to OrchestrationV2ProviderGoal", () => {
      const snake = parseFalqGoal({
        objective: "Ship 100% chat parity",
        status: "active",
        tokens_used: 12_500,
        token_budget: 100_000,
        time_used_seconds: 180,
        checks: 3,
        last_check: "tests green",
        resume_on_wake: true,
      });
      expect(falqGoalToContract(snake)).toEqual({
        objective: "Ship 100% chat parity",
        status: "active",
        tokensUsed: 12_500,
        tokenBudget: 100_000,
        timeUsedSeconds: 180,
        checks: 3,
        lastCheck: "tests green",
        resumeOnWake: true,
      });

      const camel = parseFalqGoal({
        objective: "Refactor parser",
        status: "paused",
        tokensUsed: 4_000,
        tokenBudget: null,
        timeUsedSeconds: 90,
        checks: 1,
        lastCheck: "paused by user",
        resumeOnWake: false,
      });
      expect(falqGoalToContract(camel)).toEqual({
        objective: "Refactor parser",
        status: "paused",
        tokensUsed: 4_000,
        tokenBudget: null,
        timeUsedSeconds: 90,
        checks: 1,
        lastCheck: "paused by user",
      });

      expect(falqGoalFromJson(JSON.stringify(snake))).toEqual(falqGoalToContract(snake));
      expect(falqGoalFromJson("")).toBeNull();
      expect(falqGoalFromJson("not-json")).toBeNull();
      expect(falqGoalFromJson(JSON.stringify({ objective: "   ", status: "active" }))).toBeNull();
      expect(tryDecode(parseFalqGoal, { status: "active" })).toBeNull();

      const parsedThread = parseFalqThread(
        threadRow("t-goal", {
          goal_json: JSON.stringify(snake),
        }),
      );
      expect(parsedThread.goal_json).toBe(JSON.stringify(snake));
    });

    it("advertises supportsNativeGoals and universal /goal slash command without duplicating", () => {
      const { store } = makeStore();
      const config = store.config();
      expect(Schema.encodeUnknownExit(ServerConfig)(config)._tag).toBe("Success");
      for (const provider of config.providers) {
        expect((provider as Record<string, unknown>).supportsNativeGoals).toBe(true);
        expect(provider.slashCommands.some((cmd) => cmd.name === "goal")).toBe(true);
      }

      const customCommands = falqSlashCommands("antigravity", [], {
        antigravity: [{ name: "goal", description: "Custom goal desc", input_hint: "obj" }],
      });
      expect(customCommands.filter((cmd) => cmd.name === "goal")).toEqual([
        { name: "goal", description: "Custom goal desc", input: { hint: "obj" } },
      ]);
    });

    it("enables Clear and Resume controls for Antigravity and Claude when allowNativeGoalControls is true while keeping defaults intact", () => {
      const pausedGoal = { objective: "Finish migration", status: "paused" as const };
      // Upstream Falq defaults remain unchanged:
      expect(
        providerGoalControls({
          goal: pausedGoal,
          driver: ProviderDriverKind.make("antigravity"),
          busy: false,
        }),
      ).toEqual({ canClear: false, canResume: false });
      expect(
        providerGoalControls({
          goal: pausedGoal,
          driver: ProviderDriverKind.make("claudeAgent"),
          busy: false,
        }),
      ).toEqual({ canClear: true, canResume: false });

      // Falq native goal controls enable Clear & Resume across every harness including Antigravity:
      expect(
        providerGoalControls({
          goal: pausedGoal,
          driver: ProviderDriverKind.make("antigravity"),
          busy: false,
          allowNativeGoalControls: true,
        }),
      ).toEqual({ canClear: true, canResume: true });
      expect(
        providerGoalControls({
          goal: pausedGoal,
          driver: ProviderDriverKind.make("claudeAgent"),
          busy: false,
          allowNativeGoalControls: true,
        }),
      ).toEqual({ canClear: true, canResume: true });
      // Busy or already active/complete suppresses Resume while keeping Clear:
      expect(
        providerGoalControls({
          goal: { objective: "Finish migration", status: "active" },
          driver: ProviderDriverKind.make("antigravity"),
          busy: true,
          allowNativeGoalControls: true,
        }),
      ).toEqual({ canClear: true, canResume: false });
    });

    it("handles goal_updated WS events and optimistic /goal commands at 0 ms", async () => {
      const { store } = makeStore();
      const server = new FalqTestServer();
      let sendStarted = false;
      let goalSeenDuringSend: unknown = null;
      server.on("POST /api/v1/threads/t1/send", () => {
        sendStarted = true;
        // Optimistic goal must already be painted BEFORE the HTTP call even resolves!
        goalSeenDuringSend = store.threadShell(store.thread("t1")!).goal;
        return { ok: true, turn_id: "turn:t1:m1" };
      });
      const client = makeFalqClient({ httpBaseUrl: "http://falq.test", fetch: server.fetch });
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });

      const dispatch = (text: string, msgId: string) =>
        Effect.runPromise(
          dispatchFalqCommand(
            { client, store, delivered: new Set() },
            {
              commandId: CommandId.make(`cmd-${msgId}`),
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              threadId: ThreadId.make("t1"),
              messageId: MessageId.make(msgId),
              text,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            },
          ),
        );

      // 1) Optimistic /goal <objective>
      await dispatch("/goal Ship parity end to end", "m-goal-set");
      expect(sendStarted).toBe(true);
      expect(goalSeenDuringSend).toEqual({
        objective: "Ship parity end to end",
        status: "active",
      });
      expect(model.projection().providerThreads[0]?.goal).toEqual({
        objective: "Ship parity end to end",
        status: "active",
      });
      // Settle the turn so subsequent /goal commands dispatch via send
      model.apply(
        decodeFalqEvent("turn_settled", {
          thread_id: "t1",
          turn_id: "turn:t1:m-goal-set",
          phase: "done",
          text: "Goal set",
          error: "",
          completed_at: 11_000,
        })!,
      );

      // 2) Live WS goal_updated enriches metrics
      const updatedEvent = decodeFalqEvent("goal_updated", {
        thread_id: "t1",
        goal: {
          objective: "Ship parity end to end",
          status: "active",
          tokens_used: 8_400,
          token_budget: 50_000,
          checks: 2,
        },
      })!;
      store.applyEvent(updatedEvent, { epoch: "e1", offset: 2 });
      expect(store.threadShell(store.thread("t1")!).goal).toEqual({
        objective: "Ship parity end to end",
        status: "active",
        tokensUsed: 8_400,
        tokenBudget: 50_000,
        checks: 2,
      });
      expect(model.projection().providerThreads[0]?.goal).toMatchObject({
        tokensUsed: 8_400,
        tokenBudget: 50_000,
        checks: 2,
      });

      // 3) Optimistic /goal pause preserves metrics
      await dispatch("/goal pause", "m-goal-pause");
      expect(store.threadShell(store.thread("t1")!).goal).toMatchObject({
        objective: "Ship parity end to end",
        status: "paused",
        tokensUsed: 8_400,
      });
      model.apply(
        decodeFalqEvent("turn_settled", {
          thread_id: "t1",
          turn_id: "turn:t1:m-goal-pause",
          phase: "done",
          text: "Paused",
          error: "",
          completed_at: 12_000,
        })!,
      );

      // 4) Optimistic /goal resume flips back to active
      await dispatch("/goal resume", "m-goal-resume");
      expect(store.threadShell(store.thread("t1")!).goal).toMatchObject({
        status: "active",
        tokensUsed: 8_400,
      });
      model.apply(
        decodeFalqEvent("turn_settled", {
          thread_id: "t1",
          turn_id: "turn:t1:m-goal-resume",
          phase: "done",
          text: "Resumed",
          error: "",
          completed_at: 13_000,
        })!,
      );

      // 5) Optimistic /goal clear clears immediately
      await dispatch("/goal clear", "m-goal-clear");
      expect(store.threadShell(store.thread("t1")!).goal).toBeNull();
      expect(model.projection().providerThreads[0]?.goal).toBeNull();

      // 6) WS goal_updated with null clears cleanly too
      store.applyEvent(
        decodeFalqEvent("goal_updated", {
          thread_id: "t1",
          goal: { objective: "Another", status: "complete" },
        })!,
        { epoch: "e1", offset: 3 },
      );
      expect(store.threadShell(store.thread("t1")!).goal).toEqual({
        objective: "Another",
        status: "complete",
      });
      store.applyEvent(decodeFalqEvent("goal_updated", { thread_id: "t1", goal: null })!, {
        epoch: "e1",
        offset: 4,
      });
      expect(store.threadShell(store.thread("t1")!).goal).toBeNull();
    });
  });

  describe("2. Live Context Window Meter (contextUsage) & Reported Model (nativeMetadata)", () => {
    it("projects contextUsage and nativeMetadata.modelSelection onto OrchestrationV2ProviderThread", () => {
      const { store, advance } = makeStore(10_000);
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.send("turn:t1:m1", {
        messageId: "m1",
        text: "Check context",
        attachments: [],
        atMs: 10_000,
      });
      advance(1_000);
      model.apply(
        decodeFalqEvent("step_finished", {
          step: 1,
          tool_calls: 0,
          usage: { input_tokens: 45_000, output_tokens: 5_000, cache_read_tokens: 10_000 },
          cumulative: { input_tokens: 45_000, output_tokens: 5_000, cache_read_tokens: 10_000 },
        })!,
      );

      const projection = model.projection();
      const providerThread = projection.providerThreads[0]!;
      expect(providerThread.contextUsage).toEqual({
        usedTokens: 50_000,
        maxTokens: 200_000,
        inputTokens: 45_000,
        outputTokens: 5_000,
        cachedInputTokens: 10_000,
      });
      expect(providerThread.nativeMetadata).toEqual({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "antigravity/gemini-neon",
        },
      });
      expect(deriveReportedModelSelection(projection)).toEqual({
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "antigravity/gemini-neon",
      });

      const liveUsage = latestProviderTurnTokenUsage(
        projection.providerTurns,
        projection,
        providerThread,
      );
      const snapshot = deriveLatestContextWindowSnapshot(
        projection.visibleTurnItems,
        liveUsage,
        providerThread,
      );
      expect(snapshot).toMatchObject({
        usedTokens: 50_000,
        maxTokens: 200_000,
        remainingTokens: 150_000,
        usedPercentage: 25,
      });
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection)._tag).toBe(
        "Success",
      );
    });
  });

  describe("3. Inline sent-message card (send_to_user)", () => {
    it("projects send_to_user, mcp__falq__send_to_user, and falq:send_to_user for sentMessageFromToolItem", () => {
      const { store } = makeStore();
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.send("turn:t1:m1", {
        messageId: "m1",
        text: "Notify me",
        attachments: [],
        atMs: 10_000,
      });

      // Variant A: bare tool name with {"ok":true,"sentMessage":"..."}
      model.apply(
        decodeFalqEvent("tool_started", {
          call_id: "c1",
          name: "send_to_user",
          args_json: JSON.stringify({ text: "Build succeeded!" }),
        })!,
      );
      model.apply(
        decodeFalqEvent("tool_finished", {
          call_id: "c1",
          name: "send_to_user",
          output: JSON.stringify({ ok: true, sentMessage: "Build succeeded!" }),
          blocked: false,
        })!,
      );

      // Variant B: mcp__falq__send_to_user with args fallback when output only has {"ok":true}
      model.apply(
        decodeFalqEvent("tool_started", {
          call_id: "c2",
          name: "mcp__falq__send_to_user",
          args_json: JSON.stringify({ text: "Deploying now" }),
        })!,
      );
      model.apply(
        decodeFalqEvent("tool_finished", {
          call_id: "c2",
          name: "mcp__falq__send_to_user",
          output: JSON.stringify({ ok: true }),
          blocked: false,
        })!,
      );

      // Variant C: falq:send_to_user with snake_case sent_message
      model.apply(
        decodeFalqEvent("tool_started", {
          call_id: "c3",
          name: "falq:send_to_user",
          args_json: JSON.stringify({}),
        })!,
      );
      model.apply(
        decodeFalqEvent("tool_finished", {
          call_id: "c3",
          name: "falq:send_to_user",
          output: JSON.stringify({ ok: true, sent_message: "All green" }),
          blocked: false,
        })!,
      );

      // Variant D: blocked/failed send_to_user does NOT produce a sent-message card
      model.apply(
        decodeFalqEvent("tool_started", {
          call_id: "c4",
          name: "send_to_user",
          args_json: JSON.stringify({ text: "Should not send" }),
        })!,
      );
      model.apply(
        decodeFalqEvent("tool_finished", {
          call_id: "c4",
          name: "send_to_user",
          output: JSON.stringify({ ok: false, error: "blocked" }),
          blocked: true,
        })!,
      );

      const projection = model.projection();
      const dynamicItems = projection.turnItems.filter((item) => item.type === "dynamic_tool");
      expect(dynamicItems).toHaveLength(4);
      expect(sentMessageFromToolItem(dynamicItems[0]!)).toBe("Build succeeded!");
      expect(sentMessageFromToolItem(dynamicItems[1]!)).toBe("Deploying now");
      expect(sentMessageFromToolItem(dynamicItems[2]!)).toBe("All green");
      expect(dynamicItems[3]!.status).toBe("failed");
      expect(sentMessageFromToolItem(dynamicItems[3]!)).toBeUndefined();
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection)._tag).toBe(
        "Success",
      );
    });
  });

  describe("4. Inline viewed-images gallery strip", () => {
    it("populates viewedImagePath for read/view image tool calls across extensions and feeds workEntriesViewedImages", () => {
      const { store } = makeStore();
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.send("turn:t1:m1", {
        messageId: "m1",
        text: "Inspect screenshots",
        attachments: [],
        atMs: 10_000,
      });

      const cases = [
        { id: "i1", name: "read_file", args: { path: "/repo/shot.png" } },
        { id: "i2", name: "view_file", args: { file_path: "/repo/photo.jpg" } },
        { id: "i3", name: "Read", args: { filePath: "/repo/icon.svg" } },
        { id: "i4", name: "read", args: { path: "/repo/anim.webp" } },
        { id: "i5", name: "read_file", args: { path: "/repo/src/index.ts" } },
      ] as const;

      for (const c of cases) {
        model.apply(
          decodeFalqEvent("tool_started", {
            call_id: c.id,
            name: c.name,
            args_json: JSON.stringify(c.args),
          })!,
        );
        model.apply(
          decodeFalqEvent("tool_finished", {
            call_id: c.id,
            name: c.name,
            output: "ok",
            blocked: false,
          })!,
        );
      }

      const projection = model.projection();
      const dynamicItems = projection.turnItems.filter((item) => item.type === "dynamic_tool");
      expect(dynamicItems.map((item) => item.viewedImagePath ?? null)).toEqual([
        "/repo/shot.png",
        "/repo/photo.jpg",
        "/repo/icon.svg",
        "/repo/anim.webp",
        null,
      ]);

      const entries = dynamicItems.map((item) => ({
        id: item.id,
        createdAt: "2026-12-27T00:00:00.000Z",
        label: item.toolName ?? "read",
        tone: "tool" as const,
        itemType: item.type,
        toolLifecycleStatus: "completed" as const,
        structuredPayload: item,
        ...extractToolActivityPresentation(item),
      }));
      expect(workEntriesViewedImages(entries)).toEqual([
        { path: "/repo/shot.png", pending: false },
        { path: "/repo/photo.jpg", pending: false },
        { path: "/repo/icon.svg", pending: false },
        { path: "/repo/anim.webp", pending: false },
      ]);
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection)._tag).toBe(
        "Success",
      );
    });
  });

  describe("5. Live Context Compaction running row (compaction_started -> compaction_completed)", () => {
    it("transitions a single compaction item from running to completed without duplicating", () => {
      const { store, advance } = makeStore(20_000);
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.send("turn:t1:m1", {
        messageId: "m1",
        text: "Continue",
        attachments: [],
        atMs: 20_000,
      });

      const started = decodeFalqEvent("compaction_started", {
        thread_id: "t1",
        turn_id: "turn:t1:m1",
      });
      expect(started).not.toBeNull();
      model.apply(started!);

      const runningCompactions = model
        .projection()
        .turnItems.filter((item) => item.type === "compaction");
      expect(runningCompactions).toHaveLength(1);
      expect(runningCompactions[0]).toMatchObject({
        type: "compaction",
        status: "running",
        completedAt: null,
      });

      advance(2_500);
      model.apply(
        decodeFalqEvent("compaction_completed", {
          thread_id: "t1",
          turn_id: "turn:t1:m1",
          summary: "Summarized earlier discussion",
          before_tokens: 140_000,
          after_tokens: 18_000,
        })!,
      );

      const projection = model.projection();
      const completedCompactions = projection.turnItems.filter(
        (item) => item.type === "compaction",
      );
      expect(completedCompactions).toHaveLength(1);
      expect(completedCompactions[0]).toMatchObject({
        id: runningCompactions[0]!.id,
        type: "compaction",
        status: "completed",
        summary: "Summarized earlier discussion",
        beforeTokenCount: 140_000,
        afterTokenCount: 18_000,
      });
      expect(completedCompactions[0]!.completedAt).not.toBeNull();
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection)._tag).toBe(
        "Success",
      );
    });
  });

  describe("6. Usage-Limit Recovery Banner (error_code: usage_limit + reset_at)", () => {
    it("decodes error_code and reset_at on turn_settled and projects usage_limit failure & shell metadata", () => {
      const { store } = makeStore(30_000);
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.send("turn:t1:m1", {
        messageId: "m1",
        text: "Run heavy job",
        attachments: [],
        atMs: 30_000,
      });

      const resetAt = "2026-12-27T06:30:00.000Z";
      const settled = decodeFalqEvent("turn_settled", {
        thread_id: "t1",
        turn_id: "turn:t1:m1",
        phase: "failed",
        text: "",
        error: "You have hit your usage limit",
        error_code: "usage_limit",
        reset_at: resetAt,
        completed_at: 31_000,
      })!;
      store.applyEvent(settled, { epoch: "e1", offset: 10 });

      const projection = model.projection();
      const errorItem = projection.turnItems.find((item) => item.type === "error");
      expect(errorItem).toBeDefined();
      expect(errorItem?.type === "error" ? errorItem.failure : null).toEqual({
        class: "usage_limit",
        message: "You have hit your usage limit",
        code: "usage_limit",
        retryable: true,
        resetAt,
      });

      const runtime = deriveThreadRuntime(projection);
      expect(runtime).toMatchObject({
        status: "failed",
        lastError: "You have hit your usage limit",
        lastErrorClass: "usage_limit",
        lastErrorCode: "usage_limit",
        usageLimitResetAt: resetAt,
      });

      const shell = store.threadShell(store.thread("t1")!);
      expect(shell).toMatchObject({
        status: "failed",
        lastError: "You have hit your usage limit",
        lastErrorClass: "usage_limit",
        lastErrorCode: "usage_limit",
        usageLimitResetAt: resetAt,
      });
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadShell)(shell)._tag).toBe("Success");
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection)._tag).toBe(
        "Success",
      );
    });
  });

  describe("7. Background Work Details (pendingBackgroundTasks: subagents + running terminals)", () => {
    it("surfaces running subagents and running thread terminals live and clears them when finished", () => {
      const { store } = makeStore(40_000);
      const model = store.openModel("t1")!;
      model.load({
        items: [],
        pending: [],
        cards: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.send("turn:t1:m1", {
        messageId: "m1",
        text: "Start background work",
        attachments: [],
        atMs: 40_000,
      });

      // Running subagent
      store.applyEvent(
        decodeFalqEvent("subagent_started", {
          task_id: "sub-1",
          parent_thread_id: "t1",
          prompt: "Audit database indexes",
          harness: "claude",
          model: "claude/sonnet",
          title: "Index audit",
        })!,
        { epoch: "e1", offset: 11 },
      );

      // Running thread terminal subprocess
      store.applyEvent(
        decodeFalqEvent("terminal_updated", {
          terminal_id: "t1--term-1",
          kind: "updated",
          cwd: "/repo",
          pid: 1234,
          rows: 24,
          cols: 80,
          has_running_subprocess: true,
          label: "bun run dev",
        })!,
        { epoch: "e1", offset: 12 },
      );

      const shell = store.threadShell(store.thread("t1")!);
      const projection = model.projection();
      expect(shell.pendingBackgroundTasks).toEqual([
        {
          kind: "subagent",
          taskId: "sub-1",
          childThreadId: ThreadId.make("sub-1"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          description: "Index audit",
        },
        {
          kind: "command",
          taskId: "terminal:term-1",
          description: "bun run dev",
        },
      ]);
      expect(projection.providerThreads[0]?.pendingBackgroundTasks).toEqual(
        shell.pendingBackgroundTasks,
      );

      const presented = presentPendingBackgroundWork(shell.pendingBackgroundTasks!);
      expect(presented?.items.map((item) => [item.kind, item.label])).toEqual([
        ["subagent", "Index audit"],
        ["command", "bun run dev"],
      ]);

      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadShell)(shell)._tag).toBe("Success");
      expect(Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection)._tag).toBe(
        "Success",
      );

      // Terminal subprocess stops -> removed cleanly while subagent remains
      store.applyEvent(
        decodeFalqEvent("terminal_updated", {
          terminal_id: "t1--term-1",
          kind: "updated",
          cwd: "/repo",
          pid: 1234,
          rows: 24,
          cols: 80,
          has_running_subprocess: false,
          label: "zsh",
        })!,
        { epoch: "e1", offset: 13 },
      );
      expect(store.threadShell(store.thread("t1")!).pendingBackgroundTasks).toHaveLength(1);
      expect(store.threadShell(store.thread("t1")!).pendingBackgroundTasks?.[0]?.kind).toBe(
        "subagent",
      );
    });
  });
});
