//! Normalized Orchestration V2 projection structs & pure domain helpers.

use falq_types::{InteractionMode, RuntimeMode};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::events::WorkState;

/// Persisted project row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub project_id: String,
    pub name: String,
    pub root_path: String,
    pub default_branch: String,
    pub metadata_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted thread projection row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRecord {
    pub thread_id: String,
    pub project_id: String,
    pub parent_thread_id: String,
    pub forked_from_run: String,
    pub role: String,
    pub target: String,
    pub title: String,
    pub title_is_placeholder: bool,
    pub status: String,
    pub work_state: WorkState,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub provider_id: String,
    pub model_id: String,
    pub workspace_path: String,
    pub branch_name: String,
    pub worktree_path: String,
    pub group_id: String,
    pub tags: Vec<String>,
    pub pr_url: String,
    pub pr_state: String,
    pub issue_url: String,
    pub auto_settle: bool,
    pub settled: bool,
    pub settled_at_ms: i64,
    pub archived: bool,
    pub archived_at_ms: i64,
    pub pinned: bool,
    pub pin_order: i64,
    pub active_order: i64,
    pub snoozed_until_ms: i64,
    pub snoozed_at_ms: i64,
    pub unread: bool,
    pub last_visited_ms: i64,
    pub last_run_completed_ms: i64,
    pub last_seq: i64,
    pub guest_share_id: String,
    pub metadata_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted turn row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecord {
    pub turn_id: String,
    pub thread_id: String,
    pub run_id: String,
    pub ordinal: i64,
    pub role: String,
    pub dispatch_mode: String,
    pub status: String,
    pub prompt_text: String,
    pub output_text: String,
    pub queue_order: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub completed_at_ms: i64,
}

/// Persisted turn item row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnItemRecord {
    pub item_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub ordinal: i64,
    pub item_kind: String,
    pub status: String,
    pub heading: String,
    pub body_text: String,
    pub payload_json: String,
    pub is_attachment_placeholder: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted checkpoint row (`thread_checkpoints`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub checkpoint_id: String,
    pub thread_id: String,
    pub run_id: String,
    pub turn_id: String,
    pub label: String,
    pub git_ref: String,
    pub seq_at_capture: i64,
    pub safety_status: String,
    pub rolled_back: bool,
    pub snapshot_json: String,
    pub created_at_ms: i64,
}

/// Persisted thread handoff row (`thread_handoffs`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRecord {
    pub handoff_id: String,
    pub source_thread_id: String,
    pub target_thread_id: String,
    pub target_provider: String,
    pub target_workspace: String,
    pub status: String,
    pub summary_text: String,
    pub payload_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted side-chat record (`side_chats`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SideChatRecord {
    pub side_chat_id: String,
    pub parent_thread_id: String,
    pub child_thread_id: String,
    pub trigger_kind: String,
    pub status: String,
    pub merged_summary: String,
    pub created_at_ms: i64,
    pub merged_at_ms: i64,
}

/// Persisted delegated task row (`delegated_tasks`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedTaskRecord {
    pub task_id: String,
    pub parent_thread_id: String,
    pub child_thread_id: String,
    pub role: String,
    pub target: String,
    pub prompt: String,
    pub wake_policy: String,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub status: String,
    pub completion_ack: bool,
    pub result_summary: String,
    pub is_remote: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted agent feedback row (`agent_feedback`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentFeedbackRecord {
    pub feedback_id: String,
    pub thread_id: String,
    pub request_id: String,
    pub decision: String,
    pub comment: String,
    pub payload_json: String,
    pub created_at_ms: i64,
}

/// Persisted discovered/imported agent session row (`agent_sessions`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionRecord {
    pub session_id: String,
    pub provider_id: String,
    pub external_id: String,
    pub thread_id: String,
    pub workspace_path: String,
    pub title: String,
    pub imported: bool,
    pub metadata_json: String,
    pub discovered_at_ms: i64,
    pub imported_at_ms: i64,
}

/// Persisted attachment claim row (`attachments_claims`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentClaimRecord {
    pub claim_id: String,
    pub thread_id: String,
    pub blob_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: i64,
    pub upload_token: String,
    pub status: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Full projected thread view returned by `orchestration.getThreadProjection`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProjection {
    pub thread: ThreadRecord,
    pub turns: Vec<TurnRecord>,
    pub checkpoints: Vec<CheckpointRecord>,
    pub side_chats: Vec<SideChatRecord>,
    pub delegated_tasks: Vec<DelegatedTaskRecord>,
}

/// Thread tree returned by `orchestration.getThreadFamily`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFamily {
    pub root_thread_id: String,
    pub thread: ThreadRecord,
    pub children: Vec<ThreadRecord>,
    pub side_chats: Vec<SideChatRecord>,
}

/// Search hit returned by `orchestration.searchThreadStream`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub thread_id: String,
    pub event_id: String,
    pub heading: String,
    pub snippet: String,
}

/// Outcome returned by `dispatch_command` / `dispatch_internal`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutcome {
    pub command_id: String,
    pub thread_id: String,
    pub seq: i64,
    pub replayed: bool,
    pub event_count: usize,
    pub work_state: WorkState,
    pub result_json: String,
}

/// Computes live `WorkState` for a thread from its own status, children's work states,
/// and whether it has an unseen completed result.
#[must_use]
pub fn compute_work_state(
    own_status: &str,
    child_states: &[WorkState],
    has_unseen_result: bool,
) -> WorkState {
    if own_status == "running" || own_status == "working" {
        return WorkState::Working;
    }
    if child_states
        .iter()
        .any(|s| matches!(s, WorkState::Working | WorkState::WaitingForChildren))
    {
        return WorkState::WaitingForChildren;
    }
    if has_unseen_result || child_states.contains(&WorkState::ResultAvailable) {
        return WorkState::ResultAvailable;
    }
    WorkState::Idle
}

/// Returns `true` when an unarchived, unsettled, unpinned, non-snoozed idle thread qualifies for auto-settle.
#[must_use]
pub fn is_auto_settle_eligible(thread: &ThreadRecord, now_ms: i64) -> bool {
    if !thread.auto_settle || thread.archived || thread.settled || thread.pinned {
        return false;
    }
    if thread.snoozed_until_ms > now_ms {
        return false;
    }
    if matches!(
        thread.work_state,
        WorkState::Working | WorkState::WaitingForChildren
    ) {
        return false;
    }
    if thread.status == "running" || thread.status == "failed" {
        return false;
    }
    thread.last_run_completed_ms > 0
}

/// Formats a placeholder thread title (`"<parent> thread <index+1>"`, matching T3 Code).
#[must_use]
pub fn placeholder_thread_title(parent_title: &str, index: usize) -> String {
    format!("{parent_title} thread {}", index + 1)
}

/// Returns `true` if `title` ends with `" thread <digits>"`.
#[must_use]
pub fn is_placeholder_thread_title(title: &str) -> bool {
    if let Some((_, tail)) = title.rsplit_once(" thread ") {
        !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit())
    } else {
        false
    }
}

/// Pure-math zero-LLM fallback auto-title generator.
/// Strips leading markdown/punctuation, collapses whitespace, drops filler prefixes,
/// and truncates cleanly on word boundaries.
#[must_use]
pub fn generate_auto_title(prompt: &str, max_len: usize) -> String {
    let cap = max_len.clamp(8, 120);
    let cleaned: String = prompt
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .trim_start_matches(['#', '>', '-', '*', '`', ' '])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    if cleaned.is_empty() {
        return "New thread".to_owned();
    }

    let stripped = cleaned
        .strip_prefix("please ")
        .or_else(|| cleaned.strip_prefix("Please "))
        .or_else(|| cleaned.strip_prefix("can you "))
        .or_else(|| cleaned.strip_prefix("Can you "))
        .unwrap_or(&cleaned);

    let mut out = String::new();
    for word in stripped.split_whitespace() {
        if out.is_empty() {
            if word.len() <= cap {
                out.push_str(word);
            } else {
                for ch in word.chars().take(cap) {
                    out.push(ch);
                }
                break;
            }
        } else if out.len() + 1 + word.len() <= cap {
            out.push(' ');
            out.push_str(word);
        } else {
            break;
        }
    }

    let mut chars = out.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => "New thread".to_owned(),
    }
}

/// Sanitizes arbitrary user input into a safe FTS5 MATCH query.
#[must_use]
pub fn build_fts5_query(raw: &str) -> String {
    raw.split_whitespace()
        .filter_map(|tok| {
            let clean: String = tok
                .chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            if clean.is_empty() {
                None
            } else {
                Some(format!("\"{clean}\""))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}
