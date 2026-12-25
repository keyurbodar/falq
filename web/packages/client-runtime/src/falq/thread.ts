/** One open Falq thread as the projection and stream items the app's thread store consumes. */
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProviderTurnId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointFileSummary,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";

import {
  at,
  driverOf,
  type FalqThreadActivity,
  falqProviderThreadId,
  falqRequestId,
  falqRunId,
  falqSessionId,
  isOpenRun,
} from "./mapping.ts";
import {
  answerFalqRequest,
  applyFalqTurnEvent,
  type FalqChannelEvent,
  type FalqPrompt,
  type FalqRequestPart,
  type FalqTurnPart,
  type FalqTurnState,
  isRequestPart,
  newFalqTurn,
  readFalqHistory,
  restoreFalqSteers,
  steerFalqTurn,
} from "./turns.ts";
import type { FalqEvent, FalqStoredEvent } from "./wire.ts";

/** Room for every part of one turn, so later turns always sort after it. */
const ORDINALS_PER_TURN = 100_000;

const SESSION_CAPABILITIES: OrchestrationV2ProviderSession["capabilities"] = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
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
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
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
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "strong",
    nativeItemIds: "none",
    nativeRequestIds: "strong",
  },
  runtimePolicy: { enforcement: "client-boundary" },
};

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
const READ_TOOLS = new Set(["read_file", "hashline_read", "glob", "grep", "fuzzy_find", "read"]);

const decodeArgs = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const readArgs = (json: string) => Option.getOrElse(decodeArgs(json), () => ({}));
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

/** What the approval card shows: the command or file, or the call itself when it has neither. */
function approvalPrompt(tool: string, json: string): string {
  const args = readArgs(json);
  const target = textArg(args, "command", "path", "file_path", "url", "query");
  return target ?? `${nonEmpty(tool, "tool")} ${json}`.trim();
}

const QUESTION_ID = "answer";
/** The text the user gave to `runtime-request.respond` for Falq's one question. */
export function falqQuestionAnswer(answers: Readonly<Record<string, unknown>>): string {
  const answer = answers[QUESTION_ID] ?? Object.values(answers)[0];
  if (Array.isArray(answer)) return answer.map(String).join(", ");
  return typeof answer === "string" ? answer : answer == null ? "" : JSON.stringify(answer);
}

// ---- entities ----

interface ThreadContext {
  readonly thread: OrchestrationV2AppThread;
  readonly cwd: string;
}

const providerTurnId = (turn: FalqTurnState) => ProviderTurnId.make(turn.id);
const nodeId = (turn: FalqTurnState) => NodeId.make(turn.id);
const partId = (turn: FalqTurnState, index: number) => `${turn.id}:${index}`;
const optionalAt = (atMs: number | null) => (atMs === null ? null : at(atMs));
const scopeId = (threadId: string) => CheckpointScopeId.make(`falq:${threadId}`);
const checkpointId = (turn: FalqTurnState) => CheckpointId.make(turn.id);
const hasFiles = (turn: FalqTurnState) => turn.files !== null && turn.files.length > 0;

function runOf({ thread }: ThreadContext, turn: FalqTurnState): OrchestrationV2Run {
  return {
    id: falqRunId(turn.id),
    threadId: thread.id,
    ordinal: turn.ordinal,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(turn.prompt?.messageId ?? `${turn.id}:u`),
    rootNodeId: null,
    activeAttemptId: null,
    status: turn.status,
    requestedAt: at(turn.startedAtMs),
    startedAt: turn.status === "queued" ? null : at(turn.startedAtMs),
    completedAt: optionalAt(turn.completedAtMs),
    checkpointId: hasFiles(turn) ? checkpointId(turn) : null,
    contextHandoffId: null,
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
  { thread }: ThreadContext,
  turn: FalqTurnState,
): OrchestrationV2ProviderTurn {
  return {
    id: providerTurnId(turn),
    providerThreadId: falqProviderThreadId(thread.id),
    nodeId: nodeId(turn),
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: turn.ordinal,
    status: PROVIDER_TURN_STATUS[turn.status] ?? (turn.status === "queued" ? "pending" : "running"),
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
  };
}

function sessionOf(
  { thread, cwd }: ThreadContext,
  turns: ReadonlyArray<FalqTurnState>,
): OrchestrationV2ProviderSession {
  const active = turns.find((turn) => isOpenRun(turn.status) && turn.status !== "queued");
  return {
    id: falqSessionId(thread.id),
    driver: driverOf(thread.providerInstanceId),
    providerInstanceId: thread.providerInstanceId,
    status: active === undefined ? "ready" : active.status === "waiting" ? "waiting" : "running",
    cwd: nonEmpty(cwd, "."),
    model: thread.modelSelection.model,
    capabilities: SESSION_CAPABILITIES,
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
  offset: number,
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
    ordinal: turn.ordinal * ORDINALS_PER_TURN + offset,
    title: null,
    startedAt: at(atMs),
    updatedAt: at(atMs),
  };
}

const userFields = { createdBy: "user", creationSource: "web" } as const;

function promptEntities(
  context: ThreadContext,
  turn: FalqTurnState,
  prompt: FalqPrompt,
  offset: number,
  intent: "turn_start" | "queued_turn" | "steer",
): PartEntities {
  const messageId = MessageId.make(prompt.messageId);
  const body = {
    text: prompt.text,
    attachments: prompt.attachments,
    ...(prompt.context === undefined ? {} : { context: prompt.context }),
  };
  return {
    message: {
      ...userFields,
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
      ...itemBase(context, turn, `${turn.id}:user:${prompt.messageId}`, offset, prompt.atMs),
      ...userFields,
      ...body,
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
    kind: part.kind === "question" ? "user_input" : approvalKind(part.tool),
    status:
      part.state === "pending" ? "pending" : part.state === "cancelled" ? "cancelled" : "resolved",
    responseCapability: { type: "live", providerSessionId: falqSessionId(thread.id) },
    createdAt: at(part.atMs),
    resolvedAt: optionalAt(part.endedAtMs),
    ...(part.kind === "approval" && part.state !== "pending" && part.state !== "cancelled"
      ? { decision: part.state === "declined" ? ("decline" as const) : ("accept" as const) }
      : {}),
    ...(part.kind === "question" && part.answer !== null
      ? { answers: { [QUESTION_ID]: part.answer } }
      : {}),
  };
}

function toolItem(
  base: ReturnType<typeof itemBase>,
  part: Extract<FalqTurnPart, { kind: "tool" }>,
): OrchestrationV2TurnItem {
  const args = readArgs(part.args);
  const name = part.name.toLowerCase();
  const timing = {
    ...base,
    status: part.state,
    completedAt: optionalAt(part.endedAtMs),
    updatedAt: at(part.endedAtMs ?? part.atMs),
  };
  const output = part.output === "" ? {} : { output: part.output };
  const command = textArg(args, "command", "cmd");
  if (COMMAND_TOOLS.has(name) && command !== undefined) {
    return { ...timing, ...output, type: "command_execution", input: command };
  }
  const path = textArg(args, "path", "file_path");
  if (EDIT_TOOLS.has(name) && path !== undefined) {
    const patch = textArg(args, "patch");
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
  const pattern = textArg(args, "pattern", "query");
  if ((name === "grep" || name === "glob" || name === "fuzzy_find") && pattern !== undefined) {
    return { ...timing, type: "file_search", pattern };
  }
  if (name === "web_search" && pattern !== undefined) {
    return { ...timing, type: "web_search", patterns: [pattern] };
  }
  return {
    ...timing,
    ...output,
    type: "dynamic_tool",
    toolName: nonEmpty(part.name, "tool"),
    input: args,
  };
}

/** Tools whose call the user sees as a request card instead. */
const REQUEST_TOOLS = new Set(["ask_user", "ask_secret"]);

function partEntities(
  context: ThreadContext,
  turn: FalqTurnState,
  part: FalqTurnPart,
  index: number,
): PartEntities {
  const id = partId(turn, index);
  const base = itemBase(context, turn, id, index + 1, part.atMs);
  switch (part.kind) {
    case "steer":
      return promptEntities(context, turn, part.prompt, index + 1, "steer");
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
          updatedAt: at(part.atMs),
        },
        item: {
          ...base,
          type: "assistant_message",
          status: part.open ? "running" : "completed",
          completedAt: part.open ? null : at(part.atMs),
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
          type: "reasoning",
          status: part.open ? "running" : "completed",
          completedAt: part.open ? null : at(part.atMs),
          text: part.text,
          streaming: part.open,
        },
      };
    case "tool":
      return { item: REQUEST_TOOLS.has(part.name) ? null : toolItem(base, part) };
    case "approval":
      return {
        request: requestOf(context, turn, part),
        item: {
          ...base,
          type: "approval_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          requestId: falqRequestId(part.callId),
          requestKind: approvalKind(part.tool),
          prompt: approvalPrompt(part.tool, part.args),
          // Falq answers one call at a time and keeps no standing permission.
          options: [
            { decision: "accept", label: "Approve" },
            { decision: "decline", label: "Decline" },
          ],
        },
      };
    case "question": {
      const question = nonEmpty(part.question, "The agent has a question.");
      return {
        request: requestOf(context, turn, part),
        item: {
          ...base,
          type: "user_input_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          requestId: falqRequestId(part.callId),
          questions: [
            {
              id: QUESTION_ID,
              header: "Question",
              question,
              options: part.options.flatMap((option) =>
                option.trim() === ""
                  ? []
                  : [{ label: option.trim(), description: option.trim(), value: option }],
              ),
              allowCustomAnswer: true,
            },
          ],
        },
      };
    }
    case "secret":
      return {
        item: {
          ...base,
          type: "secret_request",
          status: REQUEST_ITEM_STATUS[part.state],
          completedAt: optionalAt(part.endedAtMs),
          label: nonEmpty(part.key, "Secret"),
          reason: part.prompt,
          secretStatus: part.state === "resolved" ? "saved" : part.state,
        },
      };
  }
}

/** Failures appear in the timeline as their own row, after everything the turn did. */
function errorItem(context: ThreadContext, turn: FalqTurnState): OrchestrationV2TurnItem | null {
  if (turn.error === null) return null;
  const atMs = turn.completedAtMs ?? turn.startedAtMs;
  return {
    ...itemBase(context, turn, `${turn.id}:error`, ORDINALS_PER_TURN - 1, atMs),
    type: "error",
    status: "failed",
    completedAt: at(atMs),
    failure: {
      class: "provider_error",
      message: nonEmpty(turn.error.slice(0, 4_096), "The turn failed."),
      code: null,
      retryable: null,
    },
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
    status: "ready",
    files: turn.files ?? [],
    capturedAt: at(turn.completedAtMs ?? turn.startedAtMs),
  };
}

function turnEntities(context: ThreadContext, turn: FalqTurnState): ReadonlyArray<PartEntities> {
  const intent = turn.status === "queued" ? "queued_turn" : "turn_start";
  const error = errorItem(context, turn);
  return [
    ...(turn.prompt === null ? [] : [promptEntities(context, turn, turn.prompt, 0, intent)]),
    ...turn.parts.map((part, index) => partEntities(context, turn, part, index)),
    ...(error === null ? [] : [{ item: error }]),
  ];
}

// ---- the open thread ----

type EventBody = OrchestrationV2DomainEvent extends infer Event
  ? Event extends OrchestrationV2DomainEvent
    ? Pick<Event, "type" | "payload">
    : never
  : never;

const turnRecordChanged = (previous: FalqTurnState, next: FalqTurnState) =>
  previous.status !== next.status ||
  previous.completedAtMs !== next.completedAtMs ||
  previous.usage !== next.usage ||
  previous.files !== next.files;

export interface FalqThreadListener {
  readonly emit: (item: OrchestrationV2ThreadStreamItem) => void;
  /** False for a client that asked for whole records in place of `text-delta` items. */
  readonly textDeltas: boolean;
}

export interface FalqThreadModelOptions {
  readonly thread: OrchestrationV2AppThread;
  readonly cwd: string;
  /** The next number in the client's one event sequence. */
  readonly nextSequence: () => number;
  readonly now: () => number;
  /** Events arrived for a turn this client was not told about. */
  readonly onUnknownTurn: () => void;
  readonly onSettled: (turnId: string) => void;
}

/**
 * Holds a thread's turns and tells its listeners what changed. Not loaded until `load`; channel
 * events before that belong in `load`'s `held`.
 */
export class FalqThreadModel {
  loaded = false;
  #turns: ReadonlyArray<FalqTurnState> = [];
  #context: ThreadContext;
  readonly #options: FalqThreadModelOptions;
  readonly #listeners = new Set<FalqThreadListener>();
  readonly #prompts = new Map<string, FalqPrompt>();
  /** Events of a running turn whose id is not known yet. */
  #unclaimed: ReadonlyArray<FalqEvent> = [];

  constructor(options: FalqThreadModelOptions) {
    this.#options = options;
    this.#context = { thread: options.thread, cwd: options.cwd };
  }

  get turns(): ReadonlyArray<FalqTurnState> {
    return this.#turns;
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
    return {
      turnId: turn.id,
      status: turn.status,
      requestedAtMs: turn.startedAtMs,
      completedAtMs: turn.completedAtMs,
      error: turn.error,
      request:
        request === undefined
          ? null
          : {
              callId: request.callId,
              kind: request.kind === "approval" ? "command" : "user_input",
              atMs: request.atMs,
            },
    };
  }

  /** Adds a listener, which first gets the whole thread. */
  listen(listener: FalqThreadListener): () => void {
    listener.emit(this.#snapshotItem());
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  load(input: {
    readonly stored: ReadonlyArray<FalqStoredEvent>;
    readonly held: ReadonlyArray<FalqChannelEvent>;
    readonly pending: ReadonlyArray<{
      readonly id: string;
      readonly prompt: string;
      readonly phase: string;
      readonly atMs: number;
    }>;
  }): void {
    const known = new Map(this.#turns.map((turn) => [turn.id, turn]));
    const { turns, rest } = readFalqHistory({
      ...input,
      prompts: this.#prompts,
      createdAtMs: DateTime.toEpochMillis(this.#context.thread.createdAt),
    });
    // Changed files are read once per turn, and a reload does not change them.
    let next = turns.map((turn) => ({ ...turn, files: known.get(turn.id)?.files ?? null }));
    const listed = new Set(next.map((turn) => turn.id));
    for (const turn of input.pending) {
      if (listed.has(turn.id)) continue;
      const prompt = this.#prompts.get(turn.id) ?? storedPrompt(turn);
      next = [
        ...next,
        newFalqTurn(
          turn.id,
          next.length + 1,
          turn.phase === "queued" ? "queued" : "running",
          prompt,
          turn.atMs,
        ),
      ];
    }
    this.#turns = next;
    this.#unclaimed = [];
    this.loaded = true;
    for (const { event } of rest) this.#receive(event);
    this.#emitSnapshot();
  }

  /** One live event of the thread's channel. */
  apply(event: FalqEvent): void {
    const before = this.#turns;
    this.#receive(event);
    this.#emitChanges(before);
  }

  #receive(event: FalqEvent): void {
    const nowMs = this.#options.now();
    if (event.event === "turn_settled") {
      const id = event.data.turn_id;
      this.#adopt(id);
      this.#update(id, (turn) => applyFalqTurnEvent(turn, event, nowMs));
      this.#options.onSettled(id);
      return;
    }
    const active = this.#active;
    if (active !== undefined) {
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
    const asked = this.#unclaimed.length > 0;
    this.#unclaimed = [...this.#unclaimed, event];
    if (!asked) this.#options.onUnknownTurn();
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
    this.#update(id, (turn) =>
      events.reduce((next, event) => applyFalqTurnEvent(next, event, nowMs), turn),
    );
  }

  #update(id: string, update: (turn: FalqTurnState) => FalqTurnState): void {
    this.#turns = this.#turns.map((turn) => (turn.id === id ? update(turn) : turn));
  }

  /** Shows a message this client is sending as its turn, before Falq reports anything of it. */
  send(turnId: string, prompt: FalqPrompt): void {
    this.#prompts.set(turnId, prompt);
    if (this.#turns.some((turn) => turn.id === turnId)) return;
    const before = this.#turns;
    this.#turns = [
      ...before,
      newFalqTurn(
        turnId,
        (before.at(-1)?.ordinal ?? 0) + 1,
        this.#active === undefined ? "starting" : "queued",
        prompt,
        prompt.atMs,
      ),
    ];
    this.#emitChanges(before);
  }

  /** Takes back a message Falq refused. */
  unsend(turnId: string): void {
    this.#prompts.delete(turnId);
    this.#turns = this.#turns.filter((turn) => turn.id !== turnId);
    this.#emitSnapshot();
  }

  /** Whether this client sent the turn, and so knows every message in it. */
  sent(turnId: string): boolean {
    return this.#prompts.has(turnId);
  }

  /** Adds the steers of a turn that someone else sent: Falq tells of them only once it is over. */
  restoreSteers(turnId: string, stored: ReadonlyArray<FalqStoredEvent>): void {
    const before = this.#turns.find((turn) => turn.id === turnId);
    this.#update(turnId, (turn) => restoreFalqSteers(turn, stored));
    if (this.#turns.find((turn) => turn.id === turnId) !== before) this.#emitSnapshot();
  }

  start(turnId: string, prompt: { readonly text: string; readonly atMs: number } | null): void {
    const before = this.#turns;
    this.#adopt(turnId, prompt === null ? null : storedPrompt({ id: turnId, ...prompt }));
    this.#update(turnId, (turn) =>
      turn.status === "starting" || turn.status === "queued"
        ? { ...turn, status: "running" }
        : turn,
    );
    this.#emitChanges(before);
  }

  /** Adds a message to the running turn. False when none is running. */
  steer(prompt: FalqPrompt): boolean {
    const active = this.#active;
    if (active === undefined) return false;
    this.#change(active.id, (turn) => steerFalqTurn(turn, prompt));
    return true;
  }

  answer(callId: string, state: "resolved" | "declined", answer?: string): void {
    const active = this.#active;
    if (active === undefined) return;
    this.#change(active.id, (turn) =>
      answerFalqRequest(turn, callId, state, this.#options.now(), answer),
    );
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
    const turn = this.#active;
    const part = turn?.parts.find((_, index) => partId(turn, index) === itemId);
    return part?.kind === "secret" && part.state === "pending" ? part : undefined;
  }

  setThread(thread: OrchestrationV2AppThread, cwd: string): void {
    this.#context = { thread, cwd };
    if (this.loaded) {
      this.#emit([
        { type: "thread.metadata-updated", payload: thread },
        { type: "provider-session.updated", payload: sessionOf(this.#context, this.#turns) },
      ]);
    }
  }

  projection(): OrchestrationV2ThreadProjection {
    const context = this.#context;
    const { thread } = context;
    const entities = this.#turns.flatMap((turn) => turnEntities(context, turn));
    const items = entities.flatMap(({ item }) => (item === null ? [] : [item]));
    const changed = this.#turns.filter(hasFiles);
    return {
      thread,
      runs: this.#turns.map((turn) => runOf(context, turn)),
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: this.#turns.length === 0 ? [] : [sessionOf(context, this.#turns)],
      providerThreads: [],
      providerTurns: this.#turns.map((turn) => providerTurnOf(context, turn)),
      runtimeRequests: entities.flatMap(({ request }) => request ?? []),
      messages: entities.flatMap(({ message }) => message ?? []),
      plans: [],
      turnItems: items,
      checkpointScopes: changed.length === 0 ? [] : [scopeOf(context)],
      checkpoints: changed.map((turn) => checkpointOf(context, turn)),
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: items.map((item, position): OrchestrationV2ProjectedTurnItem => ({
        position,
        visibility: "local",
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
      this.#turns.some((turn) => turn.parts.length < (previous.get(turn.id)?.parts.length ?? 0));
    if (lost) {
      this.#emitSnapshot();
      return;
    }
    const events: Array<EventBody> = [];
    const context = this.#context;
    let sessionChanged = false;
    for (const turn of this.#turns) {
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
      if (turn.files !== old?.files && hasFiles(turn)) {
        events.push(
          { type: "checkpoint-scope.created", payload: scopeOf(context) },
          { type: "checkpoint.captured", payload: checkpointOf(context, turn) },
        );
      }
      const changed = turn.parts.flatMap((part, index) =>
        old?.parts[index] === part ? [] : [partEntities(context, turn, part, index)],
      );
      if (turn.prompt !== null && (old === undefined || old.prompt !== turn.prompt)) {
        const intent = turn.status === "queued" ? "queued_turn" : "turn_start";
        changed.unshift(promptEntities(context, turn, turn.prompt, 0, intent));
      }
      for (const { item, message, request } of changed) {
        if (message !== undefined) events.push({ type: "message.updated", payload: message });
        if (request !== undefined) {
          events.push({ type: "runtime-request.updated", payload: request });
        }
        if (item !== null) events.push({ type: "turn-item.updated", payload: item });
      }
      const error = turn.error === old?.error ? null : errorItem(context, turn);
      if (error !== null) events.push({ type: "turn-item.updated", payload: error });
    }
    if (sessionChanged) {
      events.unshift({
        type: "provider-session.updated",
        payload: sessionOf(context, this.#turns),
      });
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
    const id = partId(turn, index);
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
}

function storedPrompt(turn: {
  readonly id: string;
  readonly prompt?: string;
  readonly text?: string;
  readonly atMs: number;
}): FalqPrompt {
  return {
    messageId: turn.id.slice(turn.id.lastIndexOf(":") + 1) || turn.id,
    text: turn.prompt ?? turn.text ?? "",
    attachments: [],
    atMs: turn.atMs,
  };
}
