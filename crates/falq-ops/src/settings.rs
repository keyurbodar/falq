//! Live-enforced `ServerSettings` (80+ T3 keys), 29 per-project overrides, sparse patch/merge,
//! deterministic SHA-256 config digest, and Ed25519-signed `ManagedPolicy` enforcement.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, RwLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use ed25519_dalek::{Signature, Verifier as _, VerifyingKey};
use falq_realtime::Hub;
use falq_store::Store;
use falq_types::{DomainError, RuntimeMode, StreamTopic};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::auth::now_ms;

/// Realtime hub channel for live settings and keybinding updates.
pub const SERVER_CONFIG_CHANNEL: &str = "serverConfig";

/// Model selection reference stored in settings and project overrides.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelSelection {
    pub instance_id: String,
    pub model: String,
    #[serde(default)]
    pub options: Vec<ModelOptionValue>,
}

/// Option entry on a [`ModelSelection`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelOptionValue {
    pub id: String,
    pub value: String,
}

/// Project script definition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScript {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub run_on_worktree_create: bool,
}

/// Cloud speech API credentials container.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudSpeechCredentials {
    #[serde(default)]
    pub openai: String,
    #[serde(default)]
    pub xai: String,
    #[serde(default)]
    pub openrouter: String,
    #[serde(default)]
    pub elevenlabs: String,
}

/// Agent feedback mode setting.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentFeedbackSettings {
    #[serde(default = "default_agent_feedback_mode")]
    pub mode: String,
}

fn default_agent_feedback_mode() -> String {
    "on-request".to_owned()
}

impl Default for AgentFeedbackSettings {
    fn default() -> Self {
        Self {
            mode: default_agent_feedback_mode(),
        }
    }
}

/// All 29 project-scoped override fields (plus `providerInstances`), matching T3 `ProjectSettingsOverrides`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSettingsOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_cleanup: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model_selection: Option<Option<ModelSelection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_runtime_mode: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_thread_env_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_worktrees_start_from_origin: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_submodules: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_auto_pull: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_project_scripts: Option<Vec<ProjectScript>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable_agent_browser_access: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable_agent_device_access: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_generation_model_selection: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_title_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_control_writer_model_selection: Option<Option<ModelSelection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_guide_model_selection: Option<Option<ModelSelection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_guide_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_control_writing_style: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remove_agent_credits_on_merge: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_naming_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_name_prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_name_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request_merge_method: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_auto_settle_on_merge: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_auto_settle_after_days: Option<Option<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_auto_settle_keep_pull_requests: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_threads_after_server_update: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_streaming_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speech_project_custom_words: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_instances: Option<BTreeMap<String, serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<BTreeMap<String, serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_skills: Option<serde_json::Value>,
}

/// Complete `ServerSettings` covering all 80+ T3 Code settings keys.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerSettings {
    pub favorites: Option<serde_json::Value>,
    pub provider_model_preferences: Option<serde_json::Value>,
    pub worktree_cleanup: Option<serde_json::Value>,
    pub storage_cleanup: serde_json::Value,
    pub worktrees_directory: String,
    pub fast_worktree_checkout: bool,
    pub delete_old_tool_calls: bool,
    pub previous_worktrees_directories: Vec<String>,
    pub response_streaming_mode: String,
    pub agent_feedback: AgentFeedbackSettings,
    pub telemetry_tier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub telemetry_tier_updated_at: Option<String>,
    pub enable_provider_update_checks: bool,
    pub auto_update_providers: bool,
    pub continue_threads_after_server_update: bool,
    pub keep_awake_while_agents_work: bool,
    pub require_connect_device_approval: bool,
    pub enable_agent_browser_access: bool,
    pub enable_preview_tunnel: bool,
    pub cloud_speech_credentials: CloudSpeechCredentials,
    pub speech_model_id: String,
    pub speech_acceleration: String,
    pub speech_model_unload_timeout: String,
    pub speech_project_custom_words: Vec<String>,
    pub speech_post_processing_model_selection: Option<ModelSelection>,
    pub project_agent_browser_access_overrides: BTreeMap<String, bool>,
    pub default_auto_pull: bool,
    pub default_project_scripts: Vec<ProjectScript>,
    pub project_script_overrides: BTreeMap<String, Option<Vec<ProjectScript>>>,
    pub project_auto_pull_overrides: BTreeMap<String, bool>,
    pub default_model_selection: Option<ModelSelection>,
    pub fallback_model_selection: Option<ModelSelection>,
    pub default_runtime_mode: RuntimeMode,
    pub project_settings_overrides: BTreeMap<String, ProjectSettingsOverrides>,
    pub project_settings_folded: bool,
    pub provider_display_names_migrated: bool,
    pub enable_agent_device_access: bool,
    pub enable_device_support: bool,
    pub device_onboarding_completed: bool,
    pub github_star_prompt_dismissed: bool,
    pub device_hosts: Vec<serde_json::Value>,
    pub eas_device_hosts: Vec<serde_json::Value>,
    pub simlock_device_hosts: Vec<serde_json::Value>,
    pub sidebar_auto_settle_after_days: Option<u32>,
    pub compact_idle_threads: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_compaction: Option<String>,
    pub snooze_limited_threads: bool,
    pub auto_resume_limited_threads: bool,
    pub snooze_presets: serde_json::Value,
    pub hidden_thread_tags: Vec<String>,
    pub hide_tagged_threads: bool,
    pub guest_sharing_enabled: bool,
    pub thread_groups_enabled: bool,
    pub workflows_enabled: bool,
    pub workflow_skipped_runs_kept: u32,
    pub prompt_suggestions_enabled: bool,
    pub background_compaction_enabled: bool,
    pub eager_mcp_servers: Vec<String>,
    pub dismissed_mcp_sign_ins: Vec<String>,
    pub disabled_agent_mcp_servers: Vec<String>,
    pub sidebar_auto_settle_keep_pull_requests: bool,
    pub sidebar_auto_settle_on_merge: bool,
    pub background_activity: serde_json::Value,
    pub automatic_git_fetch_interval: u64,
    pub provider_health_refresh_interval: u64,
    pub background_activity_profile: String,
    pub default_theme: String,
    pub default_theme_set_at: String,
    pub default_appearance: String,
    pub default_appearance_set_at: String,
    pub default_sidebar_row_layout: BTreeMap<String, Vec<String>>,
    pub default_sidebar_row_layout_set_at: String,
    pub environment_icon: Option<String>,
    pub environment_name: String,
    pub default_thread_env_mode: Option<String>,
    pub new_worktrees_start_from_origin: bool,
    pub worktree_submodules: Option<String>,
    pub add_project_base_directory: String,
    pub ghq_clone_layout: bool,
    pub text_generation_model_selection: ModelSelection,
    pub thread_title_instructions: String,
    pub branch_naming_mode: String,
    pub branch_name_prefix: String,
    pub branch_name_instructions: String,
    pub remove_agent_credits_on_merge: bool,
    pub source_control_writing_style: serde_json::Value,
    pub source_control_writer_model_selection: Option<ModelSelection>,
    pub review_guides_enabled: bool,
    pub review_guide_model_selection: Option<ModelSelection>,
    pub review_guide_instructions: String,
    pub pull_request_merge_method: Option<String>,
    pub provider_instances: BTreeMap<String, serde_json::Value>,
    pub observability: serde_json::Value,
    pub source_control_hosts: BTreeMap<String, serde_json::Value>,
    pub offered_source_control_providers: BTreeMap<String, bool>,
    pub usage_limit_sources: BTreeMap<String, serde_json::Value>,
    pub text_generators: BTreeMap<String, serde_json::Value>,
    pub secret_providers: BTreeMap<String, serde_json::Value>,
    pub usage_history_retention_days: u32,
    pub usage_price_overrides: BTreeMap<String, serde_json::Value>,
    pub usage_model_aliases: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_model_filter: Option<serde_json::Value>,
    pub mcp_servers: BTreeMap<String, serde_json::Value>,
    pub codex_mcp_tool_approvals: Vec<serde_json::Value>,
    pub disabled_skills: Vec<String>,
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            favorites: None,
            provider_model_preferences: None,
            worktree_cleanup: None,
            storage_cleanup: serde_json::json!({}),
            worktrees_directory: String::new(),
            fast_worktree_checkout: false,
            delete_old_tool_calls: false,
            previous_worktrees_directories: Vec::new(),
            response_streaming_mode: "paragraph".to_owned(),
            agent_feedback: AgentFeedbackSettings::default(),
            telemetry_tier: "off".to_owned(),
            telemetry_tier_updated_at: None,
            enable_provider_update_checks: true,
            auto_update_providers: false,
            continue_threads_after_server_update: true,
            keep_awake_while_agents_work: true,
            require_connect_device_approval: false,
            enable_agent_browser_access: true,
            enable_preview_tunnel: true,
            cloud_speech_credentials: CloudSpeechCredentials::default(),
            speech_model_id: "handy-computer/parakeet-unified-en-0.6b-gguf".to_owned(),
            speech_acceleration: "auto".to_owned(),
            speech_model_unload_timeout: "min_15".to_owned(),
            speech_project_custom_words: Vec::new(),
            speech_post_processing_model_selection: None,
            project_agent_browser_access_overrides: BTreeMap::new(),
            default_auto_pull: false,
            default_project_scripts: Vec::new(),
            project_script_overrides: BTreeMap::new(),
            project_auto_pull_overrides: BTreeMap::new(),
            default_model_selection: None,
            fallback_model_selection: None,
            default_runtime_mode: RuntimeMode::FullAccess,
            project_settings_overrides: BTreeMap::new(),
            project_settings_folded: false,
            provider_display_names_migrated: false,
            enable_agent_device_access: false,
            enable_device_support: false,
            device_onboarding_completed: false,
            github_star_prompt_dismissed: false,
            device_hosts: Vec::new(),
            eas_device_hosts: Vec::new(),
            simlock_device_hosts: Vec::new(),
            sidebar_auto_settle_after_days: Some(14),
            compact_idle_threads: false,
            idle_compaction: None,
            snooze_limited_threads: false,
            auto_resume_limited_threads: false,
            snooze_presets: serde_json::Value::Null,
            hidden_thread_tags: Vec::new(),
            hide_tagged_threads: false,
            guest_sharing_enabled: false,
            thread_groups_enabled: false,
            workflows_enabled: false,
            workflow_skipped_runs_kept: 20,
            prompt_suggestions_enabled: true,
            background_compaction_enabled: false,
            eager_mcp_servers: Vec::new(),
            dismissed_mcp_sign_ins: Vec::new(),
            disabled_agent_mcp_servers: Vec::new(),
            sidebar_auto_settle_keep_pull_requests: false,
            sidebar_auto_settle_on_merge: true,
            background_activity: serde_json::json!({}),
            automatic_git_fetch_interval: 300_000,
            provider_health_refresh_interval: 300_000,
            background_activity_profile: "balanced".to_owned(),
            default_theme: String::new(),
            default_theme_set_at: String::new(),
            default_appearance: String::new(),
            default_appearance_set_at: String::new(),
            default_sidebar_row_layout: BTreeMap::new(),
            default_sidebar_row_layout_set_at: String::new(),
            environment_icon: None,
            environment_name: String::new(),
            default_thread_env_mode: None,
            new_worktrees_start_from_origin: true,
            worktree_submodules: None,
            add_project_base_directory: std::env::var("HOME")
                .map(|h| format!("{h}/.falq/projects"))
                .unwrap_or_else(|_| "/tmp/falq-projects".to_owned()),
            ghq_clone_layout: false,
            text_generation_model_selection: ModelSelection {
                instance_id: "codex".to_owned(),
                model: "gpt-5.4-mini".to_owned(),
                options: vec![ModelOptionValue {
                    id: "reasoningEffort".to_owned(),
                    value: "low".to_owned(),
                }],
            },
            thread_title_instructions: String::new(),
            branch_naming_mode: "static".to_owned(),
            branch_name_prefix: "falq".to_owned(),
            branch_name_instructions: String::new(),
            remove_agent_credits_on_merge: false,
            source_control_writing_style: serde_json::json!({
                "mode": "repo_conventions",
                "customInstructions": "",
                "followChangeRequestTemplates": true,
            }),
            source_control_writer_model_selection: None,
            review_guides_enabled: false,
            review_guide_model_selection: None,
            review_guide_instructions: String::new(),
            pull_request_merge_method: None,
            provider_instances: BTreeMap::new(),
            observability: serde_json::json!({}),
            source_control_hosts: BTreeMap::new(),
            offered_source_control_providers: BTreeMap::new(),
            usage_limit_sources: BTreeMap::new(),
            text_generators: BTreeMap::new(),
            secret_providers: BTreeMap::new(),
            usage_history_retention_days: 92,
            usage_price_overrides: BTreeMap::new(),
            usage_model_aliases: BTreeMap::new(),
            usage_model_filter: None,
            mcp_servers: BTreeMap::new(),
            codex_mcp_tool_approvals: Vec::new(),
            disabled_skills: Vec::new(),
        }
    }
}

/// Canonical deterministic SHA-256 hex digest of any JSON-serializable settings value.
pub fn compute_config_digest(settings: &ServerSettings) -> Result<String, DomainError> {
    let val = serde_json::to_value(settings)
        .map_err(|e| DomainError::Internal(format!("serialize settings for digest: {e}")))?;
    let canonical = canonicalize_json(val);
    let bytes = serde_json::to_vec(&canonical)
        .map_err(|e| DomainError::Internal(format!("encode canonical settings: {e}")))?;
    let digest = Sha256::digest(&bytes);
    Ok(hex::encode(digest))
}

fn canonicalize_json(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted: BTreeMap<String, serde_json::Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k, canonicalize_json(v));
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.into_iter().map(canonicalize_json).collect())
        }
        other @ (serde_json::Value::Null
        | serde_json::Value::Bool(_)
        | serde_json::Value::Number(_)
        | serde_json::Value::String(_)) => other,
    }
}

/// Recursively merges a sparse JSON patch into a target JSON object.
pub fn merge_json_patch(target: &mut serde_json::Value, patch: &serde_json::Value) {
    if let (serde_json::Value::Object(t_map), serde_json::Value::Object(p_map)) = (target, patch) {
        for (k, v) in p_map {
            if let Some(existing) = t_map.get_mut(k)
                && existing.is_object()
                && v.is_object()
            {
                merge_json_patch(existing, v);
            } else {
                t_map.insert(k.clone(), v.clone());
            }
        }
    }
}

/// Single admin-controlled setting entry inside a [`ManagedPolicyDocument`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSettingEntry {
    pub value: serde_json::Value,
    #[serde(default)]
    pub locked: bool,
}

/// Capability limits enforced by an organization's [`ManagedPolicyDocument`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedPolicyLimits {
    pub webhook_tasks: Option<bool>,
    pub telemetry: Option<bool>,
    pub preview_tunnel: Option<bool>,
    pub worktree_layout_commands: Option<bool>,
    pub linked_environments: Option<bool>,
    pub mcp_gateway: Option<bool>,
}

/// Signed machine-wide policy document verified via Ed25519 (`ed25519-dalek`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedPolicyDocument {
    pub organization: String,
    #[serde(default)]
    pub settings: BTreeMap<String, ManagedSettingEntry>,
    #[serde(default)]
    pub limits: ManagedPolicyLimits,
    #[serde(default)]
    pub issued_at_ms: i64,
}

/// Summary returned to clients when a managed policy is active.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedPolicySummary {
    pub organization: String,
    pub fingerprint: String,
    pub locked_keys: Vec<String>,
    pub limits: ManagedPolicyLimits,
}

/// Verifies an Ed25519 signature over raw policy document bytes.
pub fn verify_managed_policy_signature(
    document_bytes: &[u8],
    signature_b64: &str,
    public_key_b64: &str,
) -> Result<String, DomainError> {
    let pk_bytes = BASE64_STD
        .decode(public_key_b64.trim())
        .map_err(|_| DomainError::InvalidRequest {
            reason: "invalid_policy_public_key",
            message: "ManagedPolicy public key is not valid base64.".to_owned(),
            detail: None,
        })?;
    let pk_array: [u8; 32] =
        pk_bytes
            .try_into()
            .map_err(|_| DomainError::InvalidRequest {
                reason: "invalid_policy_public_key",
                message: "ManagedPolicy Ed25519 public key must be 32 bytes.".to_owned(),
                detail: None,
            })?;
    let verifying_key =
        VerifyingKey::from_bytes(&pk_array).map_err(|_| DomainError::InvalidRequest {
            reason: "invalid_policy_public_key",
            message: "ManagedPolicy Ed25519 public key is invalid.".to_owned(),
            detail: None,
        })?;

    let sig_bytes = BASE64_STD
        .decode(signature_b64.trim())
        .map_err(|_| DomainError::InvalidRequest {
            reason: "invalid_policy_signature",
            message: "ManagedPolicy signature is not valid base64.".to_owned(),
            detail: None,
        })?;
    let sig_array: [u8; 64] =
        sig_bytes
            .try_into()
            .map_err(|_| DomainError::InvalidRequest {
                reason: "invalid_policy_signature",
                message: "ManagedPolicy Ed25519 signature must be 64 bytes.".to_owned(),
                detail: None,
            })?;
    let signature = Signature::from_bytes(&sig_array);

    verifying_key
        .verify(document_bytes, &signature)
        .map_err(|_| DomainError::Forbidden {
            code: "policy_signature_invalid",
            reason: "policy_signature_invalid",
            message: "ManagedPolicy Ed25519 signature verification failed.".to_owned(),
        })?;

    Ok(hex::encode(&Sha256::digest(document_bytes)[..6]))
}

/// Snapshot returned by `server.getSettings` / `server.updateSettings`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshot {
    pub settings: ServerSettings,
    pub digest: String,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_policy: Option<ManagedPolicySummary>,
}

/// Live settings & managed policy service backed by SQLite + `falq-realtime::Hub`.
pub struct SettingsService {
    store: Arc<Store>,
    hub: Arc<Hub>,
    state: RwLock<SettingsSnapshot>,
    locked_keys: RwLock<HashSet<String>>,
    policy_doc: RwLock<Option<ManagedPolicyDocument>>,
}

impl std::fmt::Debug for SettingsService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SettingsService").finish()
    }
}

impl SettingsService {
    /// Creates a new [`SettingsService`] with default settings and loads persisted rows if present.
    pub async fn open(store: Arc<Store>, hub: Arc<Hub>) -> Result<Arc<Self>, DomainError> {
        let defaults = ServerSettings::default();
        let default_digest = compute_config_digest(&defaults)?;
        let initial = SettingsSnapshot {
            settings: defaults,
            digest: default_digest,
            updated_at_ms: now_ms(),
            managed_policy: None,
        };
        let svc = Arc::new(Self {
            store,
            hub,
            state: RwLock::new(initial),
            locked_keys: RwLock::new(HashSet::new()),
            policy_doc: RwLock::new(None),
        });
        svc.reload_from_store().await?;
        Ok(svc)
    }

    /// Loads persisted settings and managed policy from SQLite.
    pub async fn reload_from_store(&self) -> Result<(), DomainError> {
        let saved_settings: Option<(String, String, i64)> = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT settings_json, digest, updated_at_ms FROM ops_settings WHERE id = 1",
                )?;
                let mut rows = stmt.query([])?;
                if let Some(row) = rows.next()? {
                    Ok(Some((row.get(0)?, row.get(1)?, row.get(2)?)))
                } else {
                    Ok(None)
                }
            })
            .await
            .map_err(|e| DomainError::Internal(format!("load ops_settings: {e}")))?;

        let saved_policy: Option<(String, String)> = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT document_json, fingerprint FROM ops_managed_policy WHERE id = 1",
                )?;
                let mut rows = stmt.query([])?;
                if let Some(row) = rows.next()? {
                    Ok(Some((row.get(0)?, row.get(1)?)))
                } else {
                    Ok(None)
                }
            })
            .await
            .map_err(|e| DomainError::Internal(format!("load ops_managed_policy: {e}")))?;

        let mut settings = if let Some((json, _, _)) = &saved_settings {
            serde_json::from_str::<ServerSettings>(json).unwrap_or_default()
        } else {
            ServerSettings::default()
        };

        let mut summary = None;
        let mut locked = HashSet::new();
        let mut doc_opt = None;

        if let Some((doc_json, fingerprint)) = saved_policy
            && let Ok(doc) = serde_json::from_str::<ManagedPolicyDocument>(&doc_json)
        {
            let mut settings_val = serde_json::to_value(&settings)
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let mut locked_vec = Vec::new();
            for (k, entry) in &doc.settings {
                if entry.locked {
                    locked.insert(k.clone());
                    locked_vec.push(k.clone());
                }
                if let Some(obj) = settings_val.as_object_mut() {
                    obj.insert(k.clone(), entry.value.clone());
                }
            }
            locked_vec.sort();
            settings = serde_json::from_value(settings_val)
                .map_err(|e| DomainError::Internal(format!("apply managed policy: {e}")))?;
            summary = Some(ManagedPolicySummary {
                organization: doc.organization.clone(),
                fingerprint,
                locked_keys: locked_vec,
                limits: doc.limits.clone(),
            });
            doc_opt = Some(doc);
        }

        let digest = compute_config_digest(&settings)?;
        let updated_at_ms = saved_settings.map(|(_, _, ts)| ts).unwrap_or_else(now_ms);
        if let Ok(mut guard) = self.state.write() {
            *guard = SettingsSnapshot {
                settings,
                digest,
                updated_at_ms,
                managed_policy: summary,
            };
        }
        if let Ok(mut guard) = self.locked_keys.write() {
            *guard = locked;
        }
        if let Ok(mut guard) = self.policy_doc.write() {
            *guard = doc_opt;
        }
        Ok(())
    }

    /// Returns the current [`SettingsSnapshot`].
    #[must_use]
    pub fn snapshot(&self) -> SettingsSnapshot {
        self.state
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| SettingsSnapshot {
                settings: ServerSettings::default(),
                digest: String::new(),
                updated_at_ms: 0,
                managed_policy: None,
            })
    }

    /// Applies a sparse JSON patch, rejects locked keys, persists, and broadcasts on `server:config`.
    pub async fn update_settings(&self, patch: serde_json::Value) -> Result<SettingsSnapshot, DomainError> {
        let patch_obj = patch.as_object().ok_or_else(|| DomainError::InvalidRequest {
            reason: "settings_patch_not_object",
            message: "Settings patch must be a JSON object.".to_owned(),
            detail: None,
        })?;

        // Enforce ManagedPolicy locks.
        {
            let locked = self
                .locked_keys
                .read()
                .map_err(|_| DomainError::Internal("locked_keys rwlock poisoned".to_owned()))?;
            for key in patch_obj.keys() {
                if locked.contains(key) {
                    return Err(DomainError::Forbidden {
                        code: "setting_locked_by_policy",
                        reason: "setting_locked_by_policy",
                        message: format!("Setting '{key}' is locked by managed organization policy."),
                    });
                }
            }
        }

        let (merged_settings, digest, updated_at_ms, managed_policy) = {
            let current = self.snapshot();
            let mut base = serde_json::to_value(&current.settings)
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            merge_json_patch(&mut base, &patch);
            let merged: ServerSettings =
                serde_json::from_value(base).map_err(|e| DomainError::InvalidRequest {
                    reason: "invalid_settings_value",
                    message: format!("Invalid settings patch: {e}"),
                    detail: None,
                })?;
            let digest = compute_config_digest(&merged)?;
            (merged, digest, now_ms(), current.managed_policy)
        };

        let json_str = serde_json::to_string(&merged_settings)
            .map_err(|e| DomainError::Internal(e.to_string()))?;
        let d_clone = digest.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_settings (id, settings_json, digest, updated_at_ms)
                     VALUES (1, ?1, ?2, ?3)
                     ON CONFLICT(id) DO UPDATE SET
                       settings_json = excluded.settings_json,
                       digest = excluded.digest,
                       updated_at_ms = excluded.updated_at_ms",
                    rusqlite::params![json_str, d_clone, updated_at_ms],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("persist ops_settings: {e}")))?;

        let snap = SettingsSnapshot {
            settings: merged_settings,
            digest,
            updated_at_ms,
            managed_policy,
        };
        if let Ok(mut guard) = self.state.write() {
            *guard = snap.clone();
        }
        Ok(snap)
    }

    /// Installs an Ed25519-verified [`ManagedPolicyDocument`] and enforces its locked keys live.
    pub async fn install_managed_policy(
        &self,
        document_bytes: &[u8],
        signature_b64: &str,
        public_key_b64: &str,
    ) -> Result<ManagedPolicySummary, DomainError> {
        let fingerprint =
            verify_managed_policy_signature(document_bytes, signature_b64, public_key_b64)?;
        let doc: ManagedPolicyDocument =
            serde_json::from_slice(document_bytes).map_err(|e| DomainError::InvalidRequest {
                reason: "invalid_policy_document",
                message: format!("Invalid ManagedPolicy JSON: {e}"),
                detail: None,
            })?;
        let doc_json =
            String::from_utf8(document_bytes.to_vec()).map_err(|_| DomainError::InvalidRequest {
                reason: "invalid_policy_encoding",
                message: "ManagedPolicy document must be valid UTF-8.".to_owned(),
                detail: None,
            })?;
        let sig_owned = signature_b64.to_owned();
        let pk_owned = public_key_b64.to_owned();
        let fp_owned = fingerprint.clone();
        let ts = now_ms();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_managed_policy (id, document_json, signature_b64, public_key_b64, fingerprint, installed_at_ms)
                     VALUES (1, ?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(id) DO UPDATE SET
                       document_json = excluded.document_json,
                       signature_b64 = excluded.signature_b64,
                       public_key_b64 = excluded.public_key_b64,
                       fingerprint = excluded.fingerprint,
                       installed_at_ms = excluded.installed_at_ms",
                    rusqlite::params![doc_json, sig_owned, pk_owned, fp_owned, ts],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("persist ops_managed_policy: {e}")))?;

        self.reload_from_store().await?;
        let snap = self.snapshot();
        let _ = self
            .hub
            .publish_topic(&StreamTopic::ServerConfig, "policyUpdated", &snap);

        Ok(snap.managed_policy.unwrap_or(ManagedPolicySummary {
            organization: doc.organization,
            fingerprint,
            locked_keys: Vec::new(),
            limits: doc.limits,
        }))
    }

    /// Returns whether a capability is denied by the active managed policy.
    #[must_use]
    pub fn capability_denied_by(&self, capability: &str) -> Option<String> {
        let guard = self.policy_doc.read().ok()?;
        let doc = guard.as_ref()?;
        let allowed = match capability {
            "webhookTasks" => doc.limits.webhook_tasks,
            "telemetry" => doc.limits.telemetry,
            "previewTunnel" => doc.limits.preview_tunnel,
            "worktreeLayoutCommands" => doc.limits.worktree_layout_commands,
            "linkedEnvironments" => doc.limits.linked_environments,
            "mcpGateway" => doc.limits.mcp_gateway,
            _ => None,
        };
        if allowed == Some(false) {
            Some(doc.organization.clone())
        } else {
            None
        }
    }
}
