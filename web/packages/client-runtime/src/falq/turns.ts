/**
 * A Falq thread's turns, rebuilt from its stored timeline and its live event channel.
 *
 * Everything here is immutable: a part that did not change keeps its identity, so what to send a
 * subscriber falls out of comparing two versions of a turn.
 */
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@falq/contracts/composerContext";
import type {
  OrchestrationV2CheckpointFileSummary,
  OrchestrationV2RunStatus,
} from "@falq/contracts/orchestrationV2";

import { falqUserMessageId, isOpenRun, normalizeIsoDateTime } from "./mapping.ts";
import {
  decodeFalqEvent,
  type FalqDeferredTurnWork,
  type FalqEvent,
  type FalqPendingCard,
  type FalqSecretRequestField,
  type FalqTurnItem,
  parseFalqSecretRequestFields,
  readJsonRecord,
  readJsonStrings,
} from "./wire.ts";

export interface FalqPrompt {
  readonly messageId: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
  readonly atMs: number;
  readonly seq?: number;
  /** The thread that handed its findings back with this message, which the user did not write. */
  readonly mergedFrom?: FalqMergeSource;
}

export interface FalqMergeSource {
  readonly threadId: string;
  /** Empty when Falq did not say. */
  readonly harness: string;
}

type RequestState = "pending" | "resolved" | "declined" | "cancelled";

export type FalqTurnPart =
  | {
      readonly kind: "text" | "thinking";
      readonly text: string;
      readonly open: boolean;
      readonly atMs: number;
      /** When it last grew or was ended. */
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "tool";
      readonly callId: string;
      readonly name: string;
      readonly args: string;
      readonly diffStr?: string;
      readonly output: string;
      readonly state: "running" | "completed" | "failed" | "cancelled";
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "approval";
      readonly callId: string;
      readonly tool: string;
      readonly args: string;
      readonly requestKind?: string;
      readonly state: RequestState;
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "question";
      readonly callId: string;
      readonly question: string;
      readonly options: ReadonlyArray<string>;
      /** What the user answered, by question id. */
      readonly answers: Readonly<Record<string, unknown>> | null;
      readonly state: RequestState;
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "secret";
      readonly callId: string;
      readonly key: string;
      readonly prompt: string;
      readonly url?: string;
      readonly placeholder?: string;
      readonly delivery?: string;
      readonly fields?: ReadonlyArray<FalqSecretRequestField>;
      readonly state: RequestState;
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "link";
      readonly callId: string;
      readonly url?: string;
      readonly reason: string;
      readonly environmentId?: string;
      readonly label?: string;
      readonly hint?: string;
      readonly requestedAccess?: string;
      readonly state: RequestState | "failed";
      readonly linkedEnvironmentId?: string;
      readonly linkedLabel?: string;
      readonly linkedAccess?: string;
      readonly failure?: string;
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "handoff_request";
      readonly callId: string;
      readonly environmentId?: string;
      readonly label?: string;
      readonly projectId?: string;
      readonly continuationPrompt?: string;
      readonly state: RequestState;
      readonly acceptedEnvironmentId?: string;
      readonly acceptedLabel?: string;
      readonly acceptedHandoffId?: string;
      readonly failure?: string;
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "mcp_sign_in";
      readonly callId: string;
      readonly server: string;
      readonly requested: boolean;
      readonly atMs: number;
      readonly seq?: number;
    }
  | {
      readonly kind: "steer";
      readonly prompt: FalqPrompt;
      readonly atMs: number;
      readonly seq?: number;
    }
  | {
      /** The history before this was replaced with a summary of it. */
      readonly kind: "compaction";
      readonly summary: string;
      readonly beforeTokens: number;
      readonly afterTokens: number;
      readonly open?: boolean;
      readonly atMs: number;
      readonly endedAtMs?: number | null;
      readonly seq?: number;
    }
  | {
      readonly kind: "proposed_plan";
      readonly planId: string;
      readonly markdown: string;
      readonly title?: string;
      readonly open: boolean;
      readonly atMs: number;
      readonly endedAtMs: number | null;
      readonly seq?: number;
    }
  | {
      /** The conversation handed off from one harness/model to another. */
      readonly kind: "handoff";
      readonly id: string;
      readonly fromHarness: string;
      readonly fromModel: string;
      readonly toHarness: string;
      readonly toModel: string;
      readonly status: "pending" | "completed" | "failed";
      readonly summary: string;
      readonly atMs: number;
      readonly seq?: number;
    }
  | {
      readonly kind: "notification";
      readonly summary: string;
      readonly detail?: string;
      readonly outcome: "completed" | "failed" | "cancelled";
      readonly sourceKind: "system" | "background_task" | "monitor";
      readonly atMs: number;
      readonly seq?: number;
    }
  | {
      readonly kind: "checkpoint";
      readonly checkpointId: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly additions: number; readonly deletions: number }>;
      readonly atMs: number;
      readonly seq?: number;
    }
  | {
      readonly kind: "run_interrupt_request";
      readonly message: string;
      readonly atMs: number;
      readonly seq?: number;
    }
  | {
      readonly kind: "thread_created";
      readonly targetThreadId: string;
      readonly targetRunId: string | null;
      readonly targetHarness: string;
      readonly targetModel: string;
      readonly atMs: number;
      readonly seq?: number;
    };

export type FalqRequestPart = Extract<
  FalqTurnPart,
  { readonly kind: "approval" | "question" | "secret" | "link" | "handoff_request" }
>;

export interface FalqTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
}

/** How full the model's context was after its newest answer. */
export interface FalqContextUsage {
  readonly usedTokens: number;
  readonly atMs: number;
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
  readonly errorCode: string | null;
  readonly resetAt: string | null;
  /** Why the turn was interrupted; null for one a person stopped, and for any other. */
  readonly stopReason: string | null;
  readonly usage: FalqTurnUsage | null;
  readonly context: FalqContextUsage | null;
  /** The files the turn changed, once read. */
  readonly files: ReadonlyArray<OrchestrationV2CheckpointFileSummary> | null;
  /** Harness, model and reasoning effort recorded for this turn; null falls back to thread's. */
  readonly harness: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  /** True once `turn_finished` or `turn_settled` arrived, so the UI leaves "Thinking" immediately. */
  readonly turnEnded: boolean;
  /** True when the turn settled with a proposed plan (`has_proposed_plan` or `proposed_plan` item). */
  readonly hasProposedPlan: boolean;
  /** Deferred work metadata when Blood omitted older turn tool/thinking items until unfolded. */
  readonly deferredWork?: FalqDeferredTurnWork | null;
}

/**
 * Minimum positive SQLite sequence number belonging to `turn` across its prompt, deferred work,
 * and parts (or `0` when the turn has no stored sequence numbers yet).
 */
export function turnMinSeq(turn: FalqTurnState): number {
  let min = 0;
  const consider = (seq: number | undefined) => {
    if (seq !== undefined && seq > 0 && (min === 0 || seq < min)) min = seq;
  };
  consider(turn.prompt?.seq);
  consider(turn.deferredWork?.first_seq);
  for (const part of turn.parts) consider(part.seq);
  return min;
}

/**
 * Maximum positive SQLite sequence number belonging to `turn` across its prompt, deferred work,
 * and parts (or `0` when the turn has no stored sequence numbers yet).
 */
export function turnMaxSeq(turn: FalqTurnState): number {
  let max = 0;
  const consider = (seq: number | undefined) => {
    if (seq !== undefined && seq > max) max = seq;
  };
  consider(turn.prompt?.seq);
  consider(turn.deferredWork?.last_seq);
  for (const part of turn.parts) consider(part.seq);
  return max;
}

export const newFalqTurn = (
  id: string,
  ordinal: number,
  status: OrchestrationV2RunStatus,
  prompt: FalqPrompt | null,
  startedAtMs: number,
  meta?: {
    readonly harness?: string | null;
    readonly model?: string | null;
    readonly reasoningEffort?: string | null;
  },
): FalqTurnState => ({
  id,
  ordinal,
  status,
  prompt,
  parts: [],
  startedAtMs,
  completedAtMs: null,
  error: null,
  errorCode: null,
  resetAt: null,
  stopReason: null,
  usage: null,
  context: null,
  files: null,
  harness: meta?.harness ?? null,
  model: meta?.model ?? null,
  reasoningEffort: meta?.reasoningEffort ?? null,
  turnEnded: !isOpenRun(status),
  hasProposedPlan: false,
  deferredWork: null,
});

export const isRequestPart = (part: FalqTurnPart): part is FalqRequestPart =>
  part.kind === "approval" ||
  part.kind === "question" ||
  part.kind === "secret" ||
  part.kind === "link" ||
  part.kind === "handoff_request";

const replaceAt = <T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> =>
  items.map((existing, at) => (at === index ? item : existing));

/** Ends the text being streamed: only the newest part of a turn can still grow. */
function closeText(parts: ReadonlyArray<FalqTurnPart>, atMs: number): ReadonlyArray<FalqTurnPart> {
  const last = parts.at(-1);
  return last !== undefined && (last.kind === "text" || last.kind === "thinking") && last.open
    ? replaceAt(parts, parts.length - 1, {
        ...last,
        open: false,
        endedAtMs: Math.max(last.endedAtMs ?? last.atMs, atMs),
      })
    : parts;
}

const append = (parts: ReadonlyArray<FalqTurnPart>, part: FalqTurnPart) => [
  ...closeText(parts, part.atMs),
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
    return replaceAt(parts, parts.length - 1, {
      ...last,
      text: last.text + text,
      endedAtMs: Math.max(last.endedAtMs ?? last.atMs, atMs),
    });
  }
  return append(parts, { kind, text, open: true, atMs, endedAtMs: atMs });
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
  answers?: Readonly<Record<string, unknown>>,
): FalqTurnState {
  const parts = turn.parts.map((part) =>
    part.kind === "question" && part.callId === callId && answers !== undefined
      ? { ...part, answers }
      : part,
  );
  const ended = endWaiting(parts, callId, state, atMs);
  return { ...turn, status: openStatus(turn, ended), parts: ended };
}

export interface FalqLinkResolution {
  readonly linkedEnvironmentId?: string;
  readonly linkedLabel?: string;
  readonly linkedAccess?: string;
  readonly failure?: string;
}

export function answerFalqLinkRequest(
  turn: FalqTurnState,
  callId: string,
  state: Exclude<RequestState | "failed", "pending">,
  atMs: number,
  detail: FalqLinkResolution = {},
): FalqTurnState {
  const parts = turn.parts.map((part) =>
    part.kind === "link" && part.callId === callId
      ? {
          ...part,
          state,
          endedAtMs: atMs,
          ...(detail.linkedEnvironmentId !== undefined
            ? { linkedEnvironmentId: detail.linkedEnvironmentId }
            : {}),
          ...(detail.linkedLabel !== undefined ? { linkedLabel: detail.linkedLabel } : {}),
          ...(detail.linkedAccess !== undefined ? { linkedAccess: detail.linkedAccess } : {}),
          ...(detail.failure !== undefined ? { failure: detail.failure } : {}),
        }
      : part,
  );
  return { ...turn, status: openStatus(turn, parts), parts };
}

export interface FalqHandoffResolution {
  readonly acceptedEnvironmentId?: string;
  readonly acceptedLabel?: string;
  readonly acceptedHandoffId?: string;
  readonly failure?: string;
}

export function answerFalqHandoffRequest(
  turn: FalqTurnState,
  callId: string,
  state: Exclude<RequestState, "pending">,
  atMs: number,
  detail: FalqHandoffResolution = {},
): FalqTurnState {
  const parts = turn.parts.map((part) =>
    part.kind === "handoff_request" && part.callId === callId
      ? {
          ...part,
          state,
          endedAtMs: atMs,
          ...(detail.acceptedEnvironmentId !== undefined
            ? { acceptedEnvironmentId: detail.acceptedEnvironmentId }
            : {}),
          ...(detail.acceptedLabel !== undefined ? { acceptedLabel: detail.acceptedLabel } : {}),
          ...(detail.acceptedHandoffId !== undefined
            ? { acceptedHandoffId: detail.acceptedHandoffId }
            : {}),
          ...(detail.failure !== undefined ? { failure: detail.failure } : {}),
        }
      : part,
  );
  return { ...turn, status: openStatus(turn, parts), parts };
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
  data: {
    readonly phase: string;
    readonly text: string;
    readonly error: string;
    readonly errorCode?: string | undefined;
    readonly resetAt?: string | undefined;
    readonly stopReason?: string;
    readonly completedAtMs?: number;
    readonly hasProposedPlan?: boolean;
  },
  atMs: number,
): FalqTurnState {
  const settledAt =
    data.completedAtMs !== undefined && data.completedAtMs > 0 ? data.completedAtMs : atMs;
  const status = SETTLED_STATUS[data.phase] ?? "failed";
  const closed = closeText(turn.parts, settledAt);
  const separated = closed.some((part) => part.kind === "steer")
    ? separateSteeredText(closed, data.text)
    : closed;
  let parts = endWaiting(separated, null, "cancelled", settledAt).map((part) => {
    if (part.kind === "tool" && part.state === "running") {
      return {
        ...part,
        state: status === "completed" ? ("completed" as const) : ("cancelled" as const),
        endedAtMs: settledAt,
      };
    }
    if (part.kind === "compaction" && part.open === true) {
      return { ...part, open: false, endedAtMs: settledAt };
    }
    return part;
  });
  // The final text can carry a note that was never streamed, or be all there is of a turn whose
  // stream this client missed.
  const last = parts.at(-1);
  if (data.text !== "" && status === "completed") {
    if (last?.kind !== "text") {
      parts = [
        ...parts,
        { kind: "text", text: data.text, open: false, atMs: settledAt, endedAtMs: settledAt },
      ];
    } else if (last.text !== data.text && data.text.startsWith(last.text)) {
      parts = parts.with(-1, { ...last, text: data.text });
    }
  }
  const errorCode =
    status === "failed" ? (data.errorCode?.trim() || turn.errorCode || null) : null;
  const resetAt =
    status === "failed" ? (normalizeIsoDateTime(data.resetAt) ?? turn.resetAt ?? null) : null;
  return {
    ...turn,
    status,
    parts,
    completedAtMs: settledAt,
    error: status === "failed" ? (data.error === "" ? "The turn failed." : data.error) : null,
    errorCode,
    resetAt,
    stopReason: status === "interrupted" ? (data.stopReason ?? null) : null,
    turnEnded: true,
    hasProposedPlan: turn.hasProposedPlan || data.hasProposedPlan === true,
  };
}

const TURN_EVENTS: ReadonlySet<FalqEvent["event"]> = new Set([
  "text_delta",
  "thinking_delta",
  "tool_output_delta",
  "stream_reset",
  "tool_started",
  "tool_finished",
  "step_finished",
  "turn_finished",
  "confirm_requested",
  "question_requested",
  "secret_requested",
  "proposed_plan",
  "link_requested",
  "handoff_requested",
  "mcp_sign_in_requested",
  "request_resolved",
  "card_resolved",
  "turn_cancelled",
  "turn_steered",
  "compaction_started",
  "compaction_completed",
  "context_handoff",
  "turn_settled",
]);
/** Whether the event tells of a turn, where the thread's channel also carries its queue and more. */
export const isFalqTurnEvent = ({ event }: FalqEvent) => TURN_EVENTS.has(event);

const usageOf = (usage: {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
}): FalqTurnUsage => ({
  inputTokens: usage.input_tokens,
  outputTokens: usage.output_tokens,
  cachedInputTokens: usage.cache_read_tokens,
});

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
      // The timeline can already hold a call whose event is still on its way.
      if (
        turn.parts.some(
          (part) =>
            part.kind === "tool" && part.callId === event.data.call_id && part.state === "running",
        )
      ) {
        return turn;
      }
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
      const { call_id, blocked, output } = event.data;
      const withTool = updateTool(turn.parts, call_id, (tool) => ({
        ...tool,
        output: output === "" || tool.output.length > output.length ? tool.output : output,
        state: blocked ? "failed" : "completed",
        endedAtMs: atMs,
      }));
      const withAnswers = blocked
        ? withTool
        : withTool.map((part) =>
            part.kind === "question" && part.callId === call_id && part.answers === null
              ? { ...part, answers: parseQuestionAnswers(output) }
              : part,
          );
      return withParts(endWaiting(withAnswers, call_id, blocked ? "declined" : "resolved", atMs));
    }
    case "confirm_requested":
      if (
        turn.parts.some(
          (part) => part.kind === "approval" && part.callId === event.data.call_id,
        )
      ) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "approval",
          callId: event.data.call_id,
          tool: event.data.tool,
          args: event.data.args_json,
          ...(event.data.request_kind !== undefined
            ? { requestKind: event.data.request_kind }
            : {}),
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "question_requested":
      if (
        turn.parts.some(
          (part) => part.kind === "question" && part.callId === event.data.call_id,
        )
      ) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "question",
          callId: event.data.call_id,
          question: event.data.question,
          options: event.data.options,
          answers: null,
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "secret_requested":
      if (
        turn.parts.some(
          (part) => part.kind === "secret" && part.callId === event.data.call_id,
        )
      ) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "secret",
          callId: event.data.call_id,
          key: event.data.key,
          prompt: event.data.prompt,
          ...(event.data.url !== undefined ? { url: event.data.url } : {}),
          ...(event.data.placeholder !== undefined ? { placeholder: event.data.placeholder } : {}),
          ...(event.data.delivery !== undefined ? { delivery: event.data.delivery } : {}),
          ...(event.data.fields !== undefined ? { fields: event.data.fields } : {}),
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "proposed_plan": {
      const planId = event.data.plan_id || `${turn.id}:plan`;
      const existingIndex = turn.parts.findLastIndex(
        (part) => part.kind === "proposed_plan" && part.planId === planId,
      );
      const nextPart: FalqTurnPart = {
        kind: "proposed_plan",
        planId,
        markdown: event.data.markdown,
        ...(event.data.title !== undefined ? { title: event.data.title } : {}),
        open: event.data.open,
        atMs: existingIndex === -1 ? atMs : turn.parts[existingIndex]!.atMs,
        endedAtMs: event.data.open ? null : atMs,
      };
      const parts =
        existingIndex === -1
          ? append(turn.parts, nextPart)
          : replaceAt(turn.parts, existingIndex, nextPart);
      return { ...withParts(parts), hasProposedPlan: true };
    }
    case "link_requested":
      if (
        turn.parts.some(
          (part) => part.kind === "link" && part.callId === event.data.call_id,
        )
      ) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "link",
          callId: event.data.call_id,
          ...(event.data.url !== undefined ? { url: event.data.url } : {}),
          reason: event.data.reason,
          ...(event.data.environment_id !== undefined
            ? { environmentId: event.data.environment_id }
            : {}),
          ...(event.data.label !== undefined ? { label: event.data.label } : {}),
          ...(event.data.hint !== undefined ? { hint: event.data.hint } : {}),
          ...(event.data.requested_access !== undefined
            ? { requestedAccess: event.data.requested_access }
            : {}),
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "handoff_requested":
      if (
        turn.parts.some(
          (part) => part.kind === "handoff_request" && part.callId === event.data.call_id,
        )
      ) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "handoff_request",
          callId: event.data.call_id,
          ...(event.data.environment_id !== undefined
            ? { environmentId: event.data.environment_id }
            : {}),
          ...(event.data.label !== undefined ? { label: event.data.label } : {}),
          ...(event.data.project_id !== undefined ? { projectId: event.data.project_id } : {}),
          ...(event.data.continuation_prompt !== undefined
            ? { continuationPrompt: event.data.continuation_prompt }
            : {}),
          state: "pending",
          atMs,
          endedAtMs: null,
        }),
      );
    case "mcp_sign_in_requested":
      if (
        event.data.call_id !== "" &&
        turn.parts.some(
          (part) => part.kind === "mcp_sign_in" && part.callId === event.data.call_id,
        )
      ) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "mcp_sign_in",
          callId: event.data.call_id || `${turn.id}:mcp_sign_in:${event.data.server}`,
          server: event.data.server,
          requested: event.data.requested,
          atMs,
        }),
      );
    case "request_resolved":
      return withParts(endWaiting(turn.parts, event.data.call_id, "resolved", atMs));
    case "card_resolved": {
      const {
        call_id,
        kind,
        status,
        linked_environment_id,
        linked_label,
        linked_access,
        accepted_environment_id,
        accepted_label,
        accepted_handoff_id,
        failure,
      } = event.data;
      if (
        kind === "link" ||
        turn.parts.some((part) => part.kind === "link" && part.callId === call_id)
      ) {
        const linkState: Exclude<RequestState | "failed", "pending"> =
          status === "declined"
            ? "declined"
            : status === "cancelled"
              ? "cancelled"
              : status === "failed"
                ? "failed"
                : "resolved";
        return answerFalqLinkRequest(turn, call_id, linkState, atMs, {
          ...(linked_environment_id !== undefined
            ? { linkedEnvironmentId: linked_environment_id }
            : {}),
          ...(linked_label !== undefined ? { linkedLabel: linked_label } : {}),
          ...(linked_access !== undefined ? { linkedAccess: linked_access } : {}),
          ...(failure !== undefined ? { failure } : {}),
        });
      }
      if (
        kind === "handoff" ||
        turn.parts.some((part) => part.kind === "handoff_request" && part.callId === call_id)
      ) {
        const handoffState: Exclude<RequestState, "pending"> =
          status === "declined"
            ? "declined"
            : status === "cancelled"
              ? "cancelled"
              : "resolved";
        return answerFalqHandoffRequest(turn, call_id, handoffState, atMs, {
          ...(accepted_environment_id !== undefined
            ? { acceptedEnvironmentId: accepted_environment_id }
            : {}),
          ...(accepted_label !== undefined ? { acceptedLabel: accepted_label } : {}),
          ...(accepted_handoff_id !== undefined ? { acceptedHandoffId: accepted_handoff_id } : {}),
          ...(failure !== undefined ? { failure } : {}),
        });
      }
      const genericState: Exclude<RequestState, "pending"> =
        status === "declined" ? "declined" : status === "cancelled" ? "cancelled" : "resolved";
      return withParts(endWaiting(turn.parts, call_id, genericState, atMs));
    }
    case "step_finished": {
      const { usage, cumulative } = event.data;
      return {
        ...turn,
        usage: usageOf(cumulative),
        context: { usedTokens: usage.input_tokens + usage.output_tokens, atMs },
      };
    }
    case "turn_finished":
      return {
        ...turn,
        parts: closeText(turn.parts, atMs),
        usage: usageOf(event.data),
        turnEnded: true,
      };
    case "compaction_started": {
      if (turn.parts.some((part) => part.kind === "compaction" && part.open === true)) {
        return turn;
      }
      return withParts(
        append(turn.parts, {
          kind: "compaction",
          summary: "",
          beforeTokens: 0,
          afterTokens: 0,
          open: true,
          atMs,
          endedAtMs: null,
        }),
      );
    }
    case "compaction_completed": {
      const openIndex = turn.parts.findLastIndex(
        (part) => part.kind === "compaction" && part.open === true,
      );
      if (openIndex !== -1) {
        const existing = turn.parts[openIndex];
        if (existing?.kind === "compaction") {
          return withParts(
            replaceAt(turn.parts, openIndex, {
              ...existing,
              summary: event.data.summary,
              beforeTokens: event.data.before_tokens,
              afterTokens: event.data.after_tokens,
              open: false,
              endedAtMs: atMs,
            }),
          );
        }
      }
      return withParts(
        append(turn.parts, {
          kind: "compaction",
          summary: event.data.summary,
          beforeTokens: event.data.before_tokens,
          afterTokens: event.data.after_tokens,
          open: false,
          atMs,
          endedAtMs: atMs,
        }),
      );
    }
    case "context_handoff":
      return withParts(
        append(turn.parts, {
          kind: "handoff",
          id: `${turn.id}:handoff:${atMs}`,
          fromHarness: event.data.from_harness,
          fromModel: event.data.from_model,
          toHarness: event.data.to_harness,
          toModel: event.data.to_model,
          status:
            event.data.status === "failed"
              ? "failed"
              : event.data.status === "pending"
                ? "pending"
                : "completed",
          summary: event.data.summary,
          atMs,
        }),
      );
    case "turn_steered": {
      const { turn_id, text, created_at } = event.data;
      return steerFalqTurn(turn, {
        messageId: `${turn_id}:steer:${created_at}`,
        text,
        attachments: [],
        atMs: created_at,
      });
    }
    case "turn_settled":
      return settle(
        turn,
        {
          phase: event.data.phase,
          text: event.data.text,
          error: event.data.error,
          ...(event.data.error_code !== undefined ? { errorCode: event.data.error_code } : {}),
          ...(event.data.reset_at !== undefined ? { resetAt: event.data.reset_at } : {}),
          ...(event.data.completed_at > 0 ? { completedAtMs: event.data.completed_at } : {}),
          hasProposedPlan: event.data.has_proposed_plan,
        },
        atMs,
      );
    default:
      return turn;
  }
}

export const steerFalqTurn = (turn: FalqTurnState, prompt: FalqPrompt): FalqTurnState => ({
  ...turn,
  parts: append(turn.parts, { kind: "steer", prompt, atMs: prompt.atMs }),
});

// ---- history ----

/** The tools whose calls ask the user something, which the app shows as cards. */
const INTERACTIVE_ASK_TOOLS = new Set(["ask_user", "ask_question"]);
const INTERACTIVE_SECRET_TOOLS = new Set(["ask_secret", "request_secret"]);

/**
 * Strips any MCP or harness namespace prefix (`mcp__<server>__<tool>`, `<server>:<tool>`,
 * `<server>.<tool>`, `<server>/<tool>`) and returns the canonical interactive tool kind,
 * or `null` when the tool is not an interactive request card tool.
 */
export function canonicalInteractiveToolName(name: string): "ask_user" | "ask_secret" | null {
  let base = name.trim().toLowerCase();
  if (base === "") return null;
  if (base.startsWith("mcp tool ")) {
    base = base.slice(9).trim();
  }
  const doubleUnderscore = base.lastIndexOf("__");
  if (doubleUnderscore !== -1 && doubleUnderscore + 2 < base.length) {
    base = base.slice(doubleUnderscore + 2);
  }
  for (const sep of [":", ".", "/"] as const) {
    const idx = base.lastIndexOf(sep);
    if (idx !== -1 && idx + 1 < base.length) {
      base = base.slice(idx + 1);
    }
  }
  if (INTERACTIVE_ASK_TOOLS.has(base)) return "ask_user";
  if (INTERACTIVE_SECRET_TOOLS.has(base)) return "ask_secret";
  return null;
}

/** Whether `name` is an inline visualization or interactive card tool never deferred by Blood. */
export function isAlwaysInlineCardTool(name: string): boolean {
  if (canonicalInteractiveToolName(name) !== null) return true;
  let base = name.trim().toLowerCase();
  if (base.startsWith("mcp tool ")) base = base.slice(9).trim();
  const du = base.lastIndexOf("__");
  if (du !== -1 && du + 2 < base.length) base = base.slice(du + 2);
  for (const sep of [":", ".", "/"] as const) {
    const idx = base.lastIndexOf(sep);
    if (idx !== -1 && idx + 1 < base.length) base = base.slice(idx + 1);
  }
  return base === "html_render" || base === "send_to_user";
}

export const FALQ_QUESTION_ID = "answer";

/** Parses JSON multi-field form answers into a structured map, or wraps plain text under `answer`. */
function parseQuestionAnswers(output: string): Readonly<Record<string, unknown>> {
  const parsed = readJsonRecord(output);
  return Object.keys(parsed).length > 0 ? parsed : { [FALQ_QUESTION_ID]: output };
}

/** The card `tool` was, now that its result says how the user answered it. */
function answeredCard(tool: ToolPart): FalqTurnPart {
  const args = readJsonRecord(tool.args);
  const { callId, atMs, endedAtMs, seq } = tool;
  const seqField = seq !== undefined && seq > 0 ? { seq } : {};
  if (canonicalInteractiveToolName(tool.name) === "ask_secret") {
    const { key, prompt, url, placeholder, delivery } = args;
    const fields = parseFalqSecretRequestFields(args.fields);
    const state = readJsonRecord(tool.output).ok === true ? "resolved" : "declined";
    return {
      kind: "secret",
      callId,
      key: typeof key === "string" ? key : "",
      prompt: typeof prompt === "string" ? prompt : "",
      ...(typeof url === "string" && url !== "" ? { url } : {}),
      ...(typeof placeholder === "string" && placeholder !== "" ? { placeholder } : {}),
      ...(typeof delivery === "string" && delivery !== "" ? { delivery } : {}),
      ...(fields !== undefined ? { fields } : {}),
      state,
      atMs,
      endedAtMs,
      ...seqField,
    };
  }
  return {
    kind: "question",
    callId,
    question: typeof args.question === "string" ? args.question : "",
    options: Array.isArray(args.options)
      ? args.options.filter((option): option is string => typeof option === "string")
      : [],
    answers: parseQuestionAnswers(tool.output),
    state: "resolved",
    atMs,
    endedAtMs,
    ...seqField,
  };
}

interface StoredTurn {
  readonly id: string;
  readonly items: Array<FalqTurnItem>;
  /** From before Falq kept a timeline, or copied by a fork: messages only, and long over. */
  readonly messagesOnly: boolean;
}

const ITEM_SUFFIX = ":item";

/**
 * Items by turn, in the order the turns ran. A message from before the timeline is stored as
 * `<turn>:<u|sN|a>:item` and names no turn. A fork's copies are named after the fork alone, so
 * there each message of the user begins another turn.
 */
function groupItems(items: ReadonlyArray<FalqTurnItem>): Map<string, StoredTurn> {
  const turns = new Map<string, StoredTurn>();
  let current: StoredTurn | undefined;
  for (const item of items) {
    let id = item.turn_id;
    if (id === "") {
      const source = item.id.endsWith(ITEM_SUFFIX)
        ? item.id.slice(0, -ITEM_SUFFIX.length)
        : item.id;
      const named = /^(turn:.+):(?:u|a|s\d+)$/s.exec(source)?.[1];
      id = named ?? (item.kind === "user" || current === undefined ? source : current.id);
    }
    current = turns.get(id);
    if (current === undefined) {
      current = { id, items: [], messagesOnly: item.turn_id === "" };
      turns.set(id, current);
    }
    current.items.push(item);
  }
  return turns;
}

interface HistoryContext {
  /** What this client knows of prompts it sent, which carries more than Falq stores. */
  readonly prompts: ReadonlyMap<string, FalqPrompt>;
  /** Stored files by blob id. */
  readonly attachments: ReadonlyMap<string, ChatAttachment>;
  /** Steers this client knows by the turn they went to, so that they keep their message ids. */
  readonly steers: (turnId: string) => ReadonlyArray<FalqPrompt>;
}

const readMeta = (item: FalqTurnItem) => readJsonRecord(item.meta_json);
const numberIn = (record: Readonly<Record<string, unknown>>, name: string) =>
  typeof record[name] === "number" ? record[name] : 0;
const textIn = (record: Readonly<Record<string, unknown>>, name: string): string | null => {
  const value = record[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
};

/** Strips raw `[Merged from ...]` bracket scaffolding from inter-agent merge-back user messages. */
function cleanMergeBackContent(raw: string): string {
  const match = /^\s*\[Merged from\s+([^\]]+)\]\s*/i.exec(raw);
  if (match === null) return raw;
  const body = raw
    .slice(match[0].length)
    .replace(/^\s*\*{1,2}\s*(?=[^\s*])/, "")
    .trim();
  if (body !== "") return body;
  const source = match[1]!.replace(/\*/g, "").trim();
  return source === "" ? raw.trim() : `Merged from ${source}`;
}

/** `turn` with what one stored item tells of it. */
function applyItem(
  turn: FalqTurnState,
  item: FalqTurnItem,
  context: HistoryContext,
): FalqTurnState {
  const atMs = item.created_at;
  const seqField = item.seq > 0 ? { seq: item.seq } : {};
  const withParts = (parts: ReadonlyArray<FalqTurnPart>): FalqTurnState => ({ ...turn, parts });
  const add = (part: FalqTurnPart) => withParts([...turn.parts, part]);
  const said = (kind: "text" | "thinking") =>
    item.content === ""
      ? turn
      : add({ kind, text: item.content, open: false, atMs, endedAtMs: atMs, ...seqField });
  switch (item.kind) {
    case "user":
    case "steer": {
      const meta = readMeta(item);
      const begins =
        item.kind === "user" &&
        turn.prompt === null &&
        turn.parts.every((part) => part.kind === "handoff");
      const attachments = readJsonStrings(item.attachment_ids_json).flatMap(
        (id) => context.attachments.get(id) ?? [],
      );
      const merged = meta.subagent_event === "merge_back";
      const childThreadId = merged ? textIn(meta, "child_thread_id") : null;
      const stored = {
        text: merged ? cleanMergeBackContent(item.content) : item.content,
        attachments,
        atMs,
        ...seqField,
        ...(childThreadId === null
          ? {}
          : {
              mergedFrom: { threadId: childThreadId, harness: textIn(meta, "harness") ?? "" },
            }),
      };
      if (begins) {
        const existingPrompt = context.prompts.get(turn.id);
        const prompt =
          existingPrompt !== undefined
            ? item.seq > 0 && existingPrompt.seq === undefined
              ? { ...existingPrompt, seq: item.seq }
              : existingPrompt
            : {
                ...stored,
                messageId: falqUserMessageId(item.thread_id, turn.id),
              };
        return {
          ...turn,
          prompt,
          // A merge names the agent of the thread it came from, not one this thread switched to.
          harness: (merged ? null : textIn(meta, "harness")) ?? turn.harness,
          model: (merged ? null : textIn(meta, "model")) ?? turn.model,
          reasoningEffort:
            textIn(meta, "reasoning_effort") ??
            textIn(meta, "thought_level") ??
            turn.reasoningEffort,
        };
      }
      const known = context.steers(turn.id).find((steer) => steer.text === item.content);
      const steerPrompt =
        known !== undefined
          ? item.seq > 0 && known.seq === undefined
            ? { ...known, seq: item.seq }
            : known
          : { ...stored, messageId: item.id };
      return add({ kind: "steer", prompt: steerPrompt, atMs, ...seqField });
    }
    case "thinking":
      return said("thinking");
    case "tool_call": {
      const diffStr = textIn(readMeta(item), "diff_str") ?? undefined;
      return add({
        kind: "tool",
        callId: item.call_id,
        name: item.name,
        args: item.content,
        ...(diffStr === undefined ? {} : { diffStr }),
        output: "",
        state: "running",
        atMs,
        endedAtMs: null,
        ...seqField,
      });
    }
    case "tool_result": {
      const index = turn.parts.findLastIndex(
        (part) => part.kind === "tool" && part.callId === item.call_id,
      );
      const tool = turn.parts[index];
      if (tool?.kind !== "tool") return turn;
      const done: ToolPart = {
        ...tool,
        output: item.content,
        state: readMeta(item).blocked === true ? "failed" : "completed",
        endedAtMs: atMs,
      };
      const asked = canonicalInteractiveToolName(done.name) !== null;
      return withParts(replaceAt(turn.parts, index, asked ? answeredCard(done) : done));
    }
    case "compaction": {
      const meta = readMeta(item);
      return add({
        kind: "compaction",
        summary: item.content,
        beforeTokens: numberIn(meta, "before_tokens"),
        afterTokens: numberIn(meta, "after_tokens"),
        open: false,
        atMs,
        endedAtMs: atMs,
        ...seqField,
      });
    }
    case "handoff": {
      const meta = readMeta(item);
      const rawStatus = textIn(meta, "status") ?? "completed";
      return add({
        kind: "handoff",
        id: item.id || `${turn.id}:handoff:${atMs}`,
        fromHarness: textIn(meta, "from_harness") ?? "",
        fromModel: textIn(meta, "from_model") ?? "",
        toHarness: textIn(meta, "to_harness") ?? "",
        toModel: textIn(meta, "to_model") ?? "",
        status:
          rawStatus === "failed" ? "failed" : rawStatus === "pending" ? "pending" : "completed",
        summary: item.content,
        atMs,
        ...seqField,
      });
    }
    case "proposed_plan": {
      const meta = readMeta(item);
      const planId = textIn(meta, "plan_id") ?? item.id ?? `${turn.id}:plan`;
      const title = textIn(meta, "title") ?? undefined;
      const markdown = item.content || textIn(meta, "markdown") || "";
      const open = meta.open === true;
      return {
        ...add({
          kind: "proposed_plan",
          planId,
          markdown,
          ...(title === undefined ? {} : { title }),
          open,
          atMs,
          endedAtMs: open ? null : atMs,
          ...seqField,
        }),
        hasProposedPlan: true,
      };
    }
    case "secret_request": {
      const meta = readMeta(item);
      const url = textIn(meta, "url") ?? undefined;
      const placeholder = textIn(meta, "placeholder") ?? undefined;
      const delivery = textIn(meta, "delivery") ?? undefined;
      const fields = parseFalqSecretRequestFields(meta.fields);
      const rawStatus = textIn(meta, "status") ?? textIn(meta, "secret_status") ?? "resolved";
      const state: RequestState =
        rawStatus === "pending"
          ? "pending"
          : rawStatus === "declined"
            ? "declined"
            : rawStatus === "cancelled"
              ? "cancelled"
              : "resolved";
      return add({
        kind: "secret",
        callId: item.call_id || item.id,
        key: textIn(meta, "key") ?? (item.name || "Secret"),
        prompt: item.content || textIn(meta, "prompt") || "",
        ...(url === undefined ? {} : { url }),
        ...(placeholder === undefined ? {} : { placeholder }),
        ...(delivery === undefined ? {} : { delivery }),
        ...(fields === undefined ? {} : { fields }),
        state,
        atMs,
        endedAtMs: state === "pending" ? null : atMs,
        ...seqField,
      });
    }
    case "link_request": {
      const meta = readMeta(item);
      const url = textIn(meta, "url") ?? undefined;
      const environmentId = textIn(meta, "environment_id") ?? undefined;
      const label = textIn(meta, "label") ?? undefined;
      const hint = textIn(meta, "hint") ?? undefined;
      const requestedAccess = textIn(meta, "requested_access") ?? undefined;
      const linkedEnvironmentId = textIn(meta, "linked_environment_id") ?? undefined;
      const linkedLabel = textIn(meta, "linked_label") ?? undefined;
      const linkedAccess = textIn(meta, "linked_access") ?? undefined;
      const failure = textIn(meta, "failure") ?? undefined;
      const rawStatus = textIn(meta, "status") ?? textIn(meta, "link_status") ?? "linked";
      const state: RequestState | "failed" =
        rawStatus === "pending"
          ? "pending"
          : rawStatus === "declined"
            ? "declined"
            : rawStatus === "cancelled"
              ? "cancelled"
              : rawStatus === "failed"
                ? "failed"
                : "resolved";
      return add({
        kind: "link",
        callId: item.call_id || item.id,
        ...(url === undefined ? {} : { url }),
        reason: item.content || textIn(meta, "reason") || "",
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(label === undefined ? {} : { label }),
        ...(hint === undefined ? {} : { hint }),
        ...(requestedAccess === undefined ? {} : { requestedAccess }),
        state,
        ...(linkedEnvironmentId === undefined ? {} : { linkedEnvironmentId }),
        ...(linkedLabel === undefined ? {} : { linkedLabel }),
        ...(linkedAccess === undefined ? {} : { linkedAccess }),
        ...(failure === undefined ? {} : { failure }),
        atMs,
        endedAtMs: state === "pending" ? null : atMs,
        ...seqField,
      });
    }
    case "handoff_request": {
      const meta = readMeta(item);
      const environmentId = textIn(meta, "environment_id") ?? undefined;
      const label = textIn(meta, "label") ?? undefined;
      const projectId = textIn(meta, "project_id") ?? undefined;
      const continuationPrompt = textIn(meta, "continuation_prompt") ?? undefined;
      const acceptedEnvironmentId = textIn(meta, "accepted_environment_id") ?? undefined;
      const acceptedLabel = textIn(meta, "accepted_label") ?? undefined;
      const acceptedHandoffId = textIn(meta, "accepted_handoff_id") ?? undefined;
      const failure = textIn(meta, "failure") ?? undefined;
      const rawStatus = textIn(meta, "status") ?? textIn(meta, "handoff_status") ?? "accepted";
      const state: RequestState =
        rawStatus === "pending"
          ? "pending"
          : rawStatus === "declined"
            ? "declined"
            : rawStatus === "cancelled"
              ? "cancelled"
              : "resolved";
      return add({
        kind: "handoff_request",
        callId: item.call_id || item.id,
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(label === undefined ? {} : { label }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(continuationPrompt === undefined ? {} : { continuationPrompt }),
        state,
        ...(acceptedEnvironmentId === undefined ? {} : { acceptedEnvironmentId }),
        ...(acceptedLabel === undefined ? {} : { acceptedLabel }),
        ...(acceptedHandoffId === undefined ? {} : { acceptedHandoffId }),
        ...(failure === undefined ? {} : { failure }),
        atMs,
        endedAtMs: state === "pending" ? null : atMs,
        ...seqField,
      });
    }
    case "mcp_sign_in": {
      const meta = readMeta(item);
      const server = textIn(meta, "server") ?? (item.name || item.content.trim());
      if (server === "") return turn;
      return add({
        kind: "mcp_sign_in",
        callId: item.call_id || item.id,
        server,
        requested: meta.requested !== false,
        atMs,
        ...seqField,
      });
    }
    case "notification": {
      const meta = readMeta(item);
      const summary = textIn(meta, "summary") ?? (item.content.trim() || "Background update");
      const detail = textIn(meta, "detail") ?? undefined;
      const rawOutcome = textIn(meta, "outcome");
      const outcome =
        rawOutcome === "failed" || rawOutcome === "cancelled" ? rawOutcome : "completed";
      const rawSrc = textIn(meta, "source_kind") ?? textIn(meta, "sourceKind");
      const sourceKind =
        rawSrc === "system" || rawSrc === "monitor" ? rawSrc : "background_task";
      return add({
        kind: "notification",
        summary,
        ...(detail === undefined ? {} : { detail }),
        outcome,
        sourceKind,
        atMs,
        ...seqField,
      });
    }
    case "checkpoint": {
      const meta = readMeta(item);
      const checkpointId = textIn(meta, "checkpoint_id") ?? textIn(meta, "checkpointId") ?? item.id;
      const rawFiles = Array.isArray(meta.files) ? meta.files : [];
      const files = rawFiles
        .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
        .map((f) => ({
          path: typeof f.path === "string" ? f.path : "",
          additions: typeof f.additions === "number" ? f.additions : 0,
          deletions: typeof f.deletions === "number" ? f.deletions : 0,
        }))
        .filter((f) => f.path !== "");
      return add({
        kind: "checkpoint",
        checkpointId,
        files,
        atMs,
        ...seqField,
      });
    }
    case "run_interrupt_request": {
      const meta = readMeta(item);
      const message = textIn(meta, "message") ?? (item.content.trim() || "Interrupt requested");
      return add({
        kind: "run_interrupt_request",
        message,
        atMs,
        ...seqField,
      });
    }
    case "thread_created": {
      const meta = readMeta(item);
      const targetThreadId =
        textIn(meta, "target_thread_id") ?? textIn(meta, "targetThreadId") ?? item.content.trim();
      if (targetThreadId === "") return turn;
      return add({
        kind: "thread_created",
        targetThreadId,
        targetRunId: textIn(meta, "target_run_id") ?? textIn(meta, "targetRunId"),
        targetHarness: textIn(meta, "target_harness") ?? textIn(meta, "harness") ?? "adk",
        targetModel: textIn(meta, "target_model") ?? textIn(meta, "model") ?? "default",
        atMs,
        ...seqField,
      });
    }
    case "error": {
      const meta = readMeta(item);
      const errorCode = textIn(meta, "error_code") ?? undefined;
      const resetAt = textIn(meta, "reset_at") ?? undefined;
      return settle(
        turn,
        {
          phase: phaseOf(item) ?? "failed",
          text: "",
          error: item.content,
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(resetAt !== undefined ? { resetAt } : {}),
        },
        atMs,
      );
    }
    default: {
      // The answer, or what was said on the way to it; old messages name their author instead.
      const next = said("text");
      const phase = phaseOf(item);
      return phase === null ? next : settle(next, { phase, text: "", error: "" }, atMs);
    }
  }
}

/** Shown for a turn that neither ended nor still runs. */
const CUT_OFF_REASON = "Falq stopped while this ran";

/** How the turn ended, which only its last item says. */
function phaseOf(item: FalqTurnItem): string | null {
  const { phase } = readMeta(item);
  return typeof phase === "string" ? phase : null;
}

/**
 * A turn with no end stored: its items up to the newest tool call or result, then the events after
 * that one. Text is stored a whole step at a time, so what follows is only in the events.
 */
function resumeTurn(
  turn: FalqTurnState,
  items: ReadonlyArray<FalqTurnItem>,
  events: ReadonlyArray<FalqEvent>,
  context: HistoryContext,
  nowMs: number,
): FalqTurnState {
  const boundary = items.findLastIndex(
    ({ kind }) => kind === "tool_call" || kind === "tool_result",
  );
  const last = items[boundary];
  const seen =
    last === undefined
      ? -1
      : events.findLastIndex(
          ({ event, data }) =>
            event === (last.kind === "tool_call" ? "tool_started" : "tool_finished") &&
            data.call_id === last.call_id,
        );
  const later = events.slice(seen + 1);
  const streams = later.some(({ event }) => event === "text_delta" || event === "thinking_delta");
  const hasLiveHandoff = later.some(({ event }) => event === "context_handoff");
  const steered = new Set(
    later.flatMap((event) => (event.event === "turn_steered" ? [event.data.text] : [])),
  );
  const kept = items.filter((item, index) => {
    if (index <= boundary || item.kind === "user") return true;
    if (item.kind === "handoff" && hasLiveHandoff) return false;
    if (item.kind === "steer") return !steered.has(item.content);
    // Events that do not reach back to the last tool call cannot replace what was stored since.
    return last !== undefined && seen === -1 ? true : !streams;
  });
  const stored = kept.reduce((next, item) => applyItem(next, item, context), turn);
  return later.reduce((next, event) => applyFalqTurnEvent(next, event, nowMs), stored);
}

/** Puts the cards Falq says still wait on `turn`, unless the turn shows them already. */
export function restoreFalqCards(
  turn: FalqTurnState,
  cards: ReadonlyArray<FalqPendingCard>,
): FalqTurnState {
  return cards.reduce((next, card) => {
    const known = next.parts.some(
      (part) =>
        (isRequestPart(part) && part.callId === card.call_id) ||
        (part.kind === "mcp_sign_in" && part.callId === card.call_id) ||
        (part.kind === "tool" && part.callId === card.call_id && part.state !== "running"),
    );
    if (known) return next;
    const event = decodeFalqEvent(
      card.kind === "approval" ? "confirm_requested" : `${card.kind}_requested`,
      { ...readJsonRecord(card.payload_json), call_id: card.call_id },
    );
    return event === null ? next : applyFalqTurnEvent(next, event, card.created_at);
  }, turn);
}

/**
 * The thread's turns as its timeline tells them, which has every finished turn in full. `held` is
 * the channel's newest events, for the turn still running and for one that ended just now.
 *
 * `rest` is the events of a turn the timeline did not have yet.
 */
export function readFalqHistory(
  input: HistoryContext & {
    readonly items: ReadonlyArray<FalqTurnItem>;
    readonly held: ReadonlyArray<FalqEvent>;
    /** The turns Falq has not finished. */
    readonly running: ReadonlySet<string>;
    readonly nowMs: number;
  },
): {
  readonly turns: ReadonlyArray<FalqTurnState>;
  readonly rest: ReadonlyArray<FalqEvent>;
} {
  const stored = groupItems(input.items);
  const settled = new Map<string, ReadonlyArray<FalqEvent>>();
  let segment: Array<FalqEvent> = [];
  for (const event of input.held) {
    segment.push(event);
    if (event.event !== "turn_settled") continue;
    settled.set(event.data.turn_id, segment);
    segment = [];
  }
  let rest: ReadonlyArray<FalqEvent> = segment;
  const turns: Array<FalqTurnState> = [];
  for (const { id, items, messagesOnly } of stored.values()) {
    const startedAtMs = items[0]?.created_at ?? 0;
    const turn = newFalqTurn(id, turns.length + 1, "running", null, startedAtMs);
    const endedAtMs = items.at(-1)?.created_at ?? startedAtMs;
    const events = settled.get(id) ?? (input.running.has(id) ? rest : null);
    if (messagesOnly || items.some((item) => phaseOf(item) !== null) || events === null) {
      const next = items.reduce((state, item) => applyItem(state, item, input), turn);
      // A turn with no end that no longer runs was cut off with the server.
      turns.push(
        next.completedAtMs === null
          ? settle(
              next,
              {
                phase: messagesOnly ? "done" : "cancelled",
                text: "",
                error: "",
                stopReason: CUT_OFF_REASON,
              },
              endedAtMs,
            )
          : next,
      );
      continue;
    }
    if (events === rest) rest = [];
    turns.push(resumeTurn(turn, items, events, input, input.nowMs));
  }
  // A turn can begin and end while its timeline is being read.
  const order = [...settled.keys()];
  const newest = order.findLastIndex((id) => stored.has(id));
  for (const id of order.slice(newest + 1)) {
    const turn = newFalqTurn(
      id,
      turns.length + 1,
      "running",
      input.prompts.get(id) ?? null,
      input.nowMs,
    );
    const ended = (settled.get(id) ?? []).reduce(
      (next, event) => applyFalqTurnEvent(next, event, input.nowMs),
      turn,
    );
    // One cancelled before it ran left nothing to show.
    if (ended.prompt !== null || ended.parts.length > 0) turns.push(ended);
  }
  return { turns, rest };
}
