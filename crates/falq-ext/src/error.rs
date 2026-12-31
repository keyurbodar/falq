//! Error types for the `falq-ext` plugin microkernel.

use falq_types::DomainError;
use thiserror::Error;

/// Errors returned by plugin manifest parsing, `ServiceGraph` staging,
/// runtime dispatch, crash quarantine, and safe-mode handling.
#[derive(Debug, Error)]
pub enum ExtError {
    #[error("invalid plugin manifest: {0}")]
    InvalidManifest(String),

    #[error("service provider selection failed: {0}")]
    Select(String),

    #[error("service dependency cycle detected: {}", .0.join(" -> "))]
    Cycle(Vec<String>),

    #[error("engine version incompatible: {0}")]
    EngineIncompatible(String),

    #[error("plugin {ext_id} (bundle {bundle_hash}) quarantined after {crashes} crashes")]
    Quarantined {
        ext_id: String,
        bundle_hash: String,
        crashes: u32,
    },

    #[error("plugin microkernel is in safe mode: {0}")]
    SafeMode(String),

    #[error("extension store error: {0}")]
    Store(String),

    #[error("extension io error: {0}")]
    Io(String),

    #[error("extension runtime error: {0}")]
    Runtime(String),

    #[error("extension resource not found: {0}")]
    NotFound(String),
}

impl From<std::io::Error> for ExtError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

impl From<ExtError> for DomainError {
    fn from(err: ExtError) -> Self {
        match err {
            ExtError::InvalidManifest(msg) => Self::InvalidRequest {
                reason: "invalid_plugin_manifest",
                message: msg,
                detail: None,
            },
            ExtError::Select(msg) => Self::Conflict {
                code: "plugin_select_failed",
                reason: "service_selection_failed",
                message: msg,
            },
            ExtError::Cycle(path) => Self::Conflict {
                code: "plugin_dependency_cycle",
                reason: "service_dependency_cycle",
                message: format!("dependency cycle: {}", path.join(" -> ")),
            },
            ExtError::EngineIncompatible(msg) => Self::Conflict {
                code: "plugin_engine_incompatible",
                reason: "engine_incompatible",
                message: msg,
            },
            ExtError::Quarantined {
                ext_id,
                bundle_hash,
                crashes,
            } => Self::Conflict {
                code: "plugin_quarantined",
                reason: "crash_quarantine",
                message: format!(
                    "plugin {ext_id} (bundle {bundle_hash}) quarantined after {crashes} crashes"
                ),
            },
            ExtError::SafeMode(msg) => Self::UpstreamUnavailable {
                code: "plugin_safe_mode",
                reason: "safe_mode",
                message: msg,
            },
            ExtError::Store(msg) => Self::Internal(format!("ext store: {msg}")),
            ExtError::Io(msg) => Self::Internal(format!("ext io: {msg}")),
            ExtError::Runtime(msg) => Self::UpstreamUnavailable {
                code: "plugin_runtime_error",
                reason: "runtime_error",
                message: msg,
            },
            ExtError::NotFound(id) => Self::NotFound {
                resource: "plugin",
                id,
                code: "plugin_not_found",
            },
        }
    }
}
