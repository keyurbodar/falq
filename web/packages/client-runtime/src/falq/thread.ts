/** One open Falq thread as the projection and stream items the app's thread store consumes. */
import type { AuthMcpClientAccess } from "@falq/contracts/auth";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@falq/contracts/baseSchemas";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointFileSummary,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2FileSearchResult,
  OrchestrationV2LimitRecovery,
  OrchestrationV2ModelSwitch,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2SecretRequestField,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@falq/contracts/orchestrationV2";
import { RUN_STOPPED_BY_USER_REASON } from "@falq/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@falq/contracts/providerInstance";
import type { ThreadTokenUsageSnapshot } from "@falq/contracts/providerRuntime";
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import type {
  ProviderApprovalPushHooks,
  ProviderRequestKind,
} from "@falq/contracts/providerPolicy";
import { viewedImagePreviewPath } from "@falq/shared/mediaPreview";
import { resolveT3McpToolId } from "@falq/shared/t3McpToolPresentation";
import { sentMessageFromToolItem } from "@falq/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  at,
  driverOf,
  FALQ_REASONING_OPTION,
  type FalqThreadActivity,
  falqModelSelection,
  falqProviderThreadId,
  falqRequestId,
  falqRunId,
  falqSessionId,
  falqUserMessageId,
  isOpenRun,
  isUsageLimitErrorCode,
  normalizeIsoDateTime,
} from "./mapping.ts";
import type { FalqAnswerInput } from "./client.ts";
import {
  answerFalqHandoffRequest,
  answerFalqLinkRequest,
  answerFalqRequest,
  applyFalqTurnEvent,
  canonicalInteractiveToolName,
  FALQ_QUESTION_ID,
  type FalqHandoffResolution,
  type FalqLinkResolution,
  type FalqMergeSource,
  type FalqPrompt,
  type FalqRequestPart,
  type FalqTurnPart,
  type FalqTurnState,
  isAlwaysInlineCardTool,
  isFalqTurnEvent,
  isRequestPart,
  newFalqTurn,
  readFalqHistory,
  restoreFalqCards,
  steerFalqTurn,
  turnMaxSeq,
  turnMinSeq,
} from "./turns.ts";
import {
  type FalqDeferredTurnWork,
  type FalqEvent,
  type FalqLimitRecovery,
  type FalqPendingCard,
  type FalqQueue,
  type FalqQueuedMessage,
  type FalqTodo,
  type FalqTurn,
  type FalqTurnItem,
  readJsonRecord,
  readJsonStrings,
} from "./wire.ts";

/** Detail shown when a turn is cancelled/interrupted before provider execution produces output. */
export const EARLY_INTERRUPT_DETAIL = "Run interrupted before provider start";

export interface ParsedUsageLimitText {
  readonly isUsageLimit: boolean;
  readonly errorCode: "usage_limit_reached" | null;
  readonly resetAt: string | null;
}

const USAGE_LIMIT_PHRASES: ReadonlyArray<string> = [
  "you've hit your weekly limit",
  "hit your weekly limit",
  "hit your limit",
  "weekly limit",
  "5-hour limit",
  "five-hour limit",
  "session limit",
  "plan limit",
  "usage limit",
  "usage_limit",
  "out of usage credits",
  "usage credits",
  "rate limit",
  "rate_limit",
  "quota exceeded",
  "resource_exhausted",
  "resource exhausted",
  "too many requests",
  "http 429",
  "status 429",
  "error 429",
  "429 too many requests",
  "capacity exhausted",
  "credit balance is too low",
  "spending cap",
];

const ISO_TIMESTAMP_RE =
  /\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})/;
const RELATIVE_RESET_RE =
  /(?:resets?\s+in|try\s+again\s+in|retry(?:\s+after|\s+in|-after:?)|available\s+in|wait)\s+((?:\d+\s*(?:d(?:ays?)?|h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?|ms)(?:\s*,?\s*(?:and\s+)?)?)+)/i;
const DURATION_PART_RE = /(\d+)\s*(d(?:ays?)?|h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?|ms)/gi;
const UNIX_RESET_RE = /\b(\d{10}|\d{13})\b/;

/**
 * Detects usage/rate-limit error text across Claude, Codex, Antigravity, OpenCode, and HTTP 429,
 * returning `errorCode: "usage_limit_reached"` and canonical ISO `resetAt` when parseable.
 */
export function parseUsageLimitFromText(
  message: string | null | undefined,
  nowMs: number = Date.now(),
): ParsedUsageLimitText {
  if (typeof message !== "string") {
    return { isUsageLimit: false, errorCode: null, resetAt: null };
  }
  const trimmed = message.trim();
  if (trimmed === "") {
    return { isUsageLimit: false, errorCode: null, resetAt: null };
  }
  const lower = trimmed.toLowerCase();
  if (!USAGE_LIMIT_PHRASES.some((phrase) => lower.includes(phrase))) {
    return { isUsageLimit: false, errorCode: null, resetAt: null };
  }

  let resetAt: string | null = null;

  const isoMatch = ISO_TIMESTAMP_RE.exec(trimmed);
  if (isoMatch !== null) {
    resetAt = normalizeIsoDateTime(isoMatch[0]);
  }

  if (resetAt === null) {
    const relMatch = RELATIVE_RESET_RE.exec(trimmed);
    const segment = relMatch?.[1];
    if (segment !== undefined) {
      let deltaMs = 0;
      for (const part of segment.matchAll(DURATION_PART_RE)) {
        const amount = Number.parseInt(part[1] ?? "", 10);
        const unit = (part[2] ?? "").toLowerCase();
        if (!Number.isFinite(amount) || amount <= 0) continue;
        if (unit.startsWith("d")) deltaMs += amount * 86_400_000;
        else if (unit.startsWith("h")) deltaMs += amount * 3_600_000;
        else if (unit === "ms") deltaMs += amount;
        else if (unit.startsWith("m")) deltaMs += amount * 60_000;
        else if (unit.startsWith("s")) deltaMs += amount * 1_000;
      }
      if (deltaMs > 0 && Number.isFinite(nowMs)) {
        resetAt = new Date(nowMs + deltaMs).toISOString();
      }
    }
  }

  if (resetAt === null) {
    const unixMatch = UNIX_RESET_RE.exec(trimmed);
    if (unixMatch?.[1] !== undefined) {
      const raw = Number.parseInt(unixMatch[1], 10);
      const ms = unixMatch[1].length === 13 ? raw : raw * 1_000;
      if (ms >= 1_000_000_000_000 && ms <= 4_102_444_800_000) {
        resetAt = new Date(ms).toISOString();
      }
    }
  }

  return {
    isUsageLimit: true,
    errorCode: "usage_limit_reached",
    resetAt,
  };
}

/** Converts Falq's wire `ThreadLimitRecovery` into T3's `OrchestrationV2LimitRecovery`. */
export function falqLimitRecoveryFromWire(
  recovery: FalqLimitRecovery | null | undefined,
): OrchestrationV2LimitRecovery | null {
  if (recovery == null) return null;
  const runId = recovery.run_id.trim();
  const resetAt = normalizeIsoDateTime(recovery.reset_at);
  if (runId === "" || resetAt === null) return null;
  return {
    runId: falqRunId(runId),
    resetAt,
    autoResume: recovery.auto_resume,
    snooze: recovery.snooze,
  };
}

const compactionKey = (turnId: string, atMs: number) => `${turnId}:${atMs}`;

/** Prefix for Falq deferred-work cursors passed to `view=work`. */
export const FALQ_DEFERRED_WORK_CURSOR_PREFIX = "falq-work:";

export function encodeFalqDeferredWorkCursor(turnId: string): string {
  return `${FALQ_DEFERRED_WORK_CURSOR_PREFIX}${turnId}`;
}

export function decodeFalqDeferredWorkCursor(
  cursor: string,
): { readonly turnId: string } | null {
  if (!cursor.startsWith(FALQ_DEFERRED_WORK_CURSOR_PREFIX)) return null;
  const rest = cursor.slice(FALQ_DEFERRED_WORK_CURSOR_PREFIX.length);
  if (rest === "") return null;
  // Backward-compatible with legacy `falq-work:<ordinal>:<baseSeq>:<turnId>` cursors.
  const legacyMatch = /^\d+:(?:\d+:)?(?<turnId>.+)$/.exec(rest);
  if (legacyMatch?.groups?.turnId !== undefined && legacyMatch.groups.turnId !== "") {
    return { turnId: legacyMatch.groups.turnId };
  }
  return { turnId: rest };
}

/**
 * Ordinal stride per persisted SQLite `turn_items.seq`.
 * Every persisted item gets `seq * SEQ_STRIDE`, leaving `1..999` after each item for synthetic
 * rows (subagents, error/interrupt/plan suffixes, fork dividers) so cross-page history, deferred
 * work unfolds, and live turns can NEVER collide.
 */
const SEQ_STRIDE = 1_000;
/** Stride per unpersisted live turn (or seq-less test turn). */
const LIVE_TURN_STRIDE = 100_000;

/** Drivers that support mid-turn active steering (others queue follow-ups cleanly). */
const ACTIVE_STEERING_DRIVERS: ReadonlySet<string> = new Set([
  "adk",
  "pi",
  "antigravity",
  "opencode",
  "codex",
]);

const BASE_SESSION_CAPABILITIES: OrchestrationV2ProviderSession["capabilities"] = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: true,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    supportsNativeGoals: true,
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    activeSteeringAcceptsAttachments: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: false,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: true,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "none",
    nativeRequestIds: "strong",
  },
  runtimePolicy: { enforcement: "client-boundary" },
};

export function sessionCapabilitiesFor(
  driver: ProviderDriverKind,
): OrchestrationV2ProviderSession["capabilities"] {
  const supportsActiveSteering = ACTIVE_STEERING_DRIVERS.has(String(driver));
  return {
    ...BASE_SESSION_CAPABILITIES,
    turns: {
      ...BASE_SESSION_CAPABILITIES.turns,
      supportsActiveSteering,
      supportsQueuedMessages: true,
    },
  };
}

const nonEmpty = (text: string, fallback: string) => (text.trim() === "" ? fallback : text.trim());

// ---- tool calls ----

const COMMAND_TOOLS = new Set(["bash", "bash_write", "shell", "execute"]);
const EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "hashline_edit",
  "apply_patch",
  "edit",
  "write",
]);
const FILE_READ_TOOLS = new Set([
  "read_file",
  "hashline_read",
  "read",
  "view_file",
  "view_image",
  "read_image",
  "image_view",
]);
const READ_TOOLS = new Set([...FILE_READ_TOOLS, "glob", "grep", "fuzzy_find"]);

const textArg = (args: Readonly<Record<string, unknown>>, ...names: ReadonlyArray<string>) => {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
};

function approvalKind(tool: string): ProviderRequestKind {
  const name = tool.toLowerCase();
  if (COMMAND_TOOLS.has(name)) return "command";
  if (EDIT_TOOLS.has(name)) return "file-change";
  if (READ_TOOLS.has(name)) return "file-read";
  return "permission";
}

export function resolveApprovalKind(tool: string, requestKind?: string): ProviderRequestKind {
  switch (requestKind) {
    case "command":
    case "file-read":
    case "file-change":
    case "mcp-elicitation":
    case "permission":
      return requestKind;
    case "push-hooks":
      return "command";
    default:
      return approvalKind(tool);
  }
}

function parsePushHooksDetails(json: string): ProviderApprovalPushHooks | undefined {
  const args = readJsonRecord(json);
  const branch = typeof args.branch === "string" ? args.branch : "";
  const files = Array.isArray(args.files)
    ? args.files.filter((entry): entry is string => typeof entry === "string")
    : [];
  const commands = Array.isArray(args.commands)
    ? args.commands.flatMap((entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).name === "string" &&
        typeof (entry as Record<string, unknown>).command === "string"
          ? [
              {
                name: (entry as Record<string, unknown>).name as string,
                command: (entry as Record<string, unknown>).command as string,
              },
            ]
          : [],
      )
    : [];
  if (branch === "" && files.length === 0 && commands.length === 0) return undefined;
  return { branch, files, commands };
}

function toAuthMcpClientAccess(value: string | undefined): AuthMcpClientAccess | undefined {
  switch (value) {
    case "read-only":
    case "approval-required":
    case "auto-accept-edits":
    case "auto":
    case "full-access":
      return value;
    default:
      return undefined;
  }
}

/** What the approval card shows: the command or file, or the call itself when it has neither. */
function approvalPrompt(tool: string, json: string): string {
  const args = readJsonRecord(json);
  const target = textArg(args, "command", "path", "file_path", "url", "query");
  return target ?? `${nonEmpty(tool, "tool")} ${json}`.trim();
}

// ---- questions ----

/** Falq asks a form of several fields as its JSON, to be answered with an object of field names. */
const QuestionForm = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.optionalKey(Schema.String),
    fields: Schema.NonEmptyArray(
      Schema.Struct({
        name: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty()),
        header: Schema.optionalKey(Schema.String),
        title: Schema.optionalKey(Schema.String),
        description: Schema.optionalKey(Schema.String),
        kind: Schema.optionalKey(Schema.String),
        required: Schema.optionalKey(Schema.Boolean),
        multiSelect: Schema.optionalKey(Schema.Boolean),
        multi_select: Schema.optionalKey(Schema.Boolean),
        options: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              value: Schema.String,
              label: Schema.optionalKey(Schema.String),
              description: Schema.optionalKey(Schema.String),
            }),
          ),
        ),
        allow_custom: Schema.optionalKey(Schema.Boolean),
        default_value: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const decodeForm = Schema.decodeUnknownOption(QuestionForm);
type FormField = (typeof QuestionForm.Type.fields)[number];

const YES_NO = [
  { value: "true", label: "Yes" },
  { value: "false", label: "No" },
];
const CHOICES = new Set(["SingleChoice", "MultiChoice"]);

function fieldQuestion(field: FormField, lead: string): OrchestrationV2UserInputQuestion {
  const { kind = "Text", name, title = "", description = "", default_value: initial = "" } = field;
  const choices: NonNullable<FormField["options"]> =
    kind === "Bool"
      ? YES_NO
      : CHOICES.has(kind) || (field.options !== undefined && field.options.length > 0)
        ? (field.options ?? [])
        : [];
  const header = nonEmpty(field.header ?? title, name);
  const asked = [lead, description].filter((text) => text.trim() !== "").join("\n\n");
  return {
    id: name,
    header,
    question: nonEmpty(asked, header),
    options: choices.map((choice) => {
      const label = nonEmpty(choice.label ?? "", nonEmpty(choice.value, "(empty)"));
      return {
        label,
        description: nonEmpty(choice.description ?? "", label),
        value: choice.value,
      };
    }),
    multiSelect:
      kind === "MultiChoice" || field.multiSelect === true || field.multi_select === true,
    allowCustomAnswer: choices.length === 0 || field.allow_custom === true,
    required: field.required === true,
    ...(initial === "" ? {} : { initialAnswer: initial }),
  };
}

type QuestionPart = Extract<FalqTurnPart, { readonly kind: "question" }>;

function questionsOf(
  part: Pick<QuestionPart, "question" | "options">,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const form = decodeForm(part.question);
  if (form._tag === "Some") {
    const { fields, message = "" } = form.value;
    return fields.map((field, index) => fieldQuestion(field, index === 0 ? message : ""));
  }
  return [
    {
      id: FALQ_QUESTION_ID,
      header: "Question",
      question: nonEmpty(part.question, "The agent has a question."),
      options: part.options.flatMap((option) =>
        option.trim() === ""
          ? []
          : [{ label: option.trim(), description: option.trim(), value: option }],
      ),
      allowCustomAnswer: true,
    },
  ];
}

const answerText = (answer: unknown): string =>
  Array.isArray(answer)
    ? answer.map(String).join(", ")
    : typeof answer === "string"
      ? answer
      : answer == null
        ? ""
        : JSON.stringify(answer);

/** How Falq takes `answers`: a form's fields as an object, and to any other question one text. */
export function falqQuestionAnswer(
  question: string,
  answers: Readonly<Record<string, unknown>>,
): Pick<FalqAnswerInput, "answer" | "answers_json"> {
  if (decodeForm(question)._tag === "None") {
    return { answer: answerText(answers[FALQ_QUESTION_ID] ?? Object.values(answers)[0]) };
  }
  const answers_json = JSON.stringify(answers);
  // A server that does not know `answers_json` hands `answer` to the agent as it is.
  return { answer: answers_json, answers_json };
}

// ---- entities ----

interface ThreadContext {
  readonly thread: OrchestrationV2AppThread;
  readonly cwd: string;
  /** How many tokens the thread's model takes, when Falq knows. */
  readonly contextWindow: number | null;
  readonly goal?: OrchestrationV2ProviderGoal | null;
  readonly interruptedCompactions?: ReadonlySet<string>;
}

const providerTurnId = (turn: FalqTurnState) => ProviderTurnId.make(turn.id);
const nodeId = (turn: FalqTurnState) => NodeId.make(turn.id);
function partId(turn: FalqTurnState, part: FalqTurnPart, index: number): string {
  if (part.seq !== undefined && part.seq > 0) {
    return `${turn.id}:seq:${part.seq}`;
  }
  return `${turn.id}:${index}`;
}
const optionalAt = (atMs: number | null) => (atMs === null ? null : at(atMs));
const scopeId = (threadId: string) => CheckpointScopeId.make(`falq:${threadId}`);
const checkpointId = (turn: FalqTurnState) => CheckpointId.make(turn.id);
/** Falq runs a turn once, so every started turn is its own attempt. */
const attemptId = (turn: FalqTurnState) =>
  turn.status === "queued" ? null : RunAttemptId.make(turn.id);
const hasFiles = (turn: FalqTurnState) => turn.files !== null && turn.files.length > 0;
const hasCheckpoint = (turn: FalqTurnState) => hasFiles(turn) || turn.completedAtMs !== null;

function turnModelSelection(context: ThreadContext, turn: FalqTurnState): ModelSelection {
  if (turn.harness === null && turn.model === null && turn.reasoningEffort === null) {
    return context.thread.modelSelection;
  }
  const base = falqModelSelection(
    turn.harness ?? String(context.thread.providerInstanceId),
    turn.model ?? context.thread.modelSelection.model,
  );
  if (turn.reasoningEffort === null) return base;
  return {
    ...base,
    options: [{ id: FALQ_REASONING_OPTION, value: turn.reasoningEffort }],
  };
}

function handoffPartOf(
  turn: FalqTurnState,
): Extract<FalqTurnPart, { readonly kind: "handoff" }> | undefined {
  return turn.parts.find(
    (part): part is Extract<FalqTurnPart, { readonly kind: "handoff" }> => part.kind === "handoff",
  );
}

function runOf(context: ThreadContext, turn: FalqTurnState): OrchestrationV2Run {
  const { thread } = context;
  const selection = turnModelSelection(context, turn);
  const handoff = handoffPartOf(turn);
  return {
    id: falqRunId(turn.id),
    threadId: thread.id,
    ordinal: turn.ordinal,
    providerInstanceId: selection.instanceId,
    modelSelection: selection,
    providerThreadId: falqProviderThreadId(thread.id),
    userMessageId: MessageId.make(turn.prompt?.messageId ?? `${turn.id}:u`),
    rootNodeId: null,
    activeAttemptId: attemptId(turn),
    status: turn.status,
    requestedAt: at(turn.startedAtMs),
    startedAt: turn.status === "queued" ? null : at(turn.startedAtMs),
    completedAt: optionalAt(turn.completedAtMs),
    checkpointId: hasCheckpoint(turn) ? checkpointId(turn) : null,
    contextHandoffId: handoff === undefined ? null : ContextHandoffId.make(handoff.id),
  };
}

export interface FalqRunningTerminal {
  readonly terminalId: string;
  readonly label: string;
}

export function pendingBackgroundTasksOf(
  subagents: ReadonlyArray<FalqSubagentState>,
  fallbackProviderInstanceId: ProviderInstanceId,
  runningTerminals: ReadonlyArray<FalqRunningTerminal> = [],
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  const subagentTasks: Array<OrchestrationV2PendingBackgroundTask> = subagents
    .filter((task) => task.status === "running")
    .map((task): OrchestrationV2PendingBackgroundTask => {
      const description = (task.title || task.prompt).trim();
      const childHarness = task.harness.trim();
      const childSelection =
        childHarness === "" ? null : falqModelSelection(childHarness, task.model.trim());
      return {
        kind: "subagent",
        taskId: task.id,
        childThreadId: ThreadId.make(task.id),
        providerInstanceId: childSelection?.instanceId ?? fallbackProviderInstanceId,
        ...(description === "" ? {} : { description }),
      };
    });
  const terminalTasks: Array<OrchestrationV2PendingBackgroundTask> = runningTerminals.map(
    (terminal): OrchestrationV2PendingBackgroundTask => {
      const label = terminal.label.trim();
      return {
        kind: "command",
        taskId: `terminal:${terminal.terminalId}`,
        ...(label === "" ? {} : { description: label }),
      };
    },
  );
  return [...subagentTasks, ...terminalTasks];
}

function contextUsageOf(
  context: ThreadContext,
  turns: ReadonlyArray<FalqTurnState>,
): { readonly snapshot: ThreadTokenUsageSnapshot; readonly atMs: number } | null {
  const source = turns.findLast((turn) => turn.context !== null || turn.usage !== null);
  if (source === undefined) return null;
  const usedTokens = Math.max(
    0,
    Math.floor(
      source.context !== null
        ? source.context.usedTokens
        : (source.usage?.inputTokens ?? 0) + (source.usage?.outputTokens ?? 0),
    ),
  );
  const maxTokens =
    context.contextWindow !== null && context.contextWindow > 0
      ? Math.floor(context.contextWindow)
      : undefined;
  const atMs = source.context?.atMs ?? source.completedAtMs ?? source.startedAtMs;
  return {
    atMs,
    snapshot: {
      usedTokens,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(source.usage !== null
        ? {
            inputTokens: Math.max(0, Math.floor(source.usage.inputTokens)),
            outputTokens: Math.max(0, Math.floor(source.usage.outputTokens)),
            cachedInputTokens: Math.max(0, Math.floor(source.usage.cachedInputTokens)),
          }
        : {}),
    },
  };
}

function providerThreadOf(
  context: ThreadContext,
  turns: ReadonlyArray<FalqTurnState>,
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  subagents: ReadonlyArray<FalqSubagentState> = [],
  runningTerminals: ReadonlyArray<FalqRunningTerminal> = [],
): OrchestrationV2ProviderThread {
  const { thread } = context;
  const active = turns.some((turn) => isOpenRun(turn.status) && turn.status !== "queued");
  const first = turns[0];
  const last = turns.at(-1);
  const contextUsage = contextUsageOf(context, turns);
  const updatedAtMs = Math.max(
    DateTime.toEpochMillis(thread.updatedAt),
    contextUsage?.atMs ?? 0,
  );
  return {
    id: falqProviderThreadId(thread.id),
    driver: driverOf(thread.providerInstanceId),
    providerInstanceId: thread.providerInstanceId,
    providerSessionId: falqSessionId(thread.id),
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: active ? "active" : "idle",
    firstRunOrdinal: first === undefined ? null : first.ordinal,
    lastRunOrdinal: last === undefined ? null : last.ordinal,
    handoffIds: handoffs.map((handoff) => handoff.id),
    forkedFrom: null,
    pendingBackgroundTasks: pendingBackgroundTasksOf(
      subagents,
      thread.providerInstanceId,
      runningTerminals,
    ),
    contextUsage: contextUsage?.snapshot ?? null,
    nativeMetadata:
      last === undefined ? null : { modelSelection: turnModelSelection(context, last) },
    goal: context.goal ?? null,
    createdAt: thread.createdAt,
    updatedAt: at(updatedAtMs),
  };
}

const PROVIDER_TURN_STATUS: Readonly<
  Partial<Record<OrchestrationV2Run["status"], OrchestrationV2ProviderTurn["status"]>>
> = {
  completed: "completed",
  interrupted: "interrupted",
  cancelled: "cancelled",
  failed: "failed",
};

function providerTurnOf(
  { thread, contextWindow }: ThreadContext,
  turn: FalqTurnState,
): OrchestrationV2ProviderTurn {
  return {
    id: providerTurnId(turn),
    providerThreadId: falqProviderThreadId(thread.id),
    nodeId: nodeId(turn),
    runAttemptId: attemptId(turn),
    nativeTurnRef: null,
    ordinal: turn.ordinal,
    status:
      PROVIDER_TURN_STATUS[turn.status] ??
      (turn.turnEnded ? "completed" : turn.status === "queued" ? "pending" : "running"),
    startedAt: at(turn.startedAtMs),
    completedAt: optionalAt(turn.completedAtMs),
    ...(turn.usage === null
      ? {}
      : {
          turnTokenUsage: {
            usageScope: "main_agent" as const,
            usageStatus: "complete" as const,
            inputTokens: Math.max(0, turn.usage.inputTokens),
            outputTokens: Math.max(0, turn.usage.outputTokens),
            cachedInputTokens: Math.max(0, turn.usage.cachedInputTokens),
            hasSubagents: false,
          },
        }),
    ...(turn.context === null
      ? {}
      : {
          tokenUsage: {
            usedTokens: Math.max(0, turn.context.usedTokens),
            ...(contextWindow === null ? {} : { maxTokens: contextWindow }),
            updatedAt: DateTime.formatIso(at(turn.context.atMs)),
          },
        }),
  };
}

/** A follow-up that waits, as the run it becomes. `position` counts from the front of the queue. */
function queuedRunOf(
  context: ThreadContext,
  { turn, row }: QueuedTurn,
  position: number,
  held: boolean,
): OrchestrationV2Run {
  const { instanceId, model } = context.thread.modelSelection;
  const selection =
    row.model === "" && row.harness === ""
      ? context.thread.modelSelection
      : falqModelSelection(row.harness || instanceId, row.model || model);
  return {
    ...runOf(context, turn),
    providerInstanceId: selection.instanceId,
    modelSelection: selection,
    queuePosition: position,
    queueHeld: held,
  };
}

const TODO_STATUS: Readonly<Record<string, "running" | "completed">> = {
  in_progress: "running",
  completed: "completed",
};

function planOf(
  { thread }: ThreadContext,
  todos: ReadonlyArray<FalqTodo>,
  turn: FalqTurnState | undefined,
): OrchestrationV2PlanArtifact {
  return {
    id: PlanId.make(`falq:${thread.id}:todos`),
    threadId: thread.id,
    runId: turn === undefined ? null : falqRunId(turn.id),
    nodeId: turn === undefined ? NodeId.make(`falq:${thread.id}`) : nodeId(turn),
    status: todos.every(({ status }) => status === "completed") ? "completed" : "active",
    kind: "todo_list",
    steps: todos.map(({ id, content, status }) => ({
      id,
      text: nonEmpty(content, "Untitled step"),
      status: TODO_STATUS[status] ?? "pending",
    })),
  };
}

/** A task this thread delegated, as the store keeps it. */
export interface FalqSubagentState {
  /** Also the id of the thread that works on it. */
  readonly id: string;
  readonly parentThreadId: string;
  readonly prompt: string;
  readonly status: "running" | "completed" | "cancelled" | "failed";
  readonly progress: string;
  readonly result: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number | null;
  readonly harness: string;
  readonly model: string;
  readonly title: string;
}

/** Where among a thread's items the row of a subagent stands. */
interface SubagentPlace {
  readonly turnId: string;
  readonly ordinal: number;
}

/** The place right after the part that delegated `task`, or null in a thread with no turns. */
function placeSubagent(
  task: FalqSubagentState,
  turns: ReadonlyArray<FalqTurnState>,
  liveFloorSeq: number,
  taken: Iterable<SubagentPlace>,
): SubagentPlace | null {
  // The call that delegated it answers with its id, before any that waits for it or asks of it.
  const isCall = (part: FalqTurnPart) => part.kind === "tool" && part.output.includes(task.id);
  const turn =
    turns.find(({ parts }) => parts.some(isCall)) ??
    turns.findLast(({ startedAtMs }) => startedAtMs <= task.startedAtMs) ??
    turns[0];
  if (turn === undefined) return null;
  const call = turn.parts.findIndex(isCall);
  const index =
    call !== -1
      ? call
      : isOpenRun(turn.status)
        ? turn.parts.length - 1
        : turn.parts.findLastIndex(({ atMs }) => atMs <= task.startedAtMs);
  let ordinal =
    index === -1
      ? promptOrdinal(turn, liveFloorSeq)
      : partOrdinal(turn, turn.parts[index]!, index, liveFloorSeq);
  const used = new Set<number>();
  for (const place of taken) used.add(place.ordinal);
  do ordinal += 1;
  while (used.has(ordinal));
  return { turnId: turn.id, ordinal };
}

function subagentOf(
  { thread }: ThreadContext,
  task: FalqSubagentState,
  turn: FalqTurnState | undefined,
): OrchestrationV2Subagent {
  const childHarness = task.harness.trim();
  const childModel = task.model.trim();
  const childTitle = task.title.trim();
  const childSelection =
    childHarness === "" && childModel === ""
      ? null
      : falqModelSelection(childHarness || String(thread.providerInstanceId), childModel);
  const providerInstanceId = childSelection?.instanceId ?? thread.providerInstanceId;
  const driver = driverOf(childHarness || String(providerInstanceId));
  return {
    id: NodeId.make(task.id),
    threadId: thread.id,
    runId: turn === undefined ? null : falqRunId(turn.id),
    parentNodeId: turn === undefined ? NodeId.make(`falq:${thread.id}`) : nodeId(turn),
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make(task.id),
    nativeTaskRef: null,
    prompt: task.prompt,
    title: childTitle === "" ? null : childTitle,
    model: childModel === "" ? null : childModel,
    ...(childSelection === null ? {} : { modelSelection: childSelection }),
    status: task.status,
    ...(task.progress === "" ? {} : { progress: task.progress }),
    result: task.result === "" ? null : task.result,
    startedAt: at(task.startedAtMs),
    completedAt: optionalAt(task.completedAtMs),
    updatedAt: at(task.completedAtMs ?? task.startedAtMs),
  };
}

function subagentTurnItem(
  context: ThreadContext,
  task: FalqSubagentState,
  subagent: OrchestrationV2Subagent,
  turn: FalqTurnState | undefined,
  ordinal: number,
): OrchestrationV2TurnItem {
  // Named after the task alone, so that its row stays one row wherever it is told of.
  const id = `falq:subagent:${task.id}`;
  const base =
    turn !== undefined
      ? itemBase(context, turn, id, ordinal, task.startedAtMs)
      : {
          id: TurnItemId.make(id),
          threadId: context.thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          title: null,
          startedAt: at(task.startedAtMs),
          updatedAt: at(task.completedAtMs ?? task.startedAtMs),
        };
  return {
    ...base,
    type: "subagent",
    status: task.status,
    completedAt: optionalAt(task.completedAtMs),
    updatedAt: at(task.completedAtMs ?? task.startedAtMs),
    title: subagent.title,
    subagentId: subagent.id,
    origin: subagent.origin,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    childThreadId: subagent.childThreadId,
    prompt: subagent.prompt,
    ...(subagent.progress === undefined ? {} : { progress: subagent.progress }),
    result: subagent.result,
  };
}

function sessionOf(
  { thread, cwd }: ThreadContext,
  turns: ReadonlyArray<FalqTurnState>,
): OrchestrationV2ProviderSession {
  const active = turns.find((turn) => isOpenRun(turn.status) && turn.status !== "queued");
  const driver = driverOf(thread.providerInstanceId);
  return {
    id: falqSessionId(thread.id),
    driver,
    providerInstanceId: thread.providerInstanceId,
    status: active === undefined ? "ready" : active.status === "waiting" ? "waiting" : "running",
    cwd: nonEmpty(cwd, "."),
    model: thread.modelSelection.model,
    capabilities: sessionCapabilitiesFor(driver),
    extensionStatuses: [],
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    lastError: null,
  };
}

function itemBase(
  { thread }: ThreadContext,
  turn: FalqTurnState,
  id: string,
  ordinal: number,
  atMs: number,
) {
  return {
    id: TurnItemId.make(id),
    threadId: thread.id,
    runId: falqRunId(turn.id),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: providerTurnId(turn),
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: at(atMs),
    updatedAt: at(atMs),
  };
}

/** What a fork or subagent handed back, as the message that brought it. */
const mergeTransfer = (
  { thread }: ThreadContext,
  turn: FalqTurnState,
  prompt: FalqPrompt,
  source: FalqMergeSource,
): OrchestrationV2ContextTransfer => ({
  id: ContextTransferId.make(`falq:merge:${prompt.messageId}`),
  type: "merge_back",
  sourceThreadId: ThreadId.make(source.threadId),
  targetThreadId: thread.id,
  sourcePoint: { threadId: ThreadId.make(source.threadId) },
  basePoint: null,
  sourceProviderInstanceId:
    source.harness === "" ? null : falqModelSelection(source.harness, "").instanceId,
  targetProviderInstanceId: thread.providerInstanceId,
  targetRunId: falqRunId(turn.id),
  // Falq writes the message into the thread at once, so nothing is left to wait for.
  status: "consumed",
  resolution: null,
  createdBy: "agent",
  error: null,
  createdAt: at(prompt.atMs),
  updatedAt: at(prompt.atMs),
  consumedAt: at(prompt.atMs),
});

/** How the turn's model differs from the turn before; undefined when it does not, or none is known. */
function modelSwitchOf(
  context: ThreadContext,
  turn: FalqTurnState,
  previous: FalqTurnState | undefined,
): OrchestrationV2ModelSwitch | undefined {
  // A handoff has a row of its own, which says the same; a turn with no reported model/harness/effort is unknown.
  if (
    previous === undefined ||
    handoffPartOf(turn) !== undefined ||
    (turn.harness === null && turn.model === null && turn.reasoningEffort === null)
  ) {
    return undefined;
  }
  const differs = (left: string | null, right: string | null) =>
    left !== null && right !== null && left !== right;
  const hasEffortOrModel =
    previous.model !== null ||
    turn.model !== null ||
    previous.reasoningEffort !== null ||
    turn.reasoningEffort !== null;
  const switched =
    differs(previous.harness, turn.harness) ||
    differs(previous.model, turn.model) ||
    // Without an effort of its own a turn ran at the model's default.
    (hasEffortOrModel && previous.reasoningEffort !== turn.reasoningEffort);
  return switched
    ? { from: turnModelSelection(context, previous), to: turnModelSelection(context, turn) }
    : undefined;
}

/** The newest turn before `index` whose model or effort is known, as merges and lost turns have none. */
const turnBefore = (turns: ReadonlyArray<FalqTurnState>, index: number) =>
  turns
    .slice(0, index)
    .findLast(
      ({ harness, model, reasoningEffort }) =>
        harness !== null || model !== null || reasoningEffort !== null,
    );

const userFields = { createdBy: "user", creationSource: "web" } as const;

function promptEntities(
  context: ThreadContext,
  turn: FalqTurnState,
  prompt: FalqPrompt,
  ordinal: number,
  intent: "turn_start" | "queued_turn" | "steer",
  modelSwitch?: OrchestrationV2ModelSwitch,
): PartEntities {
  const messageId = MessageId.make(prompt.messageId);
  const { mergedFrom } = prompt;
  const author =
    mergedFrom === undefined
      ? userFields
      : {
          createdBy: "agent" as const,
          creationSource: "server" as const,
          senderThreadId: ThreadId.make(mergedFrom.threadId),
        };
  const body = {
    text: prompt.text,
    attachments: prompt.attachments,
    ...(prompt.context === undefined ? {} : { context: prompt.context }),
  };
  return {
    ...(mergedFrom === undefined
      ? {}
      : { transfer: mergeTransfer(context, turn, prompt, mergedFrom) }),
    message: {
      ...author,
      ...body,
      id: messageId,
      threadId: context.thread.id,
      runId: falqRunId(turn.id),
      nodeId: null,
      role: "user",
      streaming: false,
      createdAt: at(prompt.atMs),
      updatedAt: at(prompt.atMs),
    },
    item: {
      ...itemBase(context, turn, `${turn.id}:user:${prompt.messageId}`, ordinal, prompt.atMs),
      ...author,
      ...body,
      ...(modelSwitch === undefined ? {} : { modelSwitch }),
      type: "user_message",
      status: "completed",
      completedAt: at(prompt.atMs),
      messageId,
      inputIntent: intent,
    },
  };
}

interface PartEntities {
  readonly item: OrchestrationV2TurnItem | null;
  readonly message?: OrchestrationV2ConversationMessage;
  readonly request?: OrchestrationV2RuntimeRequest;
  readonly handoff?: OrchestrationV2ContextHandoff;
  readonly transfer?: OrchestrationV2ContextTransfer;
}

const REQUEST_ITEM_STATUS = {
  pending: "waiting",
  resolved: "completed",
  declined: "completed",
  cancelled: "cancelled",
} as const;

function requestOf(
  { thread }: ThreadContext,
  turn: FalqTurnState,
  part: Extract<FalqRequestPart, { kind: "approval" | "question" }>,
): OrchestrationV2RuntimeRequest {
  return {
    id: falqRequestId(part.callId),
    nodeId: nodeId(turn),
    providerTurnId: providerTurnId(turn),
    nativeRequestRef: null,
    kind:
      part.kind === "question"
        ? "user_input"
        : resolveApprovalKind(part.tool, part.requestKind),
    status:
      part.state === "pending" ? "pending" : part.state === "cancelled" ? "cancelled" : "resolved",
    responseCapability: { type: "live", providerSessionId: falqSessionId(thread.id) },
    createdAt: at(part.atMs),
    resolvedAt: optionalAt(part.endedAtMs),
    ...(part.kind === "approval" && part.state !== "pending" && part.state !== "cancelled"
      ? { decision: part.state === "declined" ? ("decline" as const) : ("accept" as const) }
      : {}),
    ...(part.kind === "question" && part.answers !== null ? { answers: part.answers } : {}),
  };
}

const lineArg = (args: Readonly<Record<string, unknown>>, name: string) => {
  const value = Number(args[name] ?? Number.NaN);
  return Number.isInteger(value) && value > 0 ? value : undefined;
};

/**
 * A file read as the app tells one from other calls: by its name, with the file and lines it asked
 * for. The app has no type of item for it.
 */
function readInput(args: Readonly<Record<string, unknown>>, path: string) {
  const start = lineArg(args, "start_line") ?? lineArg(args, "offset");
  const limit = lineArg(args, "limit");
  const end =
    lineArg(args, "end_line") ?? (limit === undefined ? undefined : (start ?? 1) + limit - 1);
  return {
    ...args,
    path,
    ...(start === undefined ? {} : { start_line: start }),
    ...(end === undefined ? {} : { end_line: end }),
  };
}

/** What a `hashline_edit` changed: the diff it answered with, or while it runs the new lines. */
function hashlineChange(part: Extract<FalqTurnPart, { kind: "tool" }>) {
  const { diff } = readJsonRecord(part.output);
  if (typeof diff === "string" && diff !== "") {
    // Its header names no file, and the app writes one for hunks without any.
    const hunks = diff.startsWith("@@ ") ? 0 : diff.indexOf("\n@@ ") + 1;
    return { diffStr: diff.slice(hunks) };
  }
  const { edits } = readJsonRecord(part.args);
  const lines = (Array.isArray(edits) ? edits : []).flatMap((edit: unknown) =>
    typeof edit === "object" &&
    edit !== null &&
    "content" in edit &&
    typeof edit.content === "string"
      ? [edit.content]
      : [],
  );
  return lines.length === 0 ? {} : { newStr: lines.join("\n") };
}

/** What a search printed, a result a line: `<path>:<line>:<text>`, or a path alone. */
function searchResults(output: string): ReadonlyArray<OrchestrationV2FileSearchResult> {
  return output.split("\n").flatMap((line): ReadonlyArray<OrchestrationV2FileSearchResult> => {
    const match = /^(.+?):([1-9]\d{0,8}):(.*)$/.exec(line);
    if (match !== null) {
      return [{ fileName: match[1]!, line: Number(match[2]), preview: match[3]! }];
    }
    return line.trim() === "" ? [] : [{ fileName: line }];
  });
}

function isSendToUserTool(name: string): boolean {
  if (resolveT3McpToolId(name) === "send_to_user") return true;
  let base = name.trim().toLowerCase();
  if (base.startsWith("mcp tool ")) base = base.slice(9).trim();
  const du = base.lastIndexOf("__");
  if (du !== -1 && du + 2 < base.length) base = base.slice(du + 2);
  for (const sep of [":", ".", "/"] as const) {
    const idx = base.lastIndexOf(sep);
    if (idx !== -1 && idx + 1 < base.length) base = base.slice(idx + 1);
  }
  return base === "send_to_user";
}

function normalizeSendToUserOutput(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  rawOutput: string,
  state: Extract<FalqTurnPart, { readonly kind: "tool" }>["state"],
): unknown {
  if (state !== "completed") return rawOutput === "" ? undefined : rawOutput;
  if (sentMessageFromToolItem({ toolName, output: rawOutput }) !== undefined) {
    return rawOutput;
  }
  const parsed = readJsonRecord(rawOutput);
  if (
    parsed.isError === true ||
    parsed.is_error === true ||
    parsed.error != null ||
    parsed.ok === false
  ) {
    return rawOutput === "" ? undefined : rawOutput;
  }
  const message =
    textArg(parsed, "sentMessage", "sent_message", "message", "text") ??
    textArg(args, "text", "message", "sentMessage", "content");
  if (message !== undefined) {
    return JSON.stringify({ ok: true, sentMessage: message });
  }
  return rawOutput === "" ? undefined : rawOutput;
}

function toolItem(
  base: ReturnType<typeof itemBase>,
  part: Extract<FalqTurnPart, { kind: "tool" }>,
): OrchestrationV2TurnItem {
  const args = readJsonRecord(part.args);
  const name = part.name.toLowerCase();
  const timing = {
    ...base,
    status: part.state,
    completedAt: optionalAt(part.endedAtMs),
    updatedAt: at(part.endedAtMs ?? part.atMs),
  };
  const output = part.output === "" ? {} : { output: part.output };
  if (isSendToUserTool(part.name)) {
    const toolName =
      resolveT3McpToolId(part.name) === "send_to_user" ? part.name : "send_to_user";
    const resolvedOutput = normalizeSendToUserOutput(toolName, args, part.output, part.state);
    return {
      ...timing,
      ...(resolvedOutput === undefined ? {} : { output: resolvedOutput }),
      type: "dynamic_tool",
      toolName,
      input: args,
    };
  }
  const command = textArg(args, "command", "cmd");
  if (COMMAND_TOOLS.has(name) && command !== undefined) {
    return { ...timing, ...output, type: "command_execution", input: command };
  }
  const path = textArg(
    args,
    "path",
    "file_path",
    "filePath",
    "Path",
    "absolute_path",
    "AbsolutePath",
    "target_file",
  );
  // A file change shows its diff and has no place for the reason it failed.
  const failed = part.state === "failed" && part.output !== "";
  if (name === "hashline_edit" && path !== undefined && !failed) {
    return { ...timing, type: "file_change", fileName: path.trim(), ...hashlineChange(part) };
  }
  if (EDIT_TOOLS.has(name) && path !== undefined && !failed) {
    const patch = textArg(args, "patch") ?? part.diffStr;
    const oldStr = textArg(args, "old_str", "old_string");
    const newStr = textArg(args, "new_str", "new_string", "content");
    return {
      ...timing,
      type: "file_change",
      fileName: path.trim(),
      ...(patch === undefined ? {} : { diffStr: patch }),
      ...(oldStr === undefined ? {} : { oldStr }),
      ...(newStr === undefined ? {} : { newStr }),
    };
  }
  if (FILE_READ_TOOLS.has(name) && path !== undefined) {
    const trimmedPath = path.trim();
    const viewedImagePath = viewedImagePreviewPath(trimmedPath);
    return {
      ...timing,
      ...output,
      type: "dynamic_tool",
      toolName: name === "read" ? "read" : "read_file",
      ...(viewedImagePath !== undefined ? { viewedImagePath } : {}),
      input: readInput(args, trimmedPath),
    };
  }
  const pattern = textArg(args, "pattern", "query");
  if ((name === "grep" || name === "glob" || name === "fuzzy_find") && pattern !== undefined) {
    const results = failed ? [{ fileName: ".", preview: part.output }] : searchResults(part.output);
    return { ...timing, type: "file_search", pattern, results };
  }
  if (name === "web_search" && pattern !== undefined) {
    return {
      ...timing,
      type: "web_search",
      patterns: [pattern],
      results: part.output === "" ? [] : [{ snippet: part.output }],
    };
  }
  return {
    ...timing,
    ...output,
    type: "dynamic_tool",
    toolName: nonEmpty(part.name, "tool"),
    input: args,
  };
}

function partEntities(
  context: ThreadContext,
  turn: FalqTurnState,
  part: FalqTurnPart,
  index: number,
  liveFloorSeq: number,
): PartEntities {
  const ordinal = partOrdinal(turn, part, index, liveFloorSeq);
  const id = partId(turn, part, index);
  const base = itemBase(context, turn, id, ordinal, part.atMs);
  switch (part.kind) {
    case "steer":
      return promptEntities(context, turn, part.prompt, ordinal, "steer");
    case "text": {
      const messageId = MessageId.make(id);
      return {
        message: {
          createdBy: "agent",
          creationSource: "provider",
          id: messageId,
          threadId: context.thread.id,
          runId: falqRunId(turn.id),
          nodeId: null,
          role: "assistant",
          text: part.text,
          attachments: [],
          streaming: part.open,
          createdAt: at(part.atMs),
          updatedAt: at(part.endedAtMs ?? part.atMs),
        },
        item: {
          ...base,
          updatedAt: at(part.endedAtMs ?? part.atMs),
          type: "assistant_message",
          status: part.open ? "running" : "completed",
          completedAt: part.open ? null : at(part.endedAtMs ?? part.atMs),
          messageId,
          text: part.text,
          streaming: part.open,
        },
      };
    }
    case "thinking":
      return {
        item: {
          ...base,
          updatedAt: at(part.endedAtMs ?? part.atMs),
          type: "reasoning",
          status: part.open ? "running" : "completed",
          completedAt: part.open ? null : at(part.endedAtMs ?? part.atMs),
          text: part.text,
          streaming: part.open,
        },
      };
    case "tool":
      return { item: canonicalInteractiveToolName(part.name) !== null ? null : toolItem(base, part) };
    case "approval": {
      const pushHooks =
        part.requestKind === "push-hooks" ? parsePushHooksDetails(part.args) : undefined;
      return {
        request: requestOf(context, turn, part),
        item: {
          ...base,
          type: "approval_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          requestId: falqRequestId(part.callId),
          requestKind: resolveApprovalKind(part.tool, part.requestKind),
          prompt: approvalPrompt(part.tool, part.args),
          ...(pushHooks === undefined ? {} : { pushHooks }),
          options: [
            { decision: "accept", label: "Approve" },
            { decision: "acceptForSession", label: "Approve for this session" },
            { decision: "acceptAlways", label: "Always approve" },
            { decision: "decline", label: "Decline" },
          ],
        },
      };
    }
    case "question":
      return {
        request: requestOf(context, turn, part),
        item: {
          ...base,
          type: "user_input_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          requestId: falqRequestId(part.callId),
          questions: questionsOf(part),
        },
      };
    case "compaction": {
      const isOpen = part.open === true;
      const isInterrupted =
        context.interruptedCompactions?.has(compactionKey(turn.id, part.atMs)) === true ||
        (isOpen && (turn.status === "interrupted" || turn.status === "cancelled"));
      const endMs = part.endedAtMs ?? turn.completedAtMs ?? part.atMs;
      return {
        item: {
          ...base,
          providerThreadId: falqProviderThreadId(context.thread.id),
          updatedAt: at(isOpen && !isInterrupted ? part.atMs : endMs),
          type: "compaction",
          status: isInterrupted ? "interrupted" : isOpen ? "running" : "completed",
          completedAt: isOpen && !isInterrupted ? null : at(endMs),
          driver: driverOf(context.thread.providerInstanceId),
          ...(part.summary === "" ? {} : { summary: part.summary }),
          ...(part.beforeTokens > 0 ? { beforeTokenCount: part.beforeTokens } : {}),
          ...(part.afterTokens > 0 ? { afterTokenCount: part.afterTokens } : {}),
        },
      };
    }
    case "secret": {
      const url = part.url?.trim() ?? "";
      const placeholder = part.placeholder?.trim() ?? "";
      const mappedFields: ReadonlyArray<OrchestrationV2SecretRequestField> | undefined =
        part.fields !== undefined && part.fields.length > 0
          ? part.fields.map((field) => {
              const name = nonEmpty(field.name, "value");
              return {
                name,
                label: nonEmpty(field.label ?? "", name),
                ...(field.placeholder !== undefined && field.placeholder !== ""
                  ? { placeholder: field.placeholder }
                  : {}),
                secret: field.secret ?? true,
                optional: field.optional ?? false,
              };
            })
          : undefined;
      return {
        item: {
          ...base,
          type: "secret_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          label: nonEmpty(part.key, "Secret"),
          reason: part.prompt,
          ...(url !== "" ? { url } : {}),
          ...(placeholder !== "" ? { placeholder } : {}),
          ...(part.delivery === "file" ? { delivery: "file" as const } : {}),
          ...(mappedFields !== undefined ? { fields: mappedFields } : {}),
          secretStatus: part.state === "resolved" ? "saved" : part.state,
        },
      };
    }
    case "link": {
      const requestedAccess = toAuthMcpClientAccess(part.requestedAccess);
      const linkedAccess = toAuthMcpClientAccess(part.linkedAccess);
      const url = part.url?.trim() ?? "";
      return {
        item: {
          ...base,
          type: "link_request",
          status: part.state === "failed" ? "failed" : REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          ...(url !== "" ? { url } : {}),
          reason: part.reason,
          ...(part.environmentId !== undefined && part.environmentId.trim() !== ""
            ? { environmentId: EnvironmentId.make(part.environmentId.trim()) }
            : {}),
          ...(part.label !== undefined && part.label.trim() !== ""
            ? { label: part.label.trim() }
            : {}),
          ...(part.hint !== undefined && part.hint.trim() !== "" ? { hint: part.hint.trim() } : {}),
          ...(requestedAccess !== undefined ? { requestedAccess } : {}),
          linkStatus: part.state === "resolved" ? "linked" : part.state,
          ...(part.linkedEnvironmentId !== undefined && part.linkedEnvironmentId.trim() !== ""
            ? { linkedEnvironmentId: EnvironmentId.make(part.linkedEnvironmentId.trim()) }
            : {}),
          ...(part.linkedLabel !== undefined && part.linkedLabel.trim() !== ""
            ? { linkedLabel: part.linkedLabel.trim() }
            : {}),
          ...(linkedAccess !== undefined ? { linkedAccess } : {}),
          ...(part.failure !== undefined && part.failure.trim() !== ""
            ? { failure: part.failure.trim() }
            : {}),
        },
      };
    }
    case "handoff_request":
      return {
        item: {
          ...base,
          type: "handoff_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          ...(part.environmentId !== undefined && part.environmentId.trim() !== ""
            ? { environmentId: EnvironmentId.make(part.environmentId.trim()) }
            : {}),
          ...(part.label !== undefined && part.label.trim() !== ""
            ? { label: part.label.trim() }
            : {}),
          ...(part.projectId !== undefined && part.projectId.trim() !== ""
            ? { projectId: ProjectId.make(part.projectId.trim()) }
            : {}),
          ...(part.continuationPrompt !== undefined && part.continuationPrompt !== ""
            ? { continuationPrompt: part.continuationPrompt }
            : {}),
          handoffStatus: part.state === "resolved" ? "accepted" : part.state,
          ...(part.acceptedEnvironmentId !== undefined && part.acceptedEnvironmentId.trim() !== ""
            ? { acceptedEnvironmentId: EnvironmentId.make(part.acceptedEnvironmentId.trim()) }
            : {}),
          ...(part.acceptedLabel !== undefined && part.acceptedLabel.trim() !== ""
            ? { acceptedLabel: part.acceptedLabel.trim() }
            : {}),
          ...(part.acceptedHandoffId !== undefined && part.acceptedHandoffId.trim() !== ""
            ? { acceptedHandoffId: part.acceptedHandoffId.trim() }
            : {}),
          ...(part.failure !== undefined && part.failure.trim() !== ""
            ? { failure: part.failure.trim() }
            : {}),
        },
      };
    case "mcp_sign_in":
      return {
        item: {
          ...base,
          providerThreadId: falqProviderThreadId(context.thread.id),
          type: "system_notice",
          status: "completed",
          completedAt: at(part.atMs),
          message: `Sign in to ${part.server}`,
          level: "info",
          mcpSignIn: part.requested
            ? { server: part.server, requested: true as const }
            : { server: part.server },
        },
      };
    case "proposed_plan":
      return {
        item: {
          ...base,
          title: part.title ?? null,
          updatedAt: at(part.endedAtMs ?? part.atMs),
          type: "proposed_plan",
          status: part.open ? "running" : "completed",
          completedAt: part.open ? null : at(part.endedAtMs ?? part.atMs),
          planId: PlanId.make(part.planId),
          markdown: part.markdown,
          streaming: part.open,
        },
      };
    case "handoff": {
      const fromSelection = falqModelSelection(
        part.fromHarness || String(context.thread.providerInstanceId),
        part.fromModel,
      );
      const toSelection = falqModelSelection(
        part.toHarness || String(turnModelSelection(context, turn).instanceId),
        part.toModel,
      );
      const contextHandoffId = ContextHandoffId.make(part.id);
      const fromProviderThreadId = falqProviderThreadId(
        `${context.thread.id}:${fromSelection.instanceId}`,
      );
      const toProviderThreadId = falqProviderThreadId(context.thread.id);
      const handoff: OrchestrationV2ContextHandoff = {
        id: contextHandoffId,
        threadId: context.thread.id,
        targetRunId: falqRunId(turn.id),
        fromProviderThreadIds: [fromProviderThreadId],
        toProviderThreadId,
        coveredRunOrdinals: { from: 1, to: Math.max(1, turn.ordinal) },
        strategy: "full_thread_summary",
        status:
          part.status === "failed" ? "failed" : part.status === "pending" ? "pending" : "ready",
        summaryMessageId: null,
        summaryText: part.summary,
        createdByProviderInstanceId: toSelection.instanceId,
        createdAt: at(part.atMs),
        updatedAt: at(part.atMs),
      };
      return {
        handoff,
        item: {
          ...base,
          type: "handoff",
          status:
            part.status === "failed"
              ? "failed"
              : part.status === "pending"
                ? "running"
                : "completed",
          completedAt: part.status === "pending" ? null : at(part.atMs),
          contextHandoffId,
          fromProviderThreadIds: [fromProviderThreadId],
          toProviderThreadId,
          fromProviderInstanceIds: [fromSelection.instanceId],
          toProviderInstanceId: toSelection.instanceId,
          fromModelSelections: [fromSelection],
          toModel: toSelection.model,
          strategy: "full_thread_summary",
          ...(part.summary === "" ? {} : { summary: part.summary }),
        },
      };
    }
    case "notification":
      return {
        item: {
          ...base,
          type: "notification",
          status: part.outcome === "failed" ? "failed" : "completed",
          completedAt: at(part.atMs),
          source: { kind: part.sourceKind },
          outcome: part.outcome,
          summary: nonEmpty(part.summary, "Background update"),
          ...(part.detail === undefined ? {} : { detail: part.detail }),
        },
      };
    case "checkpoint":
      return {
        item: {
          ...base,
          type: "checkpoint",
          status: "completed",
          completedAt: at(part.atMs),
          checkpointId: CheckpointId.make(part.checkpointId),
          scopeId: scopeId(context.thread.id),
          files: part.files.map((f) => ({
            path: nonEmpty(f.path, "file"),
            kind: "modified" as const,
            additions: f.additions,
            deletions: f.deletions,
          })),
        },
      };
    case "run_interrupt_request":
      return {
        item: {
          ...base,
          type: "run_interrupt_request",
          status: "completed",
          completedAt: at(part.atMs),
          message: part.message,
        },
      };
    case "thread_created": {
      const targetSel = falqModelSelection(part.targetHarness, part.targetModel);
      return {
        item: {
          ...base,
          type: "thread_created",
          status: "completed",
          completedAt: at(part.atMs),
          targetThreadId: ThreadId.make(part.targetThreadId),
          targetRunId: part.targetRunId !== null ? falqRunId(part.targetRunId) : null,
          targetProviderInstanceId: targetSel.instanceId,
          targetModel: nonEmpty(targetSel.model, "default"),
        },
      };
    }
  }
}

/** Failures appear in the timeline as their own row, after everything the turn did. */
function errorItem(
  context: ThreadContext,
  turn: FalqTurnState,
  liveFloorSeq: number,
): OrchestrationV2TurnItem | null {
  if (turn.error === null) return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs;
  const parsedLimit = parseUsageLimitFromText(turn.error, atMs);
  const usageLimit = isUsageLimitErrorCode(turn.errorCode) || parsedLimit.isUsageLimit;
  const rawCode =
    turn.errorCode !== null && turn.errorCode.trim() !== ""
      ? turn.errorCode.trim().slice(0, 128)
      : parsedLimit.errorCode;
  const resetAt = turn.resetAt ?? (parsedLimit.isUsageLimit ? parsedLimit.resetAt : null);
  return {
    ...itemBase(context, turn, `${turn.id}:error`, turnMaxOrdinal(turn, liveFloorSeq) + 2, atMs),
    type: "error",
    status: "failed",
    completedAt: at(atMs),
    failure: {
      class: usageLimit ? "usage_limit" : "provider_error",
      message: nonEmpty(turn.error.slice(0, 4_096), "The turn failed."),
      code: rawCode,
      retryable: usageLimit ? true : null,
      ...(resetAt !== null ? { resetAt } : {}),
    },
  };
}

/** That and why the turn was cut short, after all it did. */
function interruptItem(
  context: ThreadContext,
  turn: FalqTurnState,
  liveFloorSeq: number,
): OrchestrationV2TurnItem | null {
  if (turn.status !== "interrupted" && turn.status !== "cancelled") return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs;
  const explicitEarly =
    turn.error !== null &&
    (turn.error.toLowerCase().includes("before provider start") ||
      turn.error.toLowerCase().includes("before_provider_start"));
  const interruptedBeforeProviderStart =
    explicitEarly || (turn.parts.length === 0 && turn.usage === null && turn.context === null);
  const message =
    turn.stopReason ??
    (interruptedBeforeProviderStart ? EARLY_INTERRUPT_DETAIL : RUN_STOPPED_BY_USER_REASON);
  return {
    ...itemBase(
      context,
      turn,
      `${turn.id}:interrupted`,
      turnMaxOrdinal(turn, liveFloorSeq) + 1,
      atMs,
    ),
    type: "run_interrupt_result",
    // The app takes a cancelled one for a workspace that was never made.
    status: "interrupted",
    completedAt: at(atMs),
    message,
  };
}

function proposedPlanItem(
  context: ThreadContext,
  turn: FalqTurnState,
  liveFloorSeq: number,
): OrchestrationV2TurnItem | null {
  if (
    turn.status !== "completed" ||
    !turn.hasProposedPlan ||
    turn.parts.some((part) => part.kind === "proposed_plan")
  ) {
    return null;
  }
  const textPart = turn.parts.findLast((part) => part.kind === "text");
  const markdown = textPart?.kind === "text" ? textPart.text.trim() : "";
  if (markdown === "") return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs;
  return {
    ...itemBase(
      context,
      turn,
      `${turn.id}:proposed_plan`,
      turnMaxOrdinal(turn, liveFloorSeq) + 3,
      atMs,
    ),
    type: "proposed_plan",
    status: "completed",
    completedAt: at(atMs),
    planId: PlanId.make(`falq:${turn.id}:plan`),
    markdown,
    streaming: false,
  };
}

/** What the turn's end adds to the timeline. */
const endItems = (context: ThreadContext, turn: FalqTurnState, liveFloorSeq: number) =>
  [
    interruptItem(context, turn, liveFloorSeq),
    errorItem(context, turn, liveFloorSeq),
    proposedPlanItem(context, turn, liveFloorSeq),
  ].filter((item) => item !== null);

/** Marks where a fork leaves what it has from the thread it came from. */
function forkItem(
  { thread }: ThreadContext,
  turns: ReadonlyArray<FalqTurnState>,
  liveFloorSeq: number,
): OrchestrationV2TurnItem | null {
  const source = thread.forkedFrom;
  if (source === null) return null;
  const named = turns.findIndex(({ id }) => source.type === "run" && id === source.runId);
  const own = turns.findIndex(({ id }) => id.startsWith(`turn:${thread.id}:`));
  // Without the turn it was forked at, the fork's own turns say where they begin.
  const inheritedCount = named !== -1 ? named + 1 : own !== -1 ? own : turns.length;
  const lastInherited = inheritedCount > 0 ? turns[inheritedCount - 1] : undefined;
  const ordinal =
    lastInherited !== undefined
      ? turnMaxOrdinal(lastInherited, liveFloorSeq) + 500
      : Math.max(0, liveFloorSeq * SEQ_STRIDE) + 500;
  return {
    id: TurnItemId.make(`falq:fork:${thread.id}`),
    threadId: thread.id,
    runId: null,
    nodeId: null,
    providerThreadId: falqProviderThreadId(thread.id),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: thread.createdAt,
    updatedAt: thread.createdAt,
    completedAt: thread.createdAt,
    type: "fork",
    status: "completed",
    source,
    targetThreadId: thread.id,
  };
}

const scopeOf = ({ thread, cwd }: ThreadContext): OrchestrationV2CheckpointScope => ({
  id: scopeId(thread.id),
  threadId: thread.id,
  runId: null,
  nodeId: NodeId.make(`falq:${thread.id}`),
  parentScopeId: null,
  providerThreadId: null,
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd: nonEmpty(cwd, "."),
  createdAt: thread.createdAt,
});

function checkpointOf({ thread }: ThreadContext, turn: FalqTurnState): OrchestrationV2Checkpoint {
  return {
    id: checkpointId(turn),
    threadId: thread.id,
    scopeId: scopeId(thread.id),
    runId: falqRunId(turn.id),
    nodeId: nodeId(turn),
    parentCheckpointId: null,
    ordinalWithinScope: turn.ordinal,
    appRunOrdinal: turn.ordinal,
    ref: CheckpointRef.make(turn.id),
    ...(hasFiles(turn) ? {} : { conversationOnly: true as const }),
    status: "ready",
    files: turn.files ?? [],
    capturedAt: at(turn.completedAtMs ?? turn.startedAtMs),
  };
}

function leadingHandoffCount(turn: FalqTurnState): number {
  let count = 0;
  while (count < turn.parts.length && turn.parts[count]?.kind === "handoff") count++;
  return count;
}

/** Base ordinal for an unpersisted live turn (or legacy seq-less test turn). */
function liveTurnBase(turn: FalqTurnState, liveFloorSeq: number): number {
  const turnSlot = Math.max(0, turn.ordinal - 1);
  const seqFloor = liveFloorSeq > 0 ? (liveFloorSeq + 1) * SEQ_STRIDE : SEQ_STRIDE;
  return seqFloor + turnSlot * LIVE_TURN_STRIDE;
}

function promptOrdinal(turn: FalqTurnState, liveFloorSeq: number): number {
  if (turn.prompt?.seq !== undefined && turn.prompt.seq > 0) {
    return turn.prompt.seq * SEQ_STRIDE;
  }
  const minSeq = turnMinSeq(turn);
  if (minSeq > 0) {
    return Math.max(1, minSeq * SEQ_STRIDE - 50);
  }
  return liveTurnBase(turn, liveFloorSeq) + leadingHandoffCount(turn) * SEQ_STRIDE;
}

/** Monotonic ordinal for one part of `turn` directly from Blood SQLite's `seq`. */
function partOrdinal(
  turn: FalqTurnState,
  part: FalqTurnPart,
  index: number,
  liveFloorSeq: number,
): number {
  if (part.seq !== undefined && part.seq > 0) {
    return part.seq * SEQ_STRIDE;
  }
  const minSeq = turnMinSeq(turn);
  if (minSeq > 0) {
    let lastSeq = turn.prompt?.seq && turn.prompt.seq > 0 ? turn.prompt.seq : minSeq;
    let stepsAfter = index + 1;
    for (let i = 0; i < index; i += 1) {
      const candidateSeq = turn.parts[i]?.seq;
      if (candidateSeq !== undefined && candidateSeq > 0) {
        lastSeq = candidateSeq;
        stepsAfter = index - i;
      }
    }
    return lastSeq * SEQ_STRIDE + Math.min(stepsAfter * 10, SEQ_STRIDE - 10);
  }
  return (
    liveTurnBase(turn, liveFloorSeq) +
    (index < leadingHandoffCount(turn) ? index : index + 1) * SEQ_STRIDE
  );
}

function turnMaxOrdinal(turn: FalqTurnState, liveFloorSeq: number): number {
  let max = turn.prompt !== null ? promptOrdinal(turn, liveFloorSeq) : 0;
  if (turn.deferredWork != null && turn.deferredWork.last_seq > 0) {
    max = Math.max(max, turn.deferredWork.last_seq * SEQ_STRIDE);
  }
  for (let i = 0; i < turn.parts.length; i += 1) {
    max = Math.max(max, partOrdinal(turn, turn.parts[i]!, i, liveFloorSeq));
  }
  if (max === 0) return liveTurnBase(turn, liveFloorSeq);
  return max;
}

function turnPromptEntities(
  context: ThreadContext,
  turn: FalqTurnState,
  prompt: FalqPrompt,
  previous: FalqTurnState | undefined,
  liveFloorSeq: number,
): PartEntities {
  return promptEntities(
    context,
    turn,
    prompt,
    promptOrdinal(turn, liveFloorSeq),
    turn.status === "queued" ? "queued_turn" : "turn_start",
    modelSwitchOf(context, turn, previous),
  );
}

function hasDeferrableWorkParts(turn: FalqTurnState): boolean {
  return turn.parts.some(
    (part) =>
      part.kind === "thinking" || (part.kind === "tool" && !isAlwaysInlineCardTool(part.name)),
  );
}

function deferredWorkAnchorEntity(
  context: ThreadContext,
  turn: FalqTurnState,
  liveFloorSeq: number,
): PartEntities | null {
  const dw = turn.deferredWork;
  if (dw == null) return null;
  const itemCount = dw.tool_count + dw.thinking_count;
  if (itemCount < 1) return null;
  if (hasDeferrableWorkParts(turn)) return null;
  const startedAtMs = dw.started_at > 0 ? dw.started_at : turn.startedAtMs;
  const endedAtMs =
    dw.ended_at >= startedAtMs && dw.ended_at > 0
      ? dw.ended_at
      : (turn.completedAtMs ?? startedAtMs);
  const anchorOrdinal =
    dw.first_seq > 0 ? dw.first_seq * SEQ_STRIDE : promptOrdinal(turn, liveFloorSeq) + 1;
  const lastOrdinal =
    dw.last_seq > 0 ? dw.last_seq * SEQ_STRIDE + (SEQ_STRIDE - 1) : anchorOrdinal + (SEQ_STRIDE - 1);
  const base = itemBase(context, turn, `${turn.id}:deferred-work`, anchorOrdinal, startedAtMs);
  return {
    item: {
      ...base,
      updatedAt: at(endedAtMs),
      type: "reasoning",
      status: "completed",
      completedAt: at(endedAtMs),
      text: "",
      streaming: false,
      deferredWork: {
        cursor: encodeFalqDeferredWorkCursor(turn.id),
        itemCount,
        lastOrdinal,
        deferredTurn: true,
      },
    },
  };
}

function turnEntities(
  context: ThreadContext,
  turn: FalqTurnState,
  previous: FalqTurnState | undefined,
  liveFloorSeq: number,
): ReadonlyArray<PartEntities> {
  const deferredAnchor = deferredWorkAnchorEntity(context, turn, liveFloorSeq);
  return [
    ...(turn.prompt === null
      ? []
      : [turnPromptEntities(context, turn, turn.prompt, previous, liveFloorSeq)]),
    ...(deferredAnchor === null ? [] : [deferredAnchor]),
    ...turn.parts.map((part, index) => partEntities(context, turn, part, index, liveFloorSeq)),
    ...endItems(context, turn, liveFloorSeq).map((item) => ({ item })),
  ];
}

// ---- the open thread ----

type EventBody = OrchestrationV2DomainEvent extends infer Event
  ? Event extends OrchestrationV2DomainEvent
    ? Pick<Event, "type" | "payload">
    : never
  : never;

interface QueuedTurn {
  readonly turn: FalqTurnState;
  readonly row: FalqQueuedMessage;
}

/** A steer on its way: Falq announces it to everyone, and may do so before it answers. */
interface OutgoingSteer {
  readonly text: string;
  readonly prompt: FalqPrompt;
  shown: boolean;
}

const turnRecordChanged = (previous: FalqTurnState, next: FalqTurnState) =>
  previous.status !== next.status ||
  previous.turnEnded !== next.turnEnded ||
  previous.hasProposedPlan !== next.hasProposedPlan ||
  previous.completedAtMs !== next.completedAtMs ||
  previous.errorCode !== next.errorCode ||
  previous.resetAt !== next.resetAt ||
  previous.usage !== next.usage ||
  previous.context !== next.context ||
  previous.files !== next.files;

export interface FalqThreadListener {
  readonly emit: (item: OrchestrationV2ThreadStreamItem) => void;
  /** False for a client that asked for whole records in place of `text-delta` items. */
  readonly textDeltas: boolean;
}

export type FalqBtwEvent = Extract<FalqEvent, { readonly event: "btw_delta" | "btw_done" }>;

/** Live state of one `/btw` side-question turn on a thread. */
export interface FalqBtwTurnState {
  readonly topicId: string;
  readonly turnId: string;
  readonly status: "streaming" | "complete" | "cancelled" | "error";
  readonly answer: string;
  readonly injectText: string;
  readonly error: string;
}

/** Progress of setting up a thread's git worktree. */
export interface FalqWorktreeSetupState {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly status: string;
  readonly error: string;
  readonly updatedAtMs: number;
  readonly projectId: string;
  /** The terminal the script runs in; empty when Falq does not say. */
  readonly terminalId: string;
  readonly startedAtMs: number;
  /** The end of what the script printed. */
  readonly output: string;
  /** Counts the changes to one setup. */
  readonly sequence: number;
}

/** `turns` with ordinals that count from 1. */
const numbered = (turns: ReadonlyArray<FalqTurnState>): ReadonlyArray<FalqTurnState> =>
  turns.map((turn, index) => (turn.ordinal === index + 1 ? turn : { ...turn, ordinal: index + 1 }));

const MAX_UNCLAIMED_EVENTS = 500;
const MAX_BTW_TURNS = 200;

const BTW_DONE_STATUS: Readonly<Record<string, FalqBtwTurnState["status"]>> = {
  complete: "complete",
  done: "complete",
  cancelled: "cancelled",
  error: "error",
};

export interface FalqThreadModelOptions {
  readonly thread: OrchestrationV2AppThread;
  readonly cwd: string;
  readonly contextWindow: number | null;
  readonly goal?: OrchestrationV2ProviderGoal | null;
  /** Files by blob id, which Falq's rows only name. */
  readonly attachments: ReadonlyMap<string, ChatAttachment>;
  /** The next number in the client's one event sequence. */
  readonly nextSequence: () => number;
  readonly now: () => number;
  /** Events arrived for a turn this client was not told about. */
  readonly onUnknownTurn: () => void;
  readonly onSettled: (turnId: string) => void;
  /** A `/btw` streaming delta or completion arrived on this thread. */
  readonly onBtw?: (event: FalqBtwEvent, state: FalqBtwTurnState) => void;
}

export interface FalqThreadHistory {
  readonly items: ReadonlyArray<FalqTurnItem>;
  /**
   * The first turn of `items`, when they are only a thread's end: the turns before it that the
   * model already holds stay. Without it `items` replaces all.
   */
  readonly from?: string | undefined;
  /** The turns Falq has not finished, and the cards they wait on. */
  readonly pending: ReadonlyArray<FalqTurn>;
  readonly cards: ReadonlyArray<FalqPendingCard>;
  readonly queue: FalqQueue;
  readonly todos: ReadonlyArray<FalqTodo>;
  /** Every event the channel sent, and those that came after the history was asked for. */
  readonly held: ReadonlyArray<FalqEvent>;
  readonly since: ReadonlyArray<FalqEvent>;
  /** Optional metadata applied atomically before emitting the load snapshot. */
  readonly deferredTurns?: ReadonlyArray<FalqDeferredTurnWork> | undefined;
  readonly recentTurnFiles?: ReadonlyArray<{
    readonly turn_id: string;
    readonly ok: boolean;
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly old_path: string;
      readonly additions: number;
      readonly deletions: number;
    }>;
  }> | undefined;
  readonly contextTokens?: number | undefined;
  readonly hasMoreHistory?: boolean | undefined;
  readonly historyCursor?: string | null | undefined;
}

/**
 * Holds a thread's turns and tells its listeners what changed. Not loaded until `load`; channel
 * events before that belong in `load`'s `held`.
 */
export class FalqThreadModel {
  #loaded = false;
  #turns: ReadonlyArray<FalqTurnState> = [];
  #maxKnownSeq = 0;
  #context: ThreadContext;
  readonly #interruptedCompactions = new Set<string>();
  readonly #options: FalqThreadModelOptions;
  readonly #listeners = new Set<FalqThreadListener>();
  readonly #prompts = new Map<string, FalqPrompt>();
  /** Events of a running turn whose id is not known yet. */
  #unclaimed: ReadonlyArray<FalqEvent> = [];
  #unknownTurnPending = false;
  #queue: ReadonlyArray<FalqQueuedMessage> = [];
  /** Whether someone asked for the follow-ups to wait. */
  #holdsQueue = false;
  /** What this client queued, by queue id, with the text Falq was given for it. */
  readonly #ownQueued = new Map<
    string,
    { readonly content: string; readonly prompt: FalqPrompt }
  >();
  #todos: ReadonlyArray<FalqTodo> = [];
  #subagents: ReadonlyArray<FalqSubagentState> = [];
  #runningTerminals: ReadonlyArray<FalqRunningTerminal> = [];
  /** Kept once found, so that a subagent's row stays put while the turn around it grows. */
  readonly #subagentPlaces = new Map<string, SubagentPlace>();
  #steers: ReadonlyArray<OutgoingSteer> = [];
  readonly #btwTurns = new Map<string, FalqBtwTurnState>();
  readonly #btwListeners = new Set<(event: FalqBtwEvent, state: FalqBtwTurnState) => void>();
  #worktreeSetup: FalqWorktreeSetupState | null = null;
  #hasMoreHistory = false;
  #historyCursor: string | null = null;
  #staleFromCache = false;
  readonly #worktreeSetupListeners = new Set<(state: FalqWorktreeSetupState) => void>();
  #pendingDeltas: Array<
    Extract<
      FalqEvent,
      { readonly event: "text_delta" | "thinking_delta" | "tool_output_delta" }
    >
  > = [];
  #deltaFrame: number | null = null;

  constructor(options: FalqThreadModelOptions) {
    this.#options = options;
    const { thread, cwd, contextWindow, goal = null } = options;
    this.#context = {
      thread,
      cwd,
      contextWindow,
      goal,
      interruptedCompactions: this.#interruptedCompactions,
    };
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  get staleFromCache(): boolean {
    return this.#staleFromCache;
  }

  set staleFromCache(value: boolean) {
    this.#staleFromCache = value;
  }

  get turns(): ReadonlyArray<FalqTurnState> {
    this.#flushPendingDeltas();
    return this.#turns;
  }

  dispose(): void {
    if (this.#deltaFrame !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(this.#deltaFrame);
    }
    this.#deltaFrame = null;
    this.#pendingDeltas = [];
  }

  get observed(): boolean {
    return this.#listeners.size > 0;
  }

  /** The turn events belong to: Falq runs one per thread and queues the rest in order. */
  get #active(): FalqTurnState | undefined {
    return this.#turns.find((turn) => isOpenRun(turn.status) && turn.status !== "queued");
  }

  /** The newest running turn, else the next queued one, else the last. */
  activity(): FalqThreadActivity | undefined {
    const turn =
      this.#active ??
      this.#turns.find((candidate) => candidate.status === "queued") ??
      this.#turns.at(-1);
    if (turn === undefined) return undefined;
    const request = turn.parts.findLast(
      (part): part is FalqRequestPart => isRequestPart(part) && part.state === "pending",
    );
    const parsedLimit =
      turn.status === "failed"
        ? parseUsageLimitFromText(turn.error, turn.completedAtMs ?? turn.startedAtMs)
        : { isUsageLimit: false, errorCode: null, resetAt: null };
    const usageLimit =
      turn.status === "failed" && (isUsageLimitErrorCode(turn.errorCode) || parsedLimit.isUsageLimit);
    const errorClass =
      turn.status === "failed"
        ? usageLimit
          ? ("usage_limit" as const)
          : ("provider_error" as const)
        : null;
    const errorCode =
      turn.status === "failed" ? (turn.errorCode?.trim() || parsedLimit.errorCode) : null;
    const resetAt =
      turn.status === "failed" ? (turn.resetAt ?? (usageLimit ? parsedLimit.resetAt : null)) : null;
    return {
      turnId: turn.id,
      status: turn.status,
      requestedAtMs: turn.startedAtMs,
      completedAtMs: turn.completedAtMs,
      error: turn.error,
      errorClass,
      errorCode,
      resetAt,
      request:
        request === undefined
          ? null
          : {
              callId: request.callId,
              kind:
                request.kind === "approval"
                  ? resolveApprovalKind(request.tool, request.requestKind)
                  : "user_input",
              atMs: request.atMs,
            },
    };
  }

  get hasMoreHistory(): boolean {
    return this.#hasMoreHistory;
  }

  get historyCursor(): string | null {
    return this.#historyCursor;
  }

  setHistoryPagination(hasMore: boolean, cursor: string | null): void {
    this.#hasMoreHistory = hasMore;
    this.#historyCursor = hasMore ? cursor : null;
  }

  #recordMaxSeq(turns: ReadonlyArray<FalqTurnState>): void {
    for (const turn of turns) {
      const max = turnMaxSeq(turn);
      if (max > this.#maxKnownSeq) this.#maxKnownSeq = max;
    }
  }

  get #liveFloorSeq(): number {
    let max = this.#maxKnownSeq;
    for (const turn of this.#turns) {
      const turnMax = turnMaxSeq(turn);
      if (turnMax > max) max = turnMax;
    }
    return max;
  }

  /**
   * Attaches Blood's `deferred_turns` metadata onto matching turns so older collapsed turns render
   * with exact tool/thinking counts and duration (`ended_at - started_at`) and expand verbatim.
   */
  setDeferredTurns(deferred: ReadonlyArray<FalqDeferredTurnWork> | undefined): void {
    if (deferred === undefined || deferred.length === 0) return;
    const byTurnId = new Map(deferred.map((entry) => [entry.turn_id, entry]));
    let changed = false;
    const next = this.#turns.map((turn) => {
      const dw = byTurnId.get(turn.id);
      if (dw === undefined) return turn;
      if (dw.last_seq > this.#maxKnownSeq) this.#maxKnownSeq = dw.last_seq;
      const alreadyUnfolded = hasDeferrableWorkParts(turn);
      const hasValidTiming = dw.started_at > 0 && dw.ended_at >= dw.started_at;
      const startedAtMs = hasValidTiming ? dw.started_at : turn.startedAtMs;
      const completedAtMs = hasValidTiming ? dw.ended_at : turn.completedAtMs;
      const nextDeferred = alreadyUnfolded ? null : dw;
      if (
        turn.deferredWork === nextDeferred &&
        turn.startedAtMs === startedAtMs &&
        turn.completedAtMs === completedAtMs
      ) {
        return turn;
      }
      changed = true;
      return {
        ...turn,
        startedAtMs,
        completedAtMs,
        deferredWork: nextDeferred,
      };
    });
    if (changed) this.#turns = next;
  }

  /** Merges unfolded `/turns/{id}/work` items into an existing turn so switching chats preserves them. */
  mergeTurnWork(turnId: string, items: ReadonlyArray<FalqTurnItem>): void {
    if (!this.loaded || items.length === 0) return;
    const existing = this.#turns.find((turn) => turn.id === turnId);
    if (existing === undefined) return;
    const { turns } = readFalqHistory({
      items,
      held: [],
      running: new Set(),
      prompts: this.#prompts,
      attachments: this.#options.attachments,
      steers: () => [],
      nowMs: this.#options.now(),
    });
    const loaded = turns.find((turn) => turn.id === turnId);
    if (loaded === undefined || loaded.parts.length === 0) return;
    const existingSeqs = new Set(
      existing.parts.flatMap((part) => (part.seq !== undefined && part.seq > 0 ? [part.seq] : [])),
    );
    const added = loaded.parts.filter(
      (part) => part.seq === undefined || part.seq <= 0 || !existingSeqs.has(part.seq),
    );
    if (added.length === 0 && existing.deferredWork == null) return;
    const mergedParts = [...existing.parts, ...added].toSorted((left, right) => {
      const leftSeq = left.seq ?? 0;
      const rightSeq = right.seq ?? 0;
      if (leftSeq > 0 && rightSeq > 0 && leftSeq !== rightSeq) return leftSeq - rightSeq;
      return left.atMs - right.atMs;
    });
    this.#turns = this.#turns.map((turn) =>
      turn.id === turnId
        ? {
            ...turn,
            parts: mergedParts,
            deferredWork: null,
          }
        : turn,
    );
    this.#recordMaxSeq(this.#turns);
  }

  /** Adds a listener, which first gets the whole thread. */
  listen(listener: FalqThreadListener): () => void {
    this.#flushPendingDeltas();
    listener.emit(this.#snapshotItem());
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  load(history: FalqThreadHistory): void {
    this.dispose();
    this.#load(history);
  }

  #load(history: FalqThreadHistory): void {
    const known = new Map(this.#turns.map((turn) => [turn.id, turn]));
    const nowMs = this.#options.now();
    const { turns, rest } = readFalqHistory({
      items: history.items,
      held: history.held.filter(isFalqTurnEvent),
      running: new Set(history.pending.map(({ id }) => id)),
      prompts: this.#prompts,
      attachments: this.#options.attachments,
      steers: (id) =>
        (known.get(id)?.parts ?? []).flatMap((part) =>
          part.kind === "steer" ? [part.prompt] : [],
        ),
      nowMs,
    });
    // What a turn changed and used is not in its items, and a reload does not change it.
    let next: ReadonlyArray<FalqTurnState> = turns.map((turn) => {
      const old = known.get(turn.id);
      return old === undefined
        ? turn
        : {
            ...turn,
            files: old.files,
            usage: turn.usage ?? old.usage,
            context: turn.context ?? old.context,
            harness: turn.harness ?? old.harness,
            model: turn.model ?? old.model,
            reasoningEffort: turn.reasoningEffort ?? old.reasoningEffort,
          };
    });
    const joint =
      history.from === undefined ? -1 : this.#turns.findIndex(({ id }) => id === history.from);
    if (joint > 0) next = [...this.#turns.slice(0, joint), ...next];
    next = numbered(next);
    const listed = new Set(next.map((turn) => turn.id));
    for (const turn of history.pending) {
      if (listed.has(turn.id)) continue;
      next = [
        ...next,
        newFalqTurn(
          turn.id,
          next.length + 1,
          turn.phase === "queued" ? "queued" : "running",
          this.#prompts.get(turn.id) ?? this.#storedPrompt(turn.id, turn.prompt, turn.created_at),
          turn.created_at,
        ),
      ];
    }
    this.#turns = next;
    this.#recordMaxSeq(next);
    // The history tells which call started each, which a live event does not.
    this.#subagentPlaces.clear();
    this.#unclaimed = [];
    this.#unknownTurnPending = false;
    this.#steers = [];
    this.#staleFromCache = false;
    this.#loaded = true;
    for (const event of rest) this.#receive(event);
    for (const { id } of history.pending) {
      const cards = history.cards.filter((card) => card.turn_id === id);
      this.#update(id, (turn) => (isOpenRun(turn.status) ? restoreFalqCards(turn, cards) : turn));
    }
    this.#queue = history.queue.items;
    this.#holdsQueue = history.queue.held;
    this.#todos = history.todos;
    for (const event of history.since) {
      if (event.event === "queue_updated") this.#queue = event.data.items;
      if (event.event === "queue_held") this.#holdsQueue = event.data.held;
      if (event.event === "todo_updated") this.#todos = event.data.todos;
      if (event.event === "btw_delta" || event.event === "btw_done") this.#applyBtw(event);
    }
    // Apply recent files, context usage, deferred work, and pagination ATOMICALLY before emitting!
    for (const { turn_id: turnId, ok, files } of history.recentTurnFiles ?? []) {
      if (!ok) continue;
      const mappedFiles: ReadonlyArray<OrchestrationV2CheckpointFileSummary> = files.map((file) => ({
        path: file.path,
        kind: file.old_path !== "" && file.old_path !== file.path ? "renamed" : "modified",
        additions: file.additions,
        deletions: file.deletions,
      }));
      this.#update(turnId, (turn) => ({ ...turn, files: mappedFiles }));
    }
    if (history.contextTokens !== undefined && history.contextTokens > 0) {
      const last = this.#turns.at(-1);
      if (last !== undefined && last.context === null) {
        this.#update(last.id, (turn) => ({
          ...turn,
          context: { usedTokens: history.contextTokens!, atMs: turn.completedAtMs ?? nowMs },
        }));
      }
    }
    if (history.deferredTurns !== undefined && history.deferredTurns.length > 0) {
      this.setDeferredTurns(history.deferredTurns);
    }
    if (history.hasMoreHistory !== undefined) {
      this.setHistoryPagination(history.hasMoreHistory, history.historyCursor ?? null);
    }
    this.#emitSnapshot();
  }

  /**
   * Adds the turns of `items`, which come before those the model holds. A turn it holds only the
   * end of is among them, and is then told in full.
   */
  prepend(
    items: ReadonlyArray<FalqTurnItem>,
    options?: {
      readonly deferredTurns?: ReadonlyArray<FalqDeferredTurnWork> | undefined;
      readonly hasMoreHistory?: boolean | undefined;
      readonly historyCursor?: string | null | undefined;
      readonly silent?: boolean | undefined;
    },
  ): void {
    if (!this.loaded || items.length === 0) return;
    const known = new Map(this.#turns.map((turn) => [turn.id, turn]));
    const { turns } = readFalqHistory({
      items,
      held: [],
      running: new Set(),
      prompts: this.#prompts,
      attachments: this.#options.attachments,
      steers: () => [],
      nowMs: this.#options.now(),
    });
    const older = turns.map((turn) => {
      const old = known.get(turn.id);
      return {
        ...turn,
        files: old?.files ?? null,
        usage: turn.usage ?? old?.usage ?? null,
        context: turn.context ?? old?.context ?? null,
        harness: turn.harness ?? old?.harness ?? null,
        model: turn.model ?? old?.model ?? null,
        reasoningEffort: turn.reasoningEffort ?? old?.reasoningEffort ?? null,
      };
    });
    const added = new Set(older.map(({ id }) => id));
    this.#turns = numbered([...older, ...this.#turns.filter(({ id }) => !added.has(id))]);
    this.#recordMaxSeq(this.#turns);
    if (options?.deferredTurns !== undefined && options.deferredTurns.length > 0) {
      this.setDeferredTurns(options.deferredTurns);
    }
    if (options?.hasMoreHistory !== undefined) {
      this.setHistoryPagination(options.hasMoreHistory, options.historyCursor ?? null);
    }
    if (options?.silent !== true) this.#emitSnapshot();
  }

  /** One live event of the thread's channel. */
  apply(event: FalqEvent): void {
    if (
      (event.event === "text_delta" ||
        event.event === "thinking_delta" ||
        event.event === "tool_output_delta") &&
      typeof globalThis.requestAnimationFrame === "function" &&
      this.#active !== undefined
    ) {
      this.#enqueueDelta(event);
      return;
    }
    this.#flushPendingDeltas();
    this.#apply(event);
  }

  #enqueueDelta(
    event: Extract<
      FalqEvent,
      { readonly event: "text_delta" | "thinking_delta" | "tool_output_delta" }
    >,
  ): void {
    const last = this.#pendingDeltas.at(-1);
    if (last !== undefined && last.event === event.event) {
      if (event.event === "tool_output_delta" && last.event === "tool_output_delta") {
        if (last.data.call_id === event.data.call_id) {
          this.#pendingDeltas[this.#pendingDeltas.length - 1] = {
            event: "tool_output_delta",
            data: { ...last.data, chunk: last.data.chunk + event.data.chunk },
          };
        } else {
          this.#pendingDeltas.push(event);
        }
      } else if (event.event !== "tool_output_delta" && last.event !== "tool_output_delta") {
        this.#pendingDeltas[this.#pendingDeltas.length - 1] = {
          event: event.event,
          data: { ...last.data, text: last.data.text + event.data.text },
        } as typeof event;
      }
    } else {
      this.#pendingDeltas.push(event);
    }
    if (this.#deltaFrame === null) {
      this.#deltaFrame = globalThis.requestAnimationFrame(() => {
        this.#deltaFrame = null;
        this.#flushPendingDeltas();
      });
    }
  }

  #flushPendingDeltas(): void {
    if (this.#deltaFrame !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(this.#deltaFrame);
      this.#deltaFrame = null;
    }
    if (this.#pendingDeltas.length === 0) return;
    const pending = this.#pendingDeltas;
    this.#pendingDeltas = [];
    for (const event of pending) this.#apply(event);
  }

  #apply(event: FalqEvent): void {
    if (event.event === "queue_updated") return this.#setQueue(event.data.items);
    if (event.event === "queue_held") return this.#holdQueue(event.data.held);
    if (event.event === "todo_updated") return this.#setTodos(event.data.todos);
    if (event.event === "btw_delta" || event.event === "btw_done") return this.#applyBtw(event);
    if (!isFalqTurnEvent(event)) return;
    const before = this.#turns;
    if (event.event === "request_resolved" || event.event === "card_resolved") {
      const atMs = this.#options.now();
      this.#turns = this.#turns.map((turn) =>
        (event.data.turn_id !== "" && turn.id === event.data.turn_id) ||
        turn.parts.some(
          (part) =>
            isRequestPart(part) && part.callId === event.data.call_id && part.state === "pending",
        )
          ? applyFalqTurnEvent(turn, event, atMs)
          : turn,
      );
      this.#emitChanges(before);
      return;
    }
    this.#receive(event);
    this.#emitChanges(before);
  }

  /** Re-emits the thread projection after async attachment metadata arrives. */
  refreshAttachments(): void {
    if (this.loaded) this.#emitSnapshot();
  }

  /** Allows retrying `onUnknownTurn` after a transient lookup failure. */
  clearUnknownTurnLookup(): void {
    this.#unknownTurnPending = false;
  }

  btwTurn(turnId: string): FalqBtwTurnState | undefined {
    return this.#btwTurns.get(turnId);
  }

  btwTurns(): ReadonlyArray<FalqBtwTurnState> {
    return [...this.#btwTurns.values()];
  }

  listenBtw(listener: (event: FalqBtwEvent, state: FalqBtwTurnState) => void): () => void {
    this.#btwListeners.add(listener);
    return () => void this.#btwListeners.delete(listener);
  }

  get worktreeSetup(): FalqWorktreeSetupState | null {
    return this.#worktreeSetup;
  }

  setWorktreeSetup(state: FalqWorktreeSetupState): void {
    this.#worktreeSetup = state;
    for (const listener of this.#worktreeSetupListeners) listener(state);
  }

  listenWorktreeSetup(listener: (state: FalqWorktreeSetupState) => void): () => void {
    if (this.#worktreeSetup !== null) listener(this.#worktreeSetup);
    this.#worktreeSetupListeners.add(listener);
    return () => void this.#worktreeSetupListeners.delete(listener);
  }

  #applyBtw(event: FalqBtwEvent): void {
    const { topic_id: topicId, turn_id: turnId } = event.data;
    const previous = this.#btwTurns.get(turnId);
    const state: FalqBtwTurnState =
      event.event === "btw_delta"
        ? {
            topicId: topicId || previous?.topicId || "",
            turnId,
            status: "streaming",
            answer: (previous?.answer ?? "") + event.data.delta,
            injectText: previous?.injectText ?? "",
            error: previous?.error ?? "",
          }
        : {
            topicId: topicId || previous?.topicId || "",
            turnId,
            status: BTW_DONE_STATUS[event.data.status] ?? (event.data.error ? "error" : "complete"),
            answer: event.data.answer || previous?.answer || "",
            injectText: event.data.inject_text,
            error: event.data.error,
          };
    this.#btwTurns.delete(turnId);
    this.#btwTurns.set(turnId, state);
    if (this.#btwTurns.size > MAX_BTW_TURNS) {
      const oldest = this.#btwTurns.keys().next();
      if (!oldest.done) this.#btwTurns.delete(oldest.value);
    }
    for (const listener of this.#btwListeners) listener(event, state);
    this.#options.onBtw?.(event, state);
  }

  #closeRunningCompactions(turnId: string, endedAtMs: number): void {
    this.#update(turnId, (turn) => {
      let changed = false;
      const parts = turn.parts.map((part) => {
        if (part.kind === "compaction" && part.open === true) {
          changed = true;
          this.#interruptedCompactions.add(compactionKey(turn.id, part.atMs));
          return { ...part, open: false, endedAtMs };
        }
        return part;
      });
      return changed ? { ...turn, parts } : turn;
    });
  }

  /** True when any turn currently has an open, running compaction row. */
  hasRunningCompaction(): boolean {
    return this.#turns.some((turn) =>
      turn.parts.some((part) => part.kind === "compaction" && part.open === true),
    );
  }

  /** Cleanly closes any running compaction row as `"interrupted"` so the user can resume or send. */
  interruptCompaction(nowMs: number = this.#options.now()): void {
    this.#flushPendingDeltas();
    const before = this.#turns;
    let touched = false;
    for (const turn of this.#turns) {
      if (turn.parts.some((part) => part.kind === "compaction" && part.open === true)) {
        touched = true;
        this.#closeRunningCompactions(turn.id, nowMs);
      }
    }
    if (touched) this.#emitChanges(before);
  }

  /** Updates hydrated `limitRecovery` on the open thread model and emits `thread.updated`. */
  setLimitRecovery(recovery: OrchestrationV2LimitRecovery | null): void {
    const prev = this.#context.thread.limitRecovery ?? null;
    if (JSON.stringify(prev) === JSON.stringify(recovery)) return;
    this.#context = {
      ...this.#context,
      thread: {
        ...this.#context.thread,
        limitRecovery: recovery,
      },
    };
    this.#emit([{ type: "thread.metadata-updated", payload: this.#context.thread }]);
  }

  #receive(event: FalqEvent): void {
    const nowMs = this.#options.now();
    if (event.event === "turn_settled") {
      const id = event.data.turn_id;
      this.#adopt(id);
      if (event.data.phase === "cancelled") {
        this.#closeRunningCompactions(id, event.data.completed_at || nowMs);
      }
      this.#update(id, (turn) => applyFalqTurnEvent(turn, event, nowMs));
      this.#options.onSettled(id);
      return;
    }
    if (event.event === "turn_steered") {
      const { turn_id: id, text, created_at: atMs } = event.data;
      if (!this.#turns.some((turn) => turn.id === id)) return this.#claimLater(event);
      const own = this.#steers.find((steer) => steer.text === text);
      this.#steers = this.#steers.filter((steer) => steer !== own);
      if (own?.shown === true) return;
      const prompt = own?.prompt ?? {
        messageId: `${id}:steer:${atMs}`,
        text,
        attachments: [],
        atMs,
      };
      this.#update(id, (turn) => steerFalqTurn(turn, prompt));
      return;
    }
    if (
      (event.event === "compaction_started" || event.event === "compaction_completed") &&
      event.data.turn_id !== "" &&
      this.#turns.some((turn) => turn.id === event.data.turn_id)
    ) {
      const targetId = event.data.turn_id;
      const interrupted =
        event.event === "compaction_completed" &&
        (event.data.status === "interrupted" || event.data.overridden === true);
      if (interrupted) {
        this.#closeRunningCompactions(targetId, nowMs);
        return;
      }
      this.#update(targetId, (turn) => applyFalqTurnEvent(turn, event, nowMs));
      return;
    }
    if (event.event === "context_handoff" && event.data.turn_id !== "") {
      const targetId = event.data.turn_id;
      if (this.#turns.some((turn) => turn.id === targetId)) {
        this.#update(targetId, (turn) => applyFalqTurnEvent(turn, event, nowMs));
        return;
      }
    }
    // A thread can be compacted or handed off between two turns, which then belongs to the one before.
    const active =
      this.#active ??
      (event.event === "compaction_started" ||
      event.event === "compaction_completed" ||
      event.event === "context_handoff"
        ? this.#turns.at(-1)
        : undefined);
    if (active !== undefined) {
      const interrupted =
        event.event === "compaction_completed" &&
        (event.data.status === "interrupted" || event.data.overridden === true);
      if (interrupted) {
        this.#closeRunningCompactions(active.id, nowMs);
        return;
      }
      this.#update(active.id, (turn) => applyFalqTurnEvent(turn, event, nowMs));
      return;
    }
    const queued = this.#turns.find((turn) => turn.status === "queued");
    if (queued !== undefined) {
      this.#update(queued.id, (turn) =>
        applyFalqTurnEvent({ ...turn, status: "running" }, event, nowMs),
      );
      return;
    }
    this.#claimLater(event);
  }

  #claimLater(event: FalqEvent): void {
    const next = [...this.#unclaimed, event];
    this.#unclaimed =
      next.length > MAX_UNCLAIMED_EVENTS ? next.slice(next.length - MAX_UNCLAIMED_EVENTS) : next;
    if (!this.#unknownTurnPending) {
      this.#unknownTurnPending = true;
      this.#options.onUnknownTurn();
    }
  }

  /** Creates the turn when it is new, and gives it the events that arrived before its name did. */
  #adopt(id: string, prompt: FalqPrompt | null = null): void {
    const nowMs = this.#options.now();
    if (!this.#turns.some((turn) => turn.id === id)) {
      this.#turns = [
        ...this.#turns,
        newFalqTurn(
          id,
          (this.#turns.at(-1)?.ordinal ?? 0) + 1,
          "running",
          this.#prompts.get(id) ?? prompt,
          prompt?.atMs ?? nowMs,
        ),
      ];
    }
    const events = this.#unclaimed;
    this.#unclaimed = [];
    this.#unknownTurnPending = false;
    this.#update(id, (turn) =>
      events.reduce((next, event) => applyFalqTurnEvent(next, event, nowMs), turn),
    );
  }

  #update(id: string, update: (turn: FalqTurnState) => FalqTurnState): void {
    this.#turns = this.#turns.map((turn) => (turn.id === id ? update(turn) : turn));
  }

  /** Shows a message this client is sending as its turn, before Falq reports anything of it. */
  send(turnId: string, prompt: FalqPrompt, selection?: ModelSelection): void {
    this.#flushPendingDeltas();
    this.#prompts.set(turnId, prompt);
    if (this.#turns.some((turn) => turn.id === turnId)) return;
    const before = this.#turns;
    const modelSelection = selection ?? this.#context.thread.modelSelection;
    const reasoning = modelSelection.options?.find((option) => option.id === FALQ_REASONING_OPTION);
    this.#turns = [
      ...before,
      newFalqTurn(
        turnId,
        (before.at(-1)?.ordinal ?? 0) + 1,
        this.#active === undefined ? "starting" : "queued",
        prompt,
        prompt.atMs,
        {
          harness: String(modelSelection.instanceId),
          model: modelSelection.model,
          reasoningEffort: reasoning === undefined ? null : String(reasoning.value),
        },
      ),
    ];
    this.#emitChanges(before);
  }

  /** Seeds a freshly forked child thread with its parent's turns for 0 ms optimistic open. */
  seedForkTurns(
    turns: ReadonlyArray<FalqTurnState>,
    pagination?: { readonly hasMoreHistory: boolean; readonly historyCursor: string | null },
  ): void {
    if (pagination !== undefined) {
      this.#hasMoreHistory = pagination.hasMoreHistory;
      this.#historyCursor = pagination.hasMoreHistory ? pagination.historyCursor : null;
    }
    this.#turns = numbered(turns);
    this.#loaded = true;
    this.#emitSnapshot();
  }

  /** Takes back a message Falq refused. */
  unsend(turnId: string): void {
    this.#prompts.delete(turnId);
    this.#turns = this.#turns.filter((turn) => turn.id !== turnId);
    this.#emitSnapshot();
  }

  start(turnId: string, prompt: { readonly text: string; readonly atMs: number } | null): void {
    this.#flushPendingDeltas();
    this.#start(turnId, prompt);
  }

  #start(turnId: string, prompt: { readonly text: string; readonly atMs: number } | null): void {
    const before = this.#turns;
    this.#adopt(
      turnId,
      prompt === null ? null : this.#storedPrompt(turnId, prompt.text, prompt.atMs),
    );
    this.#update(turnId, (turn) =>
      turn.status === "starting" || turn.status === "queued"
        ? { ...turn, status: "running" }
        : turn,
    );
    this.#emitChanges(before);
  }

  /**
   * Notes that this client is about to steer with `prompt`, which reaches the agent as `text`.
   * `steered` then shows it, unless Falq's own announcement did first.
   */
  steering(text: string, prompt: FalqPrompt): void {
    this.#steers = [...this.#steers, { text, prompt, shown: false }];
  }

  /** Falq took the steer into turn `turnId`, or with null did not. */
  steered(prompt: FalqPrompt, turnId: string | null): void {
    this.#flushPendingDeltas();
    const steer = this.#steers.find((candidate) => candidate.prompt === prompt);
    if (steer === undefined || steer.shown) return;
    if (turnId === null) {
      this.#steers = this.#steers.filter((candidate) => candidate !== steer);
      return;
    }
    steer.shown = true;
    this.#change(turnId, (turn) => steerFalqTurn(turn, prompt));
  }

  answer(
    callId: string,
    state: "resolved" | "declined" | "cancelled",
    answers?: Readonly<Record<string, unknown>>,
  ): void {
    this.#flushPendingDeltas();
    const target =
      this.#active ??
      this.#turns.findLast((turn) =>
        turn.parts.some((part) => isRequestPart(part) && part.callId === callId),
      );
    if (target === undefined) return;
    this.#change(target.id, (turn) =>
      answerFalqRequest(turn, callId, state, this.#options.now(), answers),
    );
  }

  answerLink(
    callId: string,
    state: "resolved" | "declined" | "cancelled" | "failed",
    detail: FalqLinkResolution = {},
  ): void {
    this.#flushPendingDeltas();
    const target =
      this.#active ??
      this.#turns.findLast((turn) =>
        turn.parts.some((part) => part.kind === "link" && part.callId === callId),
      );
    if (target === undefined) return;
    this.#change(target.id, (turn) =>
      answerFalqLinkRequest(turn, callId, state, this.#options.now(), detail),
    );
  }

  answerHandoff(
    callId: string,
    state: "resolved" | "declined" | "cancelled",
    detail: FalqHandoffResolution = {},
  ): void {
    this.#flushPendingDeltas();
    const target =
      this.#active ??
      this.#turns.findLast((turn) =>
        turn.parts.some((part) => part.kind === "handoff_request" && part.callId === callId),
      );
    if (target === undefined) return;
    this.#change(target.id, (turn) =>
      answerFalqHandoffRequest(turn, callId, state, this.#options.now(), detail),
    );
  }

  hasProposedPlan(): boolean {
    return this.#turns.some(
      (turn) => turn.hasProposedPlan || turn.parts.some((part) => part.kind === "proposed_plan"),
    );
  }

  // ---- follow-ups, todos and delegated tasks ----

  get queue(): ReadonlyArray<FalqQueuedMessage> {
    return this.#queue;
  }

  /** Shows `row` as the message this client queued or edited, with all it knows of it. */
  queued(row: Pick<FalqQueuedMessage, "id" | "content">, prompt: FalqPrompt): void {
    this.#ownQueued.set(row.id, { content: row.content, prompt });
    const turnId = this.#queuedTurnId(row.id);
    const before = this.#turns;
    // Its turn can already have started.
    if (before.some((turn) => turn.id === turnId)) {
      this.#prompts.set(turnId, prompt);
      this.#update(turnId, (turn) => ({ ...turn, prompt }));
      this.#emitChanges(before);
    } else this.#emitSnapshot();
  }

  /** The message `queueId`, as the user wrote it. */
  queuedPrompt(queueId: string): FalqPrompt | undefined {
    return this.#queuedTurns.find(({ row }) => row.id === queueId)?.turn.prompt ?? undefined;
  }

  readonly #queuedTurnId = (queueId: string) => `turn:${this.#context.thread.id}:${queueId}`;

  #setQueue(items: ReadonlyArray<FalqQueuedMessage>): void {
    // A follow-up that starts keeps its id, so its turn finds the prompt here.
    for (const { row, turn } of this.#queuedTurns) {
      if (turn.prompt !== null && !items.some(({ id }) => id === row.id)) {
        this.#prompts.set(turn.id, turn.prompt);
      }
    }
    this.#queue = items;
    this.#emitSnapshot();
  }

  #holdQueue(held: boolean): void {
    if (held === this.#holdsQueue) return;
    this.#holdsQueue = held;
    this.#emitSnapshot();
  }

  /** The follow-ups as the turns they become, after every turn there is. */
  get #queuedTurns(): ReadonlyArray<QueuedTurn> {
    const started = new Set(this.#turns.map((turn) => turn.id));
    const last = this.#turns.at(-1)?.ordinal ?? 0;
    return this.#queue
      .filter(({ id }) => !started.has(this.#queuedTurnId(id)))
      .map((row, index) => {
        const id = this.#queuedTurnId(row.id);
        const own = this.#ownQueued.get(row.id);
        const stored: FalqPrompt = {
          ...this.#storedPrompt(id, row.content, row.created_at),
          attachments: readJsonStrings(row.attachments_json).flatMap(
            (blob) => this.#options.attachments.get(blob) ?? [],
          ),
        };
        const prompt =
          own === undefined
            ? stored
            : own.content === row.content
              ? own.prompt
              : // Edited elsewhere, but still the message it was.
                { ...stored, messageId: own.prompt.messageId };
        return { row, turn: newFalqTurn(id, last + 1 + index, "queued", prompt, row.created_at) };
      });
  }

  /** Falq starts the next follow-up only after a turn that went well, and none while someone holds them. */
  get queueHeld(): boolean {
    if (this.#holdsQueue) return true;
    const last = this.#turns.at(-1);
    return last === undefined || (!isOpenRun(last.status) && last.status !== "completed");
  }

  #setTodos(todos: ReadonlyArray<FalqTodo>): void {
    this.#todos = todos;
    if (this.loaded) this.#emit([{ type: "plan.updated", payload: this.#plan() }]);
  }

  #plan(): OrchestrationV2PlanArtifact {
    return planOf(this.#context, this.#todos, this.#active ?? this.#turns.at(-1));
  }

  setSubagents(tasks: ReadonlyArray<FalqSubagentState>): void {
    const previous = new Set(this.#subagents);
    this.#subagents = tasks;
    if (!this.loaded) return;
    const events: Array<EventBody> = [];
    tasks.forEach((task, index) => {
      if (previous.has(task)) return;
      const { subagent, item } = this.#subagentEntities(this.#context, task, index);
      events.push(
        { type: "subagent.updated", payload: subagent },
        { type: "turn-item.updated", payload: item },
      );
    });
    if (this.#turns.length > 0) {
      const liveFloorSeq = this.#liveFloorSeq;
      const handoffs = this.#turns.flatMap((turn) =>
        turn.parts.flatMap((part, index) =>
          part.kind === "handoff"
            ? (partEntities(this.#context, turn, part, index, liveFloorSeq).handoff ?? [])
            : [],
        ),
      );
      events.push({
        type: "provider-thread.updated",
        payload: providerThreadOf(
          this.#context,
          this.#turns,
          handoffs,
          this.#subagents,
          this.#runningTerminals,
        ),
      });
    }
    this.#emit(events);
  }

  setRunningTerminals(terminals: ReadonlyArray<FalqRunningTerminal>): void {
    const same =
      terminals.length === this.#runningTerminals.length &&
      terminals.every(
        (term, index) =>
          term.terminalId === this.#runningTerminals[index]?.terminalId &&
          term.label === this.#runningTerminals[index]?.label,
      );
    if (same) return;
    this.#runningTerminals = terminals;
    if (!this.loaded || this.#turns.length === 0) return;
    const liveFloorSeq = this.#liveFloorSeq;
    const handoffs = this.#turns.flatMap((turn) =>
      turn.parts.flatMap((part, index) =>
        part.kind === "handoff"
          ? (partEntities(this.#context, turn, part, index, liveFloorSeq).handoff ?? [])
          : [],
      ),
    );
    this.#emit([
      {
        type: "provider-thread.updated",
        payload: providerThreadOf(
          this.#context,
          this.#turns,
          handoffs,
          this.#subagents,
          this.#runningTerminals,
        ),
      },
    ]);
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
    return {
      subagent,
      item: subagentTurnItem(
        context,
        task,
        subagent,
        turn,
        place?.ordinal ?? (liveFloorSeq > 0 ? liveFloorSeq * SEQ_STRIDE : 0) + index + 1,
      ),
    };
  }

  /** How full Falq says the model's context is, for a thread whose turns ran before this opened. */
  setContextUsage(usedTokens: number): void {
    const last = this.#turns.at(-1);
    if (last === undefined || last.context !== null) return;
    this.#change(last.id, (turn) => ({
      ...turn,
      context: { usedTokens, atMs: turn.completedAtMs ?? this.#options.now() },
    }));
  }

  setFiles(turnId: string, files: ReadonlyArray<OrchestrationV2CheckpointFileSummary>): void {
    this.#change(turnId, (turn) => ({ ...turn, files }));
  }

  /** The request, question or secret card `callId`, while it waits for the user. */
  pendingRequest(callId: string): FalqRequestPart | undefined {
    return this.#active?.parts.findLast(
      (part): part is FalqRequestPart =>
        isRequestPart(part) && part.callId === callId && part.state === "pending",
    );
  }

  /** The secret card shown as timeline row `itemId`, while it waits for the user. */
  pendingSecret(itemId: string): Extract<FalqRequestPart, { kind: "secret" }> | undefined {
    const turns = this.#active !== undefined ? [this.#active, ...this.#turns] : this.#turns;
    for (const turn of turns) {
      const part = turn.parts.find((candidate, index) => partId(turn, candidate, index) === itemId);
      if (part?.kind === "secret" && part.state === "pending") return part;
    }
    return undefined;
  }

  /** The machine link card shown as timeline row `itemId`, while it waits for the user. */
  pendingLink(itemId: string): Extract<FalqRequestPart, { kind: "link" }> | undefined {
    const turns = this.#active !== undefined ? [this.#active, ...this.#turns] : this.#turns;
    for (const turn of turns) {
      const part = turn.parts.find((candidate, index) => partId(turn, candidate, index) === itemId);
      if (part?.kind === "link" && part.state === "pending") return part;
    }
    return undefined;
  }

  /** The thread handoff card shown as timeline row `itemId`, while it waits for the user. */
  pendingHandoff(itemId: string): Extract<FalqRequestPart, { kind: "handoff_request" }> | undefined {
    const turns = this.#active !== undefined ? [this.#active, ...this.#turns] : this.#turns;
    for (const turn of turns) {
      const part = turn.parts.find((candidate, index) => partId(turn, candidate, index) === itemId);
      if (part?.kind === "handoff_request" && part.state === "pending") return part;
    }
    return undefined;
  }

  #sameForkedFrom(
    a: OrchestrationV2AppThread["forkedFrom"],
    b: OrchestrationV2AppThread["forkedFrom"],
  ): boolean {
    if (a === b) return true;
    if (a === null || b === null || a.type !== b.type) return false;
    switch (a.type) {
      case "run":
        return b.type === "run" && a.threadId === b.threadId && a.runId === b.runId;
      case "node":
        return b.type === "node" && a.nodeId === b.nodeId;
      case "provider_thread":
        return (
          b.type === "provider_thread" &&
          a.providerThreadId === b.providerThreadId &&
          a.providerTurnId === b.providerTurnId
        );
    }
  }

  setThread(
    thread: OrchestrationV2AppThread,
    cwd: string,
    contextWindow: number | null = this.#context.contextWindow,
    goal: OrchestrationV2ProviderGoal | null = this.#context.goal ?? null,
  ): void {
    const before = this.#context.thread.forkedFrom;
    const goalChanged = JSON.stringify(this.#context.goal ?? null) !== JSON.stringify(goal);
    this.#context = {
      thread,
      cwd,
      contextWindow,
      goal,
      interruptedCompactions: this.#interruptedCompactions,
    };
    if (!this.loaded) return;
    // The row that marks a fork is told of only in a snapshot.
    if (!this.#sameForkedFrom(before, thread.forkedFrom)) this.#emitSnapshot();
    else {
      const events: Array<EventBody> = [
        { type: "thread.metadata-updated", payload: thread },
        { type: "provider-session.updated", payload: sessionOf(this.#context, this.#turns) },
      ];
      if (goalChanged && this.#turns.length > 0) {
        const liveFloorSeq = this.#liveFloorSeq;
        const handoffs = this.#turns.flatMap((turn) =>
          turn.parts.flatMap((part, index) =>
            part.kind === "handoff"
              ? (partEntities(this.#context, turn, part, index, liveFloorSeq).handoff ?? [])
              : [],
          ),
        );
        events.push({
          type: "provider-thread.updated",
          payload: providerThreadOf(
            this.#context,
            this.#turns,
            handoffs,
            this.#subagents,
            this.#runningTerminals,
          ),
        });
      }
      this.#emit(events);
    }
  }

  projection(): OrchestrationV2ThreadProjection {
    this.#flushPendingDeltas();
    const context = this.#context;
    const thread =
      this.#turns.length > 0 && context.thread.activeProviderThreadId === null
        ? { ...context.thread, activeProviderThreadId: falqProviderThreadId(context.thread.id) }
        : context.thread;
    const effectiveContext = thread === context.thread ? context : { ...context, thread };
    const queued = this.#queuedTurns;
    const held = this.queueHeld;
    const liveFloorSeq = this.#liveFloorSeq;
    const entities = [...this.#turns, ...queued.map(({ turn }) => turn)].flatMap(
      (turn, index, turns) =>
        turnEntities(effectiveContext, turn, turnBefore(turns, index), liveFloorSeq),
    );
    const delegated = this.#subagents.map((task, index) =>
      this.#subagentEntities(effectiveContext, task, index),
    );
    const fork = forkItem(effectiveContext, this.#turns, liveFloorSeq);
    const items = [
      ...entities.flatMap(({ item }) => (item === null ? [] : [item])),
      ...delegated.map(({ item }) => item),
      ...(fork === null ? [] : [fork]),
    ].toSorted((left, right) => left.ordinal - right.ordinal);
    const checkpointed = this.#turns.filter(hasCheckpoint);
    const handoffs = entities.flatMap(({ handoff }) => (handoff === undefined ? [] : [handoff]));
    return {
      thread,
      runs: [
        ...this.#turns.map((turn) => runOf(effectiveContext, turn)),
        ...queued.map((next, index) => queuedRunOf(effectiveContext, next, index + 1, held)),
      ],
      attempts: [],
      nodes: [],
      subagents: delegated.map(({ subagent }) => subagent),
      providerSessions: this.#turns.length === 0 ? [] : [sessionOf(effectiveContext, this.#turns)],
      providerThreads:
        this.#turns.length === 0
          ? []
          : [
              providerThreadOf(
                effectiveContext,
                this.#turns,
                handoffs,
                this.#subagents,
                this.#runningTerminals,
              ),
            ],
      providerTurns: this.#turns.map((turn) => providerTurnOf(effectiveContext, turn)),
      runtimeRequests: entities.flatMap(({ request }) => request ?? []),
      messages: entities.flatMap(({ message }) => message ?? []),
      plans: this.#todos.length === 0 ? [] : [this.#plan()],
      turnItems: items,
      checkpointScopes: checkpointed.length === 0 ? [] : [scopeOf(effectiveContext)],
      checkpoints: checkpointed.map((turn) => checkpointOf(effectiveContext, turn)),
      contextHandoffs: handoffs,
      contextTransfers: entities.flatMap(({ transfer }) => transfer ?? []),
      visibleTurnItems: items.map((item, position): OrchestrationV2ProjectedTurnItem => ({
        position,
        visibility: item === fork ? "synthetic" : "local",
        sourceThreadId: thread.id,
        sourceItemId: item.id,
        item,
      })),
      updatedAt: thread.updatedAt,
    };
  }

  #change(id: string, update: (turn: FalqTurnState) => FalqTurnState): void {
    const before = this.#turns;
    this.#update(id, update);
    this.#emitChanges(before);
  }

  #snapshotItem(): OrchestrationV2ThreadStreamItem {
    return {
      kind: "snapshot",
      snapshotSequence: this.#options.nextSequence(),
      projection: this.projection(),
      ...(this.#hasMoreHistory ? { hasMoreHistory: true, historyCursor: this.#historyCursor } : {}),
    };
  }

  #emitSnapshot(): void {
    if (this.#listeners.size === 0) return;
    this.#emitItem(this.#snapshotItem());
  }

  #emitItem(item: OrchestrationV2ThreadStreamItem): void {
    for (const listener of this.#listeners) listener.emit(item);
  }

  #emit(events: ReadonlyArray<EventBody>): void {
    for (const event of events) {
      const sequence = this.#options.nextSequence();
      this.#emitItem({
        kind: "event",
        sequence,
        event: {
          ...event,
          id: EventId.make(`falq:${sequence}`),
          threadId: this.#context.thread.id,
          occurredAt: at(this.#options.now()),
        } as OrchestrationV2DomainEvent,
      });
    }
  }

  #emitChanges(before: ReadonlyArray<FalqTurnState>): void {
    if (this.#listeners.size === 0 || before === this.#turns) return;
    const previous = new Map(before.map((turn) => [turn.id, turn]));
    // The stream has no event that removes a row, so losing one takes a whole snapshot.
    const lost =
      before.length > this.#turns.length ||
      this.#turns.some((turn) => {
        const old = previous.get(turn.id);
        if (old === undefined) return false;
        // A row is named after its message, so another message is another row.
        const renamed = old.prompt !== null && old.prompt.messageId !== turn.prompt?.messageId;
        return renamed || turn.parts.length < old.parts.length;
      }) ||
      // Follow-ups come after every turn, and wait or not by how the last one ended.
      (this.#queue.length > 0 &&
        this.#turns.some((turn) => previous.get(turn.id)?.status !== turn.status));
    if (lost) {
      this.#emitSnapshot();
      return;
    }
    const events: Array<EventBody> = [];
    const context = this.#context;
    const liveFloorSeq = this.#liveFloorSeq;
    let sessionChanged = false;
    for (const [position, turn] of this.#turns.entries()) {
      const old = previous.get(turn.id);
      if (old === turn) continue;
      if (old !== undefined && this.#emitTextDelta(old, turn)) continue;
      if (old === undefined || turnRecordChanged(old, turn)) {
        sessionChanged = true;
        events.push(
          {
            type: old === undefined ? "run.created" : "run.updated",
            payload: runOf(context, turn),
          },
          { type: "provider-turn.updated", payload: providerTurnOf(context, turn) },
        );
      }
      if (
        (turn.files !== old?.files && hasFiles(turn)) ||
        (turn.completedAtMs !== old?.completedAtMs && hasCheckpoint(turn))
      ) {
        events.push(
          { type: "checkpoint-scope.created", payload: scopeOf(context) },
          { type: "checkpoint.captured", payload: checkpointOf(context, turn) },
        );
      }
      const changed = turn.parts.flatMap((part, index) =>
        old?.parts[index] === part ? [] : [partEntities(context, turn, part, index, liveFloorSeq)],
      );
      // A handoff that comes first moves the prompt down.
      const moved = old !== undefined && leadingHandoffCount(old) !== leadingHandoffCount(turn);
      if (turn.prompt !== null && (old?.prompt !== turn.prompt || moved)) {
        changed.unshift(
          turnPromptEntities(
            context,
            turn,
            turn.prompt,
            turnBefore(this.#turns, position),
            liveFloorSeq,
          ),
        );
      }
      for (const { item, message, request, handoff, transfer } of changed) {
        if (message !== undefined) events.push({ type: "message.updated", payload: message });
        if (request !== undefined) {
          events.push({ type: "runtime-request.updated", payload: request });
        }
        if (handoff !== undefined) {
          events.push({ type: "context-handoff.updated", payload: handoff });
        }
        if (transfer !== undefined) {
          events.push({ type: "context-transfer.updated", payload: transfer });
        }
        if (item !== null) events.push({ type: "turn-item.updated", payload: item });
      }
      if (
        turn.status !== old?.status ||
        turn.error !== old.error ||
        turn.errorCode !== old.errorCode ||
        turn.resetAt !== old.resetAt
      ) {
        for (const item of endItems(context, turn, liveFloorSeq)) {
          events.push({ type: "turn-item.updated", payload: item });
        }
      }
    }
    if (sessionChanged) {
      const handoffs = this.#turns.flatMap((turn) =>
        turn.parts.flatMap((part, index) =>
          part.kind === "handoff"
            ? (partEntities(context, turn, part, index, liveFloorSeq).handoff ?? [])
            : [],
        ),
      );
      events.unshift(
        {
          type: "provider-session.updated",
          payload: sessionOf(context, this.#turns),
        },
        {
          type: "provider-thread.updated",
          payload: providerThreadOf(
            context,
            this.#turns,
            handoffs,
            this.#subagents,
            this.#runningTerminals,
          ),
        },
      );
    }
    this.#emit(events);
  }

  /** Sends only the added text when that is all that changed. */
  #emitTextDelta(old: FalqTurnState, turn: FalqTurnState): boolean {
    for (const listener of this.#listeners) if (!listener.textDeltas) return false;
    const index = turn.parts.length - 1;
    const part = turn.parts[index];
    const before = old.parts[index];
    if (
      part === undefined ||
      before === undefined ||
      (part.kind !== "text" && part.kind !== "thinking") ||
      before.kind !== part.kind ||
      !before.open ||
      !part.open ||
      old.parts.length !== turn.parts.length ||
      turnRecordChanged(old, turn)
    ) {
      return false;
    }
    const id = partId(turn, part, index);
    const now = at(this.#options.now());
    const delta = {
      kind: "text-delta" as const,
      sequence: this.#options.nextSequence(),
      offset: before.text.length,
      chunk: part.text.slice(before.text.length),
      occurredAt: now,
    };
    this.#emitItem(
      part.kind === "text"
        ? {
            ...delta,
            target: "message",
            id: MessageId.make(id),
            mirrorItemId: TurnItemId.make(id),
          }
        : { ...delta, target: "turn-item", id: TurnItemId.make(id) },
    );
    return true;
  }

  /** A prompt Falq tells of, under the message id its sender chose. */
  #storedPrompt(turnId: string, text: string, atMs: number): FalqPrompt {
    return {
      messageId: falqUserMessageId(this.#context.thread.id, turnId),
      text,
      attachments: [],
      atMs,
    };
  }
}
