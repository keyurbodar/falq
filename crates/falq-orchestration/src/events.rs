//! All 50 strongly typed Orchestration V2 Domain Event tags & envelopes.

use falq_types::ThreadId;
use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumCount, EnumIter, EnumString};
use ts_rs::TS;
use utoipa::ToSchema;

/// Live computed thread work state propagated up the subagent delegation tree.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display,
    EnumString, EnumCount, TS, ToSchema,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum WorkState {
    #[default]
    Idle,
    Working,
    WaitingForChildren,
    ResultAvailable,
}

/// Exhaustive 50-variant domain event tag enum (47 T3 Code events + 3 Falq side-chat/work-state events).
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display, EnumString,
    EnumIter, EnumCount, TS, ToSchema,
)]
pub enum OrchestrationEventTag {
    #[serde(rename = "thread.created")]
    #[strum(serialize = "thread.created")]
    ThreadCreated,
    #[serde(rename = "thread.archived")]
    #[strum(serialize = "thread.archived")]
    ThreadArchived,
    #[serde(rename = "thread.unarchived")]
    #[strum(serialize = "thread.unarchived")]
    ThreadUnarchived,
    #[serde(rename = "thread.deleted")]
    #[strum(serialize = "thread.deleted")]
    ThreadDeleted,
    #[serde(rename = "thread.settled")]
    #[strum(serialize = "thread.settled")]
    ThreadSettled,
    #[serde(rename = "thread.unsettled")]
    #[strum(serialize = "thread.unsettled")]
    ThreadUnsettled,
    #[serde(rename = "thread.snoozed")]
    #[strum(serialize = "thread.snoozed")]
    ThreadSnoozed,
    #[serde(rename = "thread.unsnoozed")]
    #[strum(serialize = "thread.unsnoozed")]
    ThreadUnsnoozed,
    #[serde(rename = "thread.pinned")]
    #[strum(serialize = "thread.pinned")]
    ThreadPinned,
    #[serde(rename = "thread.auto-settle-set")]
    #[strum(serialize = "thread.auto-settle-set")]
    ThreadAutoSettleSet,
    #[serde(rename = "thread.unpinned")]
    #[strum(serialize = "thread.unpinned")]
    ThreadUnpinned,
    #[serde(rename = "thread.pin-reordered")]
    #[strum(serialize = "thread.pin-reordered")]
    ThreadPinReordered,
    #[serde(rename = "thread.active-reordered")]
    #[strum(serialize = "thread.active-reordered")]
    ThreadActiveReordered,
    #[serde(rename = "thread.tags-updated")]
    #[strum(serialize = "thread.tags-updated")]
    ThreadTagsUpdated,
    #[serde(rename = "thread.tool-overrides-updated")]
    #[strum(serialize = "thread.tool-overrides-updated")]
    ThreadToolOverridesUpdated,
    #[serde(rename = "thread.visited")]
    #[strum(serialize = "thread.visited")]
    ThreadVisited,
    #[serde(rename = "thread.marked-unread")]
    #[strum(serialize = "thread.marked-unread")]
    ThreadMarkedUnread,
    #[serde(rename = "thread.metadata-updated")]
    #[strum(serialize = "thread.metadata-updated")]
    ThreadMetadataUpdated,
    #[serde(rename = "thread.pull-request-synced")]
    #[strum(serialize = "thread.pull-request-synced")]
    ThreadPullRequestSynced,
    #[serde(rename = "thread.issue-synced")]
    #[strum(serialize = "thread.issue-synced")]
    ThreadIssueSynced,
    #[serde(rename = "thread.runtime-mode-updated")]
    #[strum(serialize = "thread.runtime-mode-updated")]
    ThreadRuntimeModeUpdated,
    #[serde(rename = "thread.interaction-mode-updated")]
    #[strum(serialize = "thread.interaction-mode-updated")]
    ThreadInteractionModeUpdated,
    #[serde(rename = "thread.model-selection-updated")]
    #[strum(serialize = "thread.model-selection-updated")]
    ThreadModelSelectionUpdated,
    #[serde(rename = "thread.provider-switched")]
    #[strum(serialize = "thread.provider-switched")]
    ThreadProviderSwitched,
    #[serde(rename = "thread.guest-share-updated")]
    #[strum(serialize = "thread.guest-share-updated")]
    ThreadGuestShareUpdated,
    #[serde(rename = "thread.pull-request-link-updated")]
    #[strum(serialize = "thread.pull-request-link-updated")]
    ThreadPullRequestLinkUpdated,
    #[serde(rename = "thread.visit-recorded")]
    #[strum(serialize = "thread.visit-recorded")]
    ThreadVisitRecorded,
    #[serde(rename = "run.created")]
    #[strum(serialize = "run.created")]
    RunCreated,
    #[serde(rename = "run.updated")]
    #[strum(serialize = "run.updated")]
    RunUpdated,
    #[serde(rename = "run.background-work-cancelled")]
    #[strum(serialize = "run.background-work-cancelled")]
    RunBackgroundWorkCancelled,
    #[serde(rename = "run.output-submitted")]
    #[strum(serialize = "run.output-submitted")]
    RunOutputSubmitted,
    #[serde(rename = "run-attempt.created")]
    #[strum(serialize = "run-attempt.created")]
    RunAttemptCreated,
    #[serde(rename = "run-attempt.updated")]
    #[strum(serialize = "run-attempt.updated")]
    RunAttemptUpdated,
    #[serde(rename = "node.updated")]
    #[strum(serialize = "node.updated")]
    NodeUpdated,
    #[serde(rename = "subagent.updated")]
    #[strum(serialize = "subagent.updated")]
    SubagentUpdated,
    #[serde(rename = "provider-session.detached")]
    #[strum(serialize = "provider-session.detached")]
    ProviderSessionDetached,
    #[serde(rename = "provider-thread.updated")]
    #[strum(serialize = "provider-thread.updated")]
    ProviderThreadUpdated,
    #[serde(rename = "provider-turn.updated")]
    #[strum(serialize = "provider-turn.updated")]
    ProviderTurnUpdated,
    #[serde(rename = "runtime-request.updated")]
    #[strum(serialize = "runtime-request.updated")]
    RuntimeRequestUpdated,
    #[serde(rename = "message.updated")]
    #[strum(serialize = "message.updated")]
    MessageUpdated,
    #[serde(rename = "turn-item.updated")]
    #[strum(serialize = "turn-item.updated")]
    TurnItemUpdated,
    #[serde(rename = "plan.updated")]
    #[strum(serialize = "plan.updated")]
    PlanUpdated,
    #[serde(rename = "checkpoint-scope.created")]
    #[strum(serialize = "checkpoint-scope.created")]
    CheckpointScopeCreated,
    #[serde(rename = "checkpoint.captured")]
    #[strum(serialize = "checkpoint.captured")]
    CheckpointCaptured,
    #[serde(rename = "checkpoint.rollback-requested")]
    #[strum(serialize = "checkpoint.rollback-requested")]
    CheckpointRollbackRequested,
    #[serde(rename = "context-handoff.updated")]
    #[strum(serialize = "context-handoff.updated")]
    ContextHandoffUpdated,
    #[serde(rename = "context-transfer.created")]
    #[strum(serialize = "context-transfer.created")]
    ContextTransferCreated,
    #[serde(rename = "context-transfer.updated")]
    #[strum(serialize = "context-transfer.updated")]
    ContextTransferUpdated,
    #[serde(rename = "side_chat.created")]
    #[strum(serialize = "side_chat.created")]
    SideChatCreated,
    #[serde(rename = "side_chat.merged")]
    #[strum(serialize = "side_chat.merged")]
    SideChatMerged,
    #[serde(rename = "work_state.updated")]
    #[strum(serialize = "work_state.updated")]
    WorkStateUpdated,
}

/// Strongly typed persisted domain event emitted onto `thread_events` and `falq-realtime::Hub`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationEvent {
    pub event_id: String,
    pub thread_id: ThreadId,
    pub seq: i64,
    pub tag: OrchestrationEventTag,
    pub command_id: String,
    pub payload_json: String,
    pub created_at_ms: i64,
}
