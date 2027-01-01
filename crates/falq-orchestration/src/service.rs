//! Core `OrchestrationService` implementing all 60 client commands, 23 internal commands,
//! 50 domain events, FTS5 search, delegation trees, live `WorkState`, side-chat, checkpoints,
//! auto-settle, and all 35 RPC operations on `falq-store` + `falq-durable` + `falq-realtime`.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use falq_durable::{Kernel, StartRunParams};
use falq_realtime::Hub;
use falq_store::{Store, StoreError};
use falq_types::{InteractionMode, RuntimeMode, ThreadId};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

use crate::commands::{
    DispatchMode, DispatchModeLimit, InternalCommand, ModeLimitAxis, OrchestrationCommand,
    OrchestrationCommandEnvelope, RuntimeModeCeiling, exceeded_dispatch_mode_limit,
    narrow_to_ceiling,
};
use crate::error::OrchestrationError;
use crate::events::{OrchestrationEvent, OrchestrationEventTag, WorkState};
use crate::projections::{
    AgentFeedbackRecord, AgentSessionRecord, AttachmentClaimRecord, CheckpointRecord,
    CommandOutcome, DelegatedTaskRecord, HandoffRecord, SearchHit, SideChatRecord, ThreadFamily,
    ThreadProjection, ThreadRecord, TurnItemRecord, TurnRecord, build_fts5_query,
    compute_work_state, generate_auto_title, is_auto_settle_eligible, is_placeholder_thread_title,
    placeholder_thread_title,
};
use crate::voice::is_attachment_placeholder;

/// Unified Orchestration V2 service shared by `falq-api` and `falq-workflows`.
pub struct OrchestrationService {
    pub(crate) store: Arc<Store>,
    kernel: Arc<Kernel>,
    hub: Arc<Hub>,
    ceiling: Option<RuntimeModeCeiling>,
}

impl std::fmt::Debug for OrchestrationService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrchestrationService")
            .field("has_ceiling", &self.ceiling.is_some())
            .finish()
    }
}

impl OrchestrationService {
    /// Creates a new [`OrchestrationService`].
    #[must_use]
    pub fn new(store: Arc<Store>, kernel: Arc<Kernel>, hub: Arc<Hub>) -> Self {
        Self {
            store,
            kernel,
            hub,
            ceiling: None,
        }
    }

    /// Configures an administrator `limits.maxRuntimeMode` ceiling.
    #[must_use]
    pub fn with_runtime_mode_ceiling(mut self, ceiling: RuntimeModeCeiling) -> Self {
        self.ceiling = Some(ceiling);
        self
    }

    /// Dispatches a client [`OrchestrationCommandEnvelope`] under `exclusive("thread:<id>")`
    /// with idempotent command receipts, CAS `expected_seq`, `DispatchModeLimit` enforcement,
    /// co-committed `step_with_tx`, transactional outbox, and live `Hub` publishing.
    pub async fn dispatch_command(
        &self,
        env: OrchestrationCommandEnvelope,
    ) -> Result<CommandOutcome, OrchestrationError> {
        let cmd_id = env.command_id.as_str().to_owned();
        let target_tid = env
            .command
            .target_thread_id()
            .cloned()
            .or(env.thread_id)
            .unwrap_or_else(ThreadId::generate);
        let lock_key = format!("thread:{target_tid}");

        let effective_limit = narrow_to_ceiling(env.mode_limit, self.ceiling.as_ref());
        let expected_seq = env.expected_seq;
        let cmd = env.command;
        let ceiling_mode = self.ceiling.as_ref().map(|c| c.max_runtime_mode);

        self.kernel
            .exclusive(&lock_key, async {
                if let Some(receipt) = self.kernel.get_command_receipt(&cmd_id).await? {
                    let stored: CommandOutcome =
                        serde_json::from_str(&receipt.result_json).unwrap_or(CommandOutcome {
                            command_id: cmd_id.clone(),
                            thread_id: receipt.aggregate_id,
                            seq: 0,
                            replayed: true,
                            event_count: 0,
                            work_state: WorkState::Idle,
                            result_json: receipt.result_json,
                        });
                    return Ok(CommandOutcome {
                        replayed: true,
                        ..stored
                    });
                }

                // Enforce DispatchModeLimit and admin RuntimeModeCeiling before mutating state.
                if let Some(limit) = effective_limit {
                    check_command_mode_limit(&target_tid, &cmd, limit)?;
                } else if let Some(max_rt) = ceiling_mode {
                    check_command_ceiling(&target_tid, &cmd, max_rt)?;
                }

                let run_id = format!("cmdrun_{cmd_id}");
                let _ = self
                    .kernel
                    .start_run(
                        StartRunParams::builder()
                            .run_id(run_id.clone())
                            .kind("orchestration_cmd".to_owned())
                            .object_key(lock_key.clone())
                            .workflow_name(cmd.command_type().to_owned())
                            .workflow_version("v2".to_owned())
                            .idempotency_key(cmd_id.clone())
                            .build(),
                    )
                    .await?;

                let cmd_id_tx = cmd_id.clone();
                let tid_tx = target_tid.clone();
                let cmd_type = cmd.command_type().to_owned();
                let now = now_ms();

                let (outcome, events) = self
                    .kernel
                    .step_with_tx(&run_id, "apply", move |conn| {
                        let applied = apply_client_command(
                            conn,
                            &cmd_id_tx,
                            &tid_tx,
                            expected_seq,
                            &cmd,
                            now,
                        )?;
                        let outcome = CommandOutcome {
                            command_id: cmd_id_tx.clone(),
                            thread_id: applied.thread_id.clone(),
                            seq: applied.seq,
                            replayed: false,
                            event_count: applied.events.len(),
                            work_state: applied.work_state,
                            result_json: applied.result_json,
                        };
                        let outcome_json = serde_json::to_string(&outcome)
                            .map_err(|e| StoreError::Invalid(format!("outcome json: {e}")))?;
                        let _ = Kernel::record_command_receipt_in_tx(
                            conn,
                            &cmd_id_tx,
                            &cmd_type,
                            &applied.thread_id,
                            &outcome_json,
                            now,
                        )?;
                        let _ = Kernel::enqueue_outbox_in_tx(
                            conn,
                            "orchestration.event",
                            &cmd_id_tx,
                            &outcome_json,
                            now,
                        )?;
                        Ok((outcome, applied.events))
                    })
                    .await?;

                // Publish live events onto thread:<id> and shell channels after commit.
                for ev in &events {
                    let _ = self.hub.publish_topic(
                        &falq_types::StreamTopic::OrchestrationThread {
                            thread_id: ev.thread_id.to_string(),
                        },
                        ev.tag.as_ref(),
                        ev,
                    );
                    let _ = self.hub.publish_topic(
                        &falq_types::StreamTopic::OrchestrationShell,
                        ev.tag.as_ref(),
                        ev,
                    );
                }

                // Propagate live WorkState up to parent_thread_id if this thread has a parent.
                let _ = self.propagate_work_state(&outcome.thread_id).await;

                Ok(outcome)
            })
            .await
    }

    /// Dispatches an internal [`InternalCommand`] under `exclusive("thread:<id>")`.
    pub async fn dispatch_internal(
        &self,
        command_id: &str,
        cmd: InternalCommand,
    ) -> Result<CommandOutcome, OrchestrationError> {
        let tid = cmd.target_thread_id().clone();
        let lock_key = format!("thread:{tid}");
        let cmd_id = command_id.to_owned();
        let cmd_type = cmd.command_type().to_owned();

        self.kernel
            .exclusive(&lock_key, async {
                if let Some(receipt) = self.kernel.get_command_receipt(&cmd_id).await? {
                    let stored: CommandOutcome =
                        serde_json::from_str(&receipt.result_json).unwrap_or(CommandOutcome {
                            command_id: cmd_id.clone(),
                            thread_id: receipt.aggregate_id,
                            seq: 0,
                            replayed: true,
                            event_count: 0,
                            work_state: WorkState::Idle,
                            result_json: receipt.result_json,
                        });
                    return Ok(CommandOutcome {
                        replayed: true,
                        ..stored
                    });
                }

                let run_id = format!("intcmd_{cmd_id}");
                let _ = self
                    .kernel
                    .start_run(
                        StartRunParams::builder()
                            .run_id(run_id.clone())
                            .kind("orchestration_internal".to_owned())
                            .object_key(lock_key.clone())
                            .workflow_name(cmd_type.clone())
                            .workflow_version("v2".to_owned())
                            .idempotency_key(cmd_id.clone())
                            .build(),
                    )
                    .await?;

                let now = now_ms();
                let cmd_id_tx = cmd_id.clone();
                let tid_tx = tid.clone();
                let (outcome, events) = self
                    .kernel
                    .step_with_tx(&run_id, "apply_internal", move |conn| {
                        let applied = apply_internal_command(conn, &cmd_id_tx, &tid_tx, &cmd, now)?;
                        let outcome = CommandOutcome {
                            command_id: cmd_id_tx.clone(),
                            thread_id: applied.thread_id.clone(),
                            seq: applied.seq,
                            replayed: false,
                            event_count: applied.events.len(),
                            work_state: applied.work_state,
                            result_json: applied.result_json,
                        };
                        let outcome_json = serde_json::to_string(&outcome)
                            .map_err(|e| StoreError::Invalid(format!("outcome json: {e}")))?;
                        let _ = Kernel::record_command_receipt_in_tx(
                            conn,
                            &cmd_id_tx,
                            &cmd_type,
                            &applied.thread_id,
                            &outcome_json,
                            now,
                        )?;
                        Ok((outcome, applied.events))
                    })
                    .await?;

                for ev in &events {
                    let _ = self.hub.publish_topic(
                        &falq_types::StreamTopic::OrchestrationThread {
                            thread_id: ev.thread_id.to_string(),
                        },
                        ev.tag.as_ref(),
                        ev,
                    );
                    let _ = self.hub.publish_topic(
                        &falq_types::StreamTopic::OrchestrationShell,
                        ev.tag.as_ref(),
                        ev,
                    );
                }
                let _ = self.propagate_work_state(&outcome.thread_id).await;
                Ok(outcome)
            })
            .await
    }

    /// Recomputes and propagates live `WorkState` up the delegation tree (`parent_thread_id`).
    pub async fn propagate_work_state(&self, thread_id: &str) -> Result<WorkState, OrchestrationError> {
        let mut current = thread_id.to_owned();
        let mut last_state = WorkState::Idle;
        for _depth in 0..8 {
            let cur = current.clone();
            let now = now_ms();
            let update: Option<(String, WorkState, Option<OrchestrationEvent>)> = self
                .store
                .write(move |conn| {
                    let row: Option<(String, String, String, i64, i64)> = conn
                        .query_row(
                            "SELECT parent_thread_id, status, work_state, unread, last_run_completed_ms
                             FROM threads WHERE thread_id = ?1 LIMIT 1",
                            [&cur],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                        )
                        .optional()?;
                    let Some((parent_id, status, old_ws_str, unread, completed_ms)) = row else {
                        return Ok(None);
                    };
                    let mut stmt = conn.prepare_cached(
                        "SELECT work_state FROM threads WHERE parent_thread_id = ?1",
                    )?;
                    let child_states: Vec<WorkState> = stmt
                        .query_map([&cur], |r| r.get::<_, String>(0))?
                        .filter_map(Result::ok)
                        .map(|s| s.parse::<WorkState>().unwrap_or(WorkState::Idle))
                        .collect();
                    let next_ws = compute_work_state(
                        &status,
                        &child_states,
                        unread != 0 && completed_ms > 0,
                    );
                    let old_ws = old_ws_str.parse::<WorkState>().unwrap_or(WorkState::Idle);
                    if next_ws != old_ws {
                        let seq = bump_seq(conn, &cur, now)?;
                        conn.execute(
                            "UPDATE threads SET work_state = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                            params![next_ws.as_ref(), now, cur],
                        )?;
                        let ev = emit_event(
                            conn,
                            &cur,
                            seq,
                            OrchestrationEventTag::WorkStateUpdated,
                            "",
                            &serde_json::json!({ "workState": next_ws }).to_string(),
                            now,
                        )?;
                        Ok(Some((parent_id, next_ws, Some(ev))))
                    } else {
                        Ok(Some((parent_id, next_ws, None)))
                    }
                })
                .await?;
            let Some((parent_id, next_ws, maybe_ev)) = update else {
                break;
            };
            last_state = next_ws;
            if let Some(ev) = maybe_ev {
                let _ = self.hub.publish_topic(
                    &falq_types::StreamTopic::OrchestrationThread {
                        thread_id: ev.thread_id.to_string(),
                    },
                    ev.tag.as_ref(),
                    &ev,
                );
                let _ = self.hub.publish_topic(
                    &falq_types::StreamTopic::OrchestrationShell,
                    ev.tag.as_ref(),
                    &ev,
                );
            }
            if parent_id.is_empty() || parent_id == current {
                break;
            }
            current = parent_id;
        }
        Ok(last_state)
    }

    /// Reads the full projected thread state (`orchestration.getThreadProjection`).
    pub async fn get_thread_projection(
        &self,
        thread_id: &str,
    ) -> Result<ThreadProjection, OrchestrationError> {
        let tid = thread_id.to_owned();
        self.store
            .read(move |conn| {
                let thread = fetch_thread(conn, &tid)?
                    .ok_or_else(|| StoreError::NotFound(format!("thread:{tid}")))?;
                let turns = fetch_turns(conn, &tid)?;
                let checkpoints = fetch_checkpoints(conn, &tid)?;
                let side_chats = fetch_side_chats(conn, &tid)?;
                let delegated_tasks = fetch_delegated_tasks(conn, &tid)?;
                Ok(ThreadProjection {
                    thread,
                    turns,
                    checkpoints,
                    side_chats,
                    delegated_tasks,
                })
            })
            .await
            .map_err(|e| match e {
                StoreError::NotFound(_) => OrchestrationError::ThreadNotFound(thread_id.to_owned()),
                other @ (StoreError::Sqlite(_)
                | StoreError::Io(_)
                | StoreError::WriterClosed
                | StoreError::Crypto(_)
                | StoreError::Invalid(_)) => OrchestrationError::Store(other),
            })
    }

    /// Reads a thread and its delegated child threads + side chats (`orchestration.getThreadFamily`).
    pub async fn get_thread_family(
        &self,
        thread_id: &str,
    ) -> Result<ThreadFamily, OrchestrationError> {
        let tid = thread_id.to_owned();
        self.store
            .read(move |conn| {
                let thread = fetch_thread(conn, &tid)?
                    .ok_or_else(|| StoreError::NotFound(format!("thread:{tid}")))?;
                let root_thread_id = if thread.parent_thread_id.is_empty() {
                    thread.thread_id.clone()
                } else {
                    thread.parent_thread_id.clone()
                };
                let mut stmt = conn.prepare_cached(
                    "SELECT * FROM threads WHERE parent_thread_id = ?1 ORDER BY created_at_ms ASC",
                )?;
                let children = stmt
                    .query_map([&tid], map_thread_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                let side_chats = fetch_side_chats(conn, &tid)?;
                Ok(ThreadFamily {
                    root_thread_id,
                    thread,
                    children,
                    side_chats,
                })
            })
            .await
            .map_err(|e| match e {
                StoreError::NotFound(_) => OrchestrationError::ThreadNotFound(thread_id.to_owned()),
                other @ (StoreError::Sqlite(_)
                | StoreError::Io(_)
                | StoreError::WriterClosed
                | StoreError::Crypto(_)
                | StoreError::Invalid(_)) => OrchestrationError::Store(other),
            })
    }

    /// Fetches a single turn item (`orchestration.getTurnItem`).
    pub async fn get_turn_item(&self, item_id: &str) -> Result<TurnItemRecord, OrchestrationError> {
        let id = item_id.to_owned();
        let row = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT item_id, thread_id, turn_id, ordinal, item_kind, status, heading, body_text, payload_json, is_attachment_placeholder, created_at_ms, updated_at_ms
                     FROM turn_items WHERE item_id = ?1 LIMIT 1",
                )?;
                Ok(stmt
                    .query_row([&id], |r| {
                        Ok(TurnItemRecord {
                            item_id: r.get(0)?,
                            thread_id: r.get(1)?,
                            turn_id: r.get(2)?,
                            ordinal: r.get(3)?,
                            item_kind: r.get(4)?,
                            status: r.get(5)?,
                            heading: r.get(6)?,
                            body_text: r.get(7)?,
                            payload_json: r.get(8)?,
                            is_attachment_placeholder: r.get::<_, i64>(9)? != 0,
                            created_at_ms: r.get(10)?,
                            updated_at_ms: r.get(11)?,
                        })
                    })
                    .optional()?)
            })
            .await?;
        row.ok_or_else(|| OrchestrationError::TurnItemNotFound(item_id.to_owned()))
    }

    /// FTS5 search across `session_events_fts`, strictly excluding attachment placeholders.
    pub async fn search_thread_stream(
        &self,
        thread_id: Option<&str>,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, OrchestrationError> {
        let fts_query = build_fts5_query(query);
        if fts_query.is_empty() {
            return Ok(Vec::new());
        }
        let tid = thread_id.map(str::to_owned);
        let lim = limit.clamp(1, 200) as i64;
        let hits = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT thread_id, event_id, heading, body
                     FROM session_events_fts
                     WHERE session_events_fts MATCH ?1
                       AND (?2 IS NULL OR thread_id = ?2)
                     LIMIT ?3",
                )?;
                let rows = stmt
                    .query_map(params![fts_query, tid, lim], |r| {
                        Ok(SearchHit {
                            thread_id: r.get(0)?,
                            event_id: r.get(1)?,
                            heading: r.get(2)?,
                            snippet: r.get(3)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                    .into_iter()
                    .filter(|h| !is_attachment_placeholder(&h.snippet))
                    .collect();
                Ok(rows)
            })
            .await?;
        Ok(hits)
    }

    /// Returns titles for a batch of thread IDs (`orchestration.getThreadTitles`).
    pub async fn get_thread_titles(
        &self,
        thread_ids: &[String],
    ) -> Result<Vec<(String, String)>, OrchestrationError> {
        let ids = thread_ids.to_vec();
        let rows = self
            .store
            .read(move |conn| {
                let mut out = Vec::with_capacity(ids.len());
                let mut stmt =
                    conn.prepare_cached("SELECT title FROM threads WHERE thread_id = ?1 LIMIT 1")?;
                for id in ids {
                    if let Some(title) = stmt
                        .query_row([&id], |r| r.get::<_, String>(0))
                        .optional()?
                    {
                        out.push((id, title));
                    }
                }
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Builds a token-budgeted `<t3_context kind="thread">` XML block for attaching a referenced
    /// thread directly into the composer (matching T3 Code's thread-reading composer attachment).
    pub async fn build_thread_context_attachment(
        &self,
        thread_id: &str,
        max_chars: usize,
    ) -> Result<String, OrchestrationError> {
        let proj = self.get_thread_projection(thread_id).await?;
        let budget = max_chars.clamp(256, 32_000);
        let mut body = String::new();
        for turn in &proj.turns {
            if !turn.prompt_text.trim().is_empty() && !is_attachment_placeholder(&turn.prompt_text) {
                let line = format!("[user] {}\n", turn.prompt_text.trim());
                if body.len() + line.len() > budget {
                    break;
                }
                body.push_str(&line);
            }
            if !turn.output_text.trim().is_empty() && !is_attachment_placeholder(&turn.output_text) {
                let line = format!("[assistant] {}\n", turn.output_text.trim());
                if body.len() + line.len() > budget {
                    break;
                }
                body.push_str(&line);
            }
        }
        Ok(format!(
            "<t3_context version=\"1\">\n<context kind=\"thread\" id=\"{}\">\ntitle: {}\nbranch: {}\nstatus: {}\n{}\n</context>\n</t3_context>",
            proj.thread.thread_id,
            proj.thread.title,
            proj.thread.branch_name,
            proj.thread.status,
            body.trim_end(),
        ))
    }

    /// Returns all thread IDs bound to a worktree path (`orchestration.getWorktreeThreadIds`).
    pub async fn get_worktree_thread_ids(
        &self,
        worktree_path: &str,
    ) -> Result<Vec<String>, OrchestrationError> {
        let wt = worktree_path.to_owned();
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT thread_id FROM threads WHERE worktree_path = ?1 ORDER BY updated_at_ms DESC",
                )?;
                let ids = stmt
                    .query_map([&wt], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(ids)
            })
            .await?;
        Ok(rows)
    }

    /// Returns archived shell threads (`orchestration.getArchivedShellSnapshot`).
    pub async fn get_archived_shell_snapshot(
        &self,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, OrchestrationError> {
        let lim = limit.clamp(1, 500) as i64;
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT * FROM threads WHERE archived = 1 ORDER BY archived_at_ms DESC LIMIT ?1",
                )?;
                let out = stmt
                    .query_map([lim], map_thread_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Returns older settled threads (`orchestration.getOlderSettledThreads`).
    pub async fn get_older_settled_threads(
        &self,
        before_ms: i64,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, OrchestrationError> {
        let lim = limit.clamp(1, 500) as i64;
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT * FROM threads WHERE settled = 1 AND settled_at_ms < ?1 ORDER BY settled_at_ms DESC LIMIT ?2",
                )?;
                let out = stmt
                    .query_map(params![before_ms, lim], map_thread_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Captures a checkpoint snapshot for a thread (`thread_checkpoints`).
    pub async fn capture_checkpoint(
        &self,
        thread_id: &str,
        run_id: &str,
        turn_id: &str,
        label: &str,
        git_ref: &str,
        snapshot_json: &str,
    ) -> Result<CheckpointRecord, OrchestrationError> {
        let tid = thread_id.to_owned();
        let rid = run_id.to_owned();
        let trn = turn_id.to_owned();
        let lbl = label.to_owned();
        let gref = git_ref.to_owned();
        let snap = if snapshot_json.is_empty() {
            "{}".to_owned()
        } else {
            snapshot_json.to_owned()
        };
        let cp_id = format!("cp_{}", Uuid::new_v4().simple());
        let now = now_ms();

        let (rec, ev) = self
            .store
            .write(move |conn| {
                let seq = bump_seq(conn, &tid, now)?;
                conn.execute(
                    "INSERT INTO thread_checkpoints (checkpoint_id, thread_id, run_id, turn_id, label, git_ref, seq_at_capture, safety_status, rolled_back, snapshot_json, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'safe', 0, ?8, ?9)",
                    params![cp_id, tid, rid, trn, lbl, gref, seq, snap, now],
                )?;
                let ev = emit_event(
                    conn,
                    &tid,
                    seq,
                    OrchestrationEventTag::CheckpointCaptured,
                    "",
                    &serde_json::json!({ "checkpointId": cp_id, "seq": seq }).to_string(),
                    now,
                )?;
                let rec = CheckpointRecord {
                    checkpoint_id: cp_id,
                    thread_id: tid,
                    run_id: rid,
                    turn_id: trn,
                    label: lbl,
                    git_ref: gref,
                    seq_at_capture: seq,
                    safety_status: "safe".to_owned(),
                    rolled_back: false,
                    snapshot_json: snap,
                    created_at_ms: now,
                };
                Ok((rec, ev))
            })
            .await?;

        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::OrchestrationThread {
                thread_id: ev.thread_id.to_string(),
            },
            ev.tag.as_ref(),
            &ev,
        );
        Ok(rec)
    }

    /// Runs the auto-settle sweep across all eligible idle threads.
    pub async fn run_auto_settle_sweep(&self) -> Result<Vec<String>, OrchestrationError> {
        let now = now_ms();
        let settled_ids = self
            .store
            .write(move |conn| {
                let candidates: Vec<ThreadRecord> = {
                    let mut stmt = conn.prepare_cached(
                        "SELECT * FROM threads WHERE auto_settle = 1 AND archived = 0 AND settled = 0 AND pinned = 0",
                    )?;
                    stmt.query_map([], map_thread_row)?
                        .collect::<Result<Vec<_>, _>>()?
                };
                let mut settled = Vec::new();
                for t in candidates {
                    if is_auto_settle_eligible(&t, now) {
                        let seq = bump_seq(conn, &t.thread_id, now)?;
                        conn.execute(
                            "UPDATE threads SET settled = 1, settled_at_ms = ?1, updated_at_ms = ?1 WHERE thread_id = ?2",
                            params![now, t.thread_id],
                        )?;
                        let _ = emit_event(
                            conn,
                            &t.thread_id,
                            seq,
                            OrchestrationEventTag::ThreadSettled,
                            "",
                            &serde_json::json!({ "auto": true }).to_string(),
                            now,
                        )?;
                        settled.push(t.thread_id);
                    }
                }
                Ok(settled)
            })
            .await?;
        Ok(settled_ids)
    }

    /// Companion RPC: `threads.moveWorkspace`.
    pub async fn move_thread_workspace(
        &self,
        thread_id: &str,
        workspace_path: &str,
    ) -> Result<CommandOutcome, OrchestrationError> {
        self.dispatch_internal(
            &format!("move_ws_{}", Uuid::new_v4().simple()),
            InternalCommand::ThreadWorkspaceMove {
                thread_id: ThreadId::from(thread_id),
                workspace_path: workspace_path.to_owned(),
            },
        )
        .await
    }

    /// Companion RPC: `threadHandoff.start`.
    pub async fn handoff_start(
        &self,
        source_thread_id: &str,
        target_provider: &str,
        target_workspace: &str,
        summary_text: &str,
    ) -> Result<HandoffRecord, OrchestrationError> {
        let id = format!("hof_{}", Uuid::new_v4().simple());
        let src = source_thread_id.to_owned();
        let tp = target_provider.to_owned();
        let tw = target_workspace.to_owned();
        let sum = summary_text.to_owned();
        let now = now_ms();
        let rec = self
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO thread_handoffs (handoff_id, source_thread_id, target_thread_id, target_provider, target_workspace, status, summary_text, payload_json, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, '', ?3, ?4, 'pending', ?5, '{}', ?6, ?6)",
                    params![id, src, tp, tw, sum, now],
                )?;
                Ok(HandoffRecord {
                    handoff_id: id,
                    source_thread_id: src,
                    target_thread_id: String::new(),
                    target_provider: tp,
                    target_workspace: tw,
                    status: "pending".to_owned(),
                    summary_text: sum,
                    payload_json: "{}".to_owned(),
                    created_at_ms: now,
                    updated_at_ms: now,
                })
            })
            .await?;
        Ok(rec)
    }

    /// Companion RPC: `threadHandoff.adopt`.
    pub async fn handoff_adopt(
        &self,
        handoff_id: &str,
        target_thread_id: &str,
    ) -> Result<HandoffRecord, OrchestrationError> {
        let hid = handoff_id.to_owned();
        let ttid = target_thread_id.to_owned();
        let now = now_ms();
        let rec = self
            .store
            .write(move |conn| {
                let n = conn.execute(
                    "UPDATE thread_handoffs SET status = 'adopted', target_thread_id = ?1, updated_at_ms = ?2 WHERE handoff_id = ?3",
                    params![ttid, now, hid],
                )?;
                if n == 0 {
                    return Err(StoreError::NotFound(format!("handoff:{hid}")));
                }
                let r = conn.query_row(
                    "SELECT handoff_id, source_thread_id, target_thread_id, target_provider, target_workspace, status, summary_text, payload_json, created_at_ms, updated_at_ms
                     FROM thread_handoffs WHERE handoff_id = ?1",
                    [&hid],
                    |r| {
                        Ok(HandoffRecord {
                            handoff_id: r.get(0)?,
                            source_thread_id: r.get(1)?,
                            target_thread_id: r.get(2)?,
                            target_provider: r.get(3)?,
                            target_workspace: r.get(4)?,
                            status: r.get(5)?,
                            summary_text: r.get(6)?,
                            payload_json: r.get(7)?,
                            created_at_ms: r.get(8)?,
                            updated_at_ms: r.get(9)?,
                        })
                    },
                )?;
                Ok(r)
            })
            .await
            .map_err(|e| match e {
                StoreError::NotFound(_) => OrchestrationError::HandoffNotFound(handoff_id.to_owned()),
                other @ (StoreError::Sqlite(_)
                | StoreError::Io(_)
                | StoreError::WriterClosed
                | StoreError::Crypto(_)
                | StoreError::Invalid(_)) => OrchestrationError::Store(other),
            })?;
        Ok(rec)
    }

    /// Companion RPC: `threadHandoff.cancel`.
    pub async fn handoff_cancel(&self, handoff_id: &str) -> Result<bool, OrchestrationError> {
        let hid = handoff_id.to_owned();
        let now = now_ms();
        let changed = self
            .store
            .write(move |conn| {
                let n = conn.execute(
                    "UPDATE thread_handoffs SET status = 'cancelled', updated_at_ms = ?1 WHERE handoff_id = ?2",
                    params![now, hid],
                )?;
                Ok(n > 0)
            })
            .await?;
        Ok(changed)
    }

    /// Companion RPC: `threadHandoff.options`.
    pub async fn handoff_options(
        &self,
        source_thread_id: &str,
    ) -> Result<Vec<HandoffRecord>, OrchestrationError> {
        let src = source_thread_id.to_owned();
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT handoff_id, source_thread_id, target_thread_id, target_provider, target_workspace, status, summary_text, payload_json, created_at_ms, updated_at_ms
                     FROM thread_handoffs WHERE source_thread_id = ?1 ORDER BY updated_at_ms DESC",
                )?;
                let out = stmt
                    .query_map([&src], |r| {
                        Ok(HandoffRecord {
                            handoff_id: r.get(0)?,
                            source_thread_id: r.get(1)?,
                            target_thread_id: r.get(2)?,
                            target_provider: r.get(3)?,
                            target_workspace: r.get(4)?,
                            status: r.get(5)?,
                            summary_text: r.get(6)?,
                            payload_json: r.get(7)?,
                            created_at_ms: r.get(8)?,
                            updated_at_ms: r.get(9)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Companion RPC: `secrets.storePasted` — encrypts secret directly in `Store::vault`.
    pub async fn secrets_store_pasted(
        &self,
        key: &str,
        plaintext: &str,
    ) -> Result<(), OrchestrationError> {
        self.store.set_secret(key, plaintext).await?;
        Ok(())
    }

    /// Companion RPC: `secrets.answerRequest` — records answer in vault and resolves pending request.
    pub async fn secrets_answer_request(
        &self,
        thread_id: &str,
        request_id: &str,
        secret_key: &str,
        plaintext: &str,
    ) -> Result<CommandOutcome, OrchestrationError> {
        self.store.set_secret(secret_key, plaintext).await?;
        self.dispatch_command(OrchestrationCommandEnvelope {
            command_id: falq_types::CommandId::generate(),
            thread_id: Some(ThreadId::from(thread_id)),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::RuntimeRequestRespond {
                thread_id: ThreadId::from(thread_id),
                request_id: request_id.to_owned(),
                decision: "secret_provided".to_owned(),
                payload_json: Some(serde_json::json!({ "secretKey": secret_key }).to_string()),
            },
        })
        .await
    }

    /// Companion RPC: `agentFeedback.answerRequest`.
    pub async fn agent_feedback_answer_request(
        &self,
        thread_id: &str,
        request_id: &str,
        decision: &str,
        comment: &str,
    ) -> Result<AgentFeedbackRecord, OrchestrationError> {
        let id = format!("fbk_{}", Uuid::new_v4().simple());
        let tid = thread_id.to_owned();
        let rid = request_id.to_owned();
        let dec = decision.to_owned();
        let cmt = comment.to_owned();
        let now = now_ms();
        let rec = self
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO agent_feedback (feedback_id, thread_id, request_id, decision, comment, payload_json, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, '{}', ?6)",
                    params![id, tid, rid, dec, cmt, now],
                )?;
                Ok(AgentFeedbackRecord {
                    feedback_id: id,
                    thread_id: tid,
                    request_id: rid,
                    decision: dec,
                    comment: cmt,
                    payload_json: "{}".to_owned(),
                    created_at_ms: now,
                })
            })
            .await?;
        Ok(rec)
    }

    /// Companion RPC: `agentSessions.scan`.
    pub async fn agent_sessions_scan(
        &self,
        provider_id: Option<&str>,
    ) -> Result<Vec<AgentSessionRecord>, OrchestrationError> {
        let pid = provider_id.map(str::to_owned);
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT session_id, provider_id, external_id, thread_id, workspace_path, title, imported, metadata_json, discovered_at_ms, imported_at_ms
                     FROM agent_sessions WHERE (?1 IS NULL OR provider_id = ?1) ORDER BY discovered_at_ms DESC",
                )?;
                let out = stmt
                    .query_map(params![pid], |r| {
                        Ok(AgentSessionRecord {
                            session_id: r.get(0)?,
                            provider_id: r.get(1)?,
                            external_id: r.get(2)?,
                            thread_id: r.get(3)?,
                            workspace_path: r.get(4)?,
                            title: r.get(5)?,
                            imported: r.get::<_, i64>(6)? != 0,
                            metadata_json: r.get(7)?,
                            discovered_at_ms: r.get(8)?,
                            imported_at_ms: r.get(9)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Companion RPC: `agentSessions.import`.
    pub async fn agent_sessions_import(
        &self,
        provider_id: &str,
        external_id: &str,
        workspace_path: &str,
        title: &str,
    ) -> Result<AgentSessionRecord, OrchestrationError> {
        let sid = format!("ses_{}", Uuid::new_v4().simple());
        let tid = ThreadId::generate().as_str().to_owned();
        let pid = provider_id.to_owned();
        let eid = external_id.to_owned();
        let ws = workspace_path.to_owned();
        let t = title.to_owned();
        let now = now_ms();
        let rec = self
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO threads (thread_id, title, provider_id, workspace_path, status, work_state, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, 'idle', 'idle', ?5, ?5)",
                    params![tid, t, pid, ws, now],
                )?;
                conn.execute(
                    "INSERT INTO agent_sessions (session_id, provider_id, external_id, thread_id, workspace_path, title, imported, metadata_json, discovered_at_ms, imported_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, '{}', ?7, ?7)",
                    params![sid, pid, eid, tid, ws, t, now],
                )?;
                Ok(AgentSessionRecord {
                    session_id: sid,
                    provider_id: pid,
                    external_id: eid,
                    thread_id: tid,
                    workspace_path: ws,
                    title: t,
                    imported: true,
                    metadata_json: "{}".to_owned(),
                    discovered_at_ms: now,
                    imported_at_ms: now,
                })
            })
            .await?;
        Ok(rec)
    }

    /// Companion RPC: `attachments.createUploadUrl`.
    pub async fn attachments_create_upload_url(
        &self,
        thread_id: &str,
        filename: &str,
        mime_type: &str,
        size_bytes: i64,
    ) -> Result<AttachmentClaimRecord, OrchestrationError> {
        let claim_id = format!("att_{}", Uuid::new_v4().simple());
        let upload_token = format!("upl_{}", Uuid::new_v4().simple());
        let tid = thread_id.to_owned();
        let fname = filename.to_owned();
        let mime = mime_type.to_owned();
        let now = now_ms();
        let rec = self
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO attachments_claims (claim_id, thread_id, blob_id, filename, mime_type, size_bytes, upload_token, status, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, '', ?3, ?4, ?5, ?6, 'pending', ?7, ?7)",
                    params![claim_id, tid, fname, mime, size_bytes, upload_token, now],
                )?;
                Ok(AttachmentClaimRecord {
                    claim_id,
                    thread_id: tid,
                    blob_id: String::new(),
                    filename: fname,
                    mime_type: mime,
                    size_bytes,
                    upload_token,
                    status: "pending".to_owned(),
                    created_at_ms: now,
                    updated_at_ms: now,
                })
            })
            .await?;
        Ok(rec)
    }

    /// Companion RPC: `attachments.delete`.
    pub async fn attachments_delete(&self, claim_id: &str) -> Result<bool, OrchestrationError> {
        let id = claim_id.to_owned();
        let removed = self
            .store
            .write(move |conn| {
                let n = conn.execute("DELETE FROM attachments_claims WHERE claim_id = ?1", [&id])?;
                Ok(n > 0)
            })
            .await?;
        Ok(removed)
    }
}

struct AppliedTx {
    thread_id: String,
    seq: i64,
    work_state: WorkState,
    result_json: String,
    events: Vec<OrchestrationEvent>,
}

fn requested_command_modes(
    cmd: &OrchestrationCommand,
    default_limit: DispatchModeLimit,
) -> Option<DispatchModeLimit> {
    match cmd {
        OrchestrationCommand::ThreadCreate {
            runtime_mode,
            interaction_mode,
            ..
        }
        | OrchestrationCommand::DelegatedTaskRequest {
            runtime_mode,
            interaction_mode,
            ..
        } => Some(DispatchModeLimit {
            runtime_mode: runtime_mode.unwrap_or_default(),
            interaction_mode: interaction_mode.unwrap_or_default(),
        }),
        OrchestrationCommand::ThreadRuntimeModeSet { runtime_mode, .. } => {
            Some(DispatchModeLimit {
                runtime_mode: *runtime_mode,
                interaction_mode: default_limit.interaction_mode,
            })
        }
        OrchestrationCommand::ThreadInteractionModeSet {
            interaction_mode, ..
        } => Some(DispatchModeLimit {
            runtime_mode: default_limit.runtime_mode,
            interaction_mode: *interaction_mode,
        }),
        OrchestrationCommand::ThreadStop { .. }
        | OrchestrationCommand::ThreadArchive { .. }
        | OrchestrationCommand::ThreadGuestShareClose { .. }
        | OrchestrationCommand::ThreadGuestMessageDismiss { .. }
        | OrchestrationCommand::ThreadUnarchive { .. }
        | OrchestrationCommand::ThreadDelete { .. }
        | OrchestrationCommand::ThreadSettle { .. }
        | OrchestrationCommand::ThreadAutoSettle { .. }
        | OrchestrationCommand::ThreadUnsettle { .. }
        | OrchestrationCommand::ThreadSnooze { .. }
        | OrchestrationCommand::ThreadUnsnooze { .. }
        | OrchestrationCommand::ThreadAutoSettleSet { .. }
        | OrchestrationCommand::ThreadPin { .. }
        | OrchestrationCommand::ThreadUnpin { .. }
        | OrchestrationCommand::ThreadTagSet { .. }
        | OrchestrationCommand::ThreadGroupSet { .. }
        | OrchestrationCommand::ThreadToolOverridesSet { .. }
        | OrchestrationCommand::ThreadPinReorder { .. }
        | OrchestrationCommand::ThreadActiveReorder { .. }
        | OrchestrationCommand::ThreadVisit { .. }
        | OrchestrationCommand::ThreadMarkUnread { .. }
        | OrchestrationCommand::ThreadMetadataUpdate { .. }
        | OrchestrationCommand::ThreadPullRequestLink { .. }
        | OrchestrationCommand::ThreadPullRequestUnlink { .. }
        | OrchestrationCommand::ThreadPullRequestLinkSync { .. }
        | OrchestrationCommand::ThreadIssueLink { .. }
        | OrchestrationCommand::ThreadIssueUnlink { .. }
        | OrchestrationCommand::ThreadPullRequestWatch { .. }
        | OrchestrationCommand::ThreadPullRequestSync { .. }
        | OrchestrationCommand::ThreadTitleRegenerationComplete { .. }
        | OrchestrationCommand::ThreadModelSelectionSet { .. }
        | OrchestrationCommand::ProviderSessionDetach { .. }
        | OrchestrationCommand::MessageDispatch { .. }
        | OrchestrationCommand::PreparedRunRelease { .. }
        | OrchestrationCommand::NotificationDeliveryAccept { .. }
        | OrchestrationCommand::PreparedRunProgress { .. }
        | OrchestrationCommand::PreparedRunFail { .. }
        | OrchestrationCommand::PreparedRunRetry { .. }
        | OrchestrationCommand::SubagentStop { .. }
        | OrchestrationCommand::RunInterrupt { .. }
        | OrchestrationCommand::QueuedMessagePromoteToSteer { .. }
        | OrchestrationCommand::QueueResume { .. }
        | OrchestrationCommand::QueuedRunStart { .. }
        | OrchestrationCommand::QueuedRunReorder { .. }
        | OrchestrationCommand::QueuedRunCancel { .. }
        | OrchestrationCommand::QueuedRunEdit { .. }
        | OrchestrationCommand::RuntimeRequestRespond { .. }
        | OrchestrationCommand::ThreadUserInputDismiss { .. }
        | OrchestrationCommand::CheckpointRollback { .. }
        | OrchestrationCommand::ThreadFork { .. }
        | OrchestrationCommand::ThreadMergeBack { .. }
        | OrchestrationCommand::DelegatedTaskWakePolicy { .. }
        | OrchestrationCommand::DelegatedTaskCompletionDeliveryAcknowledge { .. }
        | OrchestrationCommand::DelegatedTaskCompletionDeliveryDispose { .. }
        | OrchestrationCommand::ThreadCreatedRecord { .. }
        | OrchestrationCommand::ProviderSwitch { .. } => None,
    }
}

fn check_command_mode_limit(
    thread_id: &ThreadId,
    cmd: &OrchestrationCommand,
    limit: DispatchModeLimit,
) -> Result<(), OrchestrationError> {
    if let Some(req) = requested_command_modes(cmd, limit)
        && let Some(axis) = exceeded_dispatch_mode_limit(limit, req)
    {
        return match axis {
            ModeLimitAxis::Runtime => Err(OrchestrationError::RuntimeModeRefused {
                thread_id: thread_id.as_str().to_owned(),
                requested: req.runtime_mode,
                ceiling: limit.runtime_mode,
            }),
            ModeLimitAxis::Interaction => Err(OrchestrationError::InteractionModeRefused {
                thread_id: thread_id.as_str().to_owned(),
                requested: req.interaction_mode,
                ceiling: limit.interaction_mode,
            }),
        };
    }
    Ok(())
}

fn check_command_ceiling(
    thread_id: &ThreadId,
    cmd: &OrchestrationCommand,
    ceiling: RuntimeMode,
) -> Result<(), OrchestrationError> {
    let default_limit = DispatchModeLimit {
        runtime_mode: ceiling,
        interaction_mode: InteractionMode::Default,
    };
    if let Some(req) = requested_command_modes(cmd, default_limit)
        && req.runtime_mode.rank() > ceiling.rank()
    {
        return Err(OrchestrationError::RuntimeModeRefused {
            thread_id: thread_id.as_str().to_owned(),
            requested: req.runtime_mode,
            ceiling,
        });
    }
    Ok(())
}

fn check_expected_seq(
    conn: &Connection,
    thread_id: &str,
    expected_seq: Option<i64>,
) -> Result<(), StoreError> {
    if let Some(expected) = expected_seq {
        let actual: i64 = conn
            .query_row(
                "SELECT last_seq FROM threads WHERE thread_id = ?1 LIMIT 1",
                [thread_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0);
        if actual != expected {
            return Err(StoreError::Invalid(format!(
                "seq_conflict:{thread_id}:{expected}:{actual}"
            )));
        }
    }
    Ok(())
}

fn bump_seq(conn: &Connection, thread_id: &str, now: i64) -> Result<i64, StoreError> {
    let next: i64 = conn
        .query_row(
            "SELECT MAX(
                COALESCE((SELECT MAX(seq) FROM thread_events WHERE thread_id = ?1), 0),
                COALESCE((SELECT last_seq FROM threads WHERE thread_id = ?1), 0)
             ) + 1",
            [thread_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(1);
    conn.execute(
        "UPDATE threads SET last_seq = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
        params![next, now, thread_id],
    )?;
    Ok(next)
}

fn emit_event(
    conn: &Connection,
    thread_id: &str,
    seq: i64,
    tag: OrchestrationEventTag,
    command_id: &str,
    payload_json: &str,
    now: i64,
) -> Result<OrchestrationEvent, StoreError> {
    let event_id = format!("evt_{}", Uuid::new_v4().simple());
    conn.execute(
        "INSERT INTO thread_events (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            event_id,
            thread_id,
            seq,
            tag.as_ref(),
            command_id,
            payload_json,
            now
        ],
    )?;
    Ok(OrchestrationEvent {
        event_id,
        thread_id: ThreadId::from(thread_id),
        seq,
        tag,
        command_id: command_id.to_owned(),
        payload_json: payload_json.to_owned(),
        created_at_ms: now,
    })
}

fn index_fts(
    conn: &Connection,
    thread_id: &str,
    event_id: &str,
    heading: &str,
    body: &str,
) -> Result<(), StoreError> {
    if is_attachment_placeholder(body) {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO session_events_fts (thread_id, event_id, heading, body) VALUES (?1, ?2, ?3, ?4)",
        params![thread_id, event_id, heading, body],
    )?;
    Ok(())
}

fn apply_client_command(
    conn: &mut Connection,
    cmd_id: &str,
    fallback_tid: &ThreadId,
    expected_seq: Option<i64>,
    cmd: &OrchestrationCommand,
    now: i64,
) -> Result<AppliedTx, StoreError> {
    let mut events = Vec::new();
    let tid = fallback_tid.as_str().to_owned();

    // Exhaustive match over ALL 60 OrchestrationCommand variants — zero wildcards!
    let (out_tid, seq, ws, result_json) = match cmd {
        OrchestrationCommand::ThreadCreate {
            thread_id,
            project_id,
            parent_thread_id,
            role,
            target,
            title,
            runtime_mode,
            interaction_mode,
            provider_id,
            model_id,
            workspace_path,
            branch_name,
            worktree_path,
            initial_prompt,
        } => {
            let new_tid = thread_id
                .as_ref()
                .map(|t| t.as_str().to_owned())
                .unwrap_or_else(|| tid.clone());
            let parent_id = parent_thread_id
                .as_ref()
                .map(|p| p.as_str().to_owned())
                .unwrap_or_default();
            // Monotonic clamping: child threads may never loosen parent's RuntimeMode/InteractionMode.
            let (mut rt_mode, mut int_mode) = (
                runtime_mode.unwrap_or_default(),
                interaction_mode.unwrap_or_default(),
            );
            if !parent_id.is_empty()
                && let Some((p_rt, p_int)) = conn
                    .query_row(
                        "SELECT runtime_mode, interaction_mode FROM threads WHERE thread_id = ?1 LIMIT 1",
                        [&parent_id],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?
            {
                let parent_rt = p_rt.parse::<RuntimeMode>().unwrap_or_default();
                let parent_int = p_int.parse::<InteractionMode>().unwrap_or_default();
                rt_mode = rt_mode.clamp(parent_rt);
                int_mode = int_mode.clamp(parent_int);
            }
            let (resolved_title, is_placeholder) = match (title.as_deref(), initial_prompt.as_deref()) {
                (Some(t), _) if !t.trim().is_empty() => (t.trim().to_owned(), is_placeholder_thread_title(t)),
                (_, Some(p)) if !p.trim().is_empty() => (generate_auto_title(p, 60), false),
                _ => (placeholder_thread_title("Workspace", 0), true),
            };
            conn.execute(
                "INSERT INTO threads (
                    thread_id, project_id, parent_thread_id, role, target, title, title_is_placeholder,
                    status, work_state, runtime_mode, interaction_mode, provider_id, model_id,
                    workspace_path, branch_name, worktree_path, last_seq, created_at_ms, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'idle', 'idle', ?8, ?9, ?10, ?11, ?12, ?13, ?14, 1, ?15, ?15)",
                params![
                    new_tid,
                    project_id.as_ref().map(|p| p.as_str()).unwrap_or(""),
                    parent_id,
                    role.as_deref().unwrap_or("primary"),
                    target.as_deref().unwrap_or(""),
                    resolved_title,
                    i64::from(is_placeholder),
                    rt_mode.as_ref(),
                    int_mode.as_ref(),
                    provider_id.as_deref().unwrap_or(""),
                    model_id.as_deref().unwrap_or(""),
                    workspace_path.as_deref().unwrap_or(""),
                    branch_name.as_deref().unwrap_or(""),
                    worktree_path.as_deref().unwrap_or(""),
                    now
                ],
            )?;
            let ev = emit_event(
                conn,
                &new_tid,
                1,
                OrchestrationEventTag::ThreadCreated,
                cmd_id,
                &serde_json::json!({ "title": resolved_title, "runtimeMode": rt_mode, "interactionMode": int_mode }).to_string(),
                now,
            )?;
            if let Some(prompt) = initial_prompt
                && !prompt.trim().is_empty()
            {
                let _ = index_fts(conn, &new_tid, &ev.event_id, &resolved_title, prompt);
            }
            events.push(ev);
            (new_tid, 1, WorkState::Idle, serde_json::json!({ "title": resolved_title }).to_string())
        }
        OrchestrationCommand::ThreadStop { thread_id, reason } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET status = 'stopped', work_state = 'idle', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::RunUpdated,
                cmd_id,
                &serde_json::json!({ "status": "stopped", "reason": reason }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, WorkState::Idle, r#"{"status":"stopped"}"#.to_owned())
        }
        OrchestrationCommand::ThreadArchive { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET archived = 1, archived_at_ms = ?1, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadArchived,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadUnarchive { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET archived = 0, archived_at_ms = 0, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadUnarchived,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadDelete { thread_id } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let ev = emit_event(conn, t, seq, OrchestrationEventTag::ThreadDeleted, cmd_id, "{}", now)?;
            conn.execute("DELETE FROM threads WHERE thread_id = ?1", [t])?;
            events.push(ev);
            (t.to_owned(), seq, WorkState::Idle, r#"{"deleted":true}"#.to_owned())
        }
        OrchestrationCommand::ThreadSettle { thread_id }
        | OrchestrationCommand::ThreadAutoSettle { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET settled = 1, settled_at_ms = ?1, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadSettled,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadUnsettle { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET settled = 0, settled_at_ms = 0, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadUnsettled,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadSnooze {
            thread_id,
            until_ms,
            snoozed_until,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let effective_until = if *until_ms > 0 {
                *until_ms
            } else {
                snoozed_until
                    .as_deref()
                    .and_then(|s| s.parse::<jiff::Timestamp>().ok())
                    .map(|ts| ts.as_millisecond())
                    .unwrap_or(now + 3_600_000)
            };
            conn.execute(
                "UPDATE threads SET snoozed_until_ms = ?1, snoozed_at_ms = ?2, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![effective_until, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadSnoozed,
                cmd_id,
                &serde_json::json!({ "untilMs": effective_until, "snoozedUntil": snoozed_until }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadUnsnooze { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET snoozed_until_ms = 0, snoozed_at_ms = 0, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadUnsnoozed,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadAutoSettleSet { thread_id, enabled } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET auto_settle = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![i64::from(*enabled), now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadAutoSettleSet,
                cmd_id,
                &serde_json::json!({ "enabled": enabled }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadPin { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET pinned = 1, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadPinned,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadUnpin { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET pinned = 0, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadUnpinned,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadTagSet {
            thread_id,
            tags,
            tag,
            tagged,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let final_tags: Vec<String> = if let Some(single_tag) = tag.as_deref() {
                let mut existing: Vec<String> = conn
                    .query_row(
                        "SELECT tags_json FROM threads WHERE thread_id = ?1",
                        params![t],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .and_then(|raw| serde_json::from_str(&raw).ok())
                    .unwrap_or_default();
                if tagged.unwrap_or(true) {
                    if !existing.iter().any(|x| x == single_tag) {
                        existing.push(single_tag.to_owned());
                    }
                } else {
                    existing.retain(|x| x != single_tag);
                }
                existing
            } else {
                tags.clone()
            };
            let tags_json = serde_json::to_string(&final_tags).unwrap_or_else(|_| "[]".to_owned());
            conn.execute(
                "UPDATE threads SET tags_json = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![tags_json, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadTagsUpdated,
                cmd_id,
                &tags_json,
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadGroupSet { thread_id, group_id } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET group_id = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![group_id.as_deref().unwrap_or(""), now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadMetadataUpdated,
                cmd_id,
                &serde_json::json!({ "groupId": group_id }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadToolOverridesSet {
            thread_id,
            overrides_json,
            tool_overrides,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let effective_json = if let Some(val) = tool_overrides {
                serde_json::to_string(val).unwrap_or_else(|_| "{}".to_owned())
            } else if !overrides_json.is_empty() {
                overrides_json.clone()
            } else {
                "{}".to_owned()
            };
            conn.execute(
                "UPDATE threads SET tool_overrides_json = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![effective_json, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadToolOverridesUpdated,
                cmd_id,
                &effective_json,
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadPinReorder {
            thread_id,
            order,
            order_key,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET pin_order = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![order, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadPinReordered,
                cmd_id,
                &serde_json::json!({ "order": order, "orderKey": order_key }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadActiveReorder {
            thread_id,
            order,
            order_key,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET active_order = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![order, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadActiveReordered,
                cmd_id,
                &serde_json::json!({ "order": order, "orderKey": order_key }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadVisit { thread_id } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET unread = 0, last_visited_ms = ?1, updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadVisitRecorded,
                cmd_id,
                &serde_json::json!({ "visitedAtMs": now }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, WorkState::Idle, "{}".to_owned())
        }
        OrchestrationCommand::ThreadMarkUnread { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET unread = 1, updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadMarkedUnread,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadMetadataUpdate {
            thread_id,
            title,
            metadata_json,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            if let Some(new_title) = title {
                conn.execute(
                    "UPDATE threads SET title = ?1, title_is_placeholder = 0, updated_at_ms = ?2 WHERE thread_id = ?3",
                    params![new_title, now, t],
                )?;
            }
            if let Some(meta) = metadata_json {
                conn.execute(
                    "UPDATE threads SET metadata_json = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                    params![meta, now, t],
                )?;
            }
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadMetadataUpdated,
                cmd_id,
                &serde_json::json!({ "title": title, "metadataJson": metadata_json }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadTitleRegenerationComplete { thread_id, title } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET title = ?1, title_is_placeholder = 0, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![title, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadMetadataUpdated,
                cmd_id,
                &serde_json::json!({ "title": title }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadPullRequestLink {
            thread_id,
            pr_url,
            pr_state,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET pr_url = ?1, pr_state = ?2, updated_at_ms = ?3 WHERE thread_id = ?4",
                params![pr_url, pr_state.as_deref().unwrap_or("open"), now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadPullRequestLinkUpdated,
                cmd_id,
                &serde_json::json!({ "prUrl": pr_url, "prState": pr_state }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadPullRequestUnlink { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET pr_url = '', pr_state = '', updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadPullRequestLinkUpdated,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadPullRequestLinkSync {
            thread_id,
            pr_url,
            pr_state,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET pr_url = ?1, pr_state = ?2, updated_at_ms = ?3 WHERE thread_id = ?4",
                params![pr_url, pr_state, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadPullRequestSynced,
                cmd_id,
                &serde_json::json!({ "prUrl": pr_url, "prState": pr_state }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadPullRequestWatch { thread_id, enabled } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadPullRequestSynced,
                cmd_id,
                &serde_json::json!({ "watch": enabled }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadPullRequestSync { thread_id, pr_state } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            if let Some(st) = pr_state {
                conn.execute(
                    "UPDATE threads SET pr_state = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                    params![st, now, t],
                )?;
            }
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadPullRequestSynced,
                cmd_id,
                &serde_json::json!({ "prState": pr_state }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadIssueLink {
            thread_id,
            issue_url,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET issue_url = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![issue_url, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadIssueSynced,
                cmd_id,
                &serde_json::json!({ "issueUrl": issue_url }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadIssueUnlink { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET issue_url = '', updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadIssueSynced,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadRuntimeModeSet {
            thread_id,
            runtime_mode,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET runtime_mode = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![runtime_mode.as_ref(), now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadRuntimeModeUpdated,
                cmd_id,
                &serde_json::json!({ "runtimeMode": runtime_mode }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadInteractionModeSet {
            thread_id,
            interaction_mode,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            conn.execute(
                "UPDATE threads SET interaction_mode = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![interaction_mode.as_ref(), now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadInteractionModeUpdated,
                cmd_id,
                &serde_json::json!({ "interactionMode": interaction_mode }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadModelSelectionSet {
            thread_id,
            provider_id,
            model_id,
            model_selection,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let eff_provider = if !provider_id.is_empty() {
                provider_id.as_str()
            } else {
                model_selection
                    .as_ref()
                    .and_then(|m| {
                        m.get("instanceId")
                            .or_else(|| m.get("providerInstanceId"))
                            .or_else(|| m.get("provider"))
                            .and_then(serde_json::Value::as_str)
                    })
                    .unwrap_or("")
            };
            let eff_model = if !model_id.is_empty() {
                model_id.as_str()
            } else {
                model_selection
                    .as_ref()
                    .and_then(|m| m.get("model").and_then(serde_json::Value::as_str))
                    .unwrap_or("")
            };
            conn.execute(
                "UPDATE threads SET provider_id = ?1, model_id = ?2, updated_at_ms = ?3 WHERE thread_id = ?4",
                params![eff_provider, eff_model, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadModelSelectionUpdated,
                cmd_id,
                &serde_json::json!({ "providerId": eff_provider, "modelId": eff_model }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ProviderSwitch {
            thread_id,
            provider_id,
            model_id,
            model_selection,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let eff_provider = if !provider_id.is_empty() {
                provider_id.as_str()
            } else {
                model_selection
                    .as_ref()
                    .and_then(|m| {
                        m.get("instanceId")
                            .or_else(|| m.get("providerInstanceId"))
                            .or_else(|| m.get("provider"))
                            .and_then(serde_json::Value::as_str)
                    })
                    .unwrap_or("")
            };
            let eff_model = if !model_id.is_empty() {
                model_id.as_str()
            } else {
                model_selection
                    .as_ref()
                    .and_then(|m| m.get("model").and_then(serde_json::Value::as_str))
                    .unwrap_or("")
            };
            conn.execute(
                "UPDATE threads SET provider_id = ?1, model_id = ?2, updated_at_ms = ?3 WHERE thread_id = ?4",
                params![eff_provider, eff_model, now, t],
            )?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ThreadProviderSwitched,
                cmd_id,
                &serde_json::json!({ "providerId": eff_provider, "modelId": eff_model }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ProviderSessionDetach { thread_id, reason } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::ProviderSessionDetached,
                cmd_id,
                &serde_json::json!({ "reason": reason }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::MessageDispatch {
            thread_id,
            text,
            mode,
            target_run_id,
            attachment_ids,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            let seq = bump_seq(conn, t, now)?;
            let next_ord: i64 = conn.query_row(
                "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turns WHERE thread_id = ?1",
                [t],
                |r| r.get(0),
            )?;
            let turn_id = format!("trn_{}", Uuid::new_v4().simple());
            let (turn_status, thread_status, new_ws) = match mode {
                DispatchMode::Send | DispatchMode::Steer | DispatchMode::PlanApprove => {
                    ("running", "running", WorkState::Working)
                }
                DispatchMode::Queue => ("queued", "idle", WorkState::Idle),
                DispatchMode::Interrupt => ("interrupted_start", "running", WorkState::Working),
            };
            conn.execute(
                "INSERT INTO turns (turn_id, thread_id, run_id, ordinal, role, dispatch_mode, status, prompt_text, queue_order, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, 'user', ?5, ?6, ?7, ?4, ?8, ?8)",
                params![
                    turn_id,
                    t,
                    target_run_id.as_ref().map(|r| r.as_str()).unwrap_or(""),
                    next_ord,
                    mode.as_ref(),
                    turn_status,
                    text,
                    now
                ],
            )?;
            let item_id = format!("itm_{}", Uuid::new_v4().simple());
            let is_placeholder = is_attachment_placeholder(text);
            conn.execute(
                "INSERT INTO turn_items (item_id, thread_id, turn_id, ordinal, item_kind, status, heading, body_text, payload_json, is_attachment_placeholder, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, 1, 'user_message', 'completed', 'Prompt', ?4, ?5, ?6, ?7, ?7)",
                params![
                    item_id,
                    t,
                    turn_id,
                    text,
                    serde_json::json!({ "attachments": attachment_ids }).to_string(),
                    i64::from(is_placeholder),
                    now
                ],
            )?;
            // Auto-title placeholder threads on first non-empty user message.
            let current_title: Option<(String, i64)> = conn
                .query_row(
                    "SELECT title, title_is_placeholder FROM threads WHERE thread_id = ?1 LIMIT 1",
                    [t],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((cur_title, is_ph)) = current_title
                && (is_ph != 0 || is_placeholder_thread_title(&cur_title))
                && !is_placeholder
            {
                let auto_title = generate_auto_title(text, 60);
                conn.execute(
                    "UPDATE threads SET title = ?1, title_is_placeholder = 0 WHERE thread_id = ?2",
                    params![auto_title, t],
                )?;
            }
            if !matches!(mode, DispatchMode::Queue) {
                conn.execute(
                    "UPDATE threads SET status = ?1, work_state = ?2, updated_at_ms = ?3 WHERE thread_id = ?4",
                    params![thread_status, new_ws.as_ref(), now, t],
                )?;
            }
            let ev = emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::MessageUpdated,
                cmd_id,
                &serde_json::json!({ "turnId": turn_id, "mode": mode, "status": turn_status }).to_string(),
                now,
            )?;
            let _ = index_fts(conn, t, &ev.event_id, "user_message", text);
            events.push(ev);
            (
                t.to_owned(),
                seq,
                new_ws,
                serde_json::json!({ "turnId": turn_id, "itemId": item_id, "mode": mode }).to_string(),
            )
        }
        OrchestrationCommand::ThreadFork {
            source_thread_id,
            child_thread_id,
            from_run_id,
            title,
            is_side_chat,
        } => {
            let src = source_thread_id.as_str();
            let child_id = child_thread_id
                .as_ref()
                .map(|c| c.as_str().to_owned())
                .unwrap_or_else(|| ThreadId::generate().as_str().to_owned());
            let parent_row: Option<(String, String, String, String, String)> = conn
                .query_row(
                    "SELECT title, runtime_mode, interaction_mode, provider_id, workspace_path
                     FROM threads WHERE thread_id = ?1 LIMIT 1",
                    [src],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?;
            let (p_title, p_rt, p_int, p_prov, p_ws) = parent_row
                .unwrap_or_else(|| ("Thread".to_owned(), "auto".to_owned(), "default".to_owned(), String::new(), String::new()));
            let child_title = title
                .clone()
                .unwrap_or_else(|| if *is_side_chat { format!("/btw {p_title}") } else { format!("{p_title} (fork)") });
                conn.execute(
                "INSERT INTO threads (thread_id, project_id, parent_thread_id, forked_from_run, role, title, status, work_state, runtime_mode, interaction_mode, provider_id, workspace_path, last_seq, created_at_ms, updated_at_ms)
                 VALUES (?1, COALESCE((SELECT project_id FROM threads WHERE thread_id = ?2), 'default'), ?2, ?3, ?4, ?5, 'idle', 'idle', ?6, ?7, ?8, ?9, 1, ?10, ?10)",
                params![
                    child_id,
                    src,
                    from_run_id.as_ref().map(|r| r.as_str()).unwrap_or(""),
                    if *is_side_chat { "side_chat" } else { "fork" },
                    child_title,
                    p_rt,
                    p_int,
                    p_prov,
                    p_ws,
                    now
                ],
            )?;
            // For branched threads (non-side-chat), copy parent conversation turns (up to
            // `from_run_id` if specified) so the branch opens with full history instead of empty.
            if !*is_side_chat {
                let cutoff_ordinal: Option<i64> = if let Some(fr) = from_run_id {
                    conn.query_row(
                        "SELECT ordinal FROM turns WHERE thread_id = ?1 AND turn_id = ?2 LIMIT 1",
                        params![src, fr.as_str()],
                        |r| r.get(0),
                    )
                    .optional()?
                } else {
                    None
                };
                let mut parent_turns = Vec::new();
                {
                    let mut stmt = conn.prepare(
                        "SELECT ordinal, role, dispatch_mode, status, prompt_text, output_text, queue_order, created_at_ms, updated_at_ms, completed_at_ms
                         FROM turns
                         WHERE thread_id = ?1
                         ORDER BY ordinal ASC",
                    )?;
                    let rows = stmt.query_map(params![src], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, i64>(6)?,
                            r.get::<_, i64>(7)?,
                            r.get::<_, i64>(8)?,
                            r.get::<_, i64>(9)?,
                        ))
                    })?;
                    for row in rows {
                        let rec = row?;
                        if cutoff_ordinal.is_some_and(|cut| rec.0 > cut) {
                            break;
                        }
                        parent_turns.push(rec);
                    }
                }
                for (ord, role_s, dmode, st, prompt_s, output_s, qord, c_ms, u_ms, comp_ms) in parent_turns {
                    let copied_turn_id = format!("trn_{}", Uuid::new_v4().simple());
                    conn.execute(
                        "INSERT INTO turns (turn_id, thread_id, run_id, ordinal, role, dispatch_mode, status, prompt_text, output_text, queue_order, created_at_ms, updated_at_ms, completed_at_ms)
                         VALUES (?1, ?2, ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                        params![copied_turn_id, child_id, ord, role_s, dmode, st, prompt_s, output_s, qord, c_ms, u_ms, comp_ms],
                    )?;
                }
            }
            let seq = bump_seq(conn, src, now)?;
            if *is_side_chat {
                let sc_id = format!("sch_{}", Uuid::new_v4().simple());
                conn.execute(
                    "INSERT INTO side_chats (side_chat_id, parent_thread_id, child_thread_id, trigger_kind, status, created_at_ms)
                     VALUES (?1, ?2, ?3, 'btw', 'open', ?4)",
                    params![sc_id, src, child_id, now],
                )?;
                events.push(emit_event(
                    conn,
                    src,
                    seq,
                    OrchestrationEventTag::SideChatCreated,
                    cmd_id,
                    &serde_json::json!({ "sideChatId": sc_id, "childThreadId": child_id }).to_string(),
                    now,
                )?);
            } else {
                events.push(emit_event(
                    conn,
                    src,
                    seq,
                    OrchestrationEventTag::ContextTransferCreated,
                    cmd_id,
                    &serde_json::json!({ "childThreadId": child_id }).to_string(),
                    now,
                )?);
            }
            (
                src.to_owned(),
                seq,
                current_ws(conn, src),
                serde_json::json!({ "childThreadId": child_id, "isSideChat": is_side_chat }).to_string(),
            )
        }
        OrchestrationCommand::ThreadMergeBack {
            parent_thread_id,
            child_thread_id,
            summary,
        } => {
            let parent = parent_thread_id.as_str();
            let child = child_thread_id.as_str();
            let seq = bump_seq(conn, parent, now)?;
            conn.execute(
                "UPDATE side_chats SET status = 'merged', merged_summary = ?1, merged_at_ms = ?2
                 WHERE parent_thread_id = ?3 AND child_thread_id = ?4",
                params![summary, now, parent, child],
            )?;
            let ev = emit_event(
                conn,
                parent,
                seq,
                OrchestrationEventTag::SideChatMerged,
                cmd_id,
                &serde_json::json!({ "childThreadId": child, "summary": summary }).to_string(),
                now,
            )?;
            let _ = index_fts(conn, parent, &ev.event_id, "side_chat_merge", summary);
            events.push(ev);
            (parent.to_owned(), seq, current_ws(conn, parent), r#"{"merged":true}"#.to_owned())
        }
        OrchestrationCommand::DelegatedTaskRequest {
            parent_thread_id,
            child_thread_id,
            role,
            target,
            prompt,
            wake_policy,
            runtime_mode,
            interaction_mode,
        } => {
            let parent = parent_thread_id.as_str();
            let child = child_thread_id
                .as_ref()
                .map(|c| c.as_str().to_owned())
                .unwrap_or_else(|| ThreadId::generate().as_str().to_owned());
            let (parent_rt, parent_int): (RuntimeMode, InteractionMode) = conn
                .query_row(
                    "SELECT runtime_mode, interaction_mode FROM threads WHERE thread_id = ?1 LIMIT 1",
                    [parent],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?
                .map(|(rt, int)| (rt.parse().unwrap_or_default(), int.parse().unwrap_or_default()))
                .unwrap_or_default();
            let clamped_rt = runtime_mode.unwrap_or(parent_rt).clamp(parent_rt);
            let clamped_int = interaction_mode.unwrap_or(parent_int).clamp(parent_int);
            let task_id = format!("dtk_{}", Uuid::new_v4().simple());
            conn.execute(
                "INSERT INTO threads (thread_id, parent_thread_id, role, target, title, status, work_state, runtime_mode, interaction_mode, last_seq, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'running', 'working', ?6, ?7, 1, ?8, ?8)",
                params![child, parent, role, target, generate_auto_title(prompt, 48), clamped_rt.as_ref(), clamped_int.as_ref(), now],
            )?;
            conn.execute(
                "INSERT INTO delegated_tasks (task_id, parent_thread_id, child_thread_id, role, target, prompt, wake_policy, runtime_mode, interaction_mode, status, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'running', ?10, ?10)",
                params![
                    task_id,
                    parent,
                    child,
                    role,
                    target,
                    prompt,
                    wake_policy.as_deref().unwrap_or("on_complete"),
                    clamped_rt.as_ref(),
                    clamped_int.as_ref(),
                    now
                ],
            )?;
            let seq = bump_seq(conn, parent, now)?;
            conn.execute(
                "UPDATE threads SET work_state = 'waiting_for_children', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, parent],
            )?;
            events.push(emit_event(
                conn,
                parent,
                seq,
                OrchestrationEventTag::SubagentUpdated,
                cmd_id,
                &serde_json::json!({
                    "taskId": task_id,
                    "childThreadId": child,
                    "role": role,
                    "runtimeMode": clamped_rt,
                    "interactionMode": clamped_int
                })
                .to_string(),
                now,
            )?);
            (
                parent.to_owned(),
                seq,
                WorkState::WaitingForChildren,
                serde_json::json!({ "taskId": task_id, "childThreadId": child }).to_string(),
            )
        }
        OrchestrationCommand::SubagentStop {
            thread_id,
            child_thread_id,
        } => {
            let t = thread_id.as_str();
            let c = child_thread_id.as_str();
            conn.execute(
                "UPDATE threads SET status = 'stopped', work_state = 'idle', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, c],
            )?;
            conn.execute(
                "UPDATE delegated_tasks SET status = 'stopped', updated_at_ms = ?1 WHERE child_thread_id = ?2",
                params![now, c],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::SubagentUpdated,
                cmd_id,
                &serde_json::json!({ "childThreadId": c, "status": "stopped" }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::DelegatedTaskWakePolicy {
            parent_thread_id,
            task_id,
            wake_policy,
        } => {
            let p = parent_thread_id.as_str();
            conn.execute(
                "UPDATE delegated_tasks SET wake_policy = ?1, updated_at_ms = ?2 WHERE task_id = ?3",
                params![wake_policy, now, task_id],
            )?;
            let seq = bump_seq(conn, p, now)?;
            events.push(emit_event(
                conn,
                p,
                seq,
                OrchestrationEventTag::SubagentUpdated,
                cmd_id,
                &serde_json::json!({ "taskId": task_id, "wakePolicy": wake_policy }).to_string(),
                now,
            )?);
            (p.to_owned(), seq, current_ws(conn, p), "{}".to_owned())
        }
        OrchestrationCommand::DelegatedTaskCompletionDeliveryAcknowledge {
            parent_thread_id,
            task_id,
        } => {
            let p = parent_thread_id.as_str();
            conn.execute(
                "UPDATE delegated_tasks SET completion_ack = 1, updated_at_ms = ?1 WHERE task_id = ?2",
                params![now, task_id],
            )?;
            let seq = bump_seq(conn, p, now)?;
            events.push(emit_event(
                conn,
                p,
                seq,
                OrchestrationEventTag::SubagentUpdated,
                cmd_id,
                &serde_json::json!({ "taskId": task_id, "ack": true }).to_string(),
                now,
            )?);
            (p.to_owned(), seq, current_ws(conn, p), "{}".to_owned())
        }
        OrchestrationCommand::DelegatedTaskCompletionDeliveryDispose {
            parent_thread_id,
            task_id,
        } => {
            let p = parent_thread_id.as_str();
            conn.execute(
                "UPDATE delegated_tasks SET status = 'disposed', completion_ack = 1, updated_at_ms = ?1 WHERE task_id = ?2",
                params![now, task_id],
            )?;
            let seq = bump_seq(conn, p, now)?;
            events.push(emit_event(
                conn,
                p,
                seq,
                OrchestrationEventTag::SubagentUpdated,
                cmd_id,
                &serde_json::json!({ "taskId": task_id, "disposed": true }).to_string(),
                now,
            )?);
            (p.to_owned(), seq, current_ws(conn, p), "{}".to_owned())
        }
        OrchestrationCommand::CheckpointRollback {
            thread_id,
            checkpoint_id,
        } => {
            let t = thread_id.as_str();
            check_expected_seq(conn, t, expected_seq)?;
            conn.execute(
                "UPDATE thread_checkpoints SET rolled_back = 1 WHERE checkpoint_id = ?1 AND thread_id = ?2",
                params![checkpoint_id, t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::CheckpointRollbackRequested,
                cmd_id,
                &serde_json::json!({ "checkpointId": checkpoint_id }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), r#"{"rollbackRequested":true}"#.to_owned())
        }
        OrchestrationCommand::QueuedMessagePromoteToSteer { thread_id, turn_id } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE turns SET dispatch_mode = 'steer', status = 'running', updated_at_ms = ?1 WHERE turn_id = ?2 AND thread_id = ?3",
                params![now, turn_id.as_str(), t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunUpdated, cmd_id, &serde_json::json!({ "turnId": turn_id, "mode": "steer" }).to_string(), now)?);
            (t.to_owned(), seq, WorkState::Working, "{}".to_owned())
        }
        OrchestrationCommand::QueuedRunStart { thread_id, turn_id } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE turns SET status = 'running', updated_at_ms = ?1 WHERE turn_id = ?2 AND thread_id = ?3",
                params![now, turn_id.as_str(), t],
            )?;
            conn.execute(
                "UPDATE threads SET status = 'running', work_state = 'working', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunCreated, cmd_id, &serde_json::json!({ "turnId": turn_id }).to_string(), now)?);
            (t.to_owned(), seq, WorkState::Working, "{}".to_owned())
        }
        OrchestrationCommand::QueuedRunReorder {
            thread_id,
            turn_id,
            queue_order,
            before_run_id,
        } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE turns SET queue_order = ?1, updated_at_ms = ?2 WHERE turn_id = ?3 AND thread_id = ?4",
                params![queue_order, now, turn_id.as_str(), t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunUpdated, cmd_id, &serde_json::json!({ "turnId": turn_id, "queueOrder": queue_order, "beforeRunId": before_run_id }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::QueuedRunCancel { thread_id, turn_id } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE turns SET status = 'cancelled', updated_at_ms = ?1 WHERE turn_id = ?2 AND thread_id = ?3",
                params![now, turn_id.as_str(), t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunUpdated, cmd_id, &serde_json::json!({ "turnId": turn_id, "status": "cancelled" }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::QueuedRunEdit {
            thread_id,
            turn_id,
            text,
        } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE turns SET prompt_text = ?1, updated_at_ms = ?2 WHERE turn_id = ?3 AND thread_id = ?4",
                params![text, now, turn_id.as_str(), t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::MessageUpdated, cmd_id, &serde_json::json!({ "turnId": turn_id }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::QueueResume { thread_id } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunUpdated, cmd_id, r#"{"queueResumed":true}"#, now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::RunInterrupt {
            thread_id,
            run_id,
            reason,
        } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE threads SET status = 'idle', work_state = 'idle', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::RunUpdated,
                cmd_id,
                &serde_json::json!({ "runId": run_id, "status": "interrupted", "reason": reason }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, WorkState::Idle, "{}".to_owned())
        }
        OrchestrationCommand::PreparedRunRelease { thread_id, run_id }
        | OrchestrationCommand::PreparedRunRetry { thread_id, run_id } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunAttemptUpdated, cmd_id, &serde_json::json!({ "runId": run_id }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::PreparedRunProgress {
            thread_id,
            run_id,
            detail,
            phase,
        } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunAttemptUpdated, cmd_id, &serde_json::json!({ "runId": run_id, "detail": detail, "phase": phase }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::PreparedRunFail {
            thread_id,
            run_id,
            error,
            failure,
        } => {
            let t = thread_id.as_str();
            conn.execute(
                "UPDATE threads SET status = 'failed', work_state = 'idle', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunAttemptUpdated, cmd_id, &serde_json::json!({ "runId": run_id, "error": error, "failure": failure }).to_string(), now)?);
            (t.to_owned(), seq, WorkState::Idle, "{}".to_owned())
        }
        OrchestrationCommand::NotificationDeliveryAccept {
            thread_id,
            notification_id,
        } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::TurnItemUpdated, cmd_id, &serde_json::json!({ "notificationId": notification_id }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::RuntimeRequestRespond {
            thread_id,
            request_id,
            decision,
            payload_json,
        } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::RuntimeRequestUpdated,
                cmd_id,
                &serde_json::json!({ "requestId": request_id, "decision": decision, "payload": payload_json }).to_string(),
                now,
            )?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadUserInputDismiss {
            thread_id,
            request_id,
        } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RuntimeRequestUpdated, cmd_id, &serde_json::json!({ "requestId": request_id, "dismissed": true }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadGuestShareClose { thread_id } => {
            simple_thread_update(
                conn,
                cmd_id,
                thread_id.as_str(),
                expected_seq,
                now,
                "UPDATE threads SET guest_share_id = '', updated_at_ms = ?1 WHERE thread_id = ?2",
                OrchestrationEventTag::ThreadGuestShareUpdated,
                &mut events,
            )?
        }
        OrchestrationCommand::ThreadGuestMessageDismiss {
            thread_id,
            message_id,
        } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadGuestShareUpdated, cmd_id, &serde_json::json!({ "dismissedMessageId": message_id }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
        OrchestrationCommand::ThreadCreatedRecord { thread_id, title } => {
            let t = thread_id.as_str();
            let seq = bump_seq(conn, t, now)?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadCreated, cmd_id, &serde_json::json!({ "title": title }).to_string(), now)?);
            (t.to_owned(), seq, current_ws(conn, t), "{}".to_owned())
        }
    };

    Ok(AppliedTx {
        thread_id: out_tid,
        seq,
        work_state: ws,
        result_json,
        events,
    })
}

fn apply_internal_command(
    conn: &mut Connection,
    cmd_id: &str,
    tid: &ThreadId,
    cmd: &InternalCommand,
    now: i64,
) -> Result<AppliedTx, StoreError> {
    let t = tid.as_str();
    let seq = bump_seq(conn, t, now)?;
    let mut events = Vec::new();

    // Exhaustive match over ALL 23 InternalCommand variants — zero wildcards!
    let ws = match cmd {
        InternalCommand::RunOutputSubmit {
            turn_id,
            output_text,
            ..
        } => {
            conn.execute(
                "UPDATE turns SET output_text = ?1, status = 'completed', completed_at_ms = ?2, updated_at_ms = ?2 WHERE turn_id = ?3",
                params![output_text, now, turn_id.as_str()],
            )?;
            conn.execute(
                "UPDATE threads SET status = 'idle', work_state = 'result_available', unread = 1, last_run_completed_ms = ?1, updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            let ev = emit_event(
                conn,
                t,
                seq,
                OrchestrationEventTag::RunOutputSubmitted,
                cmd_id,
                &serde_json::json!({ "turnId": turn_id }).to_string(),
                now,
            )?;
            let _ = index_fts(conn, t, &ev.event_id, "assistant_output", output_text);
            events.push(ev);
            WorkState::ResultAvailable
        }
        InternalCommand::ThreadGuestShareOpen { share_id, .. }
        | InternalCommand::ThreadGuestShareRedeem { share_id, .. } => {
            conn.execute(
                "UPDATE threads SET guest_share_id = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![share_id, now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadGuestShareUpdated, cmd_id, &serde_json::json!({ "shareId": share_id }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadGuestMessageSubmit { text, .. } => {
            let ev = emit_event(conn, t, seq, OrchestrationEventTag::ThreadGuestShareUpdated, cmd_id, &serde_json::json!({ "guestMessage": text }).to_string(), now)?;
            let _ = index_fts(conn, t, &ev.event_id, "guest_message", text);
            events.push(ev);
            current_ws(conn, t)
        }
        InternalCommand::ThreadWorkspaceMove { workspace_path, .. } => {
            conn.execute(
                "UPDATE threads SET workspace_path = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![workspace_path, now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadMetadataUpdated, cmd_id, &serde_json::json!({ "workspacePath": workspace_path }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadProjectAdoptFolder {
            project_id,
            workspace_path,
            ..
        } => {
            conn.execute(
                "UPDATE threads SET project_id = ?1, workspace_path = ?2, updated_at_ms = ?3 WHERE thread_id = ?4",
                params![project_id.as_str(), workspace_path, now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadMetadataUpdated, cmd_id, &serde_json::json!({ "projectId": project_id, "workspacePath": workspace_path }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadPullRequestMergeSettlement { pr_state, .. } => {
            conn.execute(
                "UPDATE threads SET pr_state = ?1, settled = 1, settled_at_ms = ?2, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![pr_state, now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadSettled, cmd_id, &serde_json::json!({ "prState": pr_state }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadPullRequestWatchChecksReopen { .. } => {
            conn.execute(
                "UPDATE threads SET settled = 0, settled_at_ms = 0, updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadUnsettled, cmd_id, "{}", now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadPullRequestWatchSync { pr_state, .. } => {
            conn.execute(
                "UPDATE threads SET pr_state = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                params![pr_state, now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadPullRequestSynced, cmd_id, &serde_json::json!({ "prState": pr_state }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadLinkOriginAdopt { origin_url, .. } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ThreadMetadataUpdated, cmd_id, &serde_json::json!({ "originUrl": origin_url }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadHandoffUpdate {
            handoff_id, status, ..
        } => {
            conn.execute(
                "UPDATE thread_handoffs SET status = ?1, updated_at_ms = ?2 WHERE handoff_id = ?3",
                params![status, now, handoff_id],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::ContextHandoffUpdated, cmd_id, &serde_json::json!({ "handoffId": handoff_id, "status": status }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::DelegatedTaskRemoteRequest {
            task_id,
            target,
            prompt,
            ..
        } => {
            conn.execute(
                "INSERT OR REPLACE INTO delegated_tasks (task_id, parent_thread_id, child_thread_id, role, target, prompt, wake_policy, runtime_mode, interaction_mode, status, is_remote, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, '', 'remote', ?3, ?4, 'on_complete', 'auto', 'default', 'requested', 1, ?5, ?5)",
                params![task_id, t, target, prompt, now],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::SubagentUpdated, cmd_id, &serde_json::json!({ "taskId": task_id, "remote": true }).to_string(), now)?);
            WorkState::WaitingForChildren
        }
        InternalCommand::DelegatedTaskRemoteStart { task_id, .. } => {
            conn.execute(
                "UPDATE delegated_tasks SET status = 'running', updated_at_ms = ?1 WHERE task_id = ?2",
                params![now, task_id],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::SubagentUpdated, cmd_id, &serde_json::json!({ "taskId": task_id, "status": "running" }).to_string(), now)?);
            WorkState::WaitingForChildren
        }
        InternalCommand::DelegatedTaskRemoteComplete {
            task_id,
            result_summary,
            ..
        } => {
            conn.execute(
                "UPDATE delegated_tasks SET status = 'completed', result_summary = ?1, updated_at_ms = ?2 WHERE task_id = ?3",
                params![result_summary, now, task_id],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::SubagentUpdated, cmd_id, &serde_json::json!({ "taskId": task_id, "status": "completed" }).to_string(), now)?);
            WorkState::ResultAvailable
        }
        InternalCommand::DelegatedTaskRemoteStop { task_id, .. } => {
            conn.execute(
                "UPDATE delegated_tasks SET status = 'stopped', updated_at_ms = ?1 WHERE task_id = ?2",
                params![now, task_id],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::SubagentUpdated, cmd_id, &serde_json::json!({ "taskId": task_id, "status": "stopped" }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::CheckpointRollbackFail {
            checkpoint_id,
            reason,
            ..
        } => {
            conn.execute(
                "UPDATE thread_checkpoints SET safety_status = 'rollback_failed' WHERE checkpoint_id = ?1",
                [checkpoint_id],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::CheckpointRollbackRequested, cmd_id, &serde_json::json!({ "checkpointId": checkpoint_id, "failed": reason }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::RuntimeRequestDeliveryFail {
            request_id, reason, ..
        } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RuntimeRequestUpdated, cmd_id, &serde_json::json!({ "requestId": request_id, "error": reason }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::ThreadInterruptUnresponsive { reason, .. } => {
            conn.execute(
                "UPDATE threads SET status = 'failed', work_state = 'idle', updated_at_ms = ?1 WHERE thread_id = ?2",
                params![now, t],
            )?;
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunUpdated, cmd_id, &serde_json::json!({ "unresponsive": reason }).to_string(), now)?);
            WorkState::Idle
        }
        InternalCommand::ThreadBackgroundWorkSettle { .. } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RunBackgroundWorkCancelled, cmd_id, "{}", now)?);
            current_ws(conn, t)
        }
        InternalCommand::SecretRequestRecord {
            request_id,
            secret_key,
            ..
        } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RuntimeRequestUpdated, cmd_id, &serde_json::json!({ "kind": "secret_request", "requestId": request_id, "secretKey": secret_key }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::FeedbackRequestRecord {
            request_id, prompt, ..
        } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RuntimeRequestUpdated, cmd_id, &serde_json::json!({ "kind": "feedback_request", "requestId": request_id, "prompt": prompt }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::HandoffRequestRecord {
            request_id, target, ..
        } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RuntimeRequestUpdated, cmd_id, &serde_json::json!({ "kind": "handoff_request", "requestId": request_id, "target": target }).to_string(), now)?);
            current_ws(conn, t)
        }
        InternalCommand::LinkRequestRecord {
            request_id, url, ..
        } => {
            events.push(emit_event(conn, t, seq, OrchestrationEventTag::RuntimeRequestUpdated, cmd_id, &serde_json::json!({ "kind": "link_request", "requestId": request_id, "url": url }).to_string(), now)?);
            current_ws(conn, t)
        }
    };

    Ok(AppliedTx {
        thread_id: t.to_owned(),
        seq,
        work_state: ws,
        result_json: "{}".to_owned(),
        events,
    })
}

#[allow(clippy::too_many_arguments)]
fn simple_thread_update(
    conn: &Connection,
    cmd_id: &str,
    thread_id: &str,
    expected_seq: Option<i64>,
    now: i64,
    sql: &str,
    tag: OrchestrationEventTag,
    events: &mut Vec<OrchestrationEvent>,
) -> Result<(String, i64, WorkState, String), StoreError> {
    check_expected_seq(conn, thread_id, expected_seq)?;
    let seq = bump_seq(conn, thread_id, now)?;
    conn.execute(sql, params![now, thread_id])?;
    events.push(emit_event(conn, thread_id, seq, tag, cmd_id, "{}", now)?);
    Ok((
        thread_id.to_owned(),
        seq,
        current_ws(conn, thread_id),
        "{}".to_owned(),
    ))
}

fn current_ws(conn: &Connection, thread_id: &str) -> WorkState {
    conn.query_row(
        "SELECT work_state FROM threads WHERE thread_id = ?1 LIMIT 1",
        [thread_id],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .and_then(|s| s.parse::<WorkState>().ok())
    .unwrap_or(WorkState::Idle)
}

fn fetch_thread(conn: &Connection, thread_id: &str) -> Result<Option<ThreadRecord>, StoreError> {
    let mut stmt = conn.prepare_cached("SELECT * FROM threads WHERE thread_id = ?1 LIMIT 1")?;
    Ok(stmt.query_row([thread_id], map_thread_row).optional()?)
}

fn fetch_turns(conn: &Connection, thread_id: &str) -> Result<Vec<TurnRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT turn_id, thread_id, run_id, ordinal, role, dispatch_mode, status, prompt_text, output_text, queue_order, created_at_ms, updated_at_ms, completed_at_ms
         FROM turns WHERE thread_id = ?1 ORDER BY ordinal ASC",
    )?;
    let out = stmt
        .query_map([thread_id], |r| {
            Ok(TurnRecord {
                turn_id: r.get(0)?,
                thread_id: r.get(1)?,
                run_id: r.get(2)?,
                ordinal: r.get(3)?,
                role: r.get(4)?,
                dispatch_mode: r.get(5)?,
                status: r.get(6)?,
                prompt_text: r.get(7)?,
                output_text: r.get(8)?,
                queue_order: r.get(9)?,
                created_at_ms: r.get(10)?,
                updated_at_ms: r.get(11)?,
                completed_at_ms: r.get(12)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(out)
}

fn fetch_checkpoints(
    conn: &Connection,
    thread_id: &str,
) -> Result<Vec<CheckpointRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT checkpoint_id, thread_id, run_id, turn_id, label, git_ref, seq_at_capture, safety_status, rolled_back, snapshot_json, created_at_ms
         FROM thread_checkpoints WHERE thread_id = ?1 ORDER BY seq_at_capture DESC",
    )?;
    let out = stmt
        .query_map([thread_id], |r| {
            Ok(CheckpointRecord {
                checkpoint_id: r.get(0)?,
                thread_id: r.get(1)?,
                run_id: r.get(2)?,
                turn_id: r.get(3)?,
                label: r.get(4)?,
                git_ref: r.get(5)?,
                seq_at_capture: r.get(6)?,
                safety_status: r.get(7)?,
                rolled_back: r.get::<_, i64>(8)? != 0,
                snapshot_json: r.get(9)?,
                created_at_ms: r.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(out)
}

fn fetch_side_chats(conn: &Connection, thread_id: &str) -> Result<Vec<SideChatRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT side_chat_id, parent_thread_id, child_thread_id, trigger_kind, status, merged_summary, created_at_ms, merged_at_ms
         FROM side_chats WHERE parent_thread_id = ?1 ORDER BY created_at_ms DESC",
    )?;
    let out = stmt
        .query_map([thread_id], |r| {
            Ok(SideChatRecord {
                side_chat_id: r.get(0)?,
                parent_thread_id: r.get(1)?,
                child_thread_id: r.get(2)?,
                trigger_kind: r.get(3)?,
                status: r.get(4)?,
                merged_summary: r.get(5)?,
                created_at_ms: r.get(6)?,
                merged_at_ms: r.get(7)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(out)
}

fn fetch_delegated_tasks(
    conn: &Connection,
    thread_id: &str,
) -> Result<Vec<DelegatedTaskRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT task_id, parent_thread_id, child_thread_id, role, target, prompt, wake_policy, runtime_mode, interaction_mode, status, completion_ack, result_summary, is_remote, created_at_ms, updated_at_ms
         FROM delegated_tasks WHERE parent_thread_id = ?1 ORDER BY updated_at_ms DESC",
    )?;
    let out = stmt
        .query_map([thread_id], |r| {
            let rt: String = r.get(7)?;
            let int_m: String = r.get(8)?;
            Ok(DelegatedTaskRecord {
                task_id: r.get(0)?,
                parent_thread_id: r.get(1)?,
                child_thread_id: r.get(2)?,
                role: r.get(3)?,
                target: r.get(4)?,
                prompt: r.get(5)?,
                wake_policy: r.get(6)?,
                runtime_mode: rt.parse().unwrap_or_default(),
                interaction_mode: int_m.parse().unwrap_or_default(),
                status: r.get(9)?,
                completion_ack: r.get::<_, i64>(10)? != 0,
                result_summary: r.get(11)?,
                is_remote: r.get::<_, i64>(12)? != 0,
                created_at_ms: r.get(13)?,
                updated_at_ms: r.get(14)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(out)
}

fn map_thread_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadRecord> {
    let ws_str: String = r.get("work_state")?;
    let rt_str: String = r.get("runtime_mode")?;
    let int_str: String = r.get("interaction_mode")?;
    let tags_json: String = r.get("tags_json")?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    Ok(ThreadRecord {
        thread_id: r.get("thread_id")?,
        project_id: r.get("project_id")?,
        parent_thread_id: r.get("parent_thread_id")?,
        forked_from_run: r.get("forked_from_run")?,
        role: r.get("role")?,
        target: r.get("target")?,
        title: r.get("title")?,
        title_is_placeholder: r.get::<_, i64>("title_is_placeholder")? != 0,
        status: r.get("status")?,
        work_state: ws_str.parse().unwrap_or_default(),
        runtime_mode: rt_str.parse().unwrap_or_default(),
        interaction_mode: int_str.parse().unwrap_or_default(),
        provider_id: r.get("provider_id")?,
        model_id: r.get("model_id")?,
        workspace_path: r.get("workspace_path")?,
        branch_name: r.get("branch_name")?,
        worktree_path: r.get("worktree_path")?,
        group_id: r.get("group_id")?,
        tags,
        pr_url: r.get("pr_url")?,
        pr_state: r.get("pr_state")?,
        issue_url: r.get("issue_url")?,
        auto_settle: r.get::<_, i64>("auto_settle")? != 0,
        settled: r.get::<_, i64>("settled")? != 0,
        settled_at_ms: r.get("settled_at_ms")?,
        archived: r.get::<_, i64>("archived")? != 0,
        archived_at_ms: r.get("archived_at_ms")?,
        pinned: r.get::<_, i64>("pinned")? != 0,
        pin_order: r.get("pin_order")?,
        active_order: r.get("active_order")?,
        snoozed_until_ms: r.get("snoozed_until_ms")?,
        snoozed_at_ms: r.get("snoozed_at_ms")?,
        unread: r.get::<_, i64>("unread")? != 0,
        last_visited_ms: r.get("last_visited_ms")?,
        last_run_completed_ms: r.get("last_run_completed_ms")?,
        last_seq: r.get("last_seq")?,
        guest_share_id: r.get("guest_share_id")?,
        metadata_json: r.get("metadata_json")?,
        created_at_ms: r.get("created_at_ms")?,
        updated_at_ms: r.get("updated_at_ms")?,
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
