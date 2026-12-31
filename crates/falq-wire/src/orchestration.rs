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
