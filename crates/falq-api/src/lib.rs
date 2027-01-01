//! Layer 3 Edge Composition (`crates/falq-api`):
//! - `axum 0.8` HTTP router + `tower-http` Gzip/CORS/limit middleware
//! - Exhaustive **285-variant `RpcMethod`** dispatcher (`rpc/`, ZERO wildcard arms!)
//! - Minimal REST router (`rest.rs`)
//! - `yawc 0.5` `/ws` WebSocket mount (`falq.v1` + `?encoding=pack` `FPK\x01`)
//! - `utoipa` OpenAPI 3.1 `/openapi.json` document generator
//! - Blob upload/download (`25 MiB` cap, strong `ETag` + `If-None-Match` 304)
//! - Single-use WS ticket minting & Extensions routes

#![forbid(unsafe_code)]

pub mod openapi;
pub mod rest;
pub mod rpc;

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
use falq_harnesses::{HarnessService, HarnessWatcher, provider_watch_dirs};
use falq_ops::{OpsService, ServerAuthPolicy};
use falq_orchestration::{DurableTurnRunner, OrchestrationService};
use falq_realtime::ws::{WsQuery, WsRpcDispatchFn, ws_upgrade_with_rpc};
use falq_realtime::{Hub, PresenceHub};
use falq_runtime_io::RuntimeIo;
use falq_scm::ScmService;
use falq_store::Store;
use falq_types::{DomainError, WireErrorBody};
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

/// Shared application state holding Stage 1 kernel + all Stage 2 vertical domain services.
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
    pub turn_runner: Arc<DurableTurnRunner>,
    pub session_pool: Arc<falq_harnesses::SessionPool>,
    pub _model_watcher: Option<Arc<HarnessWatcher>>,
    local_mcp_url: std::sync::OnceLock<String>,
}

impl AppState {
    /// Records the bound local MCP endpoint URL (e.g. `http://127.0.0.1:4242/mcp`) once listening.
    pub fn set_local_mcp_url(&self, url: String) {
        let _ = self.local_mcp_url.set(url);
    }

    /// Returns the bound local MCP endpoint URL for injection into spawned harness CLIs.
    #[must_use]
    pub fn local_mcp_url(&self) -> Option<&str> {
        self.local_mcp_url.get().map(String::as_str)
    }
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
        let turn_runner = Arc::new(DurableTurnRunner::new(
            Arc::clone(&store),
            Arc::clone(&kernel),
            Arc::clone(&orchestration),
            Arc::clone(&hub),
        ));
        let _ = turn_runner.recover_interrupted_turns().await;

        // Probe live provider binaries & model catalogs before serving the first snapshot.
        let reg_init = Arc::clone(&harnesses.registry);
        let _ = tokio::task::spawn_blocking(move || reg_init.refresh()).await;

        // Keep kernel `notify` watcher alive inside AppState for zero-polling model & skill updates.
        let watch_dirs = provider_watch_dirs();
        let hub_for_watcher = Arc::clone(&hub);
        let reg_for_watcher = Arc::clone(&harnesses.registry);
        let ops_for_watcher = Arc::clone(&ops);
        let _model_watcher = HarnessWatcher::start_provider_watcher(
            watch_dirs,
            reg_for_watcher,
            move |catalog| {
                let settings_snap = ops_for_watcher.settings.snapshot();
                let providers =
                    rpc::server::merge_provider_instances(&catalog, &settings_snap.settings);
                let ev = json!({
                    "version": 1,
                    "type": "providerStatuses",
                    "payload": { "providers": providers },
                    "providers": providers,
                });
                let _ = hub_for_watcher.publish_topic(
                    &falq_types::StreamTopic::ServerConfig,
                    "providerStatuses",
                    &ev,
                );
            },
        )
        .map(Arc::new)
        .map_err(|e| tracing::warn!(error = %e, "provider model watcher failed to start"))
        .ok();

        let session_pool = Arc::new(falq_harnesses::SessionPool::default());
        let reaper_pool = Arc::clone(&session_pool);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
            interval.tick().await;
            loop {
                interval.tick().await;
                let reaped = reaper_pool.reap_idle();
                if reaped > 0 {
                    tracing::debug!(reaped, "reaped idle pooled harness sessions back to 0 MB");
                }
            }
        });

        let state = Arc::new(Self {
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
            session_pool,
            _model_watcher,
            local_mcp_url: std::sync::OnceLock::new(),
        });

        // Global Post-Commit ReactiveRouter: subscribes to `Store::subscribe_commits()`
        // (emitted strictly AFTER `tx.commit() == Ok(())`) and automatically fans out
        // affected `StreamTopic` snapshots with burst coalescing — zero forgotten publishes.
        let reactive_state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut rx = reactive_state.store.subscribe_commits();
            while let Ok(first) = rx.recv().await {
                let mut tables = first.tables;
                let mut scopes = first.scopes;
                // Coalesce rapid bursts committed within the same scheduling tick.
                while let Ok(more) = rx.try_recv() {
                    tables.extend(more.tables);
                    scopes.extend(more.scopes);
                }

                let shell_dirty = tables.contains("threads")
                    || tables.contains("turns")
                    || tables.contains("projects")
                    || scopes.contains(&falq_store::ScopeKey::Shell);
                if shell_dirty
                    && let Ok(shell) = falq_orchestration::build_canonical_shell_snapshot(
                        &reactive_state.store,
                        reactive_state.hub.epoch(),
                    )
                    .await
                {
                    let _ = reactive_state.hub.publish_topic(
                        &falq_types::StreamTopic::OrchestrationShell,
                        "snapshot",
                        &shell,
                    );
                }

                for scope in scopes {
                    if let falq_store::ScopeKey::Thread(tid) = scope
                        && let Ok(proj) = falq_orchestration::build_canonical_thread_projection(
                            &reactive_state.store,
                            &tid,
                        )
                        .await
                    {
                        let ev = json!({
                            "kind": "snapshot",
                            "snapshotSequence": jiff::Timestamp::now().as_millisecond(),
                            "projection": proj,
                        });
                        let _ = reactive_state.hub.publish_topic(
                            &falq_types::StreamTopic::OrchestrationThread { thread_id: tid },
                            "snapshot",
                            &ev,
                        );
                    }
                }
            }
        });

        Ok(state)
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
    let (falq_rest, _falq_openapi) = rest::falq_rest_router().split_for_parts();
    let mut router = Router::new()
        .merge(falq_rest)
        .route("/ws", get(ws_rpc_handler))
        .route("/health", get(health_handler))
        .route("/openapi.json", get(openapi_handler))
        .route("/api/rpc", post(rpc_handler))
        .route("/api/v1/blobs/raw", post(blob_upload_handler))
        .route("/api/v1/blobs/{id}/raw", get(blob_download_handler))
        .route("/api/auth/websocket-ticket", post(ws_ticket_default_handler))
        .route("/api/event-log/events", post(event_log_events_handler))
        .route(
            "/api/observability/v1/traces",
            post(observability_traces_handler),
        )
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

/// Enforces strict RFC 9111 cache discipline:
/// - Content-hashed `/assets/*` and `/extensions/ui/*`: `public, max-age=31536000, immutable`
/// - SPA shell and all `/api/*`, `/.well-known/*`, `/oauth/*`: `no-cache, no-store, must-revalidate`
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
        Box::pin(async move { rpc::dispatch_rpc(st, method_name, params).await })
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
        "environment_id": state.store.environment_id(),
        "hostname": hostname,
        "os": std::env::consts::OS,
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

async fn openapi_handler() -> Json<utoipa::openapi::OpenApi> {
    Json(openapi::build_openapi_doc())
}

async fn rpc_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RpcRequestBody>,
) -> Response {
    let epoch = state.hub.epoch().to_owned();
    match rpc::dispatch_rpc(state, req.method, req.params).await {
        Ok(result) => {
            let mut resp = Json(RpcResponseBody {
                jsonrpc: "2.0",
                id: req.id,
                result: Some(result),
                error: None,
            })
            .into_response();
            if let Ok(ep) = HeaderValue::from_str(&epoch) {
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

pub(crate) async fn mint_ws_ticket(state: &AppState, use_kind: &str) -> Response {
    let kind = match use_kind {
        "media" => falq_ops::auth::WsTicketKind::Media,
        _ => falq_ops::auth::WsTicketKind::Rpc,
    };
    let ticket = state
        .ops
        .auth
        .issue_ws_ticket(kind, state.store.local_session_id(), Vec::new())
        .await;
    Json(json!({
        "ticket": ticket.ticket,
        "use": use_kind,
        "expiresAt": falq_wire::future_iso_utc(300),
        "expiresAtMs": ticket.expires_at_ms,
    }))
    .into_response()
}

async fn event_log_events_handler(body: Bytes) -> (StatusCode, Json<Value>) {
    tracing::debug!(bytes = body.len(), "accepted client event log payload");
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

async fn observability_traces_handler(body: Bytes) -> (StatusCode, Json<Value>) {
    tracing::debug!(bytes = body.len(), "accepted client trace payload");
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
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
            .oneshot(
                Request::builder()
                    .uri("/openapi.json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(oa.status(), StatusCode::OK);

        // 3. RPC dispatch: server.probe & server.searchAcpRegistry envelope
        let rpc_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"method":"server.probe","params":{},"id":1}"#))
            .unwrap();
        let rpc_resp = app.clone().oneshot(rpc_req).await.unwrap();
        assert_eq!(rpc_resp.status(), StatusCode::OK);

        let acp_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                r#"{"method":"server.searchAcpRegistry","params":{},"id":2}"#,
            ))
            .unwrap();
        let acp_resp = app.clone().oneshot(acp_req).await.unwrap();
        assert_eq!(acp_resp.status(), StatusCode::OK);
        let acp_bytes = axum::body::to_bytes(acp_resp.into_body(), 65536)
            .await
            .unwrap();
        let acp_json: Value = serde_json::from_slice(&acp_bytes).unwrap();
        assert!(acp_json["result"]["agents"].is_array());

        // 4. Hard-skipped cloud RPC returns explicit 403/unsupported
        let skip_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                r#"{"method":"cloud.getRelayClientStatus","params":{},"id":3}"#,
            ))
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
        let up_bytes = axum::body::to_bytes(up_resp.into_body(), 65536)
            .await
            .unwrap();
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
    async fn rest_endpoints_and_live_settings_publish() {
        let store = Store::open(StoreOptions::default()).unwrap();
        let expected_env_id = store.environment_id().to_owned();
        let state = AppState::init(store).await.unwrap();
        let mut cfg_sub = state
            .hub
            .subscribe_topic(&falq_types::StreamTopic::ServerConfig, None, None);
        let app = build_router(state);

        // 1. /.well-known/t3-environment
        let env_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/.well-known/t3-environment")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(env_resp.status(), StatusCode::OK);
        let env_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(env_resp.into_body(), 16_384)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(env_json["environmentId"], expected_env_id);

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
        let sess_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(sess_get.into_body(), 65_536)
                .await
                .unwrap(),
        )
        .unwrap();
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

        // 3. Settings update emits live settingsUpdated event on StreamTopic::ServerConfig
        let set_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/server/settings")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"telemetryTier":"off"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(set_resp.status(), StatusCode::OK);
        let frame = cfg_sub.rx.recv().await.unwrap();
        assert_eq!(frame.event, "settingsUpdated");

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
        let ov_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(overview.into_body(), 16_384)
                .await
                .unwrap(),
        )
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
        let mp_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(mp_list.into_body(), 16_384)
                .await
                .unwrap(),
        )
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
        let inst_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(install.into_body(), 16_384)
                .await
                .unwrap(),
        )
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
        let tog_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(toggle.into_body(), 16_384)
                .await
                .unwrap(),
        )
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
        let rows_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(rows.into_body(), 16_384)
                .await
                .unwrap(),
        )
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
            &axum::body::to_bytes(theme_resp.into_body(), 32_768)
                .await
                .unwrap(),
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
            &axum::body::to_bytes(preview_create.into_body(), 16_384)
                .await
                .unwrap(),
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
