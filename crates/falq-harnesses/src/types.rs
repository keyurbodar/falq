//! Public wire DTOs for external harnesses, discovery, auth/install, MCP gateway, and MCP apps.
//!
//! All public wire types derive `ts_rs::TS` and `utoipa::ToSchema` for zero-drift Web/Android contracts.

use std::collections::BTreeMap;

use falq_types::{InteractionMode, ProviderInstanceId, RuntimeMode, ThreadId};
use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumCount, EnumIter, EnumString};
use ts_rs::TS;
use utoipa::ToSchema;

/// All 9 supported external agent harness drivers (zero built-in LLM harness).
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, AsRefStr,
    Display, EnumString, EnumIter, EnumCount, TS, ToSchema,
)]
pub enum ProviderDriverKind {
    #[serde(rename = "claudeAgent")]
    #[strum(serialize = "claudeAgent")]
    ClaudeAgent,
    #[serde(rename = "codex")]
    #[strum(serialize = "codex")]
    Codex,
    #[serde(rename = "copilot")]
    #[strum(serialize = "copilot")]
    Copilot,
    #[serde(rename = "opencode")]
    #[strum(serialize = "opencode")]
    OpenCode,
    #[serde(rename = "pi")]
    #[strum(serialize = "pi")]
    Pi,
    #[serde(rename = "cursor")]
    #[strum(serialize = "cursor")]
    Cursor,
    #[serde(rename = "acp")]
    #[strum(serialize = "acp")]
    Acp,
    #[serde(rename = "muse")]
    #[strum(serialize = "muse")]
    Muse,
    #[serde(rename = "fx")]
    #[strum(serialize = "fx")]
    Fx,
}

impl ProviderDriverKind {
    /// Default binary executable name for local host discovery.
    #[must_use]
    pub const fn default_binary(self) -> &'static str {
        match self {
            Self::ClaudeAgent => "claude",
            Self::Codex => "codex",
            Self::Copilot => "copilot",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Cursor => "cursor-agent",
            Self::Acp => "acp-agent",
            Self::Muse => "muse",
            Self::Fx => "fx",
        }
    }

    /// Human-readable display name.
    #[must_use]
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::ClaudeAgent => "Claude Code",
            Self::Codex => "Codex",
            Self::Copilot => "GitHub Copilot",
            Self::OpenCode => "OpenCode",
            Self::Pi => "Pi",
            Self::Cursor => "Cursor Agent",
            Self::Acp => "ACP Agent",
            Self::Muse => "Muse",
            Self::Fx => "Fx",
        }
    }
}

/// Compatibility classification matching T3 Code `ServerProviderCompatibilityStatus`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum CompatibilityStatus {
    Supported,
    Graceful,
    Unsupported,
    Broken,
    Unknown,
}

/// Compatibility advisory attached to a discovered provider snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompatibilityAdvisory {
    pub status: CompatibilityStatus,
    pub message: Option<String>,
    pub recommended_version: Option<String>,
    pub recommended_range: Option<String>,
}

/// Reasoning / effort level options forwarded to external harnesses.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum EffortLevel {
    Low,
    Medium,
    High,
    Xhigh,
}

/// Per-turn session options forwarded to harness drivers.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HarnessOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<EffortLevel>,
    #[serde(default)]
    pub thinking: bool,
    #[serde(default)]
    pub fast_mode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_session_id: Option<String>,
    #[serde(default)]
    pub fork_session: bool,
    #[serde(default)]
    pub extra: BTreeMap<String, String>,
}

/// Capability matrix reported by each external harness driver.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub driver: ProviderDriverKind,
    pub supports_resume: bool,
    pub supports_fork: bool,
    pub supports_interrupt: bool,
    pub supports_approvals: bool,
    pub supports_effort: bool,
    pub supports_thinking: bool,
    pub supports_fast_mode: bool,
    pub supports_mcp_servers: bool,
    pub supports_streaming_deltas: bool,
    pub supported_runtime_modes: Vec<RuntimeMode>,
}

/// Model entry exposed by `provider.listModels` and `provider.getCatalog`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelDescriptor {
    pub id: String,
    pub name: String,
    pub driver: ProviderDriverKind,
    pub context_window: u32,
    pub supports_thinking: bool,
    pub supports_effort: bool,
    pub supports_fast_mode: bool,
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effort_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

/// Authentication state for a provider instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ProviderAuthState {
    Authenticated,
    Unauthenticated,
    Pending,
    Expired,
    Error,
}

/// Snapshot of a provider's authentication status.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthStatus {
    pub instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub state: ProviderAuthState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub updated_at_ms: i64,
}

/// Installation state for a managed external harness binary.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ProviderInstallState {
    NotInstalled,
    Installing,
    Installed,
    Removing,
    Failed,
    Cancelled,
}

/// Progress snapshot emitted on `provider.install.subscribe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstallSnapshot {
    pub instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub state: ProviderInstallState,
    pub progress_pct: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub updated_at_ms: i64,
}

/// Discovered provider snapshot returned by `provider.getCatalog` / `provider.refresh`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalogEntry {
    pub instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub display_name: String,
    pub enabled: bool,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub auth_state: ProviderAuthState,
    pub capabilities: ProviderCapabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compatibility_advisory: Option<CompatibilityAdvisory>,
    pub models: Vec<ModelDescriptor>,
}

/// Full provider catalog payload.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalog {
    pub providers: Vec<ProviderCatalogEntry>,
    pub refreshed_at_ms: i64,
}

/// Request to start or continue a turn on a harness session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnRequest {
    pub thread_id: ThreadId,
    pub turn_id: String,
    pub prompt_prefix: String,
    pub dynamic_context: String,
    pub user_prompt: String,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub options: HarnessOptions,
}

/// Approval response sent back to a harness driver.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowAlways,
    Deny,
}

/// Token usage report normalized across all 7 external harnesses.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

/// Normalized streaming event emitted by every [`crate::driver::ProviderDriver`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DriverEvent {
    SessionStarted {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
    TextDelta {
        text: String,
    },
    ThinkingDelta {
        text: String,
    },
    ToolCallStarted {
        call_id: String,
        name: String,
        input_json: String,
    },
    ToolCallCompleted {
        call_id: String,
        name: String,
        output_json: String,
        is_error: bool,
    },
    ApprovalRequested {
        request_id: String,
        tool_name: String,
        input_json: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    TurnCompleted {
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stop_reason: Option<String>,
        usage: TokenUsage,
    },
    TurnFailed {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
    Notice {
        level: String,
        message: String,
    },
    AvailableCommands {
        commands: Vec<crate::capabilities::SlashCommandSpec>,
    },
    ModeChanged {
        mode: String,
    },
    UsageUpdated {
        usage: TokenUsage,
    },
}

/// ChatGPT profile handoff event for `provider.chatgpt.handoff.subscribe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptHandoffEvent {
    pub instance_id: ProviderInstanceId,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub updated_at_ms: i64,
}
