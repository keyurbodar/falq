//! Sealed `DomainError` matching T3 Code's exact HTTP status codes and semantic wire codes.
//!
//! Handler 404s NEVER emit `"http_404"` (which `client-runtime` treats as a missing route).

use serde::Serialize;
use thiserror::Error;
use ts_rs::TS;
use utoipa::ToSchema;

/// Canonical wire error body returned by Falq HTTP/WS boundaries.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WireErrorBody {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_permission: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
}

/// Sealed domain error enum across all Falq crates.
#[derive(Debug, Error)]
pub enum DomainError {
    #[error("{resource} {id:?} not found")]
    NotFound {
        resource: &'static str,
        id: String,
        code: &'static str,
    },

    #[error("conflict ({reason}): {message}")]
    Conflict {
        code: &'static str,
        reason: &'static str,
        message: String,
    },

    #[error("invalid request ({reason}): {message}")]
    InvalidRequest {
        reason: &'static str,
        message: String,
        detail: Option<String>,
    },

    #[error("unauthorized ({reason}): {message}")]
    AuthInvalid {
        reason: &'static str,
        credential_failure_reason: Option<&'static str>,
        message: String,
    },

    #[error("missing required scope {required_permission}")]
    ScopeRequired {
        required_scope: String,
        required_permission: String,
    },

    #[error("forbidden ({reason}): {message}")]
    Forbidden {
        code: &'static str,
        reason: &'static str,
        message: String,
    },

    #[error("upstream unavailable ({reason}): {message}")]
    UpstreamUnavailable {
        code: &'static str,
        reason: &'static str,
        message: String,
    },

    #[error("rate limited: {message}")]
    RateLimited {
        retry_after_seconds: u32,
        message: String,
    },

    #[error("internal error: {0}")]
    Internal(String),
}

impl DomainError {
    /// Returns the exact HTTP status code (never 502 — upstream failures use 503 for Cloudflare safety).
    #[must_use]
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::NotFound { .. } => 404,
            Self::Conflict { .. } => 409,
            Self::InvalidRequest { .. } => 400,
            Self::AuthInvalid { .. } => 401,
            Self::ScopeRequired { .. } | Self::Forbidden { .. } => 403,
            Self::UpstreamUnavailable { .. } => 503,
            Self::RateLimited { .. } => 429,
            Self::Internal(_) => 500,
        }
    }

    /// Converts this error into the canonical T3/Falq wire JSON body.
    #[must_use]
    pub fn to_wire_body(&self, trace_id: Option<String>) -> WireErrorBody {
        match self {
            Self::NotFound { code, resource, .. } => WireErrorBody {
                code: (*code).to_owned(),
                reason: Some(format!("{resource}_not_found")),
                message: self.to_string(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::Conflict { code, reason, message } => WireErrorBody {
                code: (*code).to_owned(),
                reason: Some((*reason).to_owned()),
                message: message.clone(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::InvalidRequest { reason, message, detail } => WireErrorBody {
                code: "invalid_request".to_owned(),
                reason: Some((*reason).to_owned()),
                message: message.clone(),
                detail: detail.clone(),
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::AuthInvalid { reason, message, .. } => WireErrorBody {
                code: "auth_invalid".to_owned(),
                reason: Some((*reason).to_owned()),
                message: message.clone(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::ScopeRequired { required_scope, required_permission } => WireErrorBody {
                code: "insufficient_scope".to_owned(),
                reason: Some(required_permission.clone()),
                message: self.to_string(),
                detail: None,
                required_scope: Some(required_scope.clone()),
                required_permission: Some(required_permission.clone()),
                trace_id,
            },
            Self::Forbidden { code, reason, message } => WireErrorBody {
                code: (*code).to_owned(),
                reason: Some((*reason).to_owned()),
                message: message.clone(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::UpstreamUnavailable { code, reason, message } => WireErrorBody {
                code: (*code).to_owned(),
                reason: Some((*reason).to_owned()),
                message: message.clone(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::RateLimited { message, .. } => WireErrorBody {
                code: "rate_limited".to_owned(),
                reason: Some("rate_limited".to_owned()),
                message: message.clone(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
            Self::Internal(msg) => WireErrorBody {
                code: "internal_error".to_owned(),
                reason: Some("internal_error".to_owned()),
                message: msg.clone(),
                detail: None,
                required_scope: None,
                required_permission: None,
                trace_id,
            },
        }
    }
}
