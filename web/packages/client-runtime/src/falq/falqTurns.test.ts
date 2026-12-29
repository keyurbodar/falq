import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  applyFalqTurnEvent,
  canonicalInteractiveToolName,
  type FalqPrompt,
  type FalqTurnState,
  newFalqTurn,
  readFalqHistory,
  restoreFalqCards,
  steerFalqTurn,
} from "./turns.ts";
import { turnEnd, turnItem } from "./falqTestServer.ts";
import { decodeFalqEvent, parseFalqPendingCard, parseFalqTurnItem } from "./wire.ts";

type Step = readonly [event: string, data?: object];
const TURN = "turn:t1:m1";

const prompt = (messageId: string, atMs = 0): FalqPrompt => ({
  messageId,
  text: `says ${messageId}`,
  attachments: [],
  atMs,
});

const run = (turn: FalqTurnState, ...steps: ReadonlyArray<Step>) =>
  steps.reduce((state, [event, data]) => {
    const decoded = decodeFalqEvent(event, data);
    if (decoded === null) throw new Error(`Unknown event ${event}`);
    return applyFalqTurnEvent(state, decoded, 10);
  }, turn);

const start = () => newFalqTurn(TURN, 1, "running", prompt("m1"), 0);
const settled = (text = "", phase = "done", turnId = TURN): Step => [
  "turn_settled",
  { turn_id: turnId, phase, text, error: "" },
];

const outline = (turn: FalqTurnState | undefined) =>
  turn?.parts.map((part) => {
    switch (part.kind) {
      case "text":
      case "thinking":
        return `${part.kind}${part.open ? "…" : ""} ${part.text}`;
      case "tool":
        return `tool ${part.name} ${part.state} ${part.output}`;
      case "steer":
        return `steer ${part.prompt.messageId}`;
      case "compaction":
        return `compaction ${part.beforeTokens}→${part.afterTokens} ${part.summary}`;
      case "handoff":
        return `handoff ${part.fromHarness}/${part.fromModel}→${part.toHarness}/${part.toModel} ${part.status}`;
      case "proposed_plan":
        return `proposed_plan ${part.planId} ${part.markdown}`;
      case "mcp_sign_in":
        return `mcp_sign_in ${part.server}`;
      case "notification":
        return `notification ${part.outcome} ${part.summary}`;
      case "checkpoint":
        return `checkpoint ${part.checkpointId}`;
      case "run_interrupt_request":
        return `run_interrupt_request ${part.message}`;
      case "thread_created":
        return `thread_created ${part.targetThreadId}`;
      default:
        return `${part.kind} ${part.state}`;
    }
  });

describe("a live Falq turn", () => {
  it("streams reasoning, text and tool output", () => {
    const turn = run(
      start(),
      ["thinking_delta", { text: "hm" }],
      ["text_delta", { text: "Look" }],
      ["text_delta", { text: "ing" }],
      ["tool_started", { call_id: "c", name: "bash", args_json: "{}" }],
      ["tool_output_delta", { call_id: "c", chunk: "a" }],
      ["tool_output_delta", { call_id: "c", chunk: "b" }],
      ["tool_finished", { call_id: "c", blocked: false }],
      ["text_delta", { text: "Done" }],
    );
    expect(turn.status).toBe("running");
    expect(outline(turn)).toEqual([
      "thinking hm",
      "text Looking",
      "tool bash completed ab",
      "text… Done",
    ]);
    const ended = run(turn, settled("Done"));
    expect(ended).toMatchObject({ status: "completed", completedAtMs: 10, error: null });
    expect(outline(ended)?.at(-1)).toBe("text Done");
  });

  it("shows what a tool answered when it streamed nothing, or less", () => {
    const turn = run(
      start(),
      ["tool_started", { call_id: "r", name: "read_file" }],
      ["tool_finished", { call_id: "r", output: "the file" }],
      ["tool_started", { call_id: "b", name: "bash" }],
      ["tool_output_delta", { call_id: "b", chunk: "par" }],
      ["tool_finished", { call_id: "b", output: "partial no more" }],
    );
    expect(outline(turn)).toEqual([
      "tool read_file completed the file",
      "tool bash completed partial no more",
    ]);
  });

  it("preserves longer streamed bash output when tool_finished sends a truncated summary", () => {
    const longOutput = "x".repeat(40_000);
    const truncatedOutput = "x".repeat(32_768);
    const turn = run(
      start(),
      ["tool_started", { call_id: "b", name: "bash" }],
      ["tool_output_delta", { call_id: "b", chunk: longOutput }],
      ["tool_finished", { call_id: "b", name: "bash", output: truncatedOutput }],
    );
    const tool = turn.parts[0];
    expect(tool?.kind === "tool" ? tool.output.length : 0).toBe(40_000);
  });

  it("populates structured question answers on live tool_finished matching reload", () => {
    const formAnswer = JSON.stringify({ env: "prod", regions: ["us", "eu"] });
    const live = run(
      start(),
      ["tool_started", { call_id: "q", name: "ask_user", args_json: '{"question":"Deploy?"}' }],
      ["question_requested", { call_id: "q", question: "Deploy?", options: [] }],
      ["tool_finished", { call_id: "q", name: "ask_user", output: formAnswer, blocked: false }],
    );
    expect(live.parts[1]).toMatchObject({
      kind: "question",
      callId: "q",
      answers: { env: "prod", regions: ["us", "eu"] },
      state: "resolved",
    });
  });

  it("counts tokens as each step ends, and notes a compaction", () => {
    const usage = { input_tokens: 90, output_tokens: 10, cache_read_tokens: 40 };
    const turn = run(
      start(),
      ["step_finished", { step: 1, usage, cumulative: { ...usage, input_tokens: 150 } }],
      ["compaction_completed", { summary: "So far", before_tokens: 100, after_tokens: 20 }],
    );
    expect(turn).toMatchObject({
      usage: { inputTokens: 150, outputTokens: 10, cachedInputTokens: 40 },
      context: { usedTokens: 100 },
    });
    expect(outline(turn)).toEqual(["compaction 100→20 So far"]);
  });

  it("shows a message steered from somewhere else", () => {
    const turn = run(start(), ["turn_steered", { turn_id: TURN, text: "left", created_at: 7 }]);
    expect(turn.parts).toMatchObject([{ kind: "steer", prompt: { text: "left", atMs: 7 } }]);
  });

  it("drops the text of a model call that is made again", () => {
    const turn = run(
      start(),
      ["text_delta", { text: "kept" }],
      ["tool_started", { call_id: "c", name: "bash" }],
      ["thinking_delta", { text: "void" }],
      ["text_delta", { text: "void" }],
      ["stream_reset"],
      ["text_delta", { text: "again" }],
    );
    expect(outline(turn)).toEqual(["text kept", "tool bash running ", "text… again"]);
  });

  it("waits for an approval and goes on once the call ends", () => {
    const waiting = run(
      start(),
      ["tool_started", { call_id: "c", name: "bash" }],
      ["confirm_requested", { call_id: "c", tool: "bash" }],
    );
    expect(waiting.status).toBe("waiting");
    const refused = run(waiting, ["tool_finished", { call_id: "c", blocked: true }]);
    expect(refused.status).toBe("running");
    expect(outline(refused)).toEqual(["tool bash failed ", "approval declined"]);
  });

  it("ends what still runs when the turn is stopped or fails", () => {
    const open = run(
      start(),
      ["tool_started", { call_id: "c", name: "bash" }],
      ["question_requested", { call_id: "q", question: "?" }],
    );
    const stopped = run(open, settled("", "cancelled"));
    expect(stopped.status).toBe("interrupted");
    expect(outline(stopped)).toEqual(["tool bash cancelled ", "question cancelled"]);
    expect(run(open, settled("", "failed"))).toMatchObject({
      status: "failed",
      error: "The turn failed.",
    });
  });

  it("puts what was said before a steer above it", () => {
    const steered = run(
      steerFalqTurn(run(start(), ["text_delta", { text: "First " }]), prompt("m2")),
      ["text_delta", { text: "half." }],
      ["text_delta", { text: "Answer" }],
      settled("Answer"),
    );
    expect(outline(steered)).toEqual(["text First half.", "steer m2", "text Answer"]);
  });

  it("shows the final text of a turn whose stream was missed", () => {
    expect(outline(run(start(), settled("All of it")))).toEqual(["text All of it"]);
  });
});

describe("a Falq thread's history", () => {
  const items = (...rows: ReadonlyArray<object>) =>
    rows.map((row, index) => parseFalqTurnItem({ seq: index + 1, ...row }));
  const events = (...steps: ReadonlyArray<Step>) =>
    steps.map(([event, data]) => decodeFalqEvent(event, data)!);
  const read = (input: Partial<Parameters<typeof readFalqHistory>[0]>) =>
    readFalqHistory({
      items: [],
      held: [],
      running: new Set(),
      prompts: new Map(),
      attachments: new Map(),
      steers: () => [],
      nowMs: 9_000,
      ...input,
    });
  const call = (id: string, name: string, args = "{}", turnId = TURN) =>
    turnItem(turnId, "tool_call", args, { id: `${turnId}:call:${id}`, call_id: id, name });
  const result = (id: string, name: string, output: string, meta = {}, turnId = TURN) =>
    turnItem(turnId, "tool_result", output, {
      id: `${turnId}:result:${id}`,
      call_id: id,
      name,
      meta_json: JSON.stringify(meta),
    });

  it("shows everything a finished turn did, in order, without any held event", () => {
    const file = { type: "file" as const, id: "b1", name: "a.png", mimeType: "x/y", sizeBytes: 1 };
    const { turns, rest } = read({
      items: items(
        turnItem(TURN, "user", "one", { attachment_ids_json: '["b1"]', created_at: 1 }),
        turnItem(TURN, "thinking", "hm", { created_at: 2 }),
        turnItem(TURN, "assistant", "Looking", { id: `${TURN}:text:3` }),
        call("c1", "read_file", '{"path":"a"}'),
        result("c1", "read_file", "contents"),
        call("c2", "bash"),
        result("c2", "bash", "denied", { blocked: true }),
        turnItem(TURN, "steer", "also", { id: `${TURN}:steer:5:1` }),
        turnItem(TURN, "compaction", "Short", {
          meta_json: '{"before_tokens":10,"after_tokens":2}',
        }),
        turnEnd(TURN, "first", "done", { created_at: 8 }),
        turnItem("turn:t1:m2", "user", "two", { created_at: 9 }),
        turnEnd("turn:t1:m2", "no model", "failed", { created_at: 10 }),
      ),
      attachments: new Map([["b1", file as never]]),
    });
    expect(rest).toEqual([]);
    expect(turns.map((turn) => [turn.id, turn.ordinal, turn.status, turn.error])).toEqual([
      [TURN, 1, "completed", null],
      ["turn:t1:m2", 2, "failed", "no model"],
    ]);
    expect(turns[0]).toMatchObject({
      prompt: { messageId: "m1", text: "one", attachments: [file] },
      startedAtMs: 1,
      completedAtMs: 8,
    });
    expect(outline(turns[0])).toEqual([
      "thinking hm",
      "text Looking",
      "tool read_file completed contents",
      "tool bash failed denied",
      `steer ${TURN}:steer:5:1`,
      "compaction 10→2 Short",
      "text first",
    ]);
  });

  it("reads messages from before there was a timeline, and a fork's copies", () => {
    const old = (id: string, kind: string, content: string) =>
      turnItem("", kind, content, { id: `${id}:item` });
    const { turns } = read({
      items: items(
        old(`${TURN}:u`, "user", "one"),
        old(`${TURN}:s0`, "user", "also"),
        old(`${TURN}:a`, "assistant", "first"),
        old("fork:1", "user", "two"),
        old("fork:2", "assistant", "second"),
        old("fork:3", "user", "three"),
      ),
    });
    expect(turns.map((turn) => [turn.id, turn.status, turn.prompt?.text])).toEqual([
      [TURN, "completed", "one"],
      ["fork:1", "completed", "two"],
      ["fork:3", "completed", "three"],
    ]);
    expect(outline(turns[0])).toEqual([`steer ${TURN}:s0:item`, "text first"]);
    expect(outline(turns[1])).toEqual(["text second"]);
  });

  it("goes on with a running turn from its last stored tool call, telling nothing twice", () => {
    const { turns, rest } = read({
      items: items(
        turnItem(TURN, "user", "one"),
        turnItem(TURN, "assistant", "Looking", { id: `${TURN}:text:3` }),
        call("c1", "bash"),
        result("c1", "bash", "ok"),
      ),
      running: new Set([TURN]),
      held: events(
        ["text_delta", { text: "Looking" }],
        ["tool_started", { call_id: "c1", name: "bash" }],
        ["tool_finished", { call_id: "c1", output: "ok" }],
        ["text_delta", { text: "Now " }],
        ["text_delta", { text: "this" }],
      ),
    });
    expect(rest).toEqual([]);
    expect(turns[0]?.status).toBe("running");
    expect(outline(turns[0])).toEqual(["text Looking", "tool bash completed ok", "text… Now this"]);
  });

  it("keeps what is stored of a running turn whose events were trimmed", () => {
    const { turns } = read({
      items: items(turnItem(TURN, "user", "one"), call("c1", "bash"), result("c1", "bash", "ok")),
      running: new Set([TURN]),
      held: events(["text_delta", { text: "…tail" }]),
    });
    expect(outline(turns[0])).toEqual(["tool bash completed ok", "text… …tail"]);
  });

  it("ends a turn that stopped with the server", () => {
    const { turns } = read({
      items: items(turnItem(TURN, "user", "one"), call("c1", "bash")),
    });
    expect(turns[0]?.status).toBe("interrupted");
    expect(outline(turns[0])).toEqual(["tool bash cancelled "]);
  });

  it("adds a turn that ended while its timeline was being read", () => {
    const { turns } = read({
      items: items(turnItem(TURN, "user", "one"), turnEnd(TURN, "first")),
      held: events(["text_delta", { text: "quick" }], settled("quick", "done", "turn:t1:m2")),
      prompts: new Map([["turn:t1:m2", prompt("m2")]]),
    });
    expect(turns.map((turn) => [turn.prompt?.messageId, turn.status])).toEqual([
      ["m1", "completed"],
      ["m2", "completed"],
    ]);
  });

  it("shows an answered question as its card", () => {
    const { turns } = read({
      items: items(
        turnItem(TURN, "user", "one"),
        call("q", "ask_user", '{"question":"Which?","options":["a","b"]}'),
        result("q", "ask_user", "b"),
        turnEnd(TURN, "ok"),
      ),
    });
    expect(turns[0]?.parts[0]).toMatchObject({
      kind: "question",
      question: "Which?",
      options: ["a", "b"],
      answers: { answer: "b" },
      state: "resolved",
    });
  });

  it("keeps per-turn harness, model, reasoning_effort and handoff items from stored history", () => {
    const { turns } = read({
      items: items(
        turnItem("turn:t1:m1", "user", "first", {
          meta_json: JSON.stringify({
            harness: "opencode",
            model: "opencode/sonnet",
            reasoning_effort: "high",
          }),
        }),
        turnEnd("turn:t1:m1", "answer 1"),
        turnItem("turn:t1:m2", "handoff", "Switched harness", {
          id: "h1",
          meta_json: JSON.stringify({
            from_harness: "opencode",
            from_model: "opencode/sonnet",
            to_harness: "antigravity",
            to_model: "antigravity/helium",
            status: "completed",
          }),
        }),
        turnItem("turn:t1:m2", "user", "second", {
          meta_json: JSON.stringify({
            harness: "antigravity",
            model: "antigravity/helium",
            reasoning_effort: "medium",
          }),
        }),
        turnEnd("turn:t1:m2", "answer 2"),
      ),
    });
    expect(turns[0]).toMatchObject({
      harness: "opencode",
      model: "opencode/sonnet",
      reasoningEffort: "high",
    });
    expect(turns[1]).toMatchObject({
      harness: "antigravity",
      model: "antigravity/helium",
      reasoningEffort: "medium",
      prompt: { text: "second" },
    });
    expect(outline(turns[1])).toEqual([
      "handoff opencode/opencode/sonnet→antigravity/antigravity/helium completed",
      "text answer 2",
    ]);
  });

  it("applies live context_handoff events onto the active turn", () => {
    const turn = run(start(), [
      "context_handoff",
      {
        thread_id: "t1",
        turn_id: TURN,
        from_harness: "opencode",
        from_model: "opencode/sonnet",
        to_harness: "codex",
        to_model: "codex/gpt-5",
        status: "completed",
        summary: "Carried over",
      },
    ]);
    expect(outline(turn)).toEqual([
      "handoff opencode/opencode/sonnet→codex/codex/gpt-5 completed",
    ]);
  });

  it("strips raw bracket scaffolding from merge_back user messages", () => {
    const { turns } = read({
      items: items(
        turnItem(TURN, "user", "[Merged from subagent \"Audit\" (sub-1)]\n\n**Found 2 issues.", {
          meta_json: JSON.stringify({ subagent_event: "merge_back" }),
        }),
        turnEnd(TURN, "noted"),
      ),
    });
    expect(turns[0]?.prompt?.text).toBe("Found 2 issues.");
  });

  it("parses JSON multi-field form answers in answeredCard on reload", () => {
    const formQuestion = JSON.stringify({
      message: "Configure",
      fields: [{ name: "env" }, { name: "regions" }],
    });
    const formAnswer = JSON.stringify({ env: "prod", regions: ["us", "eu"] });
    const { turns } = read({
      items: items(
        turnItem(TURN, "user", "one"),
        call("q", "ask_user", JSON.stringify({ question: formQuestion, options: [] })),
        result("q", "ask_user", formAnswer),
        turnEnd(TURN, "ok"),
      ),
    });
    expect(turns[0]?.parts[0]).toMatchObject({
      kind: "question",
      callId: "q",
      answers: { env: "prod", regions: ["us", "eu"] },
      state: "resolved",
    });
  });

  it("puts back each card that still waits, once", () => {
    const card = (call_id: string, kind: string, payload: object) =>
      parseFalqPendingCard({
        call_id,
        kind,
        turn_id: TURN,
        payload_json: JSON.stringify(payload),
      });
    const cards = [
      card("c", "approval", { tool: "bash", args_json: "{}" }),
      card("q", "question", { question: "Which?", options: ["a"] }),
      card("s", "secret", { key: "TOKEN", prompt: "Why" }),
    ];
    const waiting = restoreFalqCards(start(), cards);
    expect(waiting.status).toBe("waiting");
    expect(waiting.parts).toMatchObject([
      { kind: "approval", callId: "c", tool: "bash" },
      { kind: "question", callId: "q", question: "Which?" },
      { kind: "secret", callId: "s", key: "TOKEN" },
    ]);
    expect(restoreFalqCards(waiting, cards)).toBe(waiting);
  });

  it("normalizes MCP- and harness-prefixed interactive tools and suppresses duplicate dynamic_tool rows", () => {
    expect(canonicalInteractiveToolName("ask_user")).toBe("ask_user");
    expect(canonicalInteractiveToolName("ask_question")).toBe("ask_user");
    expect(canonicalInteractiveToolName("falq-orchestrator:ask_user")).toBe("ask_user");
    expect(canonicalInteractiveToolName("mcp__falq-orchestrator__ask_question")).toBe("ask_user");
    expect(canonicalInteractiveToolName("ask_secret")).toBe("ask_secret");
    expect(canonicalInteractiveToolName("request_secret")).toBe("ask_secret");
    expect(canonicalInteractiveToolName("mcp__falq-orchestrator__request_secret")).toBe(
      "ask_secret",
    );
    expect(canonicalInteractiveToolName("orchestrator.request_secret")).toBe("ask_secret");
    expect(canonicalInteractiveToolName("orchestrator/ask_user")).toBe("ask_user");
    expect(canonicalInteractiveToolName("bash")).toBeNull();

    const { turns } = read({
      items: items(
        turnItem(TURN, "user", "one"),
        call("s1", "mcp__falq-orchestrator__request_secret", '{"key":"API_KEY","prompt":"Need key"}'),
        result("s1", "mcp__falq-orchestrator__request_secret", '{"ok":true}'),
        call("q1", "falq-orchestrator:ask_user", '{"question":"Proceed?","options":["yes","no"]}'),
        result("q1", "falq-orchestrator:ask_user", "yes"),
        turnEnd(TURN, "done"),
      ),
    });

    expect(turns[0]?.parts).toMatchObject([
      { kind: "secret", callId: "s1", key: "API_KEY", prompt: "Need key", state: "resolved" },
      { kind: "question", callId: "q1", question: "Proceed?", options: ["yes", "no"], state: "resolved" },
      { kind: "text", text: "done" },
    ]);
    // Ensure neither interactive call emitted a raw tool part.
    expect(turns[0]?.parts.filter((part) => part.kind === "tool")).toHaveLength(0);
  });
});
