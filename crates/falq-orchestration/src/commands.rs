//! All 60 Client + 23 Internal Orchestration V2 Commands, 5 Dispatch Modes, and `DispatchModeLimit`.

use falq_types::{CommandId, InteractionMode, ProjectId, RunId, RuntimeMode, ThreadId, TurnId};
use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumCount, EnumString};
use ts_rs::TS;
use utoipa::ToSchema;

/// All 5 message dispatch modes supported by Falq orchestration.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display,
    EnumString, EnumCount, TS, ToSchema,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum DispatchMode {
    #[default]
    Send,
    Queue,
    Steer,
    Interrupt,
    PlanApprove,
}

/// Caller or administrator ceiling enforced under the per-thread exclusive command lock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DispatchModeLimit {
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
}

/// Which mode axis violated [`DispatchModeLimit`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ModeLimitAxis {
    Runtime,
    Interaction,
}

/// Administrator `limits.maxRuntimeMode` ceiling (T3 `DispatchModeLimit.ts` parity).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeModeCeiling {
    pub organization: String,
    pub max_runtime_mode: RuntimeMode,
}

/// Checks whether `requested` exceeds `limit`, returning the offending axis if refused.
#[must_use]
pub const fn exceeded_dispatch_mode_limit(
    limit: DispatchModeLimit,
    requested: DispatchModeLimit,
) -> Option<ModeLimitAxis> {
    if requested.runtime_mode.rank() > limit.runtime_mode.rank() {
        return Some(ModeLimitAxis::Runtime);
    }
    let req_inter = match requested.interaction_mode {
        InteractionMode::Plan => 0u8,
        InteractionMode::Default => 1u8,
    };
    let lim_inter = match limit.interaction_mode {
        InteractionMode::Plan => 0u8,
        InteractionMode::Default => 1u8,
    };
    if req_inter > lim_inter {
        Some(ModeLimitAxis::Interaction)
    } else {
        None
    }
}

/// Lowers `limit.runtime_mode` to `ceiling.max_runtime_mode` when it would exceed it.
#[must_use]
pub const fn narrow_to_ceiling(
    limit: Option<DispatchModeLimit>,
    ceiling: Option<&RuntimeModeCeiling>,
) -> Option<DispatchModeLimit> {
    match (limit, ceiling) {
        (Some(lim), Some(ceil)) => Some(DispatchModeLimit {
            runtime_mode: lim.runtime_mode.clamp(ceil.max_runtime_mode),
            interaction_mode: lim.interaction_mode,
        }),
        (Some(lim), None) => Some(lim),
        (None, _) => None,
    }
}

/// Envelope passed to `orchestration.dispatchCommand` with idempotency & CAS concurrency fields.
#[derive(Clone, Debug, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationCommandEnvelope {
    pub command_id: CommandId,
    #[serde(default)]
    pub thread_id: Option<ThreadId>,
    #[serde(default)]
    pub expected_seq: Option<i64>,
    #[serde(default)]
    pub mode_limit: Option<DispatchModeLimit>,
    pub command: OrchestrationCommand,
}

/// Exhaustive 60-variant client command union (exact parity with T3 Code `OrchestrationV2Command`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, EnumCount, TS, ToSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum OrchestrationCommand {
    #[serde(rename = "thread.stop")]
    ThreadStop {
        thread_id: ThreadId,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "thread.create")]
    ThreadCreate {
        #[serde(default)]
        thread_id: Option<ThreadId>,
        #[serde(default)]
        project_id: Option<ProjectId>,
        #[serde(default)]
        parent_thread_id: Option<ThreadId>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        target: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        runtime_mode: Option<RuntimeMode>,
        #[serde(default)]
        interaction_mode: Option<InteractionMode>,
        #[serde(default)]
        provider_id: Option<String>,
        #[serde(default)]
        model_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        branch_name: Option<String>,
        #[serde(default)]
        worktree_path: Option<String>,
        #[serde(default)]
        initial_prompt: Option<String>,
    },
    #[serde(rename = "thread.archive")]
    ThreadArchive { thread_id: ThreadId },
    #[serde(rename = "thread.guest-share.close")]
    ThreadGuestShareClose { thread_id: ThreadId },
    #[serde(rename = "thread.guest-message.dismiss")]
    ThreadGuestMessageDismiss {
        thread_id: ThreadId,
        #[serde(default, alias = "guestMessageId")]
        message_id: String,
    },
    #[serde(rename = "thread.unarchive")]
    ThreadUnarchive { thread_id: ThreadId },
    #[serde(rename = "thread.delete")]
    ThreadDelete { thread_id: ThreadId },
    #[serde(rename = "thread.settle")]
    ThreadSettle { thread_id: ThreadId },
    #[serde(rename = "thread.auto-settle")]
    ThreadAutoSettle { thread_id: ThreadId },
    #[serde(rename = "thread.unsettle")]
    ThreadUnsettle { thread_id: ThreadId },
    #[serde(rename = "thread.snooze")]
    ThreadSnooze {
        thread_id: ThreadId,
        #[serde(default)]
        until_ms: i64,
        #[serde(default)]
        snoozed_until: Option<String>,
    },
    #[serde(rename = "thread.unsnooze")]
    ThreadUnsnooze { thread_id: ThreadId },
    #[serde(rename = "thread.auto-settle.set")]
    ThreadAutoSettleSet {
        thread_id: ThreadId,
        enabled: bool,
    },
    #[serde(rename = "thread.pin")]
    ThreadPin { thread_id: ThreadId },
    #[serde(rename = "thread.unpin")]
    ThreadUnpin { thread_id: ThreadId },
    #[serde(rename = "thread.tag.set")]
    ThreadTagSet {
        thread_id: ThreadId,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default)]
        tag: Option<String>,
        #[serde(default)]
        tagged: Option<bool>,
    },
    #[serde(rename = "thread.group.set")]
    ThreadGroupSet {
        thread_id: ThreadId,
        #[serde(default)]
        group_id: Option<String>,
    },
    #[serde(rename = "thread.tool-overrides.set")]
    ThreadToolOverridesSet {
        thread_id: ThreadId,
        #[serde(default)]
        overrides_json: String,
        #[serde(default)]
        tool_overrides: Option<serde_json::Value>,
    },
    #[serde(rename = "thread.pin.reorder")]
    ThreadPinReorder {
        thread_id: ThreadId,
        #[serde(default)]
        order: i64,
        #[serde(default)]
        order_key: Option<String>,
    },
    #[serde(rename = "thread.active.reorder")]
    ThreadActiveReorder {
        thread_id: ThreadId,
        #[serde(default)]
        order: i64,
        #[serde(default)]
        order_key: Option<String>,
    },
    #[serde(rename = "thread.visit")]
    ThreadVisit { thread_id: ThreadId },
    #[serde(rename = "thread.mark-unread")]
    ThreadMarkUnread { thread_id: ThreadId },
    #[serde(rename = "thread.metadata.update")]
    ThreadMetadataUpdate {
        thread_id: ThreadId,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        metadata_json: Option<String>,
    },
    #[serde(rename = "thread.pull-request.link")]
    ThreadPullRequestLink {
        thread_id: ThreadId,
        #[serde(default, alias = "url")]
        pr_url: String,
        #[serde(default)]
        pr_state: Option<String>,
    },
    #[serde(rename = "thread.pull-request.unlink")]
    ThreadPullRequestUnlink { thread_id: ThreadId },
    #[serde(rename = "thread.pull-request-link.sync")]
    ThreadPullRequestLinkSync {
        thread_id: ThreadId,
        #[serde(default, alias = "url")]
        pr_url: String,
        #[serde(default)]
        pr_state: String,
    },
    #[serde(rename = "thread.issue.link")]
    ThreadIssueLink {
        thread_id: ThreadId,
        #[serde(default, alias = "url")]
        issue_url: String,
    },
    #[serde(rename = "thread.issue.unlink")]
    ThreadIssueUnlink { thread_id: ThreadId },
    #[serde(rename = "thread.pull-request.watch")]
    ThreadPullRequestWatch {
        thread_id: ThreadId,
        #[serde(default, alias = "watching")]
        enabled: bool,
    },
    #[serde(rename = "thread.pull-request.sync")]
    ThreadPullRequestSync {
        thread_id: ThreadId,
        #[serde(default)]
        pr_state: Option<String>,
    },
    #[serde(rename = "thread.title.regeneration.complete")]
    ThreadTitleRegenerationComplete {
        thread_id: ThreadId,
        title: String,
    },
    #[serde(rename = "thread.runtime-mode.set")]
    ThreadRuntimeModeSet {
        thread_id: ThreadId,
        runtime_mode: RuntimeMode,
    },
    #[serde(rename = "thread.interaction-mode.set")]
    ThreadInteractionModeSet {
        thread_id: ThreadId,
        interaction_mode: InteractionMode,
    },
    #[serde(rename = "thread.model-selection.set")]
    ThreadModelSelectionSet {
        thread_id: ThreadId,
        #[serde(default)]
        provider_id: String,
        #[serde(default)]
        model_id: String,
        #[serde(default)]
        model_selection: Option<serde_json::Value>,
    },
    #[serde(rename = "provider-session.detach")]
    ProviderSessionDetach {
        thread_id: ThreadId,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "message.dispatch")]
    MessageDispatch {
        thread_id: ThreadId,
        text: String,
        #[serde(default)]
        mode: DispatchMode,
        #[serde(default)]
        target_run_id: Option<RunId>,
        #[serde(default)]
        attachment_ids: Vec<String>,
    },
    #[serde(rename = "prepared-run.release")]
    PreparedRunRelease {
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename = "notification.delivery.accept")]
    NotificationDeliveryAccept {
        thread_id: ThreadId,
        #[serde(default, alias = "messageId")]
        notification_id: String,
    },
    #[serde(rename = "prepared-run.progress")]
    PreparedRunProgress {
        thread_id: ThreadId,
        run_id: RunId,
        #[serde(default)]
        detail: String,
        #[serde(default)]
        phase: Option<serde_json::Value>,
    },
    #[serde(rename = "prepared-run.fail")]
    PreparedRunFail {
        thread_id: ThreadId,
        run_id: RunId,
        #[serde(default)]
        error: String,
        #[serde(default)]
        failure: Option<serde_json::Value>,
    },
    #[serde(rename = "prepared-run.retry")]
    PreparedRunRetry {
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename = "subagent.stop")]
    SubagentStop {
        thread_id: ThreadId,
        #[serde(alias = "subagentId")]
        child_thread_id: ThreadId,
    },
    #[serde(rename = "run.interrupt")]
    RunInterrupt {
        thread_id: ThreadId,
        #[serde(default)]
        run_id: Option<RunId>,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "queued-message.promote-to-steer")]
    QueuedMessagePromoteToSteer {
        thread_id: ThreadId,
        #[serde(alias = "queuedRunId")]
        turn_id: TurnId,
    },
    #[serde(rename = "queue.resume")]
    QueueResume { thread_id: ThreadId },
    #[serde(rename = "queued-run.start")]
    QueuedRunStart {
        thread_id: ThreadId,
        #[serde(alias = "runId")]
        turn_id: TurnId,
    },
    #[serde(rename = "queued-run.reorder")]
    QueuedRunReorder {
        thread_id: ThreadId,
        #[serde(alias = "runId")]
        turn_id: TurnId,
        #[serde(default)]
        queue_order: i64,
        #[serde(default)]
        before_run_id: Option<String>,
    },
    #[serde(rename = "queued-run.cancel")]
    QueuedRunCancel {
        thread_id: ThreadId,
        #[serde(alias = "runId")]
        turn_id: TurnId,
    },
    #[serde(rename = "queued-run.edit")]
    QueuedRunEdit {
        thread_id: ThreadId,
        #[serde(alias = "runId")]
        turn_id: TurnId,
        #[serde(default)]
        text: String,
    },
    #[serde(rename = "runtime-request.respond")]
    RuntimeRequestRespond {
        thread_id: ThreadId,
        request_id: String,
        decision: String,
        #[serde(default)]
        payload_json: Option<String>,
    },
    #[serde(rename = "thread.user-input.dismiss")]
    ThreadUserInputDismiss {
        thread_id: ThreadId,
        request_id: String,
    },
    #[serde(rename = "checkpoint.rollback")]
    CheckpointRollback {
        thread_id: ThreadId,
        checkpoint_id: String,
    },
    #[serde(rename = "thread.fork")]
    ThreadFork {
        source_thread_id: ThreadId,
        #[serde(default, alias = "targetThreadId")]
        child_thread_id: Option<ThreadId>,
        #[serde(default)]
        from_run_id: Option<RunId>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default, alias = "sideChat")]
        is_side_chat: bool,
    },
    #[serde(rename = "thread.merge_back")]
    ThreadMergeBack {
        #[serde(alias = "targetThreadId")]
        parent_thread_id: ThreadId,
        #[serde(alias = "sourceThreadId")]
        child_thread_id: ThreadId,
        #[serde(default)]
        summary: String,
    },
    #[serde(rename = "delegated_task.request")]
    DelegatedTaskRequest {
        parent_thread_id: ThreadId,
        #[serde(default)]
        child_thread_id: Option<ThreadId>,
        #[serde(default)]
        role: String,
        #[serde(default)]
        target: String,
        #[serde(default, alias = "task")]
        prompt: String,
        #[serde(default, alias = "completionWake")]
        wake_policy: Option<String>,
        #[serde(default)]
        runtime_mode: Option<RuntimeMode>,
        #[serde(default)]
        interaction_mode: Option<InteractionMode>,
    },
    #[serde(rename = "delegated_task.wake-policy")]
    DelegatedTaskWakePolicy {
        parent_thread_id: ThreadId,
        task_id: String,
        #[serde(default, alias = "completionWake")]
        wake_policy: String,
    },
    #[serde(rename = "delegated_task.completion-delivery.acknowledge")]
    DelegatedTaskCompletionDeliveryAcknowledge {
        parent_thread_id: ThreadId,
        task_id: String,
    },
    #[serde(rename = "delegated_task.completion-delivery.dispose")]
    DelegatedTaskCompletionDeliveryDispose {
        parent_thread_id: ThreadId,
        task_id: String,
    },
    #[serde(rename = "thread.created.record")]
    ThreadCreatedRecord {
        #[serde(alias = "targetThreadId")]
        thread_id: ThreadId,
        #[serde(default)]
        title: Option<String>,
    },
    #[serde(rename = "provider.switch")]
    ProviderSwitch {
        thread_id: ThreadId,
        #[serde(default)]
        provider_id: String,
        #[serde(default)]
        model_id: String,
        #[serde(default)]
        model_selection: Option<serde_json::Value>,
    },
}

impl OrchestrationCommand {
    /// Canonical T3 Code wire tag name (exhaustive — zero wildcards).
    #[must_use]
    pub const fn command_type(&self) -> &'static str {
        match self {
            Self::ThreadStop { .. } => "thread.stop",
            Self::ThreadCreate { .. } => "thread.create",
            Self::ThreadArchive { .. } => "thread.archive",
            Self::ThreadGuestShareClose { .. } => "thread.guest-share.close",
            Self::ThreadGuestMessageDismiss { .. } => "thread.guest-message.dismiss",
            Self::ThreadUnarchive { .. } => "thread.unarchive",
            Self::ThreadDelete { .. } => "thread.delete",
            Self::ThreadSettle { .. } => "thread.settle",
            Self::ThreadAutoSettle { .. } => "thread.auto-settle",
            Self::ThreadUnsettle { .. } => "thread.unsettle",
            Self::ThreadSnooze { .. } => "thread.snooze",
            Self::ThreadUnsnooze { .. } => "thread.unsnooze",
            Self::ThreadAutoSettleSet { .. } => "thread.auto-settle.set",
            Self::ThreadPin { .. } => "thread.pin",
            Self::ThreadUnpin { .. } => "thread.unpin",
            Self::ThreadTagSet { .. } => "thread.tag.set",
            Self::ThreadGroupSet { .. } => "thread.group.set",
            Self::ThreadToolOverridesSet { .. } => "thread.tool-overrides.set",
            Self::ThreadPinReorder { .. } => "thread.pin.reorder",
            Self::ThreadActiveReorder { .. } => "thread.active.reorder",
            Self::ThreadVisit { .. } => "thread.visit",
            Self::ThreadMarkUnread { .. } => "thread.mark-unread",
            Self::ThreadMetadataUpdate { .. } => "thread.metadata.update",
            Self::ThreadPullRequestLink { .. } => "thread.pull-request.link",
            Self::ThreadPullRequestUnlink { .. } => "thread.pull-request.unlink",
            Self::ThreadPullRequestLinkSync { .. } => "thread.pull-request-link.sync",
            Self::ThreadIssueLink { .. } => "thread.issue.link",
            Self::ThreadIssueUnlink { .. } => "thread.issue.unlink",
            Self::ThreadPullRequestWatch { .. } => "thread.pull-request.watch",
            Self::ThreadPullRequestSync { .. } => "thread.pull-request.sync",
            Self::ThreadTitleRegenerationComplete { .. } => "thread.title.regeneration.complete",
            Self::ThreadRuntimeModeSet { .. } => "thread.runtime-mode.set",
            Self::ThreadInteractionModeSet { .. } => "thread.interaction-mode.set",
            Self::ThreadModelSelectionSet { .. } => "thread.model-selection.set",
            Self::ProviderSessionDetach { .. } => "provider-session.detach",
            Self::MessageDispatch { .. } => "message.dispatch",
            Self::PreparedRunRelease { .. } => "prepared-run.release",
            Self::NotificationDeliveryAccept { .. } => "notification.delivery.accept",
            Self::PreparedRunProgress { .. } => "prepared-run.progress",
            Self::PreparedRunFail { .. } => "prepared-run.fail",
            Self::PreparedRunRetry { .. } => "prepared-run.retry",
            Self::SubagentStop { .. } => "subagent.stop",
            Self::RunInterrupt { .. } => "run.interrupt",
            Self::QueuedMessagePromoteToSteer { .. } => "queued-message.promote-to-steer",
            Self::QueueResume { .. } => "queue.resume",
            Self::QueuedRunStart { .. } => "queued-run.start",
            Self::QueuedRunReorder { .. } => "queued-run.reorder",
            Self::QueuedRunCancel { .. } => "queued-run.cancel",
            Self::QueuedRunEdit { .. } => "queued-run.edit",
            Self::RuntimeRequestRespond { .. } => "runtime-request.respond",
            Self::ThreadUserInputDismiss { .. } => "thread.user-input.dismiss",
            Self::CheckpointRollback { .. } => "checkpoint.rollback",
            Self::ThreadFork { .. } => "thread.fork",
            Self::ThreadMergeBack { .. } => "thread.merge_back",
            Self::DelegatedTaskRequest { .. } => "delegated_task.request",
            Self::DelegatedTaskWakePolicy { .. } => "delegated_task.wake-policy",
            Self::DelegatedTaskCompletionDeliveryAcknowledge { .. } => {
                "delegated_task.completion-delivery.acknowledge"
            }
            Self::DelegatedTaskCompletionDeliveryDispose { .. } => {
                "delegated_task.completion-delivery.dispose"
            }
            Self::ThreadCreatedRecord { .. } => "thread.created.record",
            Self::ProviderSwitch { .. } => "provider.switch",
        }
    }

    /// Primary aggregate thread ID for keyed virtual-object locking.
    #[must_use]
    pub fn target_thread_id(&self) -> Option<&ThreadId> {
        match self {
            Self::ThreadStop { thread_id, .. }
            | Self::ThreadArchive { thread_id }
            | Self::ThreadGuestShareClose { thread_id }
            | Self::ThreadGuestMessageDismiss { thread_id, .. }
            | Self::ThreadUnarchive { thread_id }
            | Self::ThreadDelete { thread_id }
            | Self::ThreadSettle { thread_id }
            | Self::ThreadAutoSettle { thread_id }
            | Self::ThreadUnsettle { thread_id }
            | Self::ThreadSnooze { thread_id, .. }
            | Self::ThreadUnsnooze { thread_id }
            | Self::ThreadAutoSettleSet { thread_id, .. }
            | Self::ThreadPin { thread_id }
            | Self::ThreadUnpin { thread_id }
            | Self::ThreadTagSet { thread_id, .. }
            | Self::ThreadGroupSet { thread_id, .. }
            | Self::ThreadToolOverridesSet { thread_id, .. }
            | Self::ThreadPinReorder { thread_id, .. }
            | Self::ThreadActiveReorder { thread_id, .. }
            | Self::ThreadVisit { thread_id }
            | Self::ThreadMarkUnread { thread_id }
            | Self::ThreadMetadataUpdate { thread_id, .. }
            | Self::ThreadPullRequestLink { thread_id, .. }
            | Self::ThreadPullRequestUnlink { thread_id }
            | Self::ThreadPullRequestLinkSync { thread_id, .. }
            | Self::ThreadIssueLink { thread_id, .. }
            | Self::ThreadIssueUnlink { thread_id }
            | Self::ThreadPullRequestWatch { thread_id, .. }
            | Self::ThreadPullRequestSync { thread_id, .. }
            | Self::ThreadTitleRegenerationComplete { thread_id, .. }
            | Self::ThreadRuntimeModeSet { thread_id, .. }
            | Self::ThreadInteractionModeSet { thread_id, .. }
            | Self::ThreadModelSelectionSet { thread_id, .. }
            | Self::ProviderSessionDetach { thread_id, .. }
            | Self::MessageDispatch { thread_id, .. }
            | Self::PreparedRunRelease { thread_id, .. }
            | Self::NotificationDeliveryAccept { thread_id, .. }
            | Self::PreparedRunProgress { thread_id, .. }
            | Self::PreparedRunFail { thread_id, .. }
            | Self::PreparedRunRetry { thread_id, .. }
            | Self::SubagentStop { thread_id, .. }
            | Self::RunInterrupt { thread_id, .. }
            | Self::QueuedMessagePromoteToSteer { thread_id, .. }
            | Self::QueueResume { thread_id }
            | Self::QueuedRunStart { thread_id, .. }
            | Self::QueuedRunReorder { thread_id, .. }
            | Self::QueuedRunCancel { thread_id, .. }
            | Self::QueuedRunEdit { thread_id, .. }
            | Self::RuntimeRequestRespond { thread_id, .. }
            | Self::ThreadUserInputDismiss { thread_id, .. }
            | Self::CheckpointRollback { thread_id, .. }
            | Self::ThreadCreatedRecord { thread_id, .. }
            | Self::ProviderSwitch { thread_id, .. } => Some(thread_id),
            Self::ThreadCreate { thread_id, .. } => thread_id.as_ref(),
            Self::ThreadFork {
                source_thread_id, ..
            } => Some(source_thread_id),
            Self::ThreadMergeBack {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskRequest {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskWakePolicy {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskCompletionDeliveryAcknowledge {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskCompletionDeliveryDispose {
                parent_thread_id, ..
            } => Some(parent_thread_id),
        }
    }
}

/// Exhaustive 23-variant internal command union (exact parity with T3 Code `OrchestrationV2InternalCommand`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, EnumCount, TS, ToSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum InternalCommand {
    #[serde(rename = "run.output.submit")]
    RunOutputSubmit {
        thread_id: ThreadId,
        turn_id: TurnId,
        output_text: String,
    },
    #[serde(rename = "thread.guest-share.open")]
    ThreadGuestShareOpen {
        thread_id: ThreadId,
        share_id: String,
    },
    #[serde(rename = "thread.guest-share.redeem")]
    ThreadGuestShareRedeem {
        thread_id: ThreadId,
        share_id: String,
    },
    #[serde(rename = "thread.guest-message.submit")]
    ThreadGuestMessageSubmit {
        thread_id: ThreadId,
        text: String,
    },
    #[serde(rename = "thread.workspace.move")]
    ThreadWorkspaceMove {
        thread_id: ThreadId,
        workspace_path: String,
    },
    #[serde(rename = "thread.project.adopt-folder")]
    ThreadProjectAdoptFolder {
        thread_id: ThreadId,
        project_id: ProjectId,
        workspace_path: String,
    },
    #[serde(rename = "thread.pull-request.merge-settlement")]
    ThreadPullRequestMergeSettlement {
        thread_id: ThreadId,
        pr_state: String,
    },
    #[serde(rename = "thread.pull-request-watch.checks-reopen")]
    ThreadPullRequestWatchChecksReopen { thread_id: ThreadId },
    #[serde(rename = "thread.pull-request-watch.sync")]
    ThreadPullRequestWatchSync {
        thread_id: ThreadId,
        pr_state: String,
    },
    #[serde(rename = "thread.link-origin.adopt")]
    ThreadLinkOriginAdopt {
        thread_id: ThreadId,
        origin_url: String,
    },
    #[serde(rename = "thread.handoff.update")]
    ThreadHandoffUpdate {
        thread_id: ThreadId,
        handoff_id: String,
        status: String,
    },
    #[serde(rename = "delegated_task.remote.request")]
    DelegatedTaskRemoteRequest {
        parent_thread_id: ThreadId,
        task_id: String,
        target: String,
        prompt: String,
    },
    #[serde(rename = "delegated_task.remote.start")]
    DelegatedTaskRemoteStart {
        parent_thread_id: ThreadId,
        task_id: String,
    },
    #[serde(rename = "delegated_task.remote.complete")]
    DelegatedTaskRemoteComplete {
        parent_thread_id: ThreadId,
        task_id: String,
        result_summary: String,
    },
    #[serde(rename = "delegated_task.remote.stop")]
    DelegatedTaskRemoteStop {
        parent_thread_id: ThreadId,
        task_id: String,
    },
    #[serde(rename = "checkpoint.rollback.fail")]
    CheckpointRollbackFail {
        thread_id: ThreadId,
        checkpoint_id: String,
        reason: String,
    },
    #[serde(rename = "runtime-request.delivery.fail")]
    RuntimeRequestDeliveryFail {
        thread_id: ThreadId,
        request_id: String,
        reason: String,
    },
    #[serde(rename = "thread.interrupt.unresponsive")]
    ThreadInterruptUnresponsive {
        thread_id: ThreadId,
        reason: String,
    },
    #[serde(rename = "thread.background-work.settle")]
    ThreadBackgroundWorkSettle { thread_id: ThreadId },
    #[serde(rename = "secret_request.record")]
    SecretRequestRecord {
        thread_id: ThreadId,
        request_id: String,
        secret_key: String,
    },
    #[serde(rename = "feedback_request.record")]
    FeedbackRequestRecord {
        thread_id: ThreadId,
        request_id: String,
        prompt: String,
    },
    #[serde(rename = "handoff_request.record")]
    HandoffRequestRecord {
        thread_id: ThreadId,
        request_id: String,
        target: String,
    },
    #[serde(rename = "link_request.record")]
    LinkRequestRecord {
        thread_id: ThreadId,
        request_id: String,
        url: String,
    },
}

impl InternalCommand {
    /// Canonical T3 Code wire tag name (exhaustive — zero wildcards).
    #[must_use]
    pub const fn command_type(&self) -> &'static str {
        match self {
            Self::RunOutputSubmit { .. } => "run.output.submit",
            Self::ThreadGuestShareOpen { .. } => "thread.guest-share.open",
            Self::ThreadGuestShareRedeem { .. } => "thread.guest-share.redeem",
            Self::ThreadGuestMessageSubmit { .. } => "thread.guest-message.submit",
            Self::ThreadWorkspaceMove { .. } => "thread.workspace.move",
            Self::ThreadProjectAdoptFolder { .. } => "thread.project.adopt-folder",
            Self::ThreadPullRequestMergeSettlement { .. } => "thread.pull-request.merge-settlement",
            Self::ThreadPullRequestWatchChecksReopen { .. } => {
                "thread.pull-request-watch.checks-reopen"
            }
            Self::ThreadPullRequestWatchSync { .. } => "thread.pull-request-watch.sync",
            Self::ThreadLinkOriginAdopt { .. } => "thread.link-origin.adopt",
            Self::ThreadHandoffUpdate { .. } => "thread.handoff.update",
            Self::DelegatedTaskRemoteRequest { .. } => "delegated_task.remote.request",
            Self::DelegatedTaskRemoteStart { .. } => "delegated_task.remote.start",
            Self::DelegatedTaskRemoteComplete { .. } => "delegated_task.remote.complete",
            Self::DelegatedTaskRemoteStop { .. } => "delegated_task.remote.stop",
            Self::CheckpointRollbackFail { .. } => "checkpoint.rollback.fail",
            Self::RuntimeRequestDeliveryFail { .. } => "runtime-request.delivery.fail",
            Self::ThreadInterruptUnresponsive { .. } => "thread.interrupt.unresponsive",
            Self::ThreadBackgroundWorkSettle { .. } => "thread.background-work.settle",
            Self::SecretRequestRecord { .. } => "secret_request.record",
            Self::FeedbackRequestRecord { .. } => "feedback_request.record",
            Self::HandoffRequestRecord { .. } => "handoff_request.record",
            Self::LinkRequestRecord { .. } => "link_request.record",
        }
    }

    /// Primary aggregate thread ID for keyed virtual-object locking.
    #[must_use]
    pub const fn target_thread_id(&self) -> &ThreadId {
        match self {
            Self::RunOutputSubmit { thread_id, .. }
            | Self::ThreadGuestShareOpen { thread_id, .. }
            | Self::ThreadGuestShareRedeem { thread_id, .. }
            | Self::ThreadGuestMessageSubmit { thread_id, .. }
            | Self::ThreadWorkspaceMove { thread_id, .. }
            | Self::ThreadProjectAdoptFolder { thread_id, .. }
            | Self::ThreadPullRequestMergeSettlement { thread_id, .. }
            | Self::ThreadPullRequestWatchChecksReopen { thread_id }
            | Self::ThreadPullRequestWatchSync { thread_id, .. }
            | Self::ThreadLinkOriginAdopt { thread_id, .. }
            | Self::ThreadHandoffUpdate { thread_id, .. }
            | Self::CheckpointRollbackFail { thread_id, .. }
            | Self::RuntimeRequestDeliveryFail { thread_id, .. }
            | Self::ThreadInterruptUnresponsive { thread_id, .. }
            | Self::ThreadBackgroundWorkSettle { thread_id }
            | Self::SecretRequestRecord { thread_id, .. }
            | Self::FeedbackRequestRecord { thread_id, .. }
            | Self::HandoffRequestRecord { thread_id, .. }
            | Self::LinkRequestRecord { thread_id, .. } => thread_id,
            Self::DelegatedTaskRemoteRequest {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskRemoteStart {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskRemoteComplete {
                parent_thread_id, ..
            }
            | Self::DelegatedTaskRemoteStop {
                parent_thread_id, ..
            } => parent_thread_id,
        }
    }
}
