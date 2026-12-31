//! Typed project & workspace file wire contracts matching `@falq/contracts/project`.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsListEntriesInput {
    pub cwd: String,
    #[serde(default, alias = "directoryPath")]
    pub relative_path: Option<String>,
    #[serde(default)]
    pub include_ignored: bool,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntryWire {
    pub path: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignored: Option<bool>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsListEntriesResult {
    pub entries: Vec<ProjectEntryWire>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsReadFileInput {
    pub cwd: String,
    pub relative_path: String,
    #[serde(default)]
    pub allow_missing: bool,
    #[serde(default)]
    pub max_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsReadFileResult {
    pub relative_path: String,
    pub contents: String,
    pub byte_length: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exists: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsWriteFileInput {
    pub cwd: String,
    pub relative_path: String,
    pub contents: String,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsWriteFileResult {
    pub relative_path: String,
}

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsSearchEntriesInput {
    pub cwd: String,
    pub query: String,
    #[serde(default = "default_search_limit")]
    pub limit: usize,
}

const fn default_search_limit() -> usize {
    100
}

#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsCreateNewInput {
    pub name: String,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsCreateNewResult {
    pub project_id: String,
    pub workspace_root: String,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsEnsureScratchResult {
    pub project_id: String,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWire {
    pub id: String,
    pub title: String,
    pub workspace_root: String,
    pub default_model_selection: Option<serde_json::Value>,
    pub scripts: Vec<serde_json::Value>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshotWire {
    pub projects: Vec<ProjectWire>,
    pub updated_at: String,
}
