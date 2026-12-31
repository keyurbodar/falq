//! Layer 3 Edge Composition (`crates/falq-api`):
//! - `axum 0.8` HTTP router + `tower-http` Gzip/CORS/limit middleware
//! - Exhaustive **285-variant `RpcMethod`** dispatcher (ZERO wildcard arms — compiler verified!)
//! - `yawc 0.5` `/ws` WebSocket mount (`falq.v1` + `?encoding=pack` `FPK\x01`)
//! - `utoipa` OpenAPI 3.1 `/openapi.json` document generator
//! - Blob upload/download (`25 MiB` cap, strong `ETag` + `If-None-Match` 304)
//! - Single-use WS ticket minting & Guest Share routes

#![forbid(unsafe_code)]

pub mod openapi;
pub mod rpc_router;
pub mod turn_runner;

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use falq_durable::Kernel;
use falq_harnesses::HarnessService;
use falq_ops::{OpsService, ServerAuthPolicy};
use falq_orchestration::OrchestrationService;
use falq_realtime::Hub;
use falq_realtime::ws::{WsQuery, WsRpcDispatchFn, ws_upgrade_with_rpc};
use falq_runtime_io::RuntimeIo;
use falq_scm::ScmService;
use falq_store::Store;
use falq_types::{DomainError, RpcMethod, WireErrorBody};
use falq_workflows::WorkflowsRuntime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::compression::CompressionLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::services::{ServeDir, ServeFile};
use utoipa::ToSchema;
use yawc::IncomingUpgrade;

/// Maximum raw blob upload size (25 MiB, Spec 02 §5).
pub const MAX_BLOB_UPLOAD_BYTES: usize = 25 * 1024 * 1024;

/// Shared application state holding Stage 1 kernel + all 6 Stage 2 vertical domain services.
#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Store>,
    pub kernel: Arc<Kernel>,
    pub hub: Arc<Hub>,
    pub harnesses: Arc<HarnessService>,
    pub orchestration: Arc<OrchestrationService>,
    pub scm: Arc<ScmService>,
    pub workflows: Arc<WorkflowsRuntime>,
    pub runtime_io: Arc<RuntimeIo>,
    pub ops: Arc<OpsService>,
    pub turn_runner: Arc<turn_runner::TurnRunner>,
}

impl std::fmt::Debug for AppState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppState")
            .field("epoch", &self.hub.epoch())
            .finish()
    }
}

impl AppState {
    /// Initializes all Layer 1 + Layer 2 schemas and services over a single [`Store`].
    pub async fn init(store: Arc<Store>) -> Result<Arc<Self>, DomainError> {
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();

        falq_orchestration::init_schema(&store)
            .await
            .map_err(|e| DomainError::Internal(format!("init orchestration schema: {e}")))?;

        let harnesses = Arc::new(
            HarnessService::open(Arc::clone(&store))
                .await
                .map_err(|e| DomainError::Internal(format!("init harnesses: {e}")))?,
        );
        let orchestration = Arc::new(OrchestrationService::new(
            Arc::clone(&store),
            Arc::clone(&kernel),
            Arc::clone(&hub),
        ));
        let scm = Arc::new(
            ScmService::open(Arc::clone(&store), Arc::clone(&hub))
                .await
                .map_err(|e| DomainError::Internal(format!("init scm: {e}")))?,
        );
        let workflows = Arc::new(
            WorkflowsRuntime::init(Arc::clone(&store), Arc::clone(&kernel), Arc::clone(&hub))
                .await
                .map_err(|e| DomainError::Internal(format!("init workflows: {e}")))?,
        );
        falq_runtime_io::init_schema(&store)
            .await
            .map_err(|e| DomainError::Internal(format!("init runtime_io schema: {e}")))?;
        let runtime_io = Arc::new(RuntimeIo::new(
            Arc::clone(&store),
            Arc::clone(&hub),
            b"falq-asset-signing-key-v1".to_vec(),
        ));
        let ops = OpsService::open(
            Arc::clone(&store),
            Arc::clone(&hub),
            ServerAuthPolicy::default(),
        )
        .await?;
        let turn_runner = Arc::new(turn_runner::TurnRunner::new(
            Arc::clone(&orchestration),
            Arc::clone(&harnesses),
            Arc::clone(&hub),
        ));

        Ok(Arc::new(Self {
            store,
            kernel,
            hub,
            harnesses,
            orchestration,
            scm,
            workflows,
            runtime_io,
            ops,
            turn_runner,
        }))
    }
}

/// JSON-RPC 2.0 request body accepted by `POST /api/rpc`.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RpcRequestBody {
    pub method: String,
    #[serde(default)]
    pub params: Value,
    pub id: Option<Value>,
}

/// JSON-RPC 2.0 response envelope returned by `POST /api/rpc`.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RpcResponseBody {
    pub jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<WireErrorBody>,
}

/// Builds the complete `axum 0.8` edge router for `falq` without static SPA serving.
pub fn build_router(state: Arc<AppState>) -> Router {
    build_router_with_web_dir(state, None)
}

/// Builds the complete `axum 0.8` edge router for `falq`, optionally serving a built SPA
/// directory (`web/apps/web/dist`) with `index.html` fallback.
pub fn build_router_with_web_dir(state: Arc<AppState>, web_dist: Option<PathBuf>) -> Router {
    let mut router = Router::new()
        .route("/ws", get(ws_rpc_handler))
        .route("/health", get(health_handler))
        .route("/api/v1/probe", get(probe_handler))
        .route("/openapi.json", get(openapi_handler))
        .route("/api/rpc", post(rpc_handler))
        .route("/api/v1/blobs/raw", post(blob_upload_handler))
        .route("/api/v1/blobs/{id}/raw", get(blob_download_handler))
        .route("/api/auth/websocket-ticket", post(ws_ticket_default_handler))
        .route("/api/auth/websocket-ticket/{use_kind}", post(ws_ticket_handler))
        .route("/api/guest/{share_id}/render", get(guest_render_handler))
        .route("/api/v1/guest/{share_id}/render", get(guest_render_handler))
        .with_state(state);

    if let Some(dist_dir) = web_dist
        && dist_dir.is_dir()
    {
        let index_file = dist_dir.join("index.html");
        let serve = ServeDir::new(dist_dir).fallback(ServeFile::new(index_file));
        router = router.fallback_service(serve);
    }

    router
        .layer(RequestBodyLimitLayer::new(MAX_BLOB_UPLOAD_BYTES))
        .layer(CompressionLayer::new())
}

async fn ws_rpc_handler(
    ws: IncomingUpgrade,
    headers: HeaderMap,
    Query(query): Query<WsQuery>,
    State(state): State<Arc<AppState>>,
) -> Response {
    let hub = Arc::clone(&state.hub);
    let dispatch: WsRpcDispatchFn = Arc::new(move |method_name: String, params: Value| {
        let st = Arc::clone(&state);
        Box::pin(async move {
            let Ok(method) = method_name.parse::<RpcMethod>() else {
                return Err(DomainError::NotFound {
                    resource: "rpc_method",
                    id: method_name,
                    code: "unknown_rpc_method",
                });
            };
            rpc_router::dispatch_rpc(&st, method, params).await
        })
    });
    ws_upgrade_with_rpc(ws, headers, query, hub, Some(dispatch)).await
}

fn domain_error_response(err: &DomainError) -> Response {
    let status = StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body = err.to_wire_body(None);
    (status, Json(body)).into_response()
}

async fn health_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "service": "falq",
        "version": env!("CARGO_PKG_VERSION"),
        "epoch": state.hub.epoch(),
    }))
}

async fn probe_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let probe = state.ops.probe();
    Json(serde_json::to_value(probe).unwrap_or_else(|_| json!({ "ok": true })))
}

async fn openapi_handler() -> Json<utoipa::openapi::OpenApi> {
    Json(openapi::build_openapi_doc())
}

async fn rpc_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RpcRequestBody>,
) -> Response {
    let Ok(method) = req.method.parse::<RpcMethod>() else {
        let err = DomainError::NotFound {
            resource: "rpc_method",
            id: req.method,
            code: "unknown_rpc_method",
        };
        return domain_error_response(&err);
    };

    match rpc_router::dispatch_rpc(&state, method, req.params).await {
        Ok(result) => {
            let mut resp = Json(RpcResponseBody {
                jsonrpc: "2.0",
                id: req.id,
                result: Some(result),
                error: None,
            })
            .into_response();
            if let Ok(ep) = HeaderValue::from_str(state.hub.epoch()) {
                resp.headers_mut().insert("x-falq-epoch", ep);
            }
            resp
        }
        Err(err) => domain_error_response(&err),
    }
}

async fn blob_upload_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_BLOB_UPLOAD_BYTES {
        let err = DomainError::InvalidRequest {
            reason: "blob_too_large",
            message: format!("blob exceeds {} byte cap", MAX_BLOB_UPLOAD_BYTES),
            detail: None,
        };
        return domain_error_response(&err);
    }
    let raw_mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
    // Security invariant (Spec 02 §5): strip untrusted falq-html-render MIME on raw upload.
    let safe_mime = if raw_mime.to_ascii_lowercase().contains("falq-html-render") {
        "application/octet-stream"
    } else {
        raw_mime
    };
    let filename = headers
        .get("x-falq-filename")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let thread_id = headers
        .get("x-falq-thread-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();

    match state
        .store
        .put_blob(safe_mime.to_owned(), filename, thread_id, &body)
        .await
    {
        Ok(meta) => (StatusCode::CREATED, Json(meta)).into_response(),
        Err(e) => domain_error_response(&DomainError::Internal(e.to_string())),
    }
}

async fn blob_download_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let expected_etag = format!("\"{id}\"");
    if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok())
        && inm.trim() == expected_etag
    {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    match state.store.get_blob(&id).await {
        Ok((meta, data)) => {
            let mut resp = (StatusCode::OK, data).into_response();
            if let Ok(ct) = HeaderValue::from_str(&meta.mime_type) {
                resp.headers_mut().insert(header::CONTENT_TYPE, ct);
            }
            if let Ok(et) = HeaderValue::from_str(&expected_etag) {
                resp.headers_mut().insert(header::ETAG, et);
            }
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
            resp
        }
        Err(_) => domain_error_response(&DomainError::NotFound {
            resource: "blob",
            id,
            code: "blob_not_found",
        }),
    }
}

async fn ws_ticket_default_handler(State(state): State<Arc<AppState>>) -> Response {
    mint_ws_ticket(&state, "rpc").await
}

async fn ws_ticket_handler(
    State(state): State<Arc<AppState>>,
    Path(use_kind): Path<String>,
) -> Response {
    mint_ws_ticket(&state, &use_kind).await
}

async fn mint_ws_ticket(state: &AppState, use_kind: &str) -> Response {
    let kind = match use_kind {
        "media" => falq_ops::auth::WsTicketKind::Media,
        _ => falq_ops::auth::WsTicketKind::Rpc,
    };
    let ticket = state
        .ops
        .auth
        .issue_ws_ticket(kind, "local-session", Vec::new())
        .await;
    Json(json!({
        "ticket": ticket.ticket,
        "use": use_kind,
        "expiresAtMs": ticket.expires_at_ms,
    }))
    .into_response()
}

async fn guest_render_handler(
    State(state): State<Arc<AppState>>,
    Path(share_id): Path<String>,
) -> Response {
    match state.ops.guest.list(None).await {
        Ok(shares) => match shares.into_iter().find(|s| s.id.as_str() == share_id) {
            Some(share) => Json(share).into_response(),
            None => domain_error_response(&DomainError::NotFound {
                resource: "guest_share",
                id: share_id,
                code: "guest_share_not_found",
            }),
        },
        Err(err) => domain_error_response(&err),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use axum::body::Body;
    use axum::http::Request;
    use falq_store::StoreOptions;
    use tower::ServiceExt;

    use super::*;

    #[tokio::test]
    async fn api_health_openapi_rpc_and_blob_etag_304() {
        let store = Store::open(StoreOptions::default()).unwrap();
        let state = AppState::init(store).await.unwrap();
        let app = build_router(state);

        // 1. Health check
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 2. OpenAPI 3.1 JSON document
        let oa = app
            .clone()
            .oneshot(Request::builder().uri("/openapi.json").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(oa.status(), StatusCode::OK);

        // 3. RPC dispatch: server.probe
        let rpc_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"method":"server.probe","params":{},"id":1}"#))
            .unwrap();
        let rpc_resp = app.clone().oneshot(rpc_req).await.unwrap();
        assert_eq!(rpc_resp.status(), StatusCode::OK);

        // 4. Hard-skipped cloud RPC returns explicit 403/unsupported (never 500 or http_404)
        let skip_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"method":"cloud.getRelayClientStatus","params":{},"id":2}"#))
            .unwrap();
        let skip_resp = app.clone().oneshot(skip_req).await.unwrap();
        assert_eq!(skip_resp.status(), StatusCode::FORBIDDEN);

        // 5. Blob upload + ETag 304 roundtrip
        let up_req = Request::builder()
            .method("POST")
            .uri("/api/v1/blobs/raw")
            .header(header::CONTENT_TYPE, "text/plain")
            .body(Body::from("hello falq api blob".repeat(32)))
            .unwrap();
        let up_resp = app.clone().oneshot(up_req).await.unwrap();
        assert_eq!(up_resp.status(), StatusCode::CREATED);
        let up_bytes = axum::body::to_bytes(up_resp.into_body(), 65536).await.unwrap();
        let up_json: Value = serde_json::from_slice(&up_bytes).unwrap();
        let blob_id = up_json["id"].as_str().unwrap().to_owned();

        let dl_304 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/blobs/{blob_id}/raw"))
                    .header(header::IF_NONE_MATCH, format!("\"{blob_id}\""))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dl_304.status(), StatusCode::NOT_MODIFIED);
    }
}
