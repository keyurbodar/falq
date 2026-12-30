/** One open Falq thread as the projection and stream items the app's thread store consumes. */
import type { AuthMcpClientAccess } from "@falq/contracts/auth";
import {
  CheckpointId, CheckpointRef, CheckpointScopeId, ContextHandoffId, ContextTransferId, EnvironmentId, EventId,
  MessageId, NodeId, PlanId, ProjectId, ProviderTurnId, RunAttemptId, ThreadId, TurnItemId,
} from "@falq/contracts/baseSchemas";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import {
  RUN_STOPPED_BY_USER_REASON,
  type OrchestrationV2AppThread, type OrchestrationV2Checkpoint, type OrchestrationV2CheckpointFileSummary,
  type OrchestrationV2CheckpointScope, type OrchestrationV2ContextHandoff, type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage, type OrchestrationV2DomainEvent, type OrchestrationV2FileSearchResult,
  type OrchestrationV2LimitRecovery, type OrchestrationV2ModelSwitch, type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PlanArtifact, type OrchestrationV2ProjectedTurnItem, type OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderSession, type OrchestrationV2ProviderThread, type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run, type OrchestrationV2RuntimeRequest, type OrchestrationV2SecretRequestField,
  type OrchestrationV2Subagent, type OrchestrationV2ThreadProjection, type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem, type OrchestrationV2UserInputQuestion,
} from "@falq/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@falq/contracts/providerInstance";
import type { ThreadTokenUsageSnapshot } from "@falq/contracts/providerRuntime";
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import type { ProviderApprovalPushHooks, ProviderRequestKind } from "@falq/contracts/providerPolicy";
import { viewedImagePreviewPath } from "@falq/shared/mediaPreview";
import { resolveT3McpToolId } from "@falq/shared/t3McpToolPresentation";
import { sentMessageFromToolItem } from "@falq/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { FalqAnswerInput } from "./client.ts";
import {
  at, driverOf, FALQ_REASONING_OPTION, type FalqThreadActivity, falqModelSelection, falqProviderThreadId,
  falqRequestId, falqRunId, falqSessionId, falqUserMessageId, isOpenRun, isUsageLimitErrorCode, normalizeIsoDateTime,
} from "./mapping.ts";
import {
  answerFalqHandoffRequest, answerFalqLinkRequest, answerFalqRequest, applyFalqTurnEvent, canonicalInteractiveToolName,
  FALQ_QUESTION_ID, type FalqHandoffResolution, type FalqLinkResolution, type FalqMergeSource, type FalqPrompt,
  type FalqRequestPart, type FalqTurnPart, type FalqTurnState, isAlwaysInlineCardTool, isFalqTurnEvent, isRequestPart,
  newFalqTurn, readFalqHistory, restoreFalqCards, steerFalqTurn, turnMaxSeq, turnMinSeq,
} from "./turns.ts";
import {
  type FalqDeferredTurnWork, type FalqEvent, type FalqLimitRecovery, type FalqPendingCard, type FalqQueue,
  type FalqQueuedMessage, type FalqTodo, type FalqTurn, type FalqTurnItem, readJsonRecord, readJsonStrings,
} from "./wire.ts";

export const EARLY_INTERRUPT_DETAIL = "Run interrupted before provider start";
export interface ParsedUsageLimitText { readonly isUsageLimit: boolean; readonly errorCode: "usage_limit_reached" | null; readonly resetAt: string | null; }

const USAGE_LIMIT_PHRASES = [
  "you've hit your weekly limit", "hit your weekly limit", "hit your limit", "weekly limit", "5-hour limit",
  "five-hour limit", "session limit", "plan limit", "usage limit", "usage_limit", "out of usage credits",
  "usage credits", "rate limit", "rate_limit", "quota exceeded", "resource_exhausted", "resource exhausted",
  "too many requests", "http 429", "status 429", "error 429", "429 too many requests", "capacity exhausted",
  "credit balance is too low", "spending cap",
];
const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})/;
const RELATIVE_RESET_RE = /(?:resets?\s+in|try\s+again\s+in|retry(?:\s+after|\s+in|-after:?)|available\s+in|wait)\s+((?:\d+\s*(?:d(?:ays?)?|h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?|ms)(?:\s*,?\s*(?:and\s+)?)?)+)/i;
const DURATION_PART_RE = /(\d+)\s*(d(?:ays?)?|h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?|ms)/gi;
const UNIX_RESET_RE = /\b(\d{10}|\d{13})\b/;

export function parseUsageLimitFromText(message: string | null | undefined, nowMs: number = Date.now()): ParsedUsageLimitText {
  const trimmed = typeof message === "string" ? message.trim() : "";
  if (trimmed === "" || !USAGE_LIMIT_PHRASES.some((p) => trimmed.toLowerCase().includes(p))) {
    return { isUsageLimit: false, errorCode: null, resetAt: null };
  }
  let resetAt = ISO_TIMESTAMP_RE.exec(trimmed)?.[0] ? normalizeIsoDateTime(ISO_TIMESTAMP_RE.exec(trimmed)![0]) : null;
  if (resetAt === null) {
    const seg = RELATIVE_RESET_RE.exec(trimmed)?.[1];
    if (seg !== undefined) {
      let deltaMs = 0;
      for (const p of seg.matchAll(DURATION_PART_RE)) {
        const amt = Number.parseInt(p[1] ?? "", 10), u = (p[2] ?? "").toLowerCase();
        if (!Number.isFinite(amt) || amt <= 0) continue;
        deltaMs += amt * (u.startsWith("d") ? 86_400_000 : u.startsWith("h") ? 3_600_000 : u === "ms" ? 1 : u.startsWith("m") ? 60_000 : 1_000);
      }
      if (deltaMs > 0 && Number.isFinite(nowMs)) resetAt = new Date(nowMs + deltaMs).toISOString();
    }
  }
  if (resetAt === null) {
    const u = UNIX_RESET_RE.exec(trimmed)?.[1];
    if (u !== undefined) {
      const ms = u.length === 13 ? Number.parseInt(u, 10) : Number.parseInt(u, 10) * 1_000;
      if (ms >= 1_000_000_000_000 && ms <= 4_102_444_800_000) resetAt = new Date(ms).toISOString();
    }
  }
  return { isUsageLimit: true, errorCode: "usage_limit_reached", resetAt };
}

export function falqLimitRecoveryFromWire(recovery: FalqLimitRecovery | null | undefined): OrchestrationV2LimitRecovery | null {
  if (recovery == null) return null;
  const runId = recovery.run_id.trim(), resetAt = normalizeIsoDateTime(recovery.reset_at);
  return runId === "" || resetAt === null ? null : { runId: falqRunId(runId), resetAt, autoResume: recovery.auto_resume, snooze: recovery.snooze };
}

const compactionKey = (turnId: string, atMs: number) => `${turnId}:${atMs}`;
export const FALQ_DEFERRED_WORK_CURSOR_PREFIX = "falq-work:";
export const encodeFalqDeferredWorkCursor = (turnId: string) => `${FALQ_DEFERRED_WORK_CURSOR_PREFIX}${turnId}`;
export function decodeFalqDeferredWorkCursor(cursor: string): { readonly turnId: string } | null {
  if (!cursor.startsWith(FALQ_DEFERRED_WORK_CURSOR_PREFIX)) return null;
  const rest = cursor.slice(FALQ_DEFERRED_WORK_CURSOR_PREFIX.length);
  if (rest === "") return null;
  const m = /^\d+:(?:\d+:)?(?<turnId>.+)$/.exec(rest);
  return { turnId: m?.groups?.turnId || rest };
}

const SEQ_STRIDE = 1_000;
const LIVE_TURN_STRIDE = 100_000;
const ACTIVE_STEERING_DRIVERS: ReadonlySet<string> = new Set(["adk", "pi", "antigravity", "opencode", "codex"]);

const BASE_SESSION_CAPABILITIES: OrchestrationV2ProviderSession["capabilities"] = {
  sessions: { supportsMultipleProviderThreadsPerSession: false, supportsModelSwitchInSession: true, supportsProviderSwitchingViaHandoff: true, supportsRuntimeModeSwitchInSession: true, pendingRequestsSurviveRestart: true },
  threads: { canCreateEmptyThread: true, canReadThreadSnapshot: true, canRollbackThread: true, canForkThread: true, canForkFromTurn: true, canForkFromSubagentThread: false, exposesNativeThreadId: true },
  turns: { supportsNativeGoals: true, exposesNativeTurnId: true, emitsTurnStarted: true, emitsTurnCompleted: true, supportsInterrupt: true, supportsActiveSteering: true, activeSteeringInterruptsTools: false, activeSteeringAcceptsAttachments: false, supportsSteeringByInterruptRestart: false, supportsQueuedMessages: true, terminalStatusQuality: "strong" },
  streaming: { streamsAssistantText: true, streamsReasoning: true, streamsToolOutput: true, streamsPlanText: false, emitsMessageCompleted: false },
  tools: { exposesToolItemIds: true, emitsToolStarted: true, emitsToolCompleted: true, emitsToolOutput: true, supportsMcpTools: true, supportsDynamicToolCallbacks: false },
  approvals: { supportsCommandApproval: true, supportsFileReadApproval: true, supportsFileChangeApproval: true, supportsApplyPatchApproval: true, approvalsHaveNativeRequestIds: true, approvalCallbacksAreLiveOnly: false, approvalsCanOriginateFromSubagents: true },
  planning: { emitsPlanUpdated: false, emitsTodoList: true, emitsProposedPlan: true, supportsStructuredQuestions: true, planDeltasHaveItemIds: false },
  subagents: { supportsSubagents: true, exposesSubagentThreadIds: true, emitsSubagentLifecycle: true, canWaitForSubagents: true, canCloseSubagents: true, canForkSubagentThread: false },
  context: { acceptsSystemContext: false, acceptsDeveloperContext: false, acceptsSyntheticUserContext: false, canGenerateSummaries: false, canConsumeHandoffSummaries: false, supportsDeltaHandoff: false, supportsFullThreadHandoff: false, maxRecommendedHandoffChars: null },
  checkpointing: { appCanCheckpointFilesystem: true, supportsNestedCheckpointScopes: false, providerCanRollbackConversation: true, providerRollbackReturnsSnapshot: false, providerCanReadConversationSnapshot: false },
  identity: { nativeThreadIds: "strong", nativeTurnIds: "strong", nativeItemIds: "none", nativeRequestIds: "strong" },
  runtimePolicy: { enforcement: "client-boundary" },
};

export const sessionCapabilitiesFor = (driver: ProviderDriverKind): OrchestrationV2ProviderSession["capabilities"] => ({
  ...BASE_SESSION_CAPABILITIES,
  turns: { ...BASE_SESSION_CAPABILITIES.turns, supportsActiveSteering: ACTIVE_STEERING_DRIVERS.has(String(driver)), supportsQueuedMessages: true },
});

const nonEmpty = (text: string, fallback: string) => (text.trim() === "" ? fallback : text.trim());

// ---- tool calls & approvals ----

const COMMAND_TOOLS = new Set(["bash", "bash_write", "shell", "execute"]);
const EDIT_TOOLS = new Set(["write_file", "edit_file", "hashline_edit", "apply_patch", "edit", "write"]);
const FILE_READ_TOOLS = new Set(["read_file", "hashline_read", "read", "view_file", "view_image", "read_image", "image_view"]);
const READ_TOOLS = new Set([...FILE_READ_TOOLS, "glob", "grep", "fuzzy_find"]);

const textArg = (args: Readonly<Record<string, unknown>>, ...names: ReadonlyArray<string>) => {
  for (const name of names) { const v = args[name]; if (typeof v === "string" && v.trim() !== "") return v; }
  return undefined;
};

export function resolveApprovalKind(tool: string, requestKind?: string): ProviderRequestKind {
  if (requestKind === "command" || requestKind === "file-read" || requestKind === "file-change" || requestKind === "mcp-elicitation" || requestKind === "permission") return requestKind;
  if (requestKind === "push-hooks") return "command";
  const name = tool.toLowerCase();
  return COMMAND_TOOLS.has(name) ? "command" : EDIT_TOOLS.has(name) ? "file-change" : READ_TOOLS.has(name) ? "file-read" : "permission";
}

function parsePushHooksDetails(json: string): ProviderApprovalPushHooks | undefined {
  const args = readJsonRecord(json);
  const branch = typeof args.branch === "string" ? args.branch : "";
  const files = Array.isArray(args.files) ? args.files.filter((e): e is string => typeof e === "string") : [];
  const commands = Array.isArray(args.commands)
    ? args.commands.flatMap((e) => typeof e === "object" && e !== null && typeof (e as Record<string, unknown>).name === "string" && typeof (e as Record<string, unknown>).command === "string"
        ? [{ name: (e as Record<string, unknown>).name as string, command: (e as Record<string, unknown>).command as string }] : [])
    : [];
  return branch === "" && files.length === 0 && commands.length === 0 ? undefined : { branch, files, commands };
}

const toAuthMcpClientAccess = (v: string | undefined): AuthMcpClientAccess | undefined =>
  v === "read-only" || v === "approval-required" || v === "auto-accept-edits" || v === "auto" || v === "full-access" ? v : undefined;

const approvalPrompt = (tool: string, json: string) =>
  textArg(readJsonRecord(json), "command", "path", "file_path", "url", "query") ?? `${nonEmpty(tool, "tool")} ${json}`.trim();

// ---- questions ----

const QuestionForm = Schema.fromJsonString(Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  fields: Schema.NonEmptyArray(Schema.Struct({
    name: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty()),
    header: Schema.optionalKey(Schema.String), title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String), kind: Schema.optionalKey(Schema.String),
    required: Schema.optionalKey(Schema.Boolean), multiSelect: Schema.optionalKey(Schema.Boolean),
    multi_select: Schema.optionalKey(Schema.Boolean), allow_custom: Schema.optionalKey(Schema.Boolean),
    default_value: Schema.optionalKey(Schema.String),
    options: Schema.optionalKey(Schema.Array(Schema.Struct({
      value: Schema.String, label: Schema.optionalKey(Schema.String), description: Schema.optionalKey(Schema.String),
    }))),
  })),
}));
const decodeForm = Schema.decodeUnknownOption(QuestionForm);
type FormField = (typeof QuestionForm.Type.fields)[number];
const YES_NO = [{ value: "true", label: "Yes" }, { value: "false", label: "No" }];
const CHOICES = new Set(["SingleChoice", "MultiChoice"]);

function fieldQuestion(f: FormField, lead: string): OrchestrationV2UserInputQuestion {
  const { kind = "Text", name, title = "", description = "", default_value: initial = "" } = f;
  const choices: NonNullable<FormField["options"]> = kind === "Bool" ? YES_NO : CHOICES.has(kind) || (f.options?.length ?? 0) > 0 ? (f.options ?? []) : [];
  const header = nonEmpty(f.header ?? title, name);
  return {
    id: name, header, question: nonEmpty([lead, description].filter((t) => t.trim() !== "").join("\n\n"), header),
    options: choices.map((c) => { const label = nonEmpty(c.label ?? "", nonEmpty(c.value, "(empty)")); return { label, description: nonEmpty(c.description ?? "", label), value: c.value }; }),
    multiSelect: kind === "MultiChoice" || f.multiSelect === true || f.multi_select === true,
    allowCustomAnswer: choices.length === 0 || f.allow_custom === true, required: f.required === true,
    ...(initial === "" ? {} : { initialAnswer: initial }),
  };
}

function questionsOf(part: Pick<Extract<FalqTurnPart, { readonly kind: "question" }>, "question" | "options">): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const form = decodeForm(part.question);
  if (form._tag === "Some") return form.value.fields.map((f, i) => fieldQuestion(f, i === 0 ? (form.value.message ?? "") : ""));
  return [{
    id: FALQ_QUESTION_ID, header: "Question", question: nonEmpty(part.question, "The agent has a question."),
    options: part.options.flatMap((o) => o.trim() === "" ? [] : [{ label: o.trim(), description: o.trim(), value: o }]),
    allowCustomAnswer: true,
  }];
}

const answerText = (a: unknown): string => Array.isArray(a) ? a.map(String).join(", ") : typeof a === "string" ? a : a == null ? "" : JSON.stringify(a);
export function falqQuestionAnswer(question: string, answers: Readonly<Record<string, unknown>>): Pick<FalqAnswerInput, "answer" | "answers_json"> {
  if (decodeForm(question)._tag === "None") return { answer: answerText(answers[FALQ_QUESTION_ID] ?? Object.values(answers)[0]) };
  const answers_json = JSON.stringify(answers);
  return { answer: answers_json, answers_json };
}

// ---- entities ----

interface ThreadContext {
  readonly thread: OrchestrationV2AppThread; readonly cwd: string; readonly contextWindow: number | null;
  readonly goal?: OrchestrationV2ProviderGoal | null; readonly interruptedCompactions?: ReadonlySet<string>;
}
const providerTurnId = (t: FalqTurnState) => ProviderTurnId.make(t.id);
const nodeId = (t: FalqTurnState) => NodeId.make(t.id);
const partId = (t: FalqTurnState, p: FalqTurnPart, i: number) => (p.seq !== undefined && p.seq > 0 ? `${t.id}:seq:${p.seq}` : `${t.id}:${i}`);
const optionalAt = (ms: number | null) => (ms === null ? null : at(ms));
const scopeId = (threadId: string) => CheckpointScopeId.make(`falq:${threadId}`);
const checkpointId = (t: FalqTurnState) => CheckpointId.make(t.id);
const attemptId = (t: FalqTurnState) => (t.status === "queued" ? null : RunAttemptId.make(t.id));
const hasFiles = (t: FalqTurnState) => t.files !== null && t.files.length > 0;
const hasCheckpoint = (t: FalqTurnState) => hasFiles(t) || t.completedAtMs !== null;

function turnModelSelection(context: ThreadContext, turn: FalqTurnState): ModelSelection {
  if (turn.harness === null && turn.model === null && turn.reasoningEffort === null) return context.thread.modelSelection;
  const base = falqModelSelection(turn.harness ?? String(context.thread.providerInstanceId), turn.model ?? context.thread.modelSelection.model);
  return turn.reasoningEffort === null ? base : { ...base, options: [{ id: FALQ_REASONING_OPTION, value: turn.reasoningEffort }] };
}

const handoffPartOf = (t: FalqTurnState) => t.parts.find((p): p is Extract<FalqTurnPart, { readonly kind: "handoff" }> => p.kind === "handoff");

function runOf(context: ThreadContext, turn: FalqTurnState): OrchestrationV2Run {
  const selection = turnModelSelection(context, turn), handoff = handoffPartOf(turn);
  return {
    id: falqRunId(turn.id), threadId: context.thread.id, ordinal: turn.ordinal,
    providerInstanceId: selection.instanceId, modelSelection: selection, providerThreadId: falqProviderThreadId(context.thread.id),
    userMessageId: MessageId.make(turn.prompt?.messageId ?? `${turn.id}:u`), rootNodeId: null, activeAttemptId: attemptId(turn),
    status: turn.status, requestedAt: at(turn.startedAtMs), startedAt: turn.status === "queued" ? null : at(turn.startedAtMs),
    completedAt: optionalAt(turn.completedAtMs), checkpointId: hasCheckpoint(turn) ? checkpointId(turn) : null,
    contextHandoffId: handoff === undefined ? null : ContextHandoffId.make(handoff.id),
  };
}

export interface FalqRunningTerminal { readonly terminalId: string; readonly label: string; }
export function pendingBackgroundTasksOf(
  subagents: ReadonlyArray<FalqSubagentState>, fallbackProviderInstanceId: ProviderInstanceId, runningTerminals: ReadonlyArray<FalqRunningTerminal> = [],
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return [
    ...subagents.filter((t) => t.status === "running").map((task): OrchestrationV2PendingBackgroundTask => {
      const desc = (task.title || task.prompt).trim(), ch = task.harness.trim();
      return {
        kind: "subagent", taskId: task.id, childThreadId: ThreadId.make(task.id),
        providerInstanceId: ch ? falqModelSelection(ch, task.model.trim()).instanceId : fallbackProviderInstanceId,
        ...(desc ? { description: desc } : {}),
      };
    }),
    ...runningTerminals.map((t): OrchestrationV2PendingBackgroundTask => ({
      kind: "command", taskId: `terminal:${t.terminalId}`, ...(t.label.trim() ? { description: t.label.trim() } : {}),
    })),
  ];
}

function contextUsageOf(context: ThreadContext, turns: ReadonlyArray<FalqTurnState>): { readonly snapshot: ThreadTokenUsageSnapshot; readonly atMs: number } | null {
  const src = turns.findLast((t) => t.context !== null || t.usage !== null);
  if (src === undefined) return null;
  const usedTokens = Math.max(0, Math.floor(src.context !== null ? src.context.usedTokens : (src.usage?.inputTokens ?? 0) + (src.usage?.outputTokens ?? 0)));
  return {
    atMs: src.context?.atMs ?? src.completedAtMs ?? src.startedAtMs,
    snapshot: {
      usedTokens,
      ...(context.contextWindow !== null && context.contextWindow > 0 ? { maxTokens: Math.floor(context.contextWindow) } : {}),
      ...(src.usage !== null ? { inputTokens: Math.max(0, Math.floor(src.usage.inputTokens)), outputTokens: Math.max(0, Math.floor(src.usage.outputTokens)), cachedInputTokens: Math.max(0, Math.floor(src.usage.cachedInputTokens)) } : {}),
    },
  };
}

function providerThreadOf(
  context: ThreadContext, turns: ReadonlyArray<FalqTurnState>, handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  subagents: ReadonlyArray<FalqSubagentState> = [], runningTerminals: ReadonlyArray<FalqRunningTerminal> = [],
): OrchestrationV2ProviderThread {
  const { thread } = context, first = turns[0], last = turns.at(-1), cu = contextUsageOf(context, turns);
  return {
    id: falqProviderThreadId(thread.id), driver: driverOf(thread.providerInstanceId), providerInstanceId: thread.providerInstanceId,
    providerSessionId: falqSessionId(thread.id), appThreadId: thread.id, ownerNodeId: null, nativeThreadRef: null, nativeConversationHeadRef: null,
    status: turns.some((t) => isOpenRun(t.status) && t.status !== "queued") ? "active" : "idle",
    firstRunOrdinal: first?.ordinal ?? null, lastRunOrdinal: last?.ordinal ?? null, handoffIds: handoffs.map((h) => h.id), forkedFrom: null,
    pendingBackgroundTasks: pendingBackgroundTasksOf(subagents, thread.providerInstanceId, runningTerminals),
    contextUsage: cu?.snapshot ?? null, nativeMetadata: last === undefined ? null : { modelSelection: turnModelSelection(context, last) },
    goal: context.goal ?? null, createdAt: thread.createdAt, updatedAt: at(Math.max(DateTime.toEpochMillis(thread.updatedAt), cu?.atMs ?? 0)),
  };
}

const PROVIDER_TURN_STATUS: Readonly<Partial<Record<OrchestrationV2Run["status"], OrchestrationV2ProviderTurn["status"]>>> = {
  completed: "completed", interrupted: "interrupted", cancelled: "cancelled", failed: "failed",
};

function providerTurnOf({ thread, contextWindow }: ThreadContext, turn: FalqTurnState): OrchestrationV2ProviderTurn {
  return {
    id: providerTurnId(turn), providerThreadId: falqProviderThreadId(thread.id), nodeId: nodeId(turn), runAttemptId: attemptId(turn),
    nativeTurnRef: null, ordinal: turn.ordinal,
    status: PROVIDER_TURN_STATUS[turn.status] ?? (turn.turnEnded ? "completed" : turn.status === "queued" ? "pending" : "running"),
    startedAt: at(turn.startedAtMs), completedAt: optionalAt(turn.completedAtMs),
    ...(turn.usage === null ? {} : { turnTokenUsage: { usageScope: "main_agent" as const, usageStatus: "complete" as const, inputTokens: Math.max(0, turn.usage.inputTokens), outputTokens: Math.max(0, turn.usage.outputTokens), cachedInputTokens: Math.max(0, turn.usage.cachedInputTokens), hasSubagents: false } }),
    ...(turn.context === null ? {} : { tokenUsage: { usedTokens: Math.max(0, turn.context.usedTokens), ...(contextWindow === null ? {} : { maxTokens: contextWindow }), updatedAt: DateTime.formatIso(at(turn.context.atMs)) } }),
  };
}

function queuedRunOf(context: ThreadContext, { turn, row }: QueuedTurn, position: number, held: boolean): OrchestrationV2Run {
  const { instanceId, model } = context.thread.modelSelection;
  const selection = row.model === "" && row.harness === "" ? context.thread.modelSelection : falqModelSelection(row.harness || instanceId, row.model || model);
  return { ...runOf(context, turn), providerInstanceId: selection.instanceId, modelSelection: selection, queuePosition: position, queueHeld: held };
}

const TODO_STATUS: Readonly<Record<string, "running" | "completed">> = { in_progress: "running", completed: "completed" };
function planOf({ thread }: ThreadContext, todos: ReadonlyArray<FalqTodo>, turn: FalqTurnState | undefined): OrchestrationV2PlanArtifact {
  return {
    id: PlanId.make(`falq:${thread.id}:todos`), threadId: thread.id,
    runId: turn === undefined ? null : falqRunId(turn.id), nodeId: turn === undefined ? NodeId.make(`falq:${thread.id}`) : nodeId(turn),
    status: todos.every(({ status }) => status === "completed") ? "completed" : "active", kind: "todo_list",
    steps: todos.map(({ id, content, status }) => ({ id, text: nonEmpty(content, "Untitled step"), status: TODO_STATUS[status] ?? "pending" })),
  };
}

export interface FalqSubagentState {
  readonly id: string; readonly parentThreadId: string; readonly prompt: string;
  readonly status: "running" | "completed" | "cancelled" | "failed";
  readonly progress: string; readonly result: string; readonly startedAtMs: number; readonly completedAtMs: number | null;
  readonly harness: string; readonly model: string; readonly title: string;
}
interface SubagentPlace { readonly turnId: string; readonly ordinal: number; }

function placeSubagent(task: FalqSubagentState, turns: ReadonlyArray<FalqTurnState>, liveFloorSeq: number, taken: Iterable<SubagentPlace>): SubagentPlace | null {
  const isCall = (p: FalqTurnPart) => p.kind === "tool" && p.output.includes(task.id);
  const turn = turns.find(({ parts }) => parts.some(isCall)) ?? turns.findLast(({ startedAtMs }) => startedAtMs <= task.startedAtMs) ?? turns[0];
  if (turn === undefined) return null;
  const call = turn.parts.findIndex(isCall);
  const index = call !== -1 ? call : isOpenRun(turn.status) ? turn.parts.length - 1 : turn.parts.findLastIndex(({ atMs }) => atMs <= task.startedAtMs);
  let ordinal = index === -1 ? promptOrdinal(turn, liveFloorSeq) : partOrdinal(turn, turn.parts[index]!, index, liveFloorSeq);
  const used = new Set([...taken].map((p) => p.ordinal));
  do ordinal += 1; while (used.has(ordinal));
  return { turnId: turn.id, ordinal };
}

function subagentOf({ thread }: ThreadContext, task: FalqSubagentState, turn: FalqTurnState | undefined): OrchestrationV2Subagent {
  const ch = task.harness.trim(), cm = task.model.trim(), ct = task.title.trim();
  const childSel = ch === "" && cm === "" ? null : falqModelSelection(ch || String(thread.providerInstanceId), cm);
  const providerInstanceId = childSel?.instanceId ?? thread.providerInstanceId;
  return {
    id: NodeId.make(task.id), threadId: thread.id, runId: turn === undefined ? null : falqRunId(turn.id),
    parentNodeId: turn === undefined ? NodeId.make(`falq:${thread.id}`) : nodeId(turn), origin: "app_owned", createdBy: "agent",
    driver: driverOf(ch || String(providerInstanceId)), providerInstanceId, providerThreadId: null, childThreadId: ThreadId.make(task.id),
    nativeTaskRef: null, prompt: task.prompt, title: ct || null, model: cm || null, ...(childSel ? { modelSelection: childSel } : {}),
    status: task.status, ...(task.progress ? { progress: task.progress } : {}), result: task.result || null,
    startedAt: at(task.startedAtMs), completedAt: optionalAt(task.completedAtMs), updatedAt: at(task.completedAtMs ?? task.startedAtMs),
  };
}

function subagentTurnItem(context: ThreadContext, task: FalqSubagentState, subagent: OrchestrationV2Subagent, turn: FalqTurnState | undefined, ordinal: number): OrchestrationV2TurnItem {
  const id = `falq:subagent:${task.id}`;
  const base = turn !== undefined ? itemBase(context, turn, id, ordinal, task.startedAtMs) : {
    id: TurnItemId.make(id), threadId: context.thread.id, runId: null, nodeId: null, providerThreadId: null, providerTurnId: null,
    nativeItemRef: null, parentItemId: null, ordinal, title: null, startedAt: at(task.startedAtMs), updatedAt: at(task.completedAtMs ?? task.startedAtMs),
  };
  return {
    ...base, type: "subagent", status: task.status, completedAt: optionalAt(task.completedAtMs), updatedAt: at(task.completedAtMs ?? task.startedAtMs),
    title: subagent.title, subagentId: subagent.id, origin: subagent.origin, driver: subagent.driver, providerInstanceId: subagent.providerInstanceId,
    childThreadId: subagent.childThreadId, prompt: subagent.prompt, ...(subagent.progress !== undefined ? { progress: subagent.progress } : {}), result: subagent.result,
  };
}

function sessionOf({ thread, cwd }: ThreadContext, turns: ReadonlyArray<FalqTurnState>): OrchestrationV2ProviderSession {
  const active = turns.find((t) => isOpenRun(t.status) && t.status !== "queued"), driver = driverOf(thread.providerInstanceId);
  return {
    id: falqSessionId(thread.id), driver, providerInstanceId: thread.providerInstanceId,
    status: active === undefined ? "ready" : active.status === "waiting" ? "waiting" : "running",
    cwd: nonEmpty(cwd, "."), model: thread.modelSelection.model, capabilities: sessionCapabilitiesFor(driver),
    extensionStatuses: [], createdAt: thread.createdAt, updatedAt: thread.updatedAt, lastError: null,
  };
}

const itemBase = ({ thread }: ThreadContext, turn: FalqTurnState, id: string, ordinal: number, atMs: number) => ({
  id: TurnItemId.make(id), threadId: thread.id, runId: falqRunId(turn.id), nodeId: null, providerThreadId: null,
  providerTurnId: providerTurnId(turn), nativeItemRef: null, parentItemId: null, ordinal, title: null, startedAt: at(atMs), updatedAt: at(atMs),
});

const mergeTransfer = ({ thread }: ThreadContext, turn: FalqTurnState, prompt: FalqPrompt, source: FalqMergeSource): OrchestrationV2ContextTransfer => ({
  id: ContextTransferId.make(`falq:merge:${prompt.messageId}`), type: "merge_back",
  sourceThreadId: ThreadId.make(source.threadId), targetThreadId: thread.id, sourcePoint: { threadId: ThreadId.make(source.threadId) }, basePoint: null,
  sourceProviderInstanceId: source.harness === "" ? null : falqModelSelection(source.harness, "").instanceId,
  targetProviderInstanceId: thread.providerInstanceId, targetRunId: falqRunId(turn.id),
  status: "consumed", resolution: null, createdBy: "agent", error: null, createdAt: at(prompt.atMs), updatedAt: at(prompt.atMs), consumedAt: at(prompt.atMs),
});

function modelSwitchOf(context: ThreadContext, turn: FalqTurnState, previous: FalqTurnState | undefined): OrchestrationV2ModelSwitch | undefined {
  if (previous === undefined || handoffPartOf(turn) !== undefined || (turn.harness === null && turn.model === null && turn.reasoningEffort === null)) return undefined;
  const differs = (a: string | null, b: string | null) => a !== null && b !== null && a !== b;
  const hasEffortOrModel = previous.model !== null || turn.model !== null || previous.reasoningEffort !== null || turn.reasoningEffort !== null;
  return differs(previous.harness, turn.harness) || differs(previous.model, turn.model) || (hasEffortOrModel && previous.reasoningEffort !== turn.reasoningEffort)
    ? { from: turnModelSelection(context, previous), to: turnModelSelection(context, turn) } : undefined;
}

const turnBefore = (turns: ReadonlyArray<FalqTurnState>, index: number) =>
  turns.slice(0, index).findLast(({ harness, model, reasoningEffort }) => harness !== null || model !== null || reasoningEffort !== null);

const userFields = { createdBy: "user", creationSource: "web" } as const;
interface PartEntities {
  readonly item: OrchestrationV2TurnItem | null; readonly message?: OrchestrationV2ConversationMessage;
  readonly request?: OrchestrationV2RuntimeRequest; readonly handoff?: OrchestrationV2ContextHandoff; readonly transfer?: OrchestrationV2ContextTransfer;
}

function promptEntities(
  context: ThreadContext, turn: FalqTurnState, prompt: FalqPrompt, ordinal: number,
  intent: "turn_start" | "queued_turn" | "steer", modelSwitch?: OrchestrationV2ModelSwitch,
): PartEntities {
  const messageId = MessageId.make(prompt.messageId);
  const author = prompt.mergedFrom === undefined ? userFields : { createdBy: "agent" as const, creationSource: "server" as const, senderThreadId: ThreadId.make(prompt.mergedFrom.threadId) };
  const body = { text: prompt.text, attachments: prompt.attachments, ...(prompt.context === undefined ? {} : { context: prompt.context }) };
  return {
    ...(prompt.mergedFrom === undefined ? {} : { transfer: mergeTransfer(context, turn, prompt, prompt.mergedFrom) }),
    message: { ...author, ...body, id: messageId, threadId: context.thread.id, runId: falqRunId(turn.id), nodeId: null, role: "user", streaming: false, createdAt: at(prompt.atMs), updatedAt: at(prompt.atMs) },
    item: { ...itemBase(context, turn, `${turn.id}:user:${prompt.messageId}`, ordinal, prompt.atMs), ...author, ...body, ...(modelSwitch === undefined ? {} : { modelSwitch }), type: "user_message", status: "completed", completedAt: at(prompt.atMs), messageId, inputIntent: intent },
  };
}

const REQUEST_ITEM_STATUS = { pending: "waiting", resolved: "completed", declined: "completed", cancelled: "cancelled" } as const;

function requestOf({ thread }: ThreadContext, turn: FalqTurnState, part: Extract<FalqRequestPart, { kind: "approval" | "question" }>): OrchestrationV2RuntimeRequest {
  return {
    id: falqRequestId(part.callId), nodeId: nodeId(turn), providerTurnId: providerTurnId(turn), nativeRequestRef: null,
    kind: part.kind === "question" ? "user_input" : resolveApprovalKind(part.tool, part.requestKind),
    status: part.state === "pending" ? "pending" : part.state === "cancelled" ? "cancelled" : "resolved",
    responseCapability: { type: "live", providerSessionId: falqSessionId(thread.id) },
    createdAt: at(part.atMs), resolvedAt: optionalAt(part.endedAtMs),
    ...(part.kind === "approval" && part.state !== "pending" && part.state !== "cancelled" ? { decision: part.state === "declined" ? ("decline" as const) : ("accept" as const) } : {}),
    ...(part.kind === "question" && part.answers !== null ? { answers: part.answers } : {}),
  };
}

const lineArg = (args: Readonly<Record<string, unknown>>, name: string) => { const v = Number(args[name] ?? Number.NaN); return Number.isInteger(v) && v > 0 ? v : undefined; };
function readInput(args: Readonly<Record<string, unknown>>, path: string) {
  const start = lineArg(args, "start_line") ?? lineArg(args, "offset"), limit = lineArg(args, "limit");
  const end = lineArg(args, "end_line") ?? (limit === undefined ? undefined : (start ?? 1) + limit - 1);
  return { ...args, path, ...(start === undefined ? {} : { start_line: start }), ...(end === undefined ? {} : { end_line: end }) };
}

function hashlineChange(part: Extract<FalqTurnPart, { kind: "tool" }>) {
  const { diff } = readJsonRecord(part.output);
  if (typeof diff === "string" && diff !== "") return { diffStr: diff.slice(diff.startsWith("@@ ") ? 0 : diff.indexOf("\n@@ ") + 1) };
  const { edits } = readJsonRecord(part.args);
  const lines = (Array.isArray(edits) ? edits : []).flatMap((e: unknown) => typeof e === "object" && e !== null && "content" in e && typeof e.content === "string" ? [e.content] : []);
  return lines.length === 0 ? {} : { newStr: lines.join("\n") };
}

const searchResults = (output: string): ReadonlyArray<OrchestrationV2FileSearchResult> =>
  output.split("\n").flatMap((line): ReadonlyArray<OrchestrationV2FileSearchResult> => {
    const m = /^(.+?):([1-9]\d{0,8}):(.*)$/.exec(line);
    return m !== null ? [{ fileName: m[1]!, line: Number(m[2]), preview: m[3]! }] : line.trim() === "" ? [] : [{ fileName: line }];
  });

function isSendToUserTool(name: string): boolean {
  if (resolveT3McpToolId(name) === "send_to_user") return true;
  let base = name.trim().toLowerCase();
  if (base.startsWith("mcp tool ")) base = base.slice(9).trim();
  const du = base.lastIndexOf("__");
  if (du !== -1 && du + 2 < base.length) base = base.slice(du + 2);
  for (const sep of [":", ".", "/"] as const) { const idx = base.lastIndexOf(sep); if (idx !== -1 && idx + 1 < base.length) base = base.slice(idx + 1); }
  return base === "send_to_user";
}

function normalizeSendToUserOutput(toolName: string, args: Readonly<Record<string, unknown>>, rawOutput: string, state: Extract<FalqTurnPart, { readonly kind: "tool" }>["state"]): unknown {
  if (state !== "completed") return rawOutput || undefined;
  if (sentMessageFromToolItem({ toolName, output: rawOutput }) !== undefined) return rawOutput;
  const parsed = readJsonRecord(rawOutput);
  if (parsed.isError === true || parsed.is_error === true || parsed.error != null || parsed.ok === false) return rawOutput || undefined;
  const message = textArg(parsed, "sentMessage", "sent_message", "message", "text") ?? textArg(args, "text", "message", "sentMessage", "content");
  return message !== undefined ? JSON.stringify({ ok: true, sentMessage: message }) : (rawOutput || undefined);
}

function toolItem(base: ReturnType<typeof itemBase>, part: Extract<FalqTurnPart, { kind: "tool" }>): OrchestrationV2TurnItem {
  const args = readJsonRecord(part.args), name = part.name.toLowerCase();
  const timing = { ...base, status: part.state, completedAt: optionalAt(part.endedAtMs), updatedAt: at(part.endedAtMs ?? part.atMs) };
  const output = part.output === "" ? {} : { output: part.output };
  if (isSendToUserTool(part.name)) {
    const toolName = resolveT3McpToolId(part.name) === "send_to_user" ? part.name : "send_to_user";
    const resolvedOutput = normalizeSendToUserOutput(toolName, args, part.output, part.state);
    return { ...timing, ...(resolvedOutput === undefined ? {} : { output: resolvedOutput }), type: "dynamic_tool", toolName, input: args };
  }
  const command = textArg(args, "command", "cmd");
  if (COMMAND_TOOLS.has(name) && command !== undefined) return { ...timing, ...output, type: "command_execution", input: command };
  const path = textArg(args, "path", "file_path", "filePath", "Path", "absolute_path", "AbsolutePath", "target_file");
  const failed = part.state === "failed" && part.output !== "";
  if (name === "hashline_edit" && path !== undefined && !failed) return { ...timing, type: "file_change", fileName: path.trim(), ...hashlineChange(part) };
  if (EDIT_TOOLS.has(name) && path !== undefined && !failed) {
    const patch = textArg(args, "patch") ?? part.diffStr, oldStr = textArg(args, "old_str", "old_string"), newStr = textArg(args, "new_str", "new_string", "content");
    return { ...timing, type: "file_change", fileName: path.trim(), ...(patch ? { diffStr: patch } : {}), ...(oldStr ? { oldStr } : {}), ...(newStr ? { newStr } : {}) };
  }
  if (FILE_READ_TOOLS.has(name) && path !== undefined) {
    const trimmedPath = path.trim(), viewedImagePath = viewedImagePreviewPath(trimmedPath);
    return { ...timing, ...output, type: "dynamic_tool", toolName: name === "read" ? "read" : "read_file", ...(viewedImagePath !== undefined ? { viewedImagePath } : {}), input: readInput(args, trimmedPath) };
  }
  const pattern = textArg(args, "pattern", "query");
  if ((name === "grep" || name === "glob" || name === "fuzzy_find") && pattern !== undefined) {
    return { ...timing, type: "file_search", pattern, results: failed ? [{ fileName: ".", preview: part.output }] : searchResults(part.output) };
  }
  if (name === "web_search" && pattern !== undefined) return { ...timing, type: "web_search", patterns: [pattern], results: part.output === "" ? [] : [{ snippet: part.output }] };
  return { ...timing, ...output, type: "dynamic_tool", toolName: nonEmpty(part.name, "tool"), input: args };
}

function partEntities(context: ThreadContext, turn: FalqTurnState, part: FalqTurnPart, index: number, liveFloorSeq: number): PartEntities {
  const ordinal = partOrdinal(turn, part, index, liveFloorSeq), id = partId(turn, part, index), base = itemBase(context, turn, id, ordinal, part.atMs);
  switch (part.kind) {
    case "steer": return promptEntities(context, turn, part.prompt, ordinal, "steer");
    case "text": {
      const messageId = MessageId.make(id), updated = at(part.endedAtMs ?? part.atMs);
      return {
        message: { createdBy: "agent", creationSource: "provider", id: messageId, threadId: context.thread.id, runId: falqRunId(turn.id), nodeId: null, role: "assistant", text: part.text, attachments: [], streaming: part.open, createdAt: at(part.atMs), updatedAt: updated },
        item: { ...base, updatedAt: updated, type: "assistant_message", status: part.open ? "running" : "completed", completedAt: part.open ? null : updated, messageId, text: part.text, streaming: part.open },
      };
    }
    case "thinking": {
      const updated = at(part.endedAtMs ?? part.atMs);
      return { item: { ...base, updatedAt: updated, type: "reasoning", status: part.open ? "running" : "completed", completedAt: part.open ? null : updated, text: part.text, streaming: part.open } };
    }
    case "tool": return { item: canonicalInteractiveToolName(part.name) !== null ? null : toolItem(base, part) };
    case "approval": {
      const pushHooks = part.requestKind === "push-hooks" ? parsePushHooksDetails(part.args) : undefined;
      return {
        request: requestOf(context, turn, part),
        item: {
          ...base, type: "approval_request", status: REQUEST_ITEM_STATUS[part.state], completedAt: optionalAt(part.endedAtMs),
          requestId: falqRequestId(part.callId), requestKind: resolveApprovalKind(part.tool, part.requestKind), prompt: approvalPrompt(part.tool, part.args),
          ...(pushHooks ? { pushHooks } : {}),
          options: [{ decision: "accept", label: "Approve" }, { decision: "acceptForSession", label: "Approve for this session" }, { decision: "acceptAlways", label: "Always approve" }, { decision: "decline", label: "Decline" }],
        },
      };
    }
    case "question":
      return {
        request: requestOf(context, turn, part),
        item: { ...base, type: "user_input_request", status: REQUEST_ITEM_STATUS[part.state], completedAt: optionalAt(part.endedAtMs), requestId: falqRequestId(part.callId), questions: questionsOf(part) },
      };
    case "compaction": {
      const isOpen = part.open === true;
      const isInt = context.interruptedCompactions?.has(compactionKey(turn.id, part.atMs)) === true || (isOpen && (turn.status === "interrupted" || turn.status === "cancelled"));
      const endMs = part.endedAtMs ?? turn.completedAtMs ?? part.atMs;
      return {
        item: {
          ...base, providerThreadId: falqProviderThreadId(context.thread.id), updatedAt: at(isOpen && !isInt ? part.atMs : endMs),
          type: "compaction", status: isInt ? "interrupted" : isOpen ? "running" : "completed", completedAt: isOpen && !isInt ? null : at(endMs),
          driver: driverOf(context.thread.providerInstanceId),
          ...(part.summary ? { summary: part.summary } : {}), ...(part.beforeTokens > 0 ? { beforeTokenCount: part.beforeTokens } : {}), ...(part.afterTokens > 0 ? { afterTokenCount: part.afterTokens } : {}),
        },
      };
    }
    case "secret": {
      const url = part.url?.trim() ?? "", placeholder = part.placeholder?.trim() ?? "";
      const fields: ReadonlyArray<OrchestrationV2SecretRequestField> | undefined = part.fields?.length
        ? part.fields.map((f) => { const n = nonEmpty(f.name, "value"); return { name: n, label: nonEmpty(f.label ?? "", n), ...(f.placeholder ? { placeholder: f.placeholder } : {}), secret: f.secret ?? true, optional: f.optional ?? false }; })
        : undefined;
      return {
        item: {
          ...base, type: "secret_request", status: REQUEST_ITEM_STATUS[part.state], completedAt: optionalAt(part.endedAtMs),
          label: nonEmpty(part.key, "Secret"), reason: part.prompt, ...(url ? { url } : {}), ...(placeholder ? { placeholder } : {}),
          ...(part.delivery === "file" ? { delivery: "file" as const } : {}), ...(fields ? { fields } : {}),
          secretStatus: part.state === "resolved" ? "saved" : part.state,
        },
      };
    }
    case "link": {
      const ra = toAuthMcpClientAccess(part.requestedAccess), la = toAuthMcpClientAccess(part.linkedAccess);
      const t = (s: string | undefined) => s?.trim() || "";
      return {
        item: {
          ...base, type: "link_request", status: part.state === "failed" ? "failed" : REQUEST_ITEM_STATUS[part.state], completedAt: optionalAt(part.endedAtMs),
          ...(t(part.url) ? { url: t(part.url) } : {}), reason: part.reason,
          ...(t(part.environmentId) ? { environmentId: EnvironmentId.make(t(part.environmentId)) } : {}),
          ...(t(part.label) ? { label: t(part.label) } : {}), ...(t(part.hint) ? { hint: t(part.hint) } : {}), ...(ra ? { requestedAccess: ra } : {}),
          linkStatus: part.state === "resolved" ? "linked" : part.state,
          ...(t(part.linkedEnvironmentId) ? { linkedEnvironmentId: EnvironmentId.make(t(part.linkedEnvironmentId)) } : {}),
          ...(t(part.linkedLabel) ? { linkedLabel: t(part.linkedLabel) } : {}), ...(la ? { linkedAccess: la } : {}), ...(t(part.failure) ? { failure: t(part.failure) } : {}),
        },
      };
    }
    case "handoff_request": {
      const t = (s: string | undefined) => s?.trim() || "";
      return {
        item: {
          ...base, type: "handoff_request", status: REQUEST_ITEM_STATUS[part.state], completedAt: optionalAt(part.endedAtMs),
          ...(t(part.environmentId) ? { environmentId: EnvironmentId.make(t(part.environmentId)) } : {}),
          ...(t(part.label) ? { label: t(part.label) } : {}), ...(t(part.projectId) ? { projectId: ProjectId.make(t(part.projectId)) } : {}),
          ...(part.continuationPrompt ? { continuationPrompt: part.continuationPrompt } : {}),
          handoffStatus: part.state === "resolved" ? "accepted" : part.state,
          ...(t(part.acceptedEnvironmentId) ? { acceptedEnvironmentId: EnvironmentId.make(t(part.acceptedEnvironmentId)) } : {}),
          ...(t(part.acceptedLabel) ? { acceptedLabel: t(part.acceptedLabel) } : {}),
          ...(t(part.acceptedHandoffId) ? { acceptedHandoffId: t(part.acceptedHandoffId) } : {}), ...(t(part.failure) ? { failure: t(part.failure) } : {}),
        },
      };
    }
    case "mcp_sign_in":
      return {
        item: {
          ...base, providerThreadId: falqProviderThreadId(context.thread.id), type: "system_notice", status: "completed", completedAt: at(part.atMs),
          message: `Sign in to ${part.server}`, level: "info", mcpSignIn: part.requested ? { server: part.server, requested: true as const } : { server: part.server },
        },
      };
    case "proposed_plan":
      return {
        item: {
          ...base, title: part.title ?? null, updatedAt: at(part.endedAtMs ?? part.atMs), type: "proposed_plan",
          status: part.open ? "running" : "completed", completedAt: part.open ? null : at(part.endedAtMs ?? part.atMs),
          planId: PlanId.make(part.planId), markdown: part.markdown, streaming: part.open,
        },
      };
    case "handoff": {
      const fromSel = falqModelSelection(part.fromHarness || String(context.thread.providerInstanceId), part.fromModel);
      const toSel = falqModelSelection(part.toHarness || String(turnModelSelection(context, turn).instanceId), part.toModel);
      const contextHandoffId = ContextHandoffId.make(part.id);
      const fromProviderThreadId = falqProviderThreadId(`${context.thread.id}:${fromSel.instanceId}`), toProviderThreadId = falqProviderThreadId(context.thread.id);
      return {
        handoff: {
          id: contextHandoffId, threadId: context.thread.id, targetRunId: falqRunId(turn.id), fromProviderThreadIds: [fromProviderThreadId], toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: Math.max(1, turn.ordinal) }, strategy: "full_thread_summary",
          status: part.status === "failed" ? "failed" : part.status === "pending" ? "pending" : "ready",
          summaryMessageId: null, summaryText: part.summary, createdByProviderInstanceId: toSel.instanceId, createdAt: at(part.atMs), updatedAt: at(part.atMs),
        },
        item: {
          ...base, type: "handoff", status: part.status === "failed" ? "failed" : part.status === "pending" ? "running" : "completed",
          completedAt: part.status === "pending" ? null : at(part.atMs), contextHandoffId, fromProviderThreadIds: [fromProviderThreadId], toProviderThreadId,
          fromProviderInstanceIds: [fromSel.instanceId], toProviderInstanceId: toSel.instanceId, fromModelSelections: [fromSel], toModel: toSel.model,
          strategy: "full_thread_summary", ...(part.summary ? { summary: part.summary } : {}),
        },
      };
    }
    case "notification":
      return { item: { ...base, type: "notification", status: part.outcome === "failed" ? "failed" : "completed", completedAt: at(part.atMs), source: { kind: part.sourceKind }, outcome: part.outcome, summary: nonEmpty(part.summary, "Background update"), ...(part.detail !== undefined ? { detail: part.detail } : {}) } };
    case "checkpoint":
      return { item: { ...base, type: "checkpoint", status: "completed", completedAt: at(part.atMs), checkpointId: CheckpointId.make(part.checkpointId), scopeId: scopeId(context.thread.id), files: part.files.map((f) => ({ path: nonEmpty(f.path, "file"), kind: "modified" as const, additions: f.additions, deletions: f.deletions })) } };
    case "run_interrupt_request":
      return { item: { ...base, type: "run_interrupt_request", status: "completed", completedAt: at(part.atMs), message: part.message } };
    case "thread_created": {
      const targetSel = falqModelSelection(part.targetHarness, part.targetModel);
      return { item: { ...base, type: "thread_created", status: "completed", completedAt: at(part.atMs), targetThreadId: ThreadId.make(part.targetThreadId), targetRunId: part.targetRunId !== null ? falqRunId(part.targetRunId) : null, targetProviderInstanceId: targetSel.instanceId, targetModel: nonEmpty(targetSel.model, "default") } };
    }
  }
}

function errorItem(context: ThreadContext, turn: FalqTurnState, liveFloorSeq: number): OrchestrationV2TurnItem | null {
  if (turn.error === null) return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs, lim = parseUsageLimitFromText(turn.error, atMs);
  const usageLimit = isUsageLimitErrorCode(turn.errorCode) || lim.isUsageLimit;
  const resetAt = turn.resetAt ?? (lim.isUsageLimit ? lim.resetAt : null);
  return {
    ...itemBase(context, turn, `${turn.id}:error`, turnMaxOrdinal(turn, liveFloorSeq) + 2, atMs),
    type: "error", status: "failed", completedAt: at(atMs),
    failure: {
      class: usageLimit ? "usage_limit" : "provider_error", message: nonEmpty(turn.error.slice(0, 4_096), "The turn failed."),
      code: turn.errorCode?.trim() ? turn.errorCode.trim().slice(0, 128) : lim.errorCode,
      retryable: usageLimit ? true : null, ...(resetAt !== null ? { resetAt } : {}),
    },
  };
}

function interruptItem(context: ThreadContext, turn: FalqTurnState, liveFloorSeq: number): OrchestrationV2TurnItem | null {
  if (turn.status !== "interrupted" && turn.status !== "cancelled") return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs;
  const early = (turn.error !== null && /before[_ ]provider[_ ]start/i.test(turn.error)) || (turn.parts.length === 0 && turn.usage === null && turn.context === null);
  return {
    ...itemBase(context, turn, `${turn.id}:interrupted`, turnMaxOrdinal(turn, liveFloorSeq) + 1, atMs),
    type: "run_interrupt_result", status: "interrupted", completedAt: at(atMs),
    message: turn.stopReason ?? (early ? EARLY_INTERRUPT_DETAIL : RUN_STOPPED_BY_USER_REASON),
  };
}

function proposedPlanItem(context: ThreadContext, turn: FalqTurnState, liveFloorSeq: number): OrchestrationV2TurnItem | null {
  if (turn.status !== "completed" || !turn.hasProposedPlan || turn.parts.some((p) => p.kind === "proposed_plan")) return null;
  const textPart = turn.parts.findLast((p) => p.kind === "text");
  const markdown = textPart?.kind === "text" ? textPart.text.trim() : "";
  if (markdown === "") return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs;
  return {
    ...itemBase(context, turn, `${turn.id}:proposed_plan`, turnMaxOrdinal(turn, liveFloorSeq) + 3, atMs),
    type: "proposed_plan", status: "completed", completedAt: at(atMs), planId: PlanId.make(`falq:${turn.id}:plan`), markdown, streaming: false,
  };
}

const endItems = (context: ThreadContext, turn: FalqTurnState, liveFloorSeq: number) =>
  [interruptItem(context, turn, liveFloorSeq), errorItem(context, turn, liveFloorSeq), proposedPlanItem(context, turn, liveFloorSeq)].filter((i) => i !== null);

function forkItem({ thread }: ThreadContext, turns: ReadonlyArray<FalqTurnState>, liveFloorSeq: number): OrchestrationV2TurnItem | null {
  const source = thread.forkedFrom;
  if (source === null) return null;
  const named = turns.findIndex(({ id }) => source.type === "run" && id === source.runId);
  const own = turns.findIndex(({ id }) => id.startsWith(`turn:${thread.id}:`));
  const inheritedCount = named !== -1 ? named + 1 : own !== -1 ? own : turns.length;
  const lastInherited = inheritedCount > 0 ? turns[inheritedCount - 1] : undefined;
  return {
    id: TurnItemId.make(`falq:fork:${thread.id}`), threadId: thread.id, runId: null, nodeId: null,
    providerThreadId: falqProviderThreadId(thread.id), providerTurnId: null, nativeItemRef: null, parentItemId: null,
    ordinal: lastInherited !== undefined ? turnMaxOrdinal(lastInherited, liveFloorSeq) + 500 : Math.max(0, liveFloorSeq * SEQ_STRIDE) + 500,
    title: null, startedAt: thread.createdAt, updatedAt: thread.createdAt, completedAt: thread.createdAt,
    type: "fork", status: "completed", source, targetThreadId: thread.id,
  };
}

const scopeOf = ({ thread, cwd }: ThreadContext): OrchestrationV2CheckpointScope => ({
  id: scopeId(thread.id), threadId: thread.id, runId: null, nodeId: NodeId.make(`falq:${thread.id}`),
  parentScopeId: null, providerThreadId: null, kind: "root_run", ordinalWithinParent: 0, advancesAppRunCount: true, cwd: nonEmpty(cwd, "."), createdAt: thread.createdAt,
});

const checkpointOf = ({ thread }: ThreadContext, turn: FalqTurnState): OrchestrationV2Checkpoint => ({
  id: checkpointId(turn), threadId: thread.id, scopeId: scopeId(thread.id), runId: falqRunId(turn.id), nodeId: nodeId(turn),
  parentCheckpointId: null, ordinalWithinScope: turn.ordinal, appRunOrdinal: turn.ordinal, ref: CheckpointRef.make(turn.id),
  ...(hasFiles(turn) ? {} : { conversationOnly: true as const }), status: "ready", files: turn.files ?? [], capturedAt: at(turn.completedAtMs ?? turn.startedAtMs),
});

function leadingHandoffCount(turn: FalqTurnState): number { let c = 0; while (c < turn.parts.length && turn.parts[c]?.kind === "handoff") c++; return c; }
const liveTurnBase = (turn: FalqTurnState, liveFloorSeq: number) => (liveFloorSeq > 0 ? (liveFloorSeq + 1) * SEQ_STRIDE : SEQ_STRIDE) + Math.max(0, turn.ordinal - 1) * LIVE_TURN_STRIDE;

function promptOrdinal(turn: FalqTurnState, liveFloorSeq: number): number {
  if (turn.prompt?.seq && turn.prompt.seq > 0) return turn.prompt.seq * SEQ_STRIDE;
  const minSeq = turnMinSeq(turn);
  return minSeq > 0 ? Math.max(1, minSeq * SEQ_STRIDE - 50) : liveTurnBase(turn, liveFloorSeq) + leadingHandoffCount(turn) * SEQ_STRIDE;
}

function partOrdinal(turn: FalqTurnState, part: FalqTurnPart, index: number, liveFloorSeq: number): number {
  if (part.seq && part.seq > 0) return part.seq * SEQ_STRIDE;
  const minSeq = turnMinSeq(turn);
  if (minSeq > 0) {
    let lastSeq = turn.prompt?.seq && turn.prompt.seq > 0 ? turn.prompt.seq : minSeq, stepsAfter = index + 1;
    for (let i = 0; i < index; i += 1) { const s = turn.parts[i]?.seq; if (s && s > 0) { lastSeq = s; stepsAfter = index - i; } }
    return lastSeq * SEQ_STRIDE + Math.min(stepsAfter * 10, SEQ_STRIDE - 10);
  }
  return liveTurnBase(turn, liveFloorSeq) + (index < leadingHandoffCount(turn) ? index : index + 1) * SEQ_STRIDE;
}

function turnMaxOrdinal(turn: FalqTurnState, liveFloorSeq: number): number {
  let max = turn.prompt !== null ? promptOrdinal(turn, liveFloorSeq) : 0;
  if (turn.deferredWork && turn.deferredWork.last_seq > 0) max = Math.max(max, turn.deferredWork.last_seq * SEQ_STRIDE);
  for (let i = 0; i < turn.parts.length; i += 1) max = Math.max(max, partOrdinal(turn, turn.parts[i]!, i, liveFloorSeq));
  return max === 0 ? liveTurnBase(turn, liveFloorSeq) : max;
}

const turnPromptEntities = (context: ThreadContext, turn: FalqTurnState, prompt: FalqPrompt, previous: FalqTurnState | undefined, liveFloorSeq: number) =>
  promptEntities(context, turn, prompt, promptOrdinal(turn, liveFloorSeq), turn.status === "queued" ? "queued_turn" : "turn_start", modelSwitchOf(context, turn, previous));

const hasDeferrableWorkParts = (turn: FalqTurnState) => turn.parts.some((p) => p.kind === "thinking" || (p.kind === "tool" && !isAlwaysInlineCardTool(p.name)));

function deferredWorkAnchorEntity(context: ThreadContext, turn: FalqTurnState, liveFloorSeq: number): PartEntities | null {
  const dw = turn.deferredWork;
  if (dw == null || dw.tool_count + dw.thinking_count < 1 || hasDeferrableWorkParts(turn)) return null;
  const startedAtMs = dw.started_at > 0 ? dw.started_at : turn.startedAtMs;
  const endedAtMs = dw.ended_at >= startedAtMs && dw.ended_at > 0 ? dw.ended_at : (turn.completedAtMs ?? startedAtMs);
  const anchorOrdinal = dw.first_seq > 0 ? dw.first_seq * SEQ_STRIDE : promptOrdinal(turn, liveFloorSeq) + 1;
  const lastOrdinal = dw.last_seq > 0 ? dw.last_seq * SEQ_STRIDE + (SEQ_STRIDE - 1) : anchorOrdinal + (SEQ_STRIDE - 1);
  return {
    item: {
      ...itemBase(context, turn, `${turn.id}:deferred-work`, anchorOrdinal, startedAtMs),
      updatedAt: at(endedAtMs), type: "reasoning", status: "completed", completedAt: at(endedAtMs), text: "", streaming: false,
      deferredWork: { cursor: encodeFalqDeferredWorkCursor(turn.id), itemCount: dw.tool_count + dw.thinking_count, lastOrdinal, deferredTurn: true },
    },
  };
}

function turnEntities(context: ThreadContext, turn: FalqTurnState, previous: FalqTurnState | undefined, liveFloorSeq: number): ReadonlyArray<PartEntities> {
  const deferredAnchor = deferredWorkAnchorEntity(context, turn, liveFloorSeq);
  return [
    ...(turn.prompt === null ? [] : [turnPromptEntities(context, turn, turn.prompt, previous, liveFloorSeq)]),
    ...(deferredAnchor === null ? [] : [deferredAnchor]),
    ...turn.parts.map((p, i) => partEntities(context, turn, p, i, liveFloorSeq)),
    ...endItems(context, turn, liveFloorSeq).map((item) => ({ item })),
  ];
}

// ---- the open thread ----

type EventBody = OrchestrationV2DomainEvent extends infer E ? (E extends OrchestrationV2DomainEvent ? Pick<E, "type" | "payload"> : never) : never;
interface QueuedTurn { readonly turn: FalqTurnState; readonly row: FalqQueuedMessage; }
interface OutgoingSteer { readonly text: string; readonly prompt: FalqPrompt; shown: boolean; }

const turnRecordChanged = (a: FalqTurnState, b: FalqTurnState) =>
  a.status !== b.status || a.turnEnded !== b.turnEnded || a.hasProposedPlan !== b.hasProposedPlan || a.completedAtMs !== b.completedAtMs ||
  a.errorCode !== b.errorCode || a.resetAt !== b.resetAt || a.usage !== b.usage || a.context !== b.context || a.files !== b.files;

export interface FalqThreadListener { readonly emit: (item: OrchestrationV2ThreadStreamItem) => void; readonly textDeltas: boolean; }
export type FalqBtwEvent = Extract<FalqEvent, { readonly event: "btw_delta" | "btw_done" }>;
export interface FalqBtwTurnState { readonly topicId: string; readonly turnId: string; readonly status: "streaming" | "complete" | "cancelled" | "error"; readonly answer: string; readonly injectText: string; readonly error: string; }
export interface FalqWorktreeSetupState { readonly threadId: string; readonly worktreePath: string; readonly status: string; readonly error: string; readonly updatedAtMs: number; readonly projectId: string; readonly terminalId: string; readonly startedAtMs: number; readonly output: string; readonly sequence: number; }

const numbered = (turns: ReadonlyArray<FalqTurnState>): ReadonlyArray<FalqTurnState> => turns.map((t, i) => (t.ordinal === i + 1 ? t : { ...t, ordinal: i + 1 }));
const MAX_UNCLAIMED_EVENTS = 500;
const MAX_BTW_TURNS = 200;
const BTW_DONE_STATUS: Readonly<Record<string, FalqBtwTurnState["status"]>> = { complete: "complete", done: "complete", cancelled: "cancelled", error: "error" };

export interface FalqThreadModelOptions {
  readonly thread: OrchestrationV2AppThread; readonly cwd: string; readonly contextWindow: number | null;
  readonly goal?: OrchestrationV2ProviderGoal | null; readonly attachments: ReadonlyMap<string, ChatAttachment>;
  readonly nextSequence: () => number; readonly now: () => number;
  readonly onUnknownTurn: () => void; readonly onSettled: (turnId: string) => void;
  readonly onBtw?: (event: FalqBtwEvent, state: FalqBtwTurnState) => void;
}

export interface FalqThreadHistory {
  readonly items: ReadonlyArray<FalqTurnItem>; readonly from?: string | undefined;
  readonly pending: ReadonlyArray<FalqTurn>; readonly cards: ReadonlyArray<FalqPendingCard>;
  readonly queue: FalqQueue; readonly todos: ReadonlyArray<FalqTodo>;
  readonly held: ReadonlyArray<FalqEvent>; readonly since: ReadonlyArray<FalqEvent>;
  readonly deferredTurns?: ReadonlyArray<FalqDeferredTurnWork> | undefined;
  readonly recentTurnFiles?: ReadonlyArray<{ readonly turn_id: string; readonly ok: boolean; readonly files: ReadonlyArray<{ readonly path: string; readonly old_path: string; readonly additions: number; readonly deletions: number }> }> | undefined;
  readonly contextTokens?: number | undefined; readonly hasMoreHistory?: boolean | undefined; readonly historyCursor?: string | null | undefined;
}

type DeltaEvent = Extract<FalqEvent, { readonly event: "text_delta" | "thinking_delta" | "tool_output_delta" }>;

export class FalqThreadModel {
  #loaded = false;
  #turns: ReadonlyArray<FalqTurnState> = [];
  #maxKnownSeq = 0;
  #context: ThreadContext;
  readonly #interruptedCompactions = new Set<string>();
  readonly #options: FalqThreadModelOptions;
  readonly #listeners = new Set<FalqThreadListener>();
  readonly #prompts = new Map<string, FalqPrompt>();
  #unclaimed: ReadonlyArray<FalqEvent> = [];
  #unknownTurnPending = false;
  #queue: ReadonlyArray<FalqQueuedMessage> = [];
  #holdsQueue = false;
  readonly #ownQueued = new Map<string, { readonly content: string; readonly prompt: FalqPrompt }>();
  #todos: ReadonlyArray<FalqTodo> = [];
  #subagents: ReadonlyArray<FalqSubagentState> = [];
  #runningTerminals: ReadonlyArray<FalqRunningTerminal> = [];
  readonly #subagentPlaces = new Map<string, SubagentPlace>();
  #steers: ReadonlyArray<OutgoingSteer> = [];
  readonly #btwTurns = new Map<string, FalqBtwTurnState>();
  readonly #btwListeners = new Set<(event: FalqBtwEvent, state: FalqBtwTurnState) => void>();
  #worktreeSetup: FalqWorktreeSetupState | null = null;
  #hasMoreHistory = false;
  #historyCursor: string | null = null;
  #staleFromCache = false;
  readonly #worktreeSetupListeners = new Set<(state: FalqWorktreeSetupState) => void>();
  #pendingDeltas: Array<DeltaEvent> = [];
  #deltaFrame: number | null = null;

  constructor(options: FalqThreadModelOptions) {
    this.#options = options;
    this.#context = { thread: options.thread, cwd: options.cwd, contextWindow: options.contextWindow, goal: options.goal ?? null, interruptedCompactions: this.#interruptedCompactions };
  }

  get loaded(): boolean { return this.#loaded; }
  get staleFromCache(): boolean { return this.#staleFromCache; }
  set staleFromCache(value: boolean) { this.#staleFromCache = value; }
  get turns(): ReadonlyArray<FalqTurnState> { this.#flushPendingDeltas(); return this.#turns; }
  get observed(): boolean { return this.#listeners.size > 0; }
  get hasMoreHistory(): boolean { return this.#hasMoreHistory; }
  get historyCursor(): string | null { return this.#historyCursor; }
  get queue(): ReadonlyArray<FalqQueuedMessage> { return this.#queue; }
  get worktreeSetup(): FalqWorktreeSetupState | null { return this.#worktreeSetup; }

  dispose(): void {
    if (this.#deltaFrame !== null && typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(this.#deltaFrame);
    this.#deltaFrame = null; this.#pendingDeltas = [];
  }

  get #active(): FalqTurnState | undefined { return this.#turns.find((t) => isOpenRun(t.status) && t.status !== "queued"); }
  get #liveFloorSeq(): number { let m = this.#maxKnownSeq; for (const t of this.#turns) { const x = turnMaxSeq(t); if (x > m) m = x; } return m; }
  #recordMaxSeq(turns: ReadonlyArray<FalqTurnState>): void { for (const t of turns) { const x = turnMaxSeq(t); if (x > this.#maxKnownSeq) this.#maxKnownSeq = x; } }
  #handoffs(context: ThreadContext, liveFloorSeq: number): ReadonlyArray<OrchestrationV2ContextHandoff> {
    return this.#turns.flatMap((t) => t.parts.flatMap((p, i) => (p.kind === "handoff" ? (partEntities(context, t, p, i, liveFloorSeq).handoff ?? []) : [])));
  }

  activity(): FalqThreadActivity | undefined {
    const turn = this.#active ?? this.#turns.find((c) => c.status === "queued") ?? this.#turns.at(-1);
    if (turn === undefined) return undefined;
    const req = turn.parts.findLast((p): p is FalqRequestPart => isRequestPart(p) && p.state === "pending");
    const lim = turn.status === "failed" ? parseUsageLimitFromText(turn.error, turn.completedAtMs ?? turn.startedAtMs) : { isUsageLimit: false, errorCode: null, resetAt: null };
    const usageLimit = turn.status === "failed" && (isUsageLimitErrorCode(turn.errorCode) || lim.isUsageLimit);
    return {
      turnId: turn.id, status: turn.status, requestedAtMs: turn.startedAtMs, completedAtMs: turn.completedAtMs, error: turn.error,
      errorClass: turn.status === "failed" ? (usageLimit ? "usage_limit" : "provider_error") : null,
      errorCode: turn.status === "failed" ? (turn.errorCode?.trim() || lim.errorCode) : null,
      resetAt: turn.status === "failed" ? (turn.resetAt ?? (usageLimit ? lim.resetAt : null)) : null,
      request: req === undefined ? null : { callId: req.callId, kind: req.kind === "approval" ? resolveApprovalKind(req.tool, req.requestKind) : "user_input", atMs: req.atMs },
    };
  }

  setHistoryPagination(hasMore: boolean, cursor: string | null): void { this.#hasMoreHistory = hasMore; this.#historyCursor = hasMore ? cursor : null; }

  setDeferredTurns(deferred: ReadonlyArray<FalqDeferredTurnWork> | undefined): void {
    if (!deferred?.length) return;
    const byId = new Map(deferred.map((e) => [e.turn_id, e]));
    let changed = false;
    const next = this.#turns.map((turn) => {
      const dw = byId.get(turn.id);
      if (dw === undefined) return turn;
      if (dw.last_seq > this.#maxKnownSeq) this.#maxKnownSeq = dw.last_seq;
      const validTiming = dw.started_at > 0 && dw.ended_at >= dw.started_at;
      const startedAtMs = validTiming ? dw.started_at : turn.startedAtMs;
      const completedAtMs = validTiming ? dw.ended_at : turn.completedAtMs;
      const nextDeferred = hasDeferrableWorkParts(turn) ? null : dw;
      if (turn.deferredWork === nextDeferred && turn.startedAtMs === startedAtMs && turn.completedAtMs === completedAtMs) return turn;
      changed = true;
      return { ...turn, startedAtMs, completedAtMs, deferredWork: nextDeferred };
    });
    if (changed) this.#turns = next;
  }

  mergeTurnWork(turnId: string, items: ReadonlyArray<FalqTurnItem>): void {
    if (!this.loaded || items.length === 0) return;
    const existing = this.#turns.find((t) => t.id === turnId);
    if (existing === undefined) return;
    const loaded = readFalqHistory({ items, held: [], running: new Set(), prompts: this.#prompts, attachments: this.#options.attachments, steers: () => [], nowMs: this.#options.now() }).turns.find((t) => t.id === turnId);
    if (!loaded?.parts.length) return;
    const existingSeqs = new Set(existing.parts.flatMap((p) => (p.seq && p.seq > 0 ? [p.seq] : [])));
    const added = loaded.parts.filter((p) => !p.seq || p.seq <= 0 || !existingSeqs.has(p.seq));
    if (added.length === 0 && existing.deferredWork == null) return;
    const mergedParts = [...existing.parts, ...added].toSorted((a, b) => ((a.seq ?? 0) > 0 && (b.seq ?? 0) > 0 && a.seq !== b.seq ? a.seq! - b.seq! : a.atMs - b.atMs));
    this.#turns = this.#turns.map((t) => (t.id === turnId ? { ...t, parts: mergedParts, deferredWork: null } : t));
    this.#recordMaxSeq(this.#turns);
  }

  listen(listener: FalqThreadListener): () => void {
    this.#flushPendingDeltas();
    listener.emit(this.#snapshotItem());
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  load(history: FalqThreadHistory): void {
    this.dispose();
    const known = new Map(this.#turns.map((t) => [t.id, t])), nowMs = this.#options.now();
    const { turns, rest } = readFalqHistory({
      items: history.items, held: history.held.filter(isFalqTurnEvent), running: new Set(history.pending.map(({ id }) => id)),
      prompts: this.#prompts, attachments: this.#options.attachments,
      steers: (id) => (known.get(id)?.parts ?? []).flatMap((p) => (p.kind === "steer" ? [p.prompt] : [])), nowMs,
    });
    let next: ReadonlyArray<FalqTurnState> = turns.map((t) => {
      const old = known.get(t.id);
      return old === undefined ? t : { ...t, files: old.files, usage: t.usage ?? old.usage, context: t.context ?? old.context, harness: t.harness ?? old.harness, model: t.model ?? old.model, reasoningEffort: t.reasoningEffort ?? old.reasoningEffort };
    });
    const joint = history.from === undefined ? -1 : this.#turns.findIndex(({ id }) => id === history.from);
    if (joint > 0) next = [...this.#turns.slice(0, joint), ...next];
    next = numbered(next);
    const listed = new Set(next.map((t) => t.id));
    for (const turn of history.pending) {
      if (!listed.has(turn.id)) {
        next = [...next, newFalqTurn(turn.id, next.length + 1, turn.phase === "queued" ? "queued" : "running", this.#prompts.get(turn.id) ?? this.#storedPrompt(turn.id, turn.prompt, turn.created_at), turn.created_at)];
      }
    }
    this.#turns = next; this.#recordMaxSeq(next);
    this.#subagentPlaces.clear(); this.#unclaimed = []; this.#unknownTurnPending = false; this.#steers = []; this.#staleFromCache = false; this.#loaded = true;
    for (const ev of rest) this.#receive(ev);
    for (const { id } of history.pending) {
      const cards = history.cards.filter((c) => c.turn_id === id);
      this.#update(id, (t) => (isOpenRun(t.status) ? restoreFalqCards(t, cards) : t));
    }
    this.#queue = history.queue.items; this.#holdsQueue = history.queue.held; this.#todos = history.todos;
    for (const ev of history.since) {
      if (ev.event === "queue_updated") this.#queue = ev.data.items;
      if (ev.event === "queue_held") this.#holdsQueue = ev.data.held;
      if (ev.event === "todo_updated") this.#todos = ev.data.todos;
      if (ev.event === "btw_delta" || ev.event === "btw_done") this.#applyBtw(ev);
    }
    for (const { turn_id: turnId, ok, files } of history.recentTurnFiles ?? []) {
      if (ok) this.#update(turnId, (t) => ({ ...t, files: files.map((f) => ({ path: f.path, kind: f.old_path !== "" && f.old_path !== f.path ? "renamed" : "modified", additions: f.additions, deletions: f.deletions })) }));
    }
    if (history.contextTokens && history.contextTokens > 0) {
      const last = this.#turns.at(-1);
      if (last !== undefined && last.context === null) this.#update(last.id, (t) => ({ ...t, context: { usedTokens: history.contextTokens!, atMs: t.completedAtMs ?? nowMs } }));
    }
    if (history.deferredTurns?.length) this.setDeferredTurns(history.deferredTurns);
    if (history.hasMoreHistory !== undefined) this.setHistoryPagination(history.hasMoreHistory, history.historyCursor ?? null);
    this.#emitSnapshot();
  }

  prepend(items: ReadonlyArray<FalqTurnItem>, options?: { readonly deferredTurns?: ReadonlyArray<FalqDeferredTurnWork> | undefined; readonly hasMoreHistory?: boolean | undefined; readonly historyCursor?: string | null | undefined; readonly silent?: boolean | undefined }): void {
    if (!this.loaded || items.length === 0) return;
    const known = new Map(this.#turns.map((t) => [t.id, t]));
    const older = readFalqHistory({ items, held: [], running: new Set(), prompts: this.#prompts, attachments: this.#options.attachments, steers: () => [], nowMs: this.#options.now() }).turns.map((t) => {
      const old = known.get(t.id);
      return { ...t, files: old?.files ?? null, usage: t.usage ?? old?.usage ?? null, context: t.context ?? old?.context ?? null, harness: t.harness ?? old?.harness ?? null, model: t.model ?? old?.model ?? null, reasoningEffort: t.reasoningEffort ?? old?.reasoningEffort ?? null };
    });
    const added = new Set(older.map(({ id }) => id));
    this.#turns = numbered([...older, ...this.#turns.filter(({ id }) => !added.has(id))]);
    this.#recordMaxSeq(this.#turns);
    if (options?.deferredTurns?.length) this.setDeferredTurns(options.deferredTurns);
    if (options?.hasMoreHistory !== undefined) this.setHistoryPagination(options.hasMoreHistory, options.historyCursor ?? null);
    if (options?.silent !== true) this.#emitSnapshot();
  }

  apply(event: FalqEvent): void {
    if ((event.event === "text_delta" || event.event === "thinking_delta" || event.event === "tool_output_delta") && typeof globalThis.requestAnimationFrame === "function" && this.#active !== undefined) {
      this.#enqueueDelta(event);
      return;
    }
    this.#flushPendingDeltas();
    this.#apply(event);
  }

  #enqueueDelta(event: DeltaEvent): void {
    const last = this.#pendingDeltas.at(-1);
    if (last?.event === event.event) {
      if (event.event === "tool_output_delta" && last.event === "tool_output_delta") {
        if (last.data.call_id === event.data.call_id) this.#pendingDeltas[this.#pendingDeltas.length - 1] = { event: "tool_output_delta", data: { ...last.data, chunk: last.data.chunk + event.data.chunk } };
        else this.#pendingDeltas.push(event);
      } else if (event.event !== "tool_output_delta" && last.event !== "tool_output_delta") {
        this.#pendingDeltas[this.#pendingDeltas.length - 1] = { event: event.event, data: { ...last.data, text: last.data.text + event.data.text } } as typeof event;
      }
    } else this.#pendingDeltas.push(event);
    if (this.#deltaFrame === null) {
      this.#deltaFrame = globalThis.requestAnimationFrame(() => { this.#deltaFrame = null; this.#flushPendingDeltas(); });
    }
  }

  #flushPendingDeltas(): void {
    if (this.#deltaFrame !== null && typeof globalThis.cancelAnimationFrame === "function") { globalThis.cancelAnimationFrame(this.#deltaFrame); this.#deltaFrame = null; }
    if (this.#pendingDeltas.length === 0) return;
    const pending = this.#pendingDeltas;
    this.#pendingDeltas = [];
    for (const ev of pending) this.#apply(ev);
  }

  #apply(event: FalqEvent): void {
    if (event.event === "queue_updated") return this.#setQueue(event.data.items);
    if (event.event === "queue_held") { if (event.data.held !== this.#holdsQueue) { this.#holdsQueue = event.data.held; this.#emitSnapshot(); } return; }
    if (event.event === "todo_updated") { this.#todos = event.data.todos; if (this.loaded) this.#emit([{ type: "plan.updated", payload: this.#plan() }]); return; }
    if (event.event === "btw_delta" || event.event === "btw_done") return this.#applyBtw(event);
    if (!isFalqTurnEvent(event)) return;
    const before = this.#turns;
    if (event.event === "request_resolved" || event.event === "card_resolved") {
      const atMs = this.#options.now();
      this.#turns = this.#turns.map((t) => (event.data.turn_id !== "" && t.id === event.data.turn_id) || t.parts.some((p) => isRequestPart(p) && p.callId === event.data.call_id && p.state === "pending") ? applyFalqTurnEvent(t, event, atMs) : t);
    } else this.#receive(event);
    this.#emitChanges(before);
  }

  refreshAttachments(): void { if (this.loaded) this.#emitSnapshot(); }
  clearUnknownTurnLookup(): void { this.#unknownTurnPending = false; }
  btwTurn(turnId: string): FalqBtwTurnState | undefined { return this.#btwTurns.get(turnId); }
  btwTurns(): ReadonlyArray<FalqBtwTurnState> { return [...this.#btwTurns.values()]; }
  listenBtw(l: (event: FalqBtwEvent, state: FalqBtwTurnState) => void): () => void { this.#btwListeners.add(l); return () => void this.#btwListeners.delete(l); }
  setWorktreeSetup(state: FalqWorktreeSetupState): void { this.#worktreeSetup = state; for (const l of this.#worktreeSetupListeners) l(state); }
  listenWorktreeSetup(l: (state: FalqWorktreeSetupState) => void): () => void { if (this.#worktreeSetup !== null) l(this.#worktreeSetup); this.#worktreeSetupListeners.add(l); return () => void this.#worktreeSetupListeners.delete(l); }

  #applyBtw(event: FalqBtwEvent): void {
    const { topic_id: topicId, turn_id: turnId } = event.data, prev = this.#btwTurns.get(turnId);
    const state: FalqBtwTurnState = event.event === "btw_delta"
      ? { topicId: topicId || prev?.topicId || "", turnId, status: "streaming", answer: (prev?.answer ?? "") + event.data.delta, injectText: prev?.injectText ?? "", error: prev?.error ?? "" }
      : { topicId: topicId || prev?.topicId || "", turnId, status: BTW_DONE_STATUS[event.data.status] ?? (event.data.error ? "error" : "complete"), answer: event.data.answer || prev?.answer || "", injectText: event.data.inject_text, error: event.data.error };
    this.#btwTurns.delete(turnId); this.#btwTurns.set(turnId, state);
    if (this.#btwTurns.size > MAX_BTW_TURNS) { const o = this.#btwTurns.keys().next(); if (!o.done) this.#btwTurns.delete(o.value); }
    for (const l of this.#btwListeners) l(event, state);
    this.#options.onBtw?.(event, state);
  }

  #closeRunningCompactions(turnId: string, endedAtMs: number): void {
    this.#update(turnId, (turn) => {
      let changed = false;
      const parts = turn.parts.map((p) => p.kind === "compaction" && p.open === true ? ((changed = true), this.#interruptedCompactions.add(compactionKey(turn.id, p.atMs)), { ...p, open: false, endedAtMs }) : p);
      return changed ? { ...turn, parts } : turn;
    });
  }

  hasRunningCompaction(): boolean { return this.#turns.some((t) => t.parts.some((p) => p.kind === "compaction" && p.open === true)); }
  interruptCompaction(nowMs: number = this.#options.now()): void {
    this.#flushPendingDeltas();
    const before = this.#turns;
    let touched = false;
    for (const t of this.#turns) if (t.parts.some((p) => p.kind === "compaction" && p.open === true)) { touched = true; this.#closeRunningCompactions(t.id, nowMs); }
    if (touched) this.#emitChanges(before);
  }

  setLimitRecovery(recovery: OrchestrationV2LimitRecovery | null): void {
    if (JSON.stringify(this.#context.thread.limitRecovery ?? null) === JSON.stringify(recovery)) return;
    this.#context = { ...this.#context, thread: { ...this.#context.thread, limitRecovery: recovery } };
    this.#emit([{ type: "thread.metadata-updated", payload: this.#context.thread }]);
  }

  #receive(event: FalqEvent): void {
    const nowMs = this.#options.now();
    if (event.event === "turn_settled") {
      const id = event.data.turn_id;
      this.#adopt(id);
      if (event.data.phase === "cancelled") this.#closeRunningCompactions(id, event.data.completed_at || nowMs);
      this.#update(id, (t) => applyFalqTurnEvent(t, event, nowMs));
      this.#options.onSettled(id);
      return;
    }
    if (event.event === "turn_steered") {
      const { turn_id: id, text, created_at: atMs } = event.data;
      if (!this.#turns.some((t) => t.id === id)) return this.#claimLater(event);
      const own = this.#steers.find((s) => s.text === text);
      this.#steers = this.#steers.filter((s) => s !== own);
      if (own?.shown === true) return;
      this.#update(id, (t) => steerFalqTurn(t, own?.prompt ?? { messageId: `${id}:steer:${atMs}`, text, attachments: [], atMs }));
      return;
    }
    const isMeta = event.event === "compaction_started" || event.event === "compaction_completed" || event.event === "context_handoff";
    const interrupted = event.event === "compaction_completed" && (event.data.status === "interrupted" || event.data.overridden === true);
    if (isMeta && event.data.turn_id !== "" && this.#turns.some((t) => t.id === event.data.turn_id)) {
      if (interrupted) this.#closeRunningCompactions(event.data.turn_id, nowMs);
      else this.#update(event.data.turn_id, (t) => applyFalqTurnEvent(t, event, nowMs));
      return;
    }
    const active = this.#active ?? (isMeta ? this.#turns.at(-1) : undefined);
    if (active !== undefined) {
      if (interrupted) this.#closeRunningCompactions(active.id, nowMs);
      else this.#update(active.id, (t) => applyFalqTurnEvent(t, event, nowMs));
      return;
    }
    const queued = this.#turns.find((t) => t.status === "queued");
    if (queued !== undefined) { this.#update(queued.id, (t) => applyFalqTurnEvent({ ...t, status: "running" }, event, nowMs)); return; }
    this.#claimLater(event);
  }

  #claimLater(event: FalqEvent): void {
    const next = [...this.#unclaimed, event];
    this.#unclaimed = next.length > MAX_UNCLAIMED_EVENTS ? next.slice(next.length - MAX_UNCLAIMED_EVENTS) : next;
    if (!this.#unknownTurnPending) { this.#unknownTurnPending = true; this.#options.onUnknownTurn(); }
  }

  #adopt(id: string, prompt: FalqPrompt | null = null): void {
    const nowMs = this.#options.now();
    if (!this.#turns.some((t) => t.id === id)) {
      this.#turns = [...this.#turns, newFalqTurn(id, (this.#turns.at(-1)?.ordinal ?? 0) + 1, "running", this.#prompts.get(id) ?? prompt, prompt?.atMs ?? nowMs)];
    }
    const events = this.#unclaimed;
    this.#unclaimed = []; this.#unknownTurnPending = false;
    this.#update(id, (t) => events.reduce((n, e) => applyFalqTurnEvent(n, e, nowMs), t));
  }

  #update(id: string, update: (turn: FalqTurnState) => FalqTurnState): void { this.#turns = this.#turns.map((t) => (t.id === id ? update(t) : t)); }

  send(turnId: string, prompt: FalqPrompt, selection?: ModelSelection): void {
    this.#flushPendingDeltas();
    this.#prompts.set(turnId, prompt);
    if (this.#turns.some((t) => t.id === turnId)) return;
    const before = this.#turns, sel = selection ?? this.#context.thread.modelSelection;
    const reasoning = sel.options?.find((o) => o.id === FALQ_REASONING_OPTION);
    this.#turns = [...before, newFalqTurn(turnId, (before.at(-1)?.ordinal ?? 0) + 1, this.#active === undefined ? "starting" : "queued", prompt, prompt.atMs, {
      harness: String(sel.instanceId), model: sel.model, reasoningEffort: reasoning === undefined ? null : String(reasoning.value),
    })];
    this.#emitChanges(before);
  }

  seedForkTurns(turns: ReadonlyArray<FalqTurnState>, pagination?: { readonly hasMoreHistory: boolean; readonly historyCursor: string | null }): void {
    if (pagination !== undefined) this.setHistoryPagination(pagination.hasMoreHistory, pagination.historyCursor);
    this.#turns = numbered(turns); this.#loaded = true; this.#emitSnapshot();
  }

  unsend(turnId: string): void { this.#prompts.delete(turnId); this.#turns = this.#turns.filter((t) => t.id !== turnId); this.#emitSnapshot(); }

  start(turnId: string, prompt: { readonly text: string; readonly atMs: number } | null): void {
    this.#flushPendingDeltas();
    const before = this.#turns;
    this.#adopt(turnId, prompt === null ? null : this.#storedPrompt(turnId, prompt.text, prompt.atMs));
    this.#update(turnId, (t) => (t.status === "starting" || t.status === "queued" ? { ...t, status: "running" } : t));
    this.#emitChanges(before);
  }

  steering(text: string, prompt: FalqPrompt): void { this.#steers = [...this.#steers, { text, prompt, shown: false }]; }
  steered(prompt: FalqPrompt, turnId: string | null): void {
    this.#flushPendingDeltas();
    const steer = this.#steers.find((c) => c.prompt === prompt);
    if (steer === undefined || steer.shown) return;
    if (turnId === null) { this.#steers = this.#steers.filter((c) => c !== steer); return; }
    steer.shown = true;
    this.#change(turnId, (t) => steerFalqTurn(t, prompt));
  }

  #findCallTarget(pred: (p: FalqTurnPart) => boolean): FalqTurnState | undefined { return this.#active ?? this.#turns.findLast((t) => t.parts.some(pred)); }
  answer(callId: string, state: "resolved" | "declined" | "cancelled", answers?: Readonly<Record<string, unknown>>): void {
    this.#flushPendingDeltas();
    const target = this.#findCallTarget((p) => isRequestPart(p) && p.callId === callId);
    if (target) this.#change(target.id, (t) => answerFalqRequest(t, callId, state, this.#options.now(), answers));
  }
  answerLink(callId: string, state: "resolved" | "declined" | "cancelled" | "failed", detail: FalqLinkResolution = {}): void {
    this.#flushPendingDeltas();
    const target = this.#findCallTarget((p) => p.kind === "link" && p.callId === callId);
    if (target) this.#change(target.id, (t) => answerFalqLinkRequest(t, callId, state, this.#options.now(), detail));
  }
  answerHandoff(callId: string, state: "resolved" | "declined" | "cancelled", detail: FalqHandoffResolution = {}): void {
    this.#flushPendingDeltas();
    const target = this.#findCallTarget((p) => p.kind === "handoff_request" && p.callId === callId);
    if (target) this.#change(target.id, (t) => answerFalqHandoffRequest(t, callId, state, this.#options.now(), detail));
  }

  hasProposedPlan(): boolean { return this.#turns.some((t) => t.hasProposedPlan || t.parts.some((p) => p.kind === "proposed_plan")); }

  queued(row: Pick<FalqQueuedMessage, "id" | "content">, prompt: FalqPrompt): void {
    this.#ownQueued.set(row.id, { content: row.content, prompt });
    const turnId = this.#queuedTurnId(row.id), before = this.#turns;
    if (before.some((t) => t.id === turnId)) { this.#prompts.set(turnId, prompt); this.#update(turnId, (t) => ({ ...t, prompt })); this.#emitChanges(before); }
    else this.#emitSnapshot();
  }
  queuedPrompt(queueId: string): FalqPrompt | undefined { return this.#queuedTurns.find(({ row }) => row.id === queueId)?.turn.prompt ?? undefined; }
  readonly #queuedTurnId = (queueId: string) => `turn:${this.#context.thread.id}:${queueId}`;

  #setQueue(items: ReadonlyArray<FalqQueuedMessage>): void {
    for (const { row, turn } of this.#queuedTurns) if (turn.prompt !== null && !items.some(({ id }) => id === row.id)) this.#prompts.set(turn.id, turn.prompt);
    this.#queue = items; this.#emitSnapshot();
  }

  get #queuedTurns(): ReadonlyArray<QueuedTurn> {
    const started = new Set(this.#turns.map((t) => t.id)), last = this.#turns.at(-1)?.ordinal ?? 0;
    return this.#queue.filter(({ id }) => !started.has(this.#queuedTurnId(id))).map((row, index) => {
      const id = this.#queuedTurnId(row.id), own = this.#ownQueued.get(row.id);
      const stored: FalqPrompt = { ...this.#storedPrompt(id, row.content, row.created_at), attachments: readJsonStrings(row.attachments_json).flatMap((b) => this.#options.attachments.get(b) ?? []) };
      const prompt = own === undefined ? stored : own.content === row.content ? own.prompt : { ...stored, messageId: own.prompt.messageId };
      return { row, turn: newFalqTurn(id, last + 1 + index, "queued", prompt, row.created_at) };
    });
  }

  get queueHeld(): boolean {
    if (this.#holdsQueue) return true;
    const last = this.#turns.at(-1);
    return last === undefined || (!isOpenRun(last.status) && last.status !== "completed");
  }

  #plan(): OrchestrationV2PlanArtifact { return planOf(this.#context, this.#todos, this.#active ?? this.#turns.at(-1)); }

  setSubagents(tasks: ReadonlyArray<FalqSubagentState>): void {
    const prev = new Set(this.#subagents);
    this.#subagents = tasks;
    if (!this.loaded) return;
    const events: Array<EventBody> = [];
    tasks.forEach((task, i) => {
      if (prev.has(task)) return;
      const { subagent, item } = this.#subagentEntities(this.#context, task, i);
      events.push({ type: "subagent.updated", payload: subagent }, { type: "turn-item.updated", payload: item });
    });
    if (this.#turns.length > 0) events.push({ type: "provider-thread.updated", payload: providerThreadOf(this.#context, this.#turns, this.#handoffs(this.#context, this.#liveFloorSeq), this.#subagents, this.#runningTerminals) });
    this.#emit(events);
  }

  setRunningTerminals(terminals: ReadonlyArray<FalqRunningTerminal>): void {
    if (terminals.length === this.#runningTerminals.length && terminals.every((t, i) => t.terminalId === this.#runningTerminals[i]?.terminalId && t.label === this.#runningTerminals[i]?.label)) return;
    this.#runningTerminals = terminals;
    if (this.loaded && this.#turns.length > 0) {
      this.#emit([{ type: "provider-thread.updated", payload: providerThreadOf(this.#context, this.#turns, this.#handoffs(this.#context, this.#liveFloorSeq), this.#subagents, this.#runningTerminals) }]);
    }
  }

  #subagentEntities(context: ThreadContext, task: FalqSubagentState, index: number) {
    const liveFloorSeq = this.#liveFloorSeq;
    let place = this.#subagentPlaces.get(task.id) ?? null;
    let turn = this.#turns.find(({ id }) => id === place?.turnId);
    if (turn === undefined) {
      this.#subagentPlaces.delete(task.id);
      place = placeSubagent(task, this.#turns, liveFloorSeq, this.#subagentPlaces.values());
      turn = this.#turns.find(({ id }) => id === place?.turnId);
      if (place !== null) this.#subagentPlaces.set(task.id, place);
    }
    const subagent = subagentOf(context, task, turn);
    return { subagent, item: subagentTurnItem(context, task, subagent, turn, place?.ordinal ?? (liveFloorSeq > 0 ? liveFloorSeq * SEQ_STRIDE : 0) + index + 1) };
  }

  setContextUsage(usedTokens: number): void {
    const last = this.#turns.at(-1);
    if (last !== undefined && last.context === null) this.#change(last.id, (t) => ({ ...t, context: { usedTokens, atMs: t.completedAtMs ?? this.#options.now() } }));
  }
  setFiles(turnId: string, files: ReadonlyArray<OrchestrationV2CheckpointFileSummary>): void { this.#change(turnId, (t) => ({ ...t, files })); }

  pendingRequest(callId: string): FalqRequestPart | undefined {
    return this.#active?.parts.findLast((p): p is FalqRequestPart => isRequestPart(p) && p.callId === callId && p.state === "pending");
  }
  #pendingByItem<K extends "secret" | "link" | "handoff_request">(itemId: string, kind: K): Extract<FalqRequestPart, { readonly kind: K }> | undefined {
    for (const turn of this.#active !== undefined ? [this.#active, ...this.#turns] : this.#turns) {
      const part = turn.parts.find((c, i) => partId(turn, c, i) === itemId);
      if (part?.kind === kind && part.state === "pending") return part as Extract<FalqRequestPart, { readonly kind: K }>;
    }
    return undefined;
  }
  pendingSecret(itemId: string) { return this.#pendingByItem(itemId, "secret"); }
  pendingLink(itemId: string) { return this.#pendingByItem(itemId, "link"); }
  pendingHandoff(itemId: string) { return this.#pendingByItem(itemId, "handoff_request"); }

  setThread(thread: OrchestrationV2AppThread, cwd: string, contextWindow: number | null = this.#context.contextWindow, goal: OrchestrationV2ProviderGoal | null = this.#context.goal ?? null): void {
    const before = this.#context.thread.forkedFrom;
    const goalChanged = JSON.stringify(this.#context.goal ?? null) !== JSON.stringify(goal);
    this.#context = { thread, cwd, contextWindow, goal, interruptedCompactions: this.#interruptedCompactions };
    if (!this.loaded) return;
    if (JSON.stringify(before) !== JSON.stringify(thread.forkedFrom)) return this.#emitSnapshot();
    const events: Array<EventBody> = [{ type: "thread.metadata-updated", payload: thread }, { type: "provider-session.updated", payload: sessionOf(this.#context, this.#turns) }];
    if (goalChanged && this.#turns.length > 0) {
      events.push({ type: "provider-thread.updated", payload: providerThreadOf(this.#context, this.#turns, this.#handoffs(this.#context, this.#liveFloorSeq), this.#subagents, this.#runningTerminals) });
    }
    this.#emit(events);
  }

  projection(): OrchestrationV2ThreadProjection {
    this.#flushPendingDeltas();
    const context = this.#context;
    const thread = this.#turns.length > 0 && context.thread.activeProviderThreadId === null ? { ...context.thread, activeProviderThreadId: falqProviderThreadId(context.thread.id) } : context.thread;
    const eff = thread === context.thread ? context : { ...context, thread };
    const queued = this.#queuedTurns, held = this.queueHeld, liveFloorSeq = this.#liveFloorSeq;
    const entities = [...this.#turns, ...queued.map(({ turn }) => turn)].flatMap((t, i, ts) => turnEntities(eff, t, turnBefore(ts, i), liveFloorSeq));
    const delegated = this.#subagents.map((task, i) => this.#subagentEntities(eff, task, i));
    const fork = forkItem(eff, this.#turns, liveFloorSeq);
    const items = [...entities.flatMap(({ item }) => (item === null ? [] : [item])), ...delegated.map(({ item }) => item), ...(fork === null ? [] : [fork])].toSorted((a, b) => a.ordinal - b.ordinal);
    const checkpointed = this.#turns.filter(hasCheckpoint);
    const handoffs = entities.flatMap(({ handoff }) => (handoff === undefined ? [] : [handoff]));
    return {
      thread,
      runs: [...this.#turns.map((t) => runOf(eff, t)), ...queued.map((n, i) => queuedRunOf(eff, n, i + 1, held))],
      attempts: [], nodes: [], subagents: delegated.map(({ subagent }) => subagent),
      providerSessions: this.#turns.length === 0 ? [] : [sessionOf(eff, this.#turns)],
      providerThreads: this.#turns.length === 0 ? [] : [providerThreadOf(eff, this.#turns, handoffs, this.#subagents, this.#runningTerminals)],
      providerTurns: this.#turns.map((t) => providerTurnOf(eff, t)),
      runtimeRequests: entities.flatMap(({ request }) => request ?? []),
      messages: entities.flatMap(({ message }) => message ?? []),
      plans: this.#todos.length === 0 ? [] : [this.#plan()],
      turnItems: items,
      checkpointScopes: checkpointed.length === 0 ? [] : [scopeOf(eff)],
      checkpoints: checkpointed.map((t) => checkpointOf(eff, t)),
      contextHandoffs: handoffs, contextTransfers: entities.flatMap(({ transfer }) => transfer ?? []),
      visibleTurnItems: items.map((item, position): OrchestrationV2ProjectedTurnItem => ({ position, visibility: item === fork ? "synthetic" : "local", sourceThreadId: thread.id, sourceItemId: item.id, item })),
      updatedAt: thread.updatedAt,
    };
  }

  #change(id: string, update: (turn: FalqTurnState) => FalqTurnState): void { const before = this.#turns; this.#update(id, update); this.#emitChanges(before); }
  #snapshotItem(): OrchestrationV2ThreadStreamItem {
    return { kind: "snapshot", snapshotSequence: this.#options.nextSequence(), projection: this.projection(), ...(this.#hasMoreHistory ? { hasMoreHistory: true, historyCursor: this.#historyCursor } : {}) };
  }
  #emitSnapshot(): void { if (this.#listeners.size > 0) this.#emitItem(this.#snapshotItem()); }
  #emitItem(item: OrchestrationV2ThreadStreamItem): void { for (const l of this.#listeners) l.emit(item); }
  #emit(events: ReadonlyArray<EventBody>): void {
    for (const event of events) {
      const sequence = this.#options.nextSequence();
      this.#emitItem({ kind: "event", sequence, event: { ...event, id: EventId.make(`falq:${sequence}`), threadId: this.#context.thread.id, occurredAt: at(this.#options.now()) } as OrchestrationV2DomainEvent });
    }
  }

  #emitChanges(before: ReadonlyArray<FalqTurnState>): void {
    if (this.#listeners.size === 0 || before === this.#turns) return;
    const previous = new Map(before.map((t) => [t.id, t]));
    const lost = before.length > this.#turns.length ||
      this.#turns.some((t) => { const old = previous.get(t.id); return old !== undefined && ((old.prompt !== null && old.prompt.messageId !== t.prompt?.messageId) || t.parts.length < old.parts.length); }) ||
      (this.#queue.length > 0 && this.#turns.some((t) => previous.get(t.id)?.status !== t.status));
    if (lost) return this.#emitSnapshot();
    const events: Array<EventBody> = [], context = this.#context, liveFloorSeq = this.#liveFloorSeq;
    let sessionChanged = false;
    for (const [position, turn] of this.#turns.entries()) {
      const old = previous.get(turn.id);
      if (old === turn || (old !== undefined && this.#emitTextDelta(old, turn))) continue;
      if (old === undefined || turnRecordChanged(old, turn)) {
        sessionChanged = true;
        events.push({ type: old === undefined ? "run.created" : "run.updated", payload: runOf(context, turn) }, { type: "provider-turn.updated", payload: providerTurnOf(context, turn) });
      }
      if ((turn.files !== old?.files && hasFiles(turn)) || (turn.completedAtMs !== old?.completedAtMs && hasCheckpoint(turn))) {
        events.push({ type: "checkpoint-scope.created", payload: scopeOf(context) }, { type: "checkpoint.captured", payload: checkpointOf(context, turn) });
      }
      const changed = turn.parts.flatMap((p, i) => (old?.parts[i] === p ? [] : [partEntities(context, turn, p, i, liveFloorSeq)]));
      if (turn.prompt !== null && (old?.prompt !== turn.prompt || (old !== undefined && leadingHandoffCount(old) !== leadingHandoffCount(turn)))) {
        changed.unshift(turnPromptEntities(context, turn, turn.prompt, turnBefore(this.#turns, position), liveFloorSeq));
      }
      for (const { item, message, request, handoff, transfer } of changed) {
        if (message !== undefined) events.push({ type: "message.updated", payload: message });
        if (request !== undefined) events.push({ type: "runtime-request.updated", payload: request });
        if (handoff !== undefined) events.push({ type: "context-handoff.updated", payload: handoff });
        if (transfer !== undefined) events.push({ type: "context-transfer.updated", payload: transfer });
        if (item !== null) events.push({ type: "turn-item.updated", payload: item });
      }
      if (turn.status !== old?.status || turn.error !== old.error || turn.errorCode !== old.errorCode || turn.resetAt !== old.resetAt) {
        for (const item of endItems(context, turn, liveFloorSeq)) events.push({ type: "turn-item.updated", payload: item });
      }
    }
    if (sessionChanged) {
      events.unshift(
        { type: "provider-session.updated", payload: sessionOf(context, this.#turns) },
        { type: "provider-thread.updated", payload: providerThreadOf(context, this.#turns, this.#handoffs(context, liveFloorSeq), this.#subagents, this.#runningTerminals) },
      );
    }
    this.#emit(events);
  }

  #emitTextDelta(old: FalqTurnState, turn: FalqTurnState): boolean {
    for (const l of this.#listeners) if (!l.textDeltas) return false;
    const index = turn.parts.length - 1, part = turn.parts[index], before = old.parts[index];
    if (!part || !before || (part.kind !== "text" && part.kind !== "thinking") || before.kind !== part.kind || !before.open || !part.open || old.parts.length !== turn.parts.length || turnRecordChanged(old, turn)) return false;
    const id = partId(turn, part, index);
    const delta = { kind: "text-delta" as const, sequence: this.#options.nextSequence(), offset: before.text.length, chunk: part.text.slice(before.text.length), occurredAt: at(this.#options.now()) };
    this.#emitItem(part.kind === "text" ? { ...delta, target: "message", id: MessageId.make(id), mirrorItemId: TurnItemId.make(id) } : { ...delta, target: "turn-item", id: TurnItemId.make(id) });
    return true;
  }

  #storedPrompt(turnId: string, text: string, atMs: number): FalqPrompt {
    return { messageId: falqUserMessageId(this.#context.thread.id, turnId), text, attachments: [], atMs };
  }
}
