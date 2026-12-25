import { describe, expect, it } from "@effect/vitest";

import {
  applyFalqTurnEvent,
  type FalqChannelEvent,
  type FalqPrompt,
  type FalqTurnState,
  newFalqTurn,
  readFalqHistory,
  steerFalqTurn,
} from "./turns.ts";
import { decodeFalqEvent } from "./wire.ts";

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
  const stored = (id: string, author: string, text: string, created_at: number) => ({
    id,
    thread_id: "t1",
    author,
    text,
    created_at,
  });
  const held = (first: number, ...steps: ReadonlyArray<Step>): ReadonlyArray<FalqChannelEvent> =>
    steps.map(([event, data], index) => ({
      event: decodeFalqEvent(event, data)!,
      offset: first + index,
    }));
  const messages = [
    stored(`${TURN}:u`, "user", "one", 1),
    stored(`${TURN}:s0`, "user", "also", 2),
    stored(`${TURN}:a`, "assistant", "first", 3),
    stored("turn:t1:steer:2:2:u", "user", "two", 4),
    stored("turn:t1:steer:2:2:a", "assistant", "second", 5),
  ];

  it("reads turns from stored messages alone", () => {
    const { turns, rest } = readFalqHistory({
      stored: messages,
      held: [],
      prompts: new Map(),
      createdAtMs: 0,
    });
    expect(rest).toEqual([]);
    expect(
      turns.map((turn) => [turn.id, turn.ordinal, turn.status, turn.prompt?.messageId]),
    ).toEqual([
      [TURN, 1, "completed", "m1"],
      ["turn:t1:steer:2:2", 2, "completed", "steer:2:2"],
    ]);
    expect(outline(turns[0])).toEqual([`steer ${TURN}:s0`, "text first"]);
    expect(turns[1]).toMatchObject({ startedAtMs: 4, completedAtMs: 5 });
  });

  it("adds tool calls from held events and leaves a running turn's to be applied", () => {
    const { turns, rest } = readFalqHistory({
      stored: messages.slice(0, 3),
      held: held(
        1,
        ["tool_started", { call_id: "c", name: "bash" }],
        ["tool_finished", { call_id: "c" }],
        ["text_delta", { text: "first" }],
        settled("first"),
        ["text_delta", { text: "still going" }],
      ),
      prompts: new Map(),
      createdAtMs: 0,
    });
    expect(outline(turns[0])).toEqual(["tool bash completed ", `steer ${TURN}:s0`, "text first"]);
    expect(rest.map(({ event }) => event.event)).toEqual(["text_delta"]);
  });

  it("trusts the stored answer over a turn whose first events were trimmed", () => {
    const { turns } = readFalqHistory({
      stored: [messages[0]!, messages[2]!],
      held: held(50, ["text_delta", { text: "st" }], settled("first")),
      prompts: new Map(),
      createdAtMs: 0,
    });
    expect(outline(turns[0])).toEqual(["text first"]);
  });

  it("keeps a failed turn, which Falq does not store, in its place", () => {
    const { turns } = readFalqHistory({
      stored: messages,
      held: held(1, settled("first"), settled("", "failed", "turn:t1:bad"), [
        "turn_settled",
        { turn_id: "turn:t1:steer:2:2", phase: "done", text: "second" },
      ]),
      prompts: new Map([["turn:t1:bad", prompt("bad", 3)]]),
      createdAtMs: 0,
    });
    expect(turns.map((turn) => [turn.prompt?.messageId, turn.status])).toEqual([
      ["m1", "completed"],
      ["bad", "failed"],
      ["steer:2:2", "completed"],
    ]);
  });

  it("dates a failed turn nothing is known of from the thread's creation", () => {
    const { turns } = readFalqHistory({
      stored: [],
      held: held(1, settled("", "failed")),
      prompts: new Map(),
      createdAtMs: 1_000,
    });
    expect(turns).toMatchObject([{ status: "failed", startedAtMs: 1_000, completedAtMs: 1_000 }]);
  });
});
