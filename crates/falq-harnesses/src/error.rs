//! Typed errors for `falq-harnesses` with lossless mapping to [`DomainError`].

use falq_store::StoreError;
use falq_types::DomainError;
use thiserror::Error;

/// Errors emitted by harness drivers, discovery, MCP gateway, and MCP apps.
#[derive(Debug, Error)]
pub enum HarnessError {
    #[error("provider {instance_id} not found")]
    ProviderNotFound { instance_id: String },

    #[error("session {session_id} not found")]
    SessionNotFound { session_id: String },

    #[error("mcp server {name} not found")]
    McpServerNotFound { name: String },

    #[error("mcp app resource {uri} not found")]
    McpResourceNotFound { uri: String },

    #[error("tool {name} not found")]
    ToolNotFound { name: String },

    #[error("invalid request ({reason}): {message}")]
    InvalidRequest {
        reason: &'static str,
        message: String,
    },

    #[error("mode escalation denied ({reason}): {message}")]
    EscalationDenied {
        reason: &'static str,
        message: String,
    },

    #[error("protocol error from {driver}: {message}")]
    Protocol { driver: String, message: String },

    #[error("upstream unavailable ({driver}): {message}")]
    Unavailable { driver: String, message: String },

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("store error: {0}")]
    Store(#[from] StoreError),
}

impl From<HarnessError> for DomainError {
    fn from(err: HarnessError) -> Self {
        match err {
            HarnessError::ProviderNotFound { instance_id } => Self::NotFound {
                resource: "provider",
                id: instance_id,
                code: "provider_not_found",
            },
            HarnessError::SessionNotFound { session_id } => Self::NotFound {
                resource: "session",
                id: session_id,
                code: "session_not_found",
            },
            HarnessError::McpServerNotFound { name } => Self::NotFound {
                resource: "mcp_server",
                id: name,
                code: "mcp_server_not_found",
            },
            HarnessError::McpResourceNotFound { uri } => Self::NotFound {
                resource: "mcp_resource",
                id: uri,
                code: "mcp_resource_not_found",
            },
            HarnessError::ToolNotFound { name } => Self::NotFound {
                resource: "tool",
                id: name,
                code: "tool_not_found",
            },
            HarnessError::InvalidRequest { reason, message } => Self::InvalidRequest {
                reason,
                message,
                detail: None,
            },
            HarnessError::EscalationDenied { reason, message } => Self::Forbidden {
                code: reason,
                reason,
                message,
            },
            HarnessError::Protocol { driver, message } => Self::UpstreamUnavailable {
                code: "harness_protocol_error",
                reason: "protocol_error",
                message: format!("{driver}: {message}"),
            },
            HarnessError::Unavailable { driver, message } => Self::UpstreamUnavailable {
                code: "harness_unavailable",
                reason: "harness_unavailable",
                message: format!("{driver}: {message}"),
            },
            HarnessError::Io(e) => Self::Internal(format!("harness io error: {e}")),
            HarnessError::Json(e) => Self::InvalidRequest {
                reason: "invalid_json",
                message: e.to_string(),
                detail: None,
            },
            HarnessError::Store(e) => Self::Internal(format!("harness store error: {e}")),
        }
    }
}
