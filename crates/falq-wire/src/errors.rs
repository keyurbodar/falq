//! Exact Effect v4 tagged error envelopes (`#[serde(tag = "_tag")]`) matching `@t3tools/contracts`.
//!
//! Uses `generated::primary_error_tag(rpc_tag)` so **every single one of the 285 WS RPCs**
//! emits an Effect-schema-valid `_tag` automatically without hand-written per-RPC error tables.

use falq_types::DomainError;
use serde_json::{Value, json};

use crate::generated;

/// Encodes a [`DomainError`] as the exact Effect v4 tagged error JSON object expected by `rpc_tag`.
#[must_use]
pub fn tagged_error_json(rpc_tag: &str, err: &DomainError) -> Value {
    let message = err.to_string();
    if matches!(err, DomainError::Forbidden { .. }) {
        return json!({
            "_tag": "EnvironmentAuthorizationError",
            "reason": "forbidden",
            "message": message,
        });
    }
    let tag = generated::primary_error_tag(rpc_tag);
    if matches!(
        tag,
        "ProjectMutationError"
            | "OrchestrationV2ThreadLaunchError"
            | "OrchestrationCommandError"
    ) {
        return json!({
            "_tag": tag,
            "commandId": "",
            "message": message,
        });
    }
    if tag == "ServerRpcError" {
        return json!({
            "_tag": "ServerRpcError",
            "code": err.to_wire_body(None).code,
            "message": message,
        });
    }
    json!({
        "_tag": tag,
        "message": message,
    })
}
