//! Layer 2 Durable Turn Execution Engine (`DurableTurnRunner`).
//!
//! Runs every AI harness turn inside `falq-durable::Kernel` (`start_run` + `exclusive("thread:<id>")`
//! + `set_run_status`) with:
//! - Configurable startup/first-output watchdog (default 20s) and idle stall watchdog (default 60s)
//! - Concurrent stdout + stderr capture and Claude `result` deduplication
//! - Guaranteed child process cleanup (`kill_on_drop` + explicit `kill().await` + `wait().await`)
//! - Guaranteed terminal state persistence (`completed` / `failed` / `cancelled`) + live
//!   `StreamTopic::OrchestrationThread` and `StreamTopic::OrchestrationShell` snapshot publishing
//! - Startup crash recovery (`recover_interrupted_turns`) so a `SIGKILL` never leaves stuck turns.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::BytesMut;
use falq_durable::{Kernel, RunStatus, StartRunParams};
use falq_realtime::Hub;
use falq_store::Store;
use falq_types::{DomainError, StreamTopic};
use papaya::HashMap as LockFreeMap;
use process_wrap::tokio::{CommandWrap, KillOnDrop};
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Pumps newline-delimited frames from an `AsyncRead` pipe using SIMD `memchr` scanning over a
/// reusable 64 KiB `BytesMut` buffer instead of allocating a fresh `String` per `BufReader::lines()`.
async fn pump_pipe_lines<R: AsyncRead + Unpin>(
    mut reader: R,
    is_stderr: bool,
    tx: mpsc::Sender<(bool, String)>,
) {
    let mut buf = BytesMut::with_capacity(64 * 1024);
    loop {
        while let Some(pos) = memchr::memchr(b'\n', &buf) {
            let mut slice = buf.split_to(pos + 1);
            if slice.ends_with(b"\n") {
                slice.truncate(slice.len() - 1);
            }
            if slice.ends_with(b"\r") {
                slice.truncate(slice.len() - 1);
            }
            let line = String::from_utf8_lossy(&slice).into_owned();
            if tx.send((is_stderr, line)).await.is_err() {
                return;
            }
        }
        if buf.capacity() - buf.len() < 4096 {
            buf.reserve(16 * 1024);
        }
        match reader.read_buf(&mut buf).await {
            Ok(0) => {
                if !buf.is_empty() {
                    let line = String::from_utf8_lossy(&buf).into_owned();
                    let _ = tx.send((is_stderr, line)).await;
                }
                return;
            }
            Ok(_) => {}
            Err(_) => return,
        }
    }
}

use crate::OrchestrationService;

/// Default maximum wait for the first stdout/stderr line from a spawned CLI harness.
pub const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(120);
/// Default maximum silence between output lines once streaming has started (long builds/reasoning).
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(600);

static SNAPSHOT_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_snapshot_seq() -> u64 {
    SNAPSHOT_SEQ.fetch_add(1, Ordering::Relaxed)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

fn ms_to_iso(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| falq_wire::now_iso_utc())
}

fn opt_ms_to_json(ms: i64) -> Value {
    if ms > 0 {
        Value::String(ms_to_iso(ms))
    } else {
        Value::Null
    }
}

/// Resolved OS command specification for executing a harness turn (keeps Layer 2 cycle-free).
#[derive(Clone, Debug)]
pub struct TurnCommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

/// Approval decision forwarded to an active durable turn.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalDecision {
    pub call_id: String,
    pub approved: bool,
}

/// Pre-connected live line stream supplied by `falq-harnesses::SessionPool` (multiplexed
/// `codex app-server` / ACP / persistent stdio) so `DurableTurnRunner` runs with zero cold spawn
/// and 100% scoped Stop isolation (`on_cancel` interrupts only this turn without killing shared daemons).
pub struct PooledTurnStream {
    pub line_rx: mpsc::Receiver<(bool, String)>,
    pub on_cancel: Option<Box<dyn FnOnce() + Send>>,
}

impl std::fmt::Debug for PooledTurnStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PooledTurnStream").finish_non_exhaustive()
    }
}

/// Request to start a durable harness turn.
#[derive(Clone, Debug)]
pub struct DurableTurnRequest {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub command_id: Option<String>,
    pub message_id: Option<String>,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    pub spec: Option<TurnCommandSpec>,
    pub stream_override: Option<Arc<std::sync::Mutex<Option<PooledTurnStream>>>>,
    pub missing_reason: Option<String>,
    pub startup_timeout: Duration,
    pub idle_timeout: Duration,
}

impl Default for DurableTurnRequest {
    fn default() -> Self {
        Self {
            thread_id: String::new(),
            turn_id: None,
            command_id: None,
            message_id: None,
            prompt: String::new(),
            provider: "claudeAgent".to_owned(),
            model: "claude-sonnet-4-6".to_owned(),
            spec: None,
            stream_override: None,
            missing_reason: None,
            startup_timeout: DEFAULT_STARTUP_TIMEOUT,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
        }
    }
}

struct ActiveTurnHandle {
    turn_id: String,
    command_id: Option<String>,
    message_id: Option<String>,
    cancel: CancellationToken,
    approval_tx: mpsc::Sender<ApprovalDecision>,
}

struct ActiveTurnGuard {
    active: Arc<LockFreeMap<String, ActiveTurnHandle>>,
    thread_id: String,
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        self.active.pin().remove(&self.thread_id);
    }
}

/// Durable Layer-2 turn runner backed by [`falq_durable::Kernel`], [`Store`], and [`Hub`].
#[derive(Clone)]
pub struct DurableTurnRunner {
    store: Arc<Store>,
    kernel: Arc<Kernel>,
    orchestration: Arc<OrchestrationService>,
    hub: Arc<Hub>,
    active: Arc<LockFreeMap<String, ActiveTurnHandle>>,
}

impl std::fmt::Debug for DurableTurnRunner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DurableTurnRunner")
            .field("active_turns", &self.active.len())
            .finish()
    }
}

impl DurableTurnRunner {
    /// Creates a new durable turn runner.
    #[must_use]
    pub fn new(
        store: Arc<Store>,
        kernel: Arc<Kernel>,
        orchestration: Arc<OrchestrationService>,
        hub: Arc<Hub>,
    ) -> Self {
        Self {
            store,
            kernel,
            orchestration,
            hub,
            active: Arc::new(LockFreeMap::new()),
        }
    }

    /// Marks any pre-crash `running`/`queued` turns as `failed` and resets their threads to `idle`.
    pub async fn recover_interrupted_turns(&self) -> Result<usize, DomainError> {
        let now = now_ms();
        let recovered_ids: Vec<String> = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT turn_id FROM turns WHERE status IN ('running', 'queued')",
                )?;
                let ids = stmt
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(ids)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("query interrupted turns: {e}")))?;

        if recovered_ids.is_empty() {
            return Ok(0);
        }

        let count = recovered_ids.len();
        self.store
            .write(move |conn| {
                conn.execute(
                    "UPDATE turns
                     SET status = 'failed',
                         output_text = CASE
                             WHEN output_text = '' THEN 'Interrupted by server restart.'
                             ELSE output_text || char(10) || '[Interrupted by server restart]'
                         END,
                         updated_at_ms = ?1,
                         completed_at_ms = ?1
                     WHERE status IN ('running', 'queued')",
                    rusqlite::params![now],
                )?;
                conn.execute(
                    "UPDATE threads
                     SET status = 'idle', work_state = 'idle', updated_at_ms = ?1
                     WHERE status IN ('running', 'working', 'queued')",
                    rusqlite::params![now],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("recover interrupted turns: {e}")))?;

        for run_id in &recovered_ids {
            let _ = self
                .kernel
                .set_run_status(run_id, RunStatus::Stopped, "interrupted by server restart")
                .await;
        }
        Ok(count)
    }

    /// Looks up a previously dispatched turn by `command_id` or `message_id` receipt.
    pub async fn find_turn_for_receipt(
        &self,
        thread_id: &str,
        command_id: Option<&str>,
        message_id: Option<&str>,
    ) -> Result<Option<(String, i64)>, DomainError> {
        let cmd = command_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let msg = message_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if cmd.is_none() && msg.is_none() {
            return Ok(None);
        }
        let tid = thread_id.to_owned();
        let cmd_evt_id = cmd.as_ref().map(|c| format!("evt_cmd_{tid}_{c}"));
        let msg_evt_id = msg.as_ref().map(|m| format!("evt_msg_{tid}_{m}"));

        self.store
            .read(move |conn| {
                let row: Option<(String, i64)> = conn
                    .query_row(
                        "SELECT payload_json, seq
                         FROM thread_events
                         WHERE thread_id = ?1
                           AND event_type = 'turn.dispatched'
                           AND (
                               (?2 IS NOT NULL AND command_id = ?2)
                               OR (?3 IS NOT NULL AND event_id = ?3)
                               OR (?4 IS NOT NULL AND event_id = ?4)
                           )
                         ORDER BY seq DESC
                         LIMIT 1",
                        rusqlite::params![tid, cmd, cmd_evt_id, msg_evt_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .ok();
                Ok(row.and_then(|(payload, seq)| {
                    serde_json::from_str::<Value>(&payload)
                        .ok()
                        .and_then(|v| v.get("turnId").and_then(Value::as_str).map(str::to_owned))
                        .filter(|s| !s.is_empty())
                        .map(|turn_id| (turn_id, seq))
                }))
            })
            .await
            .map_err(|e| DomainError::Internal(format!("lookup turn receipt: {e}")))
    }

    /// Starts a durable turn for `req.thread_id` and returns the assigned `turn_id`.
    ///
    /// Guarantees `command_id` / `message_id` idempotency and single atomic `turns` row
    /// insertion so retries or double-dispatches never create duplicate turns or bubbles.
    pub async fn start_turn(&self, req: DurableTurnRequest) -> Result<String, DomainError> {
        if req.thread_id.trim().is_empty() {
            return Err(DomainError::InvalidRequest {
                reason: "empty_thread_id",
                message: "thread_id must not be empty".to_owned(),
                detail: None,
            });
        }

        let clean_cmd_id = req
            .command_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let clean_msg_id = req
            .message_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        if let Some((existing_turn_id, _seq)) = self
            .find_turn_for_receipt(
                &req.thread_id,
                clean_cmd_id.as_deref(),
                clean_msg_id.as_deref(),
            )
            .await?
        {
            return Ok(existing_turn_id);
        }

        let turn_id = req
            .turn_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("trn_{}", Uuid::new_v4().simple()));

        let cancel = CancellationToken::new();
        let (approval_tx, approval_rx) = mpsc::channel::<ApprovalDecision>(16);

        {
            let map = self.active.pin();
            if let Some(existing) = map.get(&req.thread_id) {
                let is_duplicate = existing.turn_id == turn_id
                    || (clean_cmd_id.is_some() && existing.command_id == clean_cmd_id)
                    || (clean_msg_id.is_some() && existing.message_id == clean_msg_id);
                if is_duplicate {
                    return Ok(existing.turn_id.clone());
                }
                return Err(DomainError::Conflict {
                    code: "turn_already_active",
                    reason: "active_turn_exists",
                    message: format!(
                        "thread {} already has active turn {}",
                        req.thread_id, existing.turn_id
                    ),
                });
            }
            map.insert(
                req.thread_id.clone(),
                ActiveTurnHandle {
                    turn_id: turn_id.clone(),
                    command_id: clean_cmd_id.clone(),
                    message_id: clean_msg_id.clone(),
                    cancel: cancel.clone(),
                    approval_tx,
                },
            );
        }

        // Re-check durable receipts after acquiring the active slot to close any race window.
        if let Ok(Some((existing_turn_id, _seq))) = self
            .find_turn_for_receipt(
                &req.thread_id,
                clean_cmd_id.as_deref(),
                clean_msg_id.as_deref(),
            )
            .await
        {
            self.active.pin().remove(&req.thread_id);
            return Ok(existing_turn_id);
        }

        // Register durable run in `falq-durable::Kernel` BEFORE persisting/spawning execution.
        let title_preview: String = req.prompt.chars().take(80).collect();
        let run_params = StartRunParams::builder()
            .run_id(turn_id.clone())
            .kind("turn".to_owned())
            .object_key(format!("thread:{}", req.thread_id))
            .workflow_name(format!("harness:{}", req.provider))
            .workflow_version("v2".to_owned())
            .title(title_preview)
            .payload_json(
                json!({
                    "threadId": req.thread_id,
                    "provider": req.provider,
                    "model": req.model,
                })
                .to_string(),
            )
            .build();
        if let Err(err) = self.kernel.start_run(run_params).await {
            self.active.pin().remove(&req.thread_id);
            return Err(DomainError::Internal(format!(
                "failed to register durable turn run: {err}"
            )));
        }

        // Atomically persist the turn row and idempotency receipt(s) before returning.
        let started_ms = now_ms();
        let tid_db = req.thread_id.clone();
        let trn_db = turn_id.clone();
        let prompt_db = req.prompt.clone();
        let cmd_db = clean_cmd_id.clone();
        let msg_db = clean_msg_id.clone();
        let persist_res = self
            .store
            .write(move |conn| {
                let ordinal: i64 = conn
                    .query_row(
                        "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turns WHERE thread_id = ?1",
                        rusqlite::params![tid_db],
                        |row| row.get(0),
                    )
                    .unwrap_or(1);
                conn.execute(
                    "INSERT OR IGNORE INTO turns
                        (turn_id, thread_id, run_id, ordinal, role, dispatch_mode, status, prompt_text, output_text, queue_order, created_at_ms, updated_at_ms, completed_at_ms)
                     VALUES (?1, ?2, ?1, ?3, 'user', 'send', 'running', ?4, '', 0, ?5, ?5, 0)",
                    rusqlite::params![trn_db, tid_db, ordinal, prompt_db, started_ms],
                )?;
                conn.execute(
                    "UPDATE threads
                     SET status = 'running', work_state = 'working', updated_at_ms = ?2
                     WHERE thread_id = ?1",
                    rusqlite::params![tid_db, started_ms],
                )?;
                if cmd_db.is_some() || msg_db.is_some() {
                    let payload = json!({
                        "turnId": trn_db,
                        "commandId": cmd_db,
                        "messageId": msg_db,
                    })
                    .to_string();
                    let cmd_str = cmd_db.clone().unwrap_or_default();
                    let mut next_seq: i64 = conn
                        .query_row(
                            "SELECT COALESCE(MAX(seq), 0) + 1 FROM thread_events WHERE thread_id = ?1",
                            rusqlite::params![tid_db],
                            |r| r.get(0),
                        )
                        .unwrap_or(1);
                    if let Some(ref c) = cmd_db {
                        let evt_id = format!("evt_cmd_{tid_db}_{c}");
                        conn.execute(
                            "INSERT OR IGNORE INTO thread_events
                                (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                             VALUES (?1, ?2, ?3, 'turn.dispatched', ?4, ?5, ?6)",
                            rusqlite::params![evt_id, tid_db, next_seq, cmd_str, payload, started_ms],
                        )?;
                        next_seq = next_seq.saturating_add(1);
                    }
                    if let Some(ref m) = msg_db {
                        let evt_id = format!("evt_msg_{tid_db}_{m}");
                        conn.execute(
                            "INSERT OR IGNORE INTO thread_events
                                (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                             VALUES (?1, ?2, ?3, 'turn.dispatched', ?4, ?5, ?6)",
                            rusqlite::params![evt_id, tid_db, next_seq, cmd_str, payload, started_ms],
                        )?;
                    }
                }
                Ok(())
            })
            .await;

        if let Err(err) = persist_res {
            self.active.pin().remove(&req.thread_id);
            let _ = self
                .kernel
                .set_run_status(&turn_id, RunStatus::Stopped, "failed to persist turn row")
                .await;
            return Err(DomainError::Internal(format!("persist turn: {err}")));
        }

        let store = Arc::clone(&self.store);
        let kernel = Arc::clone(&self.kernel);
        let orchestration = Arc::clone(&self.orchestration);
        let hub = Arc::clone(&self.hub);
        let active = Arc::clone(&self.active);
        let spawned_turn_id = turn_id.clone();

        tokio::spawn(async move {
            let _guard = ActiveTurnGuard {
                active,
                thread_id: req.thread_id.clone(),
            };
            let object_key = format!("thread:{}", req.thread_id);
            kernel
                .exclusive(&object_key, async {
                    execute_durable_turn(
                        store,
                        kernel.clone(),
                        orchestration,
                        hub,
                        req,
                        spawned_turn_id,
                        cancel,
                        approval_rx,
                    )
                    .await;
                })
                .await;
        });

        Ok(turn_id)
    }

    /// Cancels an active turn on `thread_id`.
    #[must_use]
    /// Returns whether `thread_id` currently holds an active in-flight turn slot.
    pub fn is_running(&self, thread_id: &str) -> bool {
        self.active.pin().contains_key(thread_id)
    }

    #[must_use]
    pub fn cancel_turn(&self, thread_id: &str) -> bool {
        self.cancel_turn_if_matches(thread_id, None)
    }

    /// Cancels the active turn on `thread_id` only if its `turn_id` matches `expected_turn_id`
    /// (when provided), preventing a stale interrupt for an older finished turn from cancelling
    /// a newer follow-up turn.
    #[must_use]
    pub fn cancel_turn_if_matches(&self, thread_id: &str, expected_turn_id: Option<&str>) -> bool {
        let map = self.active.pin();
        if let Some(handle) = map.get(thread_id) {
            if let Some(expected) = expected_turn_id.map(str::trim).filter(|s| !s.is_empty())
                && handle.turn_id != expected
            {
                return false;
            }
            handle.cancel.cancel();
            true
        } else {
            false
        }
    }

    /// Forwards an approval decision to an active turn.
    pub async fn answer_approval(
        &self,
        thread_id: &str,
        call_id: String,
        approved: bool,
    ) -> Result<(), DomainError> {
        let sender = {
            let map = self.active.pin();
            map.get(thread_id).map(|h| h.approval_tx.clone())
        };
        let Some(tx) = sender else {
            return Err(DomainError::NotFound {
                resource: "active_turn",
                id: thread_id.to_owned(),
                code: "no_active_turn",
            });
        };
        tx.send(ApprovalDecision {
            call_id: call_id.clone(),
            approved,
        })
        .await
        .map_err(|_| DomainError::Conflict {
            code: "turn_closed",
            reason: "approval_channel_closed",
            message: format!("active turn for thread {thread_id} is closed"),
        })?;
        let decision_str = if approved { "approve" } else { "deny" };
        let _ = self
            .orchestration
            .agent_feedback_answer_request(thread_id, &call_id, decision_str, "")
            .await;
        Ok(())
    }

    /// Returns whether `thread_id` currently has an in-flight turn.
    #[must_use]
    pub fn is_turn_active(&self, thread_id: &str) -> bool {
        self.active.pin().contains_key(thread_id)
    }

    /// Returns the total count of active turns.
    #[must_use]
    pub fn active_turn_count(&self) -> usize {
        self.active.len()
    }
}

/// Extracted text chunk from a CLI JSONL / stdout line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExtractedChunk {
    pub text: String,
    pub is_result: bool,
    pub is_delta: bool,
}

/// Extracts human-readable assistant text from Claude, Codex, OpenCode, Pi, Muse, or plain stdout.
#[must_use]
pub fn extract_text_from_line(line: &str) -> Option<ExtractedChunk> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = sonic_rs::from_str::<Value>(trimmed) {
        // Multiplexed JSON-RPC notifications: Codex `item/agentMessage/delta`, `error`, & ACP `session/update`.
        if let Some(method) = val.get("method").and_then(Value::as_str) {
            match method {
                "item/agentMessage/delta" => {
                    if let Some(t) = val.pointer("/params/delta").and_then(Value::as_str)
                        && !t.is_empty()
                    {
                        return Some(ExtractedChunk {
                            text: t.to_owned(),
                            is_result: false,
                            is_delta: true,
                        });
                    }
                    return None;
                }
                "session/update" => {
                    let ukind = val
                        .pointer("/params/update/sessionUpdate")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if ukind == "agent_message_chunk"
                        && let Some(t) = val
                            .pointer("/params/update/content/text")
                            .and_then(Value::as_str)
                        && !t.is_empty()
                    {
                        return Some(ExtractedChunk {
                            text: t.to_owned(),
                            is_result: false,
                            is_delta: true,
                        });
                    }
                    return None;
                }
                "error" => {
                    let will_retry = val
                        .pointer("/params/willRetry")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if !will_retry
                        && let Some(msg) = val
                            .pointer("/params/error/message")
                            .or_else(|| val.pointer("/params/message"))
                            .and_then(Value::as_str)
                        && !msg.trim().is_empty()
                    {
                        return Some(ExtractedChunk {
                            text: format!("Error: {}", msg.trim()),
                            is_result: false,
                            is_delta: false,
                        });
                    }
                    return None;
                }
                _ => {}
            }
        }
        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        match ev_type {
            "text" => {
                if let Some(t) = val
                    .pointer("/part/text")
                    .or_else(|| val.get("text"))
                    .and_then(Value::as_str)
                    && !t.is_empty()
                {
                    return Some(ExtractedChunk {
                        text: t.to_owned(),
                        is_result: false,
                        is_delta: true,
                    });
                }
                return None;
            }
            "assistant" => {
                if let Some(content) = val.pointer("/message/content").and_then(Value::as_array) {
                    let mut out = String::new();
                    for block in content {
                        if block.get("type").and_then(Value::as_str) == Some("text")
                            && let Some(t) = block.get("text").and_then(Value::as_str)
                        {
                            out.push_str(t);
                        }
                    }
                    if !out.is_empty() {
                        return Some(ExtractedChunk {
                            text: out,
                            is_result: false,
                            is_delta: false,
                        });
                    }
                }
                return None;
            }
            "content_block_delta" => {
                if let Some(t) = val.pointer("/delta/text").and_then(Value::as_str)
                    && !t.is_empty()
                {
                    return Some(ExtractedChunk {
                        text: t.to_owned(),
                        is_result: false,
                        is_delta: true,
                    });
                }
                return None;
            }
            "result" => {
                if let Some(t) = val.get("result").and_then(Value::as_str)
                    && !t.is_empty()
                {
                    return Some(ExtractedChunk {
                        text: t.to_owned(),
                        is_result: true,
                        is_delta: false,
                    });
                }
                return None;
            }
            "item.completed" | "item.delta" | "response.output_text.delta" => {
                if let Some(t) = val
                    .pointer("/item/text")
                    .or_else(|| val.pointer("/delta"))
                    .or_else(|| val.pointer("/text"))
                    .and_then(Value::as_str)
                    && !t.is_empty()
                {
                    return Some(ExtractedChunk {
                        text: t.to_owned(),
                        is_result: false,
                        is_delta: ev_type != "item.completed",
                    });
                }
                return None;
            }
            "system" | "step_start" | "step_finish" | "thread.started" | "turn.started"
            | "turn.completed" | "message_start" | "message_delta" | "message_stop"
            | "content_block_start" | "content_block_stop" => return None,
            _ => {
                if let Some(t) = val
                    .get("text")
                    .or_else(|| val.get("delta"))
                    .and_then(Value::as_str)
                    && !t.is_empty()
                {
                    return Some(ExtractedChunk {
                        text: t.to_owned(),
                        is_result: false,
                        is_delta: val.get("delta").is_some(),
                    });
                }
                return None;
            }
        }
    }
    Some(ExtractedChunk {
        text: trimmed.to_owned(),
        is_result: false,
        is_delta: false,
    })
}

/// Appends an extracted chunk while concatenating streaming token deltas verbatim (no spurious
/// newlines or trimmed spaces) and deduplicating Claude's trailing `result` echo.
pub fn append_extracted_chunk(output: &mut String, chunk: ExtractedChunk) -> bool {
    if chunk.is_delta {
        if chunk.text.is_empty() {
            return false;
        }
        output.push_str(&chunk.text);
        return true;
    }
    let text = chunk.text.trim();
    if text.is_empty() {
        return false;
    }
    if chunk.is_result && !output.is_empty() {
        let cur = output.trim();
        if cur == text || cur.contains(text) {
            return false;
        }
    }
    if !output.is_empty() && !output.ends_with('\n') && !text.starts_with('\n') {
        output.push('\n');
    }
    output.push_str(&chunk.text);
    true
}

#[allow(clippy::too_many_arguments)]
async fn execute_durable_turn(
    store: Arc<Store>,
    kernel: Arc<Kernel>,
    _orchestration: Arc<OrchestrationService>,
    hub: Arc<Hub>,
    req: DurableTurnRequest,
    turn_id: String,
    cancel: CancellationToken,
    mut _approval_rx: mpsc::Receiver<ApprovalDecision>,
) {
    let tid = req.thread_id.clone();
    publish_live_snapshots(&store, &hub, &tid).await;

    let pooled = req
        .stream_override
        .as_ref()
        .and_then(|slot| slot.lock().ok().and_then(|mut g| g.take()));

    let (mut child_opt, mut line_rx, mut pooled_on_cancel) = if let Some(p) = pooled {
        (None, p.line_rx, p.on_cancel)
    } else {
        let Some(spec) = req.spec.clone() else {
            let reason = req
                .missing_reason
                .unwrap_or_else(|| format!("provider '{}' binary is not installed", req.provider));
            finalize_durable_turn(
                &store,
                &kernel,
                &hub,
                &tid,
                &turn_id,
                "failed",
                RunStatus::Stopped,
                &reason,
                None,
            )
            .await;
            return;
        };

        let mut wrap = CommandWrap::with_new(&spec.program, |cmd| {
            cmd.args(&spec.args)
                .current_dir(&spec.cwd)
                .envs(spec.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
        });
        #[cfg(unix)]
        wrap.wrap(ProcessGroup::leader());
        wrap.wrap(KillOnDrop);

        let mut child = match wrap.spawn() {
            Ok(c) => c,
            Err(err) => {
                let msg = format!("failed to spawn '{}': {err}", spec.program.display());
                finalize_durable_turn(
                    &store,
                    &kernel,
                    &hub,
                    &tid,
                    &turn_id,
                    "failed",
                    RunStatus::Stopped,
                    &msg,
                    None,
                )
                .await;
                return;
            }
        };

        let stdout = child.stdout().take();
        let stderr = child.stderr().take();
        let (line_tx, line_rx) = mpsc::channel::<(bool, String)>(128);

        if let Some(out) = stdout {
            let tx = line_tx.clone();
            tokio::spawn(pump_pipe_lines(out, false, tx));
        }
        if let Some(err_pipe) = stderr {
            let tx = line_tx.clone();
            tokio::spawn(pump_pipe_lines(err_pipe, true, tx));
        }
        drop(line_tx);
        (Some(child), line_rx, None)
    };

    let mut output_text = String::new();
    let mut stderr_lines: Vec<String> = Vec::new();
    let mut usage_acc = TurnUsageAccumulator::default();
    let mut captured_native_session_id: Option<String> = None;
    let mut got_any_line = false;
    let mut last_publish = Instant::now();
    let mut failure_reason: Option<String> = None;
    let mut was_cancelled = false;

    loop {
        let timeout_dur = if got_any_line {
            req.idle_timeout
        } else {
            req.startup_timeout
        };
        tokio::select! {
            _ = cancel.cancelled() => {
                was_cancelled = true;
                if let Some(on_cancel) = pooled_on_cancel.take() {
                    on_cancel();
                }
                if let Some(ref mut child) = child_opt {
                    let _ = Box::into_pin(child.kill()).await;
                    let _ = child.wait().await;
                }
                break;
            }
            timed = tokio::time::timeout(timeout_dur, line_rx.recv()) => {
                match timed {
                    Ok(Some((is_stderr, line))) => {
                        got_any_line = true;
                        if is_stderr {
                            let t = line.trim();
                            if !t.is_empty() && stderr_lines.len() < 16 {
                                stderr_lines.push(t.to_owned());
                            }
                        } else {
                            extract_usage_from_line(&line, &mut usage_acc);
                            if captured_native_session_id.is_none()
                                && let Some(sid) = extract_native_session_id(&line)
                            {
                                captured_native_session_id = Some(sid);
                            }
                            let structured = extract_structured_items_from_line(&line);
                            let mut emitted_item = false;
                            for item in structured {
                                if matches!(item.kind.as_str(), "command_execution" | "tool_result_patch")
                                    && let Some(out_chunk) = item.payload.get("output").and_then(Value::as_str)
                                    && !out_chunk.is_empty()
                                {
                                    let _ = hub.publish_topic(
                                        &StreamTopic::OrchestrationCommandOutput {
                                            thread_id: tid.clone(),
                                            item_id: item.item_key.clone(),
                                        },
                                        "output",
                                        &json!({
                                            "type": "output",
                                            "threadId": tid,
                                            "turnId": turn_id,
                                            "itemId": item.item_key,
                                            "chunk": out_chunk,
                                            "status": item.status,
                                        }),
                                    );
                                }
                                persist_turn_item(&store, &tid, &turn_id, item).await;
                                emitted_item = true;
                            }
                            let text_changed = extract_text_from_line(&line)
                                .is_some_and(|chunk| append_extracted_chunk(&mut output_text, chunk));
                            if emitted_item
                                || (text_changed
                                    && last_publish.elapsed() >= Duration::from_millis(50))
                            {
                                persist_progress(&store, &tid, &turn_id, &output_text).await;
                                publish_live_snapshots(&store, &hub, &tid).await;
                                last_publish = Instant::now();
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        let phase = if got_any_line { "idle stall" } else { "startup" };
                        failure_reason = Some(format!(
                            "provider '{}' timed out ({phase} watchdog after {}s)",
                            req.provider,
                            timeout_dur.as_secs()
                        ));
                        if let Some(on_cancel) = pooled_on_cancel.take() {
                            on_cancel();
                        }
                        if let Some(ref mut child) = child_opt {
                            let _ = Box::into_pin(child.kill()).await;
                            let _ = child.wait().await;
                        }
                        break;
                    }
                }
            }
        }
    }

    if was_cancelled {
        let text = if output_text.is_empty() {
            "Turn cancelled.".to_owned()
        } else {
            output_text
        };
        finalize_durable_turn(
            &store,
            &kernel,
            &hub,
            &tid,
            &turn_id,
            "cancelled",
            RunStatus::Cancelled,
            &text,
            Some((&req.provider, &req.model, &req.prompt, &usage_acc)),
        )
        .await;
        return;
    }

    if let Some(reason) = failure_reason {
        let combined = if output_text.is_empty() {
            if stderr_lines.is_empty() {
                reason
            } else {
                format!("{reason}\n{}", stderr_lines.join("\n"))
            }
        } else {
            format!("{output_text}\n[{reason}]")
        };
        finalize_durable_turn(
            &store,
            &kernel,
            &hub,
            &tid,
            &turn_id,
            "failed",
            RunStatus::Stopped,
            &combined,
            None,
        )
        .await;
        return;
    }

    let exit_ok = match child_opt {
        Some(mut child) => match child.wait().await {
            Ok(status) => status.success(),
            Err(_) => false,
        },
        None => true,
    };

    if exit_ok {
        if let Some(ref sid) = captured_native_session_id {
            save_native_session_id(&store, &tid, &req.provider, sid).await;
        }
        let final_text = if output_text.is_empty() && !stderr_lines.is_empty() {
            stderr_lines.join("\n")
        } else {
            output_text
        };
        finalize_durable_turn(
            &store,
            &kernel,
            &hub,
            &tid,
            &turn_id,
            "completed",
            RunStatus::Completed,
            &final_text,
            Some((&req.provider, &req.model, &req.prompt, &usage_acc)),
        )
        .await;
    } else {
        let err_text = if !output_text.is_empty() {
            output_text
        } else if !stderr_lines.is_empty() {
            stderr_lines.join("\n")
        } else {
            format!("provider '{}' exited with non-zero status", req.provider)
        };
        finalize_durable_turn(
            &store,
            &kernel,
            &hub,
            &tid,
            &turn_id,
            "failed",
            RunStatus::Stopped,
            &err_text,
            None,
        )
        .await;
    }
}

async fn persist_progress(store: &Store, thread_id: &str, turn_id: &str, output_text: &str) {
    let tid = thread_id.to_owned();
    let trn = turn_id.to_owned();
    let out = output_text.to_owned();
    let now = now_ms();
    let _ = store
        .write(move |conn| {
            conn.execute(
                "UPDATE turns SET output_text = ?3, status = 'running', updated_at_ms = ?4
                 WHERE turn_id = ?1 AND thread_id = ?2",
                rusqlite::params![trn, tid, out, now],
            )?;
            conn.execute(
                "UPDATE threads SET updated_at_ms = ?2 WHERE thread_id = ?1",
                rusqlite::params![tid, now],
            )?;
            Ok(())
        })
        .await;
}

#[derive(Debug, Clone)]
struct ExtractedTurnItem {
    item_key: String,
    kind: String,
    status: String,
    payload: Value,
}

/// Extracts rich structured timeline items (`reasoning`, `command_execution`, `file_change`,
/// `file_search`, `web_search`, `dynamic_tool` including `html_render`) from Claude, Codex,
/// OpenCode, Pi, and Muse JSONL stream lines.
fn extract_structured_items_from_line(line: &str) -> Vec<ExtractedTurnItem> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return Vec::new();
    }
    let Ok(val) = sonic_rs::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    let mut out = Vec::new();

    // Multiplexed Codex `app-server` JSON-RPC 2.0 notifications (`item/started`, `item/completed`,
    // `item/commandExecution/outputDelta`).
    if let Some(method) = val.get("method").and_then(Value::as_str) {
        match method {
            "item/started" | "item/completed" => {
                if let Some(item) = val.pointer("/params/item") {
                    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                    let status = if method == "item/started" {
                        "in_progress"
                    } else if matches!(
                        item.get("status").and_then(Value::as_str),
                        Some("failed" | "error")
                    ) {
                        "failed"
                    } else {
                        "completed"
                    };
                    let item_key = item
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("cdx_{}", Uuid::new_v4().simple()));
                    match item_type {
                        "commandExecution" | "command_execution" => {
                            let command = item
                                .get("command")
                                .and_then(Value::as_str)
                                .or_else(|| {
                                    item.get("command")
                                        .and_then(Value::as_array)
                                        .and_then(|arr| arr.first())
                                        .and_then(Value::as_str)
                                })
                                .unwrap_or("")
                                .to_owned();
                            let mut payload = json!({ "input": command });
                            if let Some(o) = item
                                .get("aggregatedOutput")
                                .or_else(|| item.get("aggregated_output"))
                                .or_else(|| item.get("output"))
                                .and_then(Value::as_str)
                            {
                                payload["output"] = Value::String(o.to_owned());
                            }
                            if let Some(c) = item
                                .get("exitCode")
                                .or_else(|| item.get("exit_code"))
                                .and_then(Value::as_i64)
                            {
                                payload["exitCode"] = json!(c);
                            }
                            out.push(ExtractedTurnItem {
                                item_key,
                                kind: "command_execution".to_owned(),
                                status: status.to_owned(),
                                payload,
                            });
                        }
                        "reasoning" => {
                            if let Some(text) = item
                                .get("text")
                                .or_else(|| item.pointer("/summary/0/text"))
                                .and_then(Value::as_str)
                                && !text.trim().is_empty()
                            {
                                out.push(ExtractedTurnItem {
                                    item_key,
                                    kind: "reasoning".to_owned(),
                                    status: status.to_owned(),
                                    payload: json!({
                                        "text": text,
                                        "streaming": status == "in_progress",
                                    }),
                                });
                            }
                        }
                        "fileChange" | "file_change" => {
                            let file_name = item
                                .pointer("/changes/0/path")
                                .or_else(|| item.get("path"))
                                .and_then(Value::as_str)
                                .unwrap_or("file")
                                .to_owned();
                            out.push(ExtractedTurnItem {
                                item_key,
                                kind: "file_change".to_owned(),
                                status: status.to_owned(),
                                payload: json!({ "fileName": file_name }),
                            });
                        }
                        "mcpToolCall" | "functionCall" | "dynamicToolCall" => {
                            let tool_name = item
                                .get("tool")
                                .or_else(|| item.get("name"))
                                .and_then(Value::as_str)
                                .unwrap_or("tool");
                            let input = item
                                .get("arguments")
                                .or_else(|| item.get("input"))
                                .cloned()
                                .unwrap_or_else(|| json!({}));
                            let output =
                                item.get("result").or_else(|| item.get("output")).cloned();
                            out.push(classify_tool_item(item_key, tool_name, status, input, output));
                        }
                        _ => {}
                    }
                }
                return out;
            }
            "item/commandExecution/outputDelta" => {
                if let Some(item_id) = val.pointer("/params/itemId").and_then(Value::as_str)
                    && let Some(delta) = val.pointer("/params/delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    out.push(ExtractedTurnItem {
                        item_key: item_id.to_owned(),
                        kind: "tool_result_patch".to_owned(),
                        status: "in_progress".to_owned(),
                        payload: json!({ "output": delta }),
                    });
                }
                return out;
            }
            _ => {}
        }
    }

    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    match ev_type {
        // OpenCode JSON event: {"type":"tool_use","part":{"id":...,"tool":"read","state":{"status":"completed","input":{...},"output":"..."}}}
        "tool_use" => {
            let part = val.get("part").unwrap_or(&val);
            let tool_name = part
                .get("tool")
                .or_else(|| part.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let state = part.get("state").unwrap_or(part);
            let raw_status = state
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let status = match raw_status {
                "running" | "pending" | "in_progress" => "in_progress",
                "error" | "failed" => "failed",
                _ => "completed",
            };
            let input = state.get("input").cloned().unwrap_or_else(|| json!({}));
            let output = state.get("output").cloned();
            let item_key = part
                .get("callID")
                .or_else(|| part.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("oc_{}", Uuid::new_v4().simple()));
            out.push(classify_tool_item(item_key, tool_name, status, input, output));
        }
        // OpenCode reasoning event
        "reasoning" => {
            if let Some(text) = val
                .pointer("/part/text")
                .or_else(|| val.get("text"))
                .and_then(Value::as_str)
                && !text.trim().is_empty()
            {
                let item_key = val
                    .pointer("/part/id")
                    .or_else(|| val.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("reas_{}", Uuid::new_v4().simple()));
                out.push(ExtractedTurnItem {
                    item_key,
                    kind: "reasoning".to_owned(),
                    status: "completed".to_owned(),
                    payload: json!({ "text": text, "streaming": false }),
                });
            }
        }
        // Claude stream-json assistant message with content[] blocks (thinking + tool_use)
        "assistant" => {
            if let Some(blocks) = val.pointer("/message/content").and_then(Value::as_array) {
                for block in blocks {
                    match block.get("type").and_then(Value::as_str).unwrap_or("") {
                        "thinking" => {
                            if let Some(t) = block
                                .get("thinking")
                                .or_else(|| block.get("text"))
                                .and_then(Value::as_str)
                                && !t.trim().is_empty()
                            {
                                out.push(ExtractedTurnItem {
                                    item_key: format!("think_{}", Uuid::new_v4().simple()),
                                    kind: "reasoning".to_owned(),
                                    status: "completed".to_owned(),
                                    payload: json!({ "text": t, "streaming": false }),
                                });
                            }
                        }
                        "tool_use" => {
                            let tool_name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool");
                            let item_key = block
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("tu_{}", Uuid::new_v4().simple()));
                            let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                            out.push(classify_tool_item(
                                item_key,
                                tool_name,
                                "in_progress",
                                input,
                                None,
                            ));
                        }
                        _ => {}
                    }
                }
            }
        }
        // Claude stream-json tool_result blocks inside user event
        "user" => {
            if let Some(blocks) = val.pointer("/message/content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result")
                        && let Some(tool_use_id) =
                            block.get("tool_use_id").and_then(Value::as_str)
                    {
                        let is_err = block
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let content = block.get("content").cloned().unwrap_or(Value::Null);
                        out.push(ExtractedTurnItem {
                            item_key: tool_use_id.to_owned(),
                            kind: "tool_result_patch".to_owned(),
                            status: if is_err { "failed" } else { "completed" }.to_owned(),
                            payload: json!({ "output": content }),
                        });
                    }
                }
            }
        }
        // Codex exec --json item.started / item.completed
        "item.started" | "item.completed" => {
            let Some(item) = val.get("item") else {
                return out;
            };
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            let status = if ev_type == "item.started" {
                "in_progress"
            } else if item.get("status").and_then(Value::as_str) == Some("failed") {
                "failed"
            } else {
                "completed"
            };
            let item_key = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("cdx_{}", Uuid::new_v4().simple()));
            match item_type {
                "reasoning" => {
                    if let Some(text) = item.get("text").and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        out.push(ExtractedTurnItem {
                            item_key,
                            kind: "reasoning".to_owned(),
                            status: status.to_owned(),
                            payload: json!({ "text": text, "streaming": status == "in_progress" }),
                        });
                    }
                }
                "command_execution" => {
                    let command = item
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let output = item
                        .get("aggregated_output")
                        .or_else(|| item.get("output"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let exit_code = item.get("exit_code").and_then(Value::as_i64);
                    let mut payload = json!({ "input": command });
                    if let Some(o) = output {
                        payload["output"] = Value::String(o);
                    }
                    if let Some(c) = exit_code {
                        payload["exitCode"] = json!(c);
                    }
                    out.push(ExtractedTurnItem {
                        item_key,
                        kind: "command_execution".to_owned(),
                        status: status.to_owned(),
                        payload,
                    });
                }
                "file_change" => {
                    let file_name = item
                        .pointer("/changes/0/path")
                        .or_else(|| item.get("path"))
                        .and_then(Value::as_str)
                        .unwrap_or("file")
                        .to_owned();
                    out.push(ExtractedTurnItem {
                        item_key,
                        kind: "file_change".to_owned(),
                        status: status.to_owned(),
                        payload: json!({ "fileName": file_name }),
                    });
                }
                "mcp_tool_call" | "function_call" => {
                    let tool_name = item
                        .get("tool")
                        .or_else(|| item.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("tool");
                    let input = item
                        .get("arguments")
                        .or_else(|| item.get("input"))
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    let output = item.get("result").or_else(|| item.get("output")).cloned();
                    out.push(classify_tool_item(item_key, tool_name, status, input, output));
                }
                _ => {}
            }
        }
        _ => {}
    }

    out
}

fn extract_native_session_id(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val = serde_json::from_str::<Value>(trimmed).ok()?;
    for ptr in [
        "/session_id",
        "/sessionID",
        "/sessionId",
        "/thread_id",
        "/conversation_id",
        "/part/sessionID",
    ] {
        if let Some(s) = val.pointer(ptr).and_then(Value::as_str)
            && !s.trim().is_empty()
        {
            return Some(s.trim().to_owned());
        }
    }
    None
}

async fn save_native_session_id(store: &Store, thread_id: &str, provider: &str, session_id: &str) {
    let tid = thread_id.to_owned();
    let prov = provider.to_owned();
    let sid = session_id.to_owned();
    let _ = store
        .write(move |conn| {
            let existing: String = conn
                .query_row(
                    "SELECT metadata_json FROM threads WHERE thread_id = ?1",
                    rusqlite::params![tid],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            let mut meta: Value = serde_json::from_str(&existing).unwrap_or_else(|_| json!({}));
            if let Some(obj) = meta.as_object_mut() {
                let sessions = obj
                    .entry("nativeSessions".to_owned())
                    .or_insert_with(|| json!({}));
                if let Some(s_obj) = sessions.as_object_mut() {
                    s_obj.insert(prov, Value::String(sid));
                }
            }
            let _ = conn.execute(
                "UPDATE threads SET metadata_json = ?2 WHERE thread_id = ?1",
                rusqlite::params![tid, meta.to_string()],
            );
            Ok(())
        })
        .await;
}

fn classify_tool_item(
    item_key: String,
    tool_name: &str,
    status: &str,
    input: Value,
    output: Option<Value>,
) -> ExtractedTurnItem {
    let lower = tool_name.to_ascii_lowercase();
    if matches!(lower.as_str(), "bash" | "shell" | "run_command" | "terminal") {
        let cmd = input
            .get("command")
            .or_else(|| input.get("cmd"))
            .or_else(|| input.get("CommandLine"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let desc = input
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let mut payload = json!({ "input": cmd });
        if let Some(d) = desc {
            payload["description"] = Value::String(d);
        }
        if let Some(o) = output {
            let text = o
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| o.to_string());
            payload["output"] = Value::String(text);
        }
        return ExtractedTurnItem {
            item_key,
            kind: "command_execution".to_owned(),
            status: status.to_owned(),
            payload,
        };
    }
    if matches!(lower.as_str(), "edit" | "write" | "edit_file" | "write_file")
        && let Some(path) = input
            .get("file_path")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("filePath"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    {
        let old_str = input
            .get("old_string")
            .or_else(|| input.get("oldString"))
            .or_else(|| input.get("Target"))
            .and_then(Value::as_str);
        let new_str = input
            .get("new_string")
            .or_else(|| input.get("newString"))
            .or_else(|| input.get("Replacement"))
            .or_else(|| input.get("content"))
            .or_else(|| input.get("Content"))
            .and_then(Value::as_str);
        let mut payload = json!({
            "fileName": path,
            "operation": if lower.contains("write") { "create" } else { "update" },
        });
        if let Some(o) = old_str {
            payload["oldStr"] = Value::String(o.to_owned());
            payload["deletions"] = json!(o.lines().count() as u64);
        }
        if let Some(n) = new_str {
            payload["newStr"] = Value::String(n.to_owned());
            payload["additions"] = json!(n.lines().count() as u64);
        }
        return ExtractedTurnItem {
            item_key,
            kind: "file_change".to_owned(),
            status: status.to_owned(),
            payload,
        };
    }
    if matches!(lower.as_str(), "todowrite" | "todo_write" | "update_plan" | "update_steps") {
        let raw_items = input
            .get("todos")
            .or_else(|| input.get("steps"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let steps: Vec<Value> = raw_items
            .into_iter()
            .filter_map(|s| {
                let text = s
                    .get("content")
                    .or_else(|| s.get("step"))
                    .or_else(|| s.get("title"))
                    .and_then(Value::as_str)?
                    .trim();
                if text.is_empty() {
                    return None;
                }
                let raw_st = s.get("status").and_then(Value::as_str).unwrap_or("pending");
                let st = match raw_st {
                    "in_progress" | "inProgress" => "inProgress",
                    "completed" | "done" => "completed",
                    _ => "pending",
                };
                Some(json!({ "step": text, "status": st }))
            })
            .collect();
        if !steps.is_empty() {
            return ExtractedTurnItem {
                item_key: item_key.clone(),
                kind: "todo_list".to_owned(),
                status: status.to_owned(),
                payload: json!({
                    "planId": format!("plan_{item_key}"),
                    "steps": steps,
                }),
            };
        }
    }
    if matches!(lower.as_str(), "exitplanmode" | "exit_plan_mode" | "proposed_plan")
        && let Some(md) = input
            .get("plan")
            .or_else(|| input.get("markdown"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    {
        return ExtractedTurnItem {
            item_key: item_key.clone(),
            kind: "proposed_plan".to_owned(),
            status: status.to_owned(),
            payload: json!({
                "planId": format!("plan_{item_key}"),
                "markdown": md,
                "streaming": status == "in_progress",
            }),
        };
    }
    if matches!(lower.as_str(), "websearch" | "web_search" | "search_web") {
        let query = input
            .get("query")
            .or_else(|| input.get("pattern"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        return ExtractedTurnItem {
            item_key,
            kind: "web_search".to_owned(),
            status: status.to_owned(),
            payload: json!({ "patterns": if query.is_empty() { vec![] } else { vec![query] } }),
        };
    }
    if matches!(lower.as_str(), "grep" | "glob" | "find" | "search") {
        let pattern = input
            .get("pattern")
            .or_else(|| input.get("query"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        return ExtractedTurnItem {
            item_key,
            kind: "file_search".to_owned(),
            status: status.to_owned(),
            payload: json!({ "pattern": pattern }),
        };
    }
    let canonical_tool_name = if lower == "html_render"
        || lower.ends_with("_html_render")
        || lower.ends_with("__html_render")
    {
        "mcp__t3-code__html_render"
    } else {
        tool_name
    };
    let mut payload = json!({
        "toolName": canonical_tool_name,
        "input": input,
    });
    if let Some(o) = output {
        let normalized_out = if let Some(s) = o.as_str()
            && s.trim_start().starts_with('{')
            && let Ok(parsed) = serde_json::from_str::<Value>(s)
        {
            parsed
        } else {
            o
        };
        payload["output"] = normalized_out;
    }
    ExtractedTurnItem {
        item_key,
        kind: "dynamic_tool".to_owned(),
        status: status.to_owned(),
        payload,
    }
}

async fn persist_turn_item(
    store: &Store,
    thread_id: &str,
    turn_id: &str,
    item: ExtractedTurnItem,
) {
    let tid = thread_id.to_owned();
    let trn = turn_id.to_owned();
    let now = now_ms();
    let _ = store
        .write(move |conn| {
            let next_seq: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM thread_events WHERE thread_id = ?1",
                    rusqlite::params![tid],
                    |r| r.get(0),
                )
                .unwrap_or(1);
            let ev_id = format!("evt_ti_{}", Uuid::new_v4().simple());
            let payload = json!({
                "turnId": trn,
                "itemKey": item.item_key,
                "kind": item.kind,
                "status": item.status,
                "payload": item.payload,
                "atMs": now,
            })
            .to_string();
            let _ = conn.execute(
                "INSERT OR IGNORE INTO thread_events
                    (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                 VALUES (?1, ?2, ?3, 'turn.item', '', ?4, ?5)",
                rusqlite::params![ev_id, tid, next_seq, payload, now],
            );
            Ok(())
        })
        .await;
}

#[derive(Debug, Default, Clone)]
struct TurnUsageAccumulator {
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    reasoning_tokens: i64,
    cost_usd: Option<f64>,
}

fn extract_usage_from_line(line: &str, acc: &mut TurnUsageAccumulator) {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return;
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return;
    };
    if let Some(cost) = val
        .get("total_cost_usd")
        .or_else(|| val.get("cost_usd"))
        .or_else(|| val.get("cost"))
        .and_then(Value::as_f64)
        && cost >= 0.0
    {
        acc.cost_usd = Some(cost);
    }
    let usage = val
        .get("usage")
        .or_else(|| val.get("message").and_then(|m| m.get("usage")))
        .or_else(|| val.get("result").and_then(|r| r.get("usage")))
        .or_else(|| val.get("tokens"));
    let Some(u) = usage else {
        return;
    };
    let read_i64 = |keys: &[&str]| -> i64 {
        keys.iter()
            .find_map(|k| u.get(*k).and_then(Value::as_i64))
            .unwrap_or(0)
            .max(0)
    };
    let inp = read_i64(&["input_tokens", "prompt_tokens", "input"]);
    let out = read_i64(&["output_tokens", "completion_tokens", "output"]);
    let cache_r = read_i64(&["cache_read_input_tokens", "cache_read_tokens", "cached_tokens"]);
    let cache_w = read_i64(&["cache_creation_input_tokens", "cache_write_tokens"]);
    let reas = read_i64(&["reasoning_tokens", "thinking_tokens"]);
    if inp > acc.input_tokens {
        acc.input_tokens = inp;
    }
    if out > acc.output_tokens {
        acc.output_tokens = out;
    }
    if cache_r > acc.cache_read_tokens {
        acc.cache_read_tokens = cache_r;
    }
    if cache_w > acc.cache_write_tokens {
        acc.cache_write_tokens = cache_w;
    }
    if reas > acc.reasoning_tokens {
        acc.reasoning_tokens = reas;
    }
}

fn estimate_turn_cost_usd(
    model: &str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
) -> f64 {
    let lower = model.to_ascii_lowercase();
    let (in_per_m, out_per_m) = if lower.contains("opus") {
        (15.0_f64, 75.0_f64)
    } else if lower.contains("haiku") || lower.contains("flash") || lower.contains("mini") {
        (0.8_f64, 4.0_f64)
    } else if lower.contains("deepseek") {
        (0.55_f64, 2.19_f64)
    } else {
        (3.0_f64, 15.0_f64)
    };
    let inp_cost = (input_tokens as f64 / 1_000_000.0) * in_per_m;
    let out_cost = (output_tokens as f64 / 1_000_000.0) * out_per_m;
    let cache_r_cost = (cache_read_tokens as f64 / 1_000_000.0) * (in_per_m * 0.1);
    let cache_w_cost = (cache_write_tokens as f64 / 1_000_000.0) * (in_per_m * 1.25);
    inp_cost + out_cost + cache_r_cost + cache_w_cost
}

#[allow(clippy::too_many_arguments)]
async fn finalize_durable_turn(
    store: &Store,
    kernel: &Kernel,
    hub: &Hub,
    thread_id: &str,
    turn_id: &str,
    turn_status: &str,
    durable_status: RunStatus,
    final_text: &str,
    usage_ctx: Option<(&str, &str, &str, &TurnUsageAccumulator)>,
) {
    let tid = thread_id.to_owned();
    let trn = turn_id.to_owned();
    let st = turn_status.to_owned();
    let out = final_text.to_owned();
    let now = now_ms();

    let usage_record = usage_ctx.and_then(|(provider, model, prompt, acc)| {
        let mut inp = acc.input_tokens;
        let mut out_tok = acc.output_tokens;
        if inp == 0 && !prompt.trim().is_empty() {
            inp = ((prompt.len() as i64) / 4).max(1);
        }
        if out_tok == 0 && !final_text.trim().is_empty() {
            out_tok = ((final_text.len() as i64) / 4).max(1);
        }
        if inp == 0 && out_tok == 0 {
            return None;
        }
        let cost = acc.cost_usd.unwrap_or_else(|| {
            estimate_turn_cost_usd(model, inp, out_tok, acc.cache_read_tokens, acc.cache_write_tokens)
        });
        Some((
            format!("usg_{turn_id}"),
            provider.to_owned(),
            model.to_owned(),
            inp,
            out_tok,
            acc.cache_read_tokens,
            acc.cache_write_tokens,
            acc.reasoning_tokens,
            cost,
        ))
    });

    let updated = store
        .write(move |conn| {
            // Never overwrite an already-terminal turn (prevents spurious "Turn cancelled.").
            let changed = conn.execute(
                "UPDATE turns
                 SET status = ?3, output_text = ?4, updated_at_ms = ?5, completed_at_ms = ?5
                 WHERE turn_id = ?1 AND thread_id = ?2 AND status IN ('running', 'queued')",
                rusqlite::params![trn, tid, st, out, now],
            )?;
            if changed > 0 {
                conn.execute(
                    "UPDATE threads
                     SET status = 'idle', work_state = 'idle', last_run_completed_ms = ?2, updated_at_ms = ?2
                     WHERE thread_id = ?1",
                    rusqlite::params![tid, now],
                )?;
                if let Some((
                    usg_id,
                    provider,
                    model,
                    inp,
                    out_tok,
                    cache_r,
                    cache_w,
                    reas,
                    cost,
                )) = usage_record
                {
                    let project_id: Option<String> = conn
                        .query_row(
                            "SELECT project_id FROM threads WHERE thread_id = ?1",
                            rusqlite::params![tid],
                            |r| r.get(0),
                        )
                        .ok()
                        .flatten();
                    let _ = conn.execute(
                        "INSERT OR IGNORE INTO ops_usage_events
                         (id, provider, model, project_id, thread_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, recorded_at_ms)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                        rusqlite::params![
                            usg_id, provider, model, project_id, tid, inp, out_tok, cache_r, cache_w, reas, cost, now
                        ],
                    );
                }
            }
            Ok(changed > 0)
        })
        .await
        .unwrap_or(false);

    if updated {
        let _ = kernel.set_run_status(turn_id, durable_status, turn_status).await;
    }
    publish_live_snapshots(store, hub, thread_id).await;
}

/// Single-pass indexed CTE query prefix for thread shell rows (replaces 7 correlated subqueries
/// per thread row + adds live `running_subagent_count` in one table scan).
const THREAD_SHELL_CTE: &str = "\
    WITH ranked_turns AS ( \
        SELECT thread_id, turn_id, status, created_at_ms, updated_at_ms, completed_at_ms, \
               ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC) AS rn, \
               COUNT(*) OVER (PARTITION BY thread_id) AS turn_cnt \
        FROM turns \
    ), \
    latest_turn AS ( \
        SELECT thread_id, turn_id, status, created_at_ms, updated_at_ms, completed_at_ms, turn_cnt \
        FROM ranked_turns WHERE rn = 1 \
    ), \
    active_turn AS ( \
        SELECT thread_id, turn_id \
        FROM ( \
            SELECT thread_id, turn_id, \
                   ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC) AS rn \
            FROM turns WHERE status IN ('running', 'queued') \
        ) WHERE rn = 1 \
    ), \
    subagent_counts AS ( \
        SELECT t2.parent_thread_id AS parent_id, COUNT(*) AS active_subagents \
        FROM threads t2 \
        JOIN active_turn at2 ON at2.thread_id = t2.thread_id \
        WHERE t2.parent_thread_id != '' AND t2.role = 'subagent' \
        GROUP BY t2.parent_thread_id \
    ) ";

const THREAD_SHELL_SELECT_COLS: &str = "\
    t.thread_id, t.project_id, t.title, t.status, t.work_state, t.runtime_mode, \
    t.interaction_mode, t.provider_id, t.model_id, t.workspace_path, t.branch_name, \
    t.worktree_path, t.pinned, t.settled_at_ms, t.archived_at_ms, t.last_visited_ms, \
    t.created_at_ms, t.updated_at_ms, \
    lt.turn_id, at.turn_id, COALESCE(lt.turn_cnt, 0), lt.status, \
    lt.created_at_ms, lt.updated_at_ms, lt.completed_at_ms, \
    t.parent_thread_id, t.role, t.metadata_json, COALESCE(sc.active_subagents, 0)";

const THREAD_SHELL_JOINS: &str = "\
    LEFT JOIN latest_turn lt ON lt.thread_id = t.thread_id \
    LEFT JOIN active_turn at ON at.thread_id = t.thread_id \
    LEFT JOIN subagent_counts sc ON sc.parent_id = t.thread_id";

fn map_project_shell_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = row.get(0)?;
    let name: String = row.get(1)?;
    let root_path: String = row.get(2)?;
    let default_branch: String = row.get(3)?;
    let created_at_ms: i64 = row.get(4)?;
    let updated_at_ms: i64 = row.get(5)?;
    let metadata_json: String = row.get::<_, Option<String>>(6)?.unwrap_or_default();
    let meta: Value = if metadata_json.trim().is_empty() {
        Value::Null
    } else {
        sonic_rs::from_str(&metadata_json).unwrap_or(Value::Null)
    };
    let is_scratch = id.starts_with("scratch_")
        || meta.get("scratch").and_then(Value::as_bool).unwrap_or(false);
    let title = if is_scratch {
        "No project"
    } else if name.trim().is_empty() {
        id.as_str()
    } else {
        name.as_str()
    };
    let workspace_root = if root_path.trim().is_empty() {
        "."
    } else {
        root_path.as_str()
    };
    let project_icon = if let Some(icon) = meta.get("projectIcon") {
        icon.clone()
    } else if is_scratch {
        json!({ "kind": "lucide", "name": "message-square-dashed", "color": "gray" })
    } else {
        Value::Null
    };
    let mut obj = json!({
        "id": id,
        "projectId": id,
        "title": title,
        "name": title,
        "hasCustomTitle": meta.get("hasCustomTitle").and_then(Value::as_bool).unwrap_or(false),
        "workspaceRoot": workspace_root,
        "rootPath": workspace_root,
        "isScratch": is_scratch,
        "repositoryIdentity": meta.get("repositoryIdentity").cloned().unwrap_or(Value::Null),
        "projectIcon": project_icon,
        "faviconPath": meta.get("faviconPath").cloned().unwrap_or(Value::Null),
        "defaultBranch": if is_scratch || default_branch.trim().is_empty() {
            Value::Null
        } else {
            Value::String(default_branch)
        },
        "defaultModelSelection": meta.get("defaultModelSelection").cloned().unwrap_or(Value::Null),
        "defaultThreadEnvMode": meta.get("defaultThreadEnvMode").cloned().unwrap_or(Value::Null),
        "autoPull": meta.get("autoPull").and_then(Value::as_bool).unwrap_or(false),
        "scripts": meta.get("scripts").and_then(Value::as_array).cloned().map(Value::Array).unwrap_or_else(|| json!([])),
        "pinnedAt": meta.get("pinnedAt").cloned().unwrap_or(Value::Null),
        "archivedAt": meta.get("archivedAt").cloned().unwrap_or(Value::Null),
        "createdAt": ms_to_iso(created_at_ms),
        "updatedAt": ms_to_iso(updated_at_ms),
    });
    if let (Some(map), Some(tf)) = (obj.as_object_mut(), meta.get("trackedFolders"))
        && !tf.is_null()
    {
        map.insert("trackedFolders".to_owned(), tf.clone());
    }
    Ok(obj)
}

/// Publishes complete, schema-exact `OrchestrationV2ThreadStreamItem` and
/// `OrchestrationV2ShellStreamItem` snapshots directly from SQLite onto `Hub`.
pub async fn publish_live_snapshots(store: &Store, hub: &Hub, thread_id: &str) {
    if let Ok(proj) = build_canonical_thread_projection(store, thread_id).await {
        let ev = json!({
            "kind": "snapshot",
            "snapshotSequence": next_snapshot_seq(),
            "projection": proj,
        });
        let topic = StreamTopic::OrchestrationThread {
            thread_id: thread_id.to_owned(),
        };
        let _ = hub.publish_topic(&topic, "snapshot", &ev);
    }
    if let Ok(shell) = build_canonical_shell_snapshot(store, hub.epoch()).await {
        let _ = hub.publish_topic(&StreamTopic::OrchestrationShell, "snapshot", &shell);
    }
}

/// Builds the canonical `OrchestrationV2ShellStreamItem` (`{ kind: "snapshot", snapshot: { ... } }`)
/// directly from SQLite with every required T3 field populated in Rust (zero JS Band-Aid needed).
pub async fn build_canonical_shell_snapshot(store: &Store, epoch: &str) -> Result<Value, DomainError> {
    let (projects, threads) = store
        .read(|conn| {
            let mut p_stmt = conn.prepare(
                "SELECT project_id, name, root_path, default_branch, created_at_ms, updated_at_ms, metadata_json
                 FROM projects
                 ORDER BY updated_at_ms DESC",
            )?;
            let projects: Vec<Value> = p_stmt
                .query_map([], map_project_shell_row)?
                .collect::<Result<Vec<_>, _>>()?;

            let sql = format!(
                "{THREAD_SHELL_CTE}
                 SELECT {THREAD_SHELL_SELECT_COLS}
                 FROM threads t
                 {THREAD_SHELL_JOINS}
                 WHERE t.archived = 0
                 ORDER BY t.pinned DESC, t.updated_at_ms DESC"
            );
            let mut t_stmt = conn.prepare(&sql)?;
            let threads: Vec<Value> = t_stmt
                .query_map([], row_to_thread_shell_json)?
                .collect::<Result<Vec<_>, _>>()?;

            Ok((projects, threads))
        })
        .await
        .map_err(|e| DomainError::Internal(format!("query canonical shell snapshot: {e}")))?;

    Ok(json!({
        "kind": "snapshot",
        "snapshot": {
            "schemaVersion": 1,
            "snapshotSequence": next_snapshot_seq(),
            "eventLogId": epoch,
            "projects": projects,
            "threads": threads,
            "archivedThreads": [],
            "updatedAt": falq_wire::now_iso_utc(),
        }
    }))
}

/// Builds the canonical `OrchestrationV2ArchivedShellSnapshot`
/// (`{ schemaVersion, snapshotSequence, projects, threads }`).
pub async fn build_canonical_archived_shell_snapshot(
    store: &Store,
    limit: usize,
) -> Result<Value, DomainError> {
    let lim = limit.clamp(1, 500) as i64;
    let (projects, threads) = store
        .read(move |conn| {
            let mut p_stmt = conn.prepare(
                "SELECT project_id, name, root_path, default_branch, created_at_ms, updated_at_ms, metadata_json
                 FROM projects
                 ORDER BY updated_at_ms DESC",
            )?;
            let projects: Vec<Value> = p_stmt
                .query_map([], map_project_shell_row)?
                .collect::<Result<Vec<_>, _>>()?;

            let sql = format!(
                "{THREAD_SHELL_CTE}
                 SELECT {THREAD_SHELL_SELECT_COLS}
                 FROM threads t
                 {THREAD_SHELL_JOINS}
                 WHERE t.archived = 1
                 ORDER BY t.archived_at_ms DESC
                 LIMIT ?1"
            );
            let mut t_stmt = conn.prepare(&sql)?;
            let threads: Vec<Value> = t_stmt
                .query_map(rusqlite::params![lim], row_to_thread_shell_json)?
                .collect::<Result<Vec<_>, _>>()?;

            Ok((projects, threads))
        })
        .await
        .map_err(|e| DomainError::Internal(format!("query archived shell snapshot: {e}")))?;

    Ok(json!({
        "schemaVersion": 1,
        "snapshotSequence": next_snapshot_seq(),
        "projects": projects,
        "threads": threads,
    }))
}

/// Builds the canonical `OrchestrationV2ThreadFamily` (`{ snapshotSequence, threads }`)
/// containing the root thread and all active descendants sharing its lineage root.
pub async fn build_canonical_thread_family(
    store: &Store,
    thread_id: &str,
) -> Result<Value, DomainError> {
    let tid = thread_id.trim().to_owned();
    if tid.is_empty() {
        return Ok(json!({
            "snapshotSequence": next_snapshot_seq(),
            "threads": [],
        }));
    }
    let threads = store
        .read(move |conn| {
            let exists: Option<String> = conn
                .query_row(
                    "SELECT parent_thread_id FROM threads WHERE thread_id = ?1",
                    rusqlite::params![tid],
                    |r| r.get(0),
                )
                .ok();
            let Some(mut parent) = exists else {
                return Ok(Vec::new());
            };
            let mut root = tid.clone();
            let mut visited = std::collections::HashSet::new();
            visited.insert(root.clone());
            while !parent.trim().is_empty() && visited.insert(parent.clone()) {
                let next_parent: Option<String> = conn
                    .query_row(
                        "SELECT parent_thread_id FROM threads WHERE thread_id = ?1",
                        rusqlite::params![parent],
                        |r| r.get(0),
                    )
                    .ok();
                root = parent;
                parent = next_parent.unwrap_or_default();
            }

            let sql = format!(
                "WITH RECURSIVE family(id) AS (
                     SELECT ?1
                     UNION
                     SELECT t.thread_id
                     FROM threads t
                     JOIN family f ON t.parent_thread_id = f.id
                     WHERE t.archived = 0
                 ),
                 ranked_turns AS (
                     SELECT thread_id, turn_id, status, created_at_ms, updated_at_ms, completed_at_ms,
                            ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC) AS rn,
                            COUNT(*) OVER (PARTITION BY thread_id) AS turn_cnt
                     FROM turns
                 ),
                 latest_turn AS (
                     SELECT thread_id, turn_id, status, created_at_ms, updated_at_ms, completed_at_ms, turn_cnt
                     FROM ranked_turns WHERE rn = 1
                 ),
                 active_turn AS (
                     SELECT thread_id, turn_id
                     FROM (
                         SELECT thread_id, turn_id,
                                ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC) AS rn
                         FROM turns WHERE status IN ('running', 'queued')
                     ) WHERE rn = 1
                 ),
                 subagent_counts AS (
                     SELECT t2.parent_thread_id AS parent_id, COUNT(*) AS active_subagents
                     FROM threads t2
                     JOIN active_turn at2 ON at2.thread_id = t2.thread_id
                     WHERE t2.parent_thread_id != '' AND t2.role = 'subagent'
                     GROUP BY t2.parent_thread_id
                 )
                 SELECT {THREAD_SHELL_SELECT_COLS}
                 FROM threads t
                 JOIN family f ON t.thread_id = f.id
                 {THREAD_SHELL_JOINS}
                 WHERE t.archived = 0
                 ORDER BY t.created_at_ms ASC"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(rusqlite::params![root], row_to_thread_shell_json)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("query canonical thread family: {e}")))?;

    Ok(json!({
        "snapshotSequence": next_snapshot_seq(),
        "threads": threads,
    }))
}

fn row_to_thread_shell_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = row.get(0)?;
    let project_id: String = row.get(1)?;
    let title: String = row.get(2)?;
    let _status_raw: String = row.get(3)?;
    let work_state_raw: String = row.get(4)?;
    let runtime_mode: String = row.get(5)?;
    let interaction_mode: String = row.get(6)?;
    let provider_id: String = row.get(7)?;
    let model_id: String = row.get(8)?;
    let workspace_path: String = row.get(9)?;
    let branch_name: String = row.get(10)?;
    let worktree_path: String = row.get(11)?;
    let pinned: bool = row.get::<_, i64>(12)? != 0;
    let settled_at_ms: i64 = row.get(13)?;
    let archived_at_ms: i64 = row.get(14)?;
    let last_visited_ms: i64 = row.get(15)?;
    let created_at_ms: i64 = row.get(16)?;
    let updated_at_ms: i64 = row.get(17)?;
    let latest_run_id: Option<String> = row.get(18)?;
    let active_run_id: Option<String> = row.get(19)?;
    let turn_count: i64 = row.get(20)?;
    let latest_run_status: Option<String> = row.get(21)?;
    let latest_turn_created_ms: i64 = row.get::<_, Option<i64>>(22)?.unwrap_or(0);
    let latest_turn_updated_ms: i64 = row.get::<_, Option<i64>>(23)?.unwrap_or(0);
    let latest_turn_completed_ms: i64 = row.get::<_, Option<i64>>(24)?.unwrap_or(0);
    let parent_thread_id: String = row.get(25)?;
    let role: String = row.get::<_, Option<String>>(26)?.unwrap_or_default();
    let metadata_json: String = row.get::<_, Option<String>>(27)?.unwrap_or_default();
    let running_subagents: i64 = row.get::<_, Option<i64>>(28)?.unwrap_or(0);
    let meta: Value = if metadata_json.trim().is_empty() {
        Value::Null
    } else {
        sonic_rs::from_str(&metadata_json).unwrap_or(Value::Null)
    };
    let mut provider_history: Vec<String> = meta
        .get("providerInstanceHistory")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let has_active = active_run_id.is_some();
    // T3's `resolveThreadListStatus` maps `runtime.status === "idle"` (when `latestRunId != null`)
    // to `"waiting"`. Emit the actual terminal run status (`"completed"`, `"failed"`, `"cancelled"`,
    // `"interrupted"`, `"rolled_back"`) so finished threads render as Ready/Done, never "Waiting".
    let status = if has_active {
        "running"
    } else if latest_run_id.is_some() {
        match latest_run_status.as_deref().unwrap_or("completed") {
            "failed" | "error" => "failed",
            "cancelled" => "cancelled",
            "interrupted" => "interrupted",
            "rolled_back" => "rolled_back",
            _ => "completed",
        }
    } else {
        "idle"
    };
    let work_state = if has_active {
        "working"
    } else if latest_run_id.is_some() {
        "idle"
    } else {
        work_state_raw.as_str()
    };
    let latest_run_requested_at = if latest_run_id.is_some() {
        opt_ms_to_json(latest_turn_created_ms)
    } else {
        Value::Null
    };
    let latest_run_completed_at = if has_active || latest_run_id.is_none() {
        Value::Null
    } else {
        let ts = if latest_turn_completed_ms > 0 {
            latest_turn_completed_ms
        } else if latest_turn_updated_ms > 0 {
            latest_turn_updated_ms
        } else {
            updated_at_ms
        };
        opt_ms_to_json(ts)
    };
    let provider = if provider_id.is_empty() { "claudeAgent" } else { provider_id.as_str() };
    let model = if model_id.is_empty() { "claude-sonnet-4-6" } else { model_id.as_str() };
    let parent_json = if parent_thread_id.trim().is_empty() {
        Value::Null
    } else {
        Value::String(parent_thread_id.clone())
    };
    let root_id = if parent_thread_id.trim().is_empty() {
        id.as_str()
    } else {
        parent_thread_id.as_str()
    };

    let settled_override = match meta.get("settledOverride").and_then(Value::as_str) {
        Some("settled") => Value::String("settled".to_owned()),
        Some("active") => Value::String("active".to_owned()),
        _ if settled_at_ms > 0 => Value::String("settled".to_owned()),
        _ => Value::Null,
    };
    let pinned_at = if pinned {
        meta.get("pinnedAt")
            .and_then(Value::as_str)
            .map(|s| Value::String(s.to_owned()))
            .unwrap_or_else(|| Value::String(ms_to_iso(updated_at_ms)))
    } else {
        Value::Null
    };
    let tags: Value = meta
        .get("tags")
        .and_then(Value::as_array)
        .cloned()
        .map(Value::Array)
        .unwrap_or_else(|| json!([]));
    let pull_requests: Value = meta
        .get("pullRequests")
        .and_then(Value::as_array)
        .cloned()
        .map(Value::Array)
        .unwrap_or_else(|| json!([]));
    let issues: Value = meta
        .get("issues")
        .and_then(Value::as_array)
        .cloned()
        .map(Value::Array)
        .unwrap_or_else(|| json!([]));
    let last_result_at = meta
        .get("lastResultAt")
        .cloned()
        .filter(|v| !v.is_null())
        .unwrap_or_else(|| latest_run_completed_at.clone());

    let mut val = json!({
        "id": id,
        "threadId": id,
        "projectId": if project_id.is_empty() { "default" } else { project_id.as_str() },
        "title": if title.is_empty() { "New Thread" } else { title.as_str() },
        "createdBy": "user",
        "creationSource": "web",
        "providerInstanceId": provider,
        "modelSelection": {
            "provider": provider,
            "instanceId": provider,
            "providerInstanceId": provider,
            "model": model,
        },
        "runtimeMode": if runtime_mode.is_empty() { "full-access" } else { runtime_mode.as_str() },
        "interactionMode": if interaction_mode.is_empty() { "default" } else { interaction_mode.as_str() },
        "workspacePath": if workspace_path.is_empty() { Value::Null } else { Value::String(workspace_path) },
        "branch": if branch_name.is_empty() { Value::Null } else { Value::String(branch_name) },
        "worktreePath": if worktree_path.is_empty() { Value::Null } else { Value::String(worktree_path) },
        "lineage": {
            "parentThreadId": parent_json,
            "relationshipToParent": if parent_thread_id.is_empty() {
                Value::Null
            } else if role == "subagent" {
                Value::String("subagent".to_owned())
            } else {
                Value::String("fork".to_owned())
            },
            "rootThreadId": root_id,
            "sideChat": role == "side_chat",
        },
        "forkedFrom": Value::Null,
        "activeProviderThreadId": Value::Null,
        "latestRunId": latest_run_id,
        "latestRunRequestedAt": latest_run_requested_at,
        "latestRunStartedAt": latest_run_requested_at,
        "latestRunCompletedAt": latest_run_completed_at,
        "activeRunId": active_run_id,
        "pendingRuntimeRequest": Value::Null,
        "latestVisibleMessage": Value::Null,
        "settledOverride": settled_override,
        "hasActionableProposedPlan": false,
        "pendingBackgroundTasks": [],
        "itemCount": turn_count.saturating_mul(2),
        "visibleItemCount": turn_count.saturating_mul(2),
        "status": status,
        "workState": work_state,
        "hasActiveTurn": has_active,
        "pinned": pinned,
        "createdAt": ms_to_iso(created_at_ms),
        "updatedAt": ms_to_iso(updated_at_ms),
        "archivedAt": opt_ms_to_json(archived_at_ms),
        "settledAt": opt_ms_to_json(settled_at_ms),
        "lastVisitedAt": opt_ms_to_json(last_visited_ms),
        "latestUserMessageAt": if turn_count > 0 { opt_ms_to_json(if latest_turn_created_ms > 0 { latest_turn_created_ms } else { updated_at_ms }) } else { Value::Null },
        "deletedAt": Value::Null,
    });
    if let Some(map) = val.as_object_mut() {
        map.insert("pinnedAt".to_owned(), pinned_at);
        map.insert("pinOrderKey".to_owned(), meta.get("pinOrderKey").cloned().unwrap_or(Value::Null));
        map.insert("activeOrderKey".to_owned(), meta.get("activeOrderKey").cloned().unwrap_or(Value::Null));
        map.insert("activeOrderAt".to_owned(), meta.get("activeOrderAt").cloned().unwrap_or(Value::Null));
        map.insert("snoozedUntil".to_owned(), meta.get("snoozedUntil").cloned().unwrap_or(Value::Null));
        map.insert("snoozedAt".to_owned(), meta.get("snoozedAt").cloned().unwrap_or(Value::Null));
        map.insert("unsettledAt".to_owned(), meta.get("unsettledAt").cloned().unwrap_or(Value::Null));
        map.insert("autoSettleDisabledAt".to_owned(), meta.get("autoSettleDisabledAt").cloned().unwrap_or(Value::Null));
        map.insert("tags".to_owned(), tags);
        map.insert("group".to_owned(), meta.get("group").cloned().unwrap_or(Value::Null));
        map.insert("limitRecovery".to_owned(), meta.get("limitRecovery").cloned().unwrap_or(Value::Null));
        map.insert("lastResultAt".to_owned(), last_result_at);
        map.insert("linkedPullRequest".to_owned(), meta.get("linkedPullRequest").cloned().unwrap_or(Value::Null));
        map.insert("branchPullRequest".to_owned(), meta.get("branchPullRequest").cloned().unwrap_or(Value::Null));
        map.insert("pullRequests".to_owned(), pull_requests);
        map.insert("issues".to_owned(), issues);
        map.insert("runningSubagentCount".to_owned(), json!(running_subagents));
        for opt_key in [
            "toolOverrides",
            "opens",
            "titleRenamed",
            "handoff",
            "delegatedFrom",
            "workflowRun",
            "movedFrom",
            "goal",
        ] {
            if let Some(v) = meta.get(opt_key)
                && !v.is_null()
            {
                map.insert(opt_key.to_owned(), v.clone());
            }
        }
        if let Some(active_p) = map.get("providerInstanceId").and_then(Value::as_str)
            && !active_p.is_empty()
            && !provider_history.iter().any(|p| p == active_p)
        {
            provider_history.push(active_p.to_owned());
        }
        map.insert("providerInstanceHistory".to_owned(), json!(provider_history));
    }
    Ok(val)
}

/// Builds the complete `OrchestrationV2ThreadProjection` directly from SQLite with all 17
/// required fields (`thread`, `runs`, `messages`, `visibleTurnItems`, `providerSessions`, etc.).
pub async fn build_canonical_thread_projection(
    store: &Store,
    thread_id: &str,
) -> Result<Value, DomainError> {
    let tid = thread_id.to_owned();
    let tid_err = tid.clone();
    let env_id = store.environment_id().to_owned();
    store
        .read(move |conn| {
            let sql = format!(
                "{THREAD_SHELL_CTE}
                 SELECT {THREAD_SHELL_SELECT_COLS}
                 FROM threads t
                 {THREAD_SHELL_JOINS}
                 WHERE t.thread_id = ?1"
            );
            let mut thread_json = conn.query_row(
                &sql,
                rusqlite::params![tid],
                row_to_thread_shell_json,
            )?;
            if let Some(obj) = thread_json.as_object_mut() {
                obj.insert("environmentId".to_owned(), Value::String(env_id));
            }

            let provider = thread_json["providerInstanceId"]
                .as_str()
                .unwrap_or("claudeAgent")
                .to_owned();
            let model_selection = thread_json["modelSelection"].clone();
            let runtime_mode = thread_json["runtimeMode"]
                .as_str()
                .unwrap_or("full-access")
                .to_owned();
            let interaction_mode = thread_json["interactionMode"]
                .as_str()
                .unwrap_or("default")
                .to_owned();

            // Map turn_id -> client-supplied messageId so T3's optimistic user bubble
            // reconciles 1:1 with the server message (zero duplicates, zero out-of-order bubbles).
            let mut client_msg_ids = std::collections::HashMap::<String, String>::new();
            if let Ok(mut ev_stmt) = conn.prepare(
                "SELECT payload_json FROM thread_events
                 WHERE thread_id = ?1 AND event_type = 'turn.dispatched'",
            ) && let Ok(ev_rows) = ev_stmt.query_map(rusqlite::params![tid], |row| row.get::<_, String>(0))
            {
                for raw in ev_rows.flatten() {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw)
                        && let (Some(turn_id), Some(msg_id)) = (
                            v.get("turnId").and_then(Value::as_str),
                            v.get("messageId").and_then(Value::as_str),
                        )
                        && !msg_id.trim().is_empty()
                    {
                        client_msg_ids
                            .entry(turn_id.to_owned())
                            .or_insert_with(|| msg_id.to_owned());
                    }
                }
            }

            // Load persisted rich `turn.item` events (tool calls, reasoning, command_execution,
            // file_change, file_search, html_render) grouped by turn_id in exact chronological order,
            // merging `tool_result_patch` completions into their originating tool item by `itemKey`.
            let mut rich_items_by_turn: std::collections::HashMap<String, Vec<Value>> =
                std::collections::HashMap::new();
            if let Ok(mut ti_stmt) = conn.prepare(
                "SELECT payload_json, created_at_ms FROM thread_events
                 WHERE thread_id = ?1 AND event_type = 'turn.item'
                 ORDER BY seq ASC",
            ) && let Ok(ti_rows) = ti_stmt.query_map(rusqlite::params![tid], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            }) {
                for (raw, at_ms) in ti_rows.flatten() {
                    let Ok(ev) = serde_json::from_str::<Value>(&raw) else {
                        continue;
                    };
                    let Some(turn_id_ev) = ev.get("turnId").and_then(Value::as_str) else {
                        continue;
                    };
                    let item_key = ev
                        .get("itemKey")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
                    let status = ev.get("status").and_then(Value::as_str).unwrap_or("completed");
                    let payload = ev.get("payload").cloned().unwrap_or_else(|| json!({}));
                    let list = rich_items_by_turn
                        .entry(turn_id_ev.to_owned())
                        .or_default();

                    if kind == "tool_result_patch" && !item_key.is_empty() {
                        if let Some(existing) = list
                            .iter_mut()
                            .find(|x| x.get("itemKey").and_then(Value::as_str) == Some(&item_key))
                        {
                            existing["status"] = Value::String(status.to_owned());
                            existing["completedAtMs"] = json!(at_ms);
                            if let Some(out_val) = payload.get("output")
                                && let Some(p_obj) = existing.get_mut("payload").and_then(Value::as_object_mut)
                            {
                                p_obj.insert("output".to_owned(), out_val.clone());
                            }
                        }
                        continue;
                    }

                    if !item_key.is_empty()
                        && let Some(existing) = list
                            .iter_mut()
                            .find(|x| x.get("itemKey").and_then(Value::as_str) == Some(&item_key))
                    {
                        existing["status"] = Value::String(status.to_owned());
                        existing["completedAtMs"] = json!(at_ms);
                        existing["payload"] = payload;
                        continue;
                    }

                    list.push(json!({
                        "itemKey": item_key,
                        "kind": kind,
                        "status": status,
                        "payload": payload,
                        "startedAtMs": at_ms,
                        "completedAtMs": if status == "in_progress" { Value::Null } else { json!(at_ms) },
                    }));
                }
            }

            let mut stmt = conn.prepare(
                "SELECT turn_id, ordinal, status, prompt_text, output_text, created_at_ms, updated_at_ms, completed_at_ms
                 FROM turns
                 WHERE thread_id = ?1
                 ORDER BY ordinal ASC",
            )?;
            let mut runs = Vec::new();
            let mut messages = Vec::new();
            let mut visible_turn_items = Vec::new();
            let mut turn_items = Vec::new();

            let rows = stmt.query_map(rusqlite::params![tid], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                ))
            })?;

            let mut pos: usize = 0;
            for r in rows {
                let (turn_id, ordinal, raw_status, prompt_text, output_text, created_ms, updated_ms, completed_ms) = r?;
                let run_status = match raw_status.as_str() {
                    "running" | "working" => "running",
                    "queued" => "queued",
                    "failed" | "error" => "failed",
                    "cancelled" | "interrupted" => "interrupted",
                    _ => "completed",
                };
                let is_running = run_status == "running" || run_status == "queued";
                let created_iso = ms_to_iso(created_ms);
                let updated_iso = ms_to_iso(updated_ms);
                let completed_val = if completed_ms > 0 {
                    Value::String(ms_to_iso(completed_ms))
                } else if !is_running {
                    Value::String(updated_iso.clone())
                } else {
                    Value::Null
                };

                runs.push(json!({
                    "id": turn_id,
                    "threadId": tid,
                    "status": run_status,
                    "createdBy": "user",
                    "creationSource": "web",
                    "inputIntent": "send",
                    "providerInstanceId": provider,
                    "modelSelection": model_selection,
                    "runtimeMode": runtime_mode,
                    "interactionMode": interaction_mode,
                    "requestedAt": created_iso,
                    "startedAt": created_iso,
                    "completedAt": completed_val,
                    "createdAt": created_iso,
                    "updatedAt": updated_iso,
                }));

                if !prompt_text.is_empty() {
                    let msg_id = client_msg_ids
                        .get(&turn_id)
                        .cloned()
                        .unwrap_or_else(|| format!("msg_u_{turn_id}"));
                    let item_id = format!("item_{msg_id}");
                    messages.push(json!({
                        "id": msg_id,
                        "threadId": tid,
                        "runId": turn_id,
                        "nodeId": Value::Null,
                        "createdBy": "user",
                        "creationSource": "web",
                        "role": "user",
                        "text": prompt_text,
                        "attachments": [],
                        "streaming": false,
                        "createdAt": created_iso,
                        "updatedAt": created_iso,
                    }));
                    let item = json!({
                        "id": item_id,
                        "threadId": tid,
                        "runId": turn_id,
                        "attemptId": Value::Null,
                        "nodeId": Value::Null,
                        "providerThreadId": Value::Null,
                        "providerTurnId": Value::Null,
                        "providerItemId": Value::Null,
                        "ordinal": ordinal * 2 - 1,
                        "status": "completed",
                        "startedAt": created_iso,
                        "updatedAt": created_iso,
                        "completedAt": created_iso,
                        "createdBy": "user",
                        "creationSource": "web",
                        "type": "user_message",
                        "messageId": msg_id,
                        "inputIntent": "send",
                        "text": prompt_text,
                        "attachments": [],
                    });
                    visible_turn_items.push(json!({
                        "position": pos,
                        "visibility": "local",
                        "sourceThreadId": tid,
                        "sourceItemId": item_id,
                        "item": item,
                    }));
                    turn_items.push(item);
                    pos += 1;
                }

                // Emit all persisted rich tool_call / reasoning / command_execution / file_change /
                // file_search / html_render items for this turn right between user & assistant bubbles.
                if let Some(rich_list) = rich_items_by_turn.remove(&turn_id) {
                    for (idx, r_item) in rich_list.into_iter().enumerate() {
                        let kind = r_item.get("kind").and_then(Value::as_str).unwrap_or("dynamic_tool");
                        let raw_st = r_item.get("status").and_then(Value::as_str).unwrap_or("completed");
                        let item_st = if !is_running && raw_st == "in_progress" {
                            "completed"
                        } else {
                            raw_st
                        };
                        let started_ms_i = r_item.get("startedAtMs").and_then(Value::as_i64).unwrap_or(created_ms);
                        let completed_ms_i = r_item.get("completedAtMs").and_then(Value::as_i64);
                        let started_iso_i = ms_to_iso(started_ms_i);
                        let completed_val_i = if item_st == "in_progress" {
                            Value::Null
                        } else {
                            Value::String(ms_to_iso(completed_ms_i.unwrap_or(updated_ms)))
                        };
                        let r_item_id = format!("item_r_{turn_id}_{idx}");
                        let mut item_obj = json!({
                            "id": r_item_id,
                            "threadId": tid,
                            "runId": turn_id,
                            "attemptId": Value::Null,
                            "nodeId": Value::Null,
                            "providerThreadId": Value::Null,
                            "providerTurnId": Value::Null,
                            "providerItemId": r_item.get("itemKey").cloned().unwrap_or(Value::Null),
                            "ordinal": ordinal * 100 + (idx as i64) + 1,
                            "status": item_st,
                            "startedAt": started_iso_i,
                            "updatedAt": if item_st == "in_progress" { started_iso_i.clone() } else { ms_to_iso(completed_ms_i.unwrap_or(updated_ms)) },
                            "completedAt": completed_val_i,
                            "type": kind,
                        });
                        if let (Some(dst), Some(src)) = (
                            item_obj.as_object_mut(),
                            r_item.get("payload").and_then(Value::as_object),
                        ) {
                            for (k, v) in src {
                                dst.insert(k.clone(), v.clone());
                            }
                        }
                        visible_turn_items.push(json!({
                            "position": pos,
                            "visibility": "local",
                            "sourceThreadId": tid,
                            "sourceItemId": r_item_id,
                            "item": item_obj,
                        }));
                        turn_items.push(item_obj);
                        pos += 1;
                    }
                }

                if !output_text.is_empty() || is_running {
                    let msg_id = format!("msg_a_{turn_id}");
                    let item_id = format!("item_{msg_id}");
                    messages.push(json!({
                        "id": msg_id,
                        "threadId": tid,
                        "runId": turn_id,
                        "nodeId": Value::Null,
                        "createdBy": "agent",
                        "creationSource": "web",
                        "role": "assistant",
                        "text": output_text,
                        "attachments": [],
                        "streaming": is_running,
                        "createdAt": created_iso,
                        "updatedAt": updated_iso,
                    }));
                    let item = json!({
                        "id": item_id,
                        "threadId": tid,
                        "runId": turn_id,
                        "attemptId": Value::Null,
                        "nodeId": Value::Null,
                        "providerThreadId": Value::Null,
                        "providerTurnId": Value::Null,
                        "providerItemId": Value::Null,
                        "ordinal": ordinal * 2,
                        "status": if is_running { "in_progress" } else { "completed" },
                        "startedAt": created_iso,
                        "updatedAt": updated_iso,
                        "completedAt": if is_running { Value::Null } else { Value::String(updated_iso.clone()) },
                        "type": "assistant_message",
                        "messageId": msg_id,
                        "text": output_text,
                        "attachments": [],
                        "streaming": is_running,
                    });
                    visible_turn_items.push(json!({
                        "position": pos,
                        "visibility": "local",
                        "sourceThreadId": tid,
                        "sourceItemId": item_id,
                        "item": item,
                    }));
                    turn_items.push(item);
                    pos += 1;
                }
            }

            let now_iso = falq_wire::now_iso_utc();
            let driver_kind = match provider.as_str() {
                "codex" | "openai" => "codex",
                "opencode" => "opencode",
                "pi" => "pi",
                "muse" => "muse",
                "cursor" => "cursor",
                "copilot" => "copilot",
                "antigravity" => "antigravity",
                "acp" => "acp",
                _ => "claudeAgent",
            };
            let session_id = format!("psess_{tid}");
            let provider_thread_id = format!("pthr_{tid}");
            let session_cwd = thread_json
                .get("worktreePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(".")
                .to_owned();
            let active_model = model_selection
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            let any_running = runs
                .iter()
                .any(|r| matches!(r.get("status").and_then(Value::as_str), Some("running" | "queued")));
            let first_ordinal = runs.first().map(|_| 1_i64);
            let last_ordinal = if runs.is_empty() {
                None
            } else {
                Some(runs.len() as i64)
            };

            if let Some(obj) = thread_json.as_object_mut() {
                obj.insert(
                    "activeProviderSessionId".to_owned(),
                    Value::String(session_id.clone()),
                );
                obj.insert(
                    "activeProviderThreadId".to_owned(),
                    Value::String(provider_thread_id.clone()),
                );
            }

            let provider_session = json!({
                "id": session_id,
                "driver": driver_kind,
                "providerInstanceId": provider,
                "status": if any_running { "running" } else { "ready" },
                "cwd": session_cwd,
                "model": active_model,
                "capabilities": {
                    "sessions": {
                        "supportsMultipleProviderThreadsPerSession": true,
                        "supportsModelSwitchInSession": true,
                        "supportsProviderSwitchingViaHandoff": true,
                        "supportsRuntimeModeSwitchInSession": true,
                        "pendingRequestsSurviveRestart": true,
                    },
                    "threads": {
                        "canCreateEmptyThread": true,
                        "canReadThreadSnapshot": true,
                        "canRollbackThread": true,
                        "canForkThread": true,
                        "canForkFromTurn": true,
                        "canForkWhileSourceRunning": true,
                        "canForkFromSubagentThread": true,
                        "exposesNativeThreadId": false,
                    },
                    "turns": {
                        "supportsNativeGoals": false,
                        "exposesNativeTurnId": false,
                        "emitsTurnStarted": true,
                        "emitsTurnCompleted": true,
                        "supportsInterrupt": true,
                        "supportsNativeResume": true,
                        "supportsActiveSteering": true,
                        "supportsSteeringByInterruptRestart": true,
                        "supportsQueuedMessages": true,
                        "terminalStatusQuality": "strong",
                    },
                    "streaming": {
                        "streamsAssistantText": true,
                        "streamsReasoning": true,
                        "streamsToolOutput": true,
                        "streamsPlanText": true,
                        "emitsMessageCompleted": true,
                    },
                    "tools": {
                        "exposesToolItemIds": true,
                        "emitsToolStarted": true,
                        "emitsToolCompleted": true,
                        "emitsToolOutput": true,
                        "supportsMcpTools": true,
                        "supportsDynamicToolCallbacks": true,
                        "supportsBackgroundWait": true,
                    },
                    "approvals": {
                        "supportsCommandApproval": true,
                        "supportsFileReadApproval": true,
                        "supportsFileChangeApproval": true,
                        "supportsApplyPatchApproval": true,
                        "approvalsHaveNativeRequestIds": false,
                        "approvalCallbacksAreLiveOnly": false,
                        "approvalsCanOriginateFromSubagents": true,
                    },
                    "planning": {
                        "emitsPlanUpdated": true,
                        "emitsTodoList": true,
                        "emitsProposedPlan": true,
                        "supportsStructuredQuestions": true,
                        "planDeltasHaveItemIds": true,
                    },
                    "subagents": {
                        "supportsSubagents": true,
                        "exposesSubagentThreadIds": true,
                        "emitsSubagentLifecycle": true,
                        "canWaitForSubagents": true,
                        "canCloseSubagents": true,
                        "canForkSubagentThread": true,
                    },
                    "context": {
                        "acceptsSystemContext": true,
                        "acceptsDeveloperContext": true,
                        "acceptsSyntheticUserContext": true,
                        "canGenerateSummaries": true,
                        "canConsumeHandoffSummaries": true,
                        "supportsDeltaHandoff": true,
                        "supportsFullThreadHandoff": true,
                        "maxRecommendedHandoffChars": 12000,
                    },
                    "checkpointing": {
                        "appCanCheckpointFilesystem": true,
                        "supportsNestedCheckpointScopes": true,
                        "providerCanRollbackConversation": true,
                        "providerRollbackReturnsSnapshot": false,
                        "providerCanReadConversationSnapshot": true,
                    },
                    "identity": {
                        "nativeThreadIds": "none",
                        "nativeTurnIds": "none",
                        "nativeItemIds": "none",
                        "nativeRequestIds": "none",
                    },
                    "runtimePolicy": {
                        "enforcement": "client-boundary",
                    },
                },
                "extensionStatuses": [],
                "createdAt": thread_json["createdAt"].clone(),
                "updatedAt": thread_json["updatedAt"].clone(),
                "lastError": Value::Null,
            });

            // Query live token/context usage for this thread from `ops_usage_events` so T3's
            // Thread Details context meter and token counters stay live.
            let context_usage: Value = conn
                .query_row(
                    "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                            COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(reasoning_tokens), 0),
                            COUNT(*)
                     FROM ops_usage_events WHERE thread_id = ?1",
                    rusqlite::params![tid],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, i64>(4)?,
                        ))
                    },
                )
                .ok()
                .filter(|(_, _, _, _, cnt)| *cnt > 0)
                .map(|(inp, out_tok, cache_r, reas, _)| {
                    let used = (inp + out_tok).max(0);
                    json!({
                        "usedTokens": used,
                        "totalProcessedTokens": (inp + out_tok + cache_r).max(0),
                        "maxTokens": 200_000,
                        "inputTokens": inp.max(0),
                        "cachedInputTokens": cache_r.max(0),
                        "outputTokens": out_tok.max(0),
                        "reasoningOutputTokens": reas.max(0),
                        "lastUsedTokens": used,
                        "lastInputTokens": inp.max(0),
                        "lastOutputTokens": out_tok.max(0),
                    })
                })
                .unwrap_or(Value::Null);

            // Emit canonical in-chat `handoff` and `compaction` timeline items from `thread_events`.
            let mut context_handoffs = Vec::new();
            if let Ok(mut hc_stmt) = conn.prepare(
                "SELECT event_id, event_type, payload_json, created_at_ms FROM thread_events
                 WHERE thread_id = ?1 AND event_type IN ('thread.provider-switched', 'thread.compacted')
                 ORDER BY seq ASC",
            ) && let Ok(hc_rows) = hc_stmt.query_map(rusqlite::params![tid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            }) {
                for (ev_id, ev_type, raw_p, at_ms) in hc_rows.flatten() {
                    let p: Value = serde_json::from_str(&raw_p).unwrap_or_else(|_| json!({}));
                    let at_iso = ms_to_iso(at_ms);
                    if ev_type == "thread.provider-switched" {
                        let from_p = p.get("fromProvider").and_then(Value::as_str).unwrap_or("claudeAgent");
                        let to_p = p.get("toProvider").and_then(Value::as_str).unwrap_or(&provider);
                        let to_m = p.get("toModel").and_then(Value::as_str).unwrap_or("");
                        let handoff_id = format!("hoff_{ev_id}");
                        let item_id = format!("item_hoff_{ev_id}");
                        let item = json!({
                            "id": item_id,
                            "threadId": tid,
                            "runId": Value::Null,
                            "attemptId": Value::Null,
                            "nodeId": Value::Null,
                            "providerThreadId": provider_thread_id,
                            "providerTurnId": Value::Null,
                            "providerItemId": Value::Null,
                            "ordinal": (pos as i64) + 1,
                            "status": "completed",
                            "startedAt": at_iso,
                            "updatedAt": at_iso,
                            "completedAt": at_iso,
                            "type": "handoff",
                            "contextHandoffId": handoff_id,
                            "fromProviderThreadIds": [format!("pthr_{tid}_{from_p}")],
                            "toProviderThreadId": provider_thread_id,
                            "fromProviderInstanceIds": [from_p],
                            "toProviderInstanceId": to_p,
                            "toModel": to_m,
                            "strategy": "full_thread_summary",
                            "summary": format!("Handed off conversation context from {from_p} to {to_p}"),
                        });
                        visible_turn_items.push(json!({
                            "position": pos,
                            "visibility": "local",
                            "sourceThreadId": tid,
                            "sourceItemId": item_id,
                            "item": item,
                        }));
                        turn_items.push(item);
                        pos += 1;
                        let target_run_id = runs
                            .last()
                            .and_then(|r| r.get("id").and_then(Value::as_str))
                            .unwrap_or("run_handoff")
                            .to_owned();
                        let covered_to = (runs.len() as i64).max(1);
                        context_handoffs.push(json!({
                            "id": handoff_id,
                            "threadId": tid,
                            "targetRunId": target_run_id,
                            "fromProviderThreadIds": [format!("pthr_{tid}_{from_p}")],
                            "toProviderThreadId": provider_thread_id,
                            "coveredRunOrdinals": { "from": 1, "to": covered_to },
                            "strategy": "full_thread_summary",
                            "status": "ready",
                            "summaryMessageId": Value::Null,
                            "summaryText": format!("Handed off conversation context from {from_p} to {to_p}"),
                            "createdAt": at_iso,
                        }));
                    } else if ev_type == "thread.compacted" {
                        let item_id = format!("item_cmp_{ev_id}");
                        let summary = p
                            .get("summary")
                            .and_then(Value::as_str)
                            .unwrap_or("Thread context compacted.");
                        let item = json!({
                            "id": item_id,
                            "threadId": tid,
                            "runId": Value::Null,
                            "attemptId": Value::Null,
                            "nodeId": Value::Null,
                            "providerThreadId": provider_thread_id,
                            "providerTurnId": Value::Null,
                            "providerItemId": Value::Null,
                            "ordinal": (pos as i64) + 1,
                            "status": "completed",
                            "startedAt": at_iso,
                            "updatedAt": at_iso,
                            "completedAt": at_iso,
                            "type": "compaction",
                            "driver": driver_kind,
                            "summary": summary,
                        });
                        visible_turn_items.push(json!({
                            "position": pos,
                            "visibility": "local",
                            "sourceThreadId": tid,
                            "sourceItemId": item_id,
                            "item": item,
                        }));
                        turn_items.push(item);
                        pos += 1;
                    }
                }
            }

            let provider_thread = json!({
                "id": provider_thread_id,
                "driver": driver_kind,
                "providerInstanceId": provider,
                "providerSessionId": session_id,
                "appThreadId": tid,
                "ownerNodeId": Value::Null,
                "nativeThreadRef": Value::Null,
                "nativeConversationHeadRef": Value::Null,
                "status": if any_running { "active" } else { "idle" },
                "firstRunOrdinal": first_ordinal,
                "lastRunOrdinal": last_ordinal,
                "handoffIds": [],
                "forkedFrom": Value::Null,
                "pendingBackgroundTasks": [],
                "contextUsage": context_usage,
                "nativeMetadata": Value::Null,
                "goal": Value::Null,
                "createdAt": thread_json["createdAt"].clone(),
                "updatedAt": thread_json["updatedAt"].clone(),
            });

            // Populate `subagents` from real child subagent threads (`parent_thread_id = ?1 AND role = 'subagent'`)
            // so T3's right-sidebar Subagents panel shows every delegated worker live.
            let mut subagents = Vec::new();
            if let Ok(mut sub_stmt) = conn.prepare(
                "SELECT t.thread_id, t.title, t.status, t.provider_id, t.model_id,
                        t.created_at_ms, t.updated_at_ms,
                        (SELECT prompt_text FROM turns WHERE thread_id = t.thread_id ORDER BY ordinal ASC LIMIT 1),
                        (SELECT output_text FROM turns WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1),
                        (SELECT completed_at_ms FROM turns WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1)
                 FROM threads t
                 WHERE t.parent_thread_id = ?1 AND t.role = 'subagent' AND t.archived = 0
                 ORDER BY t.created_at_ms ASC",
            ) && let Ok(sub_rows) = sub_stmt.query_map(rusqlite::params![tid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(8)?.unwrap_or_default(),
                    r.get::<_, Option<i64>>(9)?.unwrap_or(0),
                ))
            }) {
                for (cid, ctitle, cstatus, cprov, cmodel, ccreated, cupdated, cprompt, coutput, ccompleted) in sub_rows.flatten() {
                    let cdriver = match cprov.as_str() {
                        "codex" | "openai" => "codex",
                        "opencode" => "opencode",
                        "pi" => "pi",
                        "muse" => "muse",
                        "cursor" => "cursor",
                        "copilot" => "copilot",
                        "antigravity" | "agy" => "antigravity",
                        "acp" => "acp",
                        _ => "claudeAgent",
                    };
                    let mapped_status = match cstatus.as_str() {
                        "running" | "working" => "running",
                        "queued" | "pending" => "pending",
                        "failed" | "error" => "failed",
                        "cancelled" => "cancelled",
                        "interrupted" => "interrupted",
                        _ => if ccompleted > 0 || !coutput.is_empty() { "completed" } else { "idle" },
                    };
                    let sub_node_id = format!("node_sub_{cid}");
                    let sub_started = ms_to_iso(ccreated);
                    let sub_updated = ms_to_iso(cupdated);
                    let sub_completed = if ccompleted > 0 {
                        Value::String(ms_to_iso(ccompleted))
                    } else {
                        Value::Null
                    };
                    let sub_result = if coutput.is_empty() {
                        Value::Null
                    } else {
                        Value::String(coutput)
                    };
                    let sub_prov = if cprov.is_empty() {
                        provider.as_str()
                    } else {
                        cprov.as_str()
                    };
                    subagents.push(json!({
                        "id": sub_node_id,
                        "threadId": tid,
                        "runId": Value::Null,
                        "parentNodeId": format!("node_root_{tid}"),
                        "origin": "app_owned",
                        "createdBy": "agent",
                        "driver": cdriver,
                        "providerInstanceId": sub_prov,
                        "providerThreadId": Value::Null,
                        "childThreadId": cid,
                        "nativeTaskRef": Value::Null,
                        "prompt": cprompt,
                        "title": if ctitle.is_empty() { Value::Null } else { Value::String(ctitle) },
                        "model": if cmodel.is_empty() { Value::Null } else { Value::String(cmodel) },
                        "status": mapped_status,
                        "result": sub_result,
                        "startedAt": sub_started,
                        "completedAt": sub_completed,
                        "updatedAt": sub_updated,
                    }));
                    let sub_item_id = format!("item_sub_{cid}");
                    let sub_item_status = match mapped_status {
                        "running" | "pending" => "in_progress",
                        "failed" => "failed",
                        _ => "completed",
                    };
                    let sub_item = json!({
                        "id": sub_item_id,
                        "threadId": tid,
                        "runId": Value::Null,
                        "attemptId": Value::Null,
                        "nodeId": sub_node_id,
                        "providerThreadId": Value::Null,
                        "providerTurnId": Value::Null,
                        "providerItemId": Value::Null,
                        "ordinal": (pos as i64) + 1,
                        "status": sub_item_status,
                        "startedAt": sub_started,
                        "updatedAt": sub_updated,
                        "completedAt": sub_completed,
                        "type": "subagent",
                        "subagentId": sub_node_id,
                        "origin": "app_owned",
                        "driver": cdriver,
                        "providerInstanceId": sub_prov,
                        "childThreadId": cid,
                        "prompt": cprompt,
                        "result": sub_result,
                    });
                    visible_turn_items.push(json!({
                        "position": pos,
                        "visibility": "local",
                        "sourceThreadId": tid,
                        "sourceItemId": sub_item_id,
                        "item": sub_item,
                    }));
                    turn_items.push(sub_item);
                    pos += 1;
                }
            }

            // Sort `visibleTurnItems` chronologically by `startedAt` (stable sort preserves intra-turn
            // order: user_message -> tool_calls -> assistant_message) and re-index `position` 0..N
            // so `handoff` and `compaction` cards appear at the exact turn where they occurred.
            visible_turn_items.sort_by(|a, b| {
                let ta = a
                    .pointer("/item/startedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let tb = b
                    .pointer("/item/startedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                ta.cmp(tb)
            });
            for (idx, v) in visible_turn_items.iter_mut().enumerate() {
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("position".to_owned(), json!(idx));
                }
            }

            Ok(json!({
                "thread": thread_json,
                "runs": runs,
                "attempts": [],
                "nodes": [],
                "subagents": subagents,
                "providerSessions": [provider_session],
                "providerThreads": [provider_thread],
                "providerTurns": [],
                "runtimeRequests": [],
                "messages": messages,
                "plans": [],
                "turnItems": turn_items,
                "checkpointScopes": [],
                "checkpoints": [],
                "contextHandoffs": context_handoffs,
                "contextTransfers": [],
                "visibleTurnItems": visible_turn_items,
                "updatedAt": now_iso,
            }))
        })
        .await
        .map_err(|_| DomainError::NotFound {
            resource: "thread",
            id: tid_err,
            code: "thread_not_found",
        })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use falq_store::StoreOptions;

    use super::*;
    use crate::init_schema;

    async fn setup_runner() -> (Arc<Store>, Arc<Kernel>, Arc<Hub>, DurableTurnRunner) {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let orch = Arc::new(OrchestrationService::new(
            Arc::clone(&store),
            Arc::clone(&kernel),
            Arc::clone(&hub),
        ));
        let runner = DurableTurnRunner::new(
            Arc::clone(&store),
            Arc::clone(&kernel),
            orch,
            Arc::clone(&hub),
        );
        // Seed thread row
        let now = now_ms();
        store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO threads (thread_id, project_id, title, status, work_state, created_at_ms, updated_at_ms)
                     VALUES ('thr_dur_1', 'proj_1', 'Durable Test', 'idle', 'idle', ?1, ?1)",
                    rusqlite::params![now],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        (store, kernel, hub, runner)
    }

    #[tokio::test]
    async fn durable_turn_completes_and_persists_in_kernel() {
        let (store, kernel, hub, runner) = setup_runner().await;
        let mut sub = hub.subscribe_topic(
            &StreamTopic::OrchestrationThread {
                thread_id: "thr_dur_1".to_owned(),
            },
            None,
            None,
        );
        let turn_id = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                prompt: "say hi".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "echo DURABLE_OK".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();

        // Wait for terminal snapshot
        let mut saw_completed = false;
        for _ in 0..40 {
            if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), sub.rx.recv()).await {
                let v: Value = serde_json::from_slice(&ev.data).unwrap();
                if v.pointer("/projection/runs/0/status").and_then(Value::as_str) == Some("completed")
                {
                    assert_eq!(
                        v.pointer("/projection/thread/activeRunId"),
                        Some(&Value::Null)
                    );
                    saw_completed = true;
                    break;
                }
            }
        }
        assert!(saw_completed);
        let run = kernel.get_run(&turn_id).await.unwrap().unwrap();
        assert_eq!(run.status, RunStatus::Completed);
        let proj = build_canonical_thread_projection(&store, "thr_dur_1")
            .await
            .unwrap();
        assert_eq!(
            proj.pointer("/visibleTurnItems/1/item/text")
                .and_then(Value::as_str),
            Some("DURABLE_OK")
        );
    }

    #[tokio::test]
    async fn stalled_cli_triggers_watchdog_and_fails_cleanly() {
        let (_store, kernel, _hub, runner) = setup_runner().await;
        let turn_id = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                prompt: "hang forever".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "sleep 30".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                startup_timeout: Duration::from_millis(200),
                idle_timeout: Duration::from_millis(200),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();

        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(!runner.is_turn_active("thr_dur_1"));
        let run = kernel.get_run(&turn_id).await.unwrap().unwrap();
        assert_eq!(run.status, RunStatus::Stopped);
    }

    #[tokio::test]
    async fn crash_recovery_marks_interrupted_turns_failed_on_restart() {
        let (store, _kernel, _hub, runner) = setup_runner().await;
        let now = now_ms();
        store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO turns (turn_id, thread_id, ordinal, role, dispatch_mode, status, prompt_text, output_text, created_at_ms, updated_at_ms, completed_at_ms)
                     VALUES ('trn_crashed', 'thr_dur_1', 1, 'user', 'send', 'running', 'hi', '', ?1, ?1, 0)",
                    rusqlite::params![now],
                )?;
                conn.execute(
                    "UPDATE threads SET status = 'running', work_state = 'working' WHERE thread_id = 'thr_dur_1'",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let count = runner.recover_interrupted_turns().await.unwrap();
        assert_eq!(count, 1);
        let proj = build_canonical_thread_projection(&store, "thr_dur_1")
            .await
            .unwrap();
        assert_eq!(
            proj.pointer("/runs/0/status").and_then(Value::as_str),
            Some("failed")
        );
        assert_eq!(
            proj.pointer("/thread/status").and_then(Value::as_str),
            Some("failed")
        );
    }

    #[tokio::test]
    async fn completed_thread_shell_reports_completed_not_idle() {
        let (store, _kernel, hub, runner) = setup_runner().await;
        // Brand-new thread with no runs stays "idle" with null latestRunId.
        let empty_shell = build_canonical_shell_snapshot(&store, hub.epoch())
            .await
            .unwrap();
        assert_eq!(
            empty_shell.pointer("/snapshot/threads/0/status").and_then(Value::as_str),
            Some("idle")
        );
        assert_eq!(
            empty_shell.pointer("/snapshot/threads/0/latestRunId"),
            Some(&Value::Null)
        );
        assert_eq!(
            empty_shell.pointer("/snapshot/threads/0/latestRunCompletedAt"),
            Some(&Value::Null)
        );

        let _turn_id = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                prompt: "hello".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "echo DONE_MSG".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();

        for _ in 0..40 {
            if !runner.is_turn_active("thr_dur_1") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!runner.is_turn_active("thr_dur_1"));

        let done_shell = build_canonical_shell_snapshot(&store, hub.epoch())
            .await
            .unwrap();
        assert_eq!(
            done_shell.pointer("/snapshot/threads/0/status").and_then(Value::as_str),
            Some("completed")
        );
        assert_eq!(
            done_shell.pointer("/snapshot/threads/0/activeRunId"),
            Some(&Value::Null)
        );
        assert!(
            done_shell
                .pointer("/snapshot/threads/0/latestRunCompletedAt")
                .and_then(Value::as_str)
                .is_some()
        );
    }

    #[tokio::test]
    async fn duplicate_command_or_message_id_is_idempotent() {
        let (store, _kernel, _hub, runner) = setup_runner().await;
        let t1 = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                command_id: Some("cmd_dup_1".to_owned()),
                message_id: Some("msg_dup_1".to_owned()),
                prompt: "first send".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "echo ONCE".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();
        // Immediate retry while active with same command_id / message_id.
        let t2 = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                command_id: Some("cmd_dup_1".to_owned()),
                message_id: Some("msg_dup_2".to_owned()),
                prompt: "first send".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "echo TWICE".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();
        assert_eq!(t1, t2);

        for _ in 0..40 {
            if !runner.is_turn_active("thr_dur_1") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // Retry AFTER completion with same message_id must still replay the same turn.
        let t3 = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                command_id: Some("cmd_retry_after".to_owned()),
                message_id: Some("msg_dup_1".to_owned()),
                prompt: "first send".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "echo THRICE".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();
        assert_eq!(t1, t3);

        let proj = build_canonical_thread_projection(&store, "thr_dur_1")
            .await
            .unwrap();
        assert_eq!(proj["runs"].as_array().map(Vec::len), Some(1));
        assert_eq!(proj["messages"].as_array().map(Vec::len), Some(2));
    }

    #[tokio::test]
    async fn stale_cancel_does_not_abort_followup_or_overwrite_completed_turn() {
        let (store, kernel, hub, runner) = setup_runner().await;
        let t1 = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                prompt: "first".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "echo FIRST_OK".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();
        for _ in 0..40 {
            if !runner.is_turn_active("thr_dur_1") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        // Start follow-up turn t2.
        let t2 = runner
            .start_turn(DurableTurnRequest {
                thread_id: "thr_dur_1".to_owned(),
                prompt: "second".to_owned(),
                spec: Some(TurnCommandSpec {
                    program: PathBuf::from("sh"),
                    args: vec!["-c".to_owned(), "sleep 0.1; echo SECOND_OK".to_owned()],
                    cwd: std::env::temp_dir(),
                    env: Vec::new(),
                }),
                ..DurableTurnRequest::default()
            })
            .await
            .unwrap();
        // Stale interrupt targeting t1 must NOT cancel t2.
        assert!(!runner.cancel_turn_if_matches("thr_dur_1", Some(&t1)));
        // Finalizing t1 again with cancelled must NOT overwrite its completed row.
        finalize_durable_turn(
            &store,
            &kernel,
            &hub,
            "thr_dur_1",
            &t1,
            "cancelled",
            RunStatus::Cancelled,
            "Turn cancelled.",
            None,
        )
        .await;

        for _ in 0..40 {
            if !runner.is_turn_active("thr_dur_1") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let proj = build_canonical_thread_projection(&store, "thr_dur_1")
            .await
            .unwrap();
        assert_eq!(proj["runs"].as_array().map(Vec::len), Some(2));
        assert_eq!(proj.pointer("/runs/0/id").and_then(Value::as_str), Some(t1.as_str()));
        assert_eq!(proj.pointer("/runs/0/status").and_then(Value::as_str), Some("completed"));
        assert_eq!(proj.pointer("/runs/1/id").and_then(Value::as_str), Some(t2.as_str()));
        assert_eq!(proj.pointer("/runs/1/status").and_then(Value::as_str), Some("completed"));
        let messages = proj["messages"].as_array().unwrap();
        assert!(!messages.iter().any(|m| {
            m.get("text").and_then(Value::as_str) == Some("Turn cancelled.")
        }));
    }

    #[tokio::test]
    async fn archived_snapshot_and_thread_family_match_t3_schemas() {
        let (store, _kernel, _hub, _runner) = setup_runner().await;
        let now = now_ms();
        store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO projects (project_id, name, root_path, default_branch, created_at_ms, updated_at_ms)
                     VALUES ('proj_1', 'Proj One', '/tmp/p1', 'main', ?1, ?1)",
                    rusqlite::params![now],
                )?;
                conn.execute(
                    "INSERT INTO threads (thread_id, project_id, parent_thread_id, title, status, work_state, created_at_ms, updated_at_ms)
                     VALUES ('thr_child', 'proj_1', 'thr_dur_1', 'Child', 'idle', 'idle', ?1, ?1)",
                    rusqlite::params![now],
                )?;
                conn.execute(
                    "INSERT INTO threads (thread_id, project_id, title, status, work_state, archived, archived_at_ms, created_at_ms, updated_at_ms)
                     VALUES ('thr_arch', 'proj_1', 'Archived', 'idle', 'idle', 1, ?1, ?1, ?1)",
                    rusqlite::params![now],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let arch = build_canonical_archived_shell_snapshot(&store, 50)
            .await
            .unwrap();
        assert_eq!(arch.get("schemaVersion").and_then(Value::as_u64), Some(1));
        assert!(arch.get("snapshotSequence").and_then(Value::as_u64).is_some());
        assert_eq!(arch["projects"].as_array().map(Vec::len), Some(1));
        assert_eq!(arch.pointer("/projects/0/title").and_then(Value::as_str), Some("Proj One"));
        assert_eq!(arch["threads"].as_array().map(Vec::len), Some(1));
        assert_eq!(arch.pointer("/threads/0/id").and_then(Value::as_str), Some("thr_arch"));

        let fam = build_canonical_thread_family(&store, "thr_child")
            .await
            .unwrap();
        assert!(fam.get("snapshotSequence").and_then(Value::as_u64).is_some());
        let fam_threads = fam["threads"].as_array().unwrap();
        assert_eq!(fam_threads.len(), 2);

        let missing_fam = build_canonical_thread_family(&store, "thr_missing")
            .await
            .unwrap();
        assert!(missing_fam.get("snapshotSequence").and_then(Value::as_u64).is_some());
        assert_eq!(missing_fam["threads"].as_array().map(Vec::len), Some(0));
    }
}
