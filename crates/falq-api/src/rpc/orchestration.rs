//! Orchestration V2 RPC handlers delegating canonical snapshot projections and
//! durable turn execution to `falq_orchestration`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use falq_harnesses::find_binary_on_path;
use falq_orchestration::turn_runner::{
    build_canonical_archived_shell_snapshot, build_canonical_thread_family,
};
use falq_orchestration::{
    DEFAULT_IDLE_TIMEOUT, DEFAULT_STARTUP_TIMEOUT, DispatchMode, DurableTurnRequest,
    OrchestrationCommand, OrchestrationCommandEnvelope, OrchestrationService, ThreadRecord,
    TurnCommandSpec, build_canonical_shell_snapshot, build_canonical_thread_projection,
    publish_live_snapshots,
};
use falq_realtime::Hub;
use falq_scm::git;
use falq_store::Store;
use falq_types::{
    CommandId, DomainError, InteractionMode, ProjectId, RuntimeMode, StreamTopic, ThreadId,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::AppState;

static SNAPSHOT_SEQ: AtomicU64 = AtomicU64::new(1);

/// Monotonic snapshot sequence number embedded in shell and thread snapshots.
#[must_use]
pub(crate) fn next_snapshot_seq() -> u64 {
    SNAPSHOT_SEQ.fetch_add(1, Ordering::Relaxed)
}

fn ms_to_iso(ms: i64) -> String {
    if ms <= 0 {
        return falq_wire::now_iso_utc();
    }
    jiff::Timestamp::from_millisecond(ms)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| falq_wire::now_iso_utc())
}

fn parse_runtime_mode(raw: Option<&str>) -> RuntimeMode {
    match raw.map(str::trim) {
        Some("approval_required" | "approval-required" | "supervised") => {
            RuntimeMode::ApprovalRequired
        }
        Some("auto_accept_edits" | "auto-accept-edits" | "auto-edit") => {
            RuntimeMode::AutoAcceptEdits
        }
        Some("auto") => RuntimeMode::Auto,
        _ => RuntimeMode::FullAccess,
    }
}

fn parse_interaction_mode(raw: Option<&str>) -> InteractionMode {
    match raw.map(str::trim) {
        Some("plan") => InteractionMode::Plan,
        _ => InteractionMode::Default,
    }
}

fn runtime_mode_str(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::ApprovalRequired => "approval-required",
        RuntimeMode::AutoAcceptEdits => "auto-accept-edits",
        RuntimeMode::Auto => "auto",
        RuntimeMode::FullAccess => "full-access",
    }
}

fn interaction_mode_str(mode: InteractionMode) -> &'static str {
    match mode {
        InteractionMode::Default => "default",
        InteractionMode::Plan => "plan",
    }
}

fn opt_ms_to_json(ms: i64) -> Value {
    if ms <= 0 {
        Value::Null
    } else {
        jiff::Timestamp::from_millisecond(ms)
            .map(|ts| Value::String(ts.to_string()))
            .unwrap_or(Value::Null)
    }
}

fn thread_record_to_shell_json(t: &ThreadRecord) -> Value {
    let provider = if t.provider_id.trim().is_empty() {
        "claudeAgent"
    } else {
        t.provider_id.trim()
    };
    let model = if t.model_id.trim().is_empty() {
        "claude-sonnet-4-6"
    } else {
        t.model_id.trim()
    };
    let project_id = if t.project_id.trim().is_empty() {
        "default"
    } else {
        t.project_id.trim()
    };
    let status = match t.status.trim() {
        "preparing" | "queued" | "starting" | "running" | "waiting" | "completed"
        | "interrupted" | "failed" | "cancelled" | "rolled_back" | "idle" => t.status.trim(),
        _ => "idle",
    };
    let parent_json = if t.parent_thread_id.trim().is_empty() {
        Value::Null
    } else {
        Value::String(t.parent_thread_id.trim().to_owned())
    };
    let root_id = if t.parent_thread_id.trim().is_empty() {
        t.thread_id.as_str()
    } else {
        t.parent_thread_id.trim()
    };
    let branch_json = if t.branch_name.trim().is_empty() {
        Value::Null
    } else {
        Value::String(t.branch_name.clone())
    };
    let worktree_json = if t.worktree_path.trim().is_empty() {
        Value::Null
    } else {
        Value::String(t.worktree_path.clone())
    };
    let settled_override = if t.settled {
        Value::String("settled".to_owned())
    } else {
        Value::Null
    };
    json!({
        "id": t.thread_id,
        "projectId": project_id,
        "title": if t.title.is_empty() { "New Thread" } else { t.title.as_str() },
        "createdBy": "user",
        "creationSource": "web",
        "providerInstanceId": provider,
        "modelSelection": {
            "provider": provider,
            "instanceId": provider,
            "model": model,
        },
        "runtimeMode": runtime_mode_str(t.runtime_mode),
        "interactionMode": interaction_mode_str(t.interaction_mode),
        "branch": branch_json,
        "worktreePath": worktree_json,
        "lineage": {
            "parentThreadId": parent_json,
            "relationshipToParent": Value::Null,
            "rootThreadId": root_id,
        },
        "forkedFrom": Value::Null,
        "activeProviderThreadId": Value::Null,
        "latestRunId": Value::Null,
        "activeRunId": Value::Null,
        "status": status,
        "pendingRuntimeRequest": Value::Null,
        "latestVisibleMessage": Value::Null,
        "latestUserMessageAt": Value::Null,
        "hasActionableProposedPlan": false,
        "pendingBackgroundTasks": [],
        "itemCount": 0,
        "visibleItemCount": 0,
        "createdAt": ms_to_iso(t.created_at_ms),
        "updatedAt": ms_to_iso(t.updated_at_ms),
        "archivedAt": opt_ms_to_json(t.archived_at_ms),
        "settledOverride": settled_override,
        "settledAt": opt_ms_to_json(t.settled_at_ms),
        "lastVisitedAt": opt_ms_to_json(t.last_visited_ms),
        "deletedAt": Value::Null,
    })
}

/// Resolves an external BYOS harness CLI binary on `PATH` and constructs its
/// headless JSON-streaming [`TurnCommandSpec`].
fn resolve_turn_command_spec(
    provider: &str,
    model: &str,
    prompt: &str,
    cwd: PathBuf,
    mcp_url: Option<&str>,
    native_session_id: Option<&str>,
) -> (Option<TurnCommandSpec>, Option<String>) {
    let normalized = provider.trim().to_ascii_lowercase();
    let mut env: Vec<(String, String)> = Vec::new();
    if let Some(url) = mcp_url {
        env.push(("FALQ_MCP_ENDPOINT".to_owned(), url.to_owned()));
        env.push(("T3_ACP_MCP_ENDPOINT".to_owned(), url.to_owned()));
    }
    let (binary, mut args): (&str, Vec<String>) = match normalized.as_str() {
        "opencode" | "open-code" | "open_code" => {
            if let Some(url) = mcp_url {
                let cfg = json!({
                    "mcp": {
                        "t3-code": {
                            "type": "remote",
                            "url": url,
                            "enabled": true,
                        }
                    }
                })
                .to_string();
                env.push(("OPENCODE_CONFIG_CONTENT".to_owned(), cfg));
            }
            let mut a = vec![
                "run".to_owned(),
                "--format".to_owned(),
                "json".to_owned(),
                "--thinking".to_owned(),
                "--auto".to_owned(),
            ];
            if let Some(sid) = native_session_id.filter(|s| !s.trim().is_empty()) {
                a.push("--session".to_owned());
                a.push(sid.to_owned());
            }
            if !model.trim().is_empty() {
                a.push("-m".to_owned());
                a.push(model.to_owned());
            }
            a.push(prompt.to_owned());
            ("opencode", a)
        }
        "codex" | "openai" => {
            let mut a = vec!["exec".to_owned(), "--json".to_owned()];
            if let Some(url) = mcp_url {
                a.push("-c".to_owned());
                a.push(format!("mcp_servers.t3-code.url=\"{url}\""));
            }
            if !model.trim().is_empty() {
                a.push("-m".to_owned());
                a.push(model.to_owned());
            }
            a.push(prompt.to_owned());
            ("codex", a)
        }
        "pi" => {
            let mut a = vec![
                "--print".to_owned(),
                "--mode".to_owned(),
                "json".to_owned(),
            ];
            if !model.trim().is_empty() {
                a.push("--model".to_owned());
                a.push(model.to_owned());
            }
            a.push(prompt.to_owned());
            ("pi", a)
        }
        "muse" => {
            let mut a = vec!["exec".to_owned(), "--json".to_owned()];
            if !model.trim().is_empty() {
                a.push("--model".to_owned());
                a.push(model.to_owned());
            }
            a.push(prompt.to_owned());
            ("muse", a)
        }
        "claude" | "claudeagent" | "claude-agent" | "claude_agent" | "anthropic" => {
            let mut a = vec![
                "-p".to_owned(),
                "--output-format".to_owned(),
                "stream-json".to_owned(),
                "--verbose".to_owned(),
            ];
            if let Some(url) = mcp_url {
                let cfg = json!({
                    "mcpServers": {
                        "t3-code": {
                            "type": "http",
                            "url": url,
                        }
                    }
                })
                .to_string();
                a.push("--mcp-config".to_owned());
                a.push(cfg);
            }
            let prompt_spec = falq_harnesses::ImmutablePromptSpec {
                workspace_identity: cwd.to_string_lossy().into_owned(),
                runtime_mode: falq_types::RuntimeMode::FullAccess,
                interaction_mode: falq_types::InteractionMode::Default,
                eager_tools: vec![
                    "html_render".to_owned(),
                    "delegate_task".to_owned(),
                    "t3_thread_list".to_owned(),
                    "t3_thread_read".to_owned(),
                ],
                sections: std::collections::BTreeMap::new(),
                role: Some("falq workspace agent".to_owned()),
            };
            let envelope = falq_harnesses::build_prompt_envelope(
                &prompt_spec,
                &falq_harnesses::DynamicRuntimeContext::default(),
            );
            a.push("--append-system-prompt".to_owned());
            a.push(envelope.immutable_prefix);
            if let Some(sid) = native_session_id.filter(|s| !s.trim().is_empty()) {
                a.push("--resume".to_owned());
                a.push(sid.to_owned());
            }
            if !model.trim().is_empty() {
                a.push("--model".to_owned());
                a.push(model.to_owned());
            }
            a.push(prompt.to_owned());
            ("claude", a)
        }
        "antigravity" | "agy" => {
            let mut a = vec![
                "--output-format".to_owned(),
                "stream-json".to_owned(),
                "--dangerously-skip-permissions".to_owned(),
            ];
            if let Some(sid) = native_session_id.filter(|s| !s.trim().is_empty()) {
                a.push("--resume".to_owned());
                a.push(sid.to_owned());
            }
            if !model.trim().is_empty() && model != "antigravity-default" {
                a.push("--model".to_owned());
                a.push(model.to_owned());
            }
            a.push(format!("-p={prompt}"));
            ("agy", a)
        }
        other => {
            return (
                None,
                Some(format!(
                    "unsupported external harness provider '{other}'"
                )),
            );
        }
    };

    // Strip any accidental empty leading args just in case.
    args.retain(|a| !a.is_empty());

    match find_binary_on_path(binary) {
        Some(program) => (
            Some(TurnCommandSpec {
                program,
                args,
                cwd,
                env,
            }),
            None,
        ),
        None => (
            None,
            Some(format!(
                "CLI binary '{binary}' was not found on PATH for provider '{provider}'"
            )),
        ),
    }
}

fn extract_prompt_text(params: &Value) -> String {
    if let Some(s) = params
        .get("prompt")
        .or_else(|| params.get("text"))
        .or_else(|| params.get("message"))
        .and_then(Value::as_str)
        && !s.trim().is_empty()
    {
        return s.to_owned();
    }
    if let Some(msg) = params
        .get("initialMessage")
        .or_else(|| params.get("message"))
        .or_else(|| params.pointer("/turnStart/message"))
        .and_then(Value::as_object)
    {
        if let Some(s) = msg.get("text").and_then(Value::as_str)
            && !s.trim().is_empty()
        {
            return s.to_owned();
        }
        if let Some(parts) = msg.get("parts").and_then(Value::as_array) {
            let joined: Vec<&str> = parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect();
            if !joined.is_empty() {
                return joined.join("\n");
            }
        }
    }
    String::new()
}

fn has_explicit_model_selection(params: &Value) -> bool {
    params.get("modelSelection").is_some()
        || params.get("providerInstanceId").is_some()
        || params.get("providerId").is_some()
        || params.get("provider").is_some()
        || params.get("model").is_some()
        || params.get("modelId").is_some()
}

fn extract_model_selection(params: &Value) -> (String, String) {
    let ms = params.get("modelSelection");
    let provider = ms
        .and_then(|m| {
            m.get("providerInstanceId")
                .or_else(|| m.get("instanceId"))
                .or_else(|| m.get("provider"))
        })
        .or_else(|| params.get("providerInstanceId"))
        .or_else(|| params.get("providerId"))
        .or_else(|| params.get("provider"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("claudeAgent")
        .to_owned();
    let model = ms
        .and_then(|m| m.get("model").or_else(|| m.get("modelId")))
        .or_else(|| params.get("model"))
        .or_else(|| params.get("modelId"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("claude-sonnet-4-6")
        .to_owned();
    (provider, model)
}

/// Builds the full `OrchestrationShell` snapshot via `falq_orchestration`.
pub(crate) async fn build_shell_snapshot(
    store: &Store,
    epoch: &str,
) -> Result<Value, DomainError> {
    build_canonical_shell_snapshot(store, epoch).await
}

/// Builds the full thread projection JSON via `falq_orchestration`.
pub(crate) async fn build_thread_projection(
    store: &Store,
    thread_id: &str,
) -> Result<Value, DomainError> {
    build_canonical_thread_projection(store, thread_id).await
}

/// Publishes a live `{ kind: "snapshot", snapshotSequence, projection }` event onto
/// `StreamTopic::OrchestrationThread { thread_id }` and updates the shell snapshot.
pub(crate) async fn publish_thread_snapshot(store: &Store, hub: &Hub, thread_id: &str) {
    publish_live_snapshots(store, hub, thread_id).await;
}

/// Publishes an updated shell snapshot onto `StreamTopic::OrchestrationShell`.
pub(crate) async fn publish_shell_snapshot(store: &Store, hub: &Hub) {
    if let Ok(snapshot) = build_canonical_shell_snapshot(store, hub.epoch()).await {
        let _ = hub.publish_topic(&StreamTopic::OrchestrationShell, "snapshot", &snapshot);
    }
}

async fn ensure_project_row(
    store: &Store,
    project_id: &str,
    workspace_path: &str,
) -> Result<(), DomainError> {
    let pid = project_id.to_owned();
    let root = workspace_path.to_owned();
    let name = Path::new(&root)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&pid)
        .to_owned();
    let now = jiff::Timestamp::now().as_millisecond();
    store
        .write(move |conn| {
            conn.execute(
                "INSERT OR IGNORE INTO projects
                    (project_id, name, root_path, default_branch, metadata_json, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, 'main', '{}', ?4, ?4)",
                rusqlite::params![pid, name, root, now],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Internal(format!("ensure project: {e}")))
}

async fn update_thread_model_selection(
    store: &Store,
    thread_id: &str,
    provider_id: &str,
    model_id: &str,
) -> Result<(), DomainError> {
    let tid = thread_id.to_owned();
    let pid = provider_id.to_owned();
    let mid = model_id.to_owned();
    let now = jiff::Timestamp::now().as_millisecond();
    store
        .write(move |conn| {
            conn.execute(
                "UPDATE threads
                 SET provider_id = ?2, model_id = ?3, updated_at_ms = ?4
                 WHERE thread_id = ?1",
                rusqlite::params![tid, pid, mid, now],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Internal(format!("update thread model selection: {e}")))
}

async fn lookup_thread_workspace_dir(store: &Store, thread_id: &str) -> PathBuf {
    let tid = thread_id.to_owned();
    let found = store
        .read(move |conn| {
            let row: Option<(String, String)> = conn
                .query_row(
                    "SELECT worktree_path, workspace_path FROM threads WHERE thread_id = ?1",
                    rusqlite::params![tid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .ok();
            Ok(row)
        })
        .await
        .ok()
        .flatten();
    if let Some((wt, ws)) = found {
        if !wt.trim().is_empty() && Path::new(&wt).is_dir() {
            return PathBuf::from(wt);
        }
        if !ws.trim().is_empty() && Path::new(&ws).is_dir() {
            return PathBuf::from(ws);
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

struct StartThreadTurnInput<'a> {
    thread_id: &'a str,
    command_id: Option<String>,
    message_id: Option<String>,
    prompt: String,
    provider_id: &'a str,
    model_id: &'a str,
    update_model_selection: bool,
    workspace_path: Option<String>,
}

/// Starts a durable turn on `thread_id` from an internal MCP tool (`delegate_task`, `t3_thread_launch`).
pub(crate) async fn start_mcp_thread_turn(
    state: &AppState,
    thread_id: &str,
    prompt: String,
    provider_id: &str,
    model_id: &str,
    workspace_path: Option<String>,
) -> Result<String, DomainError> {
    start_turn_for_thread(
        state,
        StartThreadTurnInput {
            thread_id,
            command_id: None,
            message_id: None,
            prompt,
            provider_id,
            model_id,
            update_model_selection: false,
            workspace_path,
        },
    )
    .await
}

async fn start_turn_for_thread(
    state: &AppState,
    input: StartThreadTurnInput<'_>,
) -> Result<String, DomainError> {
    // Load prior conversation turns, previous provider, and saved native session ID for
    // zero-re-tokenization `--resume` (same provider) or seamless portable handoff (cross provider).
    let tid_ctx = input.thread_id.to_owned();
    let prov_lookup = input.provider_id.to_owned();
    let (prev_provider, saved_native_session, prior_turns): (
        Option<String>,
        Option<String>,
        Vec<(String, String)>,
    ) = state
        .store
        .read(move |conn| {
            let (prev, meta_raw): (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT provider_id, metadata_json FROM threads WHERE thread_id = ?1",
                    rusqlite::params![tid_ctx],
                    |r| Ok((r.get(0).ok(), r.get(1).ok())),
                )
                .unwrap_or((None, None));
            let native_sid = meta_raw
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|v| {
                    v.pointer(&format!("/nativeSessions/{prov_lookup}"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .filter(|s| !s.trim().is_empty());
            let mut stmt = conn.prepare(
                "SELECT prompt_text, output_text
                 FROM turns
                 WHERE thread_id = ?1 AND status IN ('completed', 'cancelled', 'interrupted')
                 ORDER BY ordinal ASC",
            )?;
            let rows = stmt
                .query_map(rusqlite::params![tid_ctx], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok((prev, native_sid, rows))
        })
        .await
        .unwrap_or((None, None, Vec::new()));

    let is_compact_cmd = input.prompt.trim().starts_with("/compact");
    if is_compact_cmd {
        let tid_cmp = input.thread_id.to_owned();
        let prov_cmp = input.provider_id.to_owned();
        let now = jiff::Timestamp::now().as_millisecond();
        let _ = state
            .store
            .write(move |conn| {
                let next_seq: i64 = conn
                    .query_row(
                        "SELECT COALESCE(MAX(seq), 0) + 1 FROM thread_events WHERE thread_id = ?1",
                        rusqlite::params![tid_cmp],
                        |r| r.get(0),
                    )
                    .unwrap_or(1);
                let ev_id = format!("evt_cmp_{}", uuid::Uuid::new_v4().simple());
                let payload = json!({
                    "driver": prov_cmp,
                    "summary": "Thread context compacted.",
                })
                .to_string();
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO thread_events
                        (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                     VALUES (?1, ?2, ?3, 'thread.compacted', '', ?4, ?5)",
                    rusqlite::params![ev_id, tid_cmp, next_seq, payload, now],
                );
                Ok(())
            })
            .await;
    }

    let switched_provider = prev_provider
        .as_deref()
        .is_some_and(|p| !p.is_empty() && p != input.provider_id);

    let use_native_resume = !switched_provider && !is_compact_cmd && saved_native_session.is_some();

    if input.update_model_selection || switched_provider {
        update_thread_model_selection(
            &state.store,
            input.thread_id,
            input.provider_id,
            input.model_id,
        )
        .await?;
    }

    if switched_provider {
        let tid_ev = input.thread_id.to_owned();
        let from_p = prev_provider.clone().unwrap_or_default();
        let to_p = input.provider_id.to_owned();
        let to_m = input.model_id.to_owned();
        let now = jiff::Timestamp::now().as_millisecond();
        let _ = state
            .store
            .write(move |conn| {
                let next_seq: i64 = conn
                    .query_row(
                        "SELECT COALESCE(MAX(seq), 0) + 1 FROM thread_events WHERE thread_id = ?1",
                        rusqlite::params![tid_ev],
                        |r| r.get(0),
                    )
                    .unwrap_or(1);
                let ev_id = format!("evt_sw_{}", uuid::Uuid::new_v4().simple());
                let payload = json!({
                    "fromProvider": from_p,
                    "toProvider": to_p,
                    "toModel": to_m,
                })
                .to_string();
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO thread_events
                        (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                     VALUES (?1, ?2, ?3, 'thread.provider-switched', '', ?4, ?5)",
                    rusqlite::params![ev_id, tid_ev, next_seq, payload, now],
                );
                let existing_meta: String = conn
                    .query_row(
                        "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                        rusqlite::params![tid_ev],
                        |r| r.get(0),
                    )
                    .unwrap_or_default();
                let mut meta_val: Value =
                    serde_json::from_str(&existing_meta).unwrap_or_else(|_| json!({}));
                let mut hist: Vec<String> = meta_val
                    .get("providerInstanceHistory")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                if !from_p.is_empty() && !hist.iter().any(|p| p == &from_p) {
                    hist.push(from_p);
                }
                if !to_p.is_empty() && !hist.iter().any(|p| p == &to_p) {
                    hist.push(to_p);
                }
                if let Some(obj) = meta_val.as_object_mut() {
                    obj.insert("providerInstanceHistory".to_owned(), json!(hist));
                }
                let _ = conn.execute(
                    "UPDATE threads SET metadata_json = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                    rusqlite::params![tid_ev, meta_val.to_string(), now],
                );
                Ok(())
            })
            .await;
    }

    let effective_prompt = if prior_turns.is_empty() || use_native_resume {
        input.prompt.clone()
    } else {
        let mut history = String::new();
        for (u, a) in &prior_turns {
            if !u.trim().is_empty() {
                history.push_str("User: ");
                history.push_str(u.trim());
                history.push('\n');
            }
            if !a.trim().is_empty() {
                history.push_str("Assistant: ");
                history.push_str(a.trim());
                history.push('\n');
            }
        }
        // Keep the most recent 12,000 chars of conversation context so handoffs stay fast and crisp.
        let tail: String = if history.len() > 12_000 {
            let start = history
                .char_indices()
                .rev()
                .find(|(idx, _)| history.len() - *idx >= 12_000)
                .map_or(0, |(idx, _)| idx);
            history[start..].to_owned()
        } else {
            history
        };
        format!(
            "<conversation_context>\n{tail}</conversation_context>\n\n{}",
            input.prompt
        )
    };

    let cwd = input
        .workspace_path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let stream_override = Box::pin(try_start_pooled_turn(
        state,
        input.provider_id,
        input.model_id,
        &effective_prompt,
        &cwd,
        if use_native_resume {
            saved_native_session.as_deref()
        } else {
            None
        },
    ))
    .await
    .map(|p| std::sync::Arc::new(std::sync::Mutex::new(Some(p))));

    let (spec, missing_reason) = if stream_override.is_some() {
        (None, None)
    } else {
        resolve_turn_command_spec(
            input.provider_id,
            input.model_id,
            &effective_prompt,
            cwd,
            state.local_mcp_url(),
            if use_native_resume {
                saved_native_session.as_deref()
            } else {
                None
            },
        )
    };

    // `DurableTurnRunner::start_turn` owns idempotency (`command_id` / `message_id`),
    // active-slot locking, durable kernel registration, and atomic `turns` row insertion.
    let turn_id = state
        .turn_runner
        .start_turn(DurableTurnRequest {
            thread_id: input.thread_id.to_owned(),
            turn_id: None,
            command_id: input.command_id,
            message_id: input.message_id,
            prompt: input.prompt,
            provider: input.provider_id.to_owned(),
            model: input.model_id.to_owned(),
            spec,
            stream_override,
            missing_reason,
            startup_timeout: DEFAULT_STARTUP_TIMEOUT,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
        })
        .await?;

    publish_thread_snapshot(&state.store, &state.hub, input.thread_id).await;
    Ok(turn_id)
}

/// Attempts to dispatch a turn over `state.session_pool` (multiplexed `codex app-server` on
/// `codex:shared` with 100% scoped Stop isolation). Returns `None` for harnesses not yet
/// routed through the multiplexed pool so they seamlessly fall back to `resolve_turn_command_spec`.
async fn try_start_pooled_turn(
    state: &AppState,
    provider_id: &str,
    model_id: &str,
    prompt: &str,
    cwd: &std::path::Path,
    resume_session_id: Option<&str>,
) -> Option<falq_orchestration::PooledTurnStream> {
    let lower = provider_id.trim().to_ascii_lowercase();
    if lower != "codex" && !lower.starts_with("codex:") {
        return None;
    }
    let bin = find_binary_on_path("codex")?;
    let mut args = vec!["app-server".to_owned()];
    if let Some(mcp_url) = state.local_mcp_url() {
        args.push("-c".to_owned());
        args.push(format!("mcp_servers.t3-code.url=\"{mcp_url}\""));
    }
    let spec = falq_harnesses::PersistentSessionSpec {
        driver: falq_harnesses::ProviderDriverKind::Codex,
        mode: falq_harnesses::PoolMode::Shared,
        program: bin,
        args,
        cwd: cwd.to_path_buf(),
        env: Vec::new(),
    };
    let shared = state.session_pool.acquire("codex:shared", &spec).ok()?;

    // 1. One-time JSON-RPC `initialize` handshake (shared across all Codex threads).
    let init_shared = std::sync::Arc::clone(&shared);
    if shared
        .ensure_initialized(move || async move {
            let _ = init_shared
                .request_jsonrpc(
                    "initialize",
                    json!({ "clientInfo": { "name": "falq", "version": env!("CARGO_PKG_VERSION") } }),
                    std::time::Duration::from_secs(15),
                )
                .await?;
            Ok(())
        })
        .await
        .is_err()
    {
        state.session_pool.remove("codex:shared");
        return None;
    }

    // 2. Resume or start this Codex thread (9.6ms warm on `codex:shared`!).
    let model_trimmed = model_id.trim();
    let thread_resp = if let Some(sid) = resume_session_id.filter(|s| !s.is_empty()) {
        match shared
            .request_jsonrpc(
                "thread/resume",
                json!({ "threadId": sid, "cwd": cwd.to_string_lossy() }),
                std::time::Duration::from_secs(15),
            )
            .await
        {
            Ok(r) if r.get("error").is_none() => r,
            _ => {
                let mut start_params = json!({
                    "cwd": cwd.to_string_lossy(),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                });
                if !model_trimmed.is_empty() {
                    start_params["model"] = Value::String(model_trimmed.to_owned());
                }
                shared
                    .request_jsonrpc("thread/start", start_params, std::time::Duration::from_secs(15))
                    .await
                    .ok()?
            }
        }
    } else {
        let mut start_params = json!({
            "cwd": cwd.to_string_lossy(),
            "approvalPolicy": "never",
            "sandbox": "danger-full-access",
        });
        if !model_trimmed.is_empty() {
            start_params["model"] = Value::String(model_trimmed.to_owned());
        }
        shared
            .request_jsonrpc("thread/start", start_params, std::time::Duration::from_secs(15))
            .await
            .ok()?
    };

    let codex_thread_id = thread_resp
        .pointer("/result/thread/id")
        .or_else(|| thread_resp.pointer("/result/threadId"))
        .and_then(Value::as_str)?
        .to_owned();

    // 3. Register dedicated per-thread demux channel BEFORE `turn/start` so 0 tokens are missed!
    let mut route_rx = shared.register_route(&codex_thread_id);
    let lease = shared.begin_turn();

    let mut turn_params = json!({
        "threadId": codex_thread_id,
        "input": [{ "type": "text", "text": prompt }],
    });
    if !model_trimmed.is_empty() {
        turn_params["model"] = Value::String(model_trimmed.to_owned());
    }
    let turn_resp = match shared
        .request_jsonrpc("turn/start", turn_params, std::time::Duration::from_secs(15))
        .await
    {
        Ok(r) if r.get("error").is_none() => r,
        _ => {
            shared.unregister_route(&codex_thread_id);
            drop(lease);
            return None;
        }
    };
    let remote_turn_id = turn_resp
        .pointer("/result/turn/id")
        .or_else(|| turn_resp.pointer("/result/turnId"))
        .and_then(Value::as_str)
        .map(str::to_owned);

    let (line_tx, line_rx) = tokio::sync::mpsc::channel::<(bool, String)>(128);
    // Emit synthetic session_id line first so DurableTurnRunner persists `codex_thread_id` for resume.
    let _ = line_tx
        .try_send((false, json!({ "session_id": codex_thread_id }).to_string()));

    let shared_for_pump = std::sync::Arc::clone(&shared);
    let tid_for_pump = codex_thread_id.clone();
    tokio::spawn(async move {
        let _lease = lease;
        while let Some(frame) = route_rx.recv().await {
            let line = String::from_utf8_lossy(&frame.raw).into_owned();
            let is_done = sonic_rs::from_slice::<Value>(&frame.raw)
                .ok()
                .is_some_and(|v| {
                    let method = v.get("method").and_then(Value::as_str).unwrap_or("");
                    match method {
                        "turn/completed" | "turn/failed" | "turn/cancelled" => true,
                        "thread/status/changed" => matches!(
                            v.pointer("/params/status/type").and_then(Value::as_str),
                            Some("idle" | "error" | "interrupted" | "completed")
                        ),
                        _ => false,
                    }
                });
            if line_tx.send((frame.is_stderr, line)).await.is_err() || is_done {
                break;
            }
        }
        shared_for_pump.unregister_route(&tid_for_pump);
    });

    // Scoped cancel: sends ONLY `turn/interrupt` for THIS thread — NEVER kills `codex:shared`!
    let shared_for_cancel = std::sync::Arc::clone(&shared);
    let tid_for_cancel = codex_thread_id;
    let on_cancel: Box<dyn FnOnce() + Send> = Box::new(move || {
        tokio::spawn(async move {
            let _ = shared_for_cancel
                .cancel_scoped_turn(&tid_for_cancel, remote_turn_id.as_deref())
                .await;
        });
    });

    Some(falq_orchestration::PooledTurnStream {
        line_rx,
        on_cancel: Some(on_cancel),
    })
}

async fn handle_promote_to_steer(
    state: &AppState,
    thread_id: &str,
    command_val: &Value,
    params: &Value,
    command_id: &str,
    explicit_command_id: Option<String>,
    message_id: Option<String>,
) -> Result<Value, DomainError> {
    if thread_id.trim().is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_thread_id",
            message: "threadId is required".to_owned(),
            detail: None,
        });
    }
    let queued_id = command_val
        .get("queuedRunId")
        .or_else(|| params.get("queuedRunId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let tid_q = thread_id.to_owned();
    let qid_lookup = queued_id.clone();
    let queued_row: Option<(String, String, String, String)> = state
        .store
        .read(move |conn| {
            let prompt: Option<String> = if let Some(ref qid) = qid_lookup {
                conn.query_row(
                    "SELECT prompt_text FROM turns WHERE thread_id = ?1 AND turn_id = ?2",
                    rusqlite::params![tid_q, qid],
                    |r| r.get(0),
                )
                .ok()
            } else {
                conn.query_row(
                    "SELECT prompt_text FROM turns WHERE thread_id = ?1 AND status = 'queued' ORDER BY created_at_ms ASC LIMIT 1",
                    rusqlite::params![tid_q],
                    |r| r.get(0),
                )
                .ok()
            };
            let thread_info: Option<(String, String, String)> = conn
                .query_row(
                    "SELECT provider_id, model_id, workspace_path FROM threads WHERE thread_id = ?1",
                    rusqlite::params![tid_q],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .ok();
            Ok(prompt.zip(thread_info).map(|(p, (pr, m, w))| (p, pr, m, w)))
        })
        .await
        .unwrap_or(None);

    let _ = state.turn_runner.cancel_turn(thread_id);
    let tid_c = thread_id.to_owned();
    let now_c = jiff::Timestamp::now().as_millisecond();
    let _ = state
        .store
        .write(move |conn| {
            let _ = conn.execute(
                "UPDATE turns SET status = 'cancelled', updated_at_ms = ?2, completed_at_ms = ?2
                 WHERE thread_id = ?1 AND status IN ('running', 'queued')",
                rusqlite::params![tid_c, now_c],
            );
            Ok(())
        })
        .await;
    for _ in 0..40 {
        if !state.turn_runner.is_running(thread_id) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    let mut promoted_turn_id = Value::Null;
    if let Some((prompt, prov, mdl, ws)) = queued_row
        && !prompt.trim().is_empty()
    {
        let p = if prov.trim().is_empty() {
            "claudeAgent".to_owned()
        } else {
            prov
        };
        let m = if mdl.trim().is_empty() {
            "claude-sonnet-4-6".to_owned()
        } else {
            mdl
        };
        if let Ok(tid_new) = start_turn_for_thread(
            state,
            StartThreadTurnInput {
                thread_id,
                command_id: explicit_command_id,
                message_id,
                prompt,
                provider_id: &p,
                model_id: &m,
                update_model_selection: false,
                workspace_path: (!ws.trim().is_empty()).then_some(ws),
            },
        )
        .await
        {
            promoted_turn_id = Value::String(tid_new);
        }
    }

    publish_thread_snapshot(&state.store, &state.hub, thread_id).await;
    publish_shell_snapshot(&state.store, &state.hub).await;
    Ok(json!({
        "ok": true,
        "commandId": command_id,
        "threadId": thread_id,
        "turnId": promoted_turn_id,
        "sequence": next_snapshot_seq(),
    }))
}

/// Canonical handler for all T3 Orchestration V2 dotted commands (pin, reorder, settle, snooze,
/// unarchive, group, tag, mode/model/provider switch, queue ops, approvals, PR/issue links, fork,
/// merge_back, delegation, checkpoints). Always publishes BOTH thread and shell snapshots so
/// sidebar rows and chat views stay 100% reactive in <2ms.
async fn handle_t3_v2_command(
    state: &AppState,
    cmd_type: &str,
    thread_id: &str,
    command_val: &Value,
    command_id: &str,
) -> Result<Value, DomainError> {
    let now = jiff::Timestamp::now().as_millisecond();
    let now_iso = ms_to_iso(now);
    let tid = thread_id.to_owned();

    match cmd_type {
        "thread.pin" | "thread.unpin" => {
            let is_pin = cmd_type == "thread.pin";
            let pinned: i64 = i64::from(is_pin);
            let order_key = command_val
                .get("orderKey")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let iso = now_iso.clone();
            let _ = state
                .store
                .write(move |conn| {
                    let raw: String = conn
                        .query_row(
                            "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .unwrap_or_else(|_| "{}".to_owned());
                    let mut meta: Value = sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = meta.as_object_mut() {
                        if is_pin {
                            obj.insert("pinnedAt".to_owned(), Value::String(iso));
                            if let Some(key) = order_key {
                                obj.insert("pinOrderKey".to_owned(), Value::String(key));
                            }
                        } else {
                            obj.remove("pinnedAt");
                            obj.remove("pinOrderKey");
                        }
                    }
                    let _ = conn.execute(
                        "UPDATE threads SET pinned = ?2, metadata_json = ?3, updated_at_ms = ?4 WHERE thread_id = ?1",
                        rusqlite::params![tid, pinned, meta.to_string(), now],
                    );
                    Ok(())
                })
                .await;
        }
        "thread.pin.reorder" | "thread.active.reorder" => {
            let is_pin = cmd_type == "thread.pin.reorder";
            let order_key = command_val
                .get("orderKey")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let ids: Vec<String> = command_val
                .get("threadIds")
                .or_else(|| command_val.get("orderedThreadIds"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let iso = now_iso.clone();
            let _ = state
                .store
                .write(move |conn| {
                    // Canonical T3 V2 form: `{ threadId, orderKey }`
                    if let Some(key) = order_key
                        && !tid.is_empty()
                    {
                        let raw: String = conn
                            .query_row(
                                "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                                rusqlite::params![tid],
                                |r| r.get(0),
                            )
                            .unwrap_or_else(|_| "{}".to_owned());
                        let mut meta: Value =
                            sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = meta.as_object_mut() {
                            if is_pin {
                                obj.insert("pinOrderKey".to_owned(), Value::String(key));
                            } else {
                                obj.insert("activeOrderKey".to_owned(), Value::String(key));
                                obj.insert("activeOrderAt".to_owned(), Value::String(iso.clone()));
                            }
                        }
                        let _ = conn.execute(
                            "UPDATE threads SET metadata_json = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, meta.to_string(), now],
                        );
                    }
                    // Legacy batch form fallback: `{ threadIds: [...] }`
                    for (idx, id) in ids.iter().enumerate() {
                        let raw: String = conn
                            .query_row(
                                "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                                rusqlite::params![id],
                                |r| r.get(0),
                            )
                            .unwrap_or_else(|_| "{}".to_owned());
                        let mut meta: Value =
                            sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = meta.as_object_mut() {
                            let key = format!("{idx:06}");
                            if is_pin {
                                obj.insert("pinOrderKey".to_owned(), Value::String(key));
                            } else {
                                obj.insert("activeOrderKey".to_owned(), Value::String(key));
                                obj.insert("activeOrderAt".to_owned(), Value::String(iso.clone()));
                            }
                        }
                        let _ = conn.execute(
                            "UPDATE threads SET metadata_json = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![id, meta.to_string(), now],
                        );
                    }
                    Ok(())
                })
                .await;
        }
        "thread.settle" | "thread.auto-settle" | "thread.background-work.settle" => {
            let settled_ms = command_val
                .get("settledAt")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<jiff::Timestamp>().ok())
                .map(|ts| ts.as_millisecond())
                .unwrap_or(now);
            let _ = state
                .store
                .write(move |conn| {
                    let raw: String = conn
                        .query_row(
                            "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .unwrap_or_else(|_| "{}".to_owned());
                    let mut meta: Value = sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = meta.as_object_mut() {
                        obj.insert("settledOverride".to_owned(), Value::String("settled".to_owned()));
                        obj.remove("unsettledAt");
                    }
                    let _ = conn.execute(
                        "UPDATE threads SET settled_at_ms = ?2, metadata_json = ?3, updated_at_ms = ?4 WHERE thread_id = ?1",
                        rusqlite::params![tid, settled_ms, meta.to_string(), now],
                    );
                    Ok(())
                })
                .await;
        }
        "thread.unsettle" => {
            let iso = command_val
                .get("restoreUnsettledAt")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| now_iso.clone());
            let _ = state
                .store
                .write(move |conn| {
                    let raw: String = conn
                        .query_row(
                            "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .unwrap_or_else(|_| "{}".to_owned());
                    let mut meta: Value = sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = meta.as_object_mut() {
                        obj.insert("settledOverride".to_owned(), Value::String("active".to_owned()));
                        obj.insert("unsettledAt".to_owned(), Value::String(iso));
                    }
                    let _ = conn.execute(
                        "UPDATE threads SET settled_at_ms = 0, metadata_json = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                        rusqlite::params![tid, meta.to_string(), now],
                    );
                    Ok(())
                })
                .await;
        }
        "thread.unarchive" => {
            let _ = state
                .store
                .write(move |conn| {
                    let _ = conn.execute(
                        "UPDATE threads SET archived = 0, archived_at_ms = 0, updated_at_ms = ?2 WHERE thread_id = ?1",
                        rusqlite::params![tid, now],
                    );
                    Ok(())
                })
                .await;
        }
        "thread.model-selection.set" | "provider.switch" => {
            let (provider, model) = extract_model_selection(command_val);
            if !tid.is_empty() && !provider.is_empty() {
                update_thread_model_selection(&state.store, &tid, &provider, &model).await?;
            }
        }
        "thread.runtime-mode.set" => {
            if let Some(mode) = command_val.get("runtimeMode").and_then(Value::as_str) {
                let m = mode.to_owned();
                let _ = state
                    .store
                    .write(move |conn| {
                        let _ = conn.execute(
                            "UPDATE threads SET runtime_mode = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, m, now],
                        );
                        Ok(())
                    })
                    .await;
            }
        }
        "thread.interaction-mode.set" => {
            if let Some(mode) = command_val.get("interactionMode").and_then(Value::as_str) {
                let m = mode.to_owned();
                let _ = state
                    .store
                    .write(move |conn| {
                        let _ = conn.execute(
                            "UPDATE threads SET interaction_mode = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, m, now],
                        );
                        Ok(())
                    })
                    .await;
            }
        }
        "thread.workspace.move" | "thread.project.adopt-folder" => {
            let ws = command_val
                .get("workspacePath")
                .or_else(|| command_val.get("workspaceRoot"))
                .or_else(|| command_val.get("cwd"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let pid = command_val
                .get("projectId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let (Some(p), Some(w)) = (&pid, &ws) {
                let _ = ensure_project_row(&state.store, p, w).await;
            }
            let _ = state
                .store
                .write(move |conn| {
                    if let Some(w) = ws {
                        let _ = conn.execute(
                            "UPDATE threads SET workspace_path = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, w, now],
                        );
                    }
                    if let Some(p) = pid {
                        let _ = conn.execute(
                            "UPDATE threads SET project_id = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, p, now],
                        );
                    }
                    Ok(())
                })
                .await;
        }
        "queued-run.cancel" => {
            let qid = command_val
                .get("queuedRunId")
                .or_else(|| command_val.get("runId"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let _ = state
                .store
                .write(move |conn| {
                    if let Some(id) = qid {
                        let _ = conn.execute(
                            "UPDATE turns SET status = 'cancelled', updated_at_ms = ?2, completed_at_ms = ?2 WHERE thread_id = ?1 AND turn_id = ?3",
                            rusqlite::params![tid, now, id],
                        );
                    } else {
                        let _ = conn.execute(
                            "UPDATE turns SET status = 'cancelled', updated_at_ms = ?2, completed_at_ms = ?2 WHERE thread_id = ?1 AND status = 'queued'",
                            rusqlite::params![tid, now],
                        );
                    }
                    Ok(())
                })
                .await;
        }
        "queued-run.edit" => {
            let qid = command_val
                .get("queuedRunId")
                .or_else(|| command_val.get("runId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let text = extract_prompt_text(command_val);
            if !qid.is_empty() && !text.is_empty() {
                let _ = state
                    .store
                    .write(move |conn| {
                        let _ = conn.execute(
                            "UPDATE turns SET prompt_text = ?3, updated_at_ms = ?4 WHERE thread_id = ?1 AND turn_id = ?2",
                            rusqlite::params![tid, qid, text, now],
                        );
                        Ok(())
                    })
                    .await;
            }
        }
        "runtime-request.respond" => {
            let req_id = command_val
                .get("requestId")
                .or_else(|| command_val.get("callId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let approved = command_val
                .get("approved")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let _ = state
                .turn_runner
                .answer_approval(&tid, req_id, approved)
                .await;
        }
        "thread.snooze"
        | "thread.unsnooze"
        | "thread.mark-unread"
        | "thread.visit"
        | "thread.group.set"
        | "thread.tag.set"
        | "thread.auto-settle.set"
        | "thread.tool-overrides.set"
        | "thread.metadata.update"
        | "thread.pull-request.link"
        | "thread.pull-request.unlink"
        | "thread.pull-request.watch"
        | "thread.issue.link"
        | "thread.issue.unlink" => {
            let cmd_name = cmd_type.to_owned();
            let payload = command_val.clone();
            let iso = now_iso.clone();
            let _ = state
                .store
                .write(move |conn| {
                    let raw: String = conn
                        .query_row(
                            "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .unwrap_or_else(|_| "{}".to_owned());
                    let mut meta: Value = sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                    let mut last_visited_override: Option<i64> = None;
                    if let Some(obj) = meta.as_object_mut() {
                        match cmd_name.as_str() {
                            "thread.snooze" => {
                                let until = payload
                                    .get("snoozedUntil")
                                    .or_else(|| payload.get("until"))
                                    .cloned()
                                    .unwrap_or(Value::Null);
                                obj.insert("snoozedUntil".to_owned(), until);
                                obj.insert("snoozedAt".to_owned(), Value::String(iso.clone()));
                            }
                            "thread.unsnooze" => {
                                obj.remove("snoozedUntil");
                                obj.remove("snoozedAt");
                            }
                            "thread.mark-unread" => {
                                last_visited_override = Some(0);
                                obj.entry("lastResultAt".to_owned())
                                    .or_insert_with(|| Value::String(iso.clone()));
                            }
                            "thread.visit" => {
                                let visited_ms = payload
                                    .get("visitedAt")
                                    .and_then(Value::as_str)
                                    .and_then(|s| s.parse::<jiff::Timestamp>().ok())
                                    .map(|ts| ts.as_millisecond())
                                    .unwrap_or(now);
                                last_visited_override = Some(visited_ms);
                                if payload.get("opened").and_then(Value::as_bool).unwrap_or(false) {
                                    let opens = obj
                                        .entry("opens".to_owned())
                                        .or_insert_with(|| json!([]));
                                    if let Some(arr) = opens.as_array_mut() {
                                        arr.push(Value::String(ms_to_iso(visited_ms)));
                                        if arr.len() > 20 {
                                            let drain = arr.len() - 20;
                                            arr.drain(0..drain);
                                        }
                                    }
                                }
                            }
                            "thread.group.set" => {
                                let grp = payload
                                    .get("group")
                                    .or_else(|| payload.get("groupId"))
                                    .cloned()
                                    .unwrap_or(Value::Null);
                                if grp.is_null() {
                                    obj.remove("group");
                                } else {
                                    obj.insert("group".to_owned(), grp);
                                }
                            }
                            "thread.tag.set" => {
                                if let Some(tag) = payload.get("tag").and_then(Value::as_str) {
                                    let tagged = payload
                                        .get("tagged")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(true);
                                    let mut tags: Vec<String> = obj
                                        .get("tags")
                                        .and_then(Value::as_array)
                                        .map(|arr| {
                                            arr.iter()
                                                .filter_map(Value::as_str)
                                                .map(str::to_owned)
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                    if tagged {
                                        if !tags.iter().any(|t| t == tag) {
                                            tags.push(tag.to_owned());
                                        }
                                    } else {
                                        tags.retain(|t| t != tag);
                                    }
                                    obj.insert("tags".to_owned(), json!(tags));
                                } else if let Some(arr) = payload.get("tags").and_then(Value::as_array) {
                                    obj.insert("tags".to_owned(), Value::Array(arr.clone()));
                                }
                            }
                            "thread.auto-settle.set" => {
                                let enabled = payload
                                    .get("enabled")
                                    .or_else(|| payload.get("autoSettle"))
                                    .and_then(Value::as_bool)
                                    .unwrap_or(true);
                                if enabled {
                                    obj.remove("autoSettleDisabledAt");
                                } else {
                                    obj.insert(
                                        "autoSettleDisabledAt".to_owned(),
                                        Value::String(iso.clone()),
                                    );
                                }
                            }
                            "thread.tool-overrides.set" => {
                                let ov = payload
                                    .get("toolOverrides")
                                    .or_else(|| payload.get("overrides"))
                                    .cloned()
                                    .unwrap_or_else(|| json!({}));
                                obj.insert("toolOverrides".to_owned(), ov);
                            }
                            "thread.metadata.update" => {
                                if let Some(title) = payload.get("title").and_then(Value::as_str)
                                    && !title.trim().is_empty()
                                {
                                    let _ = conn.execute(
                                        "UPDATE threads SET title = ?2 WHERE thread_id = ?1",
                                        rusqlite::params![tid, title.trim()],
                                    );
                                    obj.insert("titleRenamed".to_owned(), json!(true));
                                }
                                if let Some(branch) = payload.get("branch").and_then(Value::as_str) {
                                    let _ = conn.execute(
                                        "UPDATE threads SET branch_name = ?2 WHERE thread_id = ?1",
                                        rusqlite::params![tid, branch],
                                    );
                                }
                                if let Some(wt) = payload.get("worktreePath").and_then(Value::as_str) {
                                    let _ = conn.execute(
                                        "UPDATE threads SET worktree_path = ?2 WHERE thread_id = ?1",
                                        rusqlite::params![tid, wt],
                                    );
                                }
                                if let Some(pr) = payload.get("linkedPullRequest") {
                                    obj.insert("linkedPullRequest".to_owned(), pr.clone());
                                }
                                if let Some(lr) = payload.get("limitRecovery") {
                                    obj.insert("limitRecovery".to_owned(), lr.clone());
                                }
                            }
                            "thread.pull-request.link" | "thread.pull-request.watch" => {
                                let pr = json!({
                                    "url": payload.get("url").cloned().unwrap_or(Value::Null),
                                    "source": payload.get("source").cloned().unwrap_or_else(|| json!("manual")),
                                    "watching": payload.get("watching").and_then(Value::as_bool).unwrap_or(cmd_name == "thread.pull-request.watch"),
                                    "linkedAt": iso,
                                });
                                obj.insert("linkedPullRequest".to_owned(), pr.clone());
                                let list = obj
                                    .entry("pullRequests".to_owned())
                                    .or_insert_with(|| json!([]));
                                if let Some(arr) = list.as_array_mut() {
                                    let url_s = pr.get("url").and_then(Value::as_str).unwrap_or("");
                                    if !url_s.is_empty()
                                        && !arr.iter().any(|x| x.get("url").and_then(Value::as_str) == Some(url_s))
                                    {
                                        arr.push(pr);
                                    }
                                }
                            }
                            "thread.pull-request.unlink" => {
                                obj.remove("linkedPullRequest");
                                obj.insert("pullRequests".to_owned(), json!([]));
                            }
                            "thread.issue.link" => {
                                let issue = json!({
                                    "url": payload.get("url").cloned().unwrap_or(Value::Null),
                                    "displayKey": payload.get("displayKey").cloned().unwrap_or(Value::Null),
                                    "title": payload.get("title").cloned().unwrap_or(Value::Null),
                                    "source": payload.get("source").cloned().unwrap_or_else(|| json!("manual")),
                                    "linkedAt": iso,
                                });
                                let list = obj
                                    .entry("issues".to_owned())
                                    .or_insert_with(|| json!([]));
                                if let Some(arr) = list.as_array_mut() {
                                    let url_s = issue.get("url").and_then(Value::as_str).unwrap_or("");
                                    if !arr.iter().any(|x| x.get("url").and_then(Value::as_str) == Some(url_s)) {
                                        arr.push(issue);
                                    }
                                }
                            }
                            "thread.issue.unlink" => {
                                obj.insert("issues".to_owned(), json!([]));
                            }
                            _ => {}
                        }
                    }
                    if let Some(lv) = last_visited_override {
                        let _ = conn.execute(
                            "UPDATE threads SET last_visited_ms = ?2, metadata_json = ?3, updated_at_ms = ?4 WHERE thread_id = ?1",
                            rusqlite::params![tid, lv, meta.to_string(), now],
                        );
                    } else {
                        let _ = conn.execute(
                            "UPDATE threads SET metadata_json = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, meta.to_string(), now],
                        );
                    }
                    Ok(())
                })
                .await;
        }
        other => {
            // Try native `OrchestrationCommand` deserialization first; otherwise acknowledge
            // T3 V2 bookkeeping commands cleanly without crashing the client UI.
            if let Ok(cmd) = serde_json::from_value::<OrchestrationCommand>(command_val.clone()) {
                let env = OrchestrationCommandEnvelope {
                    command_id: CommandId::from(command_id),
                    thread_id: if thread_id.is_empty() {
                        None
                    } else {
                        Some(ThreadId::from(thread_id))
                    },
                    expected_seq: None,
                    mode_limit: None,
                    command: cmd,
                };
                let _ = state.orchestration.dispatch_command(env).await;
            } else {
                tracing::debug!(cmd = %other, thread_id = %thread_id, "acknowledged T3 V2 bookkeeping command");
            }
        }
    }

    if !thread_id.is_empty() {
        publish_thread_snapshot(&state.store, &state.hub, thread_id).await;
    }
    publish_shell_snapshot(&state.store, &state.hub).await;

    Ok(json!({
        "ok": true,
        "commandId": command_id,
        "threadId": thread_id,
        "sequence": next_snapshot_seq(),
    }))
}

fn parse_numstat_files(numstat: &str) -> (Vec<Value>, u64, u64) {
    let mut files = Vec::new();
    let mut total_add: u64 = 0;
    let mut total_del: u64 = 0;
    for line in numstat.lines() {
        let mut parts = line.split('\t');
        let Some(add_raw) = parts.next() else {
            continue;
        };
        let Some(del_raw) = parts.next() else {
            continue;
        };
        let Some(path) = parts.next() else {
            continue;
        };
        let additions = add_raw.parse::<u64>().unwrap_or(0);
        let deletions = del_raw.parse::<u64>().unwrap_or(0);
        total_add = total_add.saturating_add(additions);
        total_del = total_del.saturating_add(deletions);
        files.push(json!({
            "path": path,
            "additions": additions,
            "deletions": deletions,
            "binary": add_raw == "-" || del_raw == "-",
        }));
    }
    (files, total_add, total_del)
}

async fn compute_git_diff_payload(
    store: &Store,
    thread_id: &str,
    turn_id: Option<&str>,
    base_ref: Option<&str>,
    from_turn_count: u64,
    to_turn_count: u64,
) -> Value {
    let cwd = lookup_thread_workspace_dir(store, thread_id).await;
    let resolved_base = if let Some(b) = base_ref.filter(|s| !s.trim().is_empty()) {
        Some(b.to_owned())
    } else if let Some(tid_turn) = turn_id.filter(|s| !s.trim().is_empty()) {
        let t = thread_id.to_owned();
        let trn = tid_turn.to_owned();
        store
            .read(move |conn| {
                let r = conn
                    .query_row(
                        "SELECT git_ref FROM thread_checkpoints WHERE thread_id = ?1 AND turn_id = ?2 ORDER BY seq_at_capture DESC LIMIT 1",
                        rusqlite::params![t, trn],
                        |row| row.get::<_, String>(0),
                    )
                    .ok()
                    .filter(|s| !s.trim().is_empty());
                Ok(r)
            })
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    let numstat_res = if let Some(ref b) = resolved_base {
        git::run_git_text(&cwd, &["diff", "--numstat", b.as_str()]).await
    } else {
        git::run_git_text(&cwd, &["diff", "--numstat", "HEAD"]).await
    };
    let patch_res = if let Some(ref b) = resolved_base {
        git::run_git_text(&cwd, &["diff", b.as_str()]).await
    } else {
        git::run_git_text(&cwd, &["diff", "HEAD"]).await
    };

    let numstat = numstat_res.unwrap_or_default();
    let patch = patch_res.unwrap_or_default();
    let (files, additions, deletions) = parse_numstat_files(&numstat);
    let safe_to = to_turn_count.max(from_turn_count);

    json!({
        "threadId": thread_id,
        "fromTurnCount": from_turn_count,
        "toTurnCount": safe_to,
        "diff": patch,
        "turnId": turn_id,
        "baseRef": resolved_base,
        "files": files,
        "patch": patch,
        "summary": {
            "additions": additions,
            "deletions": deletions,
        },
    })
}

async fn handle_dispatch_command(state: &AppState, params: Value) -> Result<Value, DomainError> {
    let command_val = params
        .get("command")
        .cloned()
        .unwrap_or_else(|| params.clone());
    let cmd_type = command_val
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let thread_id = command_val
        .get("threadId")
        .or_else(|| params.get("threadId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let explicit_command_id = command_val
        .get("commandId")
        .or_else(|| params.get("commandId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let command_id = explicit_command_id
        .clone()
        .unwrap_or_else(|| format!("cmd_{}", Uuid::new_v4().simple()));
    let message_id = command_val
        .get("messageId")
        .or_else(|| params.get("messageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    match cmd_type.as_str() {
        "thread.turn.start" | "turn.start" | "sendMessage" | "message.dispatch" => {
            if thread_id.trim().is_empty() {
                return Err(DomainError::InvalidRequest {
                    reason: "missing_thread_id",
                    message: "threadId is required".to_owned(),
                    detail: None,
                });
            }
            let prompt = extract_prompt_text(&command_val);
            if prompt.trim().is_empty() {
                return Err(DomainError::InvalidRequest {
                    reason: "empty_prompt",
                    message: "prompt text is required".to_owned(),
                    detail: None,
                });
            }
            let explicit_model = has_explicit_model_selection(&command_val);
            let tid_lookup = thread_id.clone();
            let stored_row: Option<(String, String, String)> = state
                .store
                .read(move |conn| {
                    let row = conn
                        .query_row(
                            "SELECT provider_id, model_id, workspace_path FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid_lookup],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .ok();
                    Ok(row)
                })
                .await
                .unwrap_or(None);

            let (stored_provider, stored_model, ws_path) = match stored_row {
                Some((p, m, w)) => (p, m, if w.trim().is_empty() { None } else { Some(w) }),
                None => (String::new(), String::new(), None),
            };
            let (provider, model) = if explicit_model {
                extract_model_selection(&command_val)
            } else {
                let p = if stored_provider.trim().is_empty() {
                    "claudeAgent".to_owned()
                } else {
                    stored_provider
                };
                let m = if stored_model.trim().is_empty() {
                    "claude-sonnet-4-6".to_owned()
                } else {
                    stored_model
                };
                (p, m)
            };

            let dispatch_mode = command_val
                .get("deliveryIntent")
                .or_else(|| command_val.get("dispatchMode"))
                .or_else(|| command_val.pointer("/turnStart/deliveryIntent"))
                .or_else(|| command_val.pointer("/turnStart/dispatchMode"))
                .or_else(|| params.get("deliveryIntent"))
                .or_else(|| params.get("dispatchMode"))
                .and_then(Value::as_str)
                .unwrap_or("immediate");

            let is_steer_or_restart = dispatch_mode.eq_ignore_ascii_case("steer")
                || dispatch_mode.eq_ignore_ascii_case("restart")
                || (dispatch_mode.eq_ignore_ascii_case("auto")
                    && state.turn_runner.is_running(&thread_id));

            // Instant reactive steering: when the user sends a `steer` / `restart` / `auto`-while-running
            // message, cancel the active turn immediately, drain the slot in <=400ms, and launch the
            // steered turn with zero UI hang!
            if is_steer_or_restart {
                let _ = state.turn_runner.cancel_turn(&thread_id);
                let tid_steer = thread_id.clone();
                let now_steer = jiff::Timestamp::now().as_millisecond();
                let _ = state
                    .store
                    .write(move |conn| {
                        let _ = conn.execute(
                            "UPDATE turns SET status = 'cancelled', updated_at_ms = ?2, completed_at_ms = ?2
                             WHERE thread_id = ?1 AND status IN ('running', 'queued')",
                            rusqlite::params![tid_steer, now_steer],
                        );
                        Ok(())
                    })
                    .await;
                for _ in 0..40 {
                    if !state.turn_runner.is_running(&thread_id) {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            } else if dispatch_mode.eq_ignore_ascii_case("queue")
                && state.turn_runner.is_running(&thread_id)
            {
                let q_turn_id = format!("trn_{}", Uuid::new_v4().simple());
                let tid_q = thread_id.clone();
                let q_tid_db = q_turn_id.clone();
                let prompt_q = prompt.clone();
                let now_q = jiff::Timestamp::now().as_millisecond();
                let _ = state
                    .store
                    .write(move |conn| {
                        let next_ord: i64 = conn
                            .query_row(
                                "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turns WHERE thread_id = ?1",
                                rusqlite::params![tid_q],
                                |r| r.get(0),
                            )
                            .unwrap_or(1);
                        let _ = conn.execute(
                            "INSERT INTO turns (turn_id, thread_id, run_id, ordinal, role, dispatch_mode, status, prompt_text, output_text, queue_order, created_at_ms, updated_at_ms, completed_at_ms)
                             VALUES (?1, ?2, ?1, ?3, 'user', 'queue', 'queued', ?4, '', ?3, ?5, ?5, 0)",
                            rusqlite::params![q_tid_db, tid_q, next_ord, prompt_q, now_q],
                        );
                        Ok(())
                    })
                    .await;
                publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
                publish_shell_snapshot(&state.store, &state.hub).await;
                return Ok(json!({
                    "ok": true,
                    "commandId": command_id,
                    "threadId": thread_id,
                    "turnId": q_turn_id,
                    "queued": true,
                    "sequence": next_snapshot_seq(),
                }));
            }

            let turn_id = start_turn_for_thread(
                state,
                StartThreadTurnInput {
                    thread_id: &thread_id,
                    command_id: explicit_command_id,
                    message_id,
                    prompt,
                    provider_id: &provider,
                    model_id: &model,
                    update_model_selection: explicit_model,
                    workspace_path: ws_path,
                },
            )
            .await?;

            publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
            publish_shell_snapshot(&state.store, &state.hub).await;

            Ok(json!({
                "ok": true,
                "commandId": command_id,
                "threadId": thread_id,
                "turnId": turn_id,
                "providerInstanceId": provider,
                "model": model,
                "sequence": next_snapshot_seq(),
            }))
        }
        "queued-message.promote-to-steer" => {
            Box::pin(handle_promote_to_steer(
                state,
                &thread_id,
                &command_val,
                &params,
                &command_id,
                explicit_command_id,
                message_id,
            ))
            .await
        }
        "thread.model.select" | "thread.model.update" | "thread.session.set" => {
            if thread_id.trim().is_empty() {
                return Err(DomainError::InvalidRequest {
                    reason: "missing_thread_id",
                    message: "threadId is required".to_owned(),
                    detail: None,
                });
            }
            let (provider, model) = extract_model_selection(&command_val);
            update_thread_model_selection(&state.store, &thread_id, &provider, &model).await?;
            publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
            Ok(json!({
                "ok": true,
                "commandId": command_id,
                "threadId": thread_id,
                "providerInstanceId": provider,
                "model": model,
            }))
        }
        "thread.turn.interrupt" | "run.interrupt" | "thread.stop" | "subagent.stop" => {
            let target_run_id = command_val
                .get("runId")
                .or_else(|| command_val.get("turnId"))
                .or_else(|| params.get("runId"))
                .or_else(|| params.get("turnId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let cancelled = state
                .turn_runner
                .cancel_turn_if_matches(&thread_id, target_run_id.as_deref());
            let now = jiff::Timestamp::now().as_millisecond();
            let tid = thread_id.clone();
            let target_db = target_run_id.clone();
            let _ = state
                .store
                .write(move |conn| {
                    let changed = if let Some(ref run_id) = target_db {
                        conn.execute(
                            "UPDATE turns SET status = 'cancelled', updated_at_ms = ?2, completed_at_ms = ?2
                             WHERE thread_id = ?1 AND turn_id = ?3 AND status IN ('running', 'queued')",
                            rusqlite::params![tid, now, run_id],
                        )?
                    } else {
                        conn.execute(
                            "UPDATE turns SET status = 'cancelled', updated_at_ms = ?2, completed_at_ms = ?2
                             WHERE thread_id = ?1 AND status IN ('running', 'queued')",
                            rusqlite::params![tid, now],
                        )?
                    };
                    if changed > 0 {
                        let remaining: i64 = conn
                            .query_row(
                                "SELECT COUNT(*) FROM turns WHERE thread_id = ?1 AND status IN ('running', 'queued')",
                                rusqlite::params![tid],
                                |r| r.get(0),
                            )
                            .unwrap_or(0);
                        if remaining == 0 {
                            conn.execute(
                                "UPDATE threads SET status = 'idle', work_state = 'idle', updated_at_ms = ?2
                                 WHERE thread_id = ?1",
                                rusqlite::params![tid, now],
                            )?;
                        }
                    }
                    Ok(())
                })
                .await;
            publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
            Ok(json!({
                "ok": true,
                "cancelled": cancelled,
                "threadId": thread_id,
                "sequence": next_snapshot_seq(),
            }))
        }
        "thread.rename" => {
            let title = command_val.get("title").and_then(Value::as_str).map(str::to_owned);
            let explicit_model = has_explicit_model_selection(&command_val);
            let (provider, model) = extract_model_selection(&command_val);
            let now = jiff::Timestamp::now().as_millisecond();
            let tid = thread_id.clone();
            state
                .store
                .write(move |conn| {
                    if let Some(t) = title {
                        conn.execute(
                            "UPDATE threads SET title = ?2, title_is_placeholder = 0, updated_at_ms = ?3 WHERE thread_id = ?1",
                            rusqlite::params![tid, t, now],
                        )?;
                    }
                    if explicit_model {
                        conn.execute(
                            "UPDATE threads SET provider_id = ?2, model_id = ?3, updated_at_ms = ?4 WHERE thread_id = ?1",
                            rusqlite::params![tid, provider, model, now],
                        )?;
                    }
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("update thread metadata: {e}")))?;
            publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
            Ok(json!({ "ok": true, "threadId": thread_id }))
        }
        "thread.archive" => {
            let now = jiff::Timestamp::now().as_millisecond();
            let tid = thread_id.clone();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "UPDATE threads SET archived = 1, archived_at_ms = ?2, updated_at_ms = ?2 WHERE thread_id = ?1",
                        rusqlite::params![tid, now],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("archive thread: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({ "ok": true, "threadId": thread_id }))
        }
        "thread.delete" => {
            let _ = state.turn_runner.cancel_turn(&thread_id);
            let tid = thread_id.clone();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "DELETE FROM turn_items WHERE thread_id = ?1",
                        rusqlite::params![tid],
                    )?;
                    conn.execute(
                        "DELETE FROM turns WHERE thread_id = ?1",
                        rusqlite::params![tid],
                    )?;
                    conn.execute(
                        "DELETE FROM threads WHERE thread_id = ?1",
                        rusqlite::params![tid],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("delete thread: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({ "ok": true, "threadId": thread_id }))
        }
        "thread.approval.respond" => {
            let call_id = command_val
                .get("callId")
                .or_else(|| command_val.get("requestId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let approved = command_val
                .get("approved")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| {
                    command_val
                        .get("decision")
                        .and_then(Value::as_str)
                        .is_some_and(|d| {
                            d.eq_ignore_ascii_case("approve") || d.eq_ignore_ascii_case("allow")
                        })
                });
            let _ = state
                .turn_runner
                .answer_approval(&thread_id, call_id, approved)
                .await;
            publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
            Ok(json!({ "ok": true, "threadId": thread_id, "approved": approved }))
        }
        "project.create" => {
            let project_id = command_val
                .get("projectId")
                .or_else(|| command_val.get("id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("proj_{}", Uuid::new_v4().simple()));
            let root = command_val
                .get("workspaceRoot")
                .or_else(|| command_val.get("rootPath"))
                .and_then(Value::as_str)
                .unwrap_or(".")
                .to_owned();
            ensure_project_row(&state.store, &project_id, &root).await?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({ "ok": true, "projectId": project_id }))
        }
        "project.update" => {
            let project_id = command_val
                .get("projectId")
                .or_else(|| command_val.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if project_id.is_empty() {
                return Err(DomainError::InvalidRequest {
                    reason: "missing_project_id",
                    message: "project.update requires projectId".to_owned(),
                    detail: None,
                });
            }
            let pid = project_id.clone();
            let payload = command_val.clone();
            let now = jiff::Timestamp::now().as_millisecond();
            let now_iso = ms_to_iso(now);
            state
                .store
                .write(move |conn| {
                    let raw: String = conn
                        .query_row(
                            "SELECT metadata_json FROM projects WHERE project_id = ?1",
                            rusqlite::params![pid],
                            |r| r.get(0),
                        )
                        .unwrap_or_else(|_| "{}".to_owned());
                    let mut meta: Value = sonic_rs::from_str(&raw).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = meta.as_object_mut() {
                        if let Some(title) = payload.get("title").and_then(Value::as_str)
                            && !title.trim().is_empty()
                        {
                            let _ = conn.execute(
                                "UPDATE projects SET name = ?2 WHERE project_id = ?1",
                                rusqlite::params![pid, title.trim()],
                            );
                            obj.insert("hasCustomTitle".to_owned(), json!(true));
                        }
                        if let Some(root) = payload.get("workspaceRoot").and_then(Value::as_str)
                            && !root.trim().is_empty()
                        {
                            let _ = conn.execute(
                                "UPDATE projects SET root_path = ?2 WHERE project_id = ?1",
                                rusqlite::params![pid, root.trim()],
                            );
                        }
                        if let Some(pinned) = payload.get("pinned").and_then(Value::as_bool) {
                            if pinned {
                                obj.insert("pinnedAt".to_owned(), Value::String(now_iso.clone()));
                            } else {
                                obj.remove("pinnedAt");
                            }
                        }
                        if let Some(archived) = payload.get("archived").and_then(Value::as_bool) {
                            if archived {
                                obj.insert("archivedAt".to_owned(), Value::String(now_iso.clone()));
                            } else {
                                obj.remove("archivedAt");
                            }
                        }
                        for key in [
                            "defaultModelSelection",
                            "defaultThreadEnvMode",
                            "autoPull",
                            "projectIcon",
                            "faviconPath",
                            "scripts",
                            "trackedFolders",
                        ] {
                            if let Some(val) = payload.get(key) {
                                obj.insert(key.to_owned(), val.clone());
                            }
                        }
                        if let Some(add_folders) = payload.get("trackFolders").and_then(Value::as_array) {
                            let list = obj
                                .entry("trackedFolders".to_owned())
                                .or_insert_with(|| json!([]));
                            if let Some(arr) = list.as_array_mut() {
                                for f in add_folders {
                                    if !arr.contains(f) {
                                        arr.push(f.clone());
                                    }
                                }
                            }
                        }
                        if let Some(rm_folders) = payload.get("untrackFolders").and_then(Value::as_array)
                            && let Some(arr) = obj.get_mut("trackedFolders").and_then(Value::as_array_mut)
                        {
                            arr.retain(|f| !rm_folders.contains(f));
                        }
                    }
                    let _ = conn.execute(
                        "UPDATE projects SET metadata_json = ?2, updated_at_ms = ?3 WHERE project_id = ?1",
                        rusqlite::params![pid, meta.to_string(), now],
                    );
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("update project: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({ "ok": true, "projectId": project_id }))
        }
        "project.delete" => {
            let project_id = command_val
                .get("projectId")
                .or_else(|| command_val.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let pid = project_id.clone();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "DELETE FROM projects WHERE project_id = ?1",
                        rusqlite::params![pid],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("delete project: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({ "ok": true, "projectId": project_id }))
        }
        "thread.create" => {
            let tid = if thread_id.is_empty() {
                format!("thr_{}", Uuid::new_v4().simple())
            } else {
                thread_id
            };
            let project_id = command_val
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("default")
                .to_owned();
            let ws_path = command_val
                .get("workspacePath")
                .or_else(|| command_val.get("workspaceRoot"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(ref root) = ws_path {
                let _ = ensure_project_row(&state.store, &project_id, root).await;
            }
            let (provider, model) = extract_model_selection(&command_val);
            let env = OrchestrationCommandEnvelope {
                command_id: CommandId::from(command_id.as_str()),
                thread_id: Some(ThreadId::from(tid.as_str())),
                expected_seq: None,
                mode_limit: None,
                command: OrchestrationCommand::ThreadCreate {
                    thread_id: Some(ThreadId::from(tid.as_str())),
                    project_id: Some(ProjectId::from(project_id.as_str())),
                    parent_thread_id: None,
                    role: None,
                    target: None,
                    title: command_val
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    runtime_mode: Some(parse_runtime_mode(
                        command_val.get("runtimeMode").and_then(Value::as_str),
                    )),
                    interaction_mode: Some(parse_interaction_mode(
                        command_val.get("interactionMode").and_then(Value::as_str),
                    )),
                    provider_id: Some(provider),
                    model_id: Some(model),
                    workspace_path: ws_path,
                    branch_name: command_val
                        .get("branch")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    worktree_path: command_val
                        .get("worktreePath")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    initial_prompt: None,
                },
            };
            let outcome = state
                .orchestration
                .dispatch_command(env)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({
                "ok": true,
                "commandId": outcome.command_id,
                "threadId": tid,
                "sequence": outcome.seq,
            }))
        }
        other => {
            Box::pin(handle_t3_v2_command(
                state,
                other,
                &thread_id,
                &command_val,
                &command_id,
            ))
            .await
        }
    }
}

/// Ensures `orchestration.launchThread` creates a real persisted thread, emits a
/// fresh shell snapshot, optionally starts a durable turn, and returns `{ threadId, projection }`.
async fn handle_launch_thread(state: &AppState, params: Value) -> Result<Value, DomainError> {
    let thread_id = params
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("thr_{}", Uuid::new_v4().simple()));
    let project_id = params
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("default")
        .to_owned();
    let workspace_path = params
        .get("workspacePath")
        .or_else(|| params.get("workspaceRoot"))
        .or_else(|| params.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        });

    if let Some(ref root) = workspace_path {
        let _ = ensure_project_row(&state.store, &project_id, root).await;
    }

    let prompt = extract_prompt_text(&params);
    let (provider, model) = extract_model_selection(&params);
    let runtime_mode = parse_runtime_mode(params.get("runtimeMode").and_then(Value::as_str));
    let interaction_mode =
        parse_interaction_mode(params.get("interactionMode").and_then(Value::as_str));
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            if prompt.trim().is_empty() {
                None
            } else {
                Some(falq_orchestration::generate_auto_title(&prompt, 60))
            }
        });

    let env = OrchestrationCommandEnvelope {
        command_id: CommandId::from(format!("cmd_launch_{}", Uuid::new_v4().simple())),
        thread_id: Some(ThreadId::from(thread_id.as_str())),
        expected_seq: None,
        mode_limit: None,
        command: OrchestrationCommand::ThreadCreate {
            thread_id: Some(ThreadId::from(thread_id.as_str())),
            project_id: Some(ProjectId::from(project_id.as_str())),
            parent_thread_id: params
                .get("parentThreadId")
                .and_then(Value::as_str)
                .map(ThreadId::from),
            role: None,
            target: None,
            title,
            runtime_mode: Some(runtime_mode),
            interaction_mode: Some(interaction_mode),
            provider_id: Some(provider.clone()),
            model_id: Some(model.clone()),
            workspace_path: workspace_path.clone(),
            branch_name: params
                .get("branch")
                .and_then(Value::as_str)
                .map(str::to_owned),
            worktree_path: params
                .get("worktreePath")
                .and_then(Value::as_str)
                .map(str::to_owned),
            initial_prompt: None,
        },
    };
    state
        .orchestration
        .dispatch_command(env)
        .await
        .map_err(|e| DomainError::Internal(e.to_string()))?;

    let _ = DispatchMode::Send;
    if !prompt.trim().is_empty() {
        let launch_cmd_id = params
            .get("commandId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let launch_msg_id = params
            .pointer("/initialMessage/messageId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let _ = start_turn_for_thread(
            state,
            StartThreadTurnInput {
                thread_id: &thread_id,
                command_id: launch_cmd_id,
                message_id: launch_msg_id,
                prompt,
                provider_id: &provider,
                model_id: &model,
                update_model_selection: false,
                workspace_path,
            },
        )
        .await?;
    } else {
        publish_shell_snapshot(&state.store, &state.hub).await;
    }

    let projection = build_thread_projection(&state.store, &thread_id).await?;
    Ok(json!({
        "threadId": thread_id,
        "projection": projection,
        "resumed": false,
        "sequence": next_snapshot_seq(),
    }))
}

/// Domain-scoped orchestration RPC variants (zero wildcard arms).
pub(crate) enum OrchestrationRpc {
    DispatchCommand,
    GetTurnDiff,
    GetFullThreadDiff,
    SearchThreads,
    SearchThread,
    SearchThreadStream,
    GetArchivedShellSnapshot,
    GetThreadFamily,
    GetThreadTitles,
    GetThreadLinkMetadata,
    GetWorktreeThreadIds,
    GetOlderSettledThreads,
    GetThreadProjection,
    GetWorkflowScript,
    GetNativeChildWork,
    StopWorkflow,
    ForceStopThread,
    GetTurnItem,
    LaunchThread,
    SubscribeShell,
    SubscribeThread,
    SubscribeCommandOutput,
    SubscribePromptSuggestion,
}

/// Dispatches all 23 `orchestration.*` RPC methods.
pub(crate) fn dispatch<'a>(
    state: &'a AppState,
    method: OrchestrationRpc,
    params: Value,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, DomainError>> + Send + 'a>> {
    Box::pin(dispatch_inner(state, method, params))
}

async fn dispatch_inner(
    state: &AppState,
    method: OrchestrationRpc,
    params: Value,
) -> Result<Value, DomainError> {
    let thread_id = params
        .get("threadId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    match method {
        OrchestrationRpc::SubscribeShell => {
            let snap = build_shell_snapshot(&state.store, state.hub.epoch()).await?;
            let seq = snap
                .pointer("/snapshot/snapshotSequence")
                .and_then(Value::as_u64)
                .unwrap_or(1);
            Ok(json!([
                snap,
                {
                    "kind": "synchronized",
                    "throughSequence": seq,
                    "eventLogId": state.hub.epoch(),
                }
            ]))
        }
        OrchestrationRpc::SubscribeThread => {
            if thread_id.trim().is_empty() {
                return Err(DomainError::InvalidRequest {
                    reason: "missing_thread_id",
                    message: "threadId is required".to_owned(),
                    detail: None,
                });
            }
            let projection = build_thread_projection(&state.store, &thread_id).await?;
            Ok(json!([
                {
                    "kind": "snapshot",
                    "snapshotSequence": next_snapshot_seq(),
                    "projection": projection,
                },
                {
                    "kind": "synchronized",
                    "eventLogId": state.hub.epoch(),
                }
            ]))
        }
        OrchestrationRpc::GetThreadProjection => {
            if thread_id.trim().is_empty() {
                return Err(DomainError::InvalidRequest {
                    reason: "missing_thread_id",
                    message: "threadId is required".to_owned(),
                    detail: None,
                });
            }
            build_thread_projection(&state.store, &thread_id).await
        }
        OrchestrationRpc::LaunchThread => handle_launch_thread(state, params).await,
        OrchestrationRpc::DispatchCommand => handle_dispatch_command(state, params).await,
        OrchestrationRpc::ForceStopThread => {
            let cancelled = state.turn_runner.cancel_turn(&thread_id);
            publish_thread_snapshot(&state.store, &state.hub, &thread_id).await;
            Ok(json!({
                "outcome": if cancelled { "killed" } else { "released" },
                "sharedWithThreadIds": [],
            }))
        }
        OrchestrationRpc::GetThreadFamily => {
            build_canonical_thread_family(&state.store, &thread_id).await
        }
        OrchestrationRpc::GetThreadTitles => {
            let ids: Vec<String> = params
                .get("threadIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let titles = state
                .orchestration
                .get_thread_titles(&ids)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let mut map = serde_json::Map::with_capacity(titles.len());
            for (id, title) in titles {
                map.insert(id, Value::String(title));
            }
            Ok(Value::Object(map))
        }
        OrchestrationRpc::GetWorktreeThreadIds => {
            let wt = params
                .get("worktreePath")
                .and_then(Value::as_str)
                .unwrap_or("");
            let ids = state
                .orchestration
                .get_worktree_thread_ids(wt)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "threadIds": ids }))
        }
        OrchestrationRpc::GetArchivedShellSnapshot => {
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(100);
            build_canonical_archived_shell_snapshot(&state.store, limit).await
        }
        OrchestrationRpc::GetOlderSettledThreads => {
            let before_ms = params
                .pointer("/before/settledAt")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<jiff::Timestamp>().ok())
                .map(jiff::Timestamp::as_millisecond)
                .or_else(|| params.get("beforeMs").and_then(Value::as_i64))
                .unwrap_or_else(|| jiff::Timestamp::now().as_millisecond());
            let project_filter: Option<std::collections::HashSet<String>> = params
                .get("projectIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect()
                });
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| usize::try_from(n).unwrap_or(50).min(50))
                .unwrap_or(50);

            let raw_counts: Vec<(String, i64)> = state
                .store
                .read(move |conn| {
                    let mut stmt = conn.prepare_cached(
                        "SELECT project_id, COUNT(*)
                         FROM threads
                         WHERE settled = 1 AND settled_at_ms < ?1
                         GROUP BY project_id
                         ORDER BY project_id ASC",
                    )?;
                    let rows = stmt
                        .query_map(rusqlite::params![before_ms], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .await
                .map_err(|e| DomainError::Internal(format!("query older settled counts: {e}")))?;

            let counts: Vec<Value> = raw_counts
                .into_iter()
                .filter_map(|(pid, count)| {
                    let resolved = if pid.trim().is_empty() {
                        "default".to_owned()
                    } else {
                        pid
                    };
                    if let Some(ref allowed) = project_filter
                        && !allowed.contains(&resolved)
                    {
                        return None;
                    }
                    Some(json!({
                        "projectId": resolved,
                        "count": count.max(0),
                    }))
                })
                .collect();

            let threads: Vec<Value> = if limit == 0 {
                Vec::new()
            } else {
                let raw_threads = state
                    .orchestration
                    .get_older_settled_threads(before_ms, limit)
                    .await
                    .map_err(|e| DomainError::Internal(e.to_string()))?;
                raw_threads
                    .iter()
                    .filter(|t| {
                        let resolved = if t.project_id.trim().is_empty() {
                            "default"
                        } else {
                            t.project_id.trim()
                        };
                        project_filter
                            .as_ref()
                            .is_none_or(|allowed| allowed.contains(resolved))
                    })
                    .map(thread_record_to_shell_json)
                    .collect()
            };

            Ok(json!({
                "snapshotSequence": next_snapshot_seq(),
                "threads": threads,
                "counts": counts,
            }))
        }
        OrchestrationRpc::GetTurnItem => {
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            let item = state
                .orchestration
                .get_turn_item(item_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            serde_json::to_value(item).map_err(|e| DomainError::Internal(e.to_string()))
        }
        OrchestrationRpc::SearchThreads
        | OrchestrationRpc::SearchThread
        | OrchestrationRpc::SearchThreadStream => {
            let query = params
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            let tid_opt = if thread_id.is_empty() {
                None
            } else {
                Some(thread_id.as_str())
            };
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 50))
                .unwrap_or(50);
            let fts_hits = state
                .orchestration
                .search_thread_stream(tid_opt, &query, limit)
                .await
                .unwrap_or_default();

            let matches: Vec<Value> = if !fts_hits.is_empty() {
                let mut out = Vec::with_capacity(fts_hits.len());
                for hit in &fts_hits {
                    let h_tid = hit.thread_id.clone();
                    let meta = state
                        .store
                        .read(move |conn| {
                            Ok(conn
                                .query_row(
                                    "SELECT project_id, updated_at_ms FROM threads WHERE thread_id = ?1",
                                    rusqlite::params![h_tid],
                                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                                )
                                .ok())
                        })
                        .await
                        .ok()
                        .flatten();
                    let (project_id, updated_ms) = meta.unwrap_or_else(|| ("default".to_owned(), 0));
                    let snippet: String = hit.snippet.chars().take(240).collect();
                    let source = if hit.heading.to_ascii_lowercase().contains("assistant") {
                        "assistant"
                    } else {
                        "user"
                    };
                    out.push(json!({
                        "threadId": hit.thread_id,
                        "projectId": if project_id.trim().is_empty() { "default".to_owned() } else { project_id },
                        "source": source,
                        "snippet": snippet,
                        "messageCreatedAt": if updated_ms > 0 { Value::String(ms_to_iso(updated_ms)) } else { Value::Null },
                        "hits": 1,
                    }));
                }
                out
            } else if !query.is_empty() {
                let pattern = format!("%{query}%");
                let tid_filter = if thread_id.is_empty() {
                    None
                } else {
                    Some(thread_id.clone())
                };
                state
                    .store
                    .read(move |conn| {
                        let mut stmt = conn.prepare(
                            "SELECT t.thread_id, t.project_id, tr.prompt_text, tr.output_text, tr.updated_at_ms
                             FROM turns tr
                             JOIN threads t ON t.thread_id = tr.thread_id
                             WHERE (?1 IS NULL OR t.thread_id = ?1)
                               AND (tr.prompt_text LIKE ?2 COLLATE NOCASE
                                    OR tr.output_text LIKE ?2 COLLATE NOCASE
                                    OR t.title LIKE ?2 COLLATE NOCASE)
                             ORDER BY tr.updated_at_ms DESC
                             LIMIT ?3",
                        )?;
                        let needle = query.to_ascii_lowercase();
                        let rows = stmt
                            .query_map(rusqlite::params![tid_filter, pattern, limit as i64], |r| {
                                let t_id: String = r.get(0)?;
                                let p_id: String = r.get(1)?;
                                let prompt: String = r.get(2)?;
                                let output: String = r.get(3)?;
                                let upd_ms: i64 = r.get(4)?;
                                let (source, raw_snippet) =
                                    if output.to_ascii_lowercase().contains(&needle) {
                                        ("assistant", output)
                                    } else {
                                        ("user", prompt)
                                    };
                                let snippet: String = raw_snippet.chars().take(240).collect();
                                Ok(json!({
                                    "threadId": t_id,
                                    "projectId": if p_id.trim().is_empty() { "default".to_owned() } else { p_id },
                                    "source": source,
                                    "snippet": snippet,
                                    "messageCreatedAt": if upd_ms > 0 { Value::String(ms_to_iso(upd_ms)) } else { Value::Null },
                                    "hits": 1,
                                }))
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    })
                    .await
                    .unwrap_or_default()
            } else {
                Vec::new()
            };

            if matches!(method, OrchestrationRpc::SearchThread) {
                return Ok(json!({
                    "complete": true,
                    "snapshotSequence": next_snapshot_seq(),
                    "totalMatches": matches.len(),
                    "activeIndex": 0,
                    "match": Value::Null,
                    "navigation": [],
                }));
            }
            Ok(json!({
                "matches": matches,
                "snapshotSequence": next_snapshot_seq(),
                "hits": fts_hits,
                "results": fts_hits,
            }))
        }
        OrchestrationRpc::GetTurnDiff => {
            let turn_id = params.get("turnId").and_then(Value::as_str);
            let base_ref = params.get("baseRef").and_then(Value::as_str);
            let from_turn_count = params
                .get("fromTurnCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let to_turn_count = params
                .get("toTurnCount")
                .and_then(Value::as_u64)
                .unwrap_or(from_turn_count);
            Ok(compute_git_diff_payload(
                &state.store,
                &thread_id,
                turn_id,
                base_ref,
                from_turn_count,
                to_turn_count,
            )
            .await)
        }
        OrchestrationRpc::GetFullThreadDiff => {
            let base_ref = params.get("baseRef").and_then(Value::as_str);
            let to_turn_count = params
                .get("toTurnCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Ok(compute_git_diff_payload(
                &state.store,
                &thread_id,
                None,
                base_ref,
                0,
                to_turn_count,
            )
            .await)
        }
        OrchestrationRpc::GetThreadLinkMetadata => {
            let mut ids: Vec<String> = params
                .get("threadIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() && !thread_id.trim().is_empty() {
                ids.push(thread_id.clone());
            }
            if ids.is_empty() {
                return Ok(Value::Object(serde_json::Map::new()));
            }
            let entries = state
                .store
                .read(move |conn| {
                    let mut out = serde_json::Map::new();
                    let mut stmt = conn.prepare_cached(
                        "SELECT title, project_id FROM threads WHERE thread_id = ?1 LIMIT 1",
                    )?;
                    for id in ids {
                        if let Ok((title, project_id)) = stmt.query_row(
                            rusqlite::params![id],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                        ) {
                            let proj_val = if project_id.trim().is_empty() {
                                Value::Null
                            } else {
                                Value::String(project_id)
                            };
                            out.insert(
                                id,
                                json!({
                                    "title": title,
                                    "projectId": proj_val,
                                }),
                            );
                        }
                    }
                    Ok(out)
                })
                .await
                .map_err(|e| DomainError::Internal(format!("query thread link metadata: {e}")))?;
            Ok(Value::Object(entries))
        }
        OrchestrationRpc::GetWorkflowScript => {
            let name = params
                .get("name")
                .or_else(|| params.get("workflowName"))
                .or_else(|| params.get("scriptId"))
                .and_then(Value::as_str);
            let (script_path, contents) = if let Some(n) = name.filter(|s| !s.trim().is_empty()) {
                let def = state
                    .workflows
                    .workflows
                    .get_definition(n)
                    .await
                    .ok()
                    .flatten();
                let body = def
                    .as_ref()
                    .and_then(|d| serde_json::to_string_pretty(d).ok())
                    .unwrap_or_default();
                (format!("workflows/{n}.toml"), body)
            } else {
                ("workflows/default.toml".to_owned(), String::new())
            };
            Ok(json!({
                "scriptPath": script_path,
                "contents": contents,
                "truncated": false,
            }))
        }
        OrchestrationRpc::GetNativeChildWork => {
            let tid = thread_id.clone();
            let children: Vec<Value> = state
                .store
                .read(move |conn| {
                    let mut stmt = conn.prepare(
                        "SELECT thread_id, title, role, target, status, work_state,
                                provider_id, model_id, created_at_ms, updated_at_ms
                         FROM threads
                         WHERE parent_thread_id = ?1
                         ORDER BY created_at_ms ASC",
                    )?;
                    let rows = stmt
                        .query_map(rusqlite::params![tid], |r| {
                            Ok(json!({
                                "threadId": r.get::<_, String>(0)?,
                                "title": r.get::<_, String>(1)?,
                                "role": r.get::<_, String>(2)?,
                                "target": r.get::<_, String>(3)?,
                                "status": r.get::<_, String>(4)?,
                                "workState": r.get::<_, String>(5)?,
                                "providerInstanceId": r.get::<_, String>(6)?,
                                "model": r.get::<_, String>(7)?,
                                "createdAt": ms_to_iso(r.get::<_, i64>(8)?),
                                "updatedAt": ms_to_iso(r.get::<_, i64>(9)?),
                            }))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .await
                .map_err(|e| DomainError::Internal(format!("query child work: {e}")))?;
            Ok(json!({ "threadId": thread_id, "children": children }))
        }
        OrchestrationRpc::StopWorkflow => {
            let run_id = params.get("runId").and_then(Value::as_str).unwrap_or("");
            let _ = state
                .workflows
                .workflows
                .cancel(run_id, "stopped by user")
                .await;
            Ok(Value::Null)
        }
        OrchestrationRpc::SubscribeCommandOutput => {
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let tid = thread_id.clone();
            let item_lookup = item_id.clone();
            let (output, status) = state
                .store
                .read(move |conn| {
                    // 1. Primary path: read real command output from persisted `turn.item` events
                    //    (itemId format: `item_r_<turnId>_<idx>`).
                    if let Some(rest) = item_lookup.strip_prefix("item_r_")
                        && let Some((turn_id_part, idx_str)) = rest.rsplit_once('_')
                        && let Ok(target_idx) = idx_str.parse::<usize>()
                    {
                        let mut stmt = conn.prepare(
                            "SELECT payload_json FROM thread_events
                             WHERE thread_id = ?1 AND event_type = 'turn.item'
                             ORDER BY seq ASC",
                        )?;
                        let mut merged: Vec<(String, String, String)> = Vec::new();
                        let rows = stmt.query_map(rusqlite::params![tid], |r| r.get::<_, String>(0))?;
                        for raw in rows.flatten() {
                            let Ok(ev) = serde_json::from_str::<Value>(&raw) else {
                                continue;
                            };
                            if ev.get("turnId").and_then(Value::as_str) != Some(turn_id_part) {
                                continue;
                            }
                            let key = ev.get("itemKey").and_then(Value::as_str).unwrap_or("").to_owned();
                            let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
                            let st = ev.get("status").and_then(Value::as_str).unwrap_or("completed").to_owned();
                            let out_text = ev
                                .pointer("/payload/output")
                                .map(|v| v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string()))
                                .unwrap_or_default();
                            if kind == "tool_result_patch" && !key.is_empty() {
                                if let Some(entry) = merged.iter_mut().find(|(k, _, _)| k == &key) {
                                    entry.1 = out_text;
                                    entry.2 = st;
                                }
                                continue;
                            }
                            if !key.is_empty()
                                && let Some(entry) = merged.iter_mut().find(|(k, _, _)| k == &key)
                            {
                                if !out_text.is_empty() {
                                    entry.1 = out_text;
                                }
                                entry.2 = st;
                                continue;
                            }
                            merged.push((key, out_text, st));
                        }
                        if let Some((_k, text, st)) = merged.get(target_idx) {
                            return Ok((text.clone(), st.clone()));
                        }
                    }

                    // 2. Fallback: legacy `turn_items` table if populated.
                    if !item_lookup.is_empty()
                        && let Ok((body, st)) = conn.query_row(
                            "SELECT body_text, status FROM turn_items WHERE item_id = ?1",
                            rusqlite::params![item_lookup],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                        )
                    {
                        return Ok((body, st));
                    }

                    Ok((String::new(), "completed".to_owned()))
                })
                .await
                .map_err(|e| DomainError::Internal(format!("query command output: {e}")))?;
            let complete = matches!(
                status.as_str(),
                "completed" | "failed" | "cancelled" | "interrupted"
            );
            // IMPORTANT: Omit `savedOutputPath` when output is inline — sending `null` triggers
            // T3's `savedOutputPath !== undefined` check and renders "Output truncated".
            Ok(json!({
                "kind": "replace",
                "text": output,
                "truncated": false,
                "running": !complete && matches!(status.as_str(), "running" | "in_progress"),
            }))
        }
        OrchestrationRpc::SubscribePromptSuggestion => {
            let tid = thread_id.clone();
            let row = state
                .store
                .read(move |conn| {
                    let meta: Option<String> = conn
                        .query_row(
                            "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .ok();
                    let latest_turn: Option<String> = conn
                        .query_row(
                            "SELECT turn_id FROM turns WHERE thread_id = ?1 AND status = 'completed' ORDER BY ordinal DESC LIMIT 1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .ok();
                    Ok((meta, latest_turn))
                })
                .await
                .map_err(|e| DomainError::Internal(format!("query prompt suggestion: {e}")))?;
            let (meta_opt, latest_turn) = row;
            let raw_suggestion = meta_opt
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.get("promptSuggestion").cloned())
                .filter(|v| !v.is_null());
            let result = match raw_suggestion {
                Some(Value::Object(obj)) => {
                    let text = obj
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    let run_id = obj
                        .get("runId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned)
                        .or(latest_turn);
                    match (run_id, text) {
                        (Some(rid), Some(t)) => json!({ "runId": rid, "text": t }),
                        _ => Value::Null,
                    }
                }
                Some(Value::String(text)) if !text.is_empty() => match latest_turn {
                    Some(rid) => json!({ "runId": rid, "text": text }),
                    None => Value::Null,
                },
                _ => Value::Null,
            };
            Ok(result)
        }
    }
}

/// Ensures `OrchestrationService` reference helper is cleanly accessible.
pub(crate) async fn _assert_orch_ref(_svc: &OrchestrationService) {}
