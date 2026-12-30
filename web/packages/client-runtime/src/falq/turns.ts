/**
 * A Falq thread's turns, rebuilt from its stored timeline and its live event channel.
 * Everything here is immutable so unchanged parts keep identity.
 */
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@falq/contracts/composerContext";
import type { OrchestrationV2CheckpointFileSummary, OrchestrationV2RunStatus } from "@falq/contracts/orchestrationV2";
import { falqUserMessageId, isOpenRun, normalizeIsoDateTime } from "./mapping.ts";
import {
  decodeFalqEvent, type FalqDeferredTurnWork, type FalqEvent, type FalqPendingCard, type FalqSecretRequestField,
  type FalqTurnItem, parseFalqSecretRequestFields, readJsonRecord, readJsonStrings,
} from "./wire.ts";

export interface FalqMergeSource { readonly threadId: string; readonly harness: string; }
export interface FalqPrompt {
  readonly messageId: string; readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext; readonly atMs: number; readonly seq?: number;
  readonly mergedFrom?: FalqMergeSource;
}

type RequestState = "pending" | "resolved" | "declined" | "cancelled";

export type FalqTurnPart =
  | { readonly kind: "text" | "thinking"; readonly text: string; readonly open: boolean; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "tool"; readonly callId: string; readonly name: string; readonly args: string; readonly diffStr?: string; readonly output: string; readonly state: "running" | "completed" | "failed" | "cancelled"; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "approval"; readonly callId: string; readonly tool: string; readonly args: string; readonly requestKind?: string; readonly state: RequestState; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "question"; readonly callId: string; readonly question: string; readonly options: ReadonlyArray<string>; readonly answers: Readonly<Record<string, unknown>> | null; readonly state: RequestState; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "secret"; readonly callId: string; readonly key: string; readonly prompt: string; readonly url?: string; readonly placeholder?: string; readonly delivery?: string; readonly fields?: ReadonlyArray<FalqSecretRequestField>; readonly state: RequestState; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "link"; readonly callId: string; readonly url?: string; readonly reason: string; readonly environmentId?: string; readonly label?: string; readonly hint?: string; readonly requestedAccess?: string; readonly state: RequestState | "failed"; readonly linkedEnvironmentId?: string; readonly linkedLabel?: string; readonly linkedAccess?: string; readonly failure?: string; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "handoff_request"; readonly callId: string; readonly environmentId?: string; readonly label?: string; readonly projectId?: string; readonly continuationPrompt?: string; readonly state: RequestState; readonly acceptedEnvironmentId?: string; readonly acceptedLabel?: string; readonly acceptedHandoffId?: string; readonly failure?: string; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "mcp_sign_in"; readonly callId: string; readonly server: string; readonly requested: boolean; readonly atMs: number; readonly seq?: number }
  | { readonly kind: "steer"; readonly prompt: FalqPrompt; readonly atMs: number; readonly seq?: number }
  | { readonly kind: "compaction"; readonly summary: string; readonly beforeTokens: number; readonly afterTokens: number; readonly open?: boolean; readonly atMs: number; readonly endedAtMs?: number | null; readonly seq?: number }
  | { readonly kind: "proposed_plan"; readonly planId: string; readonly markdown: string; readonly title?: string; readonly open: boolean; readonly atMs: number; readonly endedAtMs: number | null; readonly seq?: number }
  | { readonly kind: "handoff"; readonly id: string; readonly fromHarness: string; readonly fromModel: string; readonly toHarness: string; readonly toModel: string; readonly status: "pending" | "completed" | "failed"; readonly summary: string; readonly atMs: number; readonly seq?: number }
  | { readonly kind: "notification"; readonly summary: string; readonly detail?: string; readonly outcome: "completed" | "failed" | "cancelled"; readonly sourceKind: "system" | "background_task" | "monitor"; readonly atMs: number; readonly seq?: number }
  | { readonly kind: "checkpoint"; readonly checkpointId: string; readonly files: ReadonlyArray<{ readonly path: string; readonly additions: number; readonly deletions: number }>; readonly atMs: number; readonly seq?: number }
  | { readonly kind: "run_interrupt_request"; readonly message: string; readonly atMs: number; readonly seq?: number }
  | { readonly kind: "thread_created"; readonly targetThreadId: string; readonly targetRunId: string | null; readonly targetHarness: string; readonly targetModel: string; readonly atMs: number; readonly seq?: number };

export type FalqRequestPart = Extract<FalqTurnPart, { readonly kind: "approval" | "question" | "secret" | "link" | "handoff_request" }>;
export interface FalqTurnUsage { readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens: number; }
export interface FalqContextUsage { readonly usedTokens: number; readonly atMs: number; }

export interface FalqTurnState {
  readonly id: string; readonly ordinal: number; readonly status: OrchestrationV2RunStatus;
  readonly prompt: FalqPrompt | null; readonly parts: ReadonlyArray<FalqTurnPart>;
  readonly startedAtMs: number; readonly completedAtMs: number | null;
  readonly error: string | null; readonly errorCode: string | null; readonly resetAt: string | null;
  readonly stopReason: string | null; readonly usage: FalqTurnUsage | null; readonly context: FalqContextUsage | null;
  readonly files: ReadonlyArray<OrchestrationV2CheckpointFileSummary> | null;
  readonly harness: string | null; readonly model: string | null; readonly reasoningEffort: string | null;
  readonly turnEnded: boolean; readonly hasProposedPlan: boolean; readonly deferredWork?: FalqDeferredTurnWork | null;
}

export function turnMinSeq(turn: FalqTurnState): number {
  let min = 0;
  const c = (seq: number | undefined) => { if (seq !== undefined && seq > 0 && (min === 0 || seq < min)) min = seq; };
  c(turn.prompt?.seq); c(turn.deferredWork?.first_seq);
  for (const part of turn.parts) c(part.seq);
  return min;
}

export function turnMaxSeq(turn: FalqTurnState): number {
  let max = 0;
  const c = (seq: number | undefined) => { if (seq !== undefined && seq > max) max = seq; };
  c(turn.prompt?.seq); c(turn.deferredWork?.last_seq);
  for (const part of turn.parts) c(part.seq);
  return max;
}

export const newFalqTurn = (
  id: string, ordinal: number, status: OrchestrationV2RunStatus, prompt: FalqPrompt | null, startedAtMs: number,
  meta?: { readonly harness?: string | null; readonly model?: string | null; readonly reasoningEffort?: string | null },
): FalqTurnState => ({
  id, ordinal, status, prompt, parts: [], startedAtMs, completedAtMs: null, error: null, errorCode: null, resetAt: null,
  stopReason: null, usage: null, context: null, files: null,
  harness: meta?.harness ?? null, model: meta?.model ?? null, reasoningEffort: meta?.reasoningEffort ?? null,
  turnEnded: !isOpenRun(status), hasProposedPlan: false, deferredWork: null,
});

export const isRequestPart = (p: FalqTurnPart): p is FalqRequestPart =>
  p.kind === "approval" || p.kind === "question" || p.kind === "secret" || p.kind === "link" || p.kind === "handoff_request";

const replaceAt = <T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> =>
  items.map((existing, at) => (at === index ? item : existing));

function closeText(parts: ReadonlyArray<FalqTurnPart>, atMs: number): ReadonlyArray<FalqTurnPart> {
  const last = parts.at(-1);
  return last !== undefined && (last.kind === "text" || last.kind === "thinking") && last.open
    ? replaceAt(parts, parts.length - 1, { ...last, open: false, endedAtMs: Math.max(last.endedAtMs ?? last.atMs, atMs) })
    : parts;
}

const append = (parts: ReadonlyArray<FalqTurnPart>, part: FalqTurnPart) => [...closeText(parts, part.atMs), part];

function appendText(parts: ReadonlyArray<FalqTurnPart>, kind: "text" | "thinking", text: string, atMs: number): ReadonlyArray<FalqTurnPart> {
  if (text === "") return parts;
  const last = parts.at(-1);
  if (last?.kind === kind && last.open) {
    return replaceAt(parts, parts.length - 1, { ...last, text: last.text + text, endedAtMs: Math.max(last.endedAtMs ?? last.atMs, atMs) });
  }
  return append(parts, { kind, text, open: true, atMs, endedAtMs: atMs });
}

type ToolPart = Extract<FalqTurnPart, { readonly kind: "tool" }>;
function updateTool(parts: ReadonlyArray<FalqTurnPart>, callId: string, update: (tool: ToolPart) => ToolPart): ReadonlyArray<FalqTurnPart> {
  const index = parts.findLastIndex((p) => p.kind === "tool" && p.callId === callId);
  const tool = parts[index];
  return tool?.kind === "tool" ? replaceAt(parts, index, update(tool)) : parts;
}

function endWaiting(parts: ReadonlyArray<FalqTurnPart>, callId: string | null, state: Exclude<RequestState, "pending">, atMs: number): ReadonlyArray<FalqTurnPart> {
  return parts.map((p) => isRequestPart(p) && p.state === "pending" && (callId === null || p.callId === callId) ? { ...p, state, endedAtMs: atMs } : p);
}

const openStatus = (turn: FalqTurnState, parts: ReadonlyArray<FalqTurnPart>): OrchestrationV2RunStatus =>
  !isOpenRun(turn.status) ? turn.status : parts.some((p) => isRequestPart(p) && p.state === "pending") ? "waiting" : "running";

export function answerFalqRequest(
  turn: FalqTurnState, callId: string, state: Exclude<RequestState, "pending">, atMs: number, answers?: Readonly<Record<string, unknown>>,
): FalqTurnState {
  const parts = endWaiting(
    turn.parts.map((p) => (p.kind === "question" && p.callId === callId && answers !== undefined ? { ...p, answers } : p)),
    callId, state, atMs,
  );
  return { ...turn, status: openStatus(turn, parts), parts };
}

export interface FalqLinkResolution { readonly linkedEnvironmentId?: string; readonly linkedLabel?: string; readonly linkedAccess?: string; readonly failure?: string; }
export function answerFalqLinkRequest(
  turn: FalqTurnState, callId: string, state: Exclude<RequestState | "failed", "pending">, atMs: number, detail: FalqLinkResolution = {},
): FalqTurnState {
  const parts = turn.parts.map((p) => p.kind === "link" && p.callId === callId ? {
    ...p, state, endedAtMs: atMs,
    ...(detail.linkedEnvironmentId !== undefined ? { linkedEnvironmentId: detail.linkedEnvironmentId } : {}),
    ...(detail.linkedLabel !== undefined ? { linkedLabel: detail.linkedLabel } : {}),
    ...(detail.linkedAccess !== undefined ? { linkedAccess: detail.linkedAccess } : {}),
    ...(detail.failure !== undefined ? { failure: detail.failure } : {}),
  } : p);
  return { ...turn, status: openStatus(turn, parts), parts };
}

export interface FalqHandoffResolution { readonly acceptedEnvironmentId?: string; readonly acceptedLabel?: string; readonly acceptedHandoffId?: string; readonly failure?: string; }
export function answerFalqHandoffRequest(
  turn: FalqTurnState, callId: string, state: Exclude<RequestState, "pending">, atMs: number, detail: FalqHandoffResolution = {},
): FalqTurnState {
  const parts = turn.parts.map((p) => p.kind === "handoff_request" && p.callId === callId ? {
    ...p, state, endedAtMs: atMs,
    ...(detail.acceptedEnvironmentId !== undefined ? { acceptedEnvironmentId: detail.acceptedEnvironmentId } : {}),
    ...(detail.acceptedLabel !== undefined ? { acceptedLabel: detail.acceptedLabel } : {}),
    ...(detail.acceptedHandoffId !== undefined ? { acceptedHandoffId: detail.acceptedHandoffId } : {}),
    ...(detail.failure !== undefined ? { failure: detail.failure } : {}),
  } : p);
  return { ...turn, status: openStatus(turn, parts), parts };
}

function separateSteeredText(parts: ReadonlyArray<FalqTurnPart>, finalText: string): ReadonlyArray<FalqTurnPart> {
  const last = parts.at(-1);
  if (last?.kind !== "text" || finalText === "" || last.text === finalText || !last.text.endsWith(finalText)) return parts;
  const earlier = last.text.slice(0, -finalText.length);
  const final = { ...last, text: finalText };
  const before = parts.findLastIndex((p, i) => i < parts.length - 1 && p.kind !== "steer");
  const said = parts[before];
  return before < parts.length - 2 && said?.kind === "text"
    ? parts.with(before, { ...said, text: said.text + earlier }).with(-1, final)
    : [...parts.slice(0, -1), { ...last, text: earlier, open: false }, final];
}

const SETTLED_STATUS: Readonly<Record<string, OrchestrationV2RunStatus>> = { done: "completed", cancelled: "interrupted" };
function settle(
  turn: FalqTurnState,
  data: { readonly phase: string; readonly text: string; readonly error: string; readonly errorCode?: string | undefined; readonly resetAt?: string | undefined; readonly stopReason?: string; readonly completedAtMs?: number; readonly hasProposedPlan?: boolean },
  atMs: number,
): FalqTurnState {
  const settledAt = data.completedAtMs !== undefined && data.completedAtMs > 0 ? data.completedAtMs : atMs;
  const status = SETTLED_STATUS[data.phase] ?? "failed";
  const closed = closeText(turn.parts, settledAt);
  const separated = closed.some((p) => p.kind === "steer") ? separateSteeredText(closed, data.text) : closed;
  let parts = endWaiting(separated, null, "cancelled", settledAt).map((p) => {
    if (p.kind === "tool" && p.state === "running") return { ...p, state: status === "completed" ? ("completed" as const) : ("cancelled" as const), endedAtMs: settledAt };
    if (p.kind === "compaction" && p.open === true) return { ...p, open: false, endedAtMs: settledAt };
    return p;
  });
  const last = parts.at(-1);
  if (data.text !== "" && status === "completed") {
    if (last?.kind !== "text") parts = [...parts, { kind: "text", text: data.text, open: false, atMs: settledAt, endedAtMs: settledAt }];
    else if (last.text !== data.text && data.text.startsWith(last.text)) parts = parts.with(-1, { ...last, text: data.text });
  }
  return {
    ...turn, status, parts, completedAtMs: settledAt,
    error: status === "failed" ? (data.error === "" ? "The turn failed." : data.error) : null,
    errorCode: status === "failed" ? (data.errorCode?.trim() || turn.errorCode || null) : null,
    resetAt: status === "failed" ? (normalizeIsoDateTime(data.resetAt) ?? turn.resetAt ?? null) : null,
    stopReason: status === "interrupted" ? (data.stopReason ?? null) : null,
    turnEnded: true, hasProposedPlan: turn.hasProposedPlan || data.hasProposedPlan === true,
  };
}

const TURN_EVENTS: ReadonlySet<FalqEvent["event"]> = new Set([
  "text_delta", "thinking_delta", "tool_output_delta", "stream_reset", "tool_started", "tool_finished", "step_finished", "turn_finished",
  "confirm_requested", "question_requested", "secret_requested", "proposed_plan", "link_requested", "handoff_requested",
  "mcp_sign_in_requested", "request_resolved", "card_resolved", "turn_cancelled", "turn_steered", "compaction_started",
  "compaction_completed", "context_handoff", "turn_settled",
]);
export const isFalqTurnEvent = ({ event }: FalqEvent) => TURN_EVENTS.has(event);

const usageOf = (u: { readonly input_tokens: number; readonly output_tokens: number; readonly cache_read_tokens: number }): FalqTurnUsage =>
  ({ inputTokens: u.input_tokens, outputTokens: u.output_tokens, cachedInputTokens: u.cache_read_tokens });

const toReqState = (s: string | undefined): Exclude<RequestState, "pending"> =>
  s === "declined" ? "declined" : s === "cancelled" ? "cancelled" : "resolved";

const parseReqState = (raw: string): RequestState =>
  raw === "pending" || raw === "declined" || raw === "cancelled" ? raw : "resolved";

export function applyFalqTurnEvent(turn: FalqTurnState, event: FalqEvent, atMs: number): FalqTurnState {
  const withParts = (parts: ReadonlyArray<FalqTurnPart>): FalqTurnState => ({ ...turn, parts, status: openStatus(turn, parts) });
  const hasCall = (kind: FalqTurnPart["kind"], callId: string) =>
    turn.parts.some((p) => p.kind === kind && "callId" in p && p.callId === callId);
  switch (event.event) {
    case "text_delta": return withParts(appendText(turn.parts, "text", event.data.text, atMs));
    case "thinking_delta": return withParts(appendText(turn.parts, "thinking", event.data.text, atMs));
    case "stream_reset": return withParts(turn.parts.slice(0, turn.parts.findLastIndex((p) => p.kind !== "text" && p.kind !== "thinking") + 1));
    case "tool_started":
      if (turn.parts.some((p) => p.kind === "tool" && p.callId === event.data.call_id && p.state === "running")) return turn;
      return withParts(append(turn.parts, { kind: "tool", callId: event.data.call_id, name: event.data.name, args: event.data.args_json, output: "", state: "running", atMs, endedAtMs: null }));
    case "tool_output_delta":
      return withParts(updateTool(turn.parts, event.data.call_id, (t) => ({ ...t, output: t.output + event.data.chunk })));
    case "tool_finished": {
      const { call_id, blocked, output } = event.data;
      const withTool = updateTool(turn.parts, call_id, (t) => ({
        ...t, output: output === "" || t.output.length > output.length ? t.output : output, state: blocked ? "failed" : "completed", endedAtMs: atMs,
      }));
      const withAnswers = blocked ? withTool : withTool.map((p) => p.kind === "question" && p.callId === call_id && p.answers === null ? { ...p, answers: parseQuestionAnswers(output) } : p);
      return withParts(endWaiting(withAnswers, call_id, blocked ? "declined" : "resolved", atMs));
    }
    case "confirm_requested":
      if (hasCall("approval", event.data.call_id)) return turn;
      return withParts(append(turn.parts, {
        kind: "approval", callId: event.data.call_id, tool: event.data.tool, args: event.data.args_json,
        ...(event.data.request_kind !== undefined ? { requestKind: event.data.request_kind } : {}), state: "pending", atMs, endedAtMs: null,
      }));
    case "question_requested":
      if (hasCall("question", event.data.call_id)) return turn;
      return withParts(append(turn.parts, {
        kind: "question", callId: event.data.call_id, question: event.data.question, options: event.data.options, answers: null, state: "pending", atMs, endedAtMs: null,
      }));
    case "secret_requested":
      if (hasCall("secret", event.data.call_id)) return turn;
      return withParts(append(turn.parts, {
        kind: "secret", callId: event.data.call_id, key: event.data.key, prompt: event.data.prompt,
        ...(event.data.url !== undefined ? { url: event.data.url } : {}),
        ...(event.data.placeholder !== undefined ? { placeholder: event.data.placeholder } : {}),
        ...(event.data.delivery !== undefined ? { delivery: event.data.delivery } : {}),
        ...(event.data.fields !== undefined ? { fields: event.data.fields } : {}),
        state: "pending", atMs, endedAtMs: null,
      }));
    case "proposed_plan": {
      const planId = event.data.plan_id || `${turn.id}:plan`;
      const idx = turn.parts.findLastIndex((p) => p.kind === "proposed_plan" && p.planId === planId);
      const nextPart: FalqTurnPart = {
        kind: "proposed_plan", planId, markdown: event.data.markdown,
        ...(event.data.title !== undefined ? { title: event.data.title } : {}),
        open: event.data.open, atMs: idx === -1 ? atMs : turn.parts[idx]!.atMs, endedAtMs: event.data.open ? null : atMs,
      };
      return { ...withParts(idx === -1 ? append(turn.parts, nextPart) : replaceAt(turn.parts, idx, nextPart)), hasProposedPlan: true };
    }
    case "link_requested":
      if (hasCall("link", event.data.call_id)) return turn;
      return withParts(append(turn.parts, {
        kind: "link", callId: event.data.call_id, reason: event.data.reason,
        ...(event.data.url !== undefined ? { url: event.data.url } : {}),
        ...(event.data.environment_id !== undefined ? { environmentId: event.data.environment_id } : {}),
        ...(event.data.label !== undefined ? { label: event.data.label } : {}),
        ...(event.data.hint !== undefined ? { hint: event.data.hint } : {}),
        ...(event.data.requested_access !== undefined ? { requestedAccess: event.data.requested_access } : {}),
        state: "pending", atMs, endedAtMs: null,
      }));
    case "handoff_requested":
      if (hasCall("handoff_request", event.data.call_id)) return turn;
      return withParts(append(turn.parts, {
        kind: "handoff_request", callId: event.data.call_id,
        ...(event.data.environment_id !== undefined ? { environmentId: event.data.environment_id } : {}),
        ...(event.data.label !== undefined ? { label: event.data.label } : {}),
        ...(event.data.project_id !== undefined ? { projectId: event.data.project_id } : {}),
        ...(event.data.continuation_prompt !== undefined ? { continuationPrompt: event.data.continuation_prompt } : {}),
        state: "pending", atMs, endedAtMs: null,
      }));
    case "mcp_sign_in_requested":
      if (event.data.call_id !== "" && hasCall("mcp_sign_in", event.data.call_id)) return turn;
      return withParts(append(turn.parts, {
        kind: "mcp_sign_in", callId: event.data.call_id || `${turn.id}:mcp_sign_in:${event.data.server}`,
        server: event.data.server, requested: event.data.requested, atMs,
      }));
    case "request_resolved": return withParts(endWaiting(turn.parts, event.data.call_id, "resolved", atMs));
    case "card_resolved": {
      const d = event.data;
      if (d.kind === "link" || hasCall("link", d.call_id)) {
        return answerFalqLinkRequest(turn, d.call_id, d.status === "failed" ? "failed" : toReqState(d.status), atMs, {
          ...(d.linked_environment_id !== undefined ? { linkedEnvironmentId: d.linked_environment_id } : {}),
          ...(d.linked_label !== undefined ? { linkedLabel: d.linked_label } : {}),
          ...(d.linked_access !== undefined ? { linkedAccess: d.linked_access } : {}),
          ...(d.failure !== undefined ? { failure: d.failure } : {}),
        });
      }
      if (d.kind === "handoff" || hasCall("handoff_request", d.call_id)) {
        return answerFalqHandoffRequest(turn, d.call_id, toReqState(d.status), atMs, {
          ...(d.accepted_environment_id !== undefined ? { acceptedEnvironmentId: d.accepted_environment_id } : {}),
          ...(d.accepted_label !== undefined ? { acceptedLabel: d.accepted_label } : {}),
          ...(d.accepted_handoff_id !== undefined ? { acceptedHandoffId: d.accepted_handoff_id } : {}),
          ...(d.failure !== undefined ? { failure: d.failure } : {}),
        });
      }
      return withParts(endWaiting(turn.parts, d.call_id, toReqState(d.status), atMs));
    }
    case "step_finished":
      return { ...turn, usage: usageOf(event.data.cumulative), context: { usedTokens: event.data.usage.input_tokens + event.data.usage.output_tokens, atMs } };
    case "turn_finished":
      return { ...turn, parts: closeText(turn.parts, atMs), usage: usageOf(event.data), turnEnded: true };
    case "compaction_started":
      if (turn.parts.some((p) => p.kind === "compaction" && p.open === true)) return turn;
      return withParts(append(turn.parts, { kind: "compaction", summary: "", beforeTokens: 0, afterTokens: 0, open: true, atMs, endedAtMs: null }));
    case "compaction_completed": {
      const idx = turn.parts.findLastIndex((p) => p.kind === "compaction" && p.open === true);
      const existing = idx !== -1 ? turn.parts[idx] : undefined;
      if (existing?.kind === "compaction") {
        return withParts(replaceAt(turn.parts, idx, { ...existing, summary: event.data.summary, beforeTokens: event.data.before_tokens, afterTokens: event.data.after_tokens, open: false, endedAtMs: atMs }));
      }
      return withParts(append(turn.parts, { kind: "compaction", summary: event.data.summary, beforeTokens: event.data.before_tokens, afterTokens: event.data.after_tokens, open: false, atMs, endedAtMs: atMs }));
    }
    case "context_handoff":
      return withParts(append(turn.parts, {
        kind: "handoff", id: `${turn.id}:handoff:${atMs}`,
        fromHarness: event.data.from_harness, fromModel: event.data.from_model, toHarness: event.data.to_harness, toModel: event.data.to_model,
        status: event.data.status === "failed" ? "failed" : event.data.status === "pending" ? "pending" : "completed",
        summary: event.data.summary, atMs,
      }));
    case "turn_steered":
      return steerFalqTurn(turn, { messageId: `${event.data.turn_id}:steer:${event.data.created_at}`, text: event.data.text, attachments: [], atMs: event.data.created_at });
    case "turn_settled":
      return settle(turn, {
        phase: event.data.phase, text: event.data.text, error: event.data.error,
        ...(event.data.error_code !== undefined ? { errorCode: event.data.error_code } : {}),
        ...(event.data.reset_at !== undefined ? { resetAt: event.data.reset_at } : {}),
        ...(event.data.completed_at > 0 ? { completedAtMs: event.data.completed_at } : {}),
        hasProposedPlan: event.data.has_proposed_plan,
      }, atMs);
    default: return turn;
  }
}

export const steerFalqTurn = (turn: FalqTurnState, prompt: FalqPrompt): FalqTurnState =>
  ({ ...turn, parts: append(turn.parts, { kind: "steer", prompt, atMs: prompt.atMs }) });

// ---- history ----

const INTERACTIVE_ASK_TOOLS = new Set(["ask_user", "ask_question"]);
const INTERACTIVE_SECRET_TOOLS = new Set(["ask_secret", "request_secret"]);

function stripToolNamespace(name: string): string {
  let base = name.trim().toLowerCase();
  if (base.startsWith("mcp tool ")) base = base.slice(9).trim();
  const du = base.lastIndexOf("__");
  if (du !== -1 && du + 2 < base.length) base = base.slice(du + 2);
  for (const sep of [":", ".", "/"] as const) {
    const idx = base.lastIndexOf(sep);
    if (idx !== -1 && idx + 1 < base.length) base = base.slice(idx + 1);
  }
  return base;
}

export function canonicalInteractiveToolName(name: string): "ask_user" | "ask_secret" | null {
  const base = stripToolNamespace(name);
  if (base === "") return null;
  if (INTERACTIVE_ASK_TOOLS.has(base)) return "ask_user";
  if (INTERACTIVE_SECRET_TOOLS.has(base)) return "ask_secret";
  return null;
}

export function isAlwaysInlineCardTool(name: string): boolean {
  const base = stripToolNamespace(name);
  return INTERACTIVE_ASK_TOOLS.has(base) || INTERACTIVE_SECRET_TOOLS.has(base) || base === "html_render" || base === "send_to_user";
}

export const FALQ_QUESTION_ID = "answer";
function parseQuestionAnswers(output: string): Readonly<Record<string, unknown>> {
  const parsed = readJsonRecord(output);
  return Object.keys(parsed).length > 0 ? parsed : { [FALQ_QUESTION_ID]: output };
}

function answeredCard(tool: ToolPart): FalqTurnPart {
  const args = readJsonRecord(tool.args);
  const { callId, atMs, endedAtMs, seq } = tool;
  const seqField = seq !== undefined && seq > 0 ? { seq } : {};
  if (canonicalInteractiveToolName(tool.name) === "ask_secret") {
    const fields = parseFalqSecretRequestFields(args.fields);
    return {
      kind: "secret", callId,
      key: typeof args.key === "string" ? args.key : "", prompt: typeof args.prompt === "string" ? args.prompt : "",
      ...(typeof args.url === "string" && args.url !== "" ? { url: args.url } : {}),
      ...(typeof args.placeholder === "string" && args.placeholder !== "" ? { placeholder: args.placeholder } : {}),
      ...(typeof args.delivery === "string" && args.delivery !== "" ? { delivery: args.delivery } : {}),
      ...(fields !== undefined ? { fields } : {}),
      state: readJsonRecord(tool.output).ok === true ? "resolved" : "declined", atMs, endedAtMs, ...seqField,
    };
  }
  return {
    kind: "question", callId, question: typeof args.question === "string" ? args.question : "",
    options: Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === "string") : [],
    answers: parseQuestionAnswers(tool.output), state: "resolved", atMs, endedAtMs, ...seqField,
  };
}

interface StoredTurn { readonly id: string; readonly items: Array<FalqTurnItem>; readonly messagesOnly: boolean; }
const ITEM_SUFFIX = ":item";

function groupItems(items: ReadonlyArray<FalqTurnItem>): Map<string, StoredTurn> {
  const turns = new Map<string, StoredTurn>();
  let current: StoredTurn | undefined;
  for (const item of items) {
    let id = item.turn_id;
    if (id === "") {
      const source = item.id.endsWith(ITEM_SUFFIX) ? item.id.slice(0, -ITEM_SUFFIX.length) : item.id;
      id = /^(turn:.+):(?:u|a|s\d+)$/s.exec(source)?.[1] ?? (item.kind === "user" || current === undefined ? source : current.id);
    }
    current = turns.get(id);
    if (current === undefined) { current = { id, items: [], messagesOnly: item.turn_id === "" }; turns.set(id, current); }
    current.items.push(item);
  }
  return turns;
}

interface HistoryContext {
  readonly prompts: ReadonlyMap<string, FalqPrompt>;
  readonly attachments: ReadonlyMap<string, ChatAttachment>;
  readonly steers: (turnId: string) => ReadonlyArray<FalqPrompt>;
}

const readMeta = (item: FalqTurnItem) => readJsonRecord(item.meta_json);
const numberIn = (r: Readonly<Record<string, unknown>>, k: string) => (typeof r[k] === "number" ? r[k] : 0);
const textIn = (r: Readonly<Record<string, unknown>>, k: string): string | null =>
  typeof r[k] === "string" && r[k].trim() !== "" ? r[k].trim() : null;
const optText = (r: Readonly<Record<string, unknown>>, k: string): string | undefined => textIn(r, k) ?? undefined;
const phaseOf = (item: FalqTurnItem): string | null => { const p = readMeta(item).phase; return typeof p === "string" ? p : null; };

function cleanMergeBackContent(raw: string): string {
  const match = /^\s*\[Merged from\s+([^\]]+)\]\s*/i.exec(raw);
  if (match === null) return raw;
  const body = raw.slice(match[0].length).replace(/^\s*\*{1,2}\s*(?=[^\s*])/, "").trim();
  if (body !== "") return body;
  const source = match[1]!.replace(/\*/g, "").trim();
  return source === "" ? raw.trim() : `Merged from ${source}`;
}

function applyItem(turn: FalqTurnState, item: FalqTurnItem, context: HistoryContext): FalqTurnState {
  const atMs = item.created_at;
  const seqField = item.seq > 0 ? { seq: item.seq } : {};
  const withParts = (parts: ReadonlyArray<FalqTurnPart>): FalqTurnState => ({ ...turn, parts });
  const add = (part: FalqTurnPart) => withParts([...turn.parts, part]);
  const said = (kind: "text" | "thinking") =>
    item.content === "" ? turn : add({ kind, text: item.content, open: false, atMs, endedAtMs: atMs, ...seqField });
  switch (item.kind) {
    case "user":
    case "steer": {
      const meta = readMeta(item);
      const begins = item.kind === "user" && turn.prompt === null && turn.parts.every((p) => p.kind === "handoff");
      const attachments = readJsonStrings(item.attachment_ids_json).flatMap((id) => context.attachments.get(id) ?? []);
      const merged = meta.subagent_event === "merge_back";
      const childThreadId = merged ? textIn(meta, "child_thread_id") : null;
      const stored = {
        text: merged ? cleanMergeBackContent(item.content) : item.content, attachments, atMs, ...seqField,
        ...(childThreadId === null ? {} : { mergedFrom: { threadId: childThreadId, harness: textIn(meta, "harness") ?? "" } }),
      };
      if (begins) {
        const existing = context.prompts.get(turn.id);
        const prompt = existing !== undefined
          ? (item.seq > 0 && existing.seq === undefined ? { ...existing, seq: item.seq } : existing)
          : { ...stored, messageId: falqUserMessageId(item.thread_id, turn.id) };
        return {
          ...turn, prompt,
          harness: (merged ? null : textIn(meta, "harness")) ?? turn.harness,
          model: (merged ? null : textIn(meta, "model")) ?? turn.model,
          reasoningEffort: textIn(meta, "reasoning_effort") ?? textIn(meta, "thought_level") ?? turn.reasoningEffort,
        };
      }
      const known = context.steers(turn.id).find((s) => s.text === item.content);
      const steerPrompt = known !== undefined ? (item.seq > 0 && known.seq === undefined ? { ...known, seq: item.seq } : known) : { ...stored, messageId: item.id };
      return add({ kind: "steer", prompt: steerPrompt, atMs, ...seqField });
    }
    case "thinking": return said("thinking");
    case "tool_call": {
      const diffStr = optText(readMeta(item), "diff_str");
      return add({ kind: "tool", callId: item.call_id, name: item.name, args: item.content, ...(diffStr ? { diffStr } : {}), output: "", state: "running", atMs, endedAtMs: null, ...seqField });
    }
    case "tool_result": {
      const idx = turn.parts.findLastIndex((p) => p.kind === "tool" && p.callId === item.call_id);
      const tool = turn.parts[idx];
      if (tool?.kind !== "tool") return turn;
      const done: ToolPart = { ...tool, output: item.content, state: readMeta(item).blocked === true ? "failed" : "completed", endedAtMs: atMs };
      return withParts(replaceAt(turn.parts, idx, canonicalInteractiveToolName(done.name) !== null ? answeredCard(done) : done));
    }
    case "compaction": {
      const meta = readMeta(item);
      return add({ kind: "compaction", summary: item.content, beforeTokens: numberIn(meta, "before_tokens"), afterTokens: numberIn(meta, "after_tokens"), open: false, atMs, endedAtMs: atMs, ...seqField });
    }
    case "handoff": {
      const meta = readMeta(item);
      const st = textIn(meta, "status") ?? "completed";
      return add({
        kind: "handoff", id: item.id || `${turn.id}:handoff:${atMs}`,
        fromHarness: textIn(meta, "from_harness") ?? "", fromModel: textIn(meta, "from_model") ?? "",
        toHarness: textIn(meta, "to_harness") ?? "", toModel: textIn(meta, "to_model") ?? "",
        status: st === "failed" ? "failed" : st === "pending" ? "pending" : "completed", summary: item.content, atMs, ...seqField,
      });
    }
    case "proposed_plan": {
      const meta = readMeta(item);
      const title = optText(meta, "title");
      const open = meta.open === true;
      return {
        ...add({
          kind: "proposed_plan", planId: textIn(meta, "plan_id") ?? item.id ?? `${turn.id}:plan`,
          markdown: item.content || textIn(meta, "markdown") || "", ...(title ? { title } : {}),
          open, atMs, endedAtMs: open ? null : atMs, ...seqField,
        }),
        hasProposedPlan: true,
      };
    }
    case "secret_request": {
      const m = readMeta(item);
      const fields = parseFalqSecretRequestFields(m.fields);
      const state = parseReqState(textIn(m, "status") ?? textIn(m, "secret_status") ?? "resolved");
      const url = optText(m, "url"), placeholder = optText(m, "placeholder"), delivery = optText(m, "delivery");
      return add({
        kind: "secret", callId: item.call_id || item.id, key: textIn(m, "key") ?? (item.name || "Secret"),
        prompt: item.content || textIn(m, "prompt") || "",
        ...(url ? { url } : {}), ...(placeholder ? { placeholder } : {}), ...(delivery ? { delivery } : {}),
        ...(fields ? { fields } : {}), state, atMs, endedAtMs: state === "pending" ? null : atMs, ...seqField,
      });
    }
    case "link_request": {
      const m = readMeta(item);
      const raw = textIn(m, "status") ?? textIn(m, "link_status") ?? "linked";
      const state: RequestState | "failed" = raw === "failed" ? "failed" : parseReqState(raw);
      const url = optText(m, "url"), environmentId = optText(m, "environment_id"), label = optText(m, "label"),
        hint = optText(m, "hint"), requestedAccess = optText(m, "requested_access"),
        linkedEnvironmentId = optText(m, "linked_environment_id"), linkedLabel = optText(m, "linked_label"),
        linkedAccess = optText(m, "linked_access"), failure = optText(m, "failure");
      return add({
        kind: "link", callId: item.call_id || item.id, reason: item.content || textIn(m, "reason") || "",
        ...(url ? { url } : {}), ...(environmentId ? { environmentId } : {}), ...(label ? { label } : {}),
        ...(hint ? { hint } : {}), ...(requestedAccess ? { requestedAccess } : {}), state,
        ...(linkedEnvironmentId ? { linkedEnvironmentId } : {}), ...(linkedLabel ? { linkedLabel } : {}),
        ...(linkedAccess ? { linkedAccess } : {}), ...(failure ? { failure } : {}),
        atMs, endedAtMs: state === "pending" ? null : atMs, ...seqField,
      });
    }
    case "handoff_request": {
      const m = readMeta(item);
      const state = parseReqState(textIn(m, "status") ?? textIn(m, "handoff_status") ?? "accepted");
      const environmentId = optText(m, "environment_id"), label = optText(m, "label"), projectId = optText(m, "project_id"),
        continuationPrompt = optText(m, "continuation_prompt"), acceptedEnvironmentId = optText(m, "accepted_environment_id"),
        acceptedLabel = optText(m, "accepted_label"), acceptedHandoffId = optText(m, "accepted_handoff_id"), failure = optText(m, "failure");
      return add({
        kind: "handoff_request", callId: item.call_id || item.id,
        ...(environmentId ? { environmentId } : {}), ...(label ? { label } : {}), ...(projectId ? { projectId } : {}),
        ...(continuationPrompt ? { continuationPrompt } : {}), state,
        ...(acceptedEnvironmentId ? { acceptedEnvironmentId } : {}), ...(acceptedLabel ? { acceptedLabel } : {}),
        ...(acceptedHandoffId ? { acceptedHandoffId } : {}), ...(failure ? { failure } : {}),
        atMs, endedAtMs: state === "pending" ? null : atMs, ...seqField,
      });
    }
    case "mcp_sign_in": {
      const m = readMeta(item);
      const server = textIn(m, "server") ?? (item.name || item.content.trim());
      return server === "" ? turn : add({ kind: "mcp_sign_in", callId: item.call_id || item.id, server, requested: m.requested !== false, atMs, ...seqField });
    }
    case "notification": {
      const m = readMeta(item);
      const detail = optText(m, "detail");
      const o = textIn(m, "outcome"), src = textIn(m, "source_kind") ?? textIn(m, "sourceKind");
      return add({
        kind: "notification", summary: textIn(m, "summary") ?? (item.content.trim() || "Background update"),
        ...(detail ? { detail } : {}), outcome: o === "failed" || o === "cancelled" ? o : "completed",
        sourceKind: src === "system" || src === "monitor" ? src : "background_task", atMs, ...seqField,
      });
    }
    case "checkpoint": {
      const m = readMeta(item);
      const files = (Array.isArray(m.files) ? m.files : [])
        .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
        .map((f) => ({ path: typeof f.path === "string" ? f.path : "", additions: typeof f.additions === "number" ? f.additions : 0, deletions: typeof f.deletions === "number" ? f.deletions : 0 }))
        .filter((f) => f.path !== "");
      return add({ kind: "checkpoint", checkpointId: textIn(m, "checkpoint_id") ?? textIn(m, "checkpointId") ?? item.id, files, atMs, ...seqField });
    }
    case "run_interrupt_request":
      return add({ kind: "run_interrupt_request", message: textIn(readMeta(item), "message") ?? (item.content.trim() || "Interrupt requested"), atMs, ...seqField });
    case "thread_created": {
      const m = readMeta(item);
      const targetThreadId = textIn(m, "target_thread_id") ?? textIn(m, "targetThreadId") ?? item.content.trim();
      return targetThreadId === "" ? turn : add({
        kind: "thread_created", targetThreadId,
        targetRunId: textIn(m, "target_run_id") ?? textIn(m, "targetRunId"),
        targetHarness: textIn(m, "target_harness") ?? textIn(m, "harness") ?? "adk",
        targetModel: textIn(m, "target_model") ?? textIn(m, "model") ?? "default", atMs, ...seqField,
      });
    }
    case "error": {
      const m = readMeta(item);
      const errorCode = optText(m, "error_code"), resetAt = optText(m, "reset_at");
      return settle(turn, { phase: phaseOf(item) ?? "failed", text: "", error: item.content, ...(errorCode ? { errorCode } : {}), ...(resetAt ? { resetAt } : {}) }, atMs);
    }
    default: {
      const next = said("text");
      const phase = phaseOf(item);
      return phase === null ? next : settle(next, { phase, text: "", error: "" }, atMs);
    }
  }
}

const CUT_OFF_REASON = "Falq stopped while this ran";

function resumeTurn(
  turn: FalqTurnState, items: ReadonlyArray<FalqTurnItem>, events: ReadonlyArray<FalqEvent>, context: HistoryContext, nowMs: number,
): FalqTurnState {
  const boundary = items.findLastIndex(({ kind }) => kind === "tool_call" || kind === "tool_result");
  const last = items[boundary];
  const seen = last === undefined ? -1 : events.findLastIndex(
    ({ event, data }) => event === (last.kind === "tool_call" ? "tool_started" : "tool_finished") && data.call_id === last.call_id,
  );
  const later = events.slice(seen + 1);
  const streams = later.some(({ event }) => event === "text_delta" || event === "thinking_delta");
  const hasLiveHandoff = later.some(({ event }) => event === "context_handoff");
  const steered = new Set(later.flatMap((e) => (e.event === "turn_steered" ? [e.data.text] : [])));
  const kept = items.filter((item, index) => {
    if (index <= boundary || item.kind === "user") return true;
    if (item.kind === "handoff" && hasLiveHandoff) return false;
    if (item.kind === "steer") return !steered.has(item.content);
    return last !== undefined && seen === -1 ? true : !streams;
  });
  return later.reduce((next, ev) => applyFalqTurnEvent(next, ev, nowMs), kept.reduce((next, it) => applyItem(next, it, context), turn));
}

export function restoreFalqCards(turn: FalqTurnState, cards: ReadonlyArray<FalqPendingCard>): FalqTurnState {
  return cards.reduce((next, card) => {
    const known = next.parts.some((p) =>
      (isRequestPart(p) && p.callId === card.call_id) ||
      (p.kind === "mcp_sign_in" && p.callId === card.call_id) ||
      (p.kind === "tool" && p.callId === card.call_id && p.state !== "running"),
    );
    if (known) return next;
    const event = decodeFalqEvent(card.kind === "approval" ? "confirm_requested" : `${card.kind}_requested`, { ...readJsonRecord(card.payload_json), call_id: card.call_id });
    return event === null ? next : applyFalqTurnEvent(next, event, card.created_at);
  }, turn);
}

export function readFalqHistory(
  input: HistoryContext & { readonly items: ReadonlyArray<FalqTurnItem>; readonly held: ReadonlyArray<FalqEvent>; readonly running: ReadonlySet<string>; readonly nowMs: number },
): { readonly turns: ReadonlyArray<FalqTurnState>; readonly rest: ReadonlyArray<FalqEvent> } {
  const stored = groupItems(input.items);
  const settled = new Map<string, ReadonlyArray<FalqEvent>>();
  let segment: Array<FalqEvent> = [];
  for (const event of input.held) {
    segment.push(event);
    if (event.event === "turn_settled") { settled.set(event.data.turn_id, segment); segment = []; }
  }
  let rest: ReadonlyArray<FalqEvent> = segment;
  const turns: Array<FalqTurnState> = [];
  for (const { id, items, messagesOnly } of stored.values()) {
    const startedAtMs = items[0]?.created_at ?? 0;
    const turn = newFalqTurn(id, turns.length + 1, "running", null, startedAtMs);
    const endedAtMs = items.at(-1)?.created_at ?? startedAtMs;
    const events = settled.get(id) ?? (input.running.has(id) ? rest : null);
    if (messagesOnly || items.some((i) => phaseOf(i) !== null) || events === null) {
      const next = items.reduce((s, item) => applyItem(s, item, input), turn);
      turns.push(next.completedAtMs === null ? settle(next, { phase: messagesOnly ? "done" : "cancelled", text: "", error: "", stopReason: CUT_OFF_REASON }, endedAtMs) : next);
      continue;
    }
    if (events === rest) rest = [];
    turns.push(resumeTurn(turn, items, events, input, input.nowMs));
  }
  const order = [...settled.keys()];
  for (const id of order.slice(order.findLastIndex((x) => stored.has(x)) + 1)) {
    const ended = (settled.get(id) ?? []).reduce(
      (next, ev) => applyFalqTurnEvent(next, ev, input.nowMs),
      newFalqTurn(id, turns.length + 1, "running", input.prompts.get(id) ?? null, input.nowMs),
    );
    if (ended.prompt !== null || ended.parts.length > 0) turns.push(ended);
  }
  return { turns, rest };
}
