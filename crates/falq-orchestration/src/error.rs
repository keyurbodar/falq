//! Typed orchestration errors mapping cleanly to `falq_types::DomainError`.

use falq_durable::DurableError;
use falq_store::StoreError;
use falq_types::{DomainError, InteractionMode, RuntimeMode};
use thiserror::Error;

/// Errors returned by [`crate::OrchestrationService`].
#[derive(Debug, Error)]
pub enum OrchestrationError {
    #[error("thread {0:?} not found")]
    ThreadNotFound(String),

    #[error("turn item {0:?} not found")]
    TurnItemNotFound(String),

    #[error("handoff {0:?} not found")]
    HandoffNotFound(String),

    #[error("runtime mode {requested} exceeds ceiling {ceiling} for thread {thread_id:?}")]
    RuntimeModeRefused {
        thread_id: String,
        requested: RuntimeMode,
        ceiling: RuntimeMode,
    },

    #[error("interaction mode {requested} exceeds ceiling {ceiling} for thread {thread_id:?}")]
    InteractionModeRefused {
        thread_id: String,
        requested: InteractionMode,
        ceiling: InteractionMode,
    },

    #[error("sequence conflict: {0}")]
    SequenceConflict(String),

    #[error("invalid command: {0}")]
    Invalid(String),

    #[error("store error: {0}")]
    Store(#[from] StoreError),

    #[error("durable error: {0}")]
    Durable(#[from] DurableError),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

impl From<OrchestrationError> for DomainError {
    fn from(err: OrchestrationError) -> Self {
        match err {
            OrchestrationError::ThreadNotFound(id) => Self::NotFound {
                resource: "thread",
                id,
                code: "thread_not_found",
            },
            OrchestrationError::TurnItemNotFound(id) => Self::NotFound {
                resource: "turn_item",
                id,
                code: "turn_item_not_found",
            },
            OrchestrationError::HandoffNotFound(id) => Self::NotFound {
                resource: "handoff",
                id,
                code: "handoff_not_found",
            },
            OrchestrationError::RuntimeModeRefused { .. } => Self::Forbidden {
                code: "runtime_mode_refused",
                reason: "runtime_mode_ceiling_exceeded",
                message: err.to_string(),
            },
            OrchestrationError::InteractionModeRefused { .. } => Self::Forbidden {
                code: "interaction_mode_refused",
                reason: "interaction_mode_ceiling_exceeded",
                message: err.to_string(),
            },
            OrchestrationError::SequenceConflict(message) => Self::Conflict {
                code: "sequence_conflict",
                reason: "expected_seq_mismatch",
                message,
            },
            OrchestrationError::Invalid(message) => Self::InvalidRequest {
                reason: "invalid_orchestration_command",
                message,
                detail: None,
            },
            OrchestrationError::Store(e) => Self::Internal(e.to_string()),
            OrchestrationError::Durable(e) => Self::Internal(e.to_string()),
            OrchestrationError::Json(e) => Self::Internal(e.to_string()),
        }
    }
}
