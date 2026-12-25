/**
 * A Falq thread's turns, rebuilt from its stored messages and its live event channel.
 *
 * Everything here is immutable: a part that did not change keeps its identity, so what to send a
 * subscriber falls out of comparing two versions of a turn.
 */
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2CheckpointFileSummary,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";

import { falqUserMessageId, isOpenRun } from "./mapping.ts";
import type { FalqEvent, FalqStoredEvent } from "./wire.ts";

export interface FalqPrompt {
  readonly messageId: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
  readonly atMs: number;
}

type RequestState = "pending" | "resolved" | "declined" | "cancelled";

export type FalqTurnPart =
  | {
      readonly kind: "text" | "thinking";
      readonly text: string;
      readonly open: boolean;
      readonly atMs: number;
    }
  | {
      readonly kind: "tool";
      readonly callId: string;
      readonly name: string;
      readonly args: string;
      readonly output: string;
      readonly state: "running" | "completed" | "failed" | "cancelled";
      readonly atMs: number;
      readonly endedAtMs: number | null;
    }
  | {
      readonly kind: "approval";
      readonly callId: string;
      readonly tool: string;
      readonly args: string;
      readonly state: RequestState;
      readonly atMs: number;
      readonly endedAtMs: number | null;
    }
  | {
      readonly kind: "question";
      readonly callId: string;
      readonly question: string;
      readonly options: ReadonlyArray<string>;
      readonly answer: string | null;
      readonly state: RequestState;
      readonly atMs: number;
      readonly endedAtMs: number | null;
    }
  | {
      readonly kind: "secret";
      readonly callId: string;
      readonly key: string;
      readonly prompt: string;
      readonly state: RequestState;
      readonly atMs: number;
      readonly endedAtMs: number | null;
    }
  | { readonly kind: "steer"; readonly prompt: FalqPrompt; readonly atMs: number };

export type FalqRequestPart = Extract<
  FalqTurnPart,
  { readonly kind: "approval" | "question" | "secret" }
>;

export interface FalqTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
}

export interface FalqTurnState {
  readonly id: string;
  /** Counts from 1 within the thread. */
  readonly ordinal: number;
  readonly status: OrchestrationV2RunStatus;
  /** Null for a turn whose prompt Falq did not keep, such as one that failed. */
  readonly prompt: FalqPrompt | null;
  readonly parts: ReadonlyArray<FalqTurnPart>;
  readonly startedAtMs: number;
  readonly completedAtMs: number | null;
  readonly error: string | null;
  readonly usage: FalqTurnUsage | null;
  /** The files the turn changed, once read. */
  readonly files: ReadonlyArray<OrchestrationV2CheckpointFileSummary> | null;
}

export const newFalqTurn = (
  id: string,
  ordinal: number,
  status: OrchestrationV2RunStatus,
  prompt: FalqPrompt | null,
  startedAtMs: number,
): FalqTurnState => ({
  id,
  ordinal,
  status,
  prompt,
  parts: [],
  startedAtMs,
  completedAtMs: null,
  error: null,
  usage: null,
  files: null,
});

export const isRequestPart = (part: FalqTurnPart): part is FalqRequestPart =>
  part.kind === "approval" || part.kind === "question" || part.kind === "secret";

const replaceAt = <T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> =>
  items.map((existing, at) => (at === index ? item : existing));

/** Ends the text being streamed: only the newest part of a turn can still grow. */
function closeText(parts: ReadonlyArray<FalqTurnPart>): ReadonlyArray<FalqTurnPart> {
  const last = parts.at(-1);
  return last !== undefined && (last.kind === "text" || last.kind === "thinking") && last.open
    ? replaceAt(parts, parts.length - 1, { ...last, open: false })
    : parts;
}

const append = (parts: ReadonlyArray<FalqTurnPart>, part: FalqTurnPart) => [
  ...closeText(parts),
  part,
];

function appendText(
  parts: ReadonlyArray<FalqTurnPart>,
  kind: "text" | "thinking",
  text: string,
  atMs: number,
): ReadonlyArray<FalqTurnPart> {
  if (text === "") return parts;
  const last = parts.at(-1);
  if (last?.kind === kind && last.open) {
    return replaceAt(parts, parts.length - 1, { ...last, text: last.text + text });
  }
  return append(parts, { kind, text, open: true, atMs });
}

type ToolPart = Extract<FalqTurnPart, { readonly kind: "tool" }>;

function updateTool(
  parts: ReadonlyArray<FalqTurnPart>,
  callId: string,
  update: (tool: ToolPart) => ToolPart,
): ReadonlyArray<FalqTurnPart> {
  const index = parts.findLastIndex((part) => part.kind === "tool" && part.callId === callId);
  const tool = parts[index];
  return tool?.kind === "tool" ? replaceAt(parts, index, update(tool)) : parts;
}

/** Ends every part still waiting, as when a call finishes or the whole turn does. */
function endWaiting(
  parts: ReadonlyArray<FalqTurnPart>,
  callId: string | null,
  state: Exclude<RequestState, "pending">,
  atMs: number,
): ReadonlyArray<FalqTurnPart> {
  return parts.map((part) =>
    isRequestPart(part) && part.state === "pending" && (callId === null || part.callId === callId)
      ? { ...part, state, endedAtMs: atMs }
      : part,
  );
}

/** Records how the user answered `callId`, before Falq reports the call finished. */
export function answerFalqRequest(
  turn: FalqTurnState,
  callId: string,
  state: Exclude<RequestState, "pending">,
  atMs: number,
  answer?: string,
): FalqTurnState {
  const parts = turn.parts.map((part) =>
    part.kind === "question" && part.callId === callId && answer !== undefined
      ? { ...part, answer }
      : part,
  );
  const ended = endWaiting(parts, callId, state, atMs);
  return { ...turn, status: openStatus(turn, ended), parts: ended };
}

const openStatus = (
  turn: FalqTurnState,
  parts: ReadonlyArray<FalqTurnPart>,
): OrchestrationV2RunStatus =>
  !isOpenRun(turn.status)
    ? turn.status
    : parts.some((part) => isRequestPart(part) && part.state === "pending")
      ? "waiting"
      : "running";

/**
 * Falq does not mark where the model call that heard a steer begins, so its text runs on from the
 * one before. The turn's final text tells the two apart: what precedes it belongs above the steer.
 */
function separateSteeredText(
  parts: ReadonlyArray<FalqTurnPart>,
  finalText: string,
): ReadonlyArray<FalqTurnPart> {
  const last = parts.at(-1);
  if (
    last?.kind !== "text" ||
    finalText === "" ||
    last.text === finalText ||
    !last.text.endsWith(finalText)
  ) {
    return parts;
  }
  const earlier = last.text.slice(0, -finalText.length);
  const final = { ...last, text: finalText };
  const before = parts.findLastIndex(
    (part, index) => index < parts.length - 1 && part.kind !== "steer",
  );
  const said = parts[before];
  return before < parts.length - 2 && said?.kind === "text"
    ? parts.with(before, { ...said, text: said.text + earlier }).with(-1, final)
    : [...parts.slice(0, -1), { ...last, text: earlier, open: false }, final];
}

const SETTLED_STATUS: Readonly<Record<string, OrchestrationV2RunStatus>> = {
  done: "completed",
  cancelled: "interrupted",
};

function settle(
  turn: FalqTurnState,
  data: { readonly phase: string; readonly text: string; readonly error: string },
  atMs: number,
): FalqTurnState {
  const status = SETTLED_STATUS[data.phase] ?? "failed";
  const closed = closeText(turn.parts);
  const separated = closed.some((part) => part.kind === "steer")
    ? separateSteeredText(closed, data.text)
    : closed;
  let parts = endWaiting(separated, null, "cancelled", atMs).map((part) =>
    part.kind === "tool" && part.state === "running"
      ? {
          ...part,
          state: status === "completed" ? ("completed" as const) : ("cancelled" as const),
          endedAtMs: atMs,
        }
      : part,
  );
  // The final text can carry a note that was never streamed, or be all there is of a turn whose
  // stream this client missed.
  const last = parts.at(-1);
  if (data.text !== "" && status === "completed") {
    if (last?.kind !== "text") {
      parts = [...parts, { kind: "text", text: data.text, open: false, atMs }];
    } else if (last.text !== data.text && data.text.startsWith(last.text)) {
      parts = parts.with(-1, { ...last, text: data.text });
    }
  }
  return {
    ...turn,
    status,
    parts,
    completedAtMs: atMs,
    error: status === "failed" ? (data.error === "" ? "The turn failed." : data.error) : null,
  };
}

/** `turn` after one event of its thread's channel. */
export function applyFalqTurnEvent(
  turn: FalqTurnState,
  event: FalqEvent,
  atMs: number,
): FalqTurnState {
  const withParts = (parts: ReadonlyArray<FalqTurnPart>): FalqTurnState => ({
    ...turn,
    parts,
    status: openStatus(turn, parts),
  });
  switch (event.event) {
    case "text_delta":
      return withParts(appendText(turn.parts, "text", event.data.text, atMs));
    case "thinking_delta":
      return withParts(appendText(turn.parts, "thinking", event.data.text, atMs));
    case "stream_reset": {
      // The model call is made again, so the text of the failed one is void.
      const kept = turn.parts.findLastIndex(
        (part) => part.kind !== "text" && part.kind !== "thinking",
      );
      return withParts(turn.parts.slice(0, kept + 1));
    }
    case "tool_started":
      return withParts(
        append(turn.parts, {
          kind: "tool",
          callId: event.data.call_id,
          name: event.data.name,
          args: event.data.args_json,
          output: "",
          state: "running",
          atMs,
          endedAtMs: null,
        }),
      );
    case "tool_output_delta":
      return withParts(
        updateTool(turn.parts, event.data.call_id, (tool) => ({
          ...tool,
          output: tool.output + event.data.chunk,
        })),
      );
    case "tool_finished": {
      const { call_id, blocked } = event.data;
      return withParts(
        endWaiting(
          updateTool(turn.parts, call_id, (tool) => ({
            ...tool,
            state: blocked ? "failed" : "completed",
            endedAtMs: atMs,
          })),
          call_id,
          blocked ? "declined" : "resolved",
          atMs,
        ),
      );
    }
    case "confirm_requested":
      return withParts(
        append(turn.parts, {
          kind: "approval",
          callId: event.data.call_id,
          tool: event.data.tool,
          args: event.data.args_json,
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "question_requested":
      return withParts(
        append(turn.parts, {
          kind: "question",
          callId: event.data.call_id,
          question: event.data.question,
          options: event.data.options,
          answer: null,
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "secret_requested":
      return withParts(
        append(turn.parts, {
          kind: "secret",
          callId: event.data.call_id,
          key: event.data.key,
          prompt: event.data.prompt,
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "turn_finished":
      return {
        ...turn,
        usage: {
          inputTokens: event.data.input_tokens,
          outputTokens: event.data.output_tokens,
          cachedInputTokens: event.data.cache_read_tokens,
        },
      };
    case "turn_settled":
      return settle(turn, event.data, atMs);
    default:
      return turn;
  }
}

export const steerFalqTurn = (turn: FalqTurnState, prompt: FalqPrompt): FalqTurnState => ({
  ...turn,
  parts: append(turn.parts, { kind: "steer", prompt, atMs: prompt.atMs }),
});

// ---- history ----

/** Falq does not say when a steer arrived, so it goes before the answer that took it into account. */
function insertSteers(
  turn: FalqTurnState,
  steers: ReadonlyArray<FalqPrompt>,
  finalText: string,
): FalqTurnState {
  if (steers.length === 0) return turn;
  const said = separateSteeredText(turn.parts, finalText);
  const at = said.at(-1)?.kind === "text" ? said.length - 1 : said.length;
  const parts = steers.map((prompt) => ({ kind: "steer" as const, prompt, atMs: prompt.atMs }));
  return { ...turn, parts: said.toSpliced(at, 0, ...parts) };
}

/** `turn` with the steers Falq stored for it, when this client saw none of them being sent. */
export function restoreFalqSteers(
  turn: FalqTurnState,
  stored: ReadonlyArray<FalqStoredEvent>,
): FalqTurnState {
  const known = readStoredTurns(stored).get(turn.id);
  return known === undefined || turn.parts.some((part) => part.kind === "steer")
    ? turn
    : insertSteers(turn, known.steers, known.answer?.text ?? "");
}

interface StoredTurn {
  readonly id: string;
  prompt: FalqPrompt | null;
  readonly steers: Array<FalqPrompt>;
  answer: FalqStoredEvent | null;
}

/** Stored ids are `<turn>:u`, `<turn>:s<n>` and `<turn>:a`. */
function readStoredTurns(events: ReadonlyArray<FalqStoredEvent>): Map<string, StoredTurn> {
  const turns = new Map<string, StoredTurn>();
  for (const event of events) {
    const split = event.id.lastIndexOf(":");
    const id = split > 0 ? event.id.slice(0, split) : event.id;
    const role = split > 0 ? event.id.slice(split + 1) : "";
    let turn = turns.get(id);
    if (turn === undefined) {
      turn = { id, prompt: null, steers: [], answer: null };
      turns.set(id, turn);
    }
    if (event.author !== "user") {
      turn.answer = event;
      continue;
    }
    const steer = /^s\d+$/.test(role);
    const prompt: FalqPrompt = {
      messageId: steer ? event.id : falqUserMessageId(event.thread_id, id),
      text: event.text,
      attachments: [],
      atMs: event.created_at,
    };
    if (steer) turn.steers.push(prompt);
    else turn.prompt = prompt;
  }
  return turns;
}

/** One event of the channel's held history, with the offset that shows whether any is missing. */
export interface FalqChannelEvent {
  readonly event: FalqEvent;
  readonly offset: number;
}

/**
 * The thread's turns as history tells them. Falq stores each finished turn's messages and holds
 * only the newest live events, so those add tool calls and reasoning to recent turns.
 *
 * `rest` is the events after the last settled turn: they belong to a turn still running.
 */
export function readFalqHistory(input: {
  readonly stored: ReadonlyArray<FalqStoredEvent>;
  readonly held: ReadonlyArray<FalqChannelEvent>;
  /** What this client knows of prompts it sent, which carries more than Falq stores. */
  readonly prompts: ReadonlyMap<string, FalqPrompt>;
  /** When the thread was made, for turns whose own time Falq did not keep. */
  readonly createdAtMs: number;
}): {
  readonly turns: ReadonlyArray<FalqTurnState>;
  readonly rest: ReadonlyArray<FalqChannelEvent>;
} {
  const stored = readStoredTurns(input.stored);
  const live = new Map<string, ReadonlyArray<FalqChannelEvent>>();
  const failedAfter = new Map<string, Array<string>>();
  let segment: Array<FalqChannelEvent> = [];
  // Without the channel's first event, its first turn's beginning is missing too.
  let whole = (input.held[0]?.offset ?? 1) <= 1;
  let previous = "";
  for (const held of input.held) {
    segment.push(held);
    if (held.event.event !== "turn_settled") continue;
    const id = held.event.data.turn_id;
    if (!stored.has(id) && !live.has(id)) {
      const after = failedAfter.get(previous) ?? [];
      after.push(id);
      failedAfter.set(previous, after);
      live.set(id, segment);
    } else if (whole || !stored.has(id)) {
      live.set(id, segment);
    }
    whole = true;
    previous = id;
    segment = [];
  }

  const turns: Array<FalqTurnState> = [];
  let lastAtMs = input.createdAtMs;
  const add = (id: string) => {
    const known = stored.get(id);
    const sent = input.prompts.get(id);
    const prompt = sent ?? known?.prompt ?? null;
    const startedAtMs = prompt?.atMs ?? lastAtMs;
    const endedAtMs = known?.answer?.created_at ?? startedAtMs;
    let turn = newFalqTurn(id, turns.length + 1, "running", prompt, startedAtMs);
    for (const { event } of live.get(id) ?? []) {
      if (event.event === "turn_settled") {
        turn = insertSteers(turn, known?.steers ?? [], event.data.text);
      }
      turn = applyFalqTurnEvent(turn, event, endedAtMs);
    }
    if (turn.status === "running" || turn.status === "waiting") {
      const text = known?.answer?.text ?? "";
      turn = settle(
        insertSteers(turn, known?.steers ?? [], text),
        { phase: "done", text, error: "" },
        endedAtMs,
      );
    }
    turns.push(turn);
    lastAtMs = endedAtMs;
    for (const failed of failedAfter.get(id) ?? []) add(failed);
  };
  for (const failed of failedAfter.get("") ?? []) add(failed);
  for (const id of stored.keys()) add(id);
  return { turns, rest: segment };
}
