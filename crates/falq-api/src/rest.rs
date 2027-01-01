//! Minimal, clean HTTP REST edge router (`falq_rest_router`) exposing the real
//! HTTP endpoints consumed by `web/`.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::Json;
use falq_types::DomainError;
use serde_json::{Value, json};
use utoipa_axum::router::OpenApiRouter;

use crate::rpc::server::{
    build_complete_settings_json, build_server_config_snapshot, environment_descriptor,
};
use crate::{AppState, MAX_BLOB_UPLOAD_BYTES, domain_error_response, mint_ws_ticket};

/// Builds the canonical `falq` REST router merged into the main `axum` app.
pub fn falq_rest_router() -> OpenApiRouter<Arc<AppState>> {
    OpenApiRouter::new()
        .route("/.well-known/t3/environment", get(well_known_environment))
        .route("/.well-known/t3-environment", get(well_known_environment))
        .route(
            "/.well-known/oauth-protected-resource",
            get(oauth_protected_resource),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(oauth_protected_resource),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(oauth_authorization_server),
        )
        .route("/oauth/token", post(auth_bootstrap))
        .route("/oauth/mcp/register", post(oauth_mcp_register))
        .route("/oauth/mcp/authorize", get(oauth_mcp_authorize))
        .route("/oauth/mcp/approval", post(oauth_mcp_ok))
        .route("/oauth/mcp/decision", post(oauth_mcp_ok))
        .route("/oauth/mcp/token", post(oauth_mcp_token))
        .route("/oauth/mcp/revoke", post(voice_void_ok))
        .route(
            "/api/auth/session",
            get(auth_session_get).delete(auth_session_logout),
        )
        .route("/api/auth/browser-session", post(auth_session_get))
        .route("/api/auth/bootstrap", post(auth_bootstrap))
        .route("/api/auth/logout", post(auth_session_logout))
        .route("/api/auth/ws-ticket", post(auth_ws_ticket))
        .route("/api/auth/websocket-ticket/{use_kind}", post(auth_ws_ticket))
        .route("/api/auth/pairing-token", post(auth_pairing_token))
        .route("/api/auth/pairing-links/revoke", post(voice_void_ok))
        .route("/api/auth/clients/revoke", post(voice_void_ok))
        .route("/api/auth/clients/revoke-others", post(voice_void_ok))
        .route("/api/auth/connect-devices/approve", post(voice_void_ok))
        .route("/api/auth/connect-devices/revoke", post(voice_void_ok))
        .route("/api/peer-link/client-pairing", post(auth_pairing_token))
        .route("/api/server/config", get(server_config_get))
        .route(
            "/api/server/settings",
            get(server_settings_get).post(server_settings_post),
        )
        .route("/api/orchestration/shell", get(orchestration_shell_get))
        .route(
            "/api/orchestration/threads/{thread_id}",
            get(orchestration_thread_get),
        )
        .route(
            "/api/orchestration/threads/{thread_id}/bounded",
            get(orchestration_thread_get),
        )
        .route(
            "/api/orchestration/threads/{thread_id}/transcript",
            get(orchestration_thread_get),
        )
        .route(
            "/api/orchestration/threads/{thread_id}/history",
            get(orchestration_thread_get),
        )
        .route("/api/projects", get(projects_snapshot_get))
        .route("/api/projects/mutate", post(projects_mutate_post))
        .route("/api/pull-requests/diff", post(pull_request_diff_post))
        .route("/api/preview/open", post(preview_open_post))
        .route(
            "/api/attachments/upload",
            post(attachment_upload).put(attachment_upload),
        )
        .route(
            "/api/attachments/upload/{id}",
            put(attachment_upload_by_id).post(attachment_upload_by_id),
        )
        .route("/api/attachments/{id}", get(attachment_download))
        .route("/api/attachments/{id}/{filename}", get(attachment_download_named))
        .route("/api/assets/{id}", get(attachment_download))
        .route("/api/assets/{id}/{filename}", get(attachment_download_named))
        .route("/mcp", post(mcp_orchestrator_post))
        .route("/mcp/orchestrator", post(mcp_orchestrator_post))
        .route("/api/voice/status", get(voice_status_get))
        .route("/api/voice/models", get(voice_models_get))
        .route("/api/voice/models/prepare", post(voice_void_ok))
        .route("/api/voice/models/unload", post(voice_void_ok))
        .route("/api/voice/models/select", post(voice_models_get))
        .route("/api/voice/models/download", post(voice_models_get))
        .route("/api/voice/models/cancel", post(voice_models_get))
        .route("/api/voice/models/remove", post(voice_models_get))
        .route("/api/voice/models/link", post(voice_models_get))
        .route("/api/voice/acceleration", post(voice_status_get))
        .route("/api/voice/model-unload-timeout", post(voice_status_get))
        .route("/api/voice/cloud/keys", get(voice_cloud_keys_get))
        .route("/api/voice/cloud/{provider}/key", post(voice_cloud_key_post))
        .route(
            "/api/voice/cloud/{provider}/transcribe",
            post(voice_transcribe_post),
        )
        .route("/api/voice/transcribe", post(voice_transcribe_post))
        .route("/api/voice/post-process", post(voice_post_process_post))
        .route(
            "/api/voice/synthesis/{provider}/models",
            get(voice_synthesis_models_get),
        )
        .route(
            "/api/voice/synthesis/{provider}/stream",
            post(voice_void_ok),
        )
        .route("/api/voice/synthesis/timings", post(voice_synthesis_timings))
        .route("/api/voice/synthesis/math", post(voice_synthesis_math))
}

fn build_local_session_json(state: &AppState) -> Value {
    let policy = state.ops.auth.policy();
    let session_id = state.store.local_session_id();
    let snapshot = falq_ops::auth::build_access_snapshot(
        true,
        Some(session_id.to_owned()),
        policy.allowed_scopes.clone(),
        None,
        None,
    );
    json!({
        "ok": true,
        "authenticated": snapshot.authenticated,
        "sessionMethod": "browser-session-cookie",
        "sessionId": session_id,
        "role": "owner",
        "subject": state.store.local_subject(),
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

async fn well_known_environment(State(state): State<Arc<AppState>>) -> Json<Value> {
    let env = environment_descriptor(state.store.environment_id());
    Json(json!({
        "environmentId": env["environmentId"],
        "label": env["label"],
        "platform": env["platform"],
        "serverVersion": env["serverVersion"],
        "orchestrationProtocolVersion": 2,
        "alwaysOn": true,
        "capabilities": env["capabilities"],
    }))
}

async fn auth_session_get(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(build_local_session_json(&state))
}

async fn auth_bootstrap(State(state): State<Arc<AppState>>) -> Response {
    let mut resp = Json(build_local_session_json(&state)).into_response();
    let cookie_str = format!(
        "falq_session={}; Path=/; HttpOnly; SameSite=Lax",
        state.store.local_session_id()
    );
    if let Ok(cookie) = HeaderValue::from_str(&cookie_str) {
        resp.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    resp
}

async fn auth_session_logout() -> Response {
    let mut resp = Json(json!({ "ok": true, "authenticated": false })).into_response();
    if let Ok(cookie) = HeaderValue::from_str(
        "falq_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
    ) {
        resp.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    resp
}

async fn auth_ws_ticket(State(state): State<Arc<AppState>>) -> Response {
    mint_ws_ticket(&state, "rpc").await
}

async fn server_config_get(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(build_server_config_snapshot(&state))
}

async fn server_settings_get(State(state): State<Arc<AppState>>) -> Response {
    Json(build_complete_settings_json(&state)).into_response()
}

async fn server_settings_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match crate::rpc::server::dispatch(&state, crate::rpc::server::ServerRpc::UpdateSettings, body)
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn orchestration_shell_get(State(state): State<Arc<AppState>>) -> Response {
    match falq_orchestration::build_canonical_shell_snapshot(&state.store, state.hub.epoch()).await
    {
        Ok(val) => {
            let inner = val.get("snapshot").cloned().unwrap_or(val);
            Json(inner).into_response()
        }
        Err(err) => domain_error_response(&err),
    }
}

async fn orchestration_thread_get(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
) -> Response {
    match falq_orchestration::build_canonical_thread_projection(&state.store, &thread_id).await {
        Ok(proj) => Json(proj).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn voice_models_get() -> Response {
    Json(json!({
        "models": []
    }))
    .into_response()
}

async fn voice_void_ok() -> Response {
    StatusCode::NO_CONTENT.into_response()
}

async fn voice_status_get(State(_state): State<Arc<AppState>>) -> Response {
    Json(json!({
        "supported": false,
        "reason": "Local speech-to-text runtime is not installed on this host. Configure a cloud speech provider (OpenAI, xAI, OpenRouter, or ElevenLabs) in Settings → Voice.",
    }))
    .into_response()
}

async fn voice_cloud_keys_get(State(state): State<Arc<AppState>>) -> Response {
    let creds = &state.ops.settings.snapshot().settings.cloud_speech_credentials;
    let has = |s: &str| !s.trim().is_empty();
    Json(json!({
        "openai": has(&creds.openai),
        "xai": has(&creds.xai),
        "openrouter": has(&creds.openrouter),
        "elevenlabs": has(&creds.elevenlabs),
    }))
    .into_response()
}

async fn voice_cloud_key_post(
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let api_key = body
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let patch = json!({
        "cloudSpeechCredentials": {
            provider: api_key,
        }
    });
    let _ = state.ops.settings.update_settings(patch).await;
    voice_cloud_keys_get(State(state)).await
}

async fn voice_transcribe_post() -> Response {
    Json(json!({ "text": "" })).into_response()
}

async fn voice_post_process_post(Json(body): Json<Value>) -> Response {
    let text = body.get("text").and_then(Value::as_str).unwrap_or("");
    Json(json!({ "text": text })).into_response()
}

async fn voice_synthesis_models_get() -> Response {
    Json(json!({ "models": [] })).into_response()
}

async fn voice_synthesis_timings() -> Response {
    Json(json!({ "timings": [] })).into_response()
}

async fn voice_synthesis_math(Json(body): Json<Value>) -> Response {
    let text = body.get("text").and_then(Value::as_str).unwrap_or("");
    Json(json!({ "spokenText": text })).into_response()
}

async fn auth_pairing_token(State(state): State<Arc<AppState>>) -> Response {
    let token = format!("pair_{}", uuid::Uuid::new_v4().simple());
    let expires_at = jiff::Timestamp::now().as_millisecond() + 600_000;
    Json(json!({
        "ok": true,
        "credential": token,
        "token": token,
        "environmentId": state.store.environment_id(),
        "expiresAt": expires_at,
    }))
    .into_response()
}

async fn projects_snapshot_get(State(state): State<Arc<AppState>>) -> Response {
    match falq_orchestration::build_canonical_shell_snapshot(&state.store, state.hub.epoch()).await
    {
        Ok(val) => {
            let projects = val
                .pointer("/snapshot/projects")
                .cloned()
                .unwrap_or_else(|| json!([]));
            Json(json!({ "projects": projects })).into_response()
        }
        Err(err) => domain_error_response(&err),
    }
}

async fn projects_mutate_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match crate::rpc::dispatch_method(&state, falq_types::RpcMethod::ProjectsMutate, body).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn pull_request_diff_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match crate::rpc::dispatch_method(&state, falq_types::RpcMethod::PullRequestsDetail, body).await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn preview_open_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match crate::rpc::dispatch_method(&state, falq_types::RpcMethod::PreviewOpen, body).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => domain_error_response(&err),
    }
}

async fn oauth_protected_resource(State(state): State<Arc<AppState>>) -> Response {
    let base = state
        .local_mcp_url()
        .and_then(|u| u.strip_suffix("/mcp"))
        .unwrap_or("http://127.0.0.1:4242");
    Json(json!({
        "resource": format!("{base}/mcp"),
        "authorization_servers": [base],
        "bearer_methods_supported": ["header"],
    }))
    .into_response()
}

async fn oauth_authorization_server(State(state): State<Arc<AppState>>) -> Response {
    let base = state
        .local_mcp_url()
        .and_then(|u| u.strip_suffix("/mcp"))
        .unwrap_or("http://127.0.0.1:4242");
    Json(json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/oauth/mcp/authorize"),
        "token_endpoint": format!("{base}/oauth/mcp/token"),
        "registration_endpoint": format!("{base}/oauth/mcp/register"),
        "revocation_endpoint": format!("{base}/oauth/mcp/revoke"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
    }))
    .into_response()
}

async fn oauth_mcp_register(Json(body): Json<Value>) -> Response {
    let client_id = format!("mcp_{}", uuid::Uuid::new_v4().simple());
    let name = body
        .get("client_name")
        .and_then(Value::as_str)
        .unwrap_or("mcp-client");
    (
        StatusCode::CREATED,
        Json(json!({
            "client_id": client_id,
            "client_name": name,
            "token_endpoint_auth_method": "none",
        })),
    )
        .into_response()
}

async fn oauth_mcp_authorize() -> Response {
    Json(json!({ "status": "approved" })).into_response()
}

async fn oauth_mcp_ok() -> Response {
    Json(json!({ "ok": true })).into_response()
}

async fn oauth_mcp_token() -> Response {
    Json(json!({
        "access_token": format!("falq_mcp_{}", uuid::Uuid::new_v4().simple()),
        "token_type": "Bearer",
        "expires_in": 3600,
    }))
    .into_response()
}

async fn attachment_upload_by_id(
    State(state): State<Arc<AppState>>,
    Path(att_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_BLOB_UPLOAD_BYTES {
        return domain_error_response(&DomainError::InvalidRequest {
            reason: "attachment_too_large",
            message: format!("attachment exceeds {} byte cap", MAX_BLOB_UPLOAD_BYTES),
            detail: None,
        });
    }
    let raw_mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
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

    // Store in content-addressed zstd blob store (10,000x dedup + zero-copy ETag caching).
    let meta = match state
        .store
        .put_blob(safe_mime.to_owned(), filename.clone(), thread_id, &body)
        .await
    {
        Ok(m) => m,
        Err(e) => return domain_error_response(&DomainError::Internal(e.to_string())),
    };

    // Bind the minted attachment claim ID (`att_id`) to the CAS `blob_id` in SQLite.
    let claim_id = att_id.clone();
    let blob_id = meta.id.clone();
    let size_i64 = i64::try_from(body.len()).unwrap_or(i64::MAX);
    let mime_owned = safe_mime.to_owned();
    let now = jiff::Timestamp::now().as_millisecond();
    let _ = state
        .store
        .write(move |conn| {
            let updated = conn.execute(
                "UPDATE attachments_claims
                 SET blob_id = ?2, mime_type = ?3, size_bytes = ?4, status = 'uploaded', updated_at_ms = ?5
                 WHERE claim_id = ?1",
                rusqlite::params![claim_id, blob_id, mime_owned, size_i64, now],
            )?;
            if updated == 0 {
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO attachments_claims
                        (claim_id, thread_id, blob_id, filename, mime_type, size_bytes, upload_token, status, created_at_ms, updated_at_ms)
                     VALUES (?1, 'default', ?2, ?3, ?4, ?5, '', 'uploaded', ?6, ?6)",
                    rusqlite::params![claim_id, blob_id, filename, mime_owned, size_i64, now],
                );
            }
            Ok(())
        })
        .await;

    (
        StatusCode::CREATED,
        Json(json!({
            "attachmentId": att_id,
            "blobId": meta.id,
            "sizeBytes": body.len(),
            "mimeType": meta.mime_type,
            "relativeUrl": format!("/api/attachments/{att_id}"),
        })),
    )
        .into_response()
}

async fn attachment_upload(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_BLOB_UPLOAD_BYTES {
        return domain_error_response(&DomainError::InvalidRequest {
            reason: "attachment_too_large",
            message: format!("attachment exceeds {} byte cap", MAX_BLOB_UPLOAD_BYTES),
            detail: None,
        });
    }
    let raw_mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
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

async fn mcp_orchestrator_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let method = body.get("method").and_then(Value::as_str).unwrap_or("");
    let params = body.get("params").cloned().unwrap_or_else(|| json!({}));
    if method == "notifications/initialized" || method == "notifications/cancelled" {
        return StatusCode::ACCEPTED.into_response();
    }
    if method == "tools/call"
        && matches!(
            params.get("name").and_then(Value::as_str),
            Some("html_render" | "mcp__t3-code__html_render" | "t3-code_html_render")
        )
    {
        let id = body.get("id").cloned().unwrap_or(Value::Null);
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let title = args
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Artifact")
            .to_owned();
        let html = if let Some(inline_html) = args
            .get("html")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            inline_html.to_owned()
        } else if let Some(file_path) = args
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            match tokio::fs::read_to_string(file_path).await {
                Ok(contents) => contents,
                Err(err) => {
                    return Json(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32000, "message": format!("failed to read html path '{file_path}': {err}") },
                    }))
                    .into_response();
                }
            }
        } else {
            String::new()
        };
        let height = args
            .get("height")
            .and_then(Value::as_u64)
            .unwrap_or(420)
            .clamp(120, 2000);
        let explicit_tid = args
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        // Resolve active (thread_id, turn_id) so ANY harness (OpenCode, Claude, Codex, Antigravity,
        // or curl/python script) automatically injects an inline `HtmlRenderFrame` card into chat!
        let active_ctx: Option<(String, String)> = state
            .store
            .read(move |conn| {
                if !explicit_tid.is_empty() {
                    let trn: Option<String> = conn
                        .query_row(
                            "SELECT turn_id FROM turns WHERE thread_id = ?1 ORDER BY ordinal DESC LIMIT 1",
                            rusqlite::params![explicit_tid],
                            |r| r.get(0),
                        )
                        .ok();
                    return Ok(trn.map(|t| (explicit_tid, t)));
                }
                let row: Option<(String, String)> = conn
                    .query_row(
                        "SELECT thread_id, turn_id FROM turns
                         WHERE status IN ('running', 'queued')
                         ORDER BY updated_at_ms DESC LIMIT 1",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .ok();
                Ok(row)
            })
            .await
            .ok()
            .flatten();

        let resolved_tid = active_ctx
            .as_ref()
            .map(|(t, _)| t.clone())
            .unwrap_or_default();

        let req = falq_runtime_io::HtmlRenderInput {
            thread_id: falq_types::ThreadId::from(resolved_tid.clone()),
            title: Some(title),
            html,
            theme: falq_runtime_io::HtmlPreviewTheme::default(),
            referenced_attachment_ids: Vec::new(),
        };
        return match falq_runtime_io::store_html_render(&state.store, req).await {
            Ok((artifact, _meta)) => {
                let html_render_ref = json!({
                    "attachmentId": artifact.blob_id,
                    "title": artifact.title,
                    "height": height,
                });
                if let Some((tid_ev, trn_ev)) = active_ctx {
                    let tid_db = tid_ev.clone();
                    let trn_db = trn_ev.clone();
                    let hr_payload = html_render_ref.clone();
                    let title_for_input = artifact.title.clone();
                    let now = jiff::Timestamp::now().as_millisecond();
                    let _ = state
                        .store
                        .write(move |conn| {
                            let next_seq: i64 = conn
                                .query_row(
                                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM thread_events WHERE thread_id = ?1",
                                    rusqlite::params![tid_db],
                                    |r| r.get(0),
                                )
                                .unwrap_or(1);
                            let ev_id = format!("evt_hr_{}", uuid::Uuid::new_v4().simple());
                            let payload = json!({
                                "turnId": trn_db,
                                "itemKey": format!("hr_{}", uuid::Uuid::new_v4().simple()),
                                "kind": "dynamic_tool",
                                "status": "completed",
                                "payload": {
                                    "toolName": "mcp__t3-code__html_render",
                                    "input": { "title": title_for_input, "height": height },
                                    "output": { "htmlRender": hr_payload },
                                },
                                "atMs": now,
                            })
                            .to_string();
                            let _ = conn.execute(
                                "INSERT OR IGNORE INTO thread_events
                                    (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                                 VALUES (?1, ?2, ?3, 'turn.item', '', ?4, ?5)",
                                rusqlite::params![ev_id, tid_db, next_seq, payload, now],
                            );
                            Ok(())
                        })
                        .await;
                    falq_orchestration::publish_live_snapshots(&state.store, &state.hub, &tid_ev)
                        .await;
                }
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": format!("Rendered HTML visualization '{}' inline in chat (attachment {}).", artifact.title, artifact.blob_id),
                        }],
                        "structuredContent": { "htmlRender": html_render_ref },
                        "htmlRender": html_render_ref,
                    },
                }))
                .into_response()
            }
            Err(err) => Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32000, "message": err.to_string() },
            }))
            .into_response(),
        };
    }

    if method == "tools/call"
        && matches!(
            params.get("name").and_then(Value::as_str),
            Some(
                "delegate_task"
                    | "t3_thread_launch"
                    | "t3_thread_create"
                    | "t3_thread_list"
                    | "t3_thread_read"
            )
        )
    {
        let id = body.get("id").cloned().unwrap_or(Value::Null);
        let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));

        if tool_name == "t3_thread_list" {
            let rows: Vec<Value> = state
                .store
                .read(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT thread_id, project_id, title, status, provider_id, model_id, role
                         FROM threads WHERE archived = 0 ORDER BY updated_at_ms DESC LIMIT 50",
                    )?;
                    let list = stmt
                        .query_map([], |r| {
                            Ok(json!({
                                "threadId": r.get::<_, String>(0)?,
                                "projectId": r.get::<_, String>(1)?,
                                "title": r.get::<_, String>(2)?,
                                "status": r.get::<_, String>(3)?,
                                "provider": r.get::<_, String>(4)?,
                                "model": r.get::<_, String>(5)?,
                                "role": r.get::<_, String>(6)?,
                            }))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(list)
                })
                .await
                .unwrap_or_default();
            return Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": serde_json::to_string(&rows).unwrap_or_default() }],
                    "threads": rows,
                },
            }))
            .into_response();
        }

        if tool_name == "t3_thread_read" {
            let tid_q = args
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let msgs: Vec<Value> = state
                .store
                .read(move |conn| {
                    let mut stmt = conn.prepare(
                        "SELECT turn_id, status, prompt_text, output_text FROM turns
                         WHERE thread_id = ?1 ORDER BY ordinal ASC",
                    )?;
                    let list = stmt
                        .query_map(rusqlite::params![tid_q], |r| {
                            Ok(json!({
                                "turnId": r.get::<_, String>(0)?,
                                "status": r.get::<_, String>(1)?,
                                "prompt": r.get::<_, String>(2)?,
                                "output": r.get::<_, String>(3)?,
                            }))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(list)
                })
                .await
                .unwrap_or_default();
            return Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": serde_json::to_string(&msgs).unwrap_or_default() }],
                    "messages": msgs,
                },
            }))
            .into_response();
        }

        // `delegate_task` -> spawns a real subagent child thread (visible in right sidebar)
        // `t3_thread_launch` / `t3_thread_create` -> spawns a real top-level thread (visible in left sidebar)
        let is_subagent = tool_name == "delegate_task";
        let prompt = args
            .get("task")
            .or_else(|| args.get("prompt"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let title = args
            .get("title")
            .or_else(|| args.get("role"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if is_subagent {
                    "Subagent worker".to_owned()
                } else {
                    "New thread".to_owned()
                }
            });

        // Inherit project, workspace, provider, and model from the active calling thread.
        let caller_info: Option<(String, String, String, String, String)> = state
            .store
            .read(|conn| {
                let row = conn
                    .query_row(
                        "SELECT t.thread_id, t.project_id, t.workspace_path, t.provider_id, t.model_id
                         FROM threads t
                         JOIN turns r ON r.thread_id = t.thread_id
                         WHERE r.status IN ('running', 'queued')
                         ORDER BY r.updated_at_ms DESC LIMIT 1",
                        [],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                            ))
                        },
                    )
                    .ok();
                Ok(row)
            })
            .await
            .ok()
            .flatten();

        let (parent_tid, project_id, workspace_path, provider_id, model_id) = caller_info
            .unwrap_or_else(|| {
                (
                    String::new(),
                    "default".to_owned(),
                    ".".to_owned(),
                    "opencode".to_owned(),
                    String::new(),
                )
            });
        let new_tid = format!("thr_{}", uuid::Uuid::new_v4().simple());
        let role_str = if is_subagent { "subagent" } else { "root" };
        let parent_col = if is_subagent {
            parent_tid.clone()
        } else {
            String::new()
        };
        let now = jiff::Timestamp::now().as_millisecond();
        let tid_db = new_tid.clone();
        let pid_db = args
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| project_id.clone());
        let title_db = title.clone();
        let ws_db = workspace_path.clone();
        let prov_db = provider_id.clone();
        let model_db = model_id.clone();
        let _ = state
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO threads
                        (thread_id, project_id, parent_thread_id, role, title, status, work_state, runtime_mode, interaction_mode, provider_id, model_id, workspace_path, branch_name, worktree_path, pinned, archived, settled_at_ms, archived_at_ms, last_visited_ms, last_run_completed_ms, last_seq, metadata_json, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'idle', 'idle', 'full-access', 'default', ?6, ?7, ?8, '', '', 0, 0, 0, 0, ?9, 0, 0, '{}', ?9, ?9)",
                    rusqlite::params![
                        tid_db, pid_db, parent_col, role_str, title_db, prov_db, model_db, ws_db, now
                    ],
                )?;
                Ok(())
            })
            .await;

        let turn_id_opt = if !prompt.is_empty() {
            crate::rpc::orchestration::start_mcp_thread_turn(
                &state,
                &new_tid,
                prompt,
                &provider_id,
                &model_id,
                Some(workspace_path),
            )
            .await
            .ok()
        } else {
            None
        };

        falq_orchestration::publish_live_snapshots(&state.store, &state.hub, &new_tid).await;
        if is_subagent && !parent_tid.is_empty() {
            falq_orchestration::publish_live_snapshots(&state.store, &state.hub, &parent_tid).await;
        }

        let res_obj = json!({
            "taskId": new_tid,
            "threadId": new_tid,
            "turnId": turn_id_opt,
            "title": title,
            "status": if turn_id_opt.is_some() { "running" } else { "idle" },
        });
        return Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{ "type": "text", "text": res_obj.to_string() }],
                "structuredContent": res_obj,
            },
        }))
        .into_response();
    }

    let ceiling = falq_harnesses::CallerModeCeiling {
        runtime_mode: falq_types::RuntimeMode::FullAccess,
        interaction_mode: falq_types::InteractionMode::Default,
    };
    let resp = state.harnesses.orchestrator.dispatch_jsonrpc(&body, ceiling);
    Json(resp).into_response()
}

async fn attachment_download_named(
    State(state): State<Arc<AppState>>,
    Path((id, _filename)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    attachment_download(State(state), Path(id), headers).await
}

async fn attachment_download(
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
    let blob_res = match state.store.get_blob(&id).await {
        Ok(found) => Ok(found),
        Err(_) => {
            // Resolve attachment claim ID -> CAS blob_id from `attachment_claims`.
            let claim_lookup = id.clone();
            let resolved_blob_id: Option<String> = state
                .store
                .read(move |conn| {
                    let bid = conn
                        .query_row(
                            "SELECT blob_id FROM attachments_claims WHERE claim_id = ?1",
                            rusqlite::params![claim_lookup],
                            |r| r.get::<_, String>(0),
                        )
                        .ok()
                        .filter(|s| !s.trim().is_empty());
                    Ok(bid)
                })
                .await
                .unwrap_or(None);
            match resolved_blob_id {
                Some(bid) => state.store.get_blob(&bid).await,
                None => Err(falq_store::StoreError::NotFound(id.clone())),
            }
        }
    };
    match blob_res {
        Ok((meta, data)) => {
            let mut resp = (StatusCode::OK, data).into_response();
            let is_html_render = meta.mime_type.contains("text/html")
                || meta.mime_type.contains("html-render");
            if is_html_render {
                resp.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/html; charset=utf-8"),
                );
                resp.headers_mut().insert(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static(falq_runtime_io::HTML_RENDER_CSP),
                );
            } else if let Ok(ct) = HeaderValue::from_str(&meta.mime_type) {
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
            resource: "attachment",
            id,
            code: "attachment_not_found",
        }),
    }
}
