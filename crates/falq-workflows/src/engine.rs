//! Durable Workflows Engine on `falq_durable::Kernel` (ONE journal, ZERO duplicate queues).
//!
//! Full 10 `workflows.*` RPC operations:
//! - `list`
//! - `get`
//! - `start`
//! - `cancel`
//! - `resume`
//! - `respond` (resolves awakeable token)
//! - `counts`
//! - `list_definitions`
//! - `validate_definition`
//! - `subscribe` (publishes live updates to `falq_realtime::Hub` on channel `"workflows"`)
//!
//! Plus definition persistence helpers (`save_definition`, `get_definition`, `delete_definition`)
//! and declarative step execution (`execute_run`) wired directly into `falq_durable::Kernel`.

use std::sync::Arc;
use std::time::Duration;

use falq_durable::{DurableError, Kernel, PendingAwakeable, RunCounts, RunRecord, RunStatus, StartRunParams, StepRecord};
use falq_realtime::{Hub, Subscription};
use falq_store::Store;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::definition::{
    DefinitionFormat, StepKind, StoredWorkflowDefinition, ValidateDefinitionResult,
    WorkflowDefinition, WorkflowDefinitionSummary, delete_definition_row, evaluate_when,
    get_definition_row, list_definition_rows, parse_definition, save_definition_row,
    validate_definition, validate_definition_source,
};
use crate::{WorkflowError, now_ms};

/// Realtime Hub channel for live workflow run updates.
pub const WORKFLOWS_CHANNEL: &str = "workflows";

/// DTO mirror of `falq_durable::RunRecord` with `TS` + `ToSchema` derives.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunDto {
    pub run_id: String,
    pub kind: String,
    pub object_key: String,
    pub workflow_name: String,
    pub workflow_version: String,
    pub idempotency_key: String,
    pub parent_run_id: String,
    pub detached: bool,
    pub status: String,
    pub title: String,
    pub detail: String,
    pub payload_json: String,
    pub result_json: String,
    pub resumes_at_ms: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub ended_at_ms: i64,
}

impl From<RunRecord> for WorkflowRunDto {
    fn from(r: RunRecord) -> Self {
        Self {
            run_id: r.run_id,
            kind: r.kind,
            object_key: r.object_key,
            workflow_name: r.workflow_name,
            workflow_version: r.workflow_version,
            idempotency_key: r.idempotency_key,
            parent_run_id: r.parent_run_id,
            detached: r.detached,
            status: r.status.as_ref().to_owned(),
            title: r.title,
            detail: r.detail,
            payload_json: r.payload_json,
            result_json: r.result_json,
            resumes_at_ms: r.resumes_at_ms,
            created_at_ms: r.created_at_ms,
            updated_at_ms: r.updated_at_ms,
            ended_at_ms: r.ended_at_ms,
        }
    }
}

/// DTO mirror of `falq_durable::StepRecord` with `TS` + `ToSchema` derives.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStepDto {
    pub run_id: String,
    pub step_name: String,
    pub kind: String,
    pub replay_policy: String,
    pub status: String,
    pub attempts: i64,
    pub output_json: String,
    pub error_text: String,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
}

impl From<StepRecord> for WorkflowStepDto {
    fn from(s: StepRecord) -> Self {
        Self {
            run_id: s.run_id,
            step_name: s.step_name,
            kind: s.kind,
            replay_policy: s.replay_policy,
            status: s.status,
            attempts: s.attempts,
            output_json: s.output_json,
            error_text: s.error_text,
            started_at_ms: s.started_at_ms,
            ended_at_ms: s.ended_at_ms,
        }
    }
}

/// DTO mirror of `falq_durable::PendingAwakeable` with `TS` + `ToSchema` derives.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PendingAwakeableDto {
    pub awakeable_id: String,
    pub run_id: String,
    pub name: String,
    pub kind: String,
    pub token: String,
    pub request_json: String,
    pub created_at_ms: i64,
}

impl From<PendingAwakeable> for PendingAwakeableDto {
    fn from(a: PendingAwakeable) -> Self {
        Self {
            awakeable_id: a.awakeable_id,
            run_id: a.run_id,
            name: a.name,
            kind: a.kind,
            token: a.token,
            request_json: a.request_json,
            created_at_ms: a.created_at_ms,
        }
    }
}

/// Aggregate run counts returned by `workflows.counts`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCountsDto {
    pub running: i64,
    pub waiting: i64,
    pub paused: i64,
    pub completed: i64,
    pub failed_or_stopped: i64,
    pub cancelled: i64,
}

impl From<RunCounts> for WorkflowCountsDto {
    fn from(c: RunCounts) -> Self {
        Self {
            running: c.running,
            waiting: c.waiting,
            paused: c.paused,
            completed: c.completed,
            failed_or_stopped: c.failed_or_stopped,
            cancelled: c.cancelled,
        }
    }
}

/// Full detail snapshot returned by `workflows.get`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDetailDto {
    pub run: WorkflowRunDto,
    pub steps: Vec<WorkflowStepDto>,
    pub pending_awakeables: Vec<PendingAwakeableDto>,
}

/// Input payload for `workflows.start`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartWorkflowInput {
    pub workflow_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub detached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | undefined")]
    #[schema(value_type = Option<Object>)]
    pub payload: Option<serde_json::Value>,
}

/// Result of `workflows.start`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartWorkflowResult {
    pub run_id: String,
    pub created: bool,
    pub status: String,
}

/// Input payload for `workflows.respond` (resolves or fails an awakeable token).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RespondWorkflowInput {
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | undefined")]
    #[schema(value_type = Option<Object>)]
    pub response: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Outcome of executing a declarative [`WorkflowDefinition`] through `falq_durable::Kernel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ExecutionOutcome {
    /// All steps finished and the run reached `completed`.
    Completed,
    /// Run suspended cleanly (zero-RAM `sleep`, pending `awakeable`, or queued FIFO `pool`).
    Suspended { reason: String },
    /// Run parked at an interrupted `at_most_once` step and requires explicit `resume`.
    Paused { step_name: String },
    /// Step failed and LIFO saga compensations were unwound.
    Compensated { error: String },
}

/// Durable Workflows Service exposing all 10 `workflows.*` RPC operations.
#[derive(Clone, Debug)]
pub struct WorkflowService {
    store: Arc<Store>,
    kernel: Arc<Kernel>,
    hub: Arc<Hub>,
}

impl WorkflowService {
    /// Creates a new [`WorkflowService`] wired to `store`, `kernel`, and `hub`.
    #[must_use]
    pub fn new(store: Arc<Store>, kernel: Arc<Kernel>, hub: Arc<Hub>) -> Self {
        Self { store, kernel, hub }
    }

    /// Returns a reference to the underlying [`Kernel`].
    #[must_use]
    pub fn kernel(&self) -> &Arc<Kernel> {
        &self.kernel
    }

    /// `workflows.list`
    pub async fn list(
        &self,
        kind: Option<&str>,
        status: Option<RunStatus>,
        limit: usize,
    ) -> Result<Vec<WorkflowRunDto>, WorkflowError> {
        let runs = self.kernel.list_runs(kind, status, limit).await?;
        Ok(runs.into_iter().map(WorkflowRunDto::from).collect())
    }

    /// `workflows.get`
    pub async fn get(&self, run_id: &str) -> Result<Option<WorkflowDetailDto>, WorkflowError> {
        let Some(run) = self.kernel.get_run(run_id).await? else {
            return Ok(None);
        };
        let steps = self.kernel.get_run_steps(run_id).await?;
        let pending = self.kernel.list_pending_awakeables(Some(run_id)).await?;
        Ok(Some(WorkflowDetailDto {
            run: WorkflowRunDto::from(run),
            steps: steps.into_iter().map(WorkflowStepDto::from).collect(),
            pending_awakeables: pending.into_iter().map(PendingAwakeableDto::from).collect(),
        }))
    }

    /// `workflows.start`
    pub async fn start(
        &self,
        input: StartWorkflowInput,
    ) -> Result<StartWorkflowResult, WorkflowError> {
        let wf_name = input.workflow_name.trim().to_owned();
        if wf_name.is_empty() {
            return Err(WorkflowError::Validation(
                "workflowName must not be empty".to_owned(),
            ));
        }
        let version = input
            .workflow_version
            .unwrap_or_else(|| "1.0.0".to_owned());
        let obj_key = input
            .object_key
            .unwrap_or_else(|| format!("wf:{wf_name}"));
        let payload_json = match input.payload {
            Some(v) => serde_json::to_string(&v)?,
            None => "{}".to_owned(),
        };
        let title = input.title.unwrap_or_else(|| wf_name.clone());

        let (run_id, created) = self
            .kernel
            .start_run(
                StartRunParams::builder()
                    .kind("workflow".to_owned())
                    .object_key(obj_key)
                    .workflow_name(wf_name)
                    .workflow_version(version)
                    .idempotency_key(input.idempotency_key.unwrap_or_default())
                    .detached(input.detached)
                    .title(title)
                    .payload_json(payload_json)
                    .build(),
            )
            .await?;

        let status = self
            .kernel
            .get_run(&run_id)
            .await?
            .map(|r| r.status.as_ref().to_owned())
            .unwrap_or_else(|| RunStatus::Running.as_ref().to_owned());

        let res = StartWorkflowResult {
            run_id,
            created,
            status,
        };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::Workflows, "started", &res);
        Ok(res)
    }

    /// `workflows.cancel`
    pub async fn cancel(&self, run_id: &str, reason: &str) -> Result<Vec<String>, WorkflowError> {
        let woken = self.kernel.cancel_run(run_id, reason).await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::Workflows,
            "cancelled",
            &serde_json::json!({ "runId": run_id, "reason": reason }),
        );
        Ok(woken)
    }

    /// `workflows.resume`
    pub async fn resume(
        &self,
        run_id: &str,
        step_name: Option<&str>,
    ) -> Result<(), WorkflowError> {
        self.kernel.resume_paused_run(run_id, step_name).await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::Workflows,
            "resumed",
            &serde_json::json!({ "runId": run_id, "stepName": step_name }),
        );
        Ok(())
    }

    /// `workflows.respond` — resolves (or fails) a pending awakeable token.
    pub async fn respond(&self, input: RespondWorkflowInput) -> Result<String, WorkflowError> {
        let run_id = if let Some(ref err_text) = input.error {
            self.kernel.fail_awakeable(&input.token, err_text).await?
        } else {
            let res_json = match input.response {
                Some(v) => serde_json::to_string(&v)?,
                None => "{}".to_owned(),
            };
            self.kernel.resolve_awakeable(&input.token, &res_json).await?
        };
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::Workflows,
            "responded",
            &serde_json::json!({ "runId": run_id, "token": input.token }),
        );
        Ok(run_id)
    }

    /// `workflows.counts`
    pub async fn counts(&self, kind: Option<&str>) -> Result<WorkflowCountsDto, WorkflowError> {
        let c = self.kernel.run_counts(kind).await?;
        Ok(WorkflowCountsDto::from(c))
    }

    /// `workflows.listDefinitions`
    pub async fn list_definitions(&self) -> Result<Vec<WorkflowDefinitionSummary>, WorkflowError> {
        Ok(list_definition_rows(&self.store).await?)
    }

    /// `workflows.validateDefinition`
    #[must_use]
    pub fn validate_definition(
        &self,
        source: &str,
        format: DefinitionFormat,
    ) -> ValidateDefinitionResult {
        validate_definition_source(source, format)
    }

    /// `workflows.subscribe` — subscribes to live updates on `falq_realtime::Hub` channel `"workflows"`.
    #[must_use]
    pub fn subscribe(&self, cursor_epoch: Option<&str>, cursor_offset: Option<u64>) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::Workflows,
            cursor_epoch,
            cursor_offset,
        )
    }

    /// Persists a validated `.toml` or `.json` workflow definition.
    pub async fn save_definition(
        &self,
        source: &str,
        format: DefinitionFormat,
    ) -> Result<StoredWorkflowDefinition, WorkflowError> {
        let def = parse_definition(source, format).map_err(|issues| {
            let msg = issues
                .into_iter()
                .map(|i| format!("{}: {}", i.path, i.message))
                .collect::<Vec<_>>()
                .join("; ");
            WorkflowError::Validation(msg)
        })?;
        let issues = validate_definition(&def);
        if !issues.is_empty() {
            let msg = issues
                .into_iter()
                .map(|i| format!("{}: {}", i.path, i.message))
                .collect::<Vec<_>>()
                .join("; ");
            return Err(WorkflowError::Validation(msg));
        }
        let stored = save_definition_row(&self.store, format, source, &def, now_ms()).await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::Workflows,
            "definition_saved",
            &serde_json::json!({ "name": stored.name, "version": stored.version }),
        );
        Ok(stored)
    }

    /// Fetches a single persisted workflow definition by name.
    pub async fn get_definition(
        &self,
        name: &str,
    ) -> Result<Option<StoredWorkflowDefinition>, WorkflowError> {
        Ok(get_definition_row(&self.store, name).await?)
    }

    /// Deletes a persisted workflow definition by name.
    pub async fn delete_definition(&self, name: &str) -> Result<bool, WorkflowError> {
        let removed = delete_definition_row(&self.store, name).await?;
        if removed {
            let _ = self.hub.publish(
                WORKFLOWS_CHANNEL,
                "definition_deleted",
                &serde_json::json!({ "name": name }),
            );
        }
        Ok(removed)
    }

    /// Executes a declarative [`WorkflowDefinition`] through `falq_durable::Kernel`.
    ///
    /// Every primitive routes through the single `falq_durable::Kernel` journal:
    /// - `when` CEL guards skip steps cleanly
    /// - `pool` enforces FIFO concurrency caps via `acquire_pool`
    /// - `compensate` pushes LIFO saga hooks via `push_compensation`
    /// - `sleep` parks with zero RAM via `sleep`
    /// - `wait`/`ask` parks on awakeables via `create_or_get_awakeable`
    /// - `action` runs via `step` / `step_with_retry` and unwinds compensations on error
    pub async fn execute_definition<F, Fut>(
        &self,
        run_id: &str,
        def: &WorkflowDefinition,
        payload: &serde_json::Value,
        mut run_action: F,
    ) -> Result<ExecutionOutcome, WorkflowError>
    where
        F: FnMut(String, serde_json::Value) -> Fut,
        Fut: std::future::Future<Output = Result<serde_json::Value, String>>,
    {
        for step in &def.steps {
            let should_run = evaluate_when(step.when.as_deref(), payload)
                .map_err(WorkflowError::Validation)?;
            if !should_run {
                continue;
            }

            if let Some(ref pool) = step.pool {
                let (acquired, ahead) = self
                    .kernel
                    .acquire_pool(&pool.name, pool.max_concurrency, run_id, &step.name)
                    .await?;
                if !acquired {
                    let _ = self
                        .kernel
                        .set_run_status(
                            run_id,
                            RunStatus::Waiting,
                            &format!("waiting on pool {} (ahead: {ahead})", pool.name),
                        )
                        .await;
                    return Ok(ExecutionOutcome::Suspended {
                        reason: format!("pool:{}:{ahead}", pool.name),
                    });
                }
            }

            match step.kind {
                StepKind::Sleep => {
                    let dur = Duration::from_millis(step.sleep_ms.unwrap_or(0));
                    match self.kernel.sleep(run_id, &step.name, dur).await {
                        Ok(()) => {}
                        Err(DurableError::Suspended) => {
                            let _ = self.hub.publish_topic(
                                &falq_types::StreamTopic::Workflows,
                                "suspended",
                                &serde_json::json!({ "runId": run_id, "step": step.name }),
                            );
                            return Ok(ExecutionOutcome::Suspended {
                                reason: format!("sleep:{}", step.name),
                            });
                        }
                        Err(other) => return Err(other.into()),
                    }
                }
                StepKind::Wait | StepKind::Ask => {
                    let kind_str = if matches!(step.kind, StepKind::Ask) {
                        "ask"
                    } else {
                        "wait"
                    };
                    let req_json = step
                        .input
                        .as_ref()
                        .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "{}".to_owned()))
                        .unwrap_or_else(|| "{}".to_owned());
                    let awk = self
                        .kernel
                        .create_or_get_awakeable(
                            run_id,
                            &step.name,
                            kind_str,
                            &req_json,
                            step.signal_key.as_deref(),
                        )
                        .await?;
                    if awk.status == "pending" {
                        let _ = self.hub.publish_topic(
                            &falq_types::StreamTopic::Workflows,
                            "awaiting",
                            &serde_json::json!({
                                "runId": run_id,
                                "step": step.name,
                                "token": awk.token
                            }),
                        );
                        return Ok(ExecutionOutcome::Suspended {
                            reason: format!("awakeable:{}", awk.token),
                        });
                    }
                    if awk.status == "failed" || awk.status == "cancelled" {
                        let _ = self.kernel.release_pools_for_run(run_id).await;
                        let _ = self
                            .kernel
                            .unwind_compensations(run_id, RunStatus::Stopped)
                            .await;
                        return Ok(ExecutionOutcome::Compensated {
                            error: if awk.error_text.is_empty() {
                                format!("awakeable {}", awk.status)
                            } else {
                                awk.error_text
                            },
                        });
                    }
                }
                StepKind::Action => {
                    let action_name = step
                        .action
                        .clone()
                        .unwrap_or_else(|| step.name.clone());
                    let step_input = step.input.clone().unwrap_or_else(|| payload.clone());
                    let policy = step.replay_policy.into();

                    let res = if let Some(ref retry) = step.retry {
                        self.kernel
                            .step_with_retry(
                                run_id,
                                &step.name,
                                policy,
                                retry.max_attempts as usize,
                                Duration::from_millis(retry.min_delay_ms),
                                || run_action(action_name.clone(), step_input.clone()),
                            )
                            .await
                    } else {
                        self.kernel
                            .step(run_id, &step.name, policy, || {
                                run_action(action_name.clone(), step_input.clone())
                            })
                            .await
                    };

                    match res {
                        Ok(out) => {
                            if let Some(ref comp_handler) = step.compensate {
                                let out_json = serde_json::to_string(&out)?;
                                self.kernel
                                    .push_compensation(run_id, &step.name, comp_handler, &out_json)
                                    .await?;
                            }
                        }
                        Err(DurableError::AtMostOncePaused(sn)) => {
                            return Ok(ExecutionOutcome::Paused { step_name: sn });
                        }
                        Err(DurableError::Suspended) => {
                            return Ok(ExecutionOutcome::Suspended {
                                reason: format!("step:{}", step.name),
                            });
                        }
                        Err(err) => {
                            let _ = self.kernel.release_pools_for_run(run_id).await;
                            let _ = self
                                .kernel
                                .unwind_compensations(run_id, RunStatus::Stopped)
                                .await;
                            return Ok(ExecutionOutcome::Compensated {
                                error: err.to_string(),
                            });
                        }
                    }
                }
            }
        }

        let _ = self.kernel.release_pools_for_run(run_id).await;
        self.kernel
            .set_run_status(run_id, RunStatus::Completed, "completed")
            .await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::Workflows,
            "completed",
            &serde_json::json!({ "runId": run_id }),
        );
        Ok(ExecutionOutcome::Completed)
    }
}
