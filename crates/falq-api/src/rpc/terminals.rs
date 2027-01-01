//! Terminal PTY RPC handlers wired to `state.runtime_io.terminals`.

use std::collections::HashMap;

use falq_runtime_io::{
    TerminalAttachInput, TerminalClearInput, TerminalCloseInput, TerminalOpenInput,
    TerminalResizeInput, TerminalWriteInput,
};
use falq_types::{DomainError, TerminalId, ThreadId};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::AppState;

fn thread_id_param(params: &Value) -> ThreadId {
    let raw = params
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("default");
    ThreadId::from(raw)
}

fn terminal_id_param(params: &Value) -> TerminalId {
    let raw = params
        .get("terminalId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("default");
    TerminalId::from(raw)
}

fn snapshot_status_str(status: falq_runtime_io::TerminalStatus) -> &'static str {
    match status {
        falq_runtime_io::TerminalStatus::Running => "running",
        falq_runtime_io::TerminalStatus::Exited | falq_runtime_io::TerminalStatus::Closed => {
            "exited"
        }
    }
}

fn truncate_utf16(value: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in value.chars() {
        let next = ch.len_utf16();
        if units + next > max_units {
            break;
        }
        out.push(ch);
        units += next;
    }
    out
}

fn ms_u64_to_iso(ms: u64) -> String {
    let signed = i64::try_from(ms).unwrap_or(i64::MAX);
    if signed <= 0 {
        return falq_wire::now_iso_utc();
    }
    jiff::Timestamp::from_millisecond(signed)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| falq_wire::now_iso_utc())
}

fn non_empty_or(value: &str, fallback: &str) -> String {
    if value.is_empty() {
        fallback.to_owned()
    } else {
        value.to_owned()
    }
}

fn snapshot_to_t3_json(snap: &falq_runtime_io::TerminalSnapshot) -> Value {
    let label = truncate_utf16(snap.label.as_deref().unwrap_or(""), 128);
    let pid = snap.pid.filter(|&p| p > 0);
    let cols = snap.cols.clamp(1, 1000);
    let rows = snap.rows.clamp(1, 500);
    let mut obj = json!({
        "threadId": non_empty_or(snap.thread_id.as_str(), "default"),
        "terminalId": non_empty_or(snap.terminal_id.as_str(), "default"),
        "cwd": non_empty_or(&snap.cwd, "."),
        "worktreePath": Value::Null,
        "status": snapshot_status_str(snap.status),
        "pid": pid,
        "history": snap.history,
        "exitCode": snap.exit_code,
        "exitSignal": Value::Null,
        "label": label,
        "updatedAt": ms_u64_to_iso(snap.updated_at_ms),
        "cols": cols,
        "rows": rows,
    });
    let trimmed_gen = snap.session_generation.trim();
    if !trimmed_gen.is_empty()
        && let Value::Object(ref mut map) = obj
    {
        map.insert(
            "sessionGeneration".to_owned(),
            Value::String(truncate_utf16(trimmed_gen, 128)),
        );
    }
    obj
}

/// Checks Linux `/proc/<pid>/task/<pid>/children` (microsecond read, zero subprocess)
/// to detect whether a running PTY shell currently has an active foreground child process
/// (e.g. `htop`, `cargo`, `bun`, `node`).
fn has_running_subprocess(pid: Option<u32>, status: falq_runtime_io::TerminalStatus) -> bool {
    if !matches!(status, falq_runtime_io::TerminalStatus::Running) {
        return false;
    }
    let Some(p) = pid.filter(|&p| p > 0) else {
        return false;
    };
    let path = format!("/proc/{p}/task/{p}/children");
    if let Ok(contents) = std::fs::read_to_string(&path) {
        return !contents.trim().is_empty();
    }
    false
}

fn summary_to_t3_json(snap: &falq_runtime_io::TerminalSnapshot) -> Value {
    let label = truncate_utf16(snap.label.as_deref().unwrap_or(""), 128);
    let pid = snap.pid.filter(|&p| p > 0);
    json!({
        "threadId": non_empty_or(snap.thread_id.as_str(), "default"),
        "terminalId": non_empty_or(snap.terminal_id.as_str(), "default"),
        "cwd": non_empty_or(&snap.cwd, "."),
        "worktreePath": Value::Null,
        "status": snapshot_status_str(snap.status),
        "pid": pid,
        "exitCode": snap.exit_code,
        "exitSignal": Value::Null,
        "hasRunningSubprocess": has_running_subprocess(pid, snap.status),
        "label": label,
        "updatedAt": ms_u64_to_iso(snap.updated_at_ms),
    })
}

fn publish_terminal_upsert(state: &AppState, snap: &falq_runtime_io::TerminalSnapshot) {
    let ev = json!({
        "type": "upsert",
        "terminal": summary_to_t3_json(snap),
    });
    let _ = state
        .hub
        .publish_topic(&falq_types::StreamTopic::TerminalMetadata, "upsert", &ev);
}

fn publish_terminal_remove(state: &AppState, thread_id: &ThreadId, terminal_id: &TerminalId) {
    let ev = json!({
        "type": "remove",
        "threadId": non_empty_or(thread_id.as_str(), "default"),
        "terminalId": non_empty_or(terminal_id.as_str(), "default"),
    });
    let _ = state
        .hub
        .publish_topic(&falq_types::StreamTopic::TerminalMetadata, "remove", &ev);
}

/// Domain-scoped terminal RPC variants (zero wildcard arms).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TerminalRpc {
    Open,
    Attach,
    Observe,
    Write,
    Resize,
    Clear,
    Close,
    SubscribeMetadata,
}

/// Dispatches `terminal.*` and `subscribeTerminalMetadata`.
pub(crate) async fn dispatch(
    state: &AppState,
    method: TerminalRpc,
    params: Value,
) -> Result<Value, DomainError> {
    let terminals = &state.runtime_io.terminals;
    match method {
        TerminalRpc::Open => {
            let thread_id = thread_id_param(&params);
            let terminal_id = params
                .get("terminalId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(TerminalId::from);
            let cwd = params
                .get("cwd")
                .or_else(|| params.get("workspaceRoot"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let cols = params
                .get("cols")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok());
            let rows = params
                .get("rows")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok());
            let shell = params
                .get("shell")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let label = params
                .get("label")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let open_input = TerminalOpenInput {
                thread_id,
                terminal_id,
                cwd,
                cols,
                rows,
                shell,
                label,
                env: HashMap::new(),
            };
            let runtime_io = std::sync::Arc::clone(&state.runtime_io);
            let snap = tokio::task::spawn_blocking(move || runtime_io.terminals.open(open_input))
                .await
                .map_err(|e| DomainError::Internal(format!("terminal open join error: {e}")))??;
            publish_terminal_upsert(state, &snap);
            Ok(snapshot_to_t3_json(&snap))
        }
        TerminalRpc::Attach | TerminalRpc::Observe => {
            let thread_id = thread_id_param(&params);
            let terminal_id = terminal_id_param(&params);
            let cols = params
                .get("cols")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok());
            let rows = params
                .get("rows")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok());
            let cwd = params
                .get("cwd")
                .or_else(|| params.get("workspaceRoot"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let viewer_id = params
                .get("viewerId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("viewer_{}", Uuid::new_v4().simple()));

            // Auto-open on attach if the session hasn't been opened yet, and immediately apply
            // the viewer's exact `cols`/`rows` so Ghostty never renders cropped/wrapped output.
            if method == TerminalRpc::Attach && terminals.summary(&thread_id, &terminal_id).is_err()
            {
                let open_input = TerminalOpenInput {
                    thread_id: thread_id.clone(),
                    terminal_id: Some(terminal_id.clone()),
                    cwd,
                    cols,
                    rows,
                    shell: params
                        .get("shell")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    label: params
                        .get("label")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    env: HashMap::new(),
                };
                let runtime_io = std::sync::Arc::clone(&state.runtime_io);
                if let Ok(Ok(snap)) =
                    tokio::task::spawn_blocking(move || runtime_io.terminals.open(open_input)).await
                {
                    publish_terminal_upsert(state, &snap);
                }
            } else if method == TerminalRpc::Attach
                && let (Some(c), Some(r)) = (cols, rows)
            {
                let _ = terminals.resize(TerminalResizeInput {
                    thread_id: thread_id.clone(),
                    terminal_id: terminal_id.clone(),
                    cols: c,
                    rows: r,
                    expected_pid: None,
                });
            }

            let input = TerminalAttachInput {
                thread_id,
                terminal_id,
                viewer_id,
                cursor_epoch: params
                    .get("epoch")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                cursor_offset: params.get("offset").and_then(Value::as_u64),
            };
            let handle = if method == TerminalRpc::Observe {
                terminals.observe(input)?
            } else {
                terminals.attach(input)?
            };
            Ok(json!({
                "type": "snapshot",
                "snapshot": snapshot_to_t3_json(&handle.snapshot),
            }))
        }
        TerminalRpc::Write => {
            let thread_id = thread_id_param(&params);
            let terminal_id = terminal_id_param(&params);
            let data = params
                .get("data")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let expected_pid = params
                .get("expectedPid")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let trigger_probe = data.contains('\r') || data.contains('\n') || data.contains('\x03');
            let tid_probe = thread_id.clone();
            let term_probe = terminal_id.clone();
            terminals.write(TerminalWriteInput {
                thread_id,
                terminal_id,
                data,
                expected_pid,
            })?;
            if trigger_probe {
                let terminals_arc = std::sync::Arc::clone(&state.runtime_io);
                let hub_arc = std::sync::Arc::clone(&state.hub);
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                    if let Ok(snap) = terminals_arc.terminals.summary(&tid_probe, &term_probe) {
                        let ev = json!({
                            "type": "upsert",
                            "terminal": summary_to_t3_json(&snap),
                        });
                        let _ = hub_arc.publish_topic(
                            &falq_types::StreamTopic::TerminalMetadata,
                            "upsert",
                            &ev,
                        );
                    }
                });
            }
            Ok(Value::Null)
        }
        TerminalRpc::Resize => {
            let cols = params
                .get("cols")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok())
                .unwrap_or(80);
            let rows = params
                .get("rows")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok())
                .unwrap_or(24);
            let expected_pid = params
                .get("expectedPid")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let _snap = terminals.resize(TerminalResizeInput {
                thread_id: thread_id_param(&params),
                terminal_id: terminal_id_param(&params),
                cols,
                rows,
                expected_pid,
            })?;
            Ok(Value::Null)
        }
        TerminalRpc::Clear => {
            let thread_id = thread_id_param(&params);
            let terminal_id = terminal_id_param(&params);
            terminals.clear(TerminalClearInput {
                thread_id,
                terminal_id,
            })?;
            Ok(Value::Null)
        }
        TerminalRpc::Close => {
            let thread_id = thread_id_param(&params);
            let terminal_id = terminal_id_param(&params);
            let expected_pid = params
                .get("expectedPid")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let tid_rm = thread_id.clone();
            let term_rm = terminal_id.clone();
            terminals.close(TerminalCloseInput {
                thread_id,
                terminal_id,
                expected_pid,
            })?;
            publish_terminal_remove(state, &tid_rm, &term_rm);
            Ok(Value::Null)
        }
        TerminalRpc::SubscribeMetadata => {
            let tid_opt = params
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ThreadId::from);
            let list: Vec<Value> = terminals
                .list_summaries(tid_opt.as_ref())
                .unwrap_or_default()
                .iter()
                .map(summary_to_t3_json)
                .collect();
            Ok(json!({
                "type": "snapshot",
                "terminals": list,
            }))
        }
    }
}
