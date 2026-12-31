//! Live turn-execution runtime bridge (`TurnRunner`) connecting
//! `falq-orchestration` <-> `falq-harnesses` <-> `falq-realtime::Hub`.
//!
//! Each active thread has at most one in-flight turn tracked in a lock-free
//! [`papaya::HashMap`]. A spawned Tokio task launches either an explicit OS
//! command (`req.command`) or the resolved external [`ProviderDriverKind`]
//! binary, streams normalized events into [`OrchestrationService`] and onto
//! [`Hub`] channel `thread:<thread_id>` (`turn_started`, `turn_delta`,
//! `turn_completed`, `turn_failed`), and cleans up its handle on exit.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;

use falq_harnesses::{
    CombinedStream, DriverEvent, HarnessOptions, HarnessService, ProviderDriverKind, TurnRequest,
    create_driver, find_binary_on_path,
};
use falq_orchestration::{InternalCommand, OrchestrationService};
use falq_realtime::Hub;
use falq_types::{DomainError, InteractionMode, RuntimeMode, ThreadId, TurnId};
use papaya::HashMap as LockFreeMap;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Approval decision forwarded to an active turn.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalDecision {
    pub call_id: String,
    pub approved: bool,
}

/// Parameters for launching a live harness turn via [`TurnRunner::start_turn`].
#[derive(Clone, Debug)]
pub struct StartTurnRequest {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub prompt: String,
    pub driver: Option<ProviderDriverKind>,
    /// Explicit command override (`[program, arg1, ...]`). When set, runs the
    /// command directly and streams stdout/stderr lines as `turn_delta` events.
    pub command: Option<Vec<String>>,
    pub cwd: Option<PathBuf>,
    pub options: HarnessOptions,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
}

impl Default for StartTurnRequest {
    fn default() -> Self {
        Self {
            thread_id: String::new(),
            turn_id: None,
            prompt: String::new(),
            driver: None,
            command: None,
            cwd: None,
            options: HarnessOptions::default(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
        }
    }
}

struct ActiveTurnHandle {
    turn_id: String,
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

/// Manages active live harness turns across threads, bridging
/// [`OrchestrationService`], [`HarnessService`], and [`Hub`].
#[derive(Clone)]
pub struct TurnRunner {
    orchestration: Arc<OrchestrationService>,
    harnesses: Arc<HarnessService>,
    hub: Arc<Hub>,
    active: Arc<LockFreeMap<String, ActiveTurnHandle>>,
}

impl std::fmt::Debug for TurnRunner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnRunner")
            .field("active_turns", &self.active.len())
            .finish()
    }
}

impl TurnRunner {
    /// Creates a new [`TurnRunner`] wired to orchestration, harnesses, and realtime hub.
    #[must_use]
    pub fn new(
        orchestration: Arc<OrchestrationService>,
        harnesses: Arc<HarnessService>,
        hub: Arc<Hub>,
    ) -> Self {
        Self {
            orchestration,
            harnesses,
            hub,
            active: Arc::new(LockFreeMap::new()),
        }
    }

    /// Starts a live turn for `req.thread_id` and returns the assigned `turn_id`.
    ///
    /// Returns [`DomainError::InvalidRequest`] if `thread_id` is empty, or
    /// [`DomainError::Conflict`] if a turn is already active on that thread.
    pub async fn start_turn(&self, req: StartTurnRequest) -> Result<String, DomainError> {
        if req.thread_id.trim().is_empty() {
            return Err(DomainError::InvalidRequest {
                reason: "empty_thread_id",
                message: "thread_id must not be empty".to_owned(),
                detail: None,
            });
        }

        let turn_id = req
            .turn_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("trn_{}", Uuid::new_v4().simple()));

        let cancel = CancellationToken::new();
        let (approval_tx, approval_rx) = mpsc::channel::<ApprovalDecision>(16);

        // Atomically ensure only one active turn per thread.
        {
            let map = self.active.pin();
            if let Some(existing) = map.get(&req.thread_id) {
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
                    cancel: cancel.clone(),
                    approval_tx,
                },
            );
        }

        let orchestration = Arc::clone(&self.orchestration);
        let harnesses = Arc::clone(&self.harnesses);
        let hub = Arc::clone(&self.hub);
        let active = Arc::clone(&self.active);
        let spawned_turn_id = turn_id.clone();

        tokio::spawn(async move {
            let _guard = ActiveTurnGuard {
                active,
                thread_id: req.thread_id.clone(),
            };
            run_turn_task(
                orchestration,
                harnesses,
                hub,
                req,
                spawned_turn_id,
                cancel,
                approval_rx,
            )
            .await;
        });

        Ok(turn_id)
    }

    /// Cancels the active turn for `thread_id`, returning `true` if a turn was found.
    #[must_use]
    pub fn cancel_turn(&self, thread_id: &str) -> bool {
        let map = self.active.pin();
        if let Some(handle) = map.get(thread_id) {
            handle.cancel.cancel();
            true
        } else {
            false
        }
    }

    /// Forwards an approval decision to the active turn for `thread_id`.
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
            message: format!("active turn for thread {thread_id} is no longer accepting approvals"),
        })?;

        let decision_str = if approved { "approve" } else { "deny" };
        if let Err(err) = self
            .orchestration
            .agent_feedback_answer_request(thread_id, &call_id, decision_str, "")
            .await
        {
            tracing::debug!(
                thread_id = %thread_id,
                call_id = %call_id,
                error = %err,
                "failed to persist approval feedback record"
            );
        }

        Ok(())
    }

    /// Returns the number of currently active turns.
    #[must_use]
    pub fn active_turn_count(&self) -> usize {
        self.active.len()
    }

    /// Returns `true` if `thread_id` currently has an active turn.
    #[must_use]
    pub fn is_turn_active(&self, thread_id: &str) -> bool {
        self.active.pin().contains_key(thread_id)
    }
}

fn publish_event(hub: &Hub, channel: &str, event: &str, payload: &Value) {
    if let Err(err) = hub.publish(channel, event, payload) {
        tracing::warn!(channel = %channel, event = %event, error = %err, "hub publish failed");
    }
}

async fn run_turn_task(
    orchestration: Arc<OrchestrationService>,
    _harnesses: Arc<HarnessService>,
    hub: Arc<Hub>,
    req: StartTurnRequest,
    turn_id: String,
    cancel: CancellationToken,
    mut approval_rx: mpsc::Receiver<ApprovalDecision>,
) {
    let channel = format!("thread:{}", req.thread_id);
    publish_event(
        &hub,
        &channel,
        "turn_started",
        &json!({
            "threadId": req.thread_id,
            "turnId": turn_id,
            "driver": req.driver.as_ref().map(AsRef::as_ref),
        }),
    );

    if let Some(argv) = req.command.clone() {
        run_raw_command_turn(
            orchestration,
            hub,
            req,
            turn_id,
            channel,
            argv,
            cancel,
            &mut approval_rx,
        )
        .await;
    } else {
        run_driver_turn(
            orchestration,
            hub,
            req,
            turn_id,
            channel,
            cancel,
            &mut approval_rx,
        )
        .await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_raw_command_turn(
    orchestration: Arc<OrchestrationService>,
    hub: Arc<Hub>,
    req: StartTurnRequest,
    turn_id: String,
    channel: String,
    argv: Vec<String>,
    cancel: CancellationToken,
    approval_rx: &mut mpsc::Receiver<ApprovalDecision>,
) {
    let Some((program, args)) = argv.split_first() else {
        publish_event(
            &hub,
            &channel,
            "turn_failed",
            &json!({
                "threadId": req.thread_id,
                "turnId": turn_id,
                "error": "empty command argv",
                "cancelled": false,
            }),
        );
        return;
    };

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = &req.cwd {
        cmd.current_dir(cwd);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            publish_event(
                &hub,
                &channel,
                "turn_failed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "error": format!("failed to spawn '{program}': {err}"),
                    "cancelled": false,
                }),
            );
            return;
        }
    };

    let Some(stdout) = child.stdout.take() else {
        publish_event(
            &hub,
            &channel,
            "turn_failed",
            &json!({
                "threadId": req.thread_id,
                "turnId": turn_id,
                "error": "child stdout pipe unavailable",
                "cancelled": false,
            }),
        );
        return;
    };
    let stderr = child.stderr.take();

    let mut stdout_lines = BufReader::new(stdout).lines();
    let mut stderr_lines = stderr.map(|s| BufReader::new(s).lines());
    let mut stdout_done = false;
    let mut stderr_done = stderr_lines.is_none();
    let mut output_text = String::new();
    let mut stderr_text = String::new();

    loop {
        if stdout_done && stderr_done {
            break;
        }
        tokio::select! {
            () = cancel.cancelled() => {
                let _ = child.kill().await;
                publish_event(
                    &hub,
                    &channel,
                    "turn_failed",
                    &json!({
                        "threadId": req.thread_id,
                        "turnId": turn_id,
                        "error": "turn cancelled",
                        "cancelled": true,
                    }),
                );
                return;
            }
            Some(decision) = approval_rx.recv() => {
                publish_event(
                    &hub,
                    &channel,
                    "turn_delta",
                    &json!({
                        "threadId": req.thread_id,
                        "turnId": turn_id,
                        "kind": "approval_resolved",
                        "callId": decision.call_id,
                        "approved": decision.approved,
                    }),
                );
            }
            res = stdout_lines.next_line(), if !stdout_done => {
                match res {
                    Ok(Some(line)) => {
                        if !output_text.is_empty() {
                            output_text.push('\n');
                        }
                        output_text.push_str(&line);
                        publish_event(
                            &hub,
                            &channel,
                            "turn_delta",
                            &json!({
                                "threadId": req.thread_id,
                                "turnId": turn_id,
                                "kind": "text_delta",
                                "stream": "stdout",
                                "text": line,
                            }),
                        );
                    }
                    Ok(None) => stdout_done = true,
                    Err(err) => {
                        tracing::debug!(thread_id = %req.thread_id, error = %err, "stdout read error");
                        stdout_done = true;
                    }
                }
            }
            res = async {
                match stderr_lines.as_mut() {
                    Some(lines) => lines.next_line().await,
                    None => Ok(None),
                }
            }, if !stderr_done => {
                match res {
                    Ok(Some(line)) => {
                        if !stderr_text.is_empty() {
                            stderr_text.push('\n');
                        }
                        stderr_text.push_str(&line);
                        publish_event(
                            &hub,
                            &channel,
                            "turn_delta",
                            &json!({
                                "threadId": req.thread_id,
                                "turnId": turn_id,
                                "kind": "text_delta",
                                "stream": "stderr",
                                "text": line,
                            }),
                        );
                    }
                    Ok(None) => stderr_done = true,
                    Err(err) => {
                        tracing::debug!(thread_id = %req.thread_id, error = %err, "stderr read error");
                        stderr_done = true;
                    }
                }
            }
        }
    }

    match child.wait().await {
        Ok(status) if status.success() => {
            record_turn_output(&orchestration, &req.thread_id, &turn_id, &output_text).await;
            publish_event(
                &hub,
                &channel,
                "turn_completed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "output": output_text,
                    "exitCode": status.code().unwrap_or(0),
                }),
            );
        }
        Ok(status) => {
            let err_msg = if stderr_text.is_empty() {
                format!("process exited with status {status}")
            } else {
                stderr_text
            };
            publish_event(
                &hub,
                &channel,
                "turn_failed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "error": err_msg,
                    "exitCode": status.code(),
                    "cancelled": false,
                }),
            );
        }
        Err(err) => {
            publish_event(
                &hub,
                &channel,
                "turn_failed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "error": format!("failed waiting for child process: {err}"),
                    "cancelled": false,
                }),
            );
        }
    }
}

async fn run_driver_turn(
    orchestration: Arc<OrchestrationService>,
    hub: Arc<Hub>,
    req: StartTurnRequest,
    turn_id: String,
    channel: String,
    cancel: CancellationToken,
    approval_rx: &mut mpsc::Receiver<ApprovalDecision>,
) {
    let driver_kind = req.driver.unwrap_or(ProviderDriverKind::ClaudeAgent);
    let driver = create_driver(driver_kind);
    let args = driver.build_launch_args(&req.options);
    let bin = find_binary_on_path(driver_kind.default_binary())
        .unwrap_or_else(|| PathBuf::from(driver_kind.default_binary()));

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = &req.cwd {
        cmd.current_dir(cwd);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            publish_event(
                &hub,
                &channel,
                "turn_failed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "error": format!("failed to spawn harness '{}': {err}", bin.display()),
                    "cancelled": false,
                }),
            );
            return;
        }
    };

    let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
        let _ = child.kill().await;
        publish_event(
            &hub,
            &channel,
            "turn_failed",
            &json!({
                "threadId": req.thread_id,
                "turnId": turn_id,
                "error": "harness stdio pipes unavailable",
                "cancelled": false,
            }),
        );
        return;
    };

    let mut stream = CombinedStream::new(stdout, stdin);
    let turn_req = TurnRequest {
        thread_id: ThreadId::from(req.thread_id.as_str()),
        turn_id: turn_id.clone(),
        prompt_prefix: String::new(),
        dynamic_context: String::new(),
        user_prompt: req.prompt.clone(),
        runtime_mode: req.runtime_mode,
        interaction_mode: req.interaction_mode,
        options: req.options.clone(),
    };

    let (event_tx, mut event_rx) = mpsc::channel::<DriverEvent>(64);
    let driver_handle = {
        let driver = Arc::clone(&driver);
        tokio::spawn(async move { driver.run_turn(&mut stream, &turn_req, event_tx).await })
    };

    let mut output_text = String::new();
    let mut failed_msg: Option<String> = None;

    loop {
        tokio::select! {
            () = cancel.cancelled() => {
                driver_handle.abort();
                let _ = child.kill().await;
                publish_event(
                    &hub,
                    &channel,
                    "turn_failed",
                    &json!({
                        "threadId": req.thread_id,
                        "turnId": turn_id,
                        "error": "turn cancelled",
                        "cancelled": true,
                    }),
                );
                return;
            }
            Some(decision) = approval_rx.recv() => {
                publish_event(
                    &hub,
                    &channel,
                    "turn_delta",
                    &json!({
                        "threadId": req.thread_id,
                        "turnId": turn_id,
                        "kind": "approval_resolved",
                        "callId": decision.call_id,
                        "approved": decision.approved,
                    }),
                );
            }
            maybe_ev = event_rx.recv() => {
                let Some(ev) = maybe_ev else {
                    break;
                };
                match &ev {
                    DriverEvent::TextDelta { text } => output_text.push_str(text),
                    DriverEvent::TurnFailed { message, .. } => {
                        failed_msg = Some(message.clone());
                    }
                    DriverEvent::SessionStarted { .. }
                    | DriverEvent::ThinkingDelta { .. }
                    | DriverEvent::ToolCallStarted { .. }
                    | DriverEvent::ToolCallCompleted { .. }
                    | DriverEvent::ApprovalRequested { .. }
                    | DriverEvent::TurnCompleted { .. }
                    | DriverEvent::Notice { .. }
                    | DriverEvent::AvailableCommands { .. }
                    | DriverEvent::ModeChanged { .. }
                    | DriverEvent::UsageUpdated { .. } => {}
                }
                let payload = serde_json::to_value(&ev).unwrap_or_else(|_| json!({}));
                publish_event(
                    &hub,
                    &channel,
                    "turn_delta",
                    &json!({
                        "threadId": req.thread_id,
                        "turnId": turn_id,
                        "event": payload,
                    }),
                );
            }
        }
    }

    let driver_res = driver_handle.await;
    let _ = child.wait().await;

    if let Some(msg) = failed_msg {
        publish_event(
            &hub,
            &channel,
            "turn_failed",
            &json!({
                "threadId": req.thread_id,
                "turnId": turn_id,
                "error": msg,
                "cancelled": false,
            }),
        );
        return;
    }

    match driver_res {
        Ok(Ok(())) => {
            record_turn_output(&orchestration, &req.thread_id, &turn_id, &output_text).await;
            publish_event(
                &hub,
                &channel,
                "turn_completed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "output": output_text,
                }),
            );
        }
        Ok(Err(err)) => {
            publish_event(
                &hub,
                &channel,
                "turn_failed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "error": err.to_string(),
                    "cancelled": false,
                }),
            );
        }
        Err(join_err) => {
            publish_event(
                &hub,
                &channel,
                "turn_failed",
                &json!({
                    "threadId": req.thread_id,
                    "turnId": turn_id,
                    "error": format!("driver task failed: {join_err}"),
                    "cancelled": false,
                }),
            );
        }
    }
}

async fn record_turn_output(
    orchestration: &OrchestrationService,
    thread_id: &str,
    turn_id: &str,
    output_text: &str,
) {
    let cmd_id = format!("turn_output_{turn_id}");
    if let Err(err) = orchestration
        .dispatch_internal(
            &cmd_id,
            InternalCommand::RunOutputSubmit {
                thread_id: ThreadId::from(thread_id),
                turn_id: TurnId::from(turn_id),
                output_text: output_text.to_owned(),
            },
        )
        .await
    {
        tracing::debug!(
            thread_id = %thread_id,
            turn_id = %turn_id,
            error = %err,
            "failed to record turn output in orchestration"
        );
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::time::Duration;

    use falq_durable::Kernel;
    use falq_store::{Store, StoreOptions};

    use super::*;

    #[tokio::test]
    async fn turn_runner_streams_real_command_events_to_hub_and_cleans_up() {
        let store = Store::open(StoreOptions::default()).unwrap();
        falq_orchestration::init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let harnesses = Arc::new(HarnessService::open(Arc::clone(&store)).await.unwrap());
        let orchestration = Arc::new(OrchestrationService::new(
            Arc::clone(&store),
            kernel,
            Arc::clone(&hub),
        ));
        let runner = TurnRunner::new(orchestration, harnesses, Arc::clone(&hub));

        let mut sub = hub.subscribe("thread:t-live", None, None);

        let turn_id = runner
            .start_turn(StartTurnRequest {
                thread_id: "t-live".to_owned(),
                turn_id: None,
                prompt: "ignored-for-raw-cmd".to_owned(),
                command: Some(vec![
                    "sh".to_owned(),
                    "-c".to_owned(),
                    "echo hello-from-harness".to_owned(),
                ]),
                ..StartTurnRequest::default()
            })
            .await
            .unwrap();
        assert!(!turn_id.is_empty());

        let mut seen_started = false;
        let mut seen_delta = false;
        let mut seen_completed = false;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !seen_completed {
            let frame = tokio::time::timeout_at(deadline, sub.rx.recv())
                .await
                .expect("timed out waiting for hub frame")
                .expect("hub broadcast channel closed");
            match frame.event.as_str() {
                "turn_started" => seen_started = true,
                "turn_delta" => {
                    let payload: Value = serde_json::from_slice(&frame.data).unwrap();
                    if payload.get("text").and_then(Value::as_str) == Some("hello-from-harness") {
                        seen_delta = true;
                    }
                }
                "turn_completed" => {
                    let payload: Value = serde_json::from_slice(&frame.data).unwrap();
                    assert_eq!(
                        payload.get("output").and_then(Value::as_str),
                        Some("hello-from-harness")
                    );
                    seen_completed = true;
                }
                "run.output-submitted" => {}
                other => assert!(
                    matches!(other, "turn_started" | "turn_delta" | "turn_completed"),
                    "unexpected event on hub: {other}"
                ),
            }
        }

        assert!(seen_started);
        assert!(seen_delta);
        assert!(seen_completed);

        // Wait briefly for the spawned task's Drop guard to remove the active handle.
        for _ in 0..50 {
            if !runner.is_turn_active("t-live") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!runner.is_turn_active("t-live"));
        assert_eq!(runner.active_turn_count(), 0);
    }

    #[tokio::test]
    async fn turn_runner_cancel_and_approval_lifecycle() {
        let store = Store::open(StoreOptions::default()).unwrap();
        falq_orchestration::init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let harnesses = Arc::new(HarnessService::open(Arc::clone(&store)).await.unwrap());
        let orchestration = Arc::new(OrchestrationService::new(
            Arc::clone(&store),
            kernel,
            Arc::clone(&hub),
        ));
        let runner = TurnRunner::new(orchestration, harnesses, Arc::clone(&hub));

        let mut sub = hub.subscribe("thread:t-cancel", None, None);

        runner
            .start_turn(StartTurnRequest {
                thread_id: "t-cancel".to_owned(),
                command: Some(vec!["sh".to_owned(), "-c".to_owned(), "sleep 30".to_owned()]),
                ..StartTurnRequest::default()
            })
            .await
            .unwrap();

        assert!(runner.is_turn_active("t-cancel"));
        assert_eq!(runner.active_turn_count(), 1);

        // Duplicate start_turn on same thread must return Conflict.
        let dup = runner
            .start_turn(StartTurnRequest {
                thread_id: "t-cancel".to_owned(),
                command: Some(vec!["sh".to_owned(), "-c".to_owned(), "echo hi".to_owned()]),
                ..StartTurnRequest::default()
            })
            .await;
        assert!(matches!(dup, Err(DomainError::Conflict { .. })));

        // Answer approval forwards to active turn.
        runner
            .answer_approval("t-cancel", "call_1".to_owned(), true)
            .await
            .unwrap();

        // Cancel stops the running child and emits turn_failed with cancelled=true.
        assert!(runner.cancel_turn("t-cancel"));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_cancelled = false;
        while !saw_cancelled {
            let frame = tokio::time::timeout_at(deadline, sub.rx.recv())
                .await
                .expect("timed out waiting for cancellation")
                .expect("channel closed");
            if frame.event == "turn_failed" {
                let payload: Value = serde_json::from_slice(&frame.data).unwrap();
                assert_eq!(payload.get("cancelled").and_then(Value::as_bool), Some(true));
                saw_cancelled = true;
            }
        }
        assert!(saw_cancelled);

        for _ in 0..50 {
            if !runner.is_turn_active("t-cancel") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!runner.is_turn_active("t-cancel"));
    }
}
