import * as Schema from "effect/Schema";
import {
  RunId,
  CheckpointId,
  IsoDateTime,
  ScheduledTaskId,
  ThreadId,
  ProviderSessionId,
  RuntimeRequestId,
  CheckpointScopeId,
  hasUnknownUnionTag,
  EventId,
  NodeId,
  RawEventId,
  NonNegativeInt,
  ProjectId,
  CommandId,
  TrimmedNonEmptyString,
  GitRefName,
  MessageId,
  GuestMessageId,
  PlanId,
  PositiveInt,
  GuestShareId,
  TurnItemId,
  ProviderThreadId,
  ProviderTurnId,
  EnvironmentId,
} from "./baseSchemas.ts";
import {
  OrchestrationV2AppThread,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2LinkedSender,
  type OrchestrationV2GoalCommand,
  type CompactionMessageFields,
  OrchestrationV2IdleCompaction,
  isCompactionCommandMessage,
  OrchestrationV2RunStatus,
  OrchestrationV2RestartCancelledBackgroundWork,
  OrchestrationV2RunOutput,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Checkpoint,
  OrchestrationV2TurnItem,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2PlanArtifact,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ThreadShell,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ShellThreadStatus,
  EventLogId,
  OrchestrationV2ShellSnapshot,
  CompactShellMarker,
  IdTableMarker,
  OrchestrationV2AppThreadJson,
  OrchestrationV2RunJson,
  OrchestrationV2RunAttemptJson,
  OrchestrationV2ExecutionNodeJson,
  OrchestrationV2SubagentJson,
  OrchestrationV2ProviderSessionJson,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2ProviderTurnJson,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
  OrchestrationV2CheckpointScopeJson,
  OrchestrationV2CheckpointJson,
  OrchestrationV2ContextHandoffJson,
  OrchestrationV2ContextTransferJson,
  OrchestrationV2ThreadReference,
  OrchestrationV2CreationFields,
  ThreadGroup,
  OrchestrationV2LinkOrigin,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2Notification,
  OrchestrationV2ProviderFailure,
  PullRequestWakeSection,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2SecretRequestDelivery,
  OrchestrationV2SecretRequestField,
  OrchestrationV2SecretRequestStatus,
  OrchestrationV2HandoffRequestStatus,
  OrchestrationV2LinkRequestStatus,
  ExistingWorkspaceLaunchStrategies,
  WorktreeLaunchStrategy,
  OrchestrationV2ThreadProjection,
  OrchestrationV2OlderSettledCount,
} from "./orchestrationV2Core.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ThreadPullRequestLink,
  ThreadPullRequestKey,
  ThreadLinkedPullRequest,
  ThreadPullRequestLinkSource,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
  PullRequestWatchUntil,
  ThreadPullRequestWatch,
} from "./threadPullRequest.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import { withCompactShellWire } from "./orchestrationV2ShellWire.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  RuntimeMode,
  ProviderInteractionMode,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  UserInputAttachments,
} from "./providerPolicy.ts";
import { ThreadToolOverrides } from "./agentTools.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ThreadTag } from "./threadTags.ts";
import { ThreadIssueKey, ThreadIssueLinkSource } from "./issue.ts";
import { ThreadTitleRegenerationOutcome } from "./threadTitle.ts";
import {
  AgentFeedbackPreview,
  AgentFeedbackTrace,
  AgentFeedbackRequestStatus,
} from "./agentFeedback.ts";
import { AuthMcpClientAccess } from "./auth.ts";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
} from "./threadSearch.ts";
import * as SchemaGetter from "effect/SchemaGetter";
import { withRecordIdTable } from "./orchestrationV2IdTable.ts";
import {
  OrchestrationGetTurnDiffInput,
  OrchestrationGetTurnDiffResult,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetFullThreadDiffResult,
} from "./checkpointDiff.ts";

export const OrchestrationV2ThreadForkSourcePoint = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("latest_stable") }),
    Schema.Struct({ type: Schema.Literal("run"), runId: RunId }),
    Schema.Struct({ type: Schema.Literal("checkpoint"), checkpointId: CheckpointId }),
  ]))();
export type OrchestrationV2ThreadForkSourcePoint = typeof OrchestrationV2ThreadForkSourcePoint.Type;

export const OrchestrationV2LimitRecoveryUpdate = /* @__PURE__ */ (() =>
  Schema.Struct({
    runId: RunId,
    resetAt: IsoDateTime,
    autoResume: Schema.optional(Schema.Boolean),
    snooze: Schema.optional(Schema.Boolean),
  }).check(
    Schema.makeFilter(
      (update) =>
        update.autoResume !== undefined ||
        update.snooze !== undefined ||
        "A recovery update must include autoResume or snooze.",
    ),
  ))();
export type OrchestrationV2LimitRecoveryUpdate = typeof OrchestrationV2LimitRecoveryUpdate.Type;

const MISSING_WORKSPACE_MESSAGE_PREFIX =
  "This thread's workspace folder no longer exists or is not a directory: ";
const LEGACY_MISSING_WORKSPACE_MESSAGE_SUFFIX =
  ". Restore the folder at this path before retrying.";

export const missingWorkspaceMessage = (cwd: string) => MISSING_WORKSPACE_MESSAGE_PREFIX + cwd;

export function missingWorkspacePath(message: string | null | undefined): string | undefined {
  if (!message?.startsWith(MISSING_WORKSPACE_MESSAGE_PREFIX)) return undefined;
  const cwd = message.slice(MISSING_WORKSPACE_MESSAGE_PREFIX.length);
  return cwd.endsWith(LEGACY_MISSING_WORKSPACE_MESSAGE_SUFFIX)
    ? cwd.slice(0, -LEGACY_MISSING_WORKSPACE_MESSAGE_SUFFIX.length)
    : cwd;
}

/** A visit changes read state only, so its event leaves the rest of the thread out. */
export const OrchestrationV2ThreadVisit = /* @__PURE__ */ (() =>
  Schema.Struct({
    lastVisitedAt: OrchestrationV2AppThread.fields.lastVisitedAt,
    opens: OrchestrationV2AppThread.fields.opens,
  }))();
export type OrchestrationV2ThreadVisit = typeof OrchestrationV2ThreadVisit.Type;

/** A thread another agent drives: a local subagent or a task delegated from a linked environment. */
export const isDelegatedAppThread = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
): boolean =>
  // MCP-launched threads store `delegatedFrom: null` at runtime, so check both absent shapes.
  thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null;

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

/**
 * Who sent a message, in a line the model reads before its text, or the text unchanged when a
 * person typed it. Providers parse slash commands and skill mentions such as `$deploy` from the
 * start of a prompt, so those stay as sent.
 */
export function withMessageSenderNote(
  message: {
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly scheduledTaskId?: ScheduledTaskId | undefined;
    readonly senderThreadId?: ThreadId | undefined;
    readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  },
  text: string,
): string {
  const agent = message.createdBy === "agent";
  const note =
    agent && message.linkedSender !== undefined
      ? `[T3 Code: the agent in T3 thread ${JSON.stringify(message.linkedSender.threadId)} on linked environment ${JSON.stringify(message.linkedSender.environmentId)} sent this message, not the user.]`
      : agent && message.senderThreadId !== undefined
        ? `[T3 Code: the agent in T3 thread ${JSON.stringify(message.senderThreadId)} sent this message, not the user.]`
        : message.scheduledTaskId !== undefined
          ? `[T3 Code: scheduled task ${JSON.stringify(message.scheduledTaskId)} sent this prompt, not the user typing in this chat.]`
          : agent && message.creationSource === "mcp"
            ? "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]"
            : undefined;
  if (note === undefined || LEADING_COMMAND.test(text)) return text;
  return text === "" ? note : `${note}\n\n${text}`;
}

/** Reads a `/goal` control message. Messages with attachments are ordinary prompts. */
export function parseGoalCommand(message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): OrchestrationV2GoalCommand | null {
  if ((message.attachments?.length ?? 0) > 0) return null;
  const match = /^\/goal(?:\s+([\s\S]*))?$/u.exec(message.text.trim());
  if (match === null) return null;
  const argument = (match[1] ?? "").trim();
  switch (argument.toLowerCase()) {
    case "":
    case "edit":
      return { type: "show" };
    case "clear":
      return { type: "clear" };
    case "pause":
      return { type: "pause" };
    case "resume":
      return { type: "resume" };
    default:
      return { type: "set", objective: argument };
  }
}

/** Why T3 Code sent this `/compact` on its own, or undefined for one someone asked for. */
export function idleCompactionOf(
  message: CompactionMessageFields,
): OrchestrationV2IdleCompaction | undefined {
  if (!isCompactionCommandMessage(message)) return undefined;
  if (message.idleCompaction !== undefined) return message.idleCompaction;
  // Servers before `idleCompaction` marked their own as agent-created.
  return message.createdBy === "agent" && message.creationSource === "server"
    ? "beforeCacheExpires"
    : undefined;
}

/** A run in any of these, held in the queue or not, makes the server refuse a user-started move. */
export const ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES = [
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2RunStatus>;

export const OrchestrationV2RunBackgroundWorkCancelled = /* @__PURE__ */ (() =>
  Schema.Struct({
    runId: RunId,
    restartCancelledBackgroundWork: Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
  }))();
export type OrchestrationV2RunBackgroundWorkCancelled =
  typeof OrchestrationV2RunBackgroundWorkCancelled.Type;

export const OrchestrationV2RunOutputSubmitted = /* @__PURE__ */ Schema.Struct({
  runId: RunId,
  output: OrchestrationV2RunOutput,
});
export type OrchestrationV2RunOutputSubmitted = typeof OrchestrationV2RunOutputSubmitted.Type;

export const OrchestrationV2ProviderSessionDetached = /* @__PURE__ */ (() =>
  Schema.Struct({
    providerSessionId: ProviderSessionId,
    detachedAt: Schema.DateTimeUtc,
    reason: Schema.optional(Schema.String),
  }))();
export type OrchestrationV2ProviderSessionDetached =
  typeof OrchestrationV2ProviderSessionDetached.Type;

/** Live questions a running provider turn waits on. A message steered into that turn never reaches them. */
export function liveQuestionRequestIds(projection: {
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "id" | "status">>;
}): Array<RuntimeRequestId> {
  const running = new Set(
    projection.providerTurns.flatMap((turn) => (turn.status === "running" ? [turn.id] : [])),
  );
  return projection.runtimeRequests.flatMap((request) =>
    request.status === "pending" &&
    request.kind === "user_input" &&
    request.responseCapability.type === "live" &&
    request.providerTurnId !== null &&
    running.has(request.providerTurnId)
      ? [request.id]
      : [],
  );
}

/** A baseline materialized by a later run has no snapshot attributable to the kept run. */
export function isIntermediateCheckpointBaseline(
  checkpoint: Pick<OrchestrationV2Checkpoint, "appRunOrdinal" | "ordinalWithinScope" | "runId">,
): boolean {
  return (
    checkpoint.appRunOrdinal === null &&
    checkpoint.runId === null &&
    checkpoint.ordinalWithinScope > 0
  );
}

export const OrchestrationV2CheckpointRollbackRequest = /* @__PURE__ */ Schema.Struct({
  scopeId: CheckpointScopeId,
  checkpointId: CheckpointId,
  requestedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2CheckpointRollbackRequest =
  typeof OrchestrationV2CheckpointRollbackRequest.Type;

const isUnknownTurnItem = /* @__PURE__ */ (() =>
  hasUnknownUnionTag(OrchestrationV2TurnItem.members, "type"))();

const OrchestrationV2EventBase = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: EventId,
    threadId: ThreadId,
    runId: Schema.optional(RunId),
    nodeId: Schema.optional(NodeId),
    driver: Schema.optional(ProviderDriverKind),
    providerInstanceId: Schema.optional(ProviderInstanceId),
    rawEventId: Schema.optional(RawEventId),
    // Ends runtime state no work is driving (restart recovery, Stop on something stale): the
    // records change, the thread's activity time does not.
    cleanup: Schema.optional(Schema.Literal(true)),
    occurredAt: Schema.DateTimeUtc,
  }))();

export const OrchestrationV2DomainEvent = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("thread.created"),
      payload: OrchestrationV2AppThread,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literals([
        "thread.archived",
        "thread.unarchived",
        "thread.deleted",
        "thread.settled",
        "thread.unsettled",
        "thread.snoozed",
        "thread.unsnoozed",
        "thread.pinned",
        "thread.auto-settle-set",
        "thread.unpinned",
        "thread.pin-reordered",
        "thread.active-reordered",
        "thread.tags-updated",
        "thread.tool-overrides-updated",
        "thread.visited",
        "thread.marked-unread",
        "thread.metadata-updated",
        "thread.pull-request-synced",
        "thread.issue-synced",
        "thread.runtime-mode-updated",
        "thread.interaction-mode-updated",
        "thread.model-selection-updated",
        "thread.provider-switched",
        "thread.guest-share-updated",
      ]),
      payload: OrchestrationV2AppThread,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("thread.pull-request-link-updated"),
      payload: ThreadPullRequestLink,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("thread.visit-recorded"),
      payload: OrchestrationV2ThreadVisit,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("run.created"),
      payload: OrchestrationV2Run,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("run.updated"),
      payload: OrchestrationV2Run,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("run.background-work-cancelled"),
      payload: OrchestrationV2RunBackgroundWorkCancelled,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("run.output-submitted"),
      payload: OrchestrationV2RunOutputSubmitted,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("run-attempt.created"),
      payload: OrchestrationV2RunAttempt,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("run-attempt.updated"),
      payload: OrchestrationV2RunAttempt,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("node.updated"),
      payload: OrchestrationV2ExecutionNode,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("subagent.updated"),
      payload: OrchestrationV2Subagent,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
      payload: OrchestrationV2ProviderSession,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("provider-session.detached"),
      payload: OrchestrationV2ProviderSessionDetached,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("provider-thread.updated"),
      payload: OrchestrationV2ProviderThread,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("provider-turn.updated"),
      payload: OrchestrationV2ProviderTurn,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("runtime-request.updated"),
      payload: OrchestrationV2RuntimeRequest,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("message.updated"),
      payload: OrchestrationV2ConversationMessage,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("turn-item.updated"),
      payload: OrchestrationV2TurnItem,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("plan.updated"),
      payload: OrchestrationV2PlanArtifact,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("checkpoint-scope.created"),
      payload: OrchestrationV2CheckpointScope,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("checkpoint.captured"),
      payload: OrchestrationV2Checkpoint,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("checkpoint.rollback-requested"),
      payload: OrchestrationV2CheckpointRollbackRequest,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("context-handoff.updated"),
      payload: OrchestrationV2ContextHandoff,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("context-transfer.created"),
      payload: OrchestrationV2ContextTransfer,
    }),
    Schema.Struct({
      ...OrchestrationV2EventBase.fields,
      type: Schema.Literal("context-transfer.updated"),
      payload: OrchestrationV2ContextTransfer,
    }),
  ]))();
export type OrchestrationV2DomainEvent = typeof OrchestrationV2DomainEvent.Type;

export const OrchestrationV2ThreadShellPatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    createdBy: Schema.optionalKey(OrchestrationV2ThreadShell.fields.createdBy),
    creationSource: Schema.optionalKey(OrchestrationV2ThreadShell.fields.creationSource),
    projectId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.projectId),
    title: Schema.optionalKey(OrchestrationV2ThreadShell.fields.title),
    providerInstanceId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.providerInstanceId),
    modelSelection: Schema.optionalKey(OrchestrationV2ThreadShell.fields.modelSelection),
    runtimeMode: Schema.optionalKey(OrchestrationV2ThreadShell.fields.runtimeMode),
    interactionMode: Schema.optionalKey(OrchestrationV2ThreadShell.fields.interactionMode),
    branch: Schema.optionalKey(OrchestrationV2ThreadShell.fields.branch),
    worktreePath: Schema.optionalKey(OrchestrationV2ThreadShell.fields.worktreePath),
    linkedPullRequest: OrchestrationV2ThreadShell.fields.linkedPullRequest,
    pullRequests: OrchestrationV2ThreadShell.fields.pullRequests,
    branchPullRequest: OrchestrationV2ThreadShell.fields.branchPullRequest,
    issues: OrchestrationV2ThreadShell.fields.issues,
    lineage: Schema.optionalKey(OrchestrationV2ThreadShell.fields.lineage),
    forkedFrom: Schema.optionalKey(OrchestrationV2ThreadShell.fields.forkedFrom),
    activeProviderThreadId: Schema.optionalKey(
      OrchestrationV2ThreadShell.fields.activeProviderThreadId,
    ),
    historyOrigin: OrchestrationV2ThreadShell.fields.historyOrigin,
    linkOrigin: OrchestrationV2ThreadShell.fields.linkOrigin,
    delegatedFrom: OrchestrationV2ThreadShell.fields.delegatedFrom,
    workflowRun: OrchestrationV2ThreadShell.fields.workflowRun,
    handoff: OrchestrationV2ThreadShell.fields.handoff,
    latestRunId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.latestRunId),
    latestRunRequestedAt: OrchestrationV2ThreadShell.fields.latestRunRequestedAt,
    latestRunStartedAt: OrchestrationV2ThreadShell.fields.latestRunStartedAt,
    latestRunCompletedAt: OrchestrationV2ThreadShell.fields.latestRunCompletedAt,
    latestRunStopRequested: OrchestrationV2ThreadShell.fields.latestRunStopRequested,
    latestRunBackgroundWake: OrchestrationV2ThreadShell.fields.latestRunBackgroundWake,
    latestRunQuiet: OrchestrationV2ThreadShell.fields.latestRunQuiet,
    activeRunId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.activeRunId),
    activityRunStartedAt: OrchestrationV2ThreadShell.fields.activityRunStartedAt,
    activityRunStatus: OrchestrationV2ThreadShell.fields.activityRunStatus,
    blockedOnThreadWait: OrchestrationV2ThreadShell.fields.blockedOnThreadWait,
    handoffBlocked: OrchestrationV2ThreadShell.fields.handoffBlocked,
    status: Schema.optionalKey(OrchestrationV2ThreadShell.fields.status),
    lastError: OrchestrationV2ThreadShell.fields.lastError,
    lastErrorClass: OrchestrationV2ThreadShell.fields.lastErrorClass,
    lastErrorCode: OrchestrationV2ThreadShell.fields.lastErrorCode,
    usageLimitResetAt: OrchestrationV2ThreadShell.fields.usageLimitResetAt,
    pendingRuntimeRequest: Schema.optionalKey(
      OrchestrationV2ThreadShell.fields.pendingRuntimeRequest,
    ),
    pendingGuestMessageCount: OrchestrationV2ThreadShell.fields.pendingGuestMessageCount,
    latestVisibleMessage: Schema.optionalKey(
      OrchestrationV2ThreadShell.fields.latestVisibleMessage,
    ),
    latestUserMessageAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.latestUserMessageAt),
    latestUserAuthoredMessageAt: OrchestrationV2ThreadShell.fields.latestUserAuthoredMessageAt,
    hasActionableProposedPlan: Schema.optionalKey(
      OrchestrationV2ThreadShell.fields.hasActionableProposedPlan,
    ),
    pendingBackgroundTasks: Schema.optionalKey(Schema.Array(OrchestrationV2PendingBackgroundTask)),
    runningSubagentCount: OrchestrationV2ThreadShell.fields.runningSubagentCount,
    providerInstanceHistory: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
    goal: OrchestrationV2ThreadShell.fields.goal,
    itemCount: Schema.optionalKey(OrchestrationV2ThreadShell.fields.itemCount),
    visibleItemCount: Schema.optionalKey(OrchestrationV2ThreadShell.fields.visibleItemCount),
    createdAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.createdAt),
    updatedAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.updatedAt),
    archivedAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.archivedAt),
    settledOverride: Schema.optionalKey(OrchestrationV2ThreadShell.fields.settledOverride),
    settledAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.settledAt),
    unsettledAt: OrchestrationV2ThreadShell.fields.unsettledAt,
    snoozedUntil: OrchestrationV2ThreadShell.fields.snoozedUntil,
    snoozedAt: OrchestrationV2ThreadShell.fields.snoozedAt,
    limitRecovery: OrchestrationV2ThreadShell.fields.limitRecovery,
    pinnedAt: OrchestrationV2ThreadShell.fields.pinnedAt,
    autoSettleDisabledAt: OrchestrationV2ThreadShell.fields.autoSettleDisabledAt,
    pinOrderKey: OrchestrationV2ThreadShell.fields.pinOrderKey,
    activeOrderKey: OrchestrationV2ThreadShell.fields.activeOrderKey,
    activeOrderAt: OrchestrationV2ThreadShell.fields.activeOrderAt,
    tags: OrchestrationV2ThreadShell.fields.tags,
    group: OrchestrationV2ThreadShell.fields.group,
    toolOverrides: OrchestrationV2ThreadShell.fields.toolOverrides,
    lastVisitedAt: OrchestrationV2ThreadShell.fields.lastVisitedAt,
    opens: OrchestrationV2ThreadShell.fields.opens,
    titleRegeneration: OrchestrationV2ThreadShell.fields.titleRegeneration,
    lastTitleRegeneration: OrchestrationV2ThreadShell.fields.lastTitleRegeneration,
    deletedAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.deletedAt),
  } satisfies Record<Exclude<keyof typeof OrchestrationV2ThreadShell.fields, "id">, unknown>))();
export type OrchestrationV2ThreadShellPatch = typeof OrchestrationV2ThreadShellPatch.Type;

const LIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = /* @__PURE__ */ new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * A subagent child that can still need the user or hold its parent. Shells that omit idle children
 * keep these, so every reader of live child rows (pending requests, working parents, background
 * work) still finds them.
 */
export function isLiveSubagentShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "status" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    (thread.activityRunStatus ?? null) !== null ||
    LIVE_SHELL_STATUSES.has(thread.status) ||
    thread.pendingRuntimeRequest !== null ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0
  );
}

export const OrchestrationV2ShellStreamItemBase = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("synchronized"),
      /** Verified replay high-water sequence caught up through before live events. */
      throughSequence: Schema.optionalKey(NonNegativeInt),
      eventLogId: EventLogId,
    }),
    /**
     * The only item of a resume the server cannot replay when the client asked for
     * `httpSnapshotFallback`: load the HTTP snapshot and subscribe again from its cursor.
     */
    Schema.Struct({
      kind: Schema.Literal("snapshot-required"),
    }),
    Schema.Struct({
      kind: Schema.Literal("cursor"),
      sequence: NonNegativeInt,
    }),
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      snapshot: OrchestrationV2ShellSnapshot,
      resolvedRepositoryIdentityRoots: Schema.optionalKey(Schema.Array(Schema.String)),
      compactShell: CompactShellMarker,
      idTable: IdTableMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("project.updated"),
      sequence: NonNegativeInt,
      project: OrchestrationProjectShell,
      compactShell: CompactShellMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("project.removed"),
      sequence: NonNegativeInt,
      projectId: ProjectId,
    }),
    Schema.Struct({
      kind: Schema.Literal("thread.updated"),
      sequence: NonNegativeInt,
      location: Schema.Literals(["active", "archive"]),
      thread: OrchestrationV2ThreadShell,
      compactShell: CompactShellMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("thread.patched"),
      sequence: NonNegativeInt,
      location: Schema.Literals(["active", "archive"]),
      threadId: ThreadId,
      patch: OrchestrationV2ThreadShellPatch,
    }),
    Schema.Struct({
      kind: Schema.Literal("thread.removed"),
      sequence: NonNegativeInt,
      location: Schema.Literals(["active", "archive"]),
      threadId: ThreadId,
    }),
  ]))();

export const withCompactShellStreamItemWire = <S extends Schema.Top>(schema: S) =>
  withCompactShellWire(schema, (item) => {
    switch (item.kind) {
      case "snapshot":
        return {
          kind: "snapshot",
          key: "snapshot",
          emptyArrays: ["projects", "threads", "archivedThreads"],
        };
      case "thread.updated":
        return { kind: "thread", key: "thread" };
      case "project.updated":
        return { kind: "project", key: "project" };
      default:
        return undefined;
    }
  });

export const OrchestrationV2ShellStreamItem = /* @__PURE__ */ withCompactShellStreamItemWire(
  OrchestrationV2ShellStreamItemBase,
);
export type OrchestrationV2ShellStreamItem = typeof OrchestrationV2ShellStreamItem.Type;

export const OrchestrationV2StoredEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    sequence: NonNegativeInt,
    commandId: Schema.NullOr(CommandId),
    event: OrchestrationV2DomainEvent,
  }))();
export type OrchestrationV2StoredEvent = typeof OrchestrationV2StoredEvent.Type;

export const OrchestrationV2ThreadVisitJson = /* @__PURE__ */ (() =>
  Schema.Struct({
    lastVisitedAt: OrchestrationV2AppThreadJson.fields.lastVisitedAt,
    opens: OrchestrationV2AppThreadJson.fields.opens,
  }))();

export const OrchestrationV2ProviderSessionDetachedJson = /* @__PURE__ */ (() =>
  OrchestrationV2ProviderSessionDetached.mapFields((fields) => ({
    ...fields,
    detachedAt: Schema.DateTimeUtcFromString,
  })))();
export type OrchestrationV2ProviderSessionDetachedJson =
  typeof OrchestrationV2ProviderSessionDetachedJson.Type;

export const OrchestrationV2CheckpointRollbackRequestJson = /* @__PURE__ */ (() =>
  OrchestrationV2CheckpointRollbackRequest.mapFields((fields) => ({
    ...fields,
    requestedAt: Schema.DateTimeUtcFromString,
  })))();

const OrchestrationV2JsonEventBaseFields = /* @__PURE__ */ (() =>
  ({
    ...OrchestrationV2EventBase.fields,
    occurredAt: Schema.DateTimeUtcFromString,
  }) as const)();

export const OrchestrationV2DomainEventJson = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("thread.created"),
      payload: OrchestrationV2AppThreadJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literals([
        "thread.archived",
        "thread.unarchived",
        "thread.deleted",
        "thread.settled",
        "thread.unsettled",
        "thread.snoozed",
        "thread.unsnoozed",
        "thread.pinned",
        "thread.auto-settle-set",
        "thread.unpinned",
        "thread.pin-reordered",
        "thread.active-reordered",
        "thread.tags-updated",
        "thread.tool-overrides-updated",
        "thread.visited",
        "thread.marked-unread",
        "thread.pull-request-synced",
        "thread.issue-synced",
        "thread.metadata-updated",
        "thread.runtime-mode-updated",
        "thread.interaction-mode-updated",
        "thread.model-selection-updated",
        "thread.provider-switched",
        "thread.guest-share-updated",
      ]),
      payload: OrchestrationV2AppThreadJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("thread.pull-request-link-updated"),
      payload: ThreadPullRequestLink,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("thread.visit-recorded"),
      payload: OrchestrationV2ThreadVisitJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("run.created"),
      payload: OrchestrationV2RunJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("run.updated"),
      payload: OrchestrationV2RunJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("run.background-work-cancelled"),
      payload: OrchestrationV2RunBackgroundWorkCancelled,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("run.output-submitted"),
      payload: OrchestrationV2RunOutputSubmitted,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("run-attempt.created"),
      payload: OrchestrationV2RunAttemptJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("run-attempt.updated"),
      payload: OrchestrationV2RunAttemptJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("node.updated"),
      payload: OrchestrationV2ExecutionNodeJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("subagent.updated"),
      payload: OrchestrationV2SubagentJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
      payload: OrchestrationV2ProviderSessionJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("provider-session.detached"),
      payload: OrchestrationV2ProviderSessionDetachedJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("provider-thread.updated"),
      payload: OrchestrationV2ProviderThreadJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("provider-turn.updated"),
      payload: OrchestrationV2ProviderTurnJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("runtime-request.updated"),
      payload: OrchestrationV2RuntimeRequestJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("message.updated"),
      payload: OrchestrationV2ConversationMessageJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("turn-item.updated"),
      payload: OrchestrationV2TurnItemJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("plan.updated"),
      payload: OrchestrationV2PlanArtifact,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("checkpoint-scope.created"),
      payload: OrchestrationV2CheckpointScopeJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("checkpoint.captured"),
      payload: OrchestrationV2CheckpointJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("checkpoint.rollback-requested"),
      payload: OrchestrationV2CheckpointRollbackRequestJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("context-handoff.updated"),
      payload: OrchestrationV2ContextHandoffJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("context-transfer.created"),
      payload: OrchestrationV2ContextTransferJson,
    }),
    Schema.Struct({
      ...OrchestrationV2JsonEventBaseFields,
      type: Schema.Literal("context-transfer.updated"),
      payload: OrchestrationV2ContextTransferJson,
    }),
  ]))();
export type OrchestrationV2DomainEventJson = typeof OrchestrationV2DomainEventJson.Type;

export const OrchestrationV2Command = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("thread.stop"),
      commandId: CommandId,
      threadId: ThreadId,
      reason: Schema.optional(Schema.String),
      stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
      /**
       * False when the caller stops the thread's delegated tasks itself, as the server's tree walks
       * do under their caller's dispatch limit. Otherwise Stop also stops every task under the thread.
       */
      stopDelegatedTasks: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.create"),
      ...OrchestrationV2CreationFields,
      commandId: CommandId,
      threadId: ThreadId,
      projectId: ProjectId,
      title: TrimmedNonEmptyString,
      titleRenamed: Schema.optional(Schema.Boolean),
      modelSelection: ModelSelection,
      runtimeMode: RuntimeMode,
      interactionMode: ProviderInteractionMode,
      branch: Schema.NullOr(GitRefName),
      worktreePath: Schema.NullOr(TrimmedNonEmptyString),
      toolOverrides: Schema.optional(ThreadToolOverrides),
      reviewPullRequest: Schema.optional(
        Schema.Struct({
          ...ThreadPullRequestKey.fields,
          url: TrimmedNonEmptyString,
        }),
      ),
      /** The group the new thread starts in. Ignored while Thread groups is off. */
      group: Schema.optional(ThreadGroup),
      /** Only the server sets this; a client's thread.create never carries one. */
      linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
      /** Only the server sets this, with `linkOrigin`, for a linked environment's delegated task. */
      delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
      /** Only the server sets this, for a thread another thread's agent launched. */
      launchedFrom: Schema.optional(OrchestrationV2ThreadReference),
      /** Only the server sets this, for a thread that is a workflow run's agent step. */
      workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
      importedNativeThread: Schema.optional(
        Schema.Struct({
          ref: Schema.Struct({
            driver: ProviderDriverKind,
            nativeId: TrimmedNonEmptyString,
            strength: Schema.Literal("strong"),
          }),
          metadata: Schema.optional(OrchestrationV2ProviderThreadNativeMetadata),
        }),
      ),
      /**
       * Only the server sets this. The thread and its first run commit together, so no client sees
       * the thread idle before its run exists. The run waits for `workspaceStrategy` when given one.
       */
      initialMessage: Schema.optional(
        Schema.Struct({
          messageId: MessageId,
          text: Schema.String,
          attachments: Schema.Array(ChatAttachment),
          context: Schema.optional(OrchestrationMessageContext),
          titleSeed: Schema.optional(TrimmedNonEmptyString),
          scheduledTaskId: Schema.optional(ScheduledTaskId),
          senderThreadId: Schema.optional(ThreadId),
          linkedSender: Schema.optional(OrchestrationV2LinkedSender),
          outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
          workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
        }),
      ),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.archive"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.guest-share.close"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.guest-message.dismiss"),
      commandId: CommandId,
      threadId: ThreadId,
      guestMessageId: GuestMessageId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.unarchive"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.delete"),
      commandId: CommandId,
      threadId: ThreadId,
      /** Delete only a thread with no runs and no messages; otherwise succeed without a change. */
      onlyIfUnused: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.settle"),
      commandId: CommandId,
      threadId: ThreadId,
      expectedLatestRunId: Schema.optional(RunId),
      settledAt: Schema.optional(Schema.DateTimeUtc),
    }),
    /** Rejects changes since snapshotAt to preserve user actions. */
    Schema.Struct({
      type: Schema.Literal("thread.auto-settle"),
      commandId: CommandId,
      threadId: ThreadId,
      snapshotAt: Schema.DateTimeUtc,
      settledAt: Schema.optional(Schema.DateTimeUtc),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.unsettle"),
      commandId: CommandId,
      threadId: ThreadId,
      reason: Schema.Literal("user"),
      // Undo of a settle restores the Active anchor it cleared instead of moving the thread to the top.
      restoreUnsettledAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.snooze"),
      commandId: CommandId,
      threadId: ThreadId,
      snoozedUntil: IsoDateTime,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.unsnooze"),
      commandId: CommandId,
      threadId: ThreadId,
      reason: Schema.Literal("user"),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.auto-settle.set"),
      commandId: CommandId,
      threadId: ThreadId,
      enabled: Schema.Boolean,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pin"),
      commandId: CommandId,
      threadId: ThreadId,
      orderKey: Schema.optional(TrimmedNonEmptyString),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.unpin"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.tag.set"),
      commandId: CommandId,
      threadId: ThreadId,
      tag: ThreadTag,
      tagged: Schema.Boolean,
    }),
    Schema.Struct({
      /** Joins a group (object) or leaves it (null). Rejected when the thread is not in `expectedGroup`. */
      type: Schema.Literal("thread.group.set"),
      commandId: CommandId,
      threadId: ThreadId,
      group: Schema.NullOr(ThreadGroup),
      expectedGroup: Schema.optional(Schema.NullOr(ThreadGroup)),
    }),
    Schema.Struct({
      /** Replaces the thread's tool switches; the next turn starts a session with them. */
      type: Schema.Literal("thread.tool-overrides.set"),
      commandId: CommandId,
      threadId: ThreadId,
      toolOverrides: ThreadToolOverrides,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pin.reorder"),
      commandId: CommandId,
      threadId: ThreadId,
      orderKey: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.active.reorder"),
      commandId: CommandId,
      threadId: ThreadId,
      orderKey: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.visit"),
      commandId: CommandId,
      threadId: ThreadId,
      visitedAt: IsoDateTime,
      // The user opened the thread, as opposed to new activity on an open one.
      // Older servers ignore both fields and only move the read watermark.
      opened: Schema.optional(Schema.Boolean),
      searchQuery: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.mark-unread"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.metadata.update"),
      commandId: CommandId,
      threadId: ThreadId,
      title: Schema.optional(TrimmedNonEmptyString),
      regenerateTitle: Schema.optional(Schema.Boolean),
      branch: Schema.optional(Schema.NullOr(GitRefName)),
      worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
      expectedWorktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
      expectedBranch: Schema.optional(Schema.NullOr(GitRefName)),
      /** Queue the next run in the same commit as the workspace change. */
      continuation: Schema.optional(
        Schema.Union([
          Schema.Struct({
            messageId: MessageId,
            text: Schema.String,
            resumeRunId: Schema.optionalKey(RunId),
          }),
          Schema.Struct({ messageId: MessageId, resumeRunId: RunId }),
        ]),
      ),
      /** Reject unless no message or run has landed on this thread. */
      expectedEmpty: Schema.optional(Schema.Boolean),
      limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecoveryUpdate)),
      /** Link (object) or unlink (null) a pull request; absent leaves it unchanged. */
      linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pull-request.link"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadPullRequestKey.fields,
      url: TrimmedNonEmptyString,
      source: ThreadPullRequestLinkSource,
      repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pull-request.unlink"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadPullRequestKey.fields,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pull-request-link.sync"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadPullRequestKey.fields,
      /** The host's own address for the pull request, when it differs from the link's. */
      url: Schema.optional(TrimmedNonEmptyString),
      snapshot: ThreadPullRequestSnapshot,
      stack: Schema.NullOr(ThreadPullRequestStack),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.issue.link"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadIssueKey.fields,
      projectId: ProjectId,
      url: TrimmedNonEmptyString,
      displayKey: TrimmedNonEmptyString,
      title: TrimmedNonEmptyString,
      source: ThreadIssueLinkSource,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.issue.unlink"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadIssueKey.fields,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pull-request.watch"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadPullRequestKey.fields,
      watching: Schema.Boolean,
      /** With `watching`, sets how long the watch holds its thread; absent keeps the current one. */
      until: Schema.optional(PullRequestWatchUntil),
      /** Whether CI was pending with no failure yet when the watch started, so any failure is news. */
      checksPending: Schema.optional(Schema.Boolean),
      /**
       * With `watching`, the start time of the link's last ended watch (null: none) when the caller
       * looked. A stopped link whose last ended watch differs was stopped since, and stays stopped.
       */
      expectedEndedWatch: Schema.optional(Schema.NullOr(IsoDateTime)),
      link: Schema.optional(
        Schema.Struct({
          url: TrimmedNonEmptyString,
          source: ThreadPullRequestLinkSource,
          repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
        }),
      ),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pull-request.sync"),
      commandId: CommandId,
      threadId: ThreadId,
      projectId: ProjectId,
      snapshotSequence: NonNegativeInt,
      expected: Schema.Struct({
        workspaceRoot: TrimmedNonEmptyString,
        branch: Schema.NullOr(GitRefName),
        worktreePath: Schema.NullOr(TrimmedNonEmptyString),
        linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
        branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
      }),
      branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
      linkedPullRequest: Schema.optional(ThreadLinkedPullRequest),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.title.regeneration.complete"),
      commandId: CommandId,
      threadId: ThreadId,
      requestId: CommandId,
      title: Schema.optional(TrimmedNonEmptyString),
      outcome: Schema.optional(ThreadTitleRegenerationOutcome),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.runtime-mode.set"),
      commandId: CommandId,
      threadId: ThreadId,
      runtimeMode: RuntimeMode,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.interaction-mode.set"),
      commandId: CommandId,
      threadId: ThreadId,
      interactionMode: ProviderInteractionMode,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.model-selection.set"),
      commandId: CommandId,
      threadId: ThreadId,
      modelSelection: ModelSelection,
    }),
    Schema.Struct({
      type: Schema.Literal("provider-session.detach"),
      commandId: CommandId,
      threadId: ThreadId,
      providerSessionId: ProviderSessionId,
      reason: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      type: Schema.Literal("message.dispatch"),
      notification: Schema.optional(OrchestrationV2Notification),
      /** Sends this pending guest message; the server uses the guest's text, not `text`. */
      guestMessageId: Schema.optional(GuestMessageId),
      ...OrchestrationV2CreationFields,
      scheduledTaskId: Schema.optional(ScheduledTaskId),
      senderThreadId: Schema.optional(ThreadId),
      linkedSender: Schema.optional(OrchestrationV2LinkedSender),
      idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
      /** Start a new provider session without the thread's earlier context. Never steers. */
      freshContext: Schema.optional(Schema.Boolean),
      /** Asks the run for a result as data matching this JSON Schema. Never steers. */
      outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
      commandId: CommandId,
      threadId: ThreadId,
      messageId: MessageId,
      text: Schema.String,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
      titleSeed: Schema.optional(TrimmedNonEmptyString),
      modelSelection: Schema.optional(ModelSelection),
      sourcePlanRef: Schema.optional(Schema.Struct({ threadId: ThreadId, planId: PlanId })),
      restartContinuationOfRunId: Schema.optional(RunId),
      usageLimitContinuationOfRunId: Schema.optional(RunId),
      manualContinuationOfRunId: Schema.optional(RunId),
      steerFollowUpOfRunId: Schema.optional(RunId),
      steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
      usageLimitRecoveryRequestId: Schema.optional(CommandId),
      deliveryIntent: Schema.optional(Schema.Literals(["auto", "steer", "restart"])),
      explicitQueue: Schema.optional(Schema.Literal(true)),
      delegatedCompletion: Schema.optional(
        Schema.Struct({
          parentRunId: RunId,
          generation: PositiveInt,
          taskIds: Schema.Array(NodeId),
        }),
      ),
      dispatchMode: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("defer_start"),
          workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
        }),
        Schema.Struct({ type: Schema.Literal("steer_active"), targetRunId: RunId }),
        Schema.Struct({ type: Schema.Literal("restart_active"), targetRunId: RunId }),
        Schema.Struct({ type: Schema.Literal("queue_after_active") }),
        Schema.Struct({ type: Schema.Literal("start_immediately") }),
      ]),
    }),
    Schema.Struct({
      type: Schema.Literal("prepared-run.release"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
    }),
    Schema.Struct({
      type: Schema.Literal("notification.delivery.accept"),
      commandId: CommandId,
      threadId: ThreadId,
      messageId: MessageId,
    }),
    Schema.Struct({
      type: Schema.Literal("prepared-run.progress"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      phase: Schema.Literals(["worktree", "setup"]),
    }),
    Schema.Struct({
      type: Schema.Literal("prepared-run.fail"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      failure: OrchestrationV2ProviderFailure,
    }),
    Schema.Struct({
      type: Schema.Literal("prepared-run.retry"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
    }),
    Schema.Struct({
      type: Schema.Literal("subagent.stop"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      subagentId: NodeId,
    }),
    Schema.Struct({
      type: Schema.Literal("run.interrupt"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      reason: Schema.optional(Schema.String),
      stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
      holdQueue: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      type: Schema.Literal("queued-message.promote-to-steer"),
      commandId: CommandId,
      threadId: ThreadId,
      queuedRunId: RunId,
      targetRunId: RunId,
      /** A scheduled task's own promotion: refused unless it steers the turn as is. */
      unattended: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      type: Schema.Literal("queue.resume"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    Schema.Struct({
      type: Schema.Literal("queued-run.start"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
    }),
    Schema.Struct({
      type: Schema.Literal("queued-run.reorder"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      beforeRunId: Schema.NullOr(RunId),
    }),
    Schema.Struct({
      type: Schema.Literal("queued-run.cancel"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
    }),
    Schema.Struct({
      type: Schema.Literal("queued-run.edit"),
      modelSelection: Schema.optional(ModelSelection),
      context: Schema.optional(OrchestrationMessageContext),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      text: Schema.String,
      // Replaces all attachments; absent preserves them for older clients editing text.
      attachments: Schema.optional(Schema.Array(ChatAttachment)),
    }),
    Schema.Struct({
      type: Schema.Literal("runtime-request.respond"),
      commandId: CommandId,
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      decision: Schema.optional(ProviderApprovalDecision),
      feedback: Schema.optional(Schema.String),
      answers: Schema.optional(ProviderUserInputAnswers),
      /** Applies only when a message-mode answer starts a turn on an idle thread. */
      modelSelection: Schema.optional(ModelSelection),
      attachmentsByQuestionId: Schema.optional(UserInputAttachments),
      /** Who answered, stamped by the server. Absent when the responder is unknown. */
      createdBy: Schema.optional(OrchestrationV2Actor),
      creationSource: Schema.optional(OrchestrationV2CreationSource),
      answeredBy: Schema.optional(OrchestrationV2ThreadReference),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.user-input.dismiss"),
      commandId: CommandId,
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    }),
    Schema.Struct({
      type: Schema.Literal("checkpoint.rollback"),
      restoreFiles: Schema.optional(Schema.Boolean),
      commandId: CommandId,
      threadId: ThreadId,
      scopeId: CheckpointScopeId,
      checkpointId: CheckpointId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.fork"),
      ...OrchestrationV2CreationFields,
      commandId: CommandId,
      sourceThreadId: ThreadId,
      targetThreadId: ThreadId,
      sourcePoint: OrchestrationV2ThreadForkSourcePoint,
      title: Schema.optional(TrimmedNonEmptyString),
      sideChat: Schema.optional(Schema.Boolean),
      createdAt: Schema.optional(Schema.DateTimeUtc),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.merge_back"),
      ...OrchestrationV2CreationFields,
      commandId: CommandId,
      sourceThreadId: ThreadId,
      targetThreadId: ThreadId,
      sourcePoint: OrchestrationV2ThreadForkSourcePoint,
      createdAt: Schema.optional(Schema.DateTimeUtc),
    }),
    Schema.Struct({
      type: Schema.Literal("delegated_task.request"),
      ...OrchestrationV2CreationFields,
      commandId: CommandId,
      parentThreadId: ThreadId,
      parentRunId: RunId,
      parentNodeId: NodeId,
      task: TrimmedNonEmptyString,
      title: Schema.optional(TrimmedNonEmptyString),
      modelSelection: ModelSelection,
      runtimeMode: RuntimeMode,
      interactionMode: ProviderInteractionMode,
      workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
      // Defaults to settled_only; fire-and-forget wakes require always.
      completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
      createdAt: Schema.optional(Schema.DateTimeUtc),
    }),
    Schema.Struct({
      type: Schema.Literal("delegated_task.wake-policy"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      taskId: NodeId,
      completionWake: Schema.Literals(["always", "settled_only"]),
    }),
    Schema.Struct({
      type: Schema.Literal("delegated_task.completion-delivery.acknowledge"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      taskId: NodeId,
      observedByRunId: Schema.NullOr(RunId),
    }),
    Schema.Struct({
      type: Schema.Literal("delegated_task.completion-delivery.dispose"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      taskId: NodeId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.created.record"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      parentRunId: RunId,
      parentNodeId: NodeId,
      targetThreadId: ThreadId,
      targetRunId: Schema.NullOr(RunId),
    }),

    Schema.Struct({
      type: Schema.Literal("provider.switch"),
      commandId: CommandId,
      threadId: ThreadId,
      modelSelection: ModelSelection,
    }),
  ]))();
export type OrchestrationV2Command = typeof OrchestrationV2Command.Type;

// Excluded from dispatchCommand so only the server can send these.
const OrchestrationV2InternalCommand = /* @__PURE__ */ (() =>
  Schema.Union([
    // The server issues this after checking the value against the run's declared schema.
    Schema.Struct({
      type: Schema.Literal("run.output.submit"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      value: Schema.Json,
    }),
    // Guest share commands the server issues after checking T3 Connect and the guest token.
    Schema.Struct({
      type: Schema.Literal("thread.guest-share.open"),
      commandId: CommandId,
      threadId: ThreadId,
      shareId: GuestShareId,
      host: TrimmedNonEmptyString,
      expiresAt: IsoDateTime,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.guest-share.redeem"),
      commandId: CommandId,
      threadId: ThreadId,
      shareId: GuestShareId,
      guestName: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.guest-message.submit"),
      commandId: CommandId,
      threadId: ThreadId,
      shareId: GuestShareId,
      guestMessageId: GuestMessageId,
      text: Schema.String,
      attachments: Schema.optional(Schema.Array(ChatAttachment)),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.workspace.move"),
      commandId: CommandId,
      threadId: ThreadId,
      projectId: ProjectId,
      worktreePath: Schema.NullOr(TrimmedNonEmptyString),
      expectedProjectId: ProjectId,
      expectedWorktreePath: Schema.NullOr(TrimmedNonEmptyString),
    }),
    /** Moves a thread to a project rooted at the folder it already works in, so its cwd never changes. */
    Schema.Struct({
      type: Schema.Literal("thread.project.adopt-folder"),
      commandId: CommandId,
      threadId: ThreadId,
      projectId: ProjectId,
    }),
    /**
     * After a push, the thread's watches forget whether their checks were running, since the push
     * can start new ones. Applied to the watches as they are then, so no earlier read overwrites them.
     */
    Schema.Struct({
      type: Schema.Literal("thread.pull-request-watch.checks-reopen"),
      commandId: CommandId,
      threadId: ThreadId,
      /** A push may change the head. A CI rerun keeps it. */
      afterPush: Schema.optional(Schema.Literal(true)),
    }),
    Schema.Struct({
      type: Schema.Literal("thread.pull-request-watch.sync"),
      commandId: CommandId,
      threadId: ThreadId,
      ...ThreadPullRequestKey.fields,
      startedAt: IsoDateTime,
      watch: Schema.NullOr(ThreadPullRequestWatch),
      /**
       * The watch's `checksPending` when this read started. A push that clears it during the read
       * makes the read's answer describe the old head, so the cleared answer stays.
       */
      checksPendingBefore: Schema.optional(Schema.Boolean),
      /** A second push can replace the first while checks are still unanswered. */
      pushedAtBefore: Schema.optional(IsoDateTime),
      /** With `watch: null`, the state the ended watch keeps instead of its last saved one. */
      endedWatch: Schema.optional(ThreadPullRequestWatch),
      /** More watches of this thread recorded together, which `wake` also reports on. */
      others: Schema.optional(
        Schema.Array(
          Schema.Struct({
            ...ThreadPullRequestKey.fields,
            startedAt: IsoDateTime,
            watch: Schema.NullOr(ThreadPullRequestWatch),
            checksPendingBefore: Schema.optional(Schema.Boolean),
            pushedAtBefore: Schema.optional(IsoDateTime),
            endedWatch: Schema.optional(ThreadPullRequestWatch),
            includesRemarks: Schema.optional(Schema.Boolean),
          }),
        ),
      ),
      wake: Schema.optional(
        Schema.Struct({
          messageId: MessageId,
          text: Schema.String,
          notification: OrchestrationV2Notification,
          /** Comments stay worth reading after a push, so the wake outlives a newer head. */
          includesRemarks: Schema.optional(Schema.Boolean),
          /** With `others`, each pull request's own part, in the same order. */
          sections: Schema.optional(Schema.Array(PullRequestWakeSection)),
        }),
      ),
    }),
    /**
     * Lifts the fence from a thread that was moved here over a link below full access. Internal:
     * only a user of this environment may, and no MCP caller can send it.
     */
    Schema.Struct({
      type: Schema.Literal("thread.link-origin.adopt"),
      commandId: CommandId,
      threadId: ThreadId,
    }),
    /**
     * Sets where a thread is in a move to a linked environment, or clears it
     * (`handoff: null`). Moving to `pending` or `departing` requires none in
     * progress, and `departing` requires no live or queued run, so a turn and
     * a move never overlap. `expected` is the state this transition is from.
     */
    Schema.Struct({
      type: Schema.Literal("thread.handoff.update"),
      commandId: CommandId,
      threadId: ThreadId,
      expected: Schema.NullOr(Schema.Literals(["pending", "departing", "departed", "failed"])),
      handoff: Schema.NullOr(OrchestrationV2ThreadHandoff),
      acceptRequestId: Schema.optional(TurnItemId),
    }),
    /**
     * Records a delegated task that runs in a linked environment: the task, its
     * node and its turn item on the parent, as `delegated_task.request` does,
     * without a child thread here. `remoteChild` is the thread already launched
     * there. The ids derive from `commandId`, so a retry records nothing new.
     */
    Schema.Struct({
      type: Schema.Literal("delegated_task.remote.request"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      parentRunId: RunId,
      parentNodeId: NodeId,
      task: TrimmedNonEmptyString,
      title: Schema.optional(TrimmedNonEmptyString),
      driver: ProviderDriverKind,
      modelSelection: ModelSelection,
      remoteChild: OrchestrationV2RemoteTaskChild,
      completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
      /** Its run there is queued: the task is pending until `delegated_task.remote.start`. */
      queued: Schema.optional(Schema.Boolean),
    }),
    /** The queued run there of a pending remote task started: the task runs. */
    Schema.Struct({
      type: Schema.Literal("delegated_task.remote.start"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      taskId: NodeId,
    }),
    /**
     * Completes a delegated task that ran in a linked environment, with what its
     * thread there ended as. The parent wakes exactly as for a child here. A
     * task that already has a result keeps it; `stoppedThere` is still recorded,
     * and without it (a Stop or cancel here) the task owes a stop there instead.
     */
    Schema.Struct({
      type: Schema.Literal("delegated_task.remote.complete"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      taskId: NodeId,
      status: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
      result: Schema.String,
      executedModel: Schema.optional(Schema.String),
      remoteResultRunId: Schema.optional(RunId),
      /**
       * `ran-out`: the run there ended by itself; `stopped`: a stop from here reached it. Either
       * sets `remoteChild.stoppedThere` on a task this report completes. On a task already
       * cancelled or stopped here only `stopped` does, since a run that ended by itself leaves
       * the stop owed for whatever follows it.
       */
      stoppedThere: Schema.optional(Schema.Literals(["ran-out", "stopped"])),
      /** The stop generation this report acknowledges; absent for the original unnumbered stop. */
      stopCount: Schema.optional(NonNegativeInt),
    }),
    /**
     * Owes a stop to the thread there of a remote task that already has its result, as Stop on
     * a parent stops a finished child here. The task keeps its status, result and completion
     * delivery; its follower sends the stop and reports it with `delegated_task.remote.complete`.
     */
    Schema.Struct({
      type: Schema.Literal("delegated_task.remote.stop"),
      commandId: CommandId,
      parentThreadId: ThreadId,
      taskId: NodeId,
    }),
    Schema.Struct({
      type: Schema.Literal("checkpoint.rollback.fail"),
      commandId: CommandId,
      threadId: ThreadId,
      requestId: CommandId,
      message: TrimmedNonEmptyString,
    }),
    /** Delivering the answer to request `requestId` failed on its last attempt. */
    Schema.Struct({
      type: Schema.Literal("runtime-request.delivery.fail"),
      commandId: CommandId,
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    }),
    /** The provider did not confirm a Stop of this turn in time. */
    Schema.Struct({
      type: Schema.Literal("thread.interrupt.unresponsive"),
      commandId: CommandId,
      threadId: ThreadId,
      providerThreadId: ProviderThreadId,
      providerTurnId: ProviderTurnId,
    }),
    Schema.Struct({
      type: Schema.Literal("thread.background-work.settle"),
      commandId: CommandId,
      threadId: ThreadId,
      providerThreadId: ProviderThreadId,
      providerTurnId: ProviderTurnId,
      /** Replaces the Stop's own reason on the result, as Force stop does. */
      reason: Schema.optional(Schema.String),
      subagent: Schema.optional(
        Schema.Struct({
          id: NodeId,
          stoppedAt: Schema.DateTimeUtc,
          outcome: Schema.Struct({
            status: Schema.Literals(["completed", "failed", "cancelled"]),
            completedAt: Schema.DateTimeUtc,
            result: Schema.NullOr(Schema.String),
          }),
        }),
      ),
    }),
    /**
     * Internal so no client can mark a request saved without the value being
     * stored.
     */
    Schema.Struct({
      type: Schema.Literal("secret_request.record"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      nodeId: NodeId,
      turnItemId: TurnItemId,
      label: TrimmedNonEmptyString,
      reason: Schema.String,
      url: Schema.optional(Schema.String),
      placeholder: Schema.optional(Schema.String),
      delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
      fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
      secretStatus: OrchestrationV2SecretRequestStatus,
    }),
    /** Internal so no client can mark a report sent without it being stored and sent. */
    Schema.Struct({
      type: Schema.Literal("feedback_request.record"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      nodeId: NodeId,
      turnItemId: TurnItemId,
      preview: AgentFeedbackPreview,
      conversationTrace: Schema.optionalKey(AgentFeedbackTrace),
      feedbackStatus: AgentFeedbackRequestStatus,
    }),
    /** Internal so no client can mark a move accepted without the move starting. */
    Schema.Struct({
      type: Schema.Literal("handoff_request.record"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      nodeId: NodeId,
      turnItemId: TurnItemId,
      environmentId: Schema.optional(EnvironmentId),
      label: Schema.optional(Schema.String),
      projectId: Schema.optional(ProjectId),
      continuationPrompt: Schema.optional(Schema.String),
      handoffStatus: OrchestrationV2HandoffRequestStatus,
      acceptedEnvironmentId: Schema.optional(EnvironmentId),
      acceptedLabel: Schema.optional(Schema.String),
    }),
    /**
     * Records or updates a link an agent asked the user to make. Internal so no
     * client can mark a request linked without the link being made.
     */
    Schema.Struct({
      type: Schema.Literal("link_request.record"),
      commandId: CommandId,
      threadId: ThreadId,
      runId: RunId,
      nodeId: NodeId,
      turnItemId: TurnItemId,
      url: Schema.optional(TrimmedNonEmptyString),
      reason: Schema.String,
      environmentId: Schema.optional(EnvironmentId),
      label: Schema.optional(Schema.String),
      hint: Schema.optional(Schema.String),
      requestedAccess: Schema.optional(AuthMcpClientAccess),
      linkStatus: OrchestrationV2LinkRequestStatus,
      linkedEnvironmentId: Schema.optional(EnvironmentId),
      linkedLabel: Schema.optional(Schema.String),
      linkedAccess: Schema.optional(AuthMcpClientAccess),
      failure: Schema.optional(Schema.String),
      /**
       * Cards still being answered when this one linked. Their own answers end
       * them, so the link leaves them open; never stored on a card.
       */
      answeringTurnItemIds: Schema.optional(Schema.Array(TurnItemId)),
      /** Tells the agent how the card ended, in the same commit that closes it. */
      wake: Schema.optional(
        Schema.Struct({
          messageId: MessageId,
          text: Schema.String,
          notification: OrchestrationV2Notification,
        }),
      ),
    }),
  ]))();
export type OrchestrationV2InternalCommand = typeof OrchestrationV2InternalCommand.Type;

export type OrchestrationV2ServerCommand = OrchestrationV2Command | OrchestrationV2InternalCommand;

export const OrchestrationV2SubscribeCommandOutputInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
});
export type OrchestrationV2SubscribeCommandOutputInput =
  typeof OrchestrationV2SubscribeCommandOutputInput.Type;

/** Unpersisted stream for expanded rows: replace resets the bounded tail, append extends it, and running:false ends it.
 * Feed both through @t3tools/shared/terminalOutput appendTerminalOutput to preserve cursor and style escapes. */
export const OrchestrationV2CommandOutputFrame = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literals(["replace", "append"]),
    text: Schema.String,
    /** The provider returned a preview. Null when the saved path is unavailable. */
    savedOutputPath: Schema.optional(Schema.NullOr(Schema.String)),
    /** Earlier output was dropped to keep the tail bounded. */
    truncated: Schema.Boolean,
    running: Schema.Boolean,
  }))();
export type OrchestrationV2CommandOutputFrame = typeof OrchestrationV2CommandOutputFrame.Type;

export class OrchestrationV2CommandOutputError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2CommandOutputError>()("OrchestrationV2CommandOutputError", {
      threadId: ThreadId,
      message: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))() {}

export const OrchestrationV2SubscribePromptSuggestionInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
});

/** Unpersisted predicted next prompt for the run that produced it; null when there is none. */
export const OrchestrationV2PromptSuggestion = /* @__PURE__ */ (() =>
  Schema.NullOr(Schema.Struct({ runId: RunId, text: Schema.String })))();
export type OrchestrationV2PromptSuggestion = typeof OrchestrationV2PromptSuggestion.Type;

export const OrchestrationV2GetArchivedShellSnapshotInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    compactShell: Schema.optionalKey(Schema.Boolean),
    compactIds: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2GetArchivedShellSnapshotInput =
  typeof OrchestrationV2GetArchivedShellSnapshotInput.Type;

export const OrchestrationV2ArchivedShellSnapshot = /* @__PURE__ */ (() =>
  withCompactShellWire(
    Schema.Struct({
      schemaVersion: PositiveInt,
      snapshotSequence: NonNegativeInt,
      projects: Schema.Array(OrchestrationProjectShell),
      threads: Schema.Array(OrchestrationV2ThreadShell),
      compactShell: CompactShellMarker,
      idTable: IdTableMarker,
    }),
    () => ({
      kind: "snapshot",
      key: null,
      emptyArrays: ["projects", "threads"],
    }),
  ))();
export type OrchestrationV2ArchivedShellSnapshot = typeof OrchestrationV2ArchivedShellSnapshot.Type;

export const OrchestrationV2ThreadLaunchInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    commandId: CommandId,
    creationSource: Schema.optional(OrchestrationV2CreationSource),
    threadId: Schema.optional(ThreadId),
    reuseExistingThread: Schema.optional(Schema.Boolean),
    projectId: ProjectId,
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    workspaceStrategy: Schema.Union([
      ...ExistingWorkspaceLaunchStrategies,
      WorktreeLaunchStrategy.mapFields((fields) => ({
        ...fields,
        baseRef: Schema.optionalKey(GitRefName),
        plainProjectBaseRef: Schema.optionalKey(GitRefName),
      })),
    ]),
    /** The group a new thread starts in. Ignored for an existing thread or while Thread groups is off. */
    group: Schema.optional(ThreadGroup),
    initialMessage: Schema.optional(
      Schema.Struct({
        messageId: Schema.optional(MessageId),
        text: Schema.String,
        context: Schema.optional(OrchestrationMessageContext),
        attachments: Schema.Array(ChatAttachment),
      }),
    ),
  }))();
export type OrchestrationV2ThreadLaunchInput = typeof OrchestrationV2ThreadLaunchInput.Type;

export const OrchestrationV2ThreadLaunchResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    projection: OrchestrationV2ThreadProjection,
    resumed: Schema.Boolean,
    /** The initial message's commit sequence. Older servers omit it. */
    sequence: Schema.optionalKey(NonNegativeInt),
  }))();
export type OrchestrationV2ThreadLaunchResult = typeof OrchestrationV2ThreadLaunchResult.Type;

export const OrchestrationV2DispatchCommandResult = /* @__PURE__ */ Schema.Struct({
  sequence: NonNegativeInt,
});
export type OrchestrationV2DispatchCommandResult = typeof OrchestrationV2DispatchCommandResult.Type;

const OrchestrationV2ProjectionRecordField = /* @__PURE__ */ Schema.Literals([
  "runs",
  "attempts",
  "nodes",
  "subagents",
  "providerSessions",
  "providerThreads",
  "providerTurns",
  "runtimeRequests",
  "messages",
  "plans",
  "turnItems",
  "checkpointScopes",
  "checkpoints",
  "contextHandoffs",
  "contextTransfers",
]);

export const OrchestrationV2GetThreadProjectionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    acceptPrunedOffWindowMessages: Schema.optionalKey(Schema.Boolean),
    /** Optional record slices to load alongside `thread`; omitted loads the bounded snapshot. */
    fields: Schema.optionalKey(Schema.Array(OrchestrationV2ProjectionRecordField)),
    /** Narrow `"subagents"` to one subagent when `fields` includes it. */
    subagentId: Schema.optionalKey(NodeId),
    /** Omit checkpoint file arrays when callers only resolve checkpoint IDs and ordinals. */
    omitCheckpointFiles: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2GetThreadProjectionInput =
  typeof OrchestrationV2GetThreadProjectionInput.Type;

export const OrchestrationV2SubscribeShellInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    afterSequence: Schema.optionalKey(NonNegativeInt),
    eventLogId: EventLogId,
    /**
     * With `afterSequence`, a gap the server cannot replay answers `snapshot-required` instead of
     * a socket snapshot, which clients without transport compression download over gzip HTTP.
     */
    httpSnapshotFallback: Schema.optionalKey(Schema.Literal(true)),
    /**
     * The `projectIdentities` of the HTTP snapshot whose cursor is `afterSequence`, when the client
     * changed nothing since. A resume that still has the same identities does not resend them.
     */
    knownProjectIdentities: Schema.optionalKey(Schema.String),
    requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
    /**
     * Snapshots leave out idle subagent children; read them with `getThreadFamily`. Send only to
     * servers that advertise `shellThreadFamilies`.
     */
    omitIdleSubagents: Schema.optionalKey(Schema.Boolean),
    /**
     * Snapshots leave out older settled threads and count them in `olderSettled`; read them with
     * `getOlderSettledThreads`. Send only to servers that advertise `shellOlderSettled`.
     */
    omitOlderSettled: Schema.optionalKey(Schema.Boolean),
    /** Encodes shell rows without default/derived fields on snapshots and thread/project updates. */
    compactShell: Schema.optionalKey(Schema.Boolean),
    /** Interns repeated shell IDs, paths, and model identifiers in snapshot responses. */
    compactIds: Schema.optionalKey(Schema.Boolean),
    /** Accepts `cursor` sequence heartbeats and sparse `thread.patched` deltas on the stream. */
    acceptShellDeltas: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2SubscribeShellInput = typeof OrchestrationV2SubscribeShellInput.Type;

export const OrchestrationV2GetThreadFamilyInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    compactShell: Schema.optionalKey(Schema.Boolean),
    compactIds: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2GetThreadFamilyInput = typeof OrchestrationV2GetThreadFamilyInput.Type;

/**
 * The active threads that share the requested thread's `lineage.rootThreadId`: the root, its
 * forks, and their whole subagent trees, in any run state. An unknown thread has an empty family;
 * a deleted one still names its root.
 */
export const OrchestrationV2ThreadFamily = /* @__PURE__ */ (() =>
  withCompactShellWire(
    Schema.Struct({
      snapshotSequence: NonNegativeInt,
      threads: Schema.Array(OrchestrationV2ThreadShell),
      compactShell: CompactShellMarker,
      idTable: IdTableMarker,
    }),
    () => ({
      kind: "snapshot",
      key: null,
      emptyArrays: ["threads"],
    }),
  ))();
export type OrchestrationV2ThreadFamily = typeof OrchestrationV2ThreadFamily.Type;

export const OrchestrationV2GetThreadTitlesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadIds: Schema.Array(ThreadId),
  }))();

/** Titles of the requested threads that exist, archived ones included. Deleted and unknown ids are absent. */
export const OrchestrationV2ThreadTitles = /* @__PURE__ */ Schema.Record(ThreadId, Schema.String);

export const OrchestrationV2ThreadLinkMetadata = /* @__PURE__ */ (() =>
  Schema.Struct({
    title: Schema.String,
    projectId: Schema.NullOr(ProjectId),
  }))();
export type OrchestrationV2ThreadLinkMetadata = typeof OrchestrationV2ThreadLinkMetadata.Type;

export const OrchestrationV2GetWorktreeThreadIdsInput = /* @__PURE__ */ Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
});
export type OrchestrationV2GetWorktreeThreadIdsInput =
  typeof OrchestrationV2GetWorktreeThreadIdsInput.Type;

/**
 * The client's thread search, limited to `projectIds` when given (older servers ignore it). With
 * `olderSettledBefore`, the result also carries the rows of the best matching threads settled
 * before it, which shells that omit older settled threads leave out. Send that and the other extra
 * keys only to servers that advertise `shellOlderSettled`.
 */
export const OrchestrationV2SearchThreadsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...OrchestrationSearchThreadsInput.fields,
    olderSettledBefore: Schema.optionalKey(IsoDateTime),
    projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
    /** The client's name for this environment, which its own ranking also matches. */
    environmentLabel: Schema.optionalKey(Schema.String),
    /** Skips message search, for pickers that match titles only. */
    titlesOnly: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2SearchThreadsInput = typeof OrchestrationV2SearchThreadsInput.Type;

export const OrchestrationV2SearchThreadsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...OrchestrationSearchThreadsResult.fields,
    snapshotSequence: Schema.optionalKey(NonNegativeInt),
    threads: Schema.optionalKey(Schema.Array(OrchestrationV2ThreadShell)),
  }))();
export type OrchestrationV2SearchThreadsResult = typeof OrchestrationV2SearchThreadsResult.Type;

/** Where a page of older settled threads starts: below this settle time, then after this id. */
export const OrchestrationV2OlderSettledCursor = /* @__PURE__ */ (() =>
  Schema.Struct({
    settledAt: IsoDateTime,
    threadId: Schema.optionalKey(ThreadId),
  }))();
export type OrchestrationV2OlderSettledCursor = typeof OrchestrationV2OlderSettledCursor.Type;

export const OrchestrationV2GetOlderSettledThreadsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    before: OrchestrationV2OlderSettledCursor,
    /** Every project when absent. */
    projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
    /** 0 reads only the counts. */
    limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 })),
    compactShell: Schema.optionalKey(Schema.Boolean),
    compactIds: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2GetOlderSettledThreadsInput =
  typeof OrchestrationV2GetOlderSettledThreadsInput.Type;

/**
 * Older settled threads below the cursor, newest settle first (`settledAt` desc, then id asc). A
 * `limit: 0` read fills `counts` instead: the older settled threads below the cursor per project,
 * as `OrchestrationV2OlderSettledThreads.counts` count them. A cursor without an id is strict.
 */
export const OrchestrationV2OlderSettledThreadsPage = /* @__PURE__ */ (() =>
  withCompactShellWire(
    Schema.Struct({
      snapshotSequence: NonNegativeInt,
      threads: Schema.Array(OrchestrationV2ThreadShell),
      counts: Schema.Array(OrchestrationV2OlderSettledCount),
      compactShell: CompactShellMarker,
      idTable: IdTableMarker,
    }),
    () => ({
      kind: "snapshot",
      key: null,
      emptyArrays: ["threads", "counts"],
    }),
  ))();
export type OrchestrationV2OlderSettledThreadsPage =
  typeof OrchestrationV2OlderSettledThreadsPage.Type;

/** Active and archived threads on a worktree path or in a folder inside it, including subagent children a shell may leave out. */
export const OrchestrationV2WorktreeThreadIds = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadIds: Schema.Array(ThreadId),
  }))();
export type OrchestrationV2WorktreeThreadIds = typeof OrchestrationV2WorktreeThreadIds.Type;

export const OrchestrationV2SubscribeThreadInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    afterSequence: Schema.optionalKey(NonNegativeInt),
    eventLogId: EventLogId,
    requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
    acceptBoundedSnapshot: Schema.optionalKey(Schema.Boolean),
    acceptDeferredWork: Schema.optionalKey(Schema.Boolean),
    acceptDeferredTurns: Schema.optionalKey(Schema.Boolean),
    acceptCompactTurnItems: Schema.optionalKey(Schema.Boolean),
    /** The client restores `*Omitted` bodies from records it already holds. */
    acceptDedupedBodies: Schema.optionalKey(Schema.Boolean),
    acceptCompactIds: Schema.optionalKey(Schema.Boolean),
    /** The client applies incremental text-delta items for streaming text, reasoning, and plans. */
    acceptTextDeltas: Schema.optionalKey(Schema.Boolean),
    /** The client accepts preview-only collapsed reasoning, settled subagent, and checkpoint turn items and fetches full bodies via `getTurnItem`. */
    acceptCompactItemBodies: Schema.optionalKey(Schema.Boolean),
    /** The client accepts bounded snapshots that omit off-window completed assistant messages. */
    acceptPrunedOffWindowMessages: Schema.optionalKey(Schema.Boolean),
    /** The client draws history gaps, so a bounded snapshot may carry `historyGapCursor`. */
    acceptHistoryGap: Schema.optionalKey(Schema.Boolean),
  }))();
export type OrchestrationV2SubscribeThreadInput = typeof OrchestrationV2SubscribeThreadInput.Type;

const knownDomainEventTypes: ReadonlySet<string> = /* @__PURE__ */ (() =>
  new Set(
    OrchestrationV2DomainEvent.members.flatMap((member) => {
      const type = member.fields.type;
      return "literals" in type ? type.literals : [type.literal];
    }),
  ))();

export function isKnownOrchestrationV2EventType(type: string): boolean {
  return knownDomainEventTypes.has(type);
}

// Skip unknown event or turn-item types while advancing the resume cursor.
const OrchestrationV2UnknownThreadStreamEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("event"),
    sequence: NonNegativeInt,
    event: Schema.Struct({
      type: Schema.String,
      payload: Schema.optional(Schema.Unknown),
    }).check(
      Schema.makeFilter(
        (event) =>
          !knownDomainEventTypes.has(event.type) ||
          (event.type === "turn-item.updated" && isUnknownTurnItem(event.payload)) ||
          "A known event type must decode in full.",
      ),
    ),
  }).pipe(
    Schema.decodeTo(
      Schema.Struct({
        kind: Schema.Literal("unknown-event"),
        sequence: NonNegativeInt,
        eventType: Schema.String,
      }),
      {
        decode: SchemaGetter.transform((item) => ({
          kind: "unknown-event" as const,
          sequence: item.sequence,
          eventType: item.event.type,
        })),
        encode: SchemaGetter.forbidden(() => "Servers never send unknown thread events."),
      },
    ),
  ))();

const OrchestrationV2ThreadTextDelta = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("text-delta"),
      sequence: NonNegativeInt,
      target: Schema.Literal("message"),
      id: MessageId,
      mirrorItemId: Schema.optionalKey(TurnItemId),
      offset: NonNegativeInt,
      chunk: Schema.String,
      occurredAt: Schema.DateTimeUtc,
      updatedAt: Schema.optionalKey(Schema.DateTimeUtc),
      mirrorUpdatedAt: Schema.optionalKey(Schema.DateTimeUtc),
      done: Schema.optionalKey(Schema.Literal(true)),
    }),
    Schema.Struct({
      kind: Schema.Literal("text-delta"),
      sequence: NonNegativeInt,
      target: Schema.Literal("turn-item"),
      id: TurnItemId,
      offset: NonNegativeInt,
      chunk: Schema.String,
      occurredAt: Schema.DateTimeUtc,
      updatedAt: Schema.optionalKey(Schema.DateTimeUtc),
      done: Schema.optionalKey(Schema.Literal(true)),
    }),
    Schema.Struct({
      kind: Schema.Literal("text-delta"),
      sequence: NonNegativeInt,
      target: Schema.Literal("plan"),
      id: PlanId,
      mirrorItemId: Schema.optionalKey(TurnItemId),
      offset: NonNegativeInt,
      chunk: Schema.String,
      occurredAt: Schema.DateTimeUtc,
      mirrorUpdatedAt: Schema.optionalKey(Schema.DateTimeUtc),
    }),
  ]))();
export type OrchestrationV2ThreadTextDelta = typeof OrchestrationV2ThreadTextDelta.Type;

export const OrchestrationV2ThreadStreamItem = /* @__PURE__ */ (() =>
  withRecordIdTable(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("synchronized"),
        eventLogId: EventLogId,
      }),
      Schema.Struct({
        kind: Schema.Literal("snapshot"),
        snapshotSequence: NonNegativeInt,
        projection: OrchestrationV2ThreadProjection,
        historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
        hasMoreHistory: Schema.optionalKey(Schema.Boolean),
        latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
        historyGapCursor: Schema.optionalKey(TrimmedNonEmptyString),
        turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
        /** For linked thread views that opt in to reusing an unchanged snapshot. */
        snapshotHash: Schema.optionalKey(Schema.String),
        idTable: IdTableMarker,
      }),
      Schema.Struct({
        kind: Schema.Literal("event"),
        sequence: NonNegativeInt,
        event: OrchestrationV2DomainEvent,
      }),
      ...OrchestrationV2ThreadTextDelta.members,
      OrchestrationV2UnknownThreadStreamEvent,
    ]),
    (item) => (item.kind === "snapshot" ? "projection" : undefined),
  ))();
export type OrchestrationV2ThreadStreamItem = typeof OrchestrationV2ThreadStreamItem.Type;

export class OrchestrationV2GetShellSnapshotError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2GetShellSnapshotError>()(
      "OrchestrationV2GetShellSnapshotError",
      {
        message: Schema.String,
        cause: Schema.optional(Schema.Defect()),
      },
    ))() {}

export const OrchestrationV2StopWorkflowInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
  subagentId: NodeId,
});
export type OrchestrationV2StopWorkflowInput = typeof OrchestrationV2StopWorkflowInput.Type;

export class OrchestrationV2StopWorkflowError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2StopWorkflowError>()("OrchestrationV2StopWorkflowError", {
      threadId: ThreadId,
      subagentId: NodeId,
      reason: Schema.Literals(["not-running", "unsupported", "unavailable", "stop-failed"]),
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    switch (this.reason) {
      case "not-running":
        return "This workflow is no longer running.";
      case "unsupported":
        return "This provider cannot stop a workflow.";
      case "unavailable":
        return "This workflow has no live provider task.";
      case "stop-failed":
        return "Failed to stop the workflow.";
    }
  }
}

export const OrchestrationV2ForceStopThreadInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    /** The run the user saw ignore Stop; Force stop refuses once a newer run has started. */
    runId: Schema.optionalKey(RunId),
  }))();
export type OrchestrationV2ForceStopThreadInput = typeof OrchestrationV2ForceStopThreadInput.Type;

export const OrchestrationV2ForceStopThreadResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    /**
     * `killed`: its own agent processes were killed. `released`: its provider session was torn
     * down (killing the agent's process group) or handed to its newer run. `releasing`: teardown
     * continues on the server. `shared`: the agent process also works for `sharedWithThreadIds`,
     * so only this thread's turn was ended.
     */
    outcome: Schema.Literals(["killed", "released", "releasing", "shared"]),
    sharedWithThreadIds: Schema.Array(ThreadId),
  }))();
export type OrchestrationV2ForceStopThreadResult = typeof OrchestrationV2ForceStopThreadResult.Type;

export const OrchestrationV2GetWorkflowScriptInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
  scriptPath: TrimmedNonEmptyString,
});
export type OrchestrationV2GetWorkflowScriptInput =
  typeof OrchestrationV2GetWorkflowScriptInput.Type;

export const OrchestrationV2GetWorkflowScriptResult = /* @__PURE__ */ Schema.Struct({
  scriptPath: TrimmedNonEmptyString,
  contents: Schema.String,
  truncated: Schema.Boolean,
});
export type OrchestrationV2GetWorkflowScriptResult =
  typeof OrchestrationV2GetWorkflowScriptResult.Type;

/** Names a provider-native subagent's child thread. */
export const OrchestrationV2GetNativeChildWorkInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationV2GetNativeChildWorkInput =
  typeof OrchestrationV2GetNativeChildWorkInput.Type;

export const OrchestrationV2NativeChildStep = /* @__PURE__ */ (() =>
  Schema.Struct({
    index: NonNegativeInt,
    type: Schema.String,
    status: Schema.NullOr(Schema.String),
    text: Schema.NullOr(Schema.String),
    toolCalls: Schema.Array(Schema.Struct({ name: Schema.String, input: Schema.String })),
  }))();
export type OrchestrationV2NativeChildStep = typeof OrchestrationV2NativeChildStep.Type;

/** Read-only: native children cannot take messages. */
export const OrchestrationV2NativeChildWork = /* @__PURE__ */ (() =>
  Schema.Struct({
    conversationId: TrimmedNonEmptyString,
    role: Schema.String,
    prompt: Schema.String,
    /** Null when the provider has no readable transcript for this child. */
    steps: Schema.NullOr(Schema.Array(OrchestrationV2NativeChildStep)),
    /** Earlier steps were left out to keep the read bounded. */
    truncated: Schema.Boolean,
  }))();
export type OrchestrationV2NativeChildWork = typeof OrchestrationV2NativeChildWork.Type;

/** Empty when the provider's records do not prove which children the subagent launched. */
export const OrchestrationV2GetNativeChildWorkResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    children: Schema.Array(OrchestrationV2NativeChildWork),
  }))();
export type OrchestrationV2GetNativeChildWorkResult =
  typeof OrchestrationV2GetNativeChildWorkResult.Type;

export class OrchestrationV2GetNativeChildWorkError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2GetNativeChildWorkError>()(
      "OrchestrationV2GetNativeChildWorkError",
      {
        threadId: ThreadId,
        cause: Schema.optional(Schema.Defect()),
      },
    ))()
{
  override get message(): string {
    return "Failed to read the subagent's work.";
  }
}

const WORKFLOW_FILE_ERROR_MESSAGES = {
  "invalid-path": "Workflow files must be absolute paths with the expected extension.",
  "root-unavailable": "Workflow file root unavailable.",
  "not-found": "Workflow file not found.",
  "outside-root": "Path is outside the workflow files root.",
  "wrong-extension": "Resolved file has the wrong extension.",
  "not-regular-file": "Workflow file is not a regular file.",
  "changed-during-read": "Workflow file changed between resolution and open.",
  "read-failed": "Workflow file read failed.",
} as const;

export class OrchestrationWorkflowFileError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationWorkflowFileError>()("OrchestrationWorkflowFileError", {
      reason: Schema.Literals([
        "invalid-path",
        "root-unavailable",
        "not-found",
        "outside-root",
        "wrong-extension",
        "not-regular-file",
        "changed-during-read",
        "read-failed",
      ]),
      path: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return WORKFLOW_FILE_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationV2GetTurnItemInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    itemId: TurnItemId,
    revision: Schema.optional(Schema.String),
  }))();
export type OrchestrationV2GetTurnItemInput = typeof OrchestrationV2GetTurnItemInput.Type;

export const OrchestrationV2GetTurnItemResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    item: Schema.NullOr(OrchestrationV2TurnItem),
  }))();
export type OrchestrationV2GetTurnItemResult = typeof OrchestrationV2GetTurnItemResult.Type;

const WORKFLOW_SCRIPT_ERROR_MESSAGES = {
  "invalid-path": "Workflow scripts must be absolute .js paths.",
  "root-unavailable": "Script root unavailable.",
  "not-found": "Script not found.",
  "outside-root": "Script path is outside the workflow scripts root.",
  "not-js": "Resolved script is not a .js file.",
  "not-regular-file": "Script is not a regular file.",
  "changed-during-read": "Script changed between resolution and open.",
  "read-failed": "Script read failed.",
} as const;

export class OrchestrationGetWorkflowScriptError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationGetWorkflowScriptError>()(
      "OrchestrationGetWorkflowScriptError",
      {
        reason: Schema.Literals([
          "invalid-path",
          "root-unavailable",
          "not-found",
          "outside-root",
          "not-js",
          "not-regular-file",
          "changed-during-read",
          "read-failed",
        ]),
        scriptPath: Schema.String,
        cause: Schema.optional(Schema.Defect()),
      },
    ))()
{
  override get message(): string {
    return WORKFLOW_SCRIPT_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationV2SearchThreadInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    theme: Schema.optionalKey(Schema.Literals(["dark", "light"])),
    /** Provider whose catalog supplies skill labels when `skills` is omitted; defaults to the thread's provider. */
    providerInstanceId: Schema.optionalKey(ProviderInstanceId),
    skills: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          name: Schema.String.check(Schema.isMaxLength(200)),
          displayName: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
        }),
      ).check(Schema.isMaxLength(1_000)),
    ),
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    /** The client's translation of an answered card's "None selected" label; English when omitted. */
    noneSelectedLabel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    index: Schema.optionalKey(NonNegativeInt),
    offset: Schema.optionalKey(Schema.Int),
    start: Schema.optionalKey(
      Schema.Struct({
        entryId: TrimmedNonEmptyString,
        occurrence: NonNegativeInt,
        /**
         * The text around the hit to start at, as a message search snippet shows
         * it. Find starts at the entry's hit that reads most like it instead of
         * at `occurrence`, which older servers still use.
         */
        near: Schema.optionalKey(
          Schema.Struct({
            before: Schema.String.check(Schema.isMaxLength(256)),
            after: Schema.String.check(Schema.isMaxLength(256)),
          }),
        ),
      }),
    ),
  }))();
export type OrchestrationV2SearchThreadInput = typeof OrchestrationV2SearchThreadInput.Type;

export const OrchestrationV2ThreadFindMatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    entryId: TrimmedNonEmptyString,
    runId: Schema.NullOr(RunId),
    occurrence: NonNegativeInt,
  }))();
export const OrchestrationV2SearchThreadResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    complete: Schema.optionalKey(Schema.Boolean),
    snapshotSequence: NonNegativeInt,
    totalMatches: NonNegativeInt,
    activeIndex: NonNegativeInt,
    match: Schema.NullOr(OrchestrationV2ThreadFindMatch),
    navigation: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          entryId: TrimmedNonEmptyString,
          runId: Schema.NullOr(RunId),
          startIndex: NonNegativeInt,
          count: NonNegativeInt,
        }),
      ).check(Schema.isMaxLength(17)),
    ),
  }))();
export type OrchestrationV2SearchThreadResult = typeof OrchestrationV2SearchThreadResult.Type;

export class OrchestrationV2SearchThreadError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<OrchestrationV2SearchThreadError>()("OrchestrationV2SearchThreadError", {
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Could not search this thread. Please retry.";
  }
}

export const OrchestrationV2RpcSchemas = /* @__PURE__ */ (() =>
  ({
    searchThread: {
      input: OrchestrationV2SearchThreadInput,
      output: OrchestrationV2SearchThreadResult,
    },
    dispatchCommand: {
      input: OrchestrationV2Command,
      output: OrchestrationV2DispatchCommandResult,
    },
    getTurnDiff: {
      input: OrchestrationGetTurnDiffInput,
      output: OrchestrationGetTurnDiffResult,
    },
    getFullThreadDiff: {
      input: OrchestrationGetFullThreadDiffInput,
      output: OrchestrationGetFullThreadDiffResult,
    },
    getArchivedShellSnapshot: {
      input: OrchestrationV2GetArchivedShellSnapshotInput,
      output: OrchestrationV2ArchivedShellSnapshot,
    },
    getThreadFamily: {
      input: OrchestrationV2GetThreadFamilyInput,
      output: OrchestrationV2ThreadFamily,
    },
    getThreadTitles: {
      input: OrchestrationV2GetThreadTitlesInput,
      output: OrchestrationV2ThreadTitles,
    },
    getThreadLinkMetadata: {
      input: OrchestrationV2GetThreadTitlesInput,
      output: Schema.Record(ThreadId, OrchestrationV2ThreadLinkMetadata),
    },
    getWorktreeThreadIds: {
      input: OrchestrationV2GetWorktreeThreadIdsInput,
      output: OrchestrationV2WorktreeThreadIds,
    },
    getOlderSettledThreads: {
      input: OrchestrationV2GetOlderSettledThreadsInput,
      output: OrchestrationV2OlderSettledThreadsPage,
    },
    getThreadProjection: {
      input: OrchestrationV2GetThreadProjectionInput,
      output: OrchestrationV2ThreadProjection,
    },
    stopWorkflow: {
      input: OrchestrationV2StopWorkflowInput,
      output: Schema.Void,
    },
    forceStopThread: {
      input: OrchestrationV2ForceStopThreadInput,
      output: OrchestrationV2ForceStopThreadResult,
    },
    getWorkflowScript: {
      input: OrchestrationV2GetWorkflowScriptInput,
      output: OrchestrationV2GetWorkflowScriptResult,
    },
    getNativeChildWork: {
      input: OrchestrationV2GetNativeChildWorkInput,
      output: OrchestrationV2GetNativeChildWorkResult,
    },
    getTurnItem: {
      input: OrchestrationV2GetTurnItemInput,
      output: OrchestrationV2GetTurnItemResult,
    },
    launchThread: {
      input: OrchestrationV2ThreadLaunchInput,
      output: OrchestrationV2ThreadLaunchResult,
    },
    subscribeShell: {
      input: OrchestrationV2SubscribeShellInput,
      output: OrchestrationV2ShellStreamItem,
    },
    subscribeThread: {
      input: OrchestrationV2SubscribeThreadInput,
      output: OrchestrationV2ThreadStreamItem,
    },
    subscribeCommandOutput: {
      input: OrchestrationV2SubscribeCommandOutputInput,
      output: OrchestrationV2CommandOutputFrame,
    },
    subscribePromptSuggestion: {
      input: OrchestrationV2SubscribePromptSuggestionInput,
      output: OrchestrationV2PromptSuggestion,
    },
  }) as const)();

export const ProviderReplayEntry = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("expect_outbound"),
      label: Schema.optional(TrimmedNonEmptyString),
      frame: Schema.Unknown,
    }),
    Schema.Struct({
      type: Schema.Literal("emit_inbound"),
      label: Schema.optional(TrimmedNonEmptyString),
      frame: Schema.Unknown,
      afterMs: Schema.optional(NonNegativeInt),
    }),
    Schema.Struct({
      type: Schema.Literal("runtime_exit"),
      status: Schema.Literals(["success", "error", "cancelled"]),
      error: Schema.optional(Schema.Unknown),
    }),
  ]))();
export type ProviderReplayEntry = typeof ProviderReplayEntry.Type;

export const ProviderReplayTranscript = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: TrimmedNonEmptyString,
    protocol: TrimmedNonEmptyString,
    version: TrimmedNonEmptyString,
    scenario: TrimmedNonEmptyString,
    metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    entries: Schema.Array(ProviderReplayEntry),
  }))();
export type ProviderReplayTranscript = typeof ProviderReplayTranscript.Type;

export const ProviderReplayTranscriptHeader = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal("transcript_start"),
    provider: TrimmedNonEmptyString,
    protocol: TrimmedNonEmptyString,
    version: TrimmedNonEmptyString,
    scenario: TrimmedNonEmptyString,
    metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }))();
export type ProviderReplayTranscriptHeader = typeof ProviderReplayTranscriptHeader.Type;

export const ProviderReplayNdjsonRecord = /* @__PURE__ */ Schema.Union([
  ProviderReplayTranscriptHeader,
  ProviderReplayEntry,
]);
export type ProviderReplayNdjsonRecord = typeof ProviderReplayNdjsonRecord.Type;
