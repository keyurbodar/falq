//! OpenAPI 3.1 document builder for `GET /openapi.json` and `falq openapi`.

use falq_types::{AuthScope, InteractionMode, RuntimeMode, ThreadId, WireErrorBody};
use utoipa::OpenApi;

use crate::{RpcRequestBody, RpcResponseBody};

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Falq Control Plane API",
        version = "0.1.0",
        description = "Rust 2024 AI Agent OS & Control Plane (100% T3 Code Parity++ — 285 canonical RPCs)"
    ),
    components(schemas(
        ThreadId,
        AuthScope,
        RuntimeMode,
        InteractionMode,
        WireErrorBody,
        RpcRequestBody,
        RpcResponseBody
    ))
)]
struct FalqOpenApiDoc;

/// Builds the canonical OpenAPI 3.1 specification document, automatically merging every
/// `utoipa-axum` route declared in [`crate::rest::falq_rest_router`].
#[must_use]
pub fn build_openapi_doc() -> utoipa::openapi::OpenApi {
    let mut doc = FalqOpenApiDoc::openapi();
    let (_, rest_api) = crate::rest::falq_rest_router().split_for_parts();
    doc.merge(rest_api);
    doc
}
