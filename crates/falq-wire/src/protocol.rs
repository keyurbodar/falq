//! Canonical Rust-owned WebSocket wire protocol for `falq`.
//!
//! Every frame is tagged with `"op"` in camelCase (`call`, `subscribe`, `unsubscribe`, `ping`,
//! `reply`, `event`, `end`, `error`, `pong`). TypeScript bindings are generated directly from
//! these definitions via `ts-rs`.

use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Client-to-server WebSocket message envelope.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ClientMsg {
    Call {
        id: String,
        method: String,
        #[serde(default)]
        params: serde_json::Value,
    },
    Subscribe {
        id: String,
        method: String,
        #[serde(default)]
        params: serde_json::Value,
        #[serde(default)]
        epoch: Option<String>,
        #[serde(default)]
        #[ts(type = "number | null")]
        offset: Option<u64>,
    },
    Unsubscribe {
        id: String,
    },
    Ping,
}

/// Server-to-client WebSocket message envelope.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ServerMsg {
    Reply {
        id: String,
        value: serde_json::Value,
    },
    Event {
        id: String,
        value: serde_json::Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        epoch: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "number")]
        offset: Option<u64>,
    },
    End {
        id: String,
    },
    Error {
        id: String,
        error: WireRpcError,
    },
    Pong,
}

/// Canonical tagged RPC error payload sent in [`ServerMsg::Error`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WireRpcError {
    #[serde(rename = "_tag")]
    pub tag: String,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub required_scope: Option<String>,
}

impl WireRpcError {
    /// Creates a new `ServerRpcError` with the given code and message.
    #[must_use]
    pub fn server(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            tag: "ServerRpcError".to_owned(),
            code: code.into(),
            message: message.into(),
            required_scope: None,
        }
    }
}

impl From<DomainError> for WireRpcError {
    fn from(err: DomainError) -> Self {
        let body = err.to_wire_body(None);
        let tag = match err {
            DomainError::Forbidden { .. } => "EnvironmentAuthorizationError",
            DomainError::NotFound { .. }
            | DomainError::Conflict { .. }
            | DomainError::InvalidRequest { .. }
            | DomainError::AuthInvalid { .. }
            | DomainError::ScopeRequired { .. }
            | DomainError::UpstreamUnavailable { .. }
            | DomainError::RateLimited { .. }
            | DomainError::Internal(_) => "ServerRpcError",
        };
        Self {
            tag: tag.to_owned(),
            code: body.code,
            message: body.message,
            required_scope: body.required_scope,
        }
    }
}
