import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  EnvironmentId,
  ThreadId,
  GitRefName,
  ProjectId,
  NonNegativeInt,
  RunId,
  CheckpointId,
  TurnItemId,
  ContextHandoffId,
  PositiveInt,
  ContextTransferId,
  CommandId,
  IsoDateTime,
  NonBlankString,
  ProviderThreadId,
  NodeId,
  ProviderTurnId,
  MessageId,
  RunAttemptId,
  PlanId,
  RuntimeRequestId,
  CheckpointScopeId,
  ProviderSessionId,
  ScheduledTaskId,
  CheckpointRef,
  ForwardCompatibleUnionArray,
  isUnknownUnionMember,
  ForwardCompatibleUnion,
} from "./baseSchemas.ts";
import { AuthMcpClientAccess } from "./auth.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import * as Effect from "effect/Effect";
import { ThreadTitleRegenerationOutcome } from "./threadTitle.ts";
import { ProjectIconOverride, PROJECT_TRACKED_FOLDERS_MAX } from "./project.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  RuntimeMode,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  UserInputAttachmentAnswerPayload,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalPushHooks,
  ProviderApprovalOption,
} from "./providerPolicy.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  ThreadPullRequestKey,
} from "./threadPullRequest.ts";
import { ThreadIssueLink } from "./issue.ts";
import { ThreadGuestShare } from "./guestShare.ts";
import { StoredThreadTags } from "./threadTags.ts";
import { ThreadToolOverrides } from "./agentTools.ts";
import type { OrchestrationV2ThreadVisit } from "./orchestrationV2Rpc.ts";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import {
  ThreadTokenUsageSnapshot,
  TurnTokenUsage,
  ToolActivitySurface,
  ToolActivityIcon,
  ToolActivitySource,
} from "./providerRuntime.ts";
import { AssetImageDimensions } from "./assets.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import {
  AgentFeedbackPreview,
  AgentFeedbackTrace,
  AgentFeedbackRequestStatus,
} from "./agentFeedback.ts";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as DateTime from "effect/DateTime";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import { withCompactShellWire } from "./orchestrationV2ShellWire.ts";
import { withRecordIdTable } from "./orchestrationV2IdTable.ts";

export const OrchestrationV2Actor = /* @__PURE__ */ Schema.Literals(["user", "agent", "system"]);
export type OrchestrationV2Actor = typeof OrchestrationV2Actor.Type;

export const OrchestrationV2CreationSource = /* @__PURE__ */ Schema.Literals([
  "web",
  "mobile",
  "mcp",
  "provider",
  "server",
]);
export type OrchestrationV2CreationSource = typeof OrchestrationV2CreationSource.Type;

export const OrchestrationV2ThreadHistoryOrigin = /* @__PURE__ */ Schema.Literals([
  "native",
  "v1_import",
]);
export type OrchestrationV2ThreadHistoryOrigin = typeof OrchestrationV2ThreadHistoryOrigin.Type;

export const OrchestrationV2CreationFields = {
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
} as const;

/**
 * The linked environment whose agent started this work here: its MCP session, label and paired
 * access. Set at creation and carried by derived work. Only `adopted` changes, once, when a user
 * here takes over a thread that was moved here.
 */
export const OrchestrationV2LinkOrigin = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessionId: TrimmedNonEmptyString,
    label: Schema.String,
    access: Schema.optional(AuthMcpClientAccess),
    adopted: Schema.optional(Schema.Literal(true)),
  }))();
export type OrchestrationV2LinkOrigin = typeof OrchestrationV2LinkOrigin.Type;

/**
 * Work from a link paired below full access may change only work from the same link; a
 * full-access link's agents already run as this environment's user. An origin without a
 * recorded access stays fenced, and a moved thread its user here adopted is not.
 */
export const linkOriginIsFenced = (origin: OrchestrationV2LinkOrigin) =>
  origin.access !== "full-access" && origin.adopted !== true;

/** Whether a thread arrived here through a move from a linked environment. */
export const isMovedThreadId = (threadId: string) => threadId.startsWith("thread:import:");

/**
 * The thread in a linked environment that delegated this one, when it did:
 * this thread is that parent's subagent, run here instead of there.
 */
export const OrchestrationV2DelegatedFrom = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type OrchestrationV2DelegatedFrom = typeof OrchestrationV2DelegatedFrom.Type;

/**
 * The thread in a linked environment whose agent sent this message here, and its title
 * then, for a client that cannot reach that environment. `senderThreadId` names only a
 * thread in this environment.
 */
export const OrchestrationV2LinkedSender = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type OrchestrationV2LinkedSender = typeof OrchestrationV2LinkedSender.Type;

/**
 * A thread that something came from or is about. `environmentId` is absent for a thread in this
 * environment. `title` is its title then, for a client that cannot read the thread itself.
 */
export const OrchestrationV2ThreadReference = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    environmentId: Schema.optional(EnvironmentId),
    title: Schema.optional(Schema.String),
  }))();
export type OrchestrationV2ThreadReference = typeof OrchestrationV2ThreadReference.Type;

/**
 * The workflow run a thread is an agent step of, with the step's name. `environmentId` is where
 * the run lives, which is another environment for a step that runs through a link.
 */
export const OrchestrationV2WorkflowOrigin = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
  runId: TrimmedNonEmptyString,
  workflow: TrimmedNonEmptyString,
  step: TrimmedNonEmptyString,
});
export type OrchestrationV2WorkflowOrigin = typeof OrchestrationV2WorkflowOrigin.Type;

/** The git work a move sent with its import, so a retry confirms that import as sent. */
const OrchestrationV2ThreadHandoffBundle = /* @__PURE__ */ (() =>
  Schema.Struct({
    attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    branch: Schema.NullOr(GitRefName),
    tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  }))();

/**
 * A thread moving to a linked environment. `pending` waits for the thread's turn to end;
 * `departing` takes no new runs; `departed` continues there as `threadId` and only reads here.
 */
export const OrchestrationV2ThreadHandoff = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      state: Schema.Literal("pending"),
      handoffId: TrimmedNonEmptyString,
      environmentId: EnvironmentId,
      label: Schema.String,
      projectId: Schema.optional(ProjectId),
      continuationPrompt: Schema.optional(Schema.String),
      /** When the user accepted, as ISO text; a message after it keeps the thread here. */
      acceptedAt: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      state: Schema.Literal("departing"),
      handoffId: TrimmedNonEmptyString,
      environmentId: EnvironmentId,
      label: Schema.String,
      projectId: Schema.optional(ProjectId),
      continuationPrompt: Schema.optional(Schema.String),
      confirmingImport: Schema.optionalKey(Schema.Literal(true)),
      sentBundle: Schema.optionalKey(OrchestrationV2ThreadHandoffBundle),
      sentScratch: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    }),
    Schema.Struct({
      state: Schema.Literal("departed"),
      handoffId: TrimmedNonEmptyString,
      environmentId: EnvironmentId,
      label: Schema.String,
      threadId: ThreadId,
    }),
    Schema.Struct({
      state: Schema.Literal("failed"),
      handoffId: TrimmedNonEmptyString,
      environmentId: EnvironmentId,
      label: Schema.String,
      lastError: Schema.String,
    }),
  ]))();
export type OrchestrationV2ThreadHandoff = typeof OrchestrationV2ThreadHandoff.Type;

export const OrchestrationV2NativeRefStrength = /* @__PURE__ */ Schema.Literals([
  "strong",
  "weak",
  "none",
]);
export type OrchestrationV2NativeRefStrength = typeof OrchestrationV2NativeRefStrength.Type;

export const OrchestrationV2ProviderRef = /* @__PURE__ */ (() =>
  Schema.Struct({
    driver: ProviderDriverKind,
    nativeId: Schema.NullOr(TrimmedNonEmptyString),
    strength: OrchestrationV2NativeRefStrength,
    fingerprint: Schema.optional(TrimmedNonEmptyString),
    ordinal: Schema.optional(NonNegativeInt),
  }))();
export type OrchestrationV2ProviderRef = typeof OrchestrationV2ProviderRef.Type;

export const OrchestrationV2AppThreadLineage = /* @__PURE__ */ (() =>
  Schema.Struct({
    parentThreadId: Schema.NullOr(ThreadId),
    relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
    rootThreadId: ThreadId,
    sideChat: Schema.optional(Schema.Boolean),
    /** On a regular fork of a side chat, the thread that supplied the side chat's context. */
    sideChatContextThreadId: Schema.optional(ThreadId),
    /** An agent step of a workflow run, which the thread's `workflowRun` names. */
    workflowStep: Schema.optional(Schema.Boolean),
  }))();
export type OrchestrationV2AppThreadLineage = typeof OrchestrationV2AppThreadLineage.Type;

export const sideChatContextThreadId = (lineage: OrchestrationV2AppThreadLineage) =>
  lineage.sideChat === true ? lineage.parentThreadId : (lineage.sideChatContextThreadId ?? null);

/**
 * Subagents and side chats live inside their parent's view, and a workflow run's agent steps
 * inside the run's, never in thread lists.
 */
export const isListedThreadLineage = (lineage: OrchestrationV2AppThreadLineage): boolean =>
  lineage.relationshipToParent !== "subagent" &&
  lineage.sideChat !== true &&
  lineage.workflowStep !== true;

export const OrchestrationV2ContextTransferType = /* @__PURE__ */ Schema.Literals([
  "fork",
  "provider_handoff",
  "merge_back",
  "subagent_spawn",
  "subagent_result",
]);
export type OrchestrationV2ContextTransferType = typeof OrchestrationV2ContextTransferType.Type;

export const OrchestrationV2ContextSourcePoint = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    runId: Schema.optional(RunId),
    checkpointId: Schema.optional(CheckpointId),
    turnItemId: Schema.optional(TurnItemId),
    providerThreadRef: Schema.optional(OrchestrationV2ProviderRef),
    providerTurnRef: Schema.optional(OrchestrationV2ProviderRef),
  }))();
export type OrchestrationV2ContextSourcePoint = typeof OrchestrationV2ContextSourcePoint.Type;

export const OrchestrationV2ContextTransferResolution = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      strategy: Schema.Literal("native_fork"),
      providerThreadRef: OrchestrationV2ProviderRef,
    }),
    Schema.Struct({
      strategy: Schema.Literal("portable_context"),
      contextHandoffId: ContextHandoffId,
    }),
    Schema.Struct({
      strategy: Schema.Literal("delta_context"),
      contextHandoffId: ContextHandoffId,
    }),
    Schema.Struct({
      strategy: Schema.Literal("fork_delta_context"),
      contextHandoffId: ContextHandoffId,
    }),
    Schema.Struct({
      strategy: Schema.Literal("checkpoint_context"),
      contextHandoffId: ContextHandoffId,
    }),
  ]))();
export type OrchestrationV2ContextTransferResolution =
  typeof OrchestrationV2ContextTransferResolution.Type;

export const OrchestrationV2ProviderTurnTokenUsage = /* @__PURE__ */ (() =>
  Schema.Struct({
    usedTokens: NonNegativeInt,
    maxTokens: Schema.optional(Schema.NullOr(NonNegativeInt)),
    inputTokens: Schema.optional(NonNegativeInt),
    cachedInputTokens: Schema.optional(NonNegativeInt),
    outputTokens: Schema.optional(NonNegativeInt),
    reasoningOutputTokens: Schema.optional(NonNegativeInt),
    promptCacheTtlMs: Schema.optional(PositiveInt),
    autoCompactThreshold: Schema.optional(PositiveInt),
    promptCacheExpiresAt: Schema.optional(Schema.String),
    updatedAt: Schema.String,
  }))();
export type OrchestrationV2ProviderTurnTokenUsage =
  typeof OrchestrationV2ProviderTurnTokenUsage.Type;

export const OrchestrationV2ContextTransfer = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ContextTransferId,
    type: OrchestrationV2ContextTransferType,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationV2ContextSourcePoint,
    basePoint: Schema.NullOr(OrchestrationV2ContextSourcePoint),
    sourceProviderInstanceId: Schema.NullOr(ProviderInstanceId),
    sourceTokenUsage: Schema.optional(OrchestrationV2ProviderTurnTokenUsage),
    targetProviderInstanceId: Schema.NullOr(ProviderInstanceId),
    targetRunId: Schema.NullOr(RunId),
    status: Schema.Literals([
      "pending",
      "resolved_native",
      "resolved_portable",
      "failed",
      "consumed",
      "superseded",
    ]),
    resolution: Schema.NullOr(OrchestrationV2ContextTransferResolution),
    createdBy: OrchestrationV2Actor,
    error: Schema.NullOr(Schema.String),
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
    consumedAt: Schema.NullOr(Schema.DateTimeUtc),
  }))();
export type OrchestrationV2ContextTransfer = typeof OrchestrationV2ContextTransfer.Type;

export const OrchestrationV2SessionCapabilities = /* @__PURE__ */ Schema.Struct({
  supportsMultipleProviderThreadsPerSession: Schema.Boolean,
  supportsModelSwitchInSession: Schema.Boolean,
  supportsProviderSwitchingViaHandoff: Schema.Boolean,
  supportsRuntimeModeSwitchInSession: Schema.Boolean,
  pendingRequestsSurviveRestart: Schema.Boolean,
});
export type OrchestrationV2SessionCapabilities = typeof OrchestrationV2SessionCapabilities.Type;

export const OrchestrationV2ThreadCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    canCreateEmptyThread: Schema.Boolean,
    canReadThreadSnapshot: Schema.Boolean,
    canRollbackThread: Schema.Boolean,
    canForkThread: Schema.Boolean,
    canForkFromTurn: Schema.Boolean,
    // Fork from a completed turn while a later turn in the source is still running.
    canForkWhileSourceRunning: Schema.optional(Schema.Boolean),
    canForkFromSubagentThread: Schema.Boolean,
    exposesNativeThreadId: Schema.Boolean,
  }))();
export type OrchestrationV2ThreadCapabilities = typeof OrchestrationV2ThreadCapabilities.Type;

export const OrchestrationV2TurnCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    supportsNativeGoals: Schema.optional(Schema.Boolean),
    exposesNativeTurnId: Schema.Boolean,
    emitsTurnStarted: Schema.Boolean,
    emitsTurnCompleted: Schema.Boolean,
    supportsInterrupt: Schema.Boolean,
    // Continues an interrupted turn without a new message; absent on sessions recorded before it existed.
    supportsNativeResume: Schema.optional(Schema.Boolean),
    supportsActiveSteering: Schema.Boolean,
    // Some native steering mechanisms cancel pending tools before consuming the message.
    activeSteeringInterruptsTools: Schema.optional(Schema.Boolean),
    // Some take text only, so a steer with attachments restarts the turn instead.
    activeSteeringAcceptsAttachments: Schema.optional(Schema.Boolean),
    // Only where a steer leaves a running automatic compaction intact; otherwise clients queue.
    activeSteeringDuringCompaction: Schema.optional(Schema.Boolean),
    supportsSteeringByInterruptRestart: Schema.Boolean,
    supportsQueuedMessages: Schema.Boolean,
    terminalStatusQuality: Schema.Literals(["strong", "weak", "none"]),
  }))();
export type OrchestrationV2TurnCapabilities = typeof OrchestrationV2TurnCapabilities.Type;

export const OrchestrationV2StreamingCapabilities = /* @__PURE__ */ Schema.Struct({
  streamsAssistantText: Schema.Boolean,
  streamsReasoning: Schema.Boolean,
  streamsToolOutput: Schema.Boolean,
  streamsPlanText: Schema.Boolean,
  emitsMessageCompleted: Schema.Boolean,
});
export type OrchestrationV2StreamingCapabilities = typeof OrchestrationV2StreamingCapabilities.Type;

export const OrchestrationV2ToolCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    exposesToolItemIds: Schema.Boolean,
    emitsToolStarted: Schema.Boolean,
    emitsToolCompleted: Schema.Boolean,
    emitsToolOutput: Schema.Boolean,
    supportsMcpTools: Schema.Boolean,
    supportsDynamicToolCallbacks: Schema.Boolean,
    /** The agent can mark background work it resumes from, so the thread holds as waiting. */
    supportsBackgroundWait: Schema.optional(Schema.Boolean),
  }))();
export type OrchestrationV2ToolCapabilities = typeof OrchestrationV2ToolCapabilities.Type;

export const OrchestrationV2ApprovalCapabilities = /* @__PURE__ */ Schema.Struct({
  supportsCommandApproval: Schema.Boolean,
  supportsFileReadApproval: Schema.Boolean,
  supportsFileChangeApproval: Schema.Boolean,
  supportsApplyPatchApproval: Schema.Boolean,
  approvalsHaveNativeRequestIds: Schema.Boolean,
  approvalCallbacksAreLiveOnly: Schema.Boolean,
  approvalsCanOriginateFromSubagents: Schema.Boolean,
});
export type OrchestrationV2ApprovalCapabilities = typeof OrchestrationV2ApprovalCapabilities.Type;

export const OrchestrationV2PlanningCapabilities = /* @__PURE__ */ Schema.Struct({
  emitsPlanUpdated: Schema.Boolean,
  emitsTodoList: Schema.Boolean,
  emitsProposedPlan: Schema.Boolean,
  supportsStructuredQuestions: Schema.Boolean,
  planDeltasHaveItemIds: Schema.Boolean,
});
export type OrchestrationV2PlanningCapabilities = typeof OrchestrationV2PlanningCapabilities.Type;

export const OrchestrationV2SubagentCapabilities = /* @__PURE__ */ Schema.Struct({
  supportsSubagents: Schema.Boolean,
  exposesSubagentThreadIds: Schema.Boolean,
  emitsSubagentLifecycle: Schema.Boolean,
  canWaitForSubagents: Schema.Boolean,
  canCloseSubagents: Schema.Boolean,
  canForkSubagentThread: Schema.Boolean,
});
export type OrchestrationV2SubagentCapabilities = typeof OrchestrationV2SubagentCapabilities.Type;

export const OrchestrationV2ContextCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    acceptsSystemContext: Schema.Boolean,
    acceptsDeveloperContext: Schema.Boolean,
    acceptsSyntheticUserContext: Schema.Boolean,
    canGenerateSummaries: Schema.Boolean,
    canConsumeHandoffSummaries: Schema.Boolean,
    supportsDeltaHandoff: Schema.Boolean,
    supportsFullThreadHandoff: Schema.Boolean,
    maxRecommendedHandoffChars: Schema.NullOr(PositiveInt),
  }))();
export type OrchestrationV2ContextCapabilities = typeof OrchestrationV2ContextCapabilities.Type;

export const OrchestrationV2CheckpointCapabilities = /* @__PURE__ */ Schema.Struct({
  appCanCheckpointFilesystem: Schema.Boolean,
  supportsNestedCheckpointScopes: Schema.Boolean,
  providerCanRollbackConversation: Schema.Boolean,
  providerRollbackReturnsSnapshot: Schema.Boolean,
  providerCanReadConversationSnapshot: Schema.Boolean,
});
export type OrchestrationV2CheckpointCapabilities =
  typeof OrchestrationV2CheckpointCapabilities.Type;

export const OrchestrationV2RuntimePolicyCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    enforcement: Schema.Literals(["native", "client-boundary"]),
  }))();
export type OrchestrationV2RuntimePolicyCapabilities =
  typeof OrchestrationV2RuntimePolicyCapabilities.Type;

export const OrchestrationV2IdentityCapabilities = /* @__PURE__ */ Schema.Struct({
  nativeThreadIds: OrchestrationV2NativeRefStrength,
  nativeTurnIds: OrchestrationV2NativeRefStrength,
  nativeItemIds: OrchestrationV2NativeRefStrength,
  nativeRequestIds: OrchestrationV2NativeRefStrength,
});
export type OrchestrationV2IdentityCapabilities = typeof OrchestrationV2IdentityCapabilities.Type;

export const OrchestrationV2ProviderCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessions: OrchestrationV2SessionCapabilities,
    threads: OrchestrationV2ThreadCapabilities,
    turns: OrchestrationV2TurnCapabilities,
    streaming: OrchestrationV2StreamingCapabilities,
    tools: OrchestrationV2ToolCapabilities,
    approvals: OrchestrationV2ApprovalCapabilities,
    planning: OrchestrationV2PlanningCapabilities,
    subagents: OrchestrationV2SubagentCapabilities,
    context: OrchestrationV2ContextCapabilities,
    checkpointing: OrchestrationV2CheckpointCapabilities,
    identity: OrchestrationV2IdentityCapabilities,
    // Replay defaults old events to the weaker client-boundary guarantee.
    runtimePolicy: OrchestrationV2RuntimePolicyCapabilities.pipe(
      Schema.withDecodingDefault(Effect.succeed({ enforcement: "client-boundary" as const })),
    ),
  }))();
export type OrchestrationV2ProviderCapabilities = typeof OrchestrationV2ProviderCapabilities.Type;

export const OrchestrationV2LimitRecovery = /* @__PURE__ */ (() =>
  Schema.Struct({
    requestId: Schema.optional(CommandId),
    runId: RunId,
    resetAt: IsoDateTime,
    autoResume: Schema.Boolean,
    snooze: Schema.optional(Schema.Boolean),
  }))();
export type OrchestrationV2LimitRecovery = typeof OrchestrationV2LimitRecovery.Type;

/**
 * `openedAt` is the latest open time for recency sorting.
 * `score` is an open count that halves every two weeks, as of `scoredAt ?? openedAt`.
 * `picks` stores lowercase palette queries, newest first.
 * Times are epoch milliseconds for ranking arithmetic.
 */
export const OrchestrationV2ThreadOpens = /* @__PURE__ */ (() =>
  Schema.Struct({
    openedAt: Schema.Finite,
    scoredAt: Schema.optional(Schema.Finite),
    score: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    picks: Schema.Array(
      Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(32)), at: Schema.Finite }),
    ).check(Schema.isMaxLength(3)),
  }))();
export type OrchestrationV2ThreadOpens = typeof OrchestrationV2ThreadOpens.Type;

// Open stats only rank search results, so a value this build cannot read (an
// older or newer shape) becomes null instead of failing the whole thread.
const LenientThreadOpens = /* @__PURE__ */ (() =>
  Schema.NullOr(OrchestrationV2ThreadOpens).pipe(
    Schema.catchDecoding(() => Effect.succeedSome(null)),
  ))();

const OrchestrationV2LastTitleRegeneration = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...ThreadTitleRegenerationOutcome.fields,
    requestId: CommandId,
    completedAt: Schema.DateTimeUtc,
  }))();

export const WORKSPACE_MISSING_ERROR_CODE = "t3_workspace_missing";

// A group is joined across environments by id. A name alone can collide on unrelated machines.
export const ThreadGroup = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-zA-Z0-9_-]+$/)),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(80), Schema.isPattern(/^[^\p{Cc}]+$/u)),
    icon: Schema.optional(ProjectIconOverride),
  }))();
export type ThreadGroup = typeof ThreadGroup.Type;

const iconKey = (icon: ProjectIconOverride | undefined) =>
  icon === undefined
    ? ""
    : icon.kind === "emoji"
      ? `emoji:${icon.emoji}`
      : `${icon.kind}:${icon.kind === "lucide" ? icon.name : icon.text}:${icon.color}`;

export const sameThreadGroup = (
  a: ThreadGroup | null | undefined,
  b: ThreadGroup | null | undefined,
) => a?.id === b?.id && a?.name === b?.name && iconKey(a?.icon) === iconKey(b?.icon);

export const OrchestrationV2AppThread = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...OrchestrationV2CreationFields,
    id: ThreadId,
    projectId: ProjectId,
    title: TrimmedNonEmptyString,
    providerInstanceId: ProviderInstanceId,
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    branch: Schema.NullOr(GitRefName),
    worktreePath: Schema.NullOr(NonBlankString),
    linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
    pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
    branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
    /** Issues linked to this thread; optional so pre-linking servers still decode. */
    issues: Schema.optional(Schema.Array(ThreadIssueLink)),
    activeProviderThreadId: Schema.NullOr(ProviderThreadId),
    historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
    linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
    /** The thread whose agent launched this one as a thread of its own. Not on shells. */
    launchedFrom: Schema.optional(OrchestrationV2ThreadReference),
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
    handoff: Schema.optional(OrchestrationV2ThreadHandoff),
    /** Local branches from a previous move. The original child threads stay on the source. */
    movedSubagentBranches: Schema.optional(Schema.Array(GitRefName)),
    lineage: OrchestrationV2AppThreadLineage,
    forkedFrom: Schema.NullOr(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
        Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
        Schema.Struct({
          type: Schema.Literal("provider_thread"),
          providerThreadId: ProviderThreadId,
          providerTurnId: Schema.optional(ProviderTurnId),
        }),
      ]),
    ),
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
    archivedAt: Schema.NullOr(Schema.DateTimeUtc),
    settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    settledAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    lastSnoozeWakeAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
    guestShare: Schema.optional(Schema.NullOr(ThreadGuestShare)),
    pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    /** Absent on threads written before tags existed; read as empty. */
    tags: Schema.optional(StoredThreadTags),
    group: Schema.optional(Schema.NullOr(ThreadGroup)),
    /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
    toolOverrides: Schema.optional(ThreadToolOverrides),
    lastVisitedAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    opens: Schema.optional(LenientThreadOpens),
    titleRegeneration: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          requestId: CommandId,
          startedAt: Schema.DateTimeUtc,
        }),
      ),
    ),
    lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationV2LastTitleRegeneration)),
    /** Set by a rename or a naming launch until a generated title replaces it; absent reads false. */
    titleRenamed: Schema.optional(Schema.Boolean),
    rollbackRequestId: Schema.optional(CommandId),
    rollbackFailure: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          requestId: CommandId,
          message: TrimmedNonEmptyString,
        }),
      ),
    ),
    /** Repositories a completed rewind left as they were: none had a snapshot to go back to. */
    rollbackUnrestored: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          requestId: CommandId,
          repositories: Schema.Array(TrimmedNonEmptyString),
        }),
      ),
    ),
    deletedAt: Schema.NullOr(Schema.DateTimeUtc),
  }))();
export type OrchestrationV2AppThread = typeof OrchestrationV2AppThread.Type;

export function applyOrchestrationV2ThreadVisit<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  visit: OrchestrationV2ThreadVisit,
): Thread {
  return {
    ...thread,
    lastVisitedAt: visit.lastVisitedAt,
    ...(visit.opens === undefined ? {} : { opens: visit.opens }),
  };
}

/** Provider-native children cannot receive messages; T3 delegate_task children can. */
export function isProviderNativeSubagentThread(thread: {
  readonly lineage: Pick<OrchestrationV2AppThreadLineage, "relationshipToParent">;
  readonly creationSource: OrchestrationV2AppThread["creationSource"];
}): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

export const IDLE_COMPACTION_TEXT = "/compact";

/**
 * Clients send Stop without a reason; server callers acting for an agent always set one, so a
 * missing reason means a person stopped the run. Clients show these defaults translated.
 */
export const RUN_STOPPED_BY_USER_REASON = "Stopped by user";
export const RUN_STOPPED_BY_PROVIDER_REASON = "Stopped by the provider";

export interface CompactionMessageFields {
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined;
}

/** A prompt that only asks the provider to compact, so its turn is the compaction itself. */
export function isCompactionCommandMessage(message: CompactionMessageFields): boolean {
  return (
    message.role === "user" &&
    message.text.trim().toLowerCase() === IDLE_COMPACTION_TEXT &&
    (message.attachments?.length ?? 0) === 0
  );
}

export type OrchestrationV2GoalCommand =
  | { readonly type: "show" }
  | { readonly type: "clear" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "set"; readonly objective: string };

export const OrchestrationV2RunStatus = /* @__PURE__ */ Schema.Literals([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
export type OrchestrationV2RunStatus = typeof OrchestrationV2RunStatus.Type;

export const OrchestrationV2DelegatedCompletionTaskDeliveryState = /* @__PURE__ */ Schema.Literals([
  "pending",
  "claimed",
  "acknowledged",
  "delivered",
  "disposed",
]);
export type OrchestrationV2DelegatedCompletionTaskDeliveryState =
  typeof OrchestrationV2DelegatedCompletionTaskDeliveryState.Type;

export const OrchestrationV2DelegatedCompletionTaskDelivery = /* @__PURE__ */ (() =>
  Schema.Struct({
    state: OrchestrationV2DelegatedCompletionTaskDeliveryState,
    observedByRunId: Schema.NullOr(RunId),
    /** Another task is delivering this answer. This task can take over if that wake is cancelled. */
    sharedRemoteResult: Schema.optional(Schema.Literal(true)),
  }))();
export type OrchestrationV2DelegatedCompletionTaskDelivery =
  typeof OrchestrationV2DelegatedCompletionTaskDelivery.Type;

export const OrchestrationV2DelegatedCompletionDelivery = /* @__PURE__ */ (() =>
  Schema.Struct({
    generation: PositiveInt,
    messageId: MessageId,
    taskIds: Schema.Array(NodeId),
  }))();
export type OrchestrationV2DelegatedCompletionDelivery =
  typeof OrchestrationV2DelegatedCompletionDelivery.Type;

export const OrchestrationV2DelegatedCompletionCohort = /* @__PURE__ */ (() =>
  Schema.Struct({
    disposition: Schema.Literals(["open", "stopped", "disposed"]),
    /** Reopened for a follow-up after a Stop; the tasks that Stop interrupted still need the Stop note. */
    reopenedAfterStop: Schema.optionalKey(Schema.Literal(true)),
    nextGeneration: PositiveInt,
    delivery: Schema.NullOr(OrchestrationV2DelegatedCompletionDelivery),
  }))();
export type OrchestrationV2DelegatedCompletionCohort =
  typeof OrchestrationV2DelegatedCompletionCohort.Type;

export const OrchestrationV2RestartCancelledBackgroundWork = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literals(["subagent", "shell", "monitor", "task"]),
    label: TrimmedNonEmptyString,
    id: Schema.optional(TrimmedNonEmptyString),
    /** The agent was waiting on this work, so its restart note wakes the agent even for a shell. */
    awaited: Schema.optional(Schema.Literal(true)),
    /** The run that started this work, which can be earlier than the run this note is recorded on. */
    runId: Schema.optional(RunId),
  }))();
export type OrchestrationV2RestartCancelledBackgroundWork =
  typeof OrchestrationV2RestartCancelledBackgroundWork.Type;

export const WorktreeLaunchStrategy = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: GitRefName,
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
    repositories: Schema.optional(
      Schema.Array(Schema.Struct({ path: TrimmedNonEmptyString }))
        .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
        .annotate({
          description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
        }),
    ),
    /** `repositories` were picked for an agent that could not name them: a discovered one that fails is skipped. */
    discoveredOptional: Schema.optional(Schema.Boolean),
  }))();

export const ExistingWorkspaceLaunchStrategies = /* @__PURE__ */ (() =>
  [
    Schema.Struct({
      type: Schema.Literal("root"),
      branch: Schema.optional(GitRefName),
    }),
    Schema.Struct({
      type: Schema.Literal("existing_worktree"),
      worktreePath: TrimmedNonEmptyString,
      branch: Schema.optional(GitRefName),
    }),
  ] as const)();
export const OrchestrationV2ThreadLaunchWorkspaceStrategy = /* @__PURE__ */ (() =>
  Schema.Union([...ExistingWorkspaceLaunchStrategies, WorktreeLaunchStrategy]))();
export type OrchestrationV2ThreadLaunchWorkspaceStrategy =
  typeof OrchestrationV2ThreadLaunchWorkspaceStrategy.Type;

export const ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE = "workspace_preparation_failed";

/** What a run returned as data: a value the server accepted against the run's `outputSchema`. */
export const OrchestrationV2RunOutput = /* @__PURE__ */ Schema.Struct({
  value: Schema.Json,
  // A string, not a DateTime: the run's JSON form only converts its own top-level dates.
  submittedAt: IsoDateTime,
});
export type OrchestrationV2RunOutput = typeof OrchestrationV2RunOutput.Type;

export const OrchestrationV2Run = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: RunId,
    threadId: ThreadId,
    ordinal: PositiveInt,
    providerInstanceId: ProviderInstanceId,
    modelSelection: ModelSelection,
    providerThreadId: Schema.NullOr(ProviderThreadId),
    userMessageId: MessageId,
    rootNodeId: Schema.NullOr(NodeId),
    activeAttemptId: Schema.NullOr(RunAttemptId),
    status: OrchestrationV2RunStatus,
    queuePosition: Schema.optional(Schema.NullOr(PositiveInt)),
    queueHeld: Schema.optional(Schema.Boolean),
    /** The sender asked for a separate turn; it holds back later auto sends only once it has waited a while. */
    explicitQueue: Schema.optional(Schema.Literal(true)),
    steerWhenReadyRunId: Schema.optional(RunId),
    requestedAt: Schema.DateTimeUtc,
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
    checkpointId: Schema.NullOr(CheckpointId),
    contextHandoffId: Schema.NullOr(ContextHandoffId),
    restartContinuationOfRunId: Schema.optional(RunId),
    manualContinuationOfRunId: Schema.optional(RunId),
    usageLimitContinuationOfRunId: Schema.optional(RunId),
    delegatedTaskId: Schema.optional(NodeId),
    workStartedAt: Schema.optional(Schema.DateTimeUtc),
    restartCancelledBackgroundWork: Schema.optional(
      Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
    ),
    sourcePlanRef: Schema.optional(
      Schema.Struct({
        threadId: ThreadId,
        planId: PlanId,
      }),
    ),
    delegatedCompletion: Schema.optional(OrchestrationV2DelegatedCompletionCohort),
    workspacePreparation: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    /** Starts a new provider conversation; earlier runs stay visible but never reach the provider. */
    freshContext: Schema.optional(Schema.Boolean),
    /** The JSON Schema of the result this run was asked to return as data. */
    outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    /**
     * Its own field, written by its own event: lifecycle writers hold a copy of the run from when
     * the turn started, and their updates must not put an unanswered run back.
     */
    output: Schema.optional(OrchestrationV2RunOutput),
  }))();
export type OrchestrationV2Run = typeof OrchestrationV2Run.Type;

export function orchestrationV2RunWorkStartedAt(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationV2Run["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

export const OrchestrationV2RunAttempt = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: RunAttemptId,
    // Provider-thread rows can be reused after recovery; retain the native input destination.
    nativeThreadId: Schema.optional(Schema.String),
    runId: RunId,
    attemptOrdinal: PositiveInt,
    rootNodeId: NodeId,
    providerInstanceId: ProviderInstanceId,
    providerThreadId: ProviderThreadId,
    providerTurnId: Schema.NullOr(ProviderTurnId),
    reason: Schema.Literals(["initial", "steering_restart", "retry", "provider_recovery"]),
    status: Schema.Literals([
      "pending",
      "running",
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "superseded",
    ]),
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
    /** The thread's modes when this attempt's turn started. A later change reaches only the next turn. */
    startedModes: Schema.optional(
      Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
    ),
  }))();
export type OrchestrationV2RunAttempt = typeof OrchestrationV2RunAttempt.Type;

export const OrchestrationV2ExecutionNode = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: NodeId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    parentNodeId: Schema.NullOr(NodeId),
    rootNodeId: NodeId,
    kind: Schema.Literals([
      "root_turn",
      "assistant_message",
      "reasoning",
      "plan",
      "todo_list",
      "tool_call",
      "approval_request",
      "user_input_request",
      "subagent",
      "hook",
      "system",
    ]),
    status: Schema.Literals([
      "idle",
      "pending",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "rolled_back",
    ]),
    countsForRun: Schema.Boolean,
    providerThreadId: Schema.NullOr(ProviderThreadId),
    providerTurnId: Schema.NullOr(ProviderTurnId),
    nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
    runtimeRequestId: Schema.NullOr(RuntimeRequestId),
    checkpointScopeId: Schema.NullOr(CheckpointScopeId),
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
  }))();
export type OrchestrationV2ExecutionNode = typeof OrchestrationV2ExecutionNode.Type;

/** Append-only: phases discovered at runtime join when they start. */
export const OrchestrationV2WorkflowPhase = /* @__PURE__ */ Schema.Struct({
  index: NonNegativeInt,
  title: TrimmedNonEmptyString,
});
export type OrchestrationV2WorkflowPhase = typeof OrchestrationV2WorkflowPhase.Type;

/** Nested timestamps use epoch milliseconds; only top-level DateTimeUtc fields are remapped for JSON. */
export const OrchestrationV2WorkflowAgent = /* @__PURE__ */ (() =>
  Schema.Struct({
    index: NonNegativeInt,
    label: TrimmedNonEmptyString,
    agentId: Schema.optional(TrimmedNonEmptyString),
    childThreadId: Schema.optional(ThreadId),
    state: Schema.Literals(["queued", "running", "completed", "failed"]),
    /** With `failed`: the run's stop ended this member. A flag, not a state, so clients that predate it still decode the member. */
    stopped: Schema.optional(Schema.Boolean),
    /** A resumed run reused the answer this member recorded in an earlier run; it did not run again. */
    cached: Schema.optional(Schema.Boolean),
    phaseIndex: Schema.optional(NonNegativeInt),
    phaseTitle: Schema.optional(TrimmedNonEmptyString),
    model: Schema.optional(TrimmedNonEmptyString),
    effort: Schema.optional(TrimmedNonEmptyString),
    speed: Schema.optional(TrimmedNonEmptyString),
    attempt: Schema.optional(NonNegativeInt),
    totalTokens: Schema.optional(NonNegativeInt),
    toolCalls: Schema.optional(NonNegativeInt),
    durationMs: Schema.optional(NonNegativeInt),
    queuedAt: Schema.optional(NonNegativeInt),
    startedAt: Schema.optional(NonNegativeInt),
    completedAt: Schema.optional(NonNegativeInt),
    prompt: Schema.optional(Schema.NonEmptyString),
    result: Schema.optional(Schema.NonEmptyString),
  }))();
export type OrchestrationV2WorkflowAgent = typeof OrchestrationV2WorkflowAgent.Type;

export const OrchestrationV2WorkflowRunHandles = /* @__PURE__ */ (() =>
  Schema.Struct({
    runId: Schema.optional(TrimmedNonEmptyString),
    transcriptDir: Schema.optional(TrimmedNonEmptyString),
    scriptPath: Schema.optional(TrimmedNonEmptyString),
  }))();
export type OrchestrationV2WorkflowRunHandles = typeof OrchestrationV2WorkflowRunHandles.Type;

export const OrchestrationV2SubagentWorkflow = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: Schema.optional(TrimmedNonEmptyString),
    runHandles: Schema.optional(OrchestrationV2WorkflowRunHandles),
    phases: Schema.Array(OrchestrationV2WorkflowPhase),
    agents: Schema.Array(OrchestrationV2WorkflowAgent),
    totalTokens: Schema.optional(NonNegativeInt),
    toolCalls: Schema.optional(NonNegativeInt),
    durationMs: Schema.optional(NonNegativeInt),
  }))();
export type OrchestrationV2SubagentWorkflow = typeof OrchestrationV2SubagentWorkflow.Type;

/**
 * Wire-only, for clients that opted in with `acceptDedupedBodies` or `dedupeBodies=1`: the field
 * was blanked because an earlier record on the same response or stream holds the same value.
 * Restore with `@t3tools/shared/orchestrationV2DedupedBodies`; never store or forward a marked
 * value. Clients restore only these fields, so blanking another field needs a new opt-in.
 */
const DedupedBodyMarker = /* @__PURE__ */ (() => Schema.optionalKey(Schema.Literal(true)))();

/**
 * Where an app-owned task runs when it runs in a linked environment instead
 * of in a child thread here: that environment and the ordinary thread it runs
 * as there. Such a task has no `childThreadId`.
 */
export const OrchestrationV2RemoteTaskChild = /* @__PURE__ */ (() =>
  Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    label: Schema.String,
    /** The title it launched with there; absent on tasks recorded before it was kept. */
    title: Schema.optional(Schema.String),
    /** The run there that carries the task; absent on tasks recorded before it was kept. */
    runId: Schema.optional(RunId),
    /**
     * Nothing is left to stop there: a stop reached it, was refused for good, or the thread
     * or link is gone. A run ending there by itself sets it too, unless the task here was
     * cancelled or stopped and still owes a stop, which its follower keeps sending across
     * restarts. `false`: a Stop here owes one to a task that already had its result.
     */
    stoppedThere: Schema.optional(Schema.Boolean),
    /**
     * Stops asked for here once the task had its result. The count names the
     * one owed, so each reaches the thread there once however often it is sent.
     */
    stopCount: Schema.optional(NonNegativeInt),
  }))();
export type OrchestrationV2RemoteTaskChild = typeof OrchestrationV2RemoteTaskChild.Type;

export const OrchestrationV2Subagent = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: NodeId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    parentNodeId: NodeId,
    origin: Schema.Literals(["provider_native", "app_owned"]),
    createdBy: OrchestrationV2Actor,
    driver: ProviderDriverKind,
    providerInstanceId: ProviderInstanceId,
    providerThreadId: Schema.NullOr(ProviderThreadId),
    childThreadId: Schema.NullOr(ThreadId),
    remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
    /** The remote run that answered this task, even if other sends joined that run. */
    remoteResultRunId: Schema.optional(RunId),
    nativeTaskRef: Schema.NullOr(OrchestrationV2ProviderRef),
    prompt: Schema.String,
    title: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
    modelSelection: Schema.optional(ModelSelection),
    executedModel: Schema.optional(Schema.String),
    completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
    completionDelivery: Schema.optional(OrchestrationV2DelegatedCompletionTaskDelivery),
    // The run whose unfinished task was cancelled, committed with its Stop.
    cancelledRunId: Schema.optional(RunId),
    status: Schema.Literals([
      "idle",
      "pending",
      "running",
      "waiting",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ]),
    /**
     * An `idle` provider-native child that is still alive and waits to be woken, such as an
     * Antigravity swarm worker on `swarm_wait`. It stays `idle` so it holds neither its run nor its
     * thread open; clients show it as waiting.
     */
    parked: Schema.optional(Schema.Literal(true)),
    progress: Schema.optional(Schema.String),
    workflow: Schema.optional(OrchestrationV2SubagentWorkflow),
    result: Schema.NullOr(Schema.String),
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
    updatedAt: Schema.DateTimeUtc,
    /** Omitted or preview-compacted on the wire by body deduplication or `compactItemBodies` (non-failed settled records); a matching `subagent` turn item can fetch full detail via `getTurnItem`. */
    promptOmitted: DedupedBodyMarker,
    resultOmitted: DedupedBodyMarker,
  }))();
export type OrchestrationV2Subagent = typeof OrchestrationV2Subagent.Type;

/** The status to show for a subagent: a parked child reads as waiting, not as finished. */
export function orchestrationV2SubagentDisplayStatus(
  subagent: Pick<OrchestrationV2Subagent, "status" | "parked">,
): OrchestrationV2Subagent["status"] {
  return subagent.status === "idle" && subagent.parked === true ? "waiting" : subagent.status;
}

export function isOrchestrationV2WorkActive(
  status: OrchestrationV2ExecutionNode["status"],
): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export const OrchestrationV2CheckpointScope = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: CheckpointScopeId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    nodeId: NodeId,
    parentScopeId: Schema.NullOr(CheckpointScopeId),
    providerThreadId: Schema.NullOr(ProviderThreadId),
    kind: Schema.Literals(["root_run", "subagent", "tool", "provider_thread", "manual"]),
    ordinalWithinParent: NonNegativeInt,
    advancesAppRunCount: Schema.Boolean,
    cwd: NonBlankString,
    /** Repository scopes: the folder's display name. */
    label: Schema.optionalKey(TrimmedNonEmptyString),
    /**
     * Set on a repository scope: one tracked Git folder the thread reaches, a child of the root
     * scope, holding the tracked path (it stays the same when `cwd` moves). Such a scope uses kind
     * `manual`, because clients already released reject a kind they do not know.
     */
    repositoryPath: Schema.optionalKey(NonBlankString),
    createdAt: Schema.DateTimeUtc,
  }))();
export type OrchestrationV2CheckpointScope = typeof OrchestrationV2CheckpointScope.Type;

export const OrchestrationV2ProviderSession = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ProviderSessionId,
    driver: ProviderDriverKind,
    providerInstanceId: ProviderInstanceId,
    status: Schema.Literals(["starting", "ready", "running", "waiting", "stopped", "error"]),
    cwd: TrimmedNonEmptyString,
    model: Schema.NullOr(TrimmedNonEmptyString),
    capabilities: OrchestrationV2ProviderCapabilities,
    extensionStatuses: Schema.optional(
      Schema.Array(
        Schema.Struct({
          key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
          text: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
        }),
      ).check(Schema.isMaxLength(32)),
    ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    /**
     * The slow step a provider is in while it starts a turn, such as `plugins`. A string, because
     * clients already released reject a literal they do not know; they show the ones they do.
     */
    startupPhase: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    /** Set by a session that serves several threads: the one thread whose start the phase describes. */
    startupPhaseThreadId: Schema.optionalKey(ThreadId),
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
    lastError: Schema.NullOr(Schema.String),
  }))();
export type OrchestrationV2ProviderSession = typeof OrchestrationV2ProviderSession.Type;

function encodedKind(member: Schema.Top): string {
  const encoded = SchemaAST.toEncoded(member.ast);
  const kind = SchemaAST.isObjects(encoded)
    ? encoded.propertySignatures.find((property) => property.name === "kind")?.type
    : undefined;
  if (kind !== undefined && SchemaAST.isLiteral(kind) && typeof kind.literal === "string") {
    return kind.literal;
  }
  throw new Error("Each member of a kind union needs a literal string `kind`.");
}

function kindUnionWithFallback<
  const Members extends ReadonlyArray<Schema.Top & { readonly Encoded: { readonly kind: string } }>,
  Unknown extends Schema.Top,
>(
  members: Members,
  unknown: (kind: Schema.optional<Schema.String>) => Unknown,
  fallback: (value: Unknown["Type"]) => Schema.Union<Members>["Encoded"],
) {
  const knownKinds: ReadonlySet<string> = new Set(members.map(encodedKind));
  const unknownKind = unknown(
    Schema.optional(
      Schema.String.check(
        Schema.makeFilter(
          (kind: string) => !knownKinds.has(kind) || "A known kind must decode in full.",
        ),
      ),
    ),
  ).pipe(
    Schema.decodeTo(Schema.Union(members), {
      decode: SchemaGetter.transform(fallback),
      encode: SchemaGetter.forbidden(() => "Unknown kinds are decode-only."),
    }),
  );
  return Schema.Union([...members, unknownKind]);
}

const PendingBackgroundTaskFields = /* @__PURE__ */ (() => ({
  command: Schema.optional(Schema.String),
  itemId: Schema.optional(TurnItemId),
  sourceThreadId: Schema.optional(ThreadId),
  taskId: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  /** The subagent task that started this work and waits on it. */
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  /** Native id of the turn item that started this work, when it is not `taskId`. */
  nativeItemId: Schema.optional(TrimmedNonEmptyString),
  /** The run that was executing when the work first appeared, stamped by the projection. */
  runId: Schema.optional(RunId),
  /**
   * The agent declared it resumes when this work ends, so the thread holds like it does for a
   * subagent. Only the agent knows whether a command is a wait or a dev server it left running.
   */
  awaited: Schema.optional(Schema.Literal(true)),
  /**
   * Awaited work that ends only after a person acts outside the thread, such as opening a
   * sign-in link. The thread asks for input instead of showing Working; the wake stays automatic.
   */
  needsUserAction: Schema.optional(Schema.Literal(true)),
  /** When `needsUserAction` was last turned on, stamped by the projection. */
  needsUserActionAt: Schema.optional(IsoDateTime),
}))();

export const OrchestrationV2PendingBackgroundTask = /* @__PURE__ */ (() =>
  kindUnionWithFallback(
    [
      Schema.Struct({
        ...PendingBackgroundTaskFields,
        kind: Schema.Literal("subagent"),
        /** The owning provider thread's instance, populated in derived pending work. */
        providerInstanceId: Schema.optional(ProviderInstanceId),
        childThreadId: Schema.optional(ThreadId),
      }),
      Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("command") }),
      Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("monitor") }),
      Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("background_task") }),
    ],
    (kind) => Schema.Struct({ ...PendingBackgroundTaskFields, kind }),
    ({ taskId, runId, description, parentTaskId }) => ({
      taskId,
      ...(runId === undefined ? {} : { runId }),
      ...(description === undefined ? {} : { description }),
      ...(parentTaskId === undefined ? {} : { parentTaskId }),
      kind: "background_task",
    }),
  ))();
export type OrchestrationV2PendingBackgroundTask = typeof OrchestrationV2PendingBackgroundTask.Type;

export const OrchestrationV2ProviderThreadNativeMetadata = /* @__PURE__ */ (() =>
  Schema.Struct({
    cursorStoreCwd: Schema.optional(TrimmedNonEmptyString),
    modelSelection: Schema.optional(ModelSelection),
    title: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    updatedAt: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    itemIdentityVersion: Schema.optional(Schema.Literal(2)),
    forkHeadMessageId: Schema.optional(TrimmedNonEmptyString),
    claudeAttachmentBudget: Schema.optional(
      Schema.Struct({ bytesUsed: NonNegativeInt, pagesUsed: NonNegativeInt }),
    ),
    /** MCP app notes already in the Claude session's history: note key to a digest of its text. */
    claudeDeliveredAppContext: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }))();
export type OrchestrationV2ProviderThreadNativeMetadata =
  typeof OrchestrationV2ProviderThreadNativeMetadata.Type;

export const OrchestrationV2ProviderGoalStatus = /* @__PURE__ */ Schema.Literals([
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
]);
export type OrchestrationV2ProviderGoalStatus = typeof OrchestrationV2ProviderGoalStatus.Type;

export const OrchestrationV2ProviderGoal = /* @__PURE__ */ (() =>
  Schema.Struct({
    objective: TrimmedNonEmptyString,
    status: OrchestrationV2ProviderGoalStatus,
    resumeOnWake: Schema.optional(Schema.Literal(true)),
    tokensUsed: Schema.optional(NonNegativeInt),
    tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
    timeUsedSeconds: Schema.optional(NonNegativeInt),
    checks: Schema.optional(NonNegativeInt),
    lastCheck: Schema.optional(Schema.String),
  }))();
export type OrchestrationV2ProviderGoal = typeof OrchestrationV2ProviderGoal.Type;

export const OrchestrationV2ProviderThread = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ProviderThreadId,
    driver: ProviderDriverKind,
    providerInstanceId: ProviderInstanceId,
    providerSessionId: Schema.NullOr(ProviderSessionId),
    appThreadId: Schema.NullOr(ThreadId),
    ownerNodeId: Schema.NullOr(NodeId),
    nativeThreadRef: Schema.NullOr(OrchestrationV2ProviderRef),
    nativeConversationHeadRef: Schema.NullOr(OrchestrationV2ProviderRef),
    status: Schema.Literals(["not_loaded", "idle", "active", "archived", "closed", "error"]),
    firstRunOrdinal: Schema.NullOr(PositiveInt),
    lastRunOrdinal: Schema.NullOr(PositiveInt),
    handoffIds: Schema.Array(ContextHandoffId),
    forkedFrom: Schema.NullOr(
      Schema.Struct({
        providerThreadId: ProviderThreadId,
        providerTurnId: Schema.optional(ProviderTurnId),
        checkpointId: Schema.optional(CheckpointId),
      }),
    ),
    pendingBackgroundTasks: Schema.optional(
      Schema.Array(OrchestrationV2PendingBackgroundTask),
    ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    contextUsage: Schema.optional(Schema.NullOr(ThreadTokenUsageSnapshot)).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    nativeMetadata: Schema.optional(
      Schema.NullOr(OrchestrationV2ProviderThreadNativeMetadata),
    ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
    goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
  }))();
export type OrchestrationV2ProviderThread = typeof OrchestrationV2ProviderThread.Type;

export const OrchestrationV2HistoricalMessage = /* @__PURE__ */ (() =>
  Schema.Struct({
    role: Schema.Literals(["user", "assistant"]),
    text: Schema.String,
    runStatus: Schema.optional(Schema.String),
    usageLimitResume: Schema.optional(Schema.Boolean),
    /** Set when the text is a compaction command: false when it was sent with attachments. */
    compactionCommand: Schema.optional(Schema.Boolean),
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    itemId: TurnItemId,
    providerThreadId: Schema.NullOr(ProviderThreadId),
    status: Schema.String,
    kind: Schema.String,
  }))();
export type OrchestrationV2HistoricalMessage = typeof OrchestrationV2HistoricalMessage.Type;

export const OrchestrationV2ContextHandoff = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ContextHandoffId,
    transferId: Schema.optional(Schema.NullOr(ContextTransferId)),
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    coveredRunOrdinals: Schema.Struct({
      from: PositiveInt,
      to: PositiveInt,
    }),
    strategy: Schema.Literals([
      "delta_since_target_last_seen",
      "fork_delta_summary",
      "full_thread_summary",
      "checkpoint_summary",
      "manual_context",
    ]),
    status: Schema.Literals(["pending", "ready", "failed", "superseded"]),
    summaryMessageId: Schema.NullOr(MessageId),
    summaryText: Schema.String,
    history: Schema.optional(
      Schema.Struct({
        messages: Schema.Array(OrchestrationV2HistoricalMessage),
        coverage: Schema.String,
        omittedItems: NonNegativeInt,
        omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
        /**
         * Tool items too old to fit, counted in `omittedItems` but not listed by ID: every item of
         * the run through this ordinal is covered. A restarted run can gain later ones.
         */
        omittedRuns: Schema.optional(
          Schema.Array(Schema.Struct({ runId: RunId, throughOrdinal: Schema.Number })),
        ),
      }),
    ),
    delivery: Schema.optional(
      Schema.Struct({
        nativeThreadId: Schema.String,
        status: Schema.Literals(["pending", "injected", "inline"]),
        runId: Schema.optional(RunId),
        itemIds: Schema.Array(TurnItemId),
        /** Items delivery dropped on top of `history.omittedItemIds`; older records repeat those here. */
        omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
      }),
    ),
    /** Set only on stored events: `summaryText` and `history` are left out and the projection keeps its own. */
    bodyOmitted: Schema.optional(Schema.Literal(true)),
    detailInTurnItem: Schema.optional(Schema.Literal(true)),
    createdByProviderInstanceId: Schema.NullOr(ProviderInstanceId),
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
  }))();
export type OrchestrationV2ContextHandoff = typeof OrchestrationV2ContextHandoff.Type;

export const OrchestrationV2ProviderTurn = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ProviderTurnId,
    providerThreadId: ProviderThreadId,
    nodeId: NodeId,
    runAttemptId: Schema.NullOr(RunAttemptId),
    nativeTurnRef: Schema.NullOr(OrchestrationV2ProviderRef),
    /** The native session that held this turn, when a provider can move a thread between sessions. */
    nativeThreadRef: Schema.optional(OrchestrationV2ProviderRef),
    ordinal: PositiveInt,
    status: Schema.Literals([
      "pending",
      "running",
      "completed",
      "interrupted",
      "failed",
      "cancelled",
    ]),
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
    tokenUsage: Schema.optional(OrchestrationV2ProviderTurnTokenUsage),
    turnTokenUsage: Schema.optional(TurnTokenUsage),
    /** The model the provider reported running this turn's root agent, which can differ from the requested one. */
    model: Schema.optional(TrimmedNonEmptyString),
    /** True when the provider dropped this turn's request before persisting it to native history. */
    promptDropped: Schema.optional(Schema.Literal(true)),
  }))();
export type OrchestrationV2ProviderTurn = typeof OrchestrationV2ProviderTurn.Type;

export function isDeliveredProviderTurn(
  turn: Pick<OrchestrationV2ProviderTurn, "promptDropped">,
): boolean {
  return turn.promptDropped !== true;
}

/** Codex goals can span multiple native turns within one attempt. */
export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal">,
>(
  providerTurns: ReadonlyArray<Turn>,
  attemptId: RunAttemptId | null | undefined,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turn of providerTurns) {
    if (attemptId == null || turn.runAttemptId !== attemptId) continue;
    if (latest === undefined || turn.ordinal > latest.ordinal) latest = turn;
  }
  return latest;
}

/** A queued provider thread reserves a seat for the next run; it does not own the thread yet. */
export function isQueuedProviderThreadPlaceholder(
  providerThread: Pick<
    OrchestrationV2ProviderThread,
    "status" | "firstRunOrdinal" | "nativeThreadRef" | "providerSessionId"
  >,
): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

export const OrchestrationV2RuntimeRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: RuntimeRequestId,
    nodeId: NodeId,
    providerTurnId: Schema.NullOr(ProviderTurnId),
    nativeRequestRef: Schema.NullOr(OrchestrationV2ProviderRef),
    kind: Schema.Union([
      ProviderRequestKind,
      Schema.Literals(["dynamic_tool_call", "user_input", "auth_refresh"]),
    ]),
    status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
    responseCapability: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("live"),
        providerSessionId: ProviderSessionId,
        supportsFeedback: Schema.optional(Schema.Boolean),
      }),
      Schema.Struct({ type: Schema.Literal("message") }),
      Schema.Struct({ type: Schema.Literal("not_resumable"), reason: Schema.String }),
    ]),
    createdAt: Schema.DateTimeUtc,
    resolvedAt: Schema.NullOr(Schema.DateTimeUtc),
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }))();
export type OrchestrationV2RuntimeRequest = typeof OrchestrationV2RuntimeRequest.Type;

const SubagentNotificationSource = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("subagent"),
    childThreadId: Schema.optional(ThreadId),
  }))();
const CommandNotificationSource = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("command"),
    commandCount: Schema.optional(PositiveInt),
  }))();
const OrchestrationV2NotificationOutcome = /* @__PURE__ */ Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "updated",
  "unknown",
]);
/** One pull request's part of a wake, which stands alone once the others are outdated. */
export const PullRequestWakeSection = /* @__PURE__ */ Schema.Struct({
  text: Schema.String,
  outcome: OrchestrationV2NotificationOutcome,
  summary: TrimmedNonEmptyString,
});
const MonitorPullRequestStamp = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...ThreadPullRequestKey.fields,
    watchStartedAt: IsoDateTime,
    /** Null when the wake is not about one head, so a newer push does not outdate it. */
    headSha: Schema.NullOr(TrimmedNonEmptyString),
    watchEnded: Schema.optional(Schema.Boolean),
    /** Set on a wake covering several pull requests. */
    section: Schema.optional(PullRequestWakeSection),
  }))();

/** Encode legacy background_command/background_task shapes first so older clients accept command/subagent sources. */
export const OrchestrationV2NotificationSource = /* @__PURE__ */ (() =>
  kindUnionWithFallback(
    [
      Schema.Struct({
        kind: Schema.Literal("delegated_task"),
        taskIds: Schema.Array(NodeId),
        childThreadId: Schema.optional(ThreadId),
      }),
      Schema.Struct({
        kind: Schema.Literal("background_task"),
        work: Schema.Literal("subagent"),
        childThreadId: Schema.optional(ThreadId),
      }).pipe(
        Schema.decodeTo(Schema.toType(SubagentNotificationSource), {
          decode: SchemaGetter.transform(({ childThreadId }) =>
            childThreadId === undefined
              ? { kind: "subagent" as const }
              : { kind: "subagent" as const, childThreadId },
          ),
          encode: SchemaGetter.transform(({ childThreadId }) => ({
            kind: "background_task" as const,
            work: "subagent" as const,
            ...(childThreadId === undefined ? {} : { childThreadId }),
          })),
        }),
      ),
      Schema.Struct({
        ...CommandNotificationSource.fields,
        kind: Schema.Literal("background_command").transform("command"),
      }),
      SubagentNotificationSource,
      CommandNotificationSource,
      Schema.Struct({
        kind: Schema.Literal("monitor"),
        pullRequest: Schema.optional(MonitorPullRequestStamp),
        /** Only for an approval-only notice. Keep the bounded list so later scans can extend it while queued. */
        approvalBatch: Schema.optional(
          Schema.Struct({
            total: PositiveInt,
            lines: Schema.Array(Schema.String),
          }),
        ),
        /** The other pull requests one wake covers; outdated ones leave it before it starts. */
        otherPullRequests: Schema.optional(Schema.Array(MonitorPullRequestStamp)),
      }),
      Schema.Struct({ kind: Schema.Literal("background_task") }),
      Schema.Struct({
        kind: Schema.Literal("system"),
        launchedThreadId: Schema.optional(ThreadId),
      }),
    ],
    (kind) => Schema.Struct({ kind }),
    () => ({ kind: "background_task" }),
  ))();
export type OrchestrationV2NotificationSource = typeof OrchestrationV2NotificationSource.Type;

export const OrchestrationV2Notification = /* @__PURE__ */ (() =>
  Schema.Struct({
    source: OrchestrationV2NotificationSource,
    sourceRunId: Schema.optional(RunId),
    outcome: OrchestrationV2NotificationOutcome,
    summary: TrimmedNonEmptyString,
    detail: Schema.optional(Schema.String),
    /** The threads it is about, when `source` does not name one child thread here. */
    threads: Schema.optional(Schema.Array(OrchestrationV2ThreadReference)),
  }))();
export type OrchestrationV2Notification = typeof OrchestrationV2Notification.Type;

/** Why T3 Code compacted a thread on its own, on the `/compact` it sent. */
export const OrchestrationV2IdleCompaction = /* @__PURE__ */ Schema.Literals([
  "beforeCacheExpires",
  "onReturn",
]);
export type OrchestrationV2IdleCompaction = typeof OrchestrationV2IdleCompaction.Type;

/**
 * The pixel sizes of local images an assistant message embeds, keyed by the normalized markdown
 * destination, read once the message finished. Clients size image placeholders from them before
 * each file's asset URL arrives, so the timeline does not jump as images resolve.
 */
export const OrchestrationV2MessageMediaSizes = /* @__PURE__ */ Schema.Record(
  Schema.String,
  AssetImageDimensions,
);
export type OrchestrationV2MessageMediaSizes = typeof OrchestrationV2MessageMediaSizes.Type;

export const OrchestrationV2ConversationMessage = /* @__PURE__ */ (() =>
  Schema.Struct({
    notification: Schema.optional(OrchestrationV2Notification),
    ...OrchestrationV2CreationFields,
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    /** A message that named no model; it runs on the thread's selection at start. */
    followsThreadSelection: Schema.optional(Schema.Literal(true)),
    senderThreadId: Schema.optional(ThreadId),
    linkedSender: Schema.optional(OrchestrationV2LinkedSender),
    idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
    /**
     * The message is the script a provider-native workflow run executes, not prose. Clients show
     * the workflow's opening instead and keep the script behind a disclosure.
     */
    workflowScript: Schema.optional(Schema.Boolean),
    id: MessageId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    nodeId: Schema.NullOr(NodeId),
    role: Schema.Literals(["user", "assistant", "system"]),
    text: Schema.String,
    context: Schema.optional(OrchestrationMessageContext),
    attachments: Schema.Array(ChatAttachment),
    mediaSizes: Schema.optional(OrchestrationV2MessageMediaSizes),
    streaming: Schema.Boolean,
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
    delegatedCompletion: Schema.optional(
      Schema.Struct({
        parentRunId: RunId,
        generation: PositiveInt,
        taskIds: Schema.Array(NodeId),
      }),
    ),
    /** The fresh scheduled session whose question this message answers, which it continues. */
    askingProviderThreadId: Schema.optional(ProviderThreadId),
  }))();
export type OrchestrationV2ConversationMessage = typeof OrchestrationV2ConversationMessage.Type;

export const OrchestrationV2PlanStep = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    text: TrimmedNonEmptyString,
    status: Schema.Literals(["pending", "running", "completed"]),
    durationAnchorAt: Schema.optional(IsoDateTime),
    durationMs: Schema.optional(NonNegativeInt),
  }))();
export type OrchestrationV2PlanStep = typeof OrchestrationV2PlanStep.Type;

export const OrchestrationV2UserInputQuestion = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    header: TrimmedNonEmptyString,
    question: TrimmedNonEmptyString,
    options: Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString,
        description: TrimmedNonEmptyString,
        value: Schema.optional(Schema.String),
        preview: Schema.optional(Schema.String),
      }),
    ),
    multiSelect: Schema.optional(Schema.Boolean),
    /** The fewest options a non-empty multi-select answer may check. */
    minSelections: Schema.optional(PositiveInt),
    allowCustomAnswer: Schema.optional(Schema.Boolean),
    initialAnswer: Schema.optional(Schema.String),
    required: Schema.optional(Schema.Boolean),
  }))();
export type OrchestrationV2UserInputQuestion = typeof OrchestrationV2UserInputQuestion.Type;

const OrchestrationV2PlanArtifactBaseFields = /* @__PURE__ */ (() =>
  ({
    id: PlanId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    nodeId: NodeId,
    status: Schema.Literals(["draft", "active", "completed", "superseded"]),
    detailInTurnItem: Schema.optional(Schema.Literal(true)),
  }) as const)();

export const OrchestrationV2PlanArtifact = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      ...OrchestrationV2PlanArtifactBaseFields,
      kind: Schema.Literal("proposed_plan"),
      markdown: Schema.String,
    }),
    Schema.Struct({
      ...OrchestrationV2PlanArtifactBaseFields,
      kind: Schema.Literal("todo_list"),
      steps: Schema.Array(OrchestrationV2PlanStep),
      explanation: Schema.optional(Schema.String),
      /** The run that sent the latest update; a later turn can update a list another run wrote. */
      reportedByRunId: Schema.optional(RunId),
    }),
  ]))();
export type OrchestrationV2PlanArtifact = typeof OrchestrationV2PlanArtifact.Type;

export const OrchestrationV2CheckpointFileSummary = /* @__PURE__ */ Schema.Struct({
  // Exact, as git reports it: file names may start or end with whitespace.
  path: Schema.NonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationV2CheckpointFileSummary = typeof OrchestrationV2CheckpointFileSummary.Type;

/** Sent only when the wire carries a prefix of `files`; the totals cover the full list. */
export const OrchestrationV2CheckpointFileTotals = /* @__PURE__ */ Schema.Struct({
  count: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationV2CheckpointFileTotals = typeof OrchestrationV2CheckpointFileTotals.Type;

export const OrchestrationV2Checkpoint = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: CheckpointId,
    threadId: ThreadId,
    scopeId: CheckpointScopeId,
    runId: Schema.NullOr(RunId),
    nodeId: NodeId,
    parentCheckpointId: Schema.NullOr(CheckpointId),
    ordinalWithinScope: NonNegativeInt,
    appRunOrdinal: Schema.NullOr(PositiveInt),
    ref: CheckpointRef,
    conversationOnly: Schema.optional(Schema.Literal(true)),
    status: Schema.Literals(["ready", "missing", "error", "stale"]),
    files: Schema.Array(OrchestrationV2CheckpointFileSummary),
    filesTotal: Schema.optionalKey(OrchestrationV2CheckpointFileTotals),
    capturedAt: Schema.DateTimeUtc,
  }))();
export type OrchestrationV2Checkpoint = typeof OrchestrationV2Checkpoint.Type;

export function findProviderHandoffAtRewindBoundary(
  providerThread: OrchestrationV2ProviderThread,
  predecessor: OrchestrationV2Run | undefined,
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
): OrchestrationV2ContextHandoff | undefined {
  if (
    predecessor?.status !== "failed" ||
    predecessor.checkpointId !== null ||
    predecessor.providerThreadId === null ||
    predecessor.providerThreadId === providerThread.id ||
    providerThread.firstRunOrdinal !== predecessor.ordinal + 1
  )
    return undefined;
  const sourceId = predecessor.providerThreadId;
  return handoffs.find(
    (handoff) =>
      handoff.toProviderThreadId === providerThread.id &&
      handoff.fromProviderThreadIds.includes(sourceId) &&
      handoff.coveredRunOrdinals.to === predecessor.ordinal &&
      handoff.strategy === "full_thread_summary" &&
      handoff.status === "ready",
  );
}

/**
 * The checkpoint a file rewind to run `targetOrdinal` restores a tracked repository to, given that
 * repository scope's checkpoints. Its records are sparse: the first snapshot at or after the
 * target is the target's own, or the baseline taken before the first later run that changed the
 * repository. Null when no later run changed it, or when that state was never snapshotted.
 */
export function repositoryRewindCheckpoint<
  Checkpoint extends Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "runId" | "status">,
>(checkpoints: ReadonlyArray<Checkpoint>, targetOrdinal: number): Checkpoint | null {
  let first: Checkpoint | undefined;
  for (const checkpoint of checkpoints) {
    if (checkpoint.status !== "ready" || checkpoint.ordinalWithinScope < targetOrdinal) continue;
    if (first === undefined || checkpoint.ordinalWithinScope < first.ordinalWithinScope)
      first = checkpoint;
  }
  if (first === undefined) return null;
  // A later run's own checkpoint holds that run's changes, not the state before them.
  if (first.ordinalWithinScope !== targetOrdinal && first.runId !== null) return null;
  // A run whose snapshot failed in between may have changed the repository unrecorded.
  const end = first.ordinalWithinScope;
  const unrecorded = checkpoints.some(
    (checkpoint) =>
      checkpoint.runId !== null &&
      (checkpoint.status === "error" || checkpoint.status === "missing") &&
      checkpoint.ordinalWithinScope > targetOrdinal &&
      checkpoint.ordinalWithinScope < end,
  );
  return unrecorded ? null : first;
}

export class OrchestrationV2CheckpointUnavailableError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2CheckpointUnavailableError>()(
      "OrchestrationV2CheckpointUnavailableError",
      {
        threadId: ThreadId,
        target: Schema.String,
      },
    ))()
{
  override get message(): string {
    return `Rollback target ${this.target} is unavailable for thread ${this.threadId}.`;
  }
}

export const OrchestrationV2TurnItemStatus = /* @__PURE__ */ Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type OrchestrationV2TurnItemStatus = typeof OrchestrationV2TurnItemStatus.Type;

export const OrchestrationV2FileOperation = /* @__PURE__ */ Schema.Literals([
  "create",
  "edit",
  "delete",
  "move",
]);

export const OrchestrationV2FileChangeDetail = /* @__PURE__ */ (() =>
  Schema.Struct({
    operation: TrimmedNonEmptyString,
    path: TrimmedNonEmptyString,
    oldPath: Schema.optional(TrimmedNonEmptyString),
    fileType: Schema.optional(TrimmedNonEmptyString),
    mimeType: Schema.optional(TrimmedNonEmptyString),
  }))();
export type OrchestrationV2FileChangeDetail = typeof OrchestrationV2FileChangeDetail.Type;

export const OrchestrationV2ProviderFailureClass = /* @__PURE__ */ Schema.Literals([
  "usage_limit",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type OrchestrationV2ProviderFailureClass = typeof OrchestrationV2ProviderFailureClass.Type;

const OrchestrationV2ProviderFailureMessage = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)))();
const OrchestrationV2ProviderFailureCode = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(128)))();

export const GoogleAccountVerificationUrl = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(4_096),
    Schema.isPattern(
      /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u,
    ),
  ))();

/** Producers must redact credentials from diagnostic text before construction. */
export const OrchestrationV2ProviderFailure = /* @__PURE__ */ (() =>
  Schema.Struct({
    class: OrchestrationV2ProviderFailureClass,
    message: OrchestrationV2ProviderFailureMessage,
    code: Schema.NullOr(OrchestrationV2ProviderFailureCode),
    retryable: Schema.NullOr(Schema.Boolean),
    resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    verificationUrl: Schema.optionalKey(GoogleAccountVerificationUrl),
  }))();
export type OrchestrationV2ProviderFailure = typeof OrchestrationV2ProviderFailure.Type;

export const OrchestrationV2ProviderRetry = /* @__PURE__ */ (() =>
  Schema.Struct({
    attempt: PositiveInt,
    maxAttempts: Schema.NullOr(PositiveInt),
    retryDelayMs: Schema.NullOr(NonNegativeInt),
  }))();
export type OrchestrationV2ProviderRetry = typeof OrchestrationV2ProviderRetry.Type;

export const OrchestrationV2UserMessageInputIntent = /* @__PURE__ */ Schema.Literals([
  "turn_start",
  "queued_turn",
  "steer",
  "promoted_queued_to_steer",
]);
export type OrchestrationV2UserMessageInputIntent =
  typeof OrchestrationV2UserMessageInputIntent.Type;

/** Notices without a level predate it and are warnings. */
const OrchestrationV2SystemNoticeLevel = /* @__PURE__ */ Schema.Literals([
  "info",
  "warning",
  "error",
]);

/** A notice about an MCP server that a sign-in from the thread would fix. */
const OrchestrationV2McpSignIn = /* @__PURE__ */ (() =>
  Schema.Struct({
    server: Schema.String,
    /** An agent just added the server at the user's request, so this finishes that setup. */
    requested: Schema.optionalKey(Schema.Literal(true)),
  }))();

/** A same-harness model or effort change that took effect with this message. */
export const OrchestrationV2ModelSwitch = /* @__PURE__ */ Schema.Struct({
  from: ModelSelection,
  to: ModelSelection,
});
export type OrchestrationV2ModelSwitch = typeof OrchestrationV2ModelSwitch.Type;

const AssistantMessagePhase = /* @__PURE__ */ Schema.Literals([
  "commentary",
  "partial_answer",
  "final_answer",
]);

const OrchestrationV2TurnItemBaseFields = /* @__PURE__ */ (() =>
  ({
    /** Wire-only cursor for collapsed work; persisted items keep their complete history. */
    deferredWork: Schema.optionalKey(
      Schema.Struct({
        cursor: TrimmedNonEmptyString,
        itemCount: PositiveInt,
        lastOrdinal: NonNegativeInt,
        /**
         * Present when the deferred range omits assistant messages or subagents (checkpoint-only
         * folds may omit a non-work row without setting it). The cursor independently encodes the
         * expansion mode (`dt`) used when loading the deferred range.
         */
        deferredTurn: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
    toolNonExecutionKind: Schema.optional(Schema.String),
    toolSurface: Schema.optional(ToolActivitySurface),
    toolIcon: Schema.optional(ToolActivityIcon),
    toolSource: Schema.optional(ToolActivitySource),
    id: TurnItemId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    nodeId: Schema.NullOr(NodeId),
    providerThreadId: Schema.NullOr(ProviderThreadId),
    providerTurnId: Schema.NullOr(ProviderTurnId),
    nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
    parentItemId: Schema.NullOr(TurnItemId),
    ordinal: NonNegativeInt,
    status: OrchestrationV2TurnItemStatus,
    title: Schema.NullOr(Schema.String),
  }) as const)();

export const OrchestrationV2FileSearchResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    fileName: Schema.NonEmptyString,
    line: Schema.optional(PositiveInt),
    column: Schema.optional(PositiveInt),
    preview: Schema.optional(Schema.String),
  }))();
export type OrchestrationV2FileSearchResult = typeof OrchestrationV2FileSearchResult.Type;

export const OrchestrationV2WebSearchResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    title: Schema.optional(Schema.String),
    url: Schema.optional(TrimmedNonEmptyString),
    snippet: Schema.optional(Schema.String),
  }))();
export type OrchestrationV2WebSearchResult = typeof OrchestrationV2WebSearchResult.Type;

export const OrchestrationV2SecretRequestStatus = /* @__PURE__ */ Schema.Literals([
  "pending",
  "saved",
  "declined",
  "cancelled",
]);
export type OrchestrationV2SecretRequestStatus = typeof OrchestrationV2SecretRequestStatus.Type;

/** `file`: the value goes to an owner-only file the agent's shell commands can read. */
export const OrchestrationV2SecretRequestDelivery = /* @__PURE__ */ Schema.Literal("file");

/**
 * One input of a multi-value card. `secret: false` shows what the user types, such as an email.
 * `optional: true` may be left empty; the answer then omits it.
 */
export const OrchestrationV2SecretRequestField = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    label: TrimmedNonEmptyString,
    placeholder: Schema.optional(Schema.String),
    secret: Schema.optional(Schema.Boolean),
    optional: Schema.optional(Schema.Boolean),
  }))();
export type OrchestrationV2SecretRequestField = typeof OrchestrationV2SecretRequestField.Type;

const OrchestrationV2SecretRequestFields = /* @__PURE__ */ (() =>
  ({
    type: Schema.Literal("secret_request"),
    label: TrimmedNonEmptyString,
    reason: Schema.String,
    url: Schema.optional(Schema.String),
    placeholder: Schema.optional(Schema.String),
    delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
    fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
    secretStatus: OrchestrationV2SecretRequestStatus,
  }) as const)();

export const OrchestrationV2LinkRequestStatus = /* @__PURE__ */ Schema.Literals([
  "pending",
  "linked",
  "declined",
  "cancelled",
  "failed",
]);
export type OrchestrationV2LinkRequestStatus = typeof OrchestrationV2LinkRequestStatus.Type;

/**
 * An agent asked the user to link another environment. The user picks the
 * access; the pairing code never passes through orchestration, so the item
 * carries only what was asked and how it ended.
 */
const OrchestrationV2LinkRequestFields = /* @__PURE__ */ (() =>
  ({
    type: Schema.Literal("link_request"),
    /** The address the agent named, if it named one. */
    url: Schema.optional(TrimmedNonEmptyString),
    reason: Schema.String,
    /**
     * The environment the agent named. Without it or `url` the user picks the
     * machine in the card. Beside a `url`, this and `label` are what answered
     * there on an older server: unauthenticated, so clients ignore both.
     */
    environmentId: Schema.optional(EnvironmentId),
    label: Schema.optional(Schema.String),
    /** A phrase from the user's words, such as "vps", that preselects a machine. */
    hint: Schema.optional(Schema.String),
    /** The access the agent suggested; the user's choice is final. */
    requestedAccess: Schema.optional(AuthMcpClientAccess),
    linkStatus: OrchestrationV2LinkRequestStatus,
    linkedEnvironmentId: Schema.optional(EnvironmentId),
    linkedLabel: Schema.optional(Schema.String),
    linkedAccess: Schema.optional(AuthMcpClientAccess),
    failure: Schema.optional(Schema.String),
  }) as const)();

export const OrchestrationV2HandoffRequestStatus = /* @__PURE__ */ Schema.Literals([
  "pending",
  "accepted",
  "declined",
  "cancelled",
]);
export type OrchestrationV2HandoffRequestStatus = typeof OrchestrationV2HandoffRequestStatus.Type;

/**
 * An agent asked the user to move its thread to a linked environment. The user picks the
 * machine; `environmentId` is only the agent's suggestion. How the move itself goes is the
 * thread's `handoff`.
 */
const OrchestrationV2HandoffRequestFields = /* @__PURE__ */ (() =>
  ({
    type: Schema.Literal("handoff_request"),
    environmentId: Schema.optional(EnvironmentId),
    label: Schema.optional(Schema.String),
    /** The project the agent named there, which holds only for the machine it suggested. */
    projectId: Schema.optional(ProjectId),
    continuationPrompt: Schema.optional(Schema.String),
    handoffStatus: OrchestrationV2HandoffRequestStatus,
    acceptedEnvironmentId: Schema.optional(EnvironmentId),
    acceptedLabel: Schema.optional(Schema.String),
    /** The move accepting started, so its failure reaches this card. */
    acceptedHandoffId: Schema.optional(TrimmedNonEmptyString),
    /**
     * Why the accepted move failed. The status stays `accepted`, the user's answer: a new
     * status value would be rejected by clients that predate it.
     */
    failure: Schema.optional(Schema.String),
  }) as const)();

/**
 * A report the user asked the agent to send to the T3 team, shown for approval. Send stores and
 * sends exactly `preview`, with `conversationTrace` as its trace if the user included the
 * conversation. Once answered, the card keeps only what was sent.
 */
const OrchestrationV2FeedbackRequestFields = /* @__PURE__ */ (() =>
  ({
    type: Schema.Literal("feedback_request"),
    preview: AgentFeedbackPreview,
    /** The preview's trace with message text, sent instead if the user includes the conversation. */
    conversationTrace: Schema.optionalKey(AgentFeedbackTrace),
    feedbackStatus: AgentFeedbackRequestStatus,
  }) as const)();

// Cached previews need the same omission markers as live items to fetch the full body.
function turnItemSchema<T extends Schema.DateTimeUtc | Schema.DateTimeUtcFromString>(timestamp: T) {
  const base = {
    ...OrchestrationV2TurnItemBaseFields,
    startedAt: Schema.NullOr(timestamp),
    completedAt: Schema.NullOr(timestamp),
    updatedAt: timestamp,
  };
  return Schema.Union([
    Schema.Struct({
      ...base,
      type: Schema.Literal("notification"),
      ...OrchestrationV2Notification.fields,
      detailTruncated: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2CreationFields,
      type: Schema.Literal("user_message"),
      messageId: MessageId,
      scheduledTaskId: Schema.optional(ScheduledTaskId),
      senderThreadId: Schema.optional(ThreadId),
      linkedSender: Schema.optional(OrchestrationV2LinkedSender),
      idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
      workflowScript: OrchestrationV2ConversationMessage.fields.workflowScript,
      freshContext: OrchestrationV2Run.fields.freshContext,
      inputIntent: OrchestrationV2UserMessageInputIntent,
      text: Schema.String,
      /** Same as the text of message `messageId`. */
      textOmitted: DedupedBodyMarker,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
      modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("assistant_message"),
      phase: Schema.optional(AssistantMessagePhase),
      /** The provider sent this mid-turn, apart from the turn's answer. */
      delivery: Schema.optional(Schema.Literal("async")),
      messageId: MessageId,
      text: Schema.String,
      textOmitted: DedupedBodyMarker,
      attachments: Schema.optional(Schema.Array(ChatAttachment)),
      mediaSizes: OrchestrationV2ConversationMessage.fields.mediaSizes,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("reasoning"),
      text: Schema.String,
      /** Set on the wire when settled reasoning was clipped to a preview; fetch full text via `getTurnItem`. */
      textOmitted: DedupedBodyMarker,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("proposed_plan"),
      planId: PlanId,
      markdown: Schema.String,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("todo_list"),
      planId: PlanId,
      steps: Schema.Array(OrchestrationV2PlanStep),
      explanation: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("user_input_request"),
      requestId: RuntimeRequestId,
      questions: Schema.Array(OrchestrationV2UserInputQuestion),
      questionAnswer: Schema.optional(UserInputAttachmentAnswerPayload),
      /** The thread whose agent answered, when a person did not. */
      answeredBy: Schema.optional(OrchestrationV2ThreadReference),
      responseMode: Schema.optional(Schema.Literal("message")),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("file_change"),
      fileName: TrimmedNonEmptyString,
      additions: Schema.optional(NonNegativeInt),
      deletions: Schema.optional(NonNegativeInt),
      diffStr: Schema.optional(Schema.String),
      oldStr: Schema.optional(Schema.String),
      newStr: Schema.optional(Schema.String),
      /** Explicit single-file operation from tools without a per-file changes list. */
      operation: Schema.optional(OrchestrationV2FileOperation),
      changes: Schema.optional(Schema.Array(OrchestrationV2FileChangeDetail)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("command_execution"),
      input: Schema.String,
      /** The provider returned a preview. Null when the saved path is unavailable. */
      savedOutputPath: Schema.optional(Schema.NullOr(Schema.String)),
      description: Schema.optional(Schema.String),
      output: Schema.optional(Schema.String),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
      outputIndicatesFailure: Schema.optional(Schema.Boolean),
      exitCode: Schema.optional(Schema.Int),
      /** Set when the command is a monitor, so background work lists it as a monitor. */
      monitor: Schema.optional(Schema.Boolean),
      /** The provider wakes the agent when this command finishes after its turn. */
      completionWake: Schema.optional(Schema.Literal("always")),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("file_search"),
      pattern: Schema.optional(Schema.String),
      results: Schema.optional(Schema.Array(OrchestrationV2FileSearchResult)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("web_search"),
      patterns: Schema.optional(Schema.Array(Schema.String)),
      results: Schema.optional(Schema.Array(OrchestrationV2WebSearchResult)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("approval_request"),
      requestId: RuntimeRequestId,
      requestKind: ProviderRequestKind,
      prompt: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
      fullAccessOverride: Schema.optional(ProviderApprovalFullAccessOverride),
      appName: Schema.optional(Schema.String),
      pushHooks: Schema.optional(ProviderApprovalPushHooks),
      options: Schema.optional(Schema.Array(ProviderApprovalOption)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("checkpoint"),
      checkpointId: CheckpointId,
      scopeId: CheckpointScopeId,
      files: Schema.Array(OrchestrationV2CheckpointFileSummary),
      filesTotal: Schema.optionalKey(OrchestrationV2CheckpointFileTotals),
      /** Omitted on the wire by body deduplication or `compactItemBodies`; restore from checkpoint `checkpointId` or fetch via `getTurnItem`. */
      filesOmitted: DedupedBodyMarker,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("run_interrupt_request"),
      message: Schema.String,
      /** The thread whose agent asked for the stop, when a person did not. */
      stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
      /** Set when the provider did not confirm the stop in time; clients then offer Force stop. */
      unresponsiveAt: Schema.optionalKey(timestamp),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("run_interrupt_result"),
      message: Schema.String,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("system_notice"),
      message: Schema.String,
      level: Schema.optional(OrchestrationV2SystemNoticeLevel),
      mcpSignIn: Schema.optional(OrchestrationV2McpSignIn),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("error"),
      failure: OrchestrationV2ProviderFailure,
      retry: Schema.optional(OrchestrationV2ProviderRetry),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("compaction"),
      driver: Schema.NullOr(ProviderDriverKind),
      summary: Schema.optional(Schema.String),
      beforeTokenCount: Schema.optional(NonNegativeInt),
      afterTokenCount: Schema.optional(NonNegativeInt),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("handoff"),
      contextHandoffId: ContextHandoffId,
      fromProviderThreadIds: Schema.Array(ProviderThreadId),
      toProviderThreadId: ProviderThreadId,
      fromProviderInstanceIds: Schema.Array(ProviderInstanceId),
      toProviderInstanceId: ProviderInstanceId,
      fromModelSelections: Schema.optional(Schema.Array(ModelSelection)),
      toModel: Schema.optional(Schema.String),
      strategy: Schema.Literals([
        "delta_since_target_last_seen",
        "fork_delta_summary",
        "full_thread_summary",
        "checkpoint_summary",
        "manual_context",
      ]),
      summary: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("fork"),
      source: Schema.Union([
        Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
        Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
        Schema.Struct({
          type: Schema.Literal("provider_thread"),
          providerThreadId: ProviderThreadId,
          providerTurnId: Schema.optional(ProviderTurnId),
        }),
      ]),
      targetThreadId: ThreadId,
      providerThreadId: Schema.optional(ProviderThreadId),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("thread_created"),
      targetThreadId: ThreadId,
      targetRunId: Schema.NullOr(RunId),
      targetProviderInstanceId: ProviderInstanceId,
      targetModel: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2SecretRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2LinkRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2FeedbackRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2HandoffRequestFields,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("subagent"),
      subagentId: NodeId,
      origin: Schema.Literals(["provider_native", "app_owned"]),
      driver: ProviderDriverKind,
      providerInstanceId: ProviderInstanceId,
      childThreadId: Schema.NullOr(ThreadId),
      remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
      prompt: Schema.String,
      progress: Schema.optional(Schema.String),
      result: Schema.NullOr(Schema.String),
      /** Omitted on the wire by body deduplication or `compactItemBodies`; restore from subagent `subagentId` or fetch via `getTurnItem`. */
      promptOmitted: DedupedBodyMarker,
      resultOmitted: DedupedBodyMarker,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("dynamic_tool"),
      toolName: Schema.NullOr(TrimmedNonEmptyString),
      viewedImagePath: Schema.optional(TrimmedNonEmptyString),
      /** Read when the tool finished, so clients reserve the image's space before it loads. */
      viewedImageDimensions: Schema.optional(AssetImageDimensions),
      input: Schema.Unknown,
      output: Schema.optional(Schema.Unknown),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
      /** The result was deleted from history. Fetching the item does not return it. */
      outputExpired: Schema.optional(Schema.Literal(true)),
    }),
  ]);
}

export const OrchestrationV2TurnItem = /* @__PURE__ */ turnItemSchema(Schema.DateTimeUtc);
export type OrchestrationV2TurnItem = typeof OrchestrationV2TurnItem.Type;

// Dropping unknown rows validates every decoded row a second time. Lists of only known rows, nearly
// all of them, pass the first member; the rest are retried through the compatible codec.
const knownRowsFirst = <Row extends Schema.Top, Compatible extends Schema.Top>(
  row: Row,
  compatible: Compatible,
) => Schema.Union([Schema.Array(row), compatible]);

const turnItemArray = <Members extends ReadonlyArray<Schema.Top & { readonly fields: object }>>(
  union: Schema.Union<Members>,
) => knownRowsFirst(union, ForwardCompatibleUnionArray(union.members, "type"));

const projectedTurnItemArray = <Row extends Schema.Top, Item extends Schema.Top>(
  row: Row,
  rowWithUnknownItem: Item,
) =>
  knownRowsFirst(
    row,
    Schema.Array(rowWithUnknownItem).pipe(
      Schema.decodeTo(
        Schema.Array(Schema.toType(row)),
        SchemaTransformation.transform<ReadonlyArray<Row["Type"]>, ReadonlyArray<Item["Type"]>>({
          decode: (rows) =>
            rows.filter(
              (projected) => !isUnknownUnionMember((projected as { readonly item: unknown }).item),
            ) as ReadonlyArray<Row["Type"]>,
          encode: (rows) => rows,
        }),
      ),
    ),
  );

export const OrchestrationV2ProjectedTurnItem = /* @__PURE__ */ (() =>
  Schema.Struct({
    position: NonNegativeInt,
    visibility: Schema.Literals(["local", "inherited", "synthetic"]),
    sourceThreadId: ThreadId,
    sourceItemId: TurnItemId,
    item: OrchestrationV2TurnItem,
  }))();
export type OrchestrationV2ProjectedTurnItem = typeof OrchestrationV2ProjectedTurnItem.Type;

export const OrchestrationV2ThreadProjection = /* @__PURE__ */ (() =>
  Schema.Struct({
    thread: OrchestrationV2AppThread,
    runs: Schema.Array(OrchestrationV2Run),
    attempts: Schema.Array(OrchestrationV2RunAttempt),
    nodes: Schema.Array(OrchestrationV2ExecutionNode),
    subagents: Schema.Array(OrchestrationV2Subagent),
    providerSessions: Schema.Array(OrchestrationV2ProviderSession),
    providerThreads: Schema.Array(OrchestrationV2ProviderThread),
    providerTurns: Schema.Array(OrchestrationV2ProviderTurn),
    runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequest),
    messages: Schema.Array(OrchestrationV2ConversationMessage),
    plans: Schema.Array(OrchestrationV2PlanArtifact),
    turnItems: turnItemArray(OrchestrationV2TurnItem),
    checkpointScopes: Schema.Array(OrchestrationV2CheckpointScope),
    checkpoints: Schema.Array(OrchestrationV2Checkpoint),
    contextHandoffs: Schema.Array(OrchestrationV2ContextHandoff),
    contextTransfers: Schema.Array(OrchestrationV2ContextTransfer),
    visibleTurnItems: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItem,
      OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
      })),
    ),
    updatedAt: Schema.DateTimeUtc,
  }))();
export type OrchestrationV2ThreadProjection = typeof OrchestrationV2ThreadProjection.Type;

export const OrchestrationV2ThreadTranscript = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    title: Schema.String,
    updatedAt: Schema.DateTimeUtc,
    items: Schema.Array(OrchestrationV2ProjectedTurnItem),
  }))();
export type OrchestrationV2ThreadTranscript = typeof OrchestrationV2ThreadTranscript.Type;

export const OrchestrationV2ShellThreadStatus = /* @__PURE__ */ (() =>
  Schema.Union([Schema.Literal("idle"), OrchestrationV2RunStatus]))();
export type OrchestrationV2ShellThreadStatus = typeof OrchestrationV2ShellThreadStatus.Type;

export const OrchestrationV2PendingRuntimeRequestSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: RuntimeRequestId,
    kind: OrchestrationV2RuntimeRequest.fields.kind,
    createdAt: Schema.DateTimeUtc,
    /** False for async questions the run keeps working past. Absent from older servers. */
    blocking: Schema.optional(Schema.Boolean),
    /** Secret and link cards: only the user can answer them, never a coordinating agent. */
    userOnly: Schema.optional(Schema.Boolean),
  }))();
export type OrchestrationV2PendingRuntimeRequestSummary =
  typeof OrchestrationV2PendingRuntimeRequestSummary.Type;

export const OrchestrationV2LatestVisibleMessageSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: MessageId,
    role: OrchestrationV2ConversationMessage.fields.role,
    text: Schema.String,
    updatedAt: Schema.DateTimeUtc,
  }))();
export type OrchestrationV2LatestVisibleMessageSummary =
  typeof OrchestrationV2LatestVisibleMessageSummary.Type;

export const OrchestrationV2ThreadShell = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...OrchestrationV2CreationFields,
    id: ThreadId,
    projectId: ProjectId,
    title: Schema.String,
    providerInstanceId: ProviderInstanceId,
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    branch: Schema.NullOr(GitRefName),
    worktreePath: Schema.NullOr(NonBlankString),
    linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
    pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
    branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
    /** Issues linked to this thread; optional so pre-linking servers still decode. */
    issues: Schema.optional(Schema.Array(ThreadIssueLink)),
    lineage: OrchestrationV2AppThreadLineage,
    forkedFrom: Schema.NullOr(OrchestrationV2AppThread.fields.forkedFrom),
    activeProviderThreadId: Schema.NullOr(ProviderThreadId),
    historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
    linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
    handoff: Schema.optional(OrchestrationV2ThreadHandoff),
    latestRunId: Schema.NullOr(RunId),
    latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    latestRunStopRequested: Schema.optional(Schema.Boolean),
    /** The latest run answers a background-work progress wake, like a Monitor line, not a terminal one. Absent from older servers. */
    latestRunBackgroundWake: Schema.optional(Schema.Boolean),
    /** The latest run is a completed scheduled task run with no reply. Absent from older servers. */
    latestRunQuiet: Schema.optional(Schema.Boolean),
    activeRunId: Schema.NullOr(RunId),
    activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    activityRunStatus: Schema.optional(
      Schema.NullOr(Schema.Literals(["preparing", "starting", "running", "waiting"])),
    ),
    blockedOnThreadWait: Schema.optional(Schema.Boolean),
    /** Set only while some run blocks a user-started move, a queued one held after Stop included. */
    handoffBlocked: Schema.optional(Schema.Literal(true)),
    status: OrchestrationV2ShellThreadStatus,
    lastError: Schema.optional(Schema.NullOr(Schema.String)),
    lastErrorClass: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
    lastErrorCode: Schema.optional(Schema.NullOr(Schema.String)),
    usageLimitResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummary),
    /** Guest messages waiting for the owner to send or dismiss. Absent from older servers. */
    pendingGuestMessageCount: Schema.optional(NonNegativeInt),
    latestVisibleMessage: Schema.NullOr(OrchestrationV2LatestVisibleMessageSummary),
    latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtc),
    /** Excludes wakes and agent messages that advance latestUserMessageAt through the user role. */
    latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    hasActionableProposedPlan: Schema.Boolean,
    pendingBackgroundTasks: Schema.optional(
      Schema.Array(OrchestrationV2PendingBackgroundTask),
    ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    /** Active subagents currently running on this thread, including during an active run. Absent when 0 with no pending subagent tasks, or from older servers. */
    runningSubagentCount: Schema.optional(NonNegativeInt),
    providerInstanceHistory: Schema.optional(Schema.Array(ProviderInstanceId)).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)),
    itemCount: NonNegativeInt,
    visibleItemCount: NonNegativeInt,
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
    archivedAt: Schema.NullOr(Schema.DateTimeUtc),
    settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])),
    settledAt: Schema.NullOr(Schema.DateTimeUtc),
    unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
    pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    /** Absent on threads written before tags existed; read as empty. */
    tags: Schema.optional(StoredThreadTags),
    group: Schema.optional(Schema.NullOr(ThreadGroup)),
    /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
    toolOverrides: Schema.optional(ThreadToolOverrides),
    lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
    opens: Schema.optional(LenientThreadOpens),
    titleRegeneration: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          requestId: CommandId,
          startedAt: Schema.DateTimeUtc,
        }),
      ),
    ),
    lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationV2LastTitleRegeneration)),
    deletedAt: Schema.NullOr(Schema.DateTimeUtc),
  }))();
export type OrchestrationV2ThreadShell = typeof OrchestrationV2ThreadShell.Type;

/**
 * A settled top-level thread settled before `beforeMs`. Shells that omit older settled threads
 * count every such thread, so the server and clients share this one rule. A task delegated from a
 * linked environment never is: only the client knows whether it lists it under its parent.
 */
export function isOlderSettledThreadShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
  >,
  beforeMs: number,
): boolean {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    thread.settledOverride === "settled" &&
    thread.settledAt !== null &&
    DateTime.toEpochMillis(thread.settledAt) < beforeMs
  );
}

export const OrchestrationV2OlderSettledCount = /* @__PURE__ */ Schema.Struct({
  projectId: ProjectId,
  count: NonNegativeInt,
});
export type OrchestrationV2OlderSettledCount = typeof OrchestrationV2OlderSettledCount.Type;

/**
 * Snapshots that leave out older settled threads (`omitOlderSettled`) name the cut and count, per
 * project, every thread `isOlderSettledThreadShell` matches, sent or not. `asOfSequence` is the
 * snapshot's own sequence: the counts are exact until a later change.
 */
export const OrchestrationV2OlderSettledThreads = /* @__PURE__ */ (() =>
  Schema.Struct({
    before: IsoDateTime,
    asOfSequence: NonNegativeInt,
    counts: Schema.Array(OrchestrationV2OlderSettledCount),
  }))();
export type OrchestrationV2OlderSettledThreads = typeof OrchestrationV2OlderSettledThreads.Type;

export const OrchestrationV2ThreadShellSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    schemaVersion: PositiveInt,
    snapshotSequence: NonNegativeInt,
    threads: Schema.Array(OrchestrationV2ThreadShell),
    archivedThreads: Schema.Array(OrchestrationV2ThreadShell),
  }))();
export type OrchestrationV2ThreadShellSnapshot = typeof OrchestrationV2ThreadShellSnapshot.Type;

/**
 * Names the server run whose event log a cursor was read from. A database restored from a backup
 * reuses sequence numbers, so a cursor resumes only with the id it came with. Older servers omit it, and so does a
 * `synchronized` marker when the client sent the current one.
 */
export const EventLogId = /* @__PURE__ */ Schema.optionalKey(Schema.String);

export const OrchestrationV2ShellSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...OrchestrationV2ThreadShellSnapshot.fields,
    eventLogId: EventLogId,
    projects: Schema.Array(OrchestrationProjectShell),
    olderSettled: Schema.optionalKey(OrchestrationV2OlderSettledThreads),
  }))();
export type OrchestrationV2ShellSnapshot = typeof OrchestrationV2ShellSnapshot.Type;

/**
 * Server-side only: set it on a response for a client that opted in, and the
 * `withRecordIdTable` / `withCompactShellWire` codecs emit the compact wire form.
 */
export const IdTableMarker = /* @__PURE__ */ (() => Schema.optionalKey(Schema.Literal(true)))();
export const CompactShellMarker = /* @__PURE__ */ (() =>
  Schema.optionalKey(Schema.Literal(true)))();

/** The HTTP shell snapshot. `projectIdentities` names its repository identities; see `knownProjectIdentities`. */
export const OrchestrationV2ShellHttpSnapshot = /* @__PURE__ */ (() =>
  withCompactShellWire(
    Schema.Struct({
      ...OrchestrationV2ShellSnapshot.fields,
      projectIdentities: Schema.optionalKey(Schema.String),
      compactShell: CompactShellMarker,
      idTable: IdTableMarker,
    }),
    () => ({
      kind: "snapshot",
      key: null,
      emptyArrays: ["projects", "threads", "archivedThreads"],
    }),
  ))();
export type OrchestrationV2ShellHttpSnapshot = typeof OrchestrationV2ShellHttpSnapshot.Type;

/**
 * The HTTP shell route's answer to `resumeFrom` when the socket can replay from that cursor:
 * the client keeps its rows and subscribes from the cursor.
 */
export const OrchestrationV2ShellResumable = /* @__PURE__ */ (() =>
  Schema.Struct({
    resumable: Schema.Literal(true),
  }))();
export type OrchestrationV2ShellResumable = typeof OrchestrationV2ShellResumable.Type;

export const OrchestrationV2AppThreadJson = /* @__PURE__ */ (() =>
  OrchestrationV2AppThread.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
    archivedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    settledAt: Schema.NullOr(Schema.DateTimeUtcFromString).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    lastSnoozeWakeAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    lastVisitedAt: Schema.NullOr(Schema.DateTimeUtcFromString).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    titleRegeneration: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          requestId: CommandId,
          startedAt: Schema.DateTimeUtcFromString,
        }),
      ),
    ),
    lastTitleRegeneration: Schema.optional(
      Schema.NullOr(
        OrchestrationV2LastTitleRegeneration.mapFields((fields) => ({
          ...fields,
          completedAt: Schema.DateTimeUtcFromString,
        })),
      ),
    ),
    deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2AppThreadJson = typeof OrchestrationV2AppThreadJson.Type;

export const OrchestrationV2RunJson = /* @__PURE__ */ (() =>
  OrchestrationV2Run.mapFields((fields) => ({
    ...fields,
    requestedAt: Schema.DateTimeUtcFromString,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    workStartedAt: Schema.optional(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2RunJson = typeof OrchestrationV2RunJson.Type;

export const OrchestrationV2RunAttemptJson = /* @__PURE__ */ (() =>
  OrchestrationV2RunAttempt.mapFields((fields) => ({
    ...fields,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2RunAttemptJson = typeof OrchestrationV2RunAttemptJson.Type;

export const OrchestrationV2ExecutionNodeJson = /* @__PURE__ */ (() =>
  OrchestrationV2ExecutionNode.mapFields((fields) => ({
    ...fields,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2ExecutionNodeJson = typeof OrchestrationV2ExecutionNodeJson.Type;

export const OrchestrationV2SubagentJson = /* @__PURE__ */ (() =>
  OrchestrationV2Subagent.mapFields((fields) => ({
    ...fields,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2SubagentJson = typeof OrchestrationV2SubagentJson.Type;

export const OrchestrationV2CheckpointScopeJson = /* @__PURE__ */ (() =>
  OrchestrationV2CheckpointScope.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2CheckpointScopeJson = typeof OrchestrationV2CheckpointScopeJson.Type;

export const OrchestrationV2ProviderSessionJson = /* @__PURE__ */ (() =>
  OrchestrationV2ProviderSession.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2ProviderSessionJson = typeof OrchestrationV2ProviderSessionJson.Type;

export const OrchestrationV2ProviderThreadJson = /* @__PURE__ */ (() =>
  OrchestrationV2ProviderThread.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2ProviderThreadJson = typeof OrchestrationV2ProviderThreadJson.Type;

export const OrchestrationV2ContextHandoffJson = /* @__PURE__ */ (() =>
  OrchestrationV2ContextHandoff.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2ContextHandoffJson = typeof OrchestrationV2ContextHandoffJson.Type;

export const OrchestrationV2ContextTransferJson = /* @__PURE__ */ (() =>
  OrchestrationV2ContextTransfer.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
    consumedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2ContextTransferJson = typeof OrchestrationV2ContextTransferJson.Type;

export const OrchestrationV2ProviderTurnJson = /* @__PURE__ */ (() =>
  OrchestrationV2ProviderTurn.mapFields((fields) => ({
    ...fields,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2ProviderTurnJson = typeof OrchestrationV2ProviderTurnJson.Type;

export const OrchestrationV2RuntimeRequestJson = /* @__PURE__ */ (() =>
  OrchestrationV2RuntimeRequest.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2RuntimeRequestJson = typeof OrchestrationV2RuntimeRequestJson.Type;

export const OrchestrationV2ConversationMessageJson = /* @__PURE__ */ (() =>
  OrchestrationV2ConversationMessage.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2ConversationMessageJson =
  typeof OrchestrationV2ConversationMessageJson.Type;

export const OrchestrationV2CheckpointJson = /* @__PURE__ */ (() =>
  OrchestrationV2Checkpoint.mapFields((fields) => ({
    ...fields,
    capturedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2CheckpointJson = typeof OrchestrationV2CheckpointJson.Type;

export const OrchestrationV2TurnItemJson = /* @__PURE__ */ turnItemSchema(
  Schema.DateTimeUtcFromString,
);
export type OrchestrationV2TurnItemJson = typeof OrchestrationV2TurnItemJson.Type;

export const OrchestrationV2ProjectedTurnItemJson = /* @__PURE__ */ (() =>
  OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
    ...fields,
    item: OrchestrationV2TurnItemJson,
  })))();
export type OrchestrationV2ProjectedTurnItemJson = typeof OrchestrationV2ProjectedTurnItemJson.Type;

export const OrchestrationV2ThreadProjectionJson = /* @__PURE__ */ (() =>
  OrchestrationV2ThreadProjection.mapFields((fields) => ({
    ...fields,
    thread: OrchestrationV2AppThreadJson,
    runs: Schema.Array(OrchestrationV2RunJson),
    attempts: Schema.Array(OrchestrationV2RunAttemptJson),
    nodes: Schema.Array(OrchestrationV2ExecutionNodeJson),
    subagents: Schema.Array(OrchestrationV2SubagentJson),
    providerSessions: Schema.Array(OrchestrationV2ProviderSessionJson),
    providerThreads: Schema.Array(OrchestrationV2ProviderThreadJson),
    providerTurns: Schema.Array(OrchestrationV2ProviderTurnJson),
    runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequestJson),
    messages: Schema.Array(OrchestrationV2ConversationMessageJson),
    plans: Schema.Array(OrchestrationV2PlanArtifact),
    turnItems: turnItemArray(OrchestrationV2TurnItemJson),
    checkpointScopes: Schema.Array(OrchestrationV2CheckpointScopeJson),
    checkpoints: Schema.Array(OrchestrationV2CheckpointJson),
    contextHandoffs: Schema.Array(OrchestrationV2ContextHandoffJson),
    contextTransfers: Schema.Array(OrchestrationV2ContextTransferJson),
    visibleTurnItems: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItemJson,
      OrchestrationV2ProjectedTurnItemJson.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItemJson.members, "type"),
      })),
    ),
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2ThreadProjectionJson = typeof OrchestrationV2ThreadProjectionJson.Type;

export const OrchestrationV2PendingRuntimeRequestSummaryJson = /* @__PURE__ */ (() =>
  OrchestrationV2PendingRuntimeRequestSummary.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2PendingRuntimeRequestSummaryJson =
  typeof OrchestrationV2PendingRuntimeRequestSummaryJson.Type;

export const OrchestrationV2LatestVisibleMessageSummaryJson = /* @__PURE__ */ (() =>
  OrchestrationV2LatestVisibleMessageSummary.mapFields((fields) => ({
    ...fields,
    updatedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2LatestVisibleMessageSummaryJson =
  typeof OrchestrationV2LatestVisibleMessageSummaryJson.Type;

export const OrchestrationV2ThreadShellJson = /* @__PURE__ */ (() =>
  OrchestrationV2ThreadShell.mapFields((fields) => ({
    ...fields,
    latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummaryJson),
    latestVisibleMessage: Schema.NullOr(OrchestrationV2LatestVisibleMessageSummaryJson),
    latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
    archivedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    settledAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
    titleRegeneration: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          requestId: CommandId,
          startedAt: Schema.DateTimeUtcFromString,
        }),
      ),
    ),
    lastTitleRegeneration: Schema.optional(
      Schema.NullOr(
        OrchestrationV2LastTitleRegeneration.mapFields((fields) => ({
          ...fields,
          completedAt: Schema.DateTimeUtcFromString,
        })),
      ),
    ),
    deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  })))();
export type OrchestrationV2ThreadShellJson = typeof OrchestrationV2ThreadShellJson.Type;

export const OrchestrationV2ShellSnapshotJson = /* @__PURE__ */ (() =>
  OrchestrationV2ShellSnapshot.mapFields((fields) => ({
    ...fields,
    threads: Schema.Array(OrchestrationV2ThreadShellJson),
    archivedThreads: Schema.Array(OrchestrationV2ThreadShellJson),
  })))();
export type OrchestrationV2ShellSnapshotJson = typeof OrchestrationV2ShellSnapshotJson.Type;

export const ORCHESTRATION_V2_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  searchThreads: "orchestration.searchThreads",
  searchThread: "orchestration.searchThread",
  searchThreadStream: "orchestration.searchThreadStream",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  getThreadFamily: "orchestration.getThreadFamily",
  getThreadTitles: "orchestration.getThreadTitles",
  getThreadLinkMetadata: "orchestration.getThreadLinkMetadata",
  getWorktreeThreadIds: "orchestration.getWorktreeThreadIds",
  getOlderSettledThreads: "orchestration.getOlderSettledThreads",
  getThreadProjection: "orchestration.getThreadProjection",
  getWorkflowScript: "orchestration.getWorkflowScript",
  getNativeChildWork: "orchestration.getNativeChildWork",
  stopWorkflow: "orchestration.stopWorkflow",
  forceStopThread: "orchestration.forceStopThread",
  getTurnItem: "orchestration.getTurnItem",
  launchThread: "orchestration.launchThread",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  subscribeCommandOutput: "orchestration.subscribeCommandOutput",
  subscribePromptSuggestion: "orchestration.subscribePromptSuggestion",
} as const;

export const OrchestrationV2ThreadDetailSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    eventLogId: EventLogId,
    projection: OrchestrationV2ThreadProjection,
    /** With hasMoreHistory/cursor, this projection is a bounded window, not a complete timeline. */
    historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    hasMoreHistory: Schema.optionalKey(Schema.Boolean),
    latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
    /**
     * Set only for clients that accept a history gap: the newest turn is too long to load whole,
     * so the window holds its prompt, then the turn's latest rows. This cursor loads the rows
     * between them, newest first; `historyCursor` loads the rows before the prompt.
     */
    historyGapCursor: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type OrchestrationV2ThreadDetailSnapshot = typeof OrchestrationV2ThreadDetailSnapshot.Type;

/** Keep historyCursor opaque; resume events with afterSequence = snapshotSequence. */
export const OrchestrationV2ThreadBoundedSnapshot = /* @__PURE__ */ (() =>
  withRecordIdTable(
    Schema.Struct({
      snapshotSequence: NonNegativeInt,
      eventLogId: EventLogId,
      projection: OrchestrationV2ThreadProjection,
      historyCursor: Schema.NullOr(TrimmedNonEmptyString),
      hasMoreHistory: Schema.Boolean,
      latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
      historyGapCursor: Schema.optionalKey(TrimmedNonEmptyString),
      /**
       * Set only for clients that opted in: `projection.turnItems` omits the items
       * of local visible rows, which lead the full list. Clients must restore them
       * with `boundedSnapshotProjection` before using the projection.
       */
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
      idTable: IdTableMarker,
    }),
    () => "projection",
  ))();
export type OrchestrationV2ThreadBoundedSnapshot = typeof OrchestrationV2ThreadBoundedSnapshot.Type;

export const OrchestrationV2ThreadHistoryPage = /* @__PURE__ */ (() =>
  withRecordIdTable(
    Schema.Struct({
      snapshotSequence: NonNegativeInt,
      items: projectedTurnItemArray(
        OrchestrationV2ProjectedTurnItem,
        OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
          ...fields,
          item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
        })),
      ),
      nextCursor: Schema.NullOr(TrimmedNonEmptyString),
      hasMoreHistory: Schema.Boolean,
      /** Records of the page's subagent items, which a bounded snapshot can omit. */
      subagents: Schema.optionalKey(Schema.Array(OrchestrationV2Subagent)),
      /** Records of the page's message items, which a bounded snapshot can omit. */
      messages: Schema.optionalKey(Schema.Array(OrchestrationV2ConversationMessage)),
      /** Present when a `view=work` page honored a deferred-turn (`dt`) cursor. */
      deferredTurn: Schema.optionalKey(Schema.Literal(true)),
      /** The page ends before the request's cursor: rows between them are not in it. */
      detached: Schema.optionalKey(Schema.Literal(true)),
      /** True when the page lacks a human user turn and an earlier human user message (or human user turn, if the page already includes a human steer) exists before `nextCursor`. */
      hasEarlierUserMessage: Schema.optionalKey(Schema.Literal(true)),
      idTable: IdTableMarker,
    }),
    () => null,
  ))();
export type OrchestrationV2ThreadHistoryPage = typeof OrchestrationV2ThreadHistoryPage.Type;

export class OrchestrationV2DispatchCommandError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2DispatchCommandError>()(
      "OrchestrationV2DispatchCommandError",
      {
        commandId: CommandId,
        commandType: Schema.String,
        message: Schema.String,
        detail: Schema.optional(Schema.String),
        cause: Schema.optional(Schema.Defect()),
      },
    ))() {}

export class OrchestrationV2GetThreadProjectionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2GetThreadProjectionError>()(
      "OrchestrationV2GetThreadProjectionError",
      {
        threadId: ThreadId,
        message: Schema.String,
        cause: Schema.optional(Schema.Defect()),
      },
    ))() {}

export class OrchestrationV2ThreadLaunchError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2ThreadLaunchError>()("OrchestrationV2ThreadLaunchError", {
      commandId: CommandId,
      projectId: ProjectId,
      message: Schema.String,
      cause: Schema.optional(Schema.Defect()),
      // Nothing was created: the requested thread id belongs to another thread, so retry with a new one.
      threadIdTaken: Schema.optional(Schema.Literal(true)),
    }))() {}

export class OrchestrationV2ForceStopThreadError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2ForceStopThreadError>()(
      "OrchestrationV2ForceStopThreadError",
      {
        threadId: ThreadId,
        /** `superseded`: a newer run started since the user asked; nothing was stopped. */
        reason: Schema.optional(Schema.Literal("superseded")),
        cause: Schema.optional(Schema.Defect()),
      },
    ))()
{
  override get message(): string {
    return this.reason === "superseded"
      ? "A new turn started, so nothing was force stopped."
      : "Failed to force stop the agent.";
  }
}
