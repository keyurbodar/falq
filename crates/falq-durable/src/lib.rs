//! Unified DBOS + Restate Durability Kernel on native C `rusqlite` WAL:
//! - Keyed Virtual Objects (`exclusive(object_key, fut)`)
//! - Co-Committed Step Memoization (`step()`) + `ReplayPolicy::AtMostOnce` crash pause
//! - Universal Awakeables + Early-Signal Buffering
//! - Zero-RAM Durable Timers (`sleep()` returning `DurableError::Suspended`)
//! - FIFO Concurrency Pools with exact `ahead` counts
//! - LIFO Saga Unwind (`durable_compensations`)
//! - Durable In-Turn Background Tasks (`task-N`) & Zero-RAM In-Turn Schedules

pub mod bg_tasks;
pub mod leases;

pub use bg_tasks::{BgTaskRecord, InTurnScheduleRecord, InTurnScheduleSpec};
pub use leases::{FileGuard, LeaseError, LeaseMode, WorkspaceLease, WorkspaceLeaseManager};

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock, Weak};
use std::time::Duration;

use backon::{ExponentialBuilder, Retryable};
use bon::Builder;
use falq_store::{Store, StoreError};
use papaya::HashMap as LockFreeMap;
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumString};
use thiserror::Error;
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

/// Canonical durable run lifecycle status.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display, EnumString,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum RunStatus {
    Running,
    Waiting,
    Paused,
    Compensating,
    Completed,
    Stopped,
    Skipped,
    Cancelled,
}

impl RunStatus {
    /// Returns `true` if the run has reached a terminal state.
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        match self {
            Self::Completed | Self::Stopped | Self::Skipped | Self::Cancelled => true,
            Self::Running | Self::Waiting | Self::Paused | Self::Compensating => false,
        }
    }
}

/// Replay policy governing crash recovery for a durable step.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display,
    EnumString,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ReplayPolicy {
    #[default]
    Idempotent,
    AtMostOnce,
}

/// Errors produced by [`Kernel`].
#[derive(Debug, Error)]
pub enum DurableError {
    #[error("durable execution suspended (zero-RAM park)")]
    Suspended,
    #[error("at_most_once step {0:?} crashed mid-flight and requires manual resume")]
    AtMostOncePaused(String),
    #[error("awakeable already resolved")]
    AlreadyResolved,
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("execution error: {0}")]
    Execution(String),
}

/// Parameters for starting an idempotent durable run.
#[derive(Clone, Debug, Default, Builder)]
pub struct StartRunParams {
    pub run_id: Option<String>,
    #[builder(default)]
    pub kind: String,
    #[builder(default)]
    pub object_key: String,
    #[builder(default)]
    pub workflow_name: String,
    #[builder(default)]
    pub workflow_version: String,
    #[builder(default)]
    pub idempotency_key: String,
    #[builder(default)]
    pub parent_run_id: String,
    #[builder(default)]
    pub parent_step: String,
    #[builder(default)]
    pub detached: bool,
    #[builder(default)]
    pub title: String,
    #[builder(default)]
    pub payload_json: String,
}

/// Persisted durable run record (`workflows.get` / `workflows.list`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub run_id: String,
    pub kind: String,
    pub object_key: String,
    pub workflow_name: String,
    pub workflow_version: String,
    pub idempotency_key: String,
    pub parent_run_id: String,
    pub detached: bool,
    pub status: RunStatus,
    pub title: String,
    pub detail: String,
    pub payload_json: String,
    pub result_json: String,
    pub resumes_at_ms: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub ended_at_ms: i64,
}

/// Persisted durable step record (`workflows.get` step timeline).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepRecord {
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

/// Aggregate run counts by lifecycle bucket (`workflows.counts`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCounts {
    pub running: i64,
    pub waiting: i64,
    pub paused: i64,
    pub completed: i64,
    pub failed_or_stopped: i64,
    pub cancelled: i64,
}

/// Pending awakeable summary (`list_pending_awakeables`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAwakeable {
    pub awakeable_id: String,
    pub run_id: String,
    pub name: String,
    pub kind: String,
    pub token: String,
    pub request_json: String,
    pub created_at_ms: i64,
}

/// Transactional outbox item (T3 `EffectOutbox.ts` parity).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEntry {
    pub outbox_id: String,
    pub topic: String,
    pub dedupe_key: String,
    pub payload_json: String,
    pub attempts: i64,
    pub max_attempts: i64,
    pub available_at_ms: i64,
}

/// Idempotent client command receipt (T3 `CommandReceiptStore.ts` parity).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandReceipt {
    pub command_id: String,
    pub command_type: String,
    pub aggregate_id: String,
    pub status: String,
    pub result_json: String,
    pub created_at_ms: i64,
}

/// Outcome of `create_or_get_awakeable`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AwakeableResult {
    pub token: String,
    pub status: String,
    pub result_json: String,
    pub error_text: String,
}

/// Async LIFO saga compensation handler.
pub type CompensationFn = Arc<
    dyn Fn(String, String, serde_json::Value) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

/// Unified DBOS + Restate durability engine shared across all Falq Layer-2 crates.
pub struct Kernel {
    store: Arc<Store>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    objects: LockFreeMap<Arc<str>, Weak<Mutex<()>>>,
    comp_handlers: RwLock<HashMap<String, CompensationFn>>,
    timer_notify: Arc<Notify>,
}

impl std::fmt::Debug for Kernel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kernel")
            .field("active_objects", &self.objects.len())
            .finish()
    }
}

impl Kernel {
    /// Creates a new [`Kernel`] backed by `store`.
    #[must_use]
    pub fn new(store: Arc<Store>) -> Arc<Self> {
        let base_wall = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let base_instant = tokio::time::Instant::now();
        // Anchored to tokio::time::Instant so `#[tokio::test(start_paused = true)]` advances virtual time!
        let clock = Arc::new(move || base_wall + base_instant.elapsed().as_millis() as i64);
        Arc::new(Self {
            store,
            clock,
            objects: LockFreeMap::new(),
            comp_handlers: RwLock::new(HashMap::new()),
            timer_notify: Arc::new(Notify::new()),
        })
    }

    fn now_ms(&self) -> i64 {
        (self.clock)()
    }

    /// Wakes the event-driven timer recovery loop immediately.
    pub fn notify_timers(&self) {
        self.timer_notify.notify_one();
    }

    /// Registers a named LIFO saga compensation handler.
    pub fn register_compensation(&self, name: impl Into<String>, handler: CompensationFn) {
        if let Ok(mut guard) = self.comp_handlers.write() {
            guard.insert(name.into(), handler);
        }
    }

    /// Restate-style Keyed Virtual Object single-writer lock for `object_key` on lock-free `papaya`.
    /// Identical keys serialize deterministically; different keys run 100% concurrently.
    pub async fn exclusive<T, Fut>(&self, object_key: &str, fut: Fut) -> T
    where
        Fut: Future<Output = T>,
    {
        let key: Arc<str> = Arc::from(object_key);
        let lock = {
            let map = self.objects.pin();
            if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
                existing
            } else {
                let fresh = Arc::new(Mutex::new(()));
                let weak = Arc::downgrade(&fresh);
                let w = map.update_or_insert_with(
                    Arc::clone(&key),
                    |cur| {
                        if cur.strong_count() > 0 {
                            cur.clone()
                        } else {
                            weak.clone()
                        }
                    },
                    || weak.clone(),
                );
                w.upgrade().unwrap_or(fresh)
            }
        };
        let _guard = lock.lock().await;
        let out = fut.await;
        drop(_guard);
        if Arc::strong_count(&lock) == 1 {
            let map = self.objects.pin();
            let _ = map.remove_if(&key, |_, w| w.strong_count() == 0);
        }
        out
    }

    /// Creates a durable run idempotently. Returns `(run_id, created)`.
    pub async fn start_run(&self, p: StartRunParams) -> Result<(String, bool), DurableError> {
        let now = self.now_ms();
        let run_id = p.run_id.unwrap_or_else(|| new_token("run_"));
        let payload = if p.payload_json.is_empty() {
            "{}".to_owned()
        } else {
            p.payload_json
        };

        let res = self
            .store
            .write(move |conn| {
                if !p.idempotency_key.is_empty() {
                    let existing: Option<String> = conn
                        .query_row(
                            "SELECT run_id FROM durable_runs WHERE workflow_name = ?1 AND workflow_version = ?2 AND idempotency_key = ?3 LIMIT 1",
                            params![p.workflow_name, p.workflow_version, p.idempotency_key],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(id) = existing {
                        return Ok((id, false));
                    }
                }
                conn.execute(
                    "INSERT INTO durable_runs (
                        run_id, kind, object_key, workflow_name, workflow_version, idempotency_key,
                        parent_run_id, parent_step, detached, status, title, payload_json,
                        created_at_ms, updated_at_ms
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                    params![
                        run_id,
                        p.kind,
                        p.object_key,
                        p.workflow_name,
                        p.workflow_version,
                        p.idempotency_key,
                        p.parent_run_id,
                        p.parent_step,
                        i64::from(p.detached),
                        RunStatus::Running.as_ref(),
                        p.title,
                        payload,
                        now,
                        now,
                    ],
                )?;
                Ok((run_id, true))
            })
            .await?;
        Ok(res)
    }

    /// DBOS co-committed memoized step:
    /// - Completed step replays in O(1) without re-executing `f`.
    /// - `AtMostOnce` step found `running` after a crash pauses the run and returns `AtMostOncePaused`.
    pub async fn step<T, F, Fut>(
        &self,
        run_id: &str,
        step_name: &str,
        policy: ReplayPolicy,
        f: F,
    ) -> Result<T, DurableError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();
        let existing: Option<(String, String)> = self
            .store
            .read(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT status, output_json FROM durable_steps WHERE run_id = ?1 AND step_name = ?2 LIMIT 1",
                        params![r_id, s_name],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?)
            })
            .await?;

        if let Some((status, out_json)) = existing {
            if status == "completed" {
                let val: T = serde_json::from_str(&out_json)?;
                return Ok(val);
            }
            if status == "running" && policy == ReplayPolicy::AtMostOnce {
                self.set_run_status(
                    run_id,
                    RunStatus::Paused,
                    &format!("at_most_once step interrupted: {step_name}"),
                )
                .await?;
                return Err(DurableError::AtMostOncePaused(step_name.to_owned()));
            }
        }

        let start_ms = self.now_ms();
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();
        let pol = policy.as_ref().to_owned();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO durable_steps (run_id, step_name, kind, replay_policy, status, attempts, started_at_ms)
                     VALUES (?1, ?2, 'step', ?3, 'running', 1, ?4)
                     ON CONFLICT(run_id, step_name) DO UPDATE SET
                       status = 'running',
                       attempts = durable_steps.attempts + 1,
                       started_at_ms = excluded.started_at_ms",
                    params![r_id, s_name, pol, start_ms],
                )?;
                Ok(())
            })
            .await?;

        match f().await {
            Ok(val) => {
                let out_json = serde_json::to_string(&val)?;
                let end_ms = self.now_ms();
                let r_id = run_id.to_owned();
                let s_name = step_name.to_owned();
                self.store
                    .write(move |conn| {
                        conn.execute(
                            "UPDATE durable_steps SET status = 'completed', output_json = ?1, error_text = '', ended_at_ms = ?2
                             WHERE run_id = ?3 AND step_name = ?4",
                            params![out_json, end_ms, r_id, s_name],
                        )?;
                        Ok(())
                    })
                    .await?;
                Ok(val)
            }
            Err(err_msg) => {
                let end_ms = self.now_ms();
                let r_id = run_id.to_owned();
                let s_name = step_name.to_owned();
                let err_clone = err_msg.clone();
                let _ = self
                    .store
                    .write(move |conn| {
                        conn.execute(
                            "UPDATE durable_steps SET status = 'failed', error_text = ?1, ended_at_ms = ?2
                             WHERE run_id = ?3 AND step_name = ?4",
                            params![err_clone, end_ms, r_id, s_name],
                        )?;
                        Ok(())
                    })
                    .await;
                Err(DurableError::Execution(err_msg))
            }
        }
    }

    /// True DBOS co-committed step: executes domain SQLite mutations AND commits the
    /// `durable_steps` completion in ONE atomic SQLite transaction (zero split-brain on crash).
    pub async fn step_with_tx<T, F>(
        &self,
        run_id: &str,
        step_name: &str,
        f: F,
    ) -> Result<T, DurableError>
    where
        T: Serialize + DeserializeOwned + Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, StoreError> + Send + 'static,
    {
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();
        let now = self.now_ms();
        let out = self
            .store
            .write(move |conn| {
                let existing: Option<(String, String)> = conn
                    .query_row(
                        "SELECT status, output_json FROM durable_steps WHERE run_id = ?1 AND step_name = ?2 LIMIT 1",
                        params![r_id, s_name],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((status, out_json)) = existing
                    && status == "completed"
                {
                    let val: T = serde_json::from_str(&out_json)
                        .map_err(|e| StoreError::Invalid(format!("step_with_tx json: {e}")))?;
                    return Ok(val);
                }

                let val = f(conn)?;
                let out_json = serde_json::to_string(&val)
                    .map_err(|e| StoreError::Invalid(format!("step_with_tx encode: {e}")))?;
                conn.execute(
                    "INSERT INTO durable_steps (run_id, step_name, kind, replay_policy, status, attempts, output_json, error_text, started_at_ms, ended_at_ms)
                     VALUES (?1, ?2, 'tx_step', 'idempotent', 'completed', 1, ?3, '', ?4, ?4)
                     ON CONFLICT(run_id, step_name) DO UPDATE SET
                       status = 'completed',
                       output_json = excluded.output_json,
                       error_text = '',
                       ended_at_ms = excluded.ended_at_ms",
                    params![r_id, s_name, out_json, now],
                )?;
                Ok(val)
            })
            .await?;
        Ok(out)
    }

    /// Durable step with `backon` exponential backoff retries for transient failures.
    pub async fn step_with_retry<T, F, Fut>(
        &self,
        run_id: &str,
        step_name: &str,
        policy: ReplayPolicy,
        max_attempts: usize,
        min_delay: Duration,
        mut f: F,
    ) -> Result<T, DurableError>
    where
        T: Serialize + DeserializeOwned,
        F: FnMut() -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();
        let existing: Option<(String, String)> = self
            .store
            .read(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT status, output_json FROM durable_steps WHERE run_id = ?1 AND step_name = ?2 LIMIT 1",
                        params![r_id, s_name],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?)
            })
            .await?;
        if let Some((status, out_json)) = existing {
            if status == "completed" {
                let val: T = serde_json::from_str(&out_json)?;
                return Ok(val);
            }
            if status == "running" && policy == ReplayPolicy::AtMostOnce {
                self.set_run_status(
                    run_id,
                    RunStatus::Paused,
                    &format!("at_most_once step interrupted: {step_name}"),
                )
                .await?;
                return Err(DurableError::AtMostOncePaused(step_name.to_owned()));
            }
        }

        let start_ms = self.now_ms();
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();
        let pol = policy.as_ref().to_owned();
        let max_att = max_attempts.max(1) as i64;
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO durable_steps (run_id, step_name, kind, replay_policy, status, attempts, max_attempts, started_at_ms)
                     VALUES (?1, ?2, 'step', ?3, 'running', 1, ?4, ?5)
                     ON CONFLICT(run_id, step_name) DO UPDATE SET
                       status = 'running',
                       attempts = durable_steps.attempts + 1,
                       max_attempts = excluded.max_attempts,
                       started_at_ms = excluded.started_at_ms",
                    params![r_id, s_name, pol, max_att, start_ms],
                )?;
                Ok(())
            })
            .await?;

        let backoff = ExponentialBuilder::default()
            .with_min_delay(min_delay)
            .with_max_times(max_attempts.saturating_sub(1));

        let res = (|| f()).retry(backoff).await;
        match res {
            Ok(val) => {
                let out_json = serde_json::to_string(&val)?;
                let end_ms = self.now_ms();
                let r_id = run_id.to_owned();
                let s_name = step_name.to_owned();
                self.store
                    .write(move |conn| {
                        conn.execute(
                            "UPDATE durable_steps SET status = 'completed', output_json = ?1, error_text = '', ended_at_ms = ?2
                             WHERE run_id = ?3 AND step_name = ?4",
                            params![out_json, end_ms, r_id, s_name],
                        )?;
                        Ok(())
                    })
                    .await?;
                Ok(val)
            }
            Err(err_msg) => {
                let end_ms = self.now_ms();
                let r_id = run_id.to_owned();
                let s_name = step_name.to_owned();
                let err_clone = err_msg.clone();
                let _ = self
                    .store
                    .write(move |conn| {
                        conn.execute(
                            "UPDATE durable_steps SET status = 'failed', error_text = ?1, ended_at_ms = ?2
                             WHERE run_id = ?3 AND step_name = ?4",
                            params![err_clone, end_ms, r_id, s_name],
                        )?;
                        Ok(())
                    })
                    .await;
                Err(DurableError::Execution(err_msg))
            }
        }
    }

    /// Zero-RAM durable timer: persists `wake_at_ms` and returns `Err(DurableError::Suspended)`.
    /// Completes immediately on replay once `now >= wake_at_ms`.
    pub async fn sleep(
        &self,
        run_id: &str,
        timer_name: &str,
        dur: Duration,
    ) -> Result<(), DurableError> {
        if dur.is_zero() {
            return Ok(());
        }
        let now = self.now_ms();
        let r_id = run_id.to_owned();
        let t_name = timer_name.to_owned();
        let existing: Option<(i64, i64)> = self
            .store
            .read(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT wake_at_ms, fired FROM durable_timers WHERE run_id = ?1 AND timer_name = ?2 LIMIT 1",
                        params![r_id, t_name],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?)
            })
            .await?;

        if let Some((wake_at, fired)) = existing {
            if fired == 1 || now >= wake_at {
                if fired == 0 {
                    let r_id = run_id.to_owned();
                    let t_name = timer_name.to_owned();
                    let _ = self
                        .store
                        .write(move |conn| {
                            conn.execute(
                                "UPDATE durable_timers SET fired = 1 WHERE run_id = ?1 AND timer_name = ?2",
                                params![r_id, t_name],
                            )?;
                            Ok(())
                        })
                        .await;
                }
                return Ok(());
            }
            return Err(DurableError::Suspended);
        }

        let wake_at = now + dur.as_millis() as i64;
        let r_id = run_id.to_owned();
        let t_name = timer_name.to_owned();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO durable_timers (run_id, timer_name, wake_at_ms, fired, created_at_ms)
                     VALUES (?1, ?2, ?3, 0, ?4)",
                    params![r_id, t_name, wake_at, now],
                )?;
                conn.execute(
                    "UPDATE durable_runs SET status = ?1, resumes_at_ms = ?2, updated_at_ms = ?3 WHERE run_id = ?4",
                    params![RunStatus::Waiting.as_ref(), wake_at, now, r_id],
                )?;
                Ok(())
            })
            .await?;
        self.timer_notify.notify_one();
        Err(DurableError::Suspended)
    }

    /// Buffers a signal that arrived before its awakeable was created.
    pub async fn buffer_early_signal(
        &self,
        signal_key: &str,
        payload_json: &str,
        ttl: Duration,
    ) -> Result<(), DurableError> {
        let now = self.now_ms();
        let exp = now + ttl.as_millis() as i64;
        let key = signal_key.to_owned();
        let payload = payload_json.to_owned();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO durable_early_signals (signal_key, payload_json, created_at_ms, expires_at_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(signal_key) DO UPDATE SET
                       payload_json = excluded.payload_json,
                       expires_at_ms = excluded.expires_at_ms",
                    params![key, payload, now, exp],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Creates or retrieves an awakeable, consuming any matching early signal immediately.
    pub async fn create_or_get_awakeable(
        &self,
        run_id: &str,
        name: &str,
        kind: &str,
        request_json: &str,
        early_signal_key: Option<&str>,
    ) -> Result<AwakeableResult, DurableError> {
        let now = self.now_ms();
        let r_id = run_id.to_owned();
        let a_name = name.to_owned();
        let a_kind = kind.to_owned();
        let req = if request_json.is_empty() {
            "{}".to_owned()
        } else {
            request_json.to_owned()
        };
        let early_key = early_signal_key.map(str::to_owned);

        let out = self
            .store
            .write(move |conn| {
                let existing: Option<AwakeableResult> = conn
                    .query_row(
                        "SELECT token, status, result_json, error_text FROM durable_awakeables WHERE run_id = ?1 AND name = ?2 LIMIT 1",
                        params![r_id, a_name],
                        |r| {
                            Ok(AwakeableResult {
                                token: r.get(0)?,
                                status: r.get(1)?,
                                result_json: r.get(2)?,
                                error_text: r.get(3)?,
                            })
                        },
                    )
                    .optional()?;
                if let Some(found) = existing {
                    return Ok(found);
                }

                let mut status = "pending".to_owned();
                let mut result_json = String::new();
                let mut resolved_at = 0i64;

                if let Some(ref sig_key) = early_key {
                    let buffered: Option<String> = conn
                        .query_row(
                            "SELECT payload_json FROM durable_early_signals WHERE signal_key = ?1 AND expires_at_ms >= ?2 LIMIT 1",
                            params![sig_key, now],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(buf) = buffered {
                        status = "resolved".to_owned();
                        result_json = buf;
                        resolved_at = now;
                        let _ = conn.execute(
                            "DELETE FROM durable_early_signals WHERE signal_key = ?1",
                            [sig_key],
                        );
                    }
                }

                let id = new_token("awk_");
                let token = new_token("wft_");
                conn.execute(
                    "INSERT INTO durable_awakeables (
                        awakeable_id, run_id, name, kind, token, request_json, status, result_json, created_at_ms, resolved_at_ms
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![id, r_id, a_name, a_kind, token, req, status, result_json, now, resolved_at],
                )?;
                if status == "pending" {
                    let _ = conn.execute(
                        "UPDATE durable_runs SET status = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                        params![RunStatus::Waiting.as_ref(), now, r_id],
                    );
                }
                Ok(AwakeableResult {
                    token,
                    status,
                    result_json,
                    error_text: String::new(),
                })
            })
            .await?;
        Ok(out)
    }

    /// Resolves a pending awakeable by token and returns its `run_id`.
    pub async fn resolve_awakeable(
        &self,
        token: &str,
        result_json: &str,
    ) -> Result<String, DurableError> {
        let now = self.now_ms();
        let tok = token.to_owned();
        let res_json = result_json.to_owned();
        let outcome = self
            .store
            .write(move |conn| {
                let row: Option<(String, String)> = conn
                    .query_row(
                        "SELECT run_id, status FROM durable_awakeables WHERE token = ?1 LIMIT 1",
                        [&tok],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let Some((run_id, status)) = row else {
                    return Err(StoreError::NotFound(format!("awakeable {tok}")));
                };
                if status != "pending" {
                    return Ok((run_id, false));
                }
                conn.execute(
                    "UPDATE durable_awakeables SET status = 'resolved', result_json = ?1, resolved_at_ms = ?2 WHERE token = ?3",
                    params![res_json, now, tok],
                )?;
                conn.execute(
                    "UPDATE durable_runs SET status = ?1, updated_at_ms = ?2 WHERE run_id = ?3 AND status = ?4",
                    params![RunStatus::Running.as_ref(), now, run_id, RunStatus::Waiting.as_ref()],
                )?;
                Ok((run_id, true))
            })
            .await?;
        if !outcome.1 {
            return Err(DurableError::AlreadyResolved);
        }
        Ok(outcome.0)
    }

    /// Appends a compensation step onto the run's LIFO saga stack.
    pub async fn push_compensation(
        &self,
        run_id: &str,
        step_name: &str,
        handler_name: &str,
        payload_json: &str,
    ) -> Result<(), DurableError> {
        let now = self.now_ms();
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();
        let h_name = handler_name.to_owned();
        let payload = if payload_json.is_empty() {
            "{}".to_owned()
        } else {
            payload_json.to_owned()
        };
        self.store
            .write(move |conn| {
                let next_seq: i64 = conn.query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM durable_compensations WHERE run_id = ?1",
                    [&r_id],
                    |r| r.get(0),
                )?;
                conn.execute(
                    "INSERT INTO durable_compensations (run_id, seq, step_name, handler_name, payload_json, status, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
                    params![r_id, next_seq, s_name, h_name, payload, now],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Executes all pending compensations for `run_id` in strict LIFO order (`seq DESC`).
    pub async fn unwind_compensations(
        &self,
        run_id: &str,
        final_status: RunStatus,
    ) -> Result<(), DurableError> {
        self.set_run_status(run_id, RunStatus::Compensating, "unwinding saga")
            .await?;
        let r_id = run_id.to_owned();
        let pending: Vec<(i64, String, String, String)> = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT id, step_name, handler_name, payload_json FROM durable_compensations
                     WHERE run_id = ?1 AND status = 'pending' ORDER BY seq DESC",
                )?;
                let rows = stmt
                    .query_map([&r_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await?;

        let mut first_err: Option<String> = None;
        for (id, step_name, handler_name, payload_str) in pending {
            let handler = self
                .comp_handlers
                .read()
                .ok()
                .and_then(|m| m.get(&handler_name).cloned());
            let val: serde_json::Value =
                serde_json::from_str(&payload_str).unwrap_or(serde_json::Value::Null);
            let res = match handler {
                Some(h) => h(run_id.to_owned(), step_name, val).await,
                None => Err(format!("unknown compensation handler {handler_name:?}")),
            };
            let now = self.now_ms();
            let (status, err_text) = match res {
                Ok(()) => ("completed".to_owned(), String::new()),
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e.clone());
                    }
                    ("failed".to_owned(), e)
                }
            };
            let _ = self
                .store
                .write(move |conn| {
                    conn.execute(
                        "UPDATE durable_compensations SET status = ?1, error_text = ?2, executed_at_ms = ?3 WHERE id = ?4",
                        params![status, err_text, now, id],
                    )?;
                    Ok(())
                })
                .await;
        }

        self.set_run_status(run_id, final_status, "").await?;
        if let Some(e) = first_err {
            return Err(DurableError::Execution(e));
        }
        Ok(())
    }

    /// Atomically acquires a slot in `pool_name` or enqueues a FIFO waiter returning `(acquired, ahead)`.
    pub async fn acquire_pool(
        &self,
        pool_name: &str,
        max_concurrency: i64,
        run_id: &str,
        step_name: &str,
    ) -> Result<(bool, i64), DurableError> {
        let cap = max_concurrency.max(1);
        let now = self.now_ms();
        let p_name = pool_name.to_owned();
        let r_id = run_id.to_owned();
        let s_name = step_name.to_owned();

        let res = self
            .store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO durable_pools (pool_name, max_concurrency, active_count, updated_at_ms)
                     VALUES (?1, ?2, 0, ?3)
                     ON CONFLICT(pool_name) DO UPDATE SET max_concurrency = excluded.max_concurrency, updated_at_ms = excluded.updated_at_ms",
                    params![p_name, cap, now],
                )?;

                let existing: Option<String> = conn
                    .query_row(
                        "SELECT status FROM durable_pool_waiters WHERE pool_name = ?1 AND run_id = ?2 AND step_name = ?3 LIMIT 1",
                        params![p_name, r_id, s_name],
                        |r| r.get(0),
                    )
                    .optional()?;
                if existing.as_deref() == Some("acquired") {
                    return Ok((true, 0));
                }

                let active: i64 = conn.query_row(
                    "SELECT active_count FROM durable_pools WHERE pool_name = ?1",
                    [&p_name],
                    |r| r.get(0),
                )?;
                if active < cap {
                    conn.execute(
                        "UPDATE durable_pools SET active_count = active_count + 1, updated_at_ms = ?1 WHERE pool_name = ?2",
                        params![now, p_name],
                    )?;
                    conn.execute(
                        "INSERT INTO durable_pool_waiters (pool_name, run_id, step_name, status, enqueued_at_ms)
                         VALUES (?1, ?2, ?3, 'acquired', ?4)
                         ON CONFLICT(pool_name, run_id, step_name) DO UPDATE SET status = 'acquired'",
                        params![p_name, r_id, s_name, now],
                    )?;
                    return Ok((true, 0));
                }

                conn.execute(
                    "INSERT OR IGNORE INTO durable_pool_waiters (pool_name, run_id, step_name, status, enqueued_at_ms)
                     VALUES (?1, ?2, ?3, 'waiting', ?4)",
                    params![p_name, r_id, s_name, now],
                )?;
                let waiter_id: i64 = conn.query_row(
                    "SELECT id FROM durable_pool_waiters WHERE pool_name = ?1 AND run_id = ?2 AND step_name = ?3",
                    params![p_name, r_id, s_name],
                    |r| r.get(0),
                )?;
                let ahead: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM durable_pool_waiters WHERE pool_name = ?1 AND status = 'waiting' AND id < ?2",
                    params![p_name, waiter_id],
                    |r| r.get(0),
                )?;
                Ok((false, ahead))
            })
            .await?;
        Ok(res)
    }

    /// Releases all pool slots held by `run_id` and returns the next FIFO `run_id`s woken.
    pub async fn release_pools_for_run(&self, run_id: &str) -> Result<Vec<String>, DurableError> {
        let now = self.now_ms();
        let r_id = run_id.to_owned();
        let woken = self
            .store
            .write(move |conn| {
                let slots: Vec<(i64, String)> = {
                    let mut stmt = conn.prepare(
                        "SELECT id, pool_name FROM durable_pool_waiters WHERE run_id = ?1 AND status = 'acquired'",
                    )?;
                    stmt.query_map([&r_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect::<Result<Vec<_>, _>>()?
                };
                let mut out = Vec::new();
                for (slot_id, pool_name) in slots {
                    conn.execute(
                        "UPDATE durable_pool_waiters SET status = 'released' WHERE id = ?1",
                        [slot_id],
                    )?;
                    let next: Option<(i64, String)> = conn
                        .query_row(
                            "SELECT id, run_id FROM durable_pool_waiters WHERE pool_name = ?1 AND status = 'waiting' ORDER BY id ASC LIMIT 1",
                            [&pool_name],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()?;
                    if let Some((next_id, next_run)) = next {
                        conn.execute(
                            "UPDATE durable_pool_waiters SET status = 'acquired' WHERE id = ?1",
                            [next_id],
                        )?;
                        out.push(next_run);
                    } else {
                        let _ = conn.execute(
                            "UPDATE durable_pools SET active_count = MAX(0, active_count - 1), updated_at_ms = ?1 WHERE pool_name = ?2",
                            params![now, pool_name],
                        );
                    }
                }
                Ok(out)
            })
            .await?;
        Ok(woken)
    }

    /// Updates a durable run's status and timestamps atomically.
    pub async fn set_run_status(
        &self,
        run_id: &str,
        status: RunStatus,
        detail: &str,
    ) -> Result<(), DurableError> {
        let now = self.now_ms();
        let ended = if status.is_terminal() { now } else { 0 };
        let r_id = run_id.to_owned();
        let st = status.as_ref().to_owned();
        let det = detail.to_owned();
        self.store
            .write(move |conn| {
                conn.execute(
                    "UPDATE durable_runs
                     SET status = ?1,
                         detail = CASE WHEN ?2 != '' THEN ?2 ELSE detail END,
                         updated_at_ms = ?3,
                         ended_at_ms = CASE WHEN ?4 > 0 THEN ?4 ELSE ended_at_ms END
                     WHERE run_id = ?5",
                    params![st, det, now, ended, r_id],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Fails a pending awakeable by token and wakes its parent run so it can handle or compensate.
    pub async fn fail_awakeable(
        &self,
        token: &str,
        error_text: &str,
    ) -> Result<String, DurableError> {
        let now = self.now_ms();
        let tok = token.to_owned();
        let err_str = error_text.to_owned();
        let outcome = self
            .store
            .write(move |conn| {
                let row: Option<(String, String)> = conn
                    .query_row(
                        "SELECT run_id, status FROM durable_awakeables WHERE token = ?1 LIMIT 1",
                        [&tok],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let Some((run_id, status)) = row else {
                    return Err(StoreError::NotFound(format!("awakeable {tok}")));
                };
                if status != "pending" {
                    return Ok((run_id, false));
                }
                conn.execute(
                    "UPDATE durable_awakeables SET status = 'failed', error_text = ?1, resolved_at_ms = ?2 WHERE token = ?3",
                    params![err_str, now, tok],
                )?;
                conn.execute(
                    "UPDATE durable_runs SET status = ?1, updated_at_ms = ?2 WHERE run_id = ?3 AND status = ?4",
                    params![RunStatus::Running.as_ref(), now, run_id, RunStatus::Waiting.as_ref()],
                )?;
                Ok((run_id, true))
            })
            .await?;
        if !outcome.1 {
            return Err(DurableError::AlreadyResolved);
        }
        Ok(outcome.0)
    }

    /// Explicitly resumes a run parked by an interrupted `ReplayPolicy::AtMostOnce` step.
    pub async fn resume_paused_run(
        &self,
        run_id: &str,
        step_name: Option<&str>,
    ) -> Result<(), DurableError> {
        let now = self.now_ms();
        let r_id = run_id.to_owned();
        let s_name = step_name.map(str::to_owned);
        self.store
            .write(move |conn| {
                if let Some(ref sn) = s_name {
                    conn.execute(
                        "UPDATE durable_steps SET status = 'failed', error_text = 'manually resumed', ended_at_ms = ?1
                         WHERE run_id = ?2 AND step_name = ?3 AND status = 'running'",
                        params![now, r_id, sn],
                    )?;
                } else {
                    conn.execute(
                        "UPDATE durable_steps SET status = 'failed', error_text = 'manually resumed', ended_at_ms = ?1
                         WHERE run_id = ?2 AND status = 'running'",
                        params![now, r_id],
                    )?;
                }
                conn.execute(
                    "UPDATE durable_runs SET status = ?1, detail = 'resumed', updated_at_ms = ?2
                     WHERE run_id = ?3 AND status = ?4",
                    params![RunStatus::Running.as_ref(), now, r_id, RunStatus::Paused.as_ref()],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Cancels `run_id`, cancels non-detached children, fails pending awakeables, releases all
    /// held FIFO pool slots, and unwinds registered LIFO saga compensations.
    pub async fn cancel_run(&self, run_id: &str, reason: &str) -> Result<Vec<String>, DurableError> {
        let now = self.now_ms();
        let r_id = run_id.to_owned();
        let reason_owned = reason.to_owned();
        let children: Vec<String> = self
            .store
            .write(move |conn| {
                conn.execute(
                    "UPDATE durable_awakeables SET status = 'cancelled', error_text = ?1, resolved_at_ms = ?2
                     WHERE run_id = ?3 AND status = 'pending'",
                    params![reason_owned, now, r_id],
                )?;
                let mut stmt = conn.prepare_cached(
                    "SELECT run_id FROM durable_runs WHERE parent_run_id = ?1 AND detached = 0 AND status NOT IN ('completed','stopped','skipped','cancelled')",
                )?;
                let ids = stmt
                    .query_map([&r_id], |r| r.get(0))?
                    .collect::<Result<Vec<String>, _>>()?;
                Ok(ids)
            })
            .await?;

        for child in &children {
            let _ = Box::pin(self.cancel_run(child, "parent cancelled")).await;
        }
        let woken = self.release_pools_for_run(run_id).await?;
        let _ = self.unwind_compensations(run_id, RunStatus::Cancelled).await;
        Ok(woken)
    }

    /// Fetches a single durable run by `run_id`.
    pub async fn get_run(&self, run_id: &str) -> Result<Option<RunRecord>, DurableError> {
        let r_id = run_id.to_owned();
        let row = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT run_id, kind, object_key, workflow_name, workflow_version, idempotency_key,
                            parent_run_id, detached, status, title, detail, payload_json, result_json,
                            resumes_at_ms, created_at_ms, updated_at_ms, ended_at_ms
                     FROM durable_runs WHERE run_id = ?1 LIMIT 1",
                )?;
                Ok(stmt.query_row([&r_id], map_run_row).optional()?)
            })
            .await?;
        Ok(row)
    }

    /// Lists durable runs with optional `kind` and `status` filters.
    pub async fn list_runs(
        &self,
        kind: Option<&str>,
        status: Option<RunStatus>,
        limit: usize,
    ) -> Result<Vec<RunRecord>, DurableError> {
        let k = kind.map(str::to_owned);
        let st = status.map(|s| s.as_ref().to_owned());
        let lim = limit.clamp(1, 500) as i64;
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT run_id, kind, object_key, workflow_name, workflow_version, idempotency_key,
                            parent_run_id, detached, status, title, detail, payload_json, result_json,
                            resumes_at_ms, created_at_ms, updated_at_ms, ended_at_ms
                     FROM durable_runs
                     WHERE (?1 IS NULL OR kind = ?1)
                       AND (?2 IS NULL OR status = ?2)
                     ORDER BY updated_at_ms DESC
                     LIMIT ?3",
                )?;
                let out = stmt
                    .query_map(params![k, st, lim], map_run_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Returns all persisted steps for `run_id` ordered by execution sequence.
    pub async fn get_run_steps(&self, run_id: &str) -> Result<Vec<StepRecord>, DurableError> {
        let r_id = run_id.to_owned();
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT run_id, step_name, kind, replay_policy, status, attempts, output_json, error_text, started_at_ms, ended_at_ms
                     FROM durable_steps WHERE run_id = ?1 ORDER BY started_at_ms ASC, step_name ASC",
                )?;
                let out = stmt
                    .query_map([&r_id], |r| {
                        Ok(StepRecord {
                            run_id: r.get(0)?,
                            step_name: r.get(1)?,
                            kind: r.get(2)?,
                            replay_policy: r.get(3)?,
                            status: r.get(4)?,
                            attempts: r.get(5)?,
                            output_json: r.get(6)?,
                            error_text: r.get(7)?,
                            started_at_ms: r.get(8)?,
                            ended_at_ms: r.get(9)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Lists pending awakeables (optionally filtered to one `run_id`).
    pub async fn list_pending_awakeables(
        &self,
        run_id: Option<&str>,
    ) -> Result<Vec<PendingAwakeable>, DurableError> {
        let r_id = run_id.map(str::to_owned);
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT awakeable_id, run_id, name, kind, token, request_json, created_at_ms
                     FROM durable_awakeables
                     WHERE status = 'pending' AND (?1 IS NULL OR run_id = ?1)
                     ORDER BY created_at_ms ASC",
                )?;
                let out = stmt
                    .query_map(params![r_id], |r| {
                        Ok(PendingAwakeable {
                            awakeable_id: r.get(0)?,
                            run_id: r.get(1)?,
                            name: r.get(2)?,
                            kind: r.get(3)?,
                            token: r.get(4)?,
                            request_json: r.get(5)?,
                            created_at_ms: r.get(6)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Aggregates durable run counts by status (`workflows.counts`).
    pub async fn run_counts(&self, kind: Option<&str>) -> Result<RunCounts, DurableError> {
        let k = kind.map(str::to_owned);
        let counts = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT status, COUNT(*) FROM durable_runs
                     WHERE (?1 IS NULL OR kind = ?1)
                     GROUP BY status",
                )?;
                let mut c = RunCounts::default();
                let mut rows = stmt.query(params![k])?;
                while let Some(row) = rows.next()? {
                    let st: String = row.get(0)?;
                    let n: i64 = row.get(1)?;
                    match st.as_str() {
                        "running" | "compensating" => c.running += n,
                        "waiting" => c.waiting += n,
                        "paused" => c.paused += n,
                        "completed" | "skipped" => c.completed += n,
                        "stopped" => c.failed_or_stopped += n,
                        "cancelled" => c.cancelled += n,
                        _ => {}
                    }
                }
                Ok(c)
            })
            .await?;
        Ok(counts)
    }

    /// Returns the earliest unfired durable timer timestamp (`MIN(wake_at_ms)`), if any.
    pub async fn next_due_at_ms(&self) -> Result<Option<i64>, DurableError> {
        let next = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT MIN(wake_at_ms) FROM durable_timers WHERE fired = 0",
                )?;
                let val: Option<i64> = stmt.query_row([], |r| r.get(0))?;
                Ok(val)
            })
            .await?;
        Ok(next)
    }

    /// Fires all due zero-RAM timers (`wake_at_ms <= now`), transitions waiting runs to `running`,
    /// and returns the woken `run_id`s.
    pub async fn poll_due_timers(&self) -> Result<Vec<String>, DurableError> {
        let now = self.now_ms();
        let woken = self
            .store
            .write(move |conn| {
                let due: Vec<(String, String)> = {
                    let mut stmt = conn.prepare_cached(
                        "SELECT run_id, timer_name FROM durable_timers WHERE fired = 0 AND wake_at_ms <= ?1 ORDER BY wake_at_ms ASC LIMIT 128",
                    )?;
                    stmt.query_map([now], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect::<Result<Vec<_>, _>>()?
                };
                let mut woken_runs = Vec::with_capacity(due.len());
                for (run_id, timer_name) in due {
                    conn.execute(
                        "UPDATE durable_timers SET fired = 1 WHERE run_id = ?1 AND timer_name = ?2",
                        params![run_id, timer_name],
                    )?;
                    conn.execute(
                        "UPDATE durable_runs SET status = ?1, resumes_at_ms = 0, updated_at_ms = ?2
                         WHERE run_id = ?3 AND status = ?4",
                        params![RunStatus::Running.as_ref(), now, run_id, RunStatus::Waiting.as_ref()],
                    )?;
                    woken_runs.push(run_id);
                }
                Ok(woken_runs)
            })
            .await?;
        Ok(woken)
    }

    /// Sweeps expired early signals (`expires_at_ms < now`).
    pub async fn prune_expired_early_signals(&self) -> Result<usize, DurableError> {
        let now = self.now_ms();
        let n = self
            .store
            .write(move |conn| {
                let removed = conn.execute(
                    "DELETE FROM durable_early_signals WHERE expires_at_ms < ?1",
                    [now],
                )?;
                Ok(removed)
            })
            .await?;
        Ok(n)
    }

    /// Startup crash recovery: parks runs with an interrupted `AtMostOnce` step into `Paused`,
    /// and returns all resumable `running` `run_id`s to re-enqueue.
    pub async fn recover_interrupted_runs(&self) -> Result<Vec<String>, DurableError> {
        let now = self.now_ms();
        let resumable = self
            .store
            .write(move |conn| {
                let interrupted_at_most_once: Vec<(String, String)> = {
                    let mut stmt = conn.prepare_cached(
                        "SELECT r.run_id, s.step_name
                         FROM durable_runs r
                         JOIN durable_steps s ON s.run_id = r.run_id
                         WHERE r.status = 'running' AND s.status = 'running' AND s.replay_policy = 'at_most_once'",
                    )?;
                    stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect::<Result<Vec<_>, _>>()?
                };
                for (run_id, step_name) in interrupted_at_most_once {
                    let detail = format!("at_most_once step interrupted: {step_name}");
                    conn.execute(
                        "UPDATE durable_runs SET status = 'paused', detail = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                        params![detail, now, run_id],
                    )?;
                }
                let mut stmt = conn.prepare_cached(
                    "SELECT run_id FROM durable_runs WHERE status = 'running' ORDER BY created_at_ms ASC",
                )?;
                let ids = stmt
                    .query_map([], |r| r.get(0))?
                    .collect::<Result<Vec<String>, _>>()?;
                Ok(ids)
            })
            .await?;
        Ok(resumable)
    }

    /// Spawns the event-driven, zero-polling background timer & early-signal recovery task.
    /// Uses `timer_notify` + `tokio::time::sleep_until` to the earliest `next_due_at_ms` from SQLite
    /// (0% CPU when idle, instant wakeup when a new earlier timer is inserted).
    /// Shuts down cleanly when `shutdown` is cancelled.
    pub fn spawn_recovery_loop<F>(
        self: &Arc<Self>,
        _poll_interval: Duration,
        shutdown: CancellationToken,
        on_wake: F,
    ) -> tokio::task::JoinHandle<()>
    where
        F: Fn(String) + Send + Sync + 'static,
    {
        let kernel = Arc::clone(self);
        tokio::spawn(async move {
            let mut wakes = 0u64;
            loop {
                // Fire any timers already due before computing the next sleep deadline.
                if let Ok(woken) = kernel.poll_due_timers().await {
                    let count = woken.len() as u64;
                    for run_id in woken {
                        on_wake(run_id);
                    }
                    if count > 0 {
                        wakes = wakes.wrapping_add(count);
                        if wakes.is_multiple_of(60) {
                            let _ = kernel.prune_expired_early_signals().await;
                        }
                    }
                }

                // Register notification BEFORE querying SQLite so we never miss a concurrent insert.
                let notified = kernel.timer_notify.notified();
                tokio::pin!(notified);

                let next_due = kernel.next_due_at_ms().await.ok().flatten();
                match next_due {
                    Some(wake_ms) => {
                        let now_ms = kernel.now_ms();
                        if wake_ms <= now_ms {
                            continue;
                        }
                        let wait = Duration::from_millis((wake_ms - now_ms) as u64);
                        let deadline = tokio::time::Instant::now() + wait;
                        tokio::select! {
                            () = shutdown.cancelled() => break,
                            () = &mut notified => continue,
                            () = tokio::time::sleep_until(deadline) => {}
                        }
                    }
                    None => {
                        // Zero-CPU idle wait until shutdown or a new durable timer is scheduled.
                        tokio::select! {
                            () = shutdown.cancelled() => break,
                            () = &mut notified => continue,
                        }
                    }
                }
            }
        })
    }

    /// Enqueues a transactional outbox effect inside an existing SQLite write transaction.
    pub fn enqueue_outbox_in_tx(
        conn: &Connection,
        topic: &str,
        dedupe_key: &str,
        payload_json: &str,
        now_ms: i64,
    ) -> Result<String, StoreError> {
        let id = new_token("obx_");
        let mut stmt = conn.prepare_cached(
            "INSERT OR IGNORE INTO durable_outbox
             (outbox_id, topic, dedupe_key, payload_json, status, attempts, max_attempts, available_at_ms, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, 'pending', 0, 5, ?5, ?5, ?5)",
        )?;
        stmt.execute(params![id, topic, dedupe_key, payload_json, now_ms])?;
        Ok(id)
    }

    /// Claims up to `limit` due outbox items for `topic` atomically (`status = 'processing'`).
    pub async fn claim_outbox_batch(
        &self,
        topic: &str,
        limit: usize,
    ) -> Result<Vec<OutboxEntry>, DurableError> {
        let now = self.now_ms();
        let top = topic.to_owned();
        let lim = limit.clamp(1, 128) as i64;
        let items = self
            .store
            .write(move |conn| {
                let due: Vec<OutboxEntry> = {
                    let mut stmt = conn.prepare_cached(
                        "SELECT outbox_id, topic, dedupe_key, payload_json, attempts, max_attempts, available_at_ms
                         FROM durable_outbox
                         WHERE topic = ?1 AND status = 'pending' AND available_at_ms <= ?2
                         ORDER BY available_at_ms ASC, created_at_ms ASC
                         LIMIT ?3",
                    )?;
                    stmt.query_map(params![top, now, lim], |r| {
                        Ok(OutboxEntry {
                            outbox_id: r.get(0)?,
                            topic: r.get(1)?,
                            dedupe_key: r.get(2)?,
                            payload_json: r.get(3)?,
                            attempts: r.get(4)?,
                            max_attempts: r.get(5)?,
                            available_at_ms: r.get(6)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                };
                let mut upd = conn.prepare_cached(
                    "UPDATE durable_outbox SET status = 'processing', attempts = attempts + 1, updated_at_ms = ?1 WHERE outbox_id = ?2",
                )?;
                for item in &due {
                    upd.execute(params![now, item.outbox_id])?;
                }
                Ok(due)
            })
            .await?;
        Ok(items)
    }

    /// Marks an outbox item completed.
    pub async fn ack_outbox(&self, outbox_id: &str) -> Result<(), DurableError> {
        let now = self.now_ms();
        let id = outbox_id.to_owned();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "UPDATE durable_outbox SET status = 'completed', last_error = '', updated_at_ms = ?1 WHERE outbox_id = ?2",
                )?;
                stmt.execute(params![now, id])?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Re-queues a failed outbox item with `backoff`, or moves it to `dead_letter` once `attempts >= max_attempts`.
    pub async fn nack_outbox(
        &self,
        outbox_id: &str,
        error_text: &str,
        backoff: Duration,
    ) -> Result<bool, DurableError> {
        let now = self.now_ms();
        let next_at = now + backoff.as_millis() as i64;
        let id = outbox_id.to_owned();
        let err = error_text.to_owned();
        let dead_lettered = self
            .store
            .write(move |conn| {
                let row: Option<(i64, i64)> = conn
                    .query_row(
                        "SELECT attempts, max_attempts FROM durable_outbox WHERE outbox_id = ?1 LIMIT 1",
                        [&id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let Some((attempts, max_attempts)) = row else {
                    return Ok(false);
                };
                let is_dead = attempts >= max_attempts;
                let status = if is_dead { "dead_letter" } else { "pending" };
                conn.execute(
                    "UPDATE durable_outbox SET status = ?1, last_error = ?2, available_at_ms = ?3, updated_at_ms = ?4 WHERE outbox_id = ?5",
                    params![status, err, next_at, now, id],
                )?;
                Ok(is_dead)
            })
            .await?;
        Ok(dead_lettered)
    }

    /// Records an idempotent client command receipt inside an existing SQLite write transaction.
    /// Returns `Ok(true)` if newly inserted, or `Ok(false)` if `command_id` was already processed.
    pub fn record_command_receipt_in_tx(
        conn: &Connection,
        command_id: &str,
        command_type: &str,
        aggregate_id: &str,
        result_json: &str,
        now_ms: i64,
    ) -> Result<bool, StoreError> {
        let mut stmt = conn.prepare_cached(
            "INSERT OR IGNORE INTO durable_command_receipts
             (command_id, command_type, aggregate_id, status, result_json, created_at_ms)
             VALUES (?1, ?2, ?3, 'accepted', ?4, ?5)",
        )?;
        let n = stmt.execute(params![command_id, command_type, aggregate_id, result_json, now_ms])?;
        Ok(n > 0)
    }

    /// Fetches a previously stored idempotent command receipt by `command_id`.
    pub async fn get_command_receipt(
        &self,
        command_id: &str,
    ) -> Result<Option<CommandReceipt>, DurableError> {
        let id = command_id.to_owned();
        let receipt = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT command_id, command_type, aggregate_id, status, result_json, created_at_ms
                     FROM durable_command_receipts WHERE command_id = ?1 LIMIT 1",
                )?;
                Ok(stmt
                    .query_row([&id], |r| {
                        Ok(CommandReceipt {
                            command_id: r.get(0)?,
                            command_type: r.get(1)?,
                            aggregate_id: r.get(2)?,
                            status: r.get(3)?,
                            result_json: r.get(4)?,
                            created_at_ms: r.get(5)?,
                        })
                    })
                    .optional()?)
            })
            .await?;
        Ok(receipt)
    }
}

fn map_run_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RunRecord> {
    let status_str: String = r.get(8)?;
    let status = status_str.parse::<RunStatus>().unwrap_or(RunStatus::Running);
    Ok(RunRecord {
        run_id: r.get(0)?,
        kind: r.get(1)?,
        object_key: r.get(2)?,
        workflow_name: r.get(3)?,
        workflow_version: r.get(4)?,
        idempotency_key: r.get(5)?,
        parent_run_id: r.get(6)?,
        detached: r.get::<_, i64>(7)? != 0,
        status,
        title: r.get(9)?,
        detail: r.get(10)?,
        payload_json: r.get(11)?,
        result_json: r.get(12)?,
        resumes_at_ms: r.get(13)?,
        created_at_ms: r.get(14)?,
        updated_at_ms: r.get(15)?,
        ended_at_ms: r.get(16)?,
    })
}

fn new_token(prefix: &str) -> String {
    let mut b = [0u8; 12];
    rand::rng().fill_bytes(&mut b);
    format!("{prefix}{}", hex::encode(b))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::atomic::{AtomicI32, Ordering};

    use falq_store::StoreOptions;

    use super::*;

    fn test_kernel() -> Arc<Kernel> {
        let store = Store::open(StoreOptions::default()).unwrap();
        Kernel::new(store)
    }

    #[tokio::test]
    async fn step_memoization_and_idempotent_runs() {
        let k = test_kernel();
        let (r1, c1) = k
            .start_run(StartRunParams {
                kind: "workflow".into(),
                object_key: "wf:deploy".into(),
                workflow_name: "deploy".into(),
                workflow_version: "1.0.0".into(),
                idempotency_key: "deploy-42".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(c1);

        let (r2, c2) = k
            .start_run(StartRunParams {
                kind: "workflow".into(),
                object_key: "wf:deploy".into(),
                workflow_name: "deploy".into(),
                workflow_version: "1.0.0".into(),
                idempotency_key: "deploy-42".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!c2);
        assert_eq!(r1, r2);

        let calls = Arc::new(AtomicI32::new(0));
        let c_a = Arc::clone(&calls);
        let v1: String = k
            .step(&r1, "build", ReplayPolicy::Idempotent, move || async move {
                c_a.fetch_add(1, Ordering::SeqCst);
                Ok("artifact-sha".to_owned())
            })
            .await
            .unwrap();
        assert_eq!(v1, "artifact-sha");

        let c_b = Arc::clone(&calls);
        let v2: String = k
            .step(&r1, "build", ReplayPolicy::Idempotent, move || async move {
                c_b.fetch_add(1, Ordering::SeqCst);
                Ok("should-not-run".to_owned())
            })
            .await
            .unwrap();
        assert_eq!(v2, "artifact-sha");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn early_signal_awakeable_and_lifo_saga() {
        let k = test_kernel();
        let (run_id, _) = k
            .start_run(StartRunParams {
                kind: "workflow".into(),
                object_key: "wf:approve".into(),
                ..Default::default()
            })
            .await
            .unwrap();

        k.buffer_early_signal("pr:42:approved", r#"{"approved":true}"#, Duration::from_secs(3600))
            .await
            .unwrap();
        let awk = k
            .create_or_get_awakeable(&run_id, "wait_approval", "ask", "{}", Some("pr:42:approved"))
            .await
            .unwrap();
        assert_eq!(awk.status, "resolved");
        assert_eq!(awk.result_json, r#"{"approved":true}"#);

        let order = Arc::new(Mutex::new(Vec::<String>::new()));
        let ord = Arc::clone(&order);
        k.register_compensation(
            "undo",
            Arc::new(move |_run_id, step_name, _payload| {
                let ord = Arc::clone(&ord);
                Box::pin(async move {
                    ord.lock().await.push(step_name);
                    Ok(())
                })
            }),
        );
        for s in ["step1", "step2", "step3"] {
            k.push_compensation(&run_id, s, "undo", "{}").await.unwrap();
        }
        k.unwind_compensations(&run_id, RunStatus::Cancelled).await.unwrap();
        assert_eq!(*order.lock().await, vec!["step3", "step2", "step1"]);
    }

    #[tokio::test(start_paused = true)]
    async fn zero_ram_sleep_with_virtual_clock() {
        let k = test_kernel();
        let (run_id, _) = k
            .start_run(StartRunParams {
                kind: "workflow".into(),
                object_key: "wf:sleep".into(),
                ..Default::default()
            })
            .await
            .unwrap();

        let err = k
            .sleep(&run_id, "cooldown", Duration::from_secs(300))
            .await
            .unwrap_err();
        assert!(matches!(err, DurableError::Suspended));

        // Advance virtual clock instantaneously by 5 minutes!
        tokio::time::advance(Duration::from_secs(300)).await;
        k.sleep(&run_id, "cooldown", Duration::from_secs(300))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn virtual_object_serialization_and_fifo_pools() {
        let k = test_kernel();
        let active = Arc::new(AtomicI32::new(0));
        let max_active = Arc::new(AtomicI32::new(0));
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let kk = Arc::clone(&k);
            let act = Arc::clone(&active);
            let max_a = Arc::clone(&max_active);
            set.spawn(async move {
                kk.exclusive("thread:t1", async move {
                    let cur = act.fetch_add(1, Ordering::SeqCst) + 1;
                    max_a.fetch_max(cur, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(2)).await;
                    act.fetch_sub(1, Ordering::SeqCst);
                })
                .await;
            });
        }
        while set.join_next().await.is_some() {}
        assert_eq!(max_active.load(Ordering::SeqCst), 1);

        let (acq1, _) = k.acquire_pool("gpu", 1, "r1", "s1").await.unwrap();
        assert!(acq1);
        let (acq2, ahead2) = k.acquire_pool("gpu", 1, "r2", "s1").await.unwrap();
        assert!(!acq2);
        assert_eq!(ahead2, 0);
        let (acq3, ahead3) = k.acquire_pool("gpu", 1, "r3", "s1").await.unwrap();
        assert!(!acq3);
        assert_eq!(ahead3, 1);

        let woken = k.release_pools_for_run("r1").await.unwrap();
        assert_eq!(woken, vec!["r2".to_owned()]);
    }

    #[tokio::test]
    async fn dbos_step_with_tx_retry_cancel_and_recovery() {
        let k = test_kernel();
        let (parent, _) = k
            .start_run(
                StartRunParams::builder()
                    .kind("workflow".to_owned())
                    .object_key("wf:parent".to_owned())
                    .title("Deploy".to_owned())
                    .build(),
            )
            .await
            .unwrap();

        // 1. Co-committed DBOS step_with_tx replays without re-running SQL mutation.
        let v1: i64 = k
            .step_with_tx(&parent, "insert_fts", |conn| {
                conn.execute(
                    "INSERT INTO session_events_fts (thread_id, event_id, heading, body) VALUES ('t1', 'e1', 'h', 'co-committed')",
                    [],
                )?;
                Ok(42)
            })
            .await
            .unwrap();
        assert_eq!(v1, 42);
        let v2: i64 = k
            .step_with_tx(&parent, "insert_fts", |_conn| {
                Err(StoreError::Invalid("must not re-execute".to_owned()))
            })
            .await
            .unwrap();
        assert_eq!(v2, 42);

        // 2. backon exponential retry succeeds on 3rd attempt.
        let tries = Arc::new(AtomicI32::new(0));
        let t_ref = Arc::clone(&tries);
        let retried: String = k
            .step_with_retry(
                &parent,
                "flaky_api",
                ReplayPolicy::Idempotent,
                4,
                Duration::from_millis(1),
                move || {
                    let t_inner = Arc::clone(&t_ref);
                    async move {
                        let n = t_inner.fetch_add(1, Ordering::SeqCst) + 1;
                        if n < 3 {
                            Err(format!("transient-{n}"))
                        } else {
                            Ok("ok-on-3".to_owned())
                        }
                    }
                },
            )
            .await
            .unwrap();
        assert_eq!(retried, "ok-on-3");
        assert_eq!(tries.load(Ordering::SeqCst), 3);

        // 3. Non-detached child gets cancelled when parent cancels; detached child survives.
        let (child_attached, _) = k
            .start_run(
                StartRunParams::builder()
                    .kind("subagent".to_owned())
                    .object_key("sub:1".to_owned())
                    .parent_run_id(parent.clone())
                    .detached(false)
                    .build(),
            )
            .await
            .unwrap();
        let (child_detached, _) = k
            .start_run(
                StartRunParams::builder()
                    .kind("subagent".to_owned())
                    .object_key("sub:2".to_owned())
                    .parent_run_id(parent.clone())
                    .detached(true)
                    .build(),
            )
            .await
            .unwrap();

        let _ = k.cancel_run(&parent, "user aborted").await.unwrap();
        assert_eq!(k.get_run(&parent).await.unwrap().unwrap().status, RunStatus::Cancelled);
        assert_eq!(
            k.get_run(&child_attached).await.unwrap().unwrap().status,
            RunStatus::Cancelled
        );
        assert_eq!(
            k.get_run(&child_detached).await.unwrap().unwrap().status,
            RunStatus::Running
        );

        let counts = k.run_counts(None).await.unwrap();
        assert_eq!(counts.cancelled, 2);
        assert_eq!(counts.running, 1);

        // 4. Startup crash recovery parks mid-flight AtMostOnce steps and resumes cleanly.
        let (run_amo, _) = k
            .start_run(
                StartRunParams::builder()
                    .kind("workflow".to_owned())
                    .object_key("wf:amo".to_owned())
                    .build(),
            )
            .await
            .unwrap();
        k.store
            .write({
                let rid = run_amo.clone();
                move |conn| {
                    conn.execute(
                        "INSERT INTO durable_steps (run_id, step_name, kind, replay_policy, status, attempts, started_at_ms)
                         VALUES (?1, 'charge_card', 'step', 'at_most_once', 'running', 1, 100)",
                        [&rid],
                    )?;
                    Ok(())
                }
            })
            .await
            .unwrap();

        let resumable = k.recover_interrupted_runs().await.unwrap();
        assert!(!resumable.contains(&run_amo));
        assert!(resumable.contains(&child_detached));
        assert_eq!(k.get_run(&run_amo).await.unwrap().unwrap().status, RunStatus::Paused);

        k.resume_paused_run(&run_amo, Some("charge_card")).await.unwrap();
        assert_eq!(k.get_run(&run_amo).await.unwrap().unwrap().status, RunStatus::Running);

        // 5. Transactional Outbox + Idempotent Command Receipts + Idle Maintenance.
        let now = k.now_ms();
        let (obx_id, inserted1, inserted2) = k
            .store
            .write(move |conn| {
                let id = Kernel::enqueue_outbox_in_tx(conn, "pr.sync", "pr-42", r#"{"pr":42}"#, now)?;
                let r1 = Kernel::record_command_receipt_in_tx(conn, "cmd_1", "thread.send", "thr_1", r#"{"ok":true}"#, now)?;
                let r2 = Kernel::record_command_receipt_in_tx(conn, "cmd_1", "thread.send", "thr_1", r#"{"ok":true}"#, now)?;
                Ok((id, r1, r2))
            })
            .await
            .unwrap();
        assert!(inserted1);
        assert!(!inserted2);
        let receipt = k.get_command_receipt("cmd_1").await.unwrap().unwrap();
        assert_eq!(receipt.aggregate_id, "thr_1");

        let batch = k.claim_outbox_batch("pr.sync", 10).await.unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].outbox_id, obx_id);
        k.ack_outbox(&obx_id).await.unwrap();
        assert!(k.claim_outbox_batch("pr.sync", 10).await.unwrap().is_empty());
        let _ = k.store.run_idle_maintenance().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_loop_wakes_due_timers_and_shuts_down() {
        let k = test_kernel();
        let (run_id, _) = k
            .start_run(
                StartRunParams::builder()
                    .kind("workflow".to_owned())
                    .object_key("wf:loop".to_owned())
                    .build(),
            )
            .await
            .unwrap();
        assert!(matches!(
            k.sleep(&run_id, "wait_60s", Duration::from_secs(60)).await,
            Err(DurableError::Suspended)
        ));

        let woke = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let woke_ref = Arc::clone(&woke);
        let shutdown = CancellationToken::new();
        let handle = k.spawn_recovery_loop(
            Duration::from_millis(50),
            shutdown.clone(),
            move |rid| {
                if let Ok(mut g) = woke_ref.lock() {
                    g.push(rid);
                }
            },
        );

        tokio::time::advance(Duration::from_secs(61)).await;
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_millis(60)).await;
        tokio::task::yield_now().await;

        shutdown.cancel();
        handle.await.unwrap();

        let list = woke.lock().unwrap().clone();
        assert_eq!(list, vec![run_id.clone()]);
        assert_eq!(k.get_run(&run_id).await.unwrap().unwrap().status, RunStatus::Running);
    }

    proptest::proptest! {
        #[test]
        fn proptest_idempotent_step_replay_invariants(
            steps in proptest::collection::vec("[a-z]{1,8}", 1..12),
        ) {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let k = test_kernel();
                let (run_id, created) = k
                    .start_run(
                        StartRunParams::builder()
                            .kind("prop".to_owned())
                            .object_key("prop:1".to_owned())
                            .workflow_name("wf".to_owned())
                            .workflow_version("1".to_owned())
                            .idempotency_key("idem-1".to_owned())
                            .build(),
                    )
                    .await
                    .unwrap();
                assert!(created);

                let unique: std::collections::HashSet<String> = steps.iter().cloned().collect();
                let calls = Arc::new(AtomicI32::new(0));
                for s in &steps {
                    let c = Arc::clone(&calls);
                    let expected = format!("out:{s}");
                    let val: String = k
                        .step(&run_id, s, ReplayPolicy::Idempotent, move || {
                            let exp = expected.clone();
                            async move {
                                c.fetch_add(1, Ordering::SeqCst);
                                Ok(exp)
                            }
                        })
                        .await
                        .unwrap();
                    assert_eq!(val, format!("out:{s}"));
                }
                assert_eq!(calls.load(Ordering::SeqCst) as usize, unique.len());
            });
        }
    }
}
