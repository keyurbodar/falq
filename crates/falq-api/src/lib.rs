//! Layer 3 Edge Composition (`crates/falq-api`):
//! - `axum 0.8` HTTP router + `tower-http` Gzip/CORS/limit middleware
//! - Exhaustive **285-variant `RpcMethod`** dispatcher (ZERO wildcard arms — compiler verified!)
//! - `yawc 0.5` `/ws` WebSocket mount (`falq.v1` + `?encoding=pack` `FPK\x01`)
//! - `utoipa` OpenAPI 3.1 `/openapi.json` document generator
//! - Blob upload/download (`25 MiB` cap, strong `ETag` + `If-None-Match` 304)
//! - Single-use WS ticket minting & Guest Share routes

#![forbid(unsafe_code)]

pub mod openapi;
pub mod rest;
pub mod rpc_router;
pub mod turn_runner;

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use falq_durable::Kernel;
use falq_ext::{ExtService, InstalledPluginRecord, theme::Oklch};
use falq_harnesses::HarnessService;
use falq_ops::{OpsService, ServerAuthPolicy};
use falq_orchestration::OrchestrationService;
use falq_realtime::ws::{WsQuery, WsRpcDispatchFn, ws_upgrade_with_rpc};
use falq_realtime::{Hub, PresenceHub};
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
    pub presence: Arc<PresenceHub>,
    pub harnesses: Arc<HarnessService>,
    pub orchestration: Arc<OrchestrationService>,
    pub scm: Arc<ScmService>,
    pub workflows: Arc<WorkflowsRuntime>,
    pub runtime_io: Arc<RuntimeIo>,
    pub ops: Arc<OpsService>,
    pub ext: Arc<ExtService>,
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
        let presence = PresenceHub::new();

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
        let ext_socket = std::env::temp_dir().join(format!("falq-bun-{}.sock", std::process::id()));
        let ext = ExtService::open(Arc::clone(&store), Arc::clone(&hub), ext_socket).await?;
        let turn_runner = Arc::new(turn_runner::TurnRunner::new(
            Arc::clone(&orchestration),
            Arc::clone(&harnesses),
            Arc::clone(&hub),
        ));

        Ok(Arc::new(Self {
            store,
            kernel,
            hub,
            presence,
            harnesses,
            orchestration,
            scm,
            workflows,
            runtime_io,
            ops,
            ext,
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
    let (t3_rest, _t3_openapi) = rest::t3_rest_router().split_for_parts();
    let mut router = Router::new()
        .merge(t3_rest)
        .route("/ws", get(ws_rpc_handler))
        .route("/health", get(health_handler))
        .route("/api/v1/turns/pending", get(pending_turns_handler))
        .route("/api/v1/bootstrap", get(bootstrap_handler))
        .route("/api/v1/probe", get(probe_handler))
        .route("/openapi.json", get(openapi_handler))
        .route("/api/rpc", post(rpc_handler))
        .route("/api/v1/blobs/raw", post(blob_upload_handler))
        .route("/api/v1/blobs/{id}/raw", get(blob_download_handler))
        .route("/api/auth/websocket-ticket", post(ws_ticket_default_handler))
        .route(
            "/api/v1/auth/session",
            get(auth_session_get_handler)
                .post(auth_session_post_handler)
                .delete(auth_session_delete_handler),
        )
        .route(
            "/api/v1/projects/directory-status",
            get(directory_status_handler),
        )
        .route(
            "/api/v1/projects/recover-directory",
            post(recover_directory_handler),
        )
        .route("/api/v1/workspace/raw", get(workspace_raw_handler))
        .route("/api/preview-stream", get(preview_stream_handler))
        .route("/api/preview/tunnel", get(preview_tunnel_handler))
        .route("/api/event-log/events", post(event_log_events_handler))
        .route(
            "/api/observability/v1/traces",
            post(observability_traces_handler),
        )
        .route("/api/device-hub", get(device_hub_handler))
        .route("/api/accessibility", get(accessibility_handler))
        .route("/api/guest/{share_id}/render", get(guest_render_handler))
        .route("/api/v1/guest/{share_id}/render", get(guest_render_handler))
        .route("/api/v1/extensions", get(extensions_overview_handler))
        .route("/api/v1/extensions/install", post(extensions_install_handler))
        .route(
            "/api/v1/extensions/marketplaces",
            get(extensions_marketplaces_list_handler).post(extensions_marketplaces_add_handler),
        )
        .route(
            "/api/v1/extensions/marketplaces/{name}",
            delete(extensions_marketplaces_delete_handler),
        )
        .route(
            "/api/v1/extensions/tables/{plugin_id}/{table_name}/rows",
            get(extensions_table_list_rows_handler).post(extensions_table_upsert_row_handler),
        )
        .route(
            "/api/v1/extensions/theme/generate",
            post(extensions_theme_generate_handler),
        )
        .route(
            "/api/v1/extensions/preview",
            post(extensions_preview_create_handler),
        )
        .route(
            "/api/v1/extensions/preview/{preview_id}",
            delete(extensions_preview_close_handler),
        )
        .route(
            "/api/v1/extensions/{id}/toggle",
            post(extensions_toggle_handler),
        )
        .route(
            "/api/v1/extensions/{id}/docs",
            get(extensions_docs_handler),
        )
        .route("/api/v1/extensions/{id}", delete(extensions_remove_handler))
        .route("/api/{*rest}", axum::routing::any(api_not_found_handler))
        .with_state(state);

    if let Some(dist_dir) = web_dist
        && dist_dir.is_dir()
    {
        let index_file = dist_dir.join("index.html");
        let serve = ServeDir::new(dist_dir)
            .precompressed_br()
            .precompressed_gzip()
            .fallback(ServeFile::new(index_file));
        router = router.fallback_service(serve);
    }

    router
        .layer(axum::middleware::from_fn(cache_control_middleware))
        .layer(RequestBodyLimitLayer::new(MAX_BLOB_UPLOAD_BYTES))
        .layer(CompressionLayer::new())
}

/// Enforces strict RFC 9111 cache discipline (T3 Code parity):
/// - Content-hashed `/assets/*` and `/extensions/ui/*`: `public, max-age=31536000, immutable`
/// - SPA shell (`/`, `/index.html`, `/sw.js`, `/manifest.webmanifest`) and all `/api/*`,
///   `/.well-known/*`, `/oauth/*`: `no-cache, no-store, must-revalidate` so browsers never
///   serve a stale JS bundle or stale API response after a rebuild.
async fn cache_control_middleware(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path().to_owned();
    let mut resp = next.run(req).await;
    if resp.headers().contains_key(header::CACHE_CONTROL) {
        return resp;
    }
    let cache_val = if path.starts_with("/assets/") || path.starts_with("/extensions/ui/") {
        HeaderValue::from_static("public, max-age=31536000, immutable")
    } else if path == "/"
        || path == "/index.html"
        || path == "/sw.js"
        || path == "/manifest.webmanifest"
        || path.starts_with("/api/")
        || path.starts_with("/.well-known/")
        || path.starts_with("/oauth/")
        || !path.contains('.')
    {
        HeaderValue::from_static("no-cache, no-store, must-revalidate")
    } else {
        return resp;
    };
    resp.headers_mut().insert(header::CACHE_CONTROL, cache_val);
    resp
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

pub(crate) fn domain_error_response(err: &DomainError) -> Response {
    let status = StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body = err.to_wire_body(None);
    (status, Json(body)).into_response()
}

async fn health_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "falq-host".to_owned());
    Json(json!({
        "ok": true,
        "status": "ok",
        "engine": "rust",
        "service": "falq",
        "version": env!("CARGO_PKG_VERSION"),
        "epoch": state.hub.epoch(),
        "environment_id": "falq-local",
        "hostname": hostname,
        "os": std::env::consts::OS,
    }))
}

async fn pending_turns_handler() -> Json<Value> {
    Json(json!({ "pending": [], "turns": [] }))
}

async fn bootstrap_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "falq-host".to_owned());
    let home = std::env::var("HOME").unwrap_or_else(|_| "/home/ubuntu".to_owned());
    let settings = state.ops.settings.snapshot().settings;
    let settings_json = serde_json::to_string(&settings).unwrap_or_else(|_| "{}".to_owned());
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let epoch = state.hub.epoch().to_owned();
    let env_id = format!("env-{epoch}");

    // Detect installed external harnesses + live models so the UI picker is immediately populated.
    let mut harnesses = Vec::new();
    let mut models = Vec::new();
    let opencode_bin = format!("{home}/.local/bin/opencode");
    if std::path::Path::new(&opencode_bin).exists() {
        harnesses.push(json!({
            "id": "opencode",
            "driver": "opencode",
            "binary": opencode_bin,
            "installed": true,
            "path": opencode_bin,
        }));
        models.push(json!({
            "id": "opencode/muse-ember-1.1-free",
            "provider": "opencode",
            "name": "Muse Ember 1.1 (Free)",
            "harness_id": "opencode",
        }));
        models.push(json!({
            "id": "opencode/deepseek-v4.1-flash-free",
            "provider": "opencode",
            "name": "DeepSeek V4.1 Flash (Free)",
            "harness_id": "opencode",
        }));
    }
    let muse_bin = format!("{home}/.local/bin/muse");
    if std::path::Path::new(&muse_bin).exists() {
        harnesses.push(json!({
            "id": "muse",
            "driver": "muse",
            "binary": muse_bin,
            "installed": true,
            "path": muse_bin,
        }));
    }

    Json(json!({
        "epoch": epoch,
        "server_time_ms": now_ms,
        "sequence": 0,
        "version": env!("CARGO_PKG_VERSION"),
        "hostname": hostname,
        "os": std::env::consts::OS,
        "environment_id": env_id,
        "scratch_workspace_root": format!("{home}/.falq/scratch"),
        "projects_dir": format!("{home}/.falq/projects"),
        "projects": [],
        "project_identities": {},
        "threads": [],
        "child_threads": [],
        "pending_turns": [],
        "pending_requests": [],
        "subagents": [],
        "terminals": [],
        "local_servers": [],
        "thread_branches": {},
        "branch_prs": {},
        "project_t3_json": {},
        "thread_pull_requests": [],
        "waiting_thread_ids": [],
        "machines": [],
        "models": models,
        "harnesses": harnesses,
        "commands": [],
        "settings_json": settings_json,
    }))
}

async fn api_not_found_handler(method: axum::http::Method, uri: axum::http::Uri) -> Response {
    tracing::warn!(%method, path = %uri.path(), "unmatched /api route");
    domain_error_response(&DomainError::NotFound {
        resource: "api_route",
        id: format!("{method} {}", uri.path()),
        code: "not_found",
    })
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
        "expiresAt": "2027-12-31T23:59:59.000Z",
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

pub(crate) fn build_local_session_json(state: &AppState) -> Value {
    let policy = state.ops.auth.policy();
    let snapshot = falq_ops::auth::build_access_snapshot(
        true,
        Some("local-session".to_owned()),
        policy.allowed_scopes.clone(),
        None,
        None,
    );
    let _ = policy;
    json!({
        "ok": true,
        "authenticated": snapshot.authenticated,
        "sessionMethod": "browser-session-cookie",
        "sessionId": "local-session",
        "role": "owner",
        "subject": snapshot.subject,
        "scopes": snapshot.scopes,
        "permissions": snapshot.permissions,
        "auth": {
            "policy": "loopback-browser",
            "bootstrapMethods": ["one-time-token"],
            "sessionMethods": ["browser-session-cookie", "bearer-access-token"],
            "sessionCookieName": "falq_session",
            "serverUpdateScope": "environment:maintain",
        },
    })
}

async fn auth_session_get_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(build_local_session_json(&state))
}

async fn auth_session_post_handler(State(state): State<Arc<AppState>>, _body: Bytes) -> Json<Value> {
    Json(build_local_session_json(&state))
}

async fn auth_session_delete_handler() -> Json<Value> {
    Json(json!({
        "ok": true,
        "authenticated": false,
    }))
}

#[derive(Debug, Deserialize)]
struct DirectoryStatusQuery {
    path: String,
}

async fn directory_status_handler(Query(query): Query<DirectoryStatusQuery>) -> Json<Value> {
    let trimmed = query.path.trim();
    let p = std::path::Path::new(trimmed);
    let exists = !trimmed.is_empty() && p.is_dir();
    let is_git_repo = exists && p.join(".git").exists();
    Json(json!({
        "exists": exists,
        "missing": !exists,
        "path": trimmed,
        "isGitRepo": is_git_repo,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoverDirectoryBody {
    action: String,
    path: String,
    #[serde(alias = "new_path")]
    new_path: Option<String>,
    #[serde(alias = "init_git")]
    init_git: Option<bool>,
}

async fn recover_directory_handler(Json(body): Json<RecoverDirectoryBody>) -> Response {
    match body.action.as_str() {
        "recreate" => {
            let trimmed = body.path.trim();
            if trimmed.is_empty() {
                return domain_error_response(&DomainError::InvalidRequest {
                    reason: "invalid_path",
                    message: "path is required".to_owned(),
                    detail: None,
                });
            }
            let target = std::path::Path::new(trimmed);
            if let Err(e) = std::fs::create_dir_all(target) {
                return domain_error_response(&DomainError::Internal(format!(
                    "failed to recreate directory: {e}"
                )));
            }
            if body.init_git.unwrap_or(false)
                && !target.join(".git").exists()
                && let Err(e) = falq_scm::git::git_init(target, None).await
            {
                return domain_error_response(&DomainError::Internal(format!(
                    "failed to initialize git repository: {e}"
                )));
            }
            let is_git_repo = target.join(".git").exists();
            Json(json!({
                "ok": true,
                "action": "recreate",
                "path": trimmed,
                "isGitRepo": is_git_repo,
            }))
            .into_response()
        }
        "relocate" => {
            let Some(new_path) = body.new_path.as_deref().map(str::trim) else {
                return domain_error_response(&DomainError::InvalidRequest {
                    reason: "missing_new_path",
                    message: "newPath is required for relocate".to_owned(),
                    detail: None,
                });
            };
            if new_path.is_empty() || !std::path::Path::new(new_path).is_dir() {
                return domain_error_response(&DomainError::NotFound {
                    resource: "directory",
                    id: new_path.to_owned(),
                    code: "directory_not_found",
                });
            }
            Json(json!({
                "ok": true,
                "action": "relocate",
                "path": new_path,
                "newPath": new_path,
                "new_path": new_path,
            }))
            .into_response()
        }
        other => domain_error_response(&DomainError::InvalidRequest {
            reason: "invalid_action",
            message: format!("unsupported directory recovery action: {other}"),
            detail: None,
        }),
    }
}

#[derive(Debug, Deserialize)]
struct WorkspaceRawQuery {
    root: String,
    path: String,
}

fn guess_content_type(path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("pdf") => "application/pdf",
        Some("txt" | "md" | "rs" | "ts" | "tsx" | "toml" | "yaml" | "yml" | "sh") => {
            "text/plain; charset=utf-8"
        }
        _ => "application/octet-stream",
    }
}

fn compute_etag_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("\"{hash:016x}-{}\"", bytes.len())
}

async fn workspace_raw_handler(
    Query(query): Query<WorkspaceRawQuery>,
    headers: HeaderMap,
) -> Response {
    let root = query.root.trim();
    let rel = query.path.trim();
    if root.is_empty() || rel.is_empty() {
        return domain_error_response(&DomainError::InvalidRequest {
            reason: "invalid_workspace_path",
            message: "root and path query parameters are required".to_owned(),
            detail: None,
        });
    }

    let rel_path = std::path::Path::new(rel);
    if rel_path.is_absolute()
        || rel_path.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return domain_error_response(&DomainError::Forbidden {
            code: "path_traversal_denied",
            reason: "path_traversal",
            message: "workspace raw path must be relative and within root".to_owned(),
        });
    }

    let root_path = std::path::Path::new(root);
    let Ok(canon_root) = std::fs::canonicalize(root_path) else {
        return domain_error_response(&DomainError::NotFound {
            resource: "workspace_root",
            id: root.to_owned(),
            code: "workspace_root_not_found",
        });
    };

    let candidate = canon_root.join(rel_path);
    let Ok(canon_target) = std::fs::canonicalize(&candidate) else {
        return domain_error_response(&DomainError::NotFound {
            resource: "workspace_file",
            id: rel.to_owned(),
            code: "workspace_file_not_found",
        });
    };

    if !canon_target.starts_with(&canon_root) {
        return domain_error_response(&DomainError::Forbidden {
            code: "path_traversal_denied",
            reason: "path_escape",
            message: "resolved path escapes workspace root".to_owned(),
        });
    }

    if !canon_target.is_file() {
        return domain_error_response(&DomainError::NotFound {
            resource: "workspace_file",
            id: rel.to_owned(),
            code: "workspace_file_not_found",
        });
    }

    match tokio::fs::read(&canon_target).await {
        Ok(data) => {
            let etag = compute_etag_hex(&data);
            if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                && inm.trim() == etag
            {
                return StatusCode::NOT_MODIFIED.into_response();
            }
            let content_type = guess_content_type(&canon_target);
            let mut resp = (StatusCode::OK, data).into_response();
            resp.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
            if let Ok(et) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(header::ETAG, et);
            }
            resp
        }
        Err(e) => domain_error_response(&DomainError::Internal(format!(
            "failed to read workspace file: {e}"
        ))),
    }
}

async fn preview_stream_handler(State(state): State<Arc<AppState>>) -> Response {
    match state.runtime_io.previews.list(None).await {
        Ok(list) => Json(json!({
            "ok": true,
            "epoch": state.hub.epoch(),
            "previews": list,
        }))
        .into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn preview_tunnel_handler(State(state): State<Arc<AppState>>) -> Response {
    match state.runtime_io.previews.list(None).await {
        Ok(list) => Json(json!({
            "ok": true,
            "epoch": state.hub.epoch(),
            "tunnel": "local",
            "previews": list,
        }))
        .into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn event_log_events_handler(body: Bytes) -> (StatusCode, Json<Value>) {
    tracing::debug!(bytes = body.len(), "accepted client event log payload");
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

async fn observability_traces_handler(body: Bytes) -> (StatusCode, Json<Value>) {
    tracing::debug!(bytes = body.len(), "accepted client trace payload");
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

async fn device_hub_handler(State(state): State<Arc<AppState>>) -> Response {
    match state.runtime_io.devices.list() {
        Ok(devices) => Json(json!({
            "ok": true,
            "devices": devices,
        }))
        .into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn accessibility_handler() -> Json<Value> {
    Json(json!({
        "ok": true,
        "supported": true,
    }))
}

async fn extensions_overview_handler(State(state): State<Arc<AppState>>) -> Response {
    let installed = match state.ext.catalog.list_installs().await {
        Ok(list) => list,
        Err(err) => return domain_error_response(&err),
    };
    let marketplaces = match state.ext.catalog.list_marketplaces().await {
        Ok(list) => list,
        Err(err) => return domain_error_response(&err),
    };
    let snap = state.ext.graph.live_snapshot();
    Json(json!({
        "generation": snap.generation,
        "hookMask": snap.hook_mask,
        "activePlugins": snap.active_plugins,
        "installed": installed,
        "marketplaces": marketplaces,
        "safeModeActive": state.ext.safe_mode.is_active(),
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionInstallBody {
    plugin_id: String,
    source_kind: Option<String>,
    source_uri: String,
    pinned_version: Option<String>,
    install_path: Option<String>,
    default_state: Option<String>,
    manifest_json: Option<String>,
}

async fn extensions_install_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ExtensionInstallBody>,
) -> Response {
    let default_state = body.default_state.unwrap_or_else(|| "off".to_owned());
    let enabled = default_state.eq_ignore_ascii_case("on");
    let source_kind = body.source_kind.unwrap_or_else(|| "local".to_owned());
    let install_path = body.install_path.unwrap_or_else(|| body.source_uri.clone());
    let manifest_json = body
        .manifest_json
        .unwrap_or_else(|| json!({ "id": body.plugin_id, "default": default_state }).to_string());

    let record = InstalledPluginRecord {
        plugin_id: body.plugin_id,
        source_kind,
        source_uri: body.source_uri,
        pinned_version: body.pinned_version,
        install_path,
        enabled,
        default_state,
        manifest_json,
        installed_at_ms: 0,
        updated_at_ms: 0,
    };

    match state.ext.catalog.record_install(record, Vec::new()).await {
        Ok(saved) => {
            state.ext.broadcast_reloaded("install");
            (StatusCode::CREATED, Json(saved)).into_response()
        }
        Err(err) => domain_error_response(&err),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionToggleBody {
    enabled: bool,
    project_id: Option<String>,
}

async fn extensions_toggle_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<ExtensionToggleBody>,
) -> Response {
    match body.project_id {
        Some(project_id) => match state
            .ext
            .catalog
            .set_project_override(&project_id, &id, body.enabled)
            .await
        {
            Ok(()) => {
                state.ext.broadcast_reloaded("toggle_project_override");
                Json(json!({
                    "ok": true,
                    "pluginId": id,
                    "projectId": project_id,
                    "enabled": body.enabled,
                }))
                .into_response()
            }
            Err(err) => domain_error_response(&err),
        },
        None => match state.ext.catalog.set_enabled(&id, body.enabled).await {
            Ok(true) => {
                state.ext.broadcast_reloaded("toggle");
                Json(json!({
                    "ok": true,
                    "pluginId": id,
                    "enabled": body.enabled,
                }))
                .into_response()
            }
            Ok(false) => domain_error_response(&DomainError::NotFound {
                resource: "extension",
                id,
                code: "extension_not_found",
            }),
            Err(err) => domain_error_response(&err),
        },
    }
}

async fn extensions_remove_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    match state.ext.catalog.remove_install(&id).await {
        Ok(true) => {
            state.ext.broadcast_reloaded("remove");
            Json(json!({ "ok": true, "pluginId": id })).into_response()
        }
        Ok(false) => domain_error_response(&DomainError::NotFound {
            resource: "extension",
            id,
            code: "extension_not_found",
        }),
        Err(err) => domain_error_response(&err),
    }
}

async fn extensions_docs_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    match state.ext.catalog.get_docs(&id).await {
        Ok(docs) => Json(json!({
            "pluginId": id,
            "docs": docs,
        }))
        .into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn extensions_marketplaces_list_handler(State(state): State<Arc<AppState>>) -> Response {
    match state.ext.catalog.list_marketplaces().await {
        Ok(list) => Json(list).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarketplaceAddBody {
    name: String,
    source_uri: String,
    pinned_ref: Option<String>,
}

async fn extensions_marketplaces_add_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<MarketplaceAddBody>,
) -> Response {
    match state
        .ext
        .catalog
        .add_marketplace(&body.name, &body.source_uri, body.pinned_ref.as_deref())
        .await
    {
        Ok(record) => {
            state.ext.broadcast_reloaded("marketplace_add");
            (StatusCode::CREATED, Json(record)).into_response()
        }
        Err(err) => domain_error_response(&err),
    }
}

async fn extensions_marketplaces_delete_handler(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Response {
    match state.ext.catalog.remove_marketplace(&name).await {
        Ok(true) => {
            state.ext.broadcast_reloaded("marketplace_remove");
            Json(json!({ "ok": true, "name": name })).into_response()
        }
        Ok(false) => domain_error_response(&DomainError::NotFound {
            resource: "marketplace",
            id: name,
            code: "marketplace_not_found",
        }),
        Err(err) => domain_error_response(&err),
    }
}

async fn extensions_table_list_rows_handler(
    State(state): State<Arc<AppState>>,
    Path((plugin_id, table_name)): Path<(String, String)>,
) -> Response {
    match state.ext.tables.list_rows(&plugin_id, &table_name).await {
        Ok(rows) => Json(rows).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReactiveRowUpsertBody {
    row_id: String,
    data: Value,
}

async fn extensions_table_upsert_row_handler(
    State(state): State<Arc<AppState>>,
    Path((plugin_id, table_name)): Path<(String, String)>,
    Json(body): Json<ReactiveRowUpsertBody>,
) -> Response {
    match state
        .ext
        .tables
        .upsert_row(&plugin_id, &table_name, &body.row_id, body.data)
        .await
    {
        Ok(row) => Json(row).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThemeGenerateBody {
    hue: f64,
    chroma: f64,
    name: Option<String>,
}

async fn extensions_theme_generate_handler(Json(body): Json<ThemeGenerateBody>) -> Response {
    let name = body.name.unwrap_or_else(|| "custom".to_owned());
    let theme = falq_ext::generate_theme(
        &name,
        Oklch {
            l: 0.65,
            c: body.chroma,
            h: body.hue,
        },
    );
    Json(theme).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewCreateBody {
    plugin_id: Option<String>,
    theme_seed: Option<String>,
}

async fn extensions_preview_create_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PreviewCreateBody>,
) -> Response {
    match state
        .ext
        .previews
        .create_preview(body.plugin_id, body.theme_seed)
        .await
    {
        Ok(session) => (StatusCode::CREATED, Json(session.summary)).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn extensions_preview_close_handler(
    State(state): State<Arc<AppState>>,
    Path(preview_id): Path<String>,
) -> Response {
    if state.ext.previews.close_preview(&preview_id).await {
        Json(json!({ "ok": true, "previewId": preview_id })).into_response()
    } else {
        domain_error_response(&DomainError::NotFound {
            resource: "preview",
            id: preview_id,
            code: "preview_not_found",
        })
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

    #[tokio::test]
    async fn web_http_routes_directory_recovery_raw_and_telemetry() {
        let store = Store::open(StoreOptions::default()).unwrap();
        let state = AppState::init(store).await.unwrap();
        let app = build_router(state);

        // 1. Directory status detects missing dir -> recover (recreate) creates it -> exists: true
        let tmp = tempfile::tempdir().unwrap();
        let missing_dir = tmp.path().join("recovered-proj");
        let missing_str = missing_dir.to_string_lossy().into_owned();
        let encoded = missing_str.replace('/', "%2F");

        let status_before = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/projects/directory-status?path={encoded}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(status_before.status(), StatusCode::OK);
        let bytes_before = axum::body::to_bytes(status_before.into_body(), 16_384)
            .await
            .unwrap();
        let json_before: Value = serde_json::from_slice(&bytes_before).unwrap();
        assert_eq!(json_before["exists"], false);
        assert_eq!(json_before["missing"], true);

        let recover_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/projects/recover-directory")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "action": "recreate", "path": missing_str }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(recover_resp.status(), StatusCode::OK);
        assert!(missing_dir.is_dir());

        let status_after = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/projects/directory-status?path={encoded}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(status_after.status(), StatusCode::OK);
        let bytes_after = axum::body::to_bytes(status_after.into_body(), 16_384)
            .await
            .unwrap();
        let json_after: Value = serde_json::from_slice(&bytes_after).unwrap();
        assert_eq!(json_after["exists"], true);
        assert_eq!(json_after["missing"], false);

        // 2. Auth session GET / POST / DELETE
        let sess_get = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/auth/session")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sess_get.status(), StatusCode::OK);
        let sess_bytes = axum::body::to_bytes(sess_get.into_body(), 65_536)
            .await
            .unwrap();
        let sess_json: Value = serde_json::from_slice(&sess_bytes).unwrap();
        assert_eq!(sess_json["authenticated"], true);

        let sess_del = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/api/auth/session")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sess_del.status(), StatusCode::OK);

        // 3. Workspace raw serves file with Content-Type & ETag, and rejects .. traversal
        let sample_file = tmp.path().join("hello.txt");
        std::fs::write(&sample_file, "hello workspace raw").unwrap();
        let root_enc = tmp.path().to_string_lossy().replace('/', "%2F");

        let raw_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/v1/workspace/raw?root={root_enc}&path=hello.txt"
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(raw_ok.status(), StatusCode::OK);
        assert!(raw_ok.headers().contains_key(header::ETAG));
        assert!(raw_ok.headers().contains_key(header::CONTENT_TYPE));

        let raw_traversal = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/v1/workspace/raw?root={root_enc}&path=..%2Fetc%2Fpasswd"
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(raw_traversal.status(), StatusCode::FORBIDDEN);

        // 4. Event log & observability traces return 202 Accepted
        let ev_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/event-log/events")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"events":[]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ev_resp.status(), StatusCode::ACCEPTED);

        let tr_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/observability/v1/traces")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"resourceSpans":[]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(tr_resp.status(), StatusCode::ACCEPTED);

        // 5. Device hub, accessibility, preview-stream, preview/tunnel
        for uri in [
            "/api/device-hub",
            "/api/accessibility",
            "/api/preview-stream",
            "/api/preview/tunnel",
        ] {
            let resp = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "failed route {uri}");
        }
    }

    #[tokio::test]
    async fn projects_ensure_scratch_and_create_new_are_disk_real() {
        let store = Store::open(StoreOptions::default()).unwrap();
        let state = AppState::init(store).await.unwrap();
        let app = build_router(state);

        // ProjectsEnsureScratch creates a real directory on disk when root is omitted
        let scratch_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "method": "projects.ensureScratch",
                    "params": { "id": format!("scratch_test_{}", uuid::Uuid::new_v4()) },
                    "id": 10
                })
                .to_string(),
            ))
            .unwrap();
        let scratch_resp = app.clone().oneshot(scratch_req).await.unwrap();
        assert_eq!(scratch_resp.status(), StatusCode::OK);
        let scratch_bytes = axum::body::to_bytes(scratch_resp.into_body(), 16_384)
            .await
            .unwrap();
        let scratch_json: Value = serde_json::from_slice(&scratch_bytes).unwrap();
        let scratch_path = scratch_json["result"]["workspaceRoot"].as_str().unwrap();
        assert_ne!(scratch_path, ".");
        assert!(std::path::Path::new(scratch_path).is_dir());
        let _ = std::fs::remove_dir_all(scratch_path);

        // ProjectsCreateNew creates a real directory + initializes git repo
        let tmp = tempfile::tempdir().unwrap();
        let new_proj = tmp.path().join("disk-proj");
        let new_proj_str = new_proj.to_string_lossy().into_owned();
        let create_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "method": "projects.createNew",
                    "params": { "name": "Disk Proj", "workspaceRoot": new_proj_str },
                    "id": 11
                })
                .to_string(),
            ))
            .unwrap();
        let create_resp = app.clone().oneshot(create_req).await.unwrap();
        assert_eq!(create_resp.status(), StatusCode::OK);
        assert!(new_proj.is_dir());
        assert!(new_proj.join(".git").exists());
    }

    #[tokio::test]
    async fn extensions_api_end_to_end() {
        let store = Store::open(StoreOptions::default()).unwrap();
        let state = AppState::init(store).await.unwrap();
        let app = build_router(state);

        // 1. Overview starts clean with safeModeActive == false.
        let overview = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/extensions")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(overview.status(), StatusCode::OK);
        let ov_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(overview.into_body(), 16_384).await.unwrap())
                .unwrap();
        assert_eq!(ov_json["safeModeActive"], false);
        assert_eq!(ov_json["installed"].as_array().unwrap().len(), 0);
        assert_eq!(ov_json["marketplaces"].as_array().unwrap().len(), 0);

        // 2. Marketplace add + list.
        let mp_add = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/extensions/marketplaces")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "name": "community",
                            "sourceUri": "https://example.com/marketplace.json",
                            "pinnedRef": "main"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mp_add.status(), StatusCode::CREATED);

        let mp_list = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/extensions/marketplaces")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mp_list.status(), StatusCode::OK);
        let mp_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(mp_list.into_body(), 16_384).await.unwrap())
                .unwrap();
        assert_eq!(mp_json.as_array().unwrap().len(), 1);
        assert_eq!(mp_json[0]["name"], "community");

        // 3. Install + toggle plugin.
        let install = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/extensions/install")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "pluginId": "acme.demo",
                            "sourceUri": "/tmp/acme-demo",
                            "defaultState": "off"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(install.status(), StatusCode::CREATED);
        let inst_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(install.into_body(), 16_384).await.unwrap())
                .unwrap();
        assert_eq!(inst_json["enabled"], false);

        let toggle = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/extensions/acme.demo/toggle")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({ "enabled": true }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(toggle.status(), StatusCode::OK);
        let tog_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(toggle.into_body(), 16_384).await.unwrap())
                .unwrap();
        assert_eq!(tog_json["enabled"], true);

        // 4. Reactive table upsert + list.
        let upsert = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/extensions/tables/acme.demo/notes/rows")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "rowId": "row-1",
                            "data": { "title": "Hello Reactive" }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(upsert.status(), StatusCode::OK);

        let rows = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/extensions/tables/acme.demo/notes/rows")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rows.status(), StatusCode::OK);
        let rows_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(rows.into_body(), 16_384).await.unwrap())
                .unwrap();
        assert_eq!(rows_json.as_array().unwrap().len(), 1);
        assert_eq!(rows_json[0]["data"]["title"], "Hello Reactive");

        // 5. OKLCH theme generation (primary dark contrast >= 7.0).
        let theme_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/extensions/theme/generate")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "hue": 240.0,
                            "chroma": 0.16,
                            "name": "cobalt"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(theme_resp.status(), StatusCode::OK);
        let theme_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(theme_resp.into_body(), 32_768).await.unwrap(),
        )
        .unwrap();
        let primary_dark = theme_json["contrastReport"]["webDarkPrimary"]
            .as_f64()
            .unwrap();
        assert!(primary_dark >= 7.0, "expected >= 7.0, got {primary_dark}");

        // 6. Preview create + close.
        let preview_create = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/extensions/preview")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "pluginId": "acme.demo",
                            "themeSeed": "#4f46e5"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(preview_create.status(), StatusCode::CREATED);
        let prev_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(preview_create.into_body(), 16_384).await.unwrap(),
        )
        .unwrap();
        let preview_id = prev_json["previewId"].as_str().unwrap();

        let preview_close = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/v1/extensions/preview/{preview_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(preview_close.status(), StatusCode::OK);
    }
}
