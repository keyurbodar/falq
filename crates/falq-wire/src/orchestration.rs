//! Typed Orchestration V2 shell snapshot and flat command contracts matching `@falq/contracts/orchestrationV2`.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::projects::ProjectWire;

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ShellSnapshotWire {
    pub schema_version: u32,
    pub snapshot_sequence: u64,
    pub event_log_id: String,
    pub projects: Vec<ProjectWire>,
    pub threads: Vec<serde_json::Value>,
    pub archived_threads: Vec<serde_json::Value>,
}

/// Flat tagged client orchestration command union (`#[serde(tag = "type")]`) matching T3 Code Web UI.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(tag = "type")]
pub enum ClientOrchestrationCommandWire {
    #[serde(rename = "thread.create", rename_all = "camelCase")]
    ThreadCreate {
        command_id: String,
        thread_id: String,
        project_id: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
    },
    #[serde(rename = "thread.turn.start", rename_all = "camelCase")]
    ThreadTurnStart {
        command_id: String,
        thread_id: String,
        #[serde(default)]
        message: Option<serde_json::Value>,
        #[serde(default)]
        model_selection: Option<serde_json::Value>,
        #[serde(default)]
        runtime_mode: Option<String>,
        #[serde(default)]
        interaction_mode: Option<String>,
    },
    #[serde(rename = "thread.turn.interrupt", rename_all = "camelCase")]
    ThreadTurnInterrupt {
        command_id: String,
        thread_id: String,
        #[serde(default)]
        turn_id: Option<String>,
    },
    #[serde(rename = "thread.delete", rename_all = "camelCase")]
    ThreadDelete {
        command_id: String,
        thread_id: String,
    },
    #[serde(rename = "thread.meta.update", rename_all = "camelCase")]
    ThreadMetaUpdate {
        command_id: String,
        thread_id: String,
        #[serde(default)]
        title: Option<String>,
    },
}

/// Exact `OrchestrationV2ThreadLineage` wire struct matching `@t3tools/contracts`.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadLineageWire {
    pub parent_thread_id: Option<String>,
    pub relationship_to_parent: Option<&'static str>,
    pub root_thread_id: String,
}

/// Exact `OrchestrationV2Thread` wire struct matching `@t3tools/contracts`.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadWire {
    pub created_by: &'static str,
    pub creation_source: &'static str,
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub provider_instance_id: String,
    pub model_selection: serde_json::Value,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub active_provider_thread_id: Option<String>,
    pub lineage: ThreadLineageWire,
    pub forked_from: Option<serde_json::Value>,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub deleted_at: Option<String>,
}

/// Exact `OrchestrationV2ThreadProjection` wire struct matching `@t3tools/contracts`.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadProjectionWire {
    pub thread: OrchestrationV2ThreadWire,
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

/// Exact `orchestration.launchThread` success response matching `@t3tools/contracts`.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationLaunchThreadResultWire {
    pub thread_id: String,
    pub projection: OrchestrationV2ThreadProjectionWire,
    pub resumed: bool,
    pub sequence: u64,
}
