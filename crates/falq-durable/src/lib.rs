//! Unified DBOS + Restate Durability Kernel on native C `rusqlite` WAL:
//! - Keyed Virtual Objects (`exclusive(object_key, fut)`)
//! - Co-Committed Step Memoization (`step()`) + `ReplayPolicy::AtMostOnce` crash pause
//! - Universal Awakeables + Early-Signal Buffering
//! - Zero-RAM Durable Timers (`sleep()` returning `DurableError::Suspended`)
//! - FIFO Concurrency Pools with exact `ahead` counts
//! - LIFO Saga Unwind (`durable_compensations`)

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock, Weak};
use std::time::Duration;

use dashmap::DashMap;
use falq_store::{Store, StoreError};
use rand::RngCore;
use rusqlite::{OptionalExtension, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumString};
use thiserror::Error;
use tokio::sync::Mutex;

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
#[derive(Clone, Debug, Default)]
pub struct StartRunParams {
    pub run_id: Option<String>,
    pub kind: String,
    pub object_key: String,
    pub workflow_name: String,
    pub workflow_version: String,
    pub idempotency_key: String,
    pub parent_run_id: String,
    pub parent_step: String,
    pub detached: bool,
    pub title: String,
    pub payload_json: String,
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
    objects: DashMap<Arc<str>, Weak<Mutex<()>>>,
    comp_handlers: RwLock<HashMap<String, CompensationFn>>,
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
            objects: DashMap::new(),
            comp_handlers: RwLock::new(HashMap::new()),
        })
    }

    fn now_ms(&self) -> i64 {
        (self.clock)()
    }

    /// Registers a named LIFO saga compensation handler.
    pub fn register_compensation(&self, name: impl Into<String>, handler: CompensationFn) {
        if let Ok(mut guard) = self.comp_handlers.write() {
            guard.insert(name.into(), handler);
        }
    }

    /// Restate-style Keyed Virtual Object single-writer lock for `object_key`.
    /// Identical keys serialize deterministically; different keys run 100% concurrently.
    pub async fn exclusive<T, Fut>(&self, object_key: &str, fut: Fut) -> T
    where
        Fut: Future<Output = T>,
    {
        let key: Arc<str> = Arc::from(object_key);
        let lock = {
            let mut entry = self.objects.entry(Arc::clone(&key)).or_default();
            if let Some(existing) = entry.upgrade() {
                existing
            } else {
                let fresh = Arc::new(Mutex::new(()));
                *entry = Arc::downgrade(&fresh);
                fresh
            }
        };
        let _guard = lock.lock().await;
        let out = fut.await;
        drop(_guard);
        if Arc::strong_count(&lock) == 1 {
            self.objects.remove_if(&key, |_, weak| weak.strong_count() == 0);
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
}
