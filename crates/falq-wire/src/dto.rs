//! Strongly typed wire DTOs exported to TypeScript via `ts-rs`.
//!
//! Field names match the camelCase JSON shape consumed by the web client's `Atom` stores.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// ACP registry agent descriptor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentDto {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub authors: Vec<String>,
    pub license: Option<String>,
    pub website: Option<String>,
    pub repository: Option<String>,
    pub icon: Option<String>,
    pub distribution: String,
    pub integrity: String,
}

/// Result payload for `server.searchAcpRegistry`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AcpSearchResultDto {
    pub agents: Vec<AcpAgentDto>,
}

/// Snapshot payload for environment auth access state.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AuthAccessSnapshotDto {
    pub pairing_links: Vec<serde_json::Value>,
    pub client_sessions: Vec<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub connect_devices: Option<Vec<serde_json::Value>>,
}

/// Stream event emitted by `subscribeAuthAccess`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AuthAccessStreamEventDto {
    #[ts(type = "number")]
    pub version: u32,
    #[ts(type = "number")]
    pub revision: u64,
    pub r#type: String,
    pub payload: AuthAccessSnapshotDto,
}

/// Model metadata exposed inside [`ServerProviderDto`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerProviderModelDto {
    pub slug: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub short_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sub_provider: Option<String>,
    pub is_custom: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_default: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_legacy: Option<bool>,
    pub capabilities: Option<serde_json::Value>,
}

/// Provider status and capabilities exposed inside [`ServerConfigSnapshotDto`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerProviderDto {
    pub instance_id: String,
    pub driver: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    pub enabled: bool,
    pub installed: bool,
    pub version: Option<String>,
    pub status: String,
    pub auth: serde_json::Value,
    pub checked_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message: Option<String>,
    pub models: Vec<ServerProviderModelDto>,
    pub slash_commands: Vec<serde_json::Value>,
    pub skills: Vec<serde_json::Value>,
}

/// Snapshot payload returned by `server.getConfig`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfigSnapshotDto {
    pub environment: serde_json::Value,
    pub auth: serde_json::Value,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub home_directory: Option<String>,
    pub keybindings_config_path: String,
    pub keybindings: Vec<serde_json::Value>,
    pub issues: Vec<serde_json::Value>,
    pub providers: Vec<ServerProviderDto>,
    pub available_editors: Vec<String>,
    pub observability: serde_json::Value,
    pub settings: serde_json::Value,
}

/// Stream event emitted by `subscribeServerConfig`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfigStreamEventDto {
    #[ts(type = "number")]
    pub version: u32,
    pub r#type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub payload: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub config: Option<ServerConfigSnapshotDto>,
}

/// Stream event emitted by `subscribeServerLifecycle`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerLifecycleEventDto {
    #[ts(type = "number")]
    pub version: u32,
    #[ts(type = "number")]
    pub sequence: u64,
    pub r#type: String,
    pub payload: serde_json::Value,
}

/// Model selection attached to a thread.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadModelSelectionDto {
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
}

/// Summary row for a thread in `orchestration.subscribeShell`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadShellDto {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub provider_instance_id: String,
    pub model_selection: ThreadModelSelectionDto,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub deleted_at: Option<String>,
}

/// Full thread projection returned by `orchestration.getThreadProjection`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProjectionDto {
    pub thread: ThreadShellDto,
    pub runs: Vec<serde_json::Value>,
    pub attempts: Vec<serde_json::Value>,
    pub nodes: Vec<serde_json::Value>,
    pub subagents: Vec<serde_json::Value>,
    pub provider_sessions: Vec<serde_json::Value>,
    pub provider_threads: Vec<serde_json::Value>,
    pub provider_turns: Vec<serde_json::Value>,
    pub runtime_requests: Vec<serde_json::Value>,
    pub messages: Vec<serde_json::Value>,
    pub plans: Vec<serde_json::Value>,
    pub turn_items: Vec<serde_json::Value>,
    pub checkpoint_scopes: Vec<serde_json::Value>,
    pub checkpoints: Vec<serde_json::Value>,
    pub context_handoffs: Vec<serde_json::Value>,
    pub context_transfers: Vec<serde_json::Value>,
    pub visible_turn_items: Vec<serde_json::Value>,
    pub updated_at: String,
}

/// Result payload when launching a new thread.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LaunchThreadResultDto {
    pub thread_id: String,
    pub projection: serde_json::Value,
}

/// Result payload for `pullRequests.list`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestListResultDto {
    pub pull_requests: Vec<serde_json::Value>,
    pub viewers: serde_json::Value,
    pub accounts: Vec<serde_json::Value>,
    pub warnings: Vec<String>,
}

/// Result payload for `issues.list`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IssueListResultDto {
    pub issues: Vec<serde_json::Value>,
    pub viewers: serde_json::Value,
    pub accounts: Vec<serde_json::Value>,
    pub warnings: Vec<String>,
}

/// Summary snapshot returned by usage endpoints.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshotDto {
    #[ts(type = "number")]
    pub contract_version: u32,
    pub read_at: String,
    pub time_zone: String,
    pub since_day: String,
    pub until_day: String,
    pub buckets: Vec<serde_json::Value>,
    pub sources: Vec<serde_json::Value>,
    pub pricing: serde_json::Value,
    #[ts(type = "number")]
    pub scan_duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub not_modified: Option<bool>,
}

/// Result payload returned when opening a terminal session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenResultDto {
    pub thread_id: String,
    pub terminal_id: String,
    pub cwd: String,
    pub worktree_path: Option<String>,
    pub status: String,
    pub pid: Option<u32>,
    pub history: String,
    pub exit_code: Option<i32>,
    pub exit_signal: Option<i32>,
    pub label: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub sequence: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cols: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rows: Option<u16>,
}

/// Summary metadata row for an active or exited terminal session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalMetadataDto {
    pub thread_id: String,
    pub terminal_id: String,
    pub cwd: String,
    pub worktree_path: Option<String>,
    pub status: String,
    pub pid: Option<u32>,
    pub exit_code: Option<i32>,
    pub exit_signal: Option<i32>,
    pub has_running_subprocess: bool,
    pub label: String,
    pub updated_at: String,
}

/// Working-tree and remote VCS status snapshot.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusDto {
    pub is_repo: bool,
    pub has_primary_remote: bool,
    pub is_default_ref: bool,
    pub ref_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub head_sha: Option<String>,
    pub has_working_tree_changes: bool,
    pub working_tree: serde_json::Value,
    pub has_upstream: bool,
    #[ts(type = "number")]
    pub ahead_count: u64,
    #[ts(type = "number")]
    pub behind_count: u64,
    pub pr: Option<serde_json::Value>,
}

/// Current VCS branch status snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VcsBranchDto {
    pub ref_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_repo: Option<bool>,
}

/// Result payload for `projects.listEntries`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsListEntriesResultDto {
    pub entries: Vec<serde_json::Value>,
    pub truncated: bool,
}

/// Result payload for `projects.readFile`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileReadResultDto {
    pub relative_path: String,
    pub contents: String,
    #[ts(type = "number")]
    pub byte_length: u64,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exists: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub read_only: Option<bool>,
}

/// Generic acknowledgement payload returned by mutation RPCs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OkResult {
    pub ok: bool,
}

/// Snapshot of user-configurable server settings returned by `server.getSettings`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ServerSettingsDto {
    pub default_runtime_mode: String,
    pub background_activity_profile: String,
    #[ts(type = "number")]
    pub sidebar_auto_settle_after_days: u32,
    pub snooze_presets: Vec<serde_json::Value>,
    pub storage_cleanup: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_editor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub telemetry_tier: Option<String>,
}

/// Input payload for `terminal.open`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenInput {
    pub thread_id: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub worktree_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cols: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rows: Option<u16>,
}

/// Input payload for `terminal.write`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteInput {
    pub thread_id: String,
    pub terminal_id: String,
    pub data: String,
}

/// Input payload for `terminal.resize`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeInput {
    pub thread_id: String,
    pub terminal_id: String,
    pub cols: u16,
    pub rows: u16,
}

/// Input payload for `terminal.close`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseInput {
    pub thread_id: String,
    pub terminal_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub delete_history: Option<bool>,
}

/// Input payload for `terminal.clear`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalClearInput {
    pub thread_id: String,
    pub terminal_id: String,
}

/// Source selector describing where a review diff originates.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiffSourceDto {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub head_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub commit_sha: Option<String>,
}

/// Result payload for `review.getDiffPreview`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffPreviewResult {
    pub cwd: String,
    pub source: DiffSourceDto,
    pub files: Vec<serde_json::Value>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<serde_json::Value>,
}

/// Input payload for `orchestration.launchThread`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadLaunchInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub command_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    pub title: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model_selection: Option<ThreadModelSelectionDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub runtime_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub interaction_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub branch: Option<String>,
}

/// Result payload for thread command dispatch RPCs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDispatchResult {
    pub thread_id: String,
    #[ts(type = "number")]
    pub sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub command_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub accepted: Option<bool>,
}

/// Result payload for workflow listing endpoints.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowListResult {
    pub workflows: Vec<serde_json::Value>,
    #[ts(type = "number")]
    pub total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_cursor: Option<String>,
}
