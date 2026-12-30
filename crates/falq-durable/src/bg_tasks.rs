//! Durable In-Turn Background Tasks (`task-N` + `manage_task`) & In-Turn Schedules
//! (`DurationSeconds` / `CronExpression` / `TimerCondition` / `MaxIterations` / `IsDaemon`)
//! co-committed directly on `falq-durable`'s unified SQLite journal.

use std::time::Duration;

use falq_store::StoreError;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::{DurableError, Kernel, RunStatus, StartRunParams, new_token};

/// Lifecycle state of a durable background task (`task-N`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BgTaskRecord {
    pub task_id: String,
    pub run_id: String,
    pub thread_id: String,
    pub command: String,
    pub status: RunStatus,
    pub pid: Option<u32>,
    pub exit_code: Option<i32>,
    pub output_tail: String,
    pub is_daemon: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Durable in-turn timer / recurring schedule (`schedule` tool parity).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InTurnScheduleSpec {
    pub thread_id: String,
    pub prompt: String,
    pub duration_seconds: Option<u64>,
    pub cron_expression: Option<String>,
    pub timer_condition: String,
    pub max_iterations: Option<u32>,
    pub is_daemon: bool,
    pub exact_timing: bool,
}

/// Persisted in-turn schedule record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InTurnScheduleRecord {
    pub schedule_id: String,
    pub run_id: String,
    pub thread_id: String,
    pub prompt: String,
    pub status: RunStatus,
    pub wake_at_ms: i64,
    pub is_daemon: bool,
}

const MAX_OUTPUT_TAIL_BYTES: usize = 32 * 1024;

impl Kernel {
    /// Registers a durable background task (`task-<hex>`) in `durable_runs` (`kind = "bg_task"`).
    pub async fn register_bg_task(
        &self,
        thread_id: &str,
        command: &str,
        pid: Option<u32>,
        is_daemon: bool,
    ) -> Result<BgTaskRecord, DurableError> {
        let task_id = new_token("task-");
        let payload = serde_json::json!({
            "taskId": task_id,
            "threadId": thread_id,
            "command": command,
            "pid": pid,
            "exitCode": serde_json::Value::Null,
            "outputTail": "",
            "isDaemon": is_daemon,
        })
        .to_string();
        let (run_id, _) = self
            .start_run(
                StartRunParams::builder()
                    .run_id(task_id.clone())
                    .kind("bg_task".to_owned())
                    .object_key(format!("bg_task:{thread_id}:{task_id}"))
                    .title(command.chars().take(80).collect::<String>())
                    .detached(is_daemon)
                    .payload_json(payload)
                    .build(),
            )
            .await?;
        let now = self.now_ms();
        Ok(BgTaskRecord {
            task_id,
            run_id,
            thread_id: thread_id.to_owned(),
            command: command.to_owned(),
            status: RunStatus::Running,
            pid,
            exit_code: None,
            output_tail: String::new(),
            is_daemon,
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    /// Appends bounded output bytes (`<= 32 KiB` tail) to a durable background task.
    pub async fn append_bg_task_output(
        &self,
        task_id: &str,
        chunk: &str,
    ) -> Result<(), DurableError> {
        let tid = task_id.to_owned();
        let chunk_owned = chunk.to_owned();
        let now = self.now_ms();
        self.store
            .write(move |conn| {
                let payload_str: Option<String> = conn
                    .query_row(
                        "SELECT payload_json FROM durable_runs WHERE run_id = ?1 AND kind = 'bg_task' LIMIT 1",
                        [&tid],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(raw) = payload_str else {
                    return Err(StoreError::NotFound(format!("bg_task {tid}")));
                };
                let mut v: serde_json::Value =
                    serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}));
                let mut tail = v
                    .get("outputTail")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                tail.push_str(&chunk_owned);
                if tail.len() > MAX_OUTPUT_TAIL_BYTES {
                    let mut start = tail.len() - MAX_OUTPUT_TAIL_BYTES;
                    while !tail.is_char_boundary(start) && start < tail.len() {
                        start += 1;
                    }
                    tail = tail[start..].to_owned();
                }
                v["outputTail"] = serde_json::Value::String(tail);
                let encoded = v.to_string();
                conn.execute(
                    "UPDATE durable_runs SET payload_json = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                    params![encoded, now, tid],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Completes or terminates a durable background task and records its exit code.
    pub async fn finish_bg_task(
        &self,
        task_id: &str,
        exit_code: Option<i32>,
        status: RunStatus,
        detail: &str,
    ) -> Result<(), DurableError> {
        let tid = task_id.to_owned();
        let now = self.now_ms();
        let st = status.as_ref().to_owned();
        let det = detail.to_owned();
        self.store
            .write(move |conn| {
                let payload_str: Option<String> = conn
                    .query_row(
                        "SELECT payload_json FROM durable_runs WHERE run_id = ?1 AND kind = 'bg_task' LIMIT 1",
                        [&tid],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(raw) = payload_str {
                    let mut v: serde_json::Value =
                        serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}));
                    v["exitCode"] = match exit_code {
                        Some(code) => serde_json::json!(code),
                        None => serde_json::Value::Null,
                    };
                    let encoded = v.to_string();
                    conn.execute(
                        "UPDATE durable_runs SET payload_json = ?1, status = ?2, detail = ?3, updated_at_ms = ?4, ended_at_ms = ?4 WHERE run_id = ?5",
                        params![encoded, st, det, now, tid],
                    )?;
                }
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Lists durable background tasks (optionally filtered to a single `thread_id`).
    pub async fn list_bg_tasks(
        &self,
        thread_id: Option<&str>,
    ) -> Result<Vec<BgTaskRecord>, DurableError> {
        let runs = self.list_runs(Some("bg_task"), None, 200).await?;
        let mut out = Vec::new();
        for run in runs {
            let v: serde_json::Value =
                serde_json::from_str(&run.payload_json).unwrap_or_else(|_| serde_json::json!({}));
            let tid = v
                .get("threadId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_owned();
            if let Some(filter) = thread_id
                && tid != filter
            {
                continue;
            }
            out.push(BgTaskRecord {
                task_id: run.run_id.clone(),
                run_id: run.run_id,
                thread_id: tid,
                command: v
                    .get("command")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(&run.title)
                    .to_owned(),
                status: run.status,
                pid: v
                    .get("pid")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u32::try_from(p).ok()),
                exit_code: v
                    .get("exitCode")
                    .and_then(serde_json::Value::as_i64)
                    .and_then(|c| i32::try_from(c).ok()),
                output_tail: v
                    .get("outputTail")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                is_daemon: run.detached,
                created_at_ms: run.created_at_ms,
                updated_at_ms: run.updated_at_ms,
            });
        }
        Ok(out)
    }

    /// Creates a zero-RAM durable in-turn schedule (`DurationSeconds` / `CronExpression`).
    pub async fn create_in_turn_schedule(
        &self,
        spec: InTurnScheduleSpec,
    ) -> Result<InTurnScheduleRecord, DurableError> {
        let sched_id = new_token("sched-");
        let delay = Duration::from_secs(spec.duration_seconds.unwrap_or(60).max(1));
        let payload = serde_json::to_string(&spec)?;
        let (run_id, _) = self
            .start_run(
                StartRunParams::builder()
                    .run_id(sched_id.clone())
                    .kind("in_turn_schedule".to_owned())
                    .object_key(format!("schedule:{}:{sched_id}", spec.thread_id))
                    .title(spec.prompt.chars().take(80).collect::<String>())
                    .detached(spec.is_daemon)
                    .payload_json(payload)
                    .build(),
            )
            .await?;

        // Park as a zero-RAM durable timer in `durable_timers`.
        let _ = self.sleep(&run_id, "fire", delay).await;
        let wake_at_ms = self.now_ms() + delay.as_millis() as i64;
        Ok(InTurnScheduleRecord {
            schedule_id: sched_id,
            run_id,
            thread_id: spec.thread_id,
            prompt: spec.prompt,
            status: RunStatus::Waiting,
            wake_at_ms,
            is_daemon: spec.is_daemon,
        })
    }

    /// Startup orphan sweep for `bg_task` runs whose OS processes died when the server restarted.
    pub async fn mark_orphaned_bg_tasks_stopped(&self) -> Result<usize, DurableError> {
        let now = self.now_ms();
        let n = self
            .store
            .write(move |conn| {
                let updated = conn.execute(
                    "UPDATE durable_runs
                     SET status = 'stopped', detail = 'server restarted', updated_at_ms = ?1, ended_at_ms = ?1
                     WHERE kind = 'bg_task' AND status = 'running'",
                    [now],
                )?;
                Ok(updated)
            })
            .await?;
        Ok(n)
    }
}
