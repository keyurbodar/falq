//! Canonical `utoipa-axum` REST router implementing T3 Code's `EnvironmentHttpApi`
//! (zero Cloud Relay `/api/connect/*`, zero duplicate Blood `/api/v1/*` CRUD).
//!
//! Every route is declared once via `#[utoipa::path(...)]` + `utoipa_axum::routes!(...)`
//! so the live Axum router and `/openapi.json` cannot drift.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use falq_types::RpcMethod;
use serde_json::{Value, json};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::{AppState, rpc_router};

/// Builds the `utoipa-axum` `OpenApiRouter` for all canonical T3 `EnvironmentHttpApi` REST routes.
pub fn t3_rest_router() -> OpenApiRouter<Arc<AppState>> {
    OpenApiRouter::new()
        // ── Environment Discovery ─────────────────────────────────────────────
        .routes(routes!(well_known_environment))
        // ── Auth, Sessions, Pairing & MCP OAuth Metadata ──────────────────────
        .routes(routes!(auth_browser_session))
        .routes(routes!(oauth_token))
        .routes(routes!(auth_pairing_token))
        .routes(routes!(auth_revoke_pairing_link))
        .routes(routes!(auth_revoke_client))
        .routes(routes!(auth_revoke_other_clients))
        .routes(routes!(well_known_oauth_protected_resource))
        .routes(routes!(well_known_oauth_protected_resource_mcp))
        .routes(routes!(well_known_oauth_authorization_server))
        // ── Orchestration V2 HTTP Snapshots & History ─────────────────────────
        .routes(routes!(orchestration_shell_snapshot))
        .routes(routes!(orchestration_thread_snapshot))
        .routes(routes!(orchestration_thread_bounded))
        .routes(routes!(orchestration_thread_history))
        .routes(routes!(orchestration_thread_transcript))
        // ── Projects Snapshot & Mutations ─────────────────────────────────────
        .routes(routes!(projects_snapshot))
        .routes(routes!(projects_mutate))
        // ── Pull Requests, Preview, Voice & Webhooks ──────────────────────────
        .routes(routes!(pull_requests_diff))
        .routes(routes!(preview_open))
        .routes(routes!(voice_status))
        .routes(routes!(voice_models))
        .routes(routes!(voice_cloud_keys))
        .routes(routes!(webhook_ingest))
        // ── Falq HTTP-Native Core (Health, Auth Session, WS Ticket, Preview) ──
        .routes(routes!(api_health_doc))
        .routes(routes!(api_auth_session_doc, api_auth_session_post_doc, api_auth_session_delete_doc))
        .routes(routes!(api_ws_ticket_doc))
        .routes(routes!(api_markdown_render))
        .routes(routes!(api_mermaid_render))
        .routes(routes!(api_presence_get, api_presence_post))
        .routes(routes!(api_preview_status))
}

#[utoipa::path(
    get,
    path = "/.well-known/t3/environment",
    tag = "metadata",
    responses((status = 200, description = "Execution environment descriptor", body = Value))
)]
async fn well_known_environment(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(rpc_router::build_environment_descriptor(&state))
}

#[utoipa::path(
    post,
    path = "/api/auth/browser-session",
    tag = "auth",
    responses((status = 200, description = "Browser session established", body = Value))
)]
async fn auth_browser_session(State(state): State<Arc<AppState>>) -> Json<Value> {
    let mut val = crate::build_local_session_json(&state);
    if let Some(obj) = val.as_object_mut() {
        obj.insert("expiresAt".to_owned(), json!(falq_wire::future_iso_utc(86_400)));
    }
    Json(val)
}

#[utoipa::path(
    post,
    path = "/oauth/token",
    tag = "auth",
    responses((status = 200, description = "OAuth token exchange", body = Value))
)]
async fn oauth_token(State(state): State<Arc<AppState>>) -> Json<Value> {
    let session = crate::build_local_session_json(&state);
    let ticket = state
        .ops
        .auth
        .issue_ws_ticket(falq_ops::auth::WsTicketKind::Rpc, "local-session", Vec::new())
        .await;
    Json(json!({
        "accessToken": ticket.ticket,
        "tokenType": "Bearer",
        "expiresAt": falq_wire::future_iso_utc(86_400),
        "scopes": session.get("scopes").cloned().unwrap_or_else(|| json!([])),
        "permissions": session.get("permissions").cloned().unwrap_or_else(|| json!([])),
    }))
}

#[utoipa::path(
    post,
    path = "/api/auth/pairing-token",
    tag = "auth",
    responses((status = 200, description = "Create pairing credential", body = Value))
)]
async fn auth_pairing_token(State(state): State<Arc<AppState>>) -> Json<Value> {
    let ticket = state
        .ops
        .auth
        .issue_ws_ticket(falq_ops::auth::WsTicketKind::Rpc, "pairing", Vec::new())
        .await;
    Json(json!({
        "id": format!("pair-{}", &ticket.ticket[..ticket.ticket.len().min(8)]),
        "credential": ticket.ticket,
        "expiresAt": falq_wire::future_iso_utc(3_600),
    }))
}

#[utoipa::path(
    post,
    path = "/api/auth/pairing-links/revoke",
    tag = "auth",
    responses((status = 200, description = "Revoke pairing link", body = Value))
)]
async fn auth_revoke_pairing_link() -> Json<Value> {
    Json(json!({ "ok": true }))
}

#[utoipa::path(
    post,
    path = "/api/auth/clients/revoke",
    tag = "auth",
    responses((status = 200, description = "Revoke client session", body = Value))
)]
async fn auth_revoke_client() -> Json<Value> {
    Json(json!({ "ok": true }))
}

#[utoipa::path(
    post,
    path = "/api/auth/clients/revoke-others",
    tag = "auth",
    responses((status = 200, description = "Revoke other client sessions", body = Value))
)]
async fn auth_revoke_other_clients() -> Json<Value> {
    Json(json!({ "ok": true, "revokedCount": 0 }))
}

#[utoipa::path(
    get,
    path = "/.well-known/oauth-protected-resource",
    tag = "mcpOAuth",
    responses((status = 200, description = "OAuth protected resource metadata", body = Value))
)]
async fn well_known_oauth_protected_resource() -> Json<Value> {
    Json(json!({
        "resource": "falq",
        "bearer_methods_supported": ["header"],
    }))
}

#[utoipa::path(
    get,
    path = "/.well-known/oauth-protected-resource/mcp",
    tag = "mcpOAuth",
    responses((status = 200, description = "MCP OAuth protected resource metadata", body = Value))
)]
async fn well_known_oauth_protected_resource_mcp() -> Json<Value> {
    Json(json!({
        "resource": "falq-mcp",
        "bearer_methods_supported": ["header"],
    }))
}

#[utoipa::path(
    get,
    path = "/.well-known/oauth-authorization-server",
    tag = "mcpOAuth",
    responses((status = 200, description = "OAuth authorization server metadata", body = Value))
)]
async fn well_known_oauth_authorization_server() -> Json<Value> {
    Json(json!({
        "issuer": "falq",
        "token_endpoint": "/oauth/mcp/token",
        "registration_endpoint": "/oauth/mcp/register",
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
    }))
}

#[utoipa::path(
    get,
    path = "/api/orchestration/shell",
    tag = "orchestration",
    responses((status = 200, description = "Orchestration V2 shell HTTP snapshot", body = Value))
)]
async fn orchestration_shell_snapshot(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(rpc_router::build_shell_snapshot_wire(&state).await)
}

#[utoipa::path(
    get,
    path = "/api/orchestration/threads/{thread_id}",
    tag = "orchestration",
    params(("thread_id" = String, Path, description = "Thread ID")),
    responses((status = 200, description = "Thread detail snapshot", body = Value))
)]
async fn orchestration_thread_snapshot(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
) -> Response {
    match rpc_router::dispatch_rpc(
        &state,
        RpcMethod::OrchestrationGetThreadProjection,
        json!({ "threadId": thread_id }),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => crate::domain_error_response(&err),
    }
}

#[utoipa::path(
    get,
    path = "/api/orchestration/threads/{thread_id}/bounded",
    tag = "orchestration",
    params(("thread_id" = String, Path, description = "Thread ID")),
    responses((status = 200, description = "Thread bounded snapshot", body = Value))
)]
async fn orchestration_thread_bounded(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
) -> Response {
    match rpc_router::dispatch_rpc(
        &state,
        RpcMethod::OrchestrationGetThreadProjection,
        json!({ "threadId": thread_id }),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => crate::domain_error_response(&err),
    }
}

#[utoipa::path(
    get,
    path = "/api/orchestration/threads/{thread_id}/history",
    tag = "orchestration",
    params(("thread_id" = String, Path, description = "Thread ID")),
    responses((status = 200, description = "Thread history page", body = Value))
)]
async fn orchestration_thread_history(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
) -> Response {
    match rpc_router::dispatch_rpc(
        &state,
        RpcMethod::OrchestrationGetThreadProjection,
        json!({ "threadId": thread_id }),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => crate::domain_error_response(&err),
    }
}

#[utoipa::path(
    get,
    path = "/api/orchestration/threads/{thread_id}/transcript",
    tag = "orchestration",
    params(("thread_id" = String, Path, description = "Thread ID")),
    responses((status = 200, description = "Thread transcript", body = Value))
)]
async fn orchestration_thread_transcript(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
) -> Response {
    match rpc_router::dispatch_rpc(
        &state,
        RpcMethod::OrchestrationGetThreadProjection,
        json!({ "threadId": thread_id }),
    )
    .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => crate::domain_error_response(&err),
    }
}

#[utoipa::path(
    get,
    path = "/api/projects",
    tag = "projects",
    responses((status = 200, description = "Projects snapshot", body = Value))
)]
async fn projects_snapshot(State(state): State<Arc<AppState>>) -> Json<Value> {
    let projects = rpc_router::list_projects_wire(&state).await;
    Json(json!({
        "projects": projects,
        "updatedAt": falq_wire::now_iso_utc(),
    }))
}

#[utoipa::path(
    post,
    path = "/api/projects/mutate",
    tag = "projects",
    request_body = Value,
    responses((status = 200, description = "Mutate project", body = Value))
)]
async fn projects_mutate(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let kind = body.get("type").and_then(Value::as_str).unwrap_or("project.create");
    let project_id = body
        .get("projectId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("proj_{}", uuid::Uuid::new_v4().simple()));
    let title = body
        .get("title")
        .or_else(|| body.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("Untitled Project")
        .to_owned();
    let workspace_root = body
        .get("workspaceRoot")
        .and_then(Value::as_str)
        .unwrap_or("/tmp/falq-project")
        .to_owned();
    let create_if_missing = body
        .get("createWorkspaceRootIfMissing")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if kind == "project.create" && create_if_missing {
        let p = std::path::Path::new(&workspace_root);
        if let Err(err) = std::fs::create_dir_all(p) {
            return crate::domain_error_response(&falq_types::DomainError::Internal(format!(
                "failed to create workspace directory {}: {err}",
                workspace_root
            )));
        }
        if !p.join(".git").exists() {
            let _ = std::process::Command::new("git")
                .arg("init")
                .current_dir(p)
                .output();
        }
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let now_iso = falq_wire::now_iso_utc();
    let pid_db = project_id.clone();
    let title_db = title.clone();
    let root_db = workspace_root.clone();
    let deleted_at = if kind == "project.delete" {
        Some(now_iso.clone())
    } else {
        None
    };

    let db_res = if kind == "project.delete" {
        state
            .store
            .write(move |conn| {
                conn.execute("DELETE FROM scm_projects WHERE id = ?1", rusqlite::params![pid_db])?;
                Ok(())
            })
            .await
    } else {
        state
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scm_projects (id, name, workspace_root, is_scratch, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, 0, ?4, ?4)
                     ON CONFLICT(id) DO UPDATE SET name = excluded.name, workspace_root = excluded.workspace_root, updated_at_ms = excluded.updated_at_ms",
                    rusqlite::params![pid_db, title_db, root_db, now_ms],
                )?;
                Ok(())
            })
            .await
    };

    if let Err(err) = db_res {
        return crate::domain_error_response(&falq_types::DomainError::Internal(err.to_string()));
    }

    let project_wire = json!({
        "id": project_id,
        "title": title,
        "workspaceRoot": workspace_root,
        "defaultModelSelection": null,
        "scripts": [],
        "createdAt": now_iso,
        "updatedAt": now_iso,
        "deletedAt": deleted_at,
    });

    // Push live shell stream update over yawc WS so the sidebar reflects the change at 0ms.
    let shell_event = if kind == "project.delete" {
        json!({
            "kind": "project.deleted",
            "sequence": 1,
            "projectId": project_id,
        })
    } else {
        json!({
            "kind": "project.updated",
            "sequence": 1,
            "project": {
                "id": project_id,
                "title": title,
                "workspaceRoot": workspace_root,
                "defaultModelSelection": null,
                "scripts": [],
                "createdAt": now_iso,
                "updatedAt": now_iso,
                "deletedAt": null,
            }
        })
    };
    let _ = state
        .hub
        .publish("rpc:orchestration.subscribeShell", "chunk", &shell_event);

    Json(project_wire).into_response()
}

#[utoipa::path(
    post,
    path = "/api/pull-requests/diff",
    tag = "pullRequests",
    request_body = Value,
    responses((status = 200, description = "Pull request diff", body = Value))
)]
async fn pull_requests_diff(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match rpc_router::dispatch_rpc(&state, RpcMethod::PullRequestsDetail, body).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => crate::domain_error_response(&err),
    }
}

#[utoipa::path(
    post,
    path = "/api/preview/open",
    tag = "preview",
    request_body = Value,
    responses((status = 200, description = "Open preview URL", body = Value))
)]
async fn preview_open(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match rpc_router::dispatch_rpc(&state, RpcMethod::PreviewOpen, body).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => crate::domain_error_response(&err),
    }
}

#[utoipa::path(
    get,
    path = "/api/voice/status",
    tag = "voice",
    responses((status = 200, description = "Voice transcription status", body = Value))
)]
async fn voice_status() -> Json<Value> {
    Json(json!({
        "supported": false,
        "reason": "Local speech model not installed on this host",
    }))
}

#[utoipa::path(
    get,
    path = "/api/voice/models",
    tag = "voice",
    responses((status = 200, description = "Voice models list", body = Value))
)]
async fn voice_models() -> Json<Value> {
    Json(json!({ "models": [] }))
}

#[utoipa::path(
    get,
    path = "/api/voice/cloud/keys",
    tag = "voice",
    responses((status = 200, description = "Cloud speech keys status", body = Value))
)]
async fn voice_cloud_keys() -> Json<Value> {
    Json(json!({
        "openai": false,
        "xai": false,
        "openrouter": false,
        "elevenlabs": false,
    }))
}

#[utoipa::path(
    post,
    path = "/api/webhooks/{webhook_id}",
    tag = "webhooks",
    params(("webhook_id" = String, Path, description = "Webhook ID")),
    request_body = Value,
    responses((status = 202, description = "Webhook accepted", body = Value))
)]
async fn webhook_ingest(
    State(state): State<Arc<AppState>>,
    Path(webhook_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let delivery_id = uuid::Uuid::new_v4().to_string();
    let req = falq_workflows::webhook::WebhookRequest {
        method: "POST".to_owned(),
        path: format!("/api/webhooks/{webhook_id}"),
        headers: std::collections::HashMap::new(),
        query: String::new(),
        body_text: serde_json::to_string(&body).unwrap_or_default(),
    };
    match state
        .workflows
        .webhooks
        .accept_delivery(&webhook_id, &delivery_id, None, None, 0, &req)
        .await
    {
        Ok(decision) => (
            StatusCode::ACCEPTED,
            Json(json!({ "ok": true, "deliveryId": delivery_id, "decision": format!("{decision:?}") })),
        )
            .into_response(),
        Err(err) => crate::domain_error_response(&falq_types::DomainError::Internal(
            err.to_string(),
        )),
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/health",
    tag = "health",
    responses((status = 200, description = "Server health and environment identity", body = falq_wire::server::HealthResponseWire))
)]
async fn api_health_doc(
    State(state): State<Arc<AppState>>,
) -> Json<falq_wire::server::HealthResponseWire> {
    let hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "falq-host".to_owned());
    Json(falq_wire::server::HealthResponseWire {
        ok: true,
        status: "ok",
        engine: "rust",
        service: "falq",
        version: env!("CARGO_PKG_VERSION"),
        epoch: state.hub.epoch().to_owned(),
        environment_id: "falq-local",
        hostname,
        os: std::env::consts::OS,
    })
}

#[utoipa::path(
    get,
    path = "/api/auth/session",
    tag = "auth",
    responses((status = 200, description = "Current authenticated session state", body = Value))
)]
async fn api_auth_session_doc(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(crate::build_local_session_json(&state))
}

#[utoipa::path(
    post,
    path = "/api/auth/session",
    tag = "auth",
    responses((status = 200, description = "Create local auth session", body = Value))
)]
async fn api_auth_session_post_doc(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(crate::build_local_session_json(&state))
}

#[utoipa::path(
    delete,
    path = "/api/auth/session",
    tag = "auth",
    responses((status = 200, description = "Sign out local auth session", body = Value))
)]
async fn api_auth_session_delete_doc() -> Json<Value> {
    Json(json!({ "ok": true, "authenticated": false }))
}

#[utoipa::path(
    post,
    path = "/api/auth/websocket-ticket/{use_kind}",
    tag = "auth",
    params(("use_kind" = String, Path, description = "Ticket purpose: rpc or media")),
    responses((status = 200, description = "Single-use WebSocket upgrade ticket", body = falq_wire::server::AuthWebSocketTicketWire))
)]
async fn api_ws_ticket_doc(
    State(state): State<Arc<AppState>>,
    Path(use_kind): Path<String>,
) -> Json<falq_wire::server::AuthWebSocketTicketWire> {
    let kind = match use_kind.as_str() {
        "media" => falq_ops::auth::WsTicketKind::Media,
        _ => falq_ops::auth::WsTicketKind::Rpc,
    };
    let ticket = state
        .ops
        .auth
        .issue_ws_ticket(kind, "local-session", Vec::new())
        .await;
    Json(falq_wire::server::AuthWebSocketTicketWire {
        ticket: ticket.ticket,
        expires_at: falq_wire::future_iso_utc(300),
    })
}

#[utoipa::path(
    post,
    path = "/api/v1/markdown/render",
    tag = "preview",
    request_body = Value,
    responses((status = 200, description = "Render markdown to HTML", body = Value))
)]
async fn api_markdown_render(Json(body): Json<Value>) -> Json<Value> {
    let md = body.get("markdown").and_then(Value::as_str).unwrap_or("");
    Json(json!({
        "ok": true,
        "html": md,
        "toc": [],
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/mermaid/render",
    tag = "preview",
    request_body = Value,
    responses((status = 200, description = "Render Mermaid diagram", body = Value))
)]
async fn api_mermaid_render(Json(body): Json<Value>) -> Json<Value> {
    let diagram = body.get("diagram").and_then(Value::as_str).unwrap_or("");
    Json(json!({
        "ok": true,
        "svg": "",
        "diagram": diagram,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/presence",
    tag = "realtime",
    responses((status = 200, description = "Active client presence snapshot", body = Value))
)]
async fn api_presence_get() -> Json<Value> {
    Json(json!({ "ok": true, "clients": [] }))
}

#[utoipa::path(
    post,
    path = "/api/v1/presence",
    tag = "realtime",
    request_body = Value,
    responses((status = 200, description = "Record client presence heartbeat", body = Value))
)]
async fn api_presence_post() -> Json<Value> {
    Json(json!({ "ok": true }))
}

#[utoipa::path(
    post,
    path = "/api/v1/preview/status",
    tag = "preview",
    request_body = Value,
    responses((status = 200, description = "Preview browser status", body = Value))
)]
async fn api_preview_status() -> Json<Value> {
    Json(json!({ "ok": true, "running": false, "tabs": [] }))
}
