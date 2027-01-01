//! IANA Timezone-Aware Scheduled Tasks Engine (`jiff` + `croner`).
//!
//! Full 8 `scheduledTasks.*` RPC operations:
//! - `list`, `get`, `create`, `update`, `delete`, `run_now`, `set_enabled`, `subscribe`
//! - Plus `rotate_webhook_token` and `poll_due_tasks` (backed by `falq_durable::Kernel`).
//!
//! Supports `cron` expressions, `fixed_time` (wall-clock HH:MM + optional weekdays),
//! `interval`, `once`, and `webhook` triggers with IANA timezone resolution (`jiff`)
//! and misfire policies (`skip` | `run_once` | `catch_up`).

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use croner::Cron;
use falq_durable::{Kernel, StartRunParams};
use falq_realtime::{Hub, Subscription};
use falq_store::Store;
use falq_types::ScheduledTaskId;
use jiff::Timestamp;
use jiff::civil::{Date, Time};
use jiff::tz::TimeZone;
use rand::RngCore;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::webhook::WebhookSignatureConfig;
use crate::{WorkflowError, now_ms};

/// Realtime Hub channel for live scheduled-task updates.
pub const SCHEDULED_TASKS_CHANNEL: &str = "scheduledTasks";
/// Minimum interval enforced for `interval` schedules (60 seconds).
pub const MIN_INTERVAL_MS: u64 = 60_000;
/// Grace period for fixed-time runs matching T3 `Schedule.ts` (10 minutes).
pub const MISSED_FIXED_TIME_GRACE_MS: i64 = 10 * 60 * 1_000;

/// Misfire policy applied when the server wakes up past a scheduled slot.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MisfirePolicy {
    /// Skip all missed slots and schedule the next future occurrence.
    Skip,
    /// Fire a single catch-up run for the missed window, then resume normal cadence.
    #[default]
    RunOnce,
    /// Emit all missed occurrences up to `now` (bounded by safety cap).
    CatchUp,
}

/// Scheduled task trigger definition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TaskSchedule {
    /// Standard 5-field (or 6-field with seconds) cron expression evaluated in `timezone`.
    Cron {
        expression: String,
        #[serde(default = "default_utc_tz")]
        timezone: String,
    },
    /// Wall-clock `HH:MM` with optional weekday filter (`0=Sun..=6=Sat`) evaluated in `timezone`.
    FixedTime {
        time_of_day: String,
        #[serde(default)]
        weekdays: Vec<u8>,
        #[serde(default = "default_utc_tz")]
        timezone: String,
    },
    /// Fixed elapsed-time interval in milliseconds (minimum 60s).
    Interval { every_ms: u64 },
    /// One-shot RFC 3339 / ISO-8601 timestamp.
    Once { run_at: String },
    /// Triggered by inbound HTTP webhooks.
    Webhook {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<WebhookSignatureConfig>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cel_filter: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        replay_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        coalesce_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        coalesce_window_seconds: Option<u64>,
    },
}

fn default_utc_tz() -> String {
    "UTC".to_owned()
}

/// Persisted scheduled task record (`scheduledTasks.list` / `scheduledTasks.get`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    pub id: ScheduledTaskId,
    pub name: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    pub schedule: TaskSchedule,
    pub misfire_policy: MisfirePolicy,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Input payload for `scheduledTasks.create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduledTaskInput {
    pub name: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    pub schedule: TaskSchedule,
    #[serde(default)]
    pub misfire_policy: MisfirePolicy,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

const fn default_true() -> bool {
    true
}

/// Input payload for `scheduledTasks.update`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateScheduledTaskInput {
    pub id: ScheduledTaskId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<TaskSchedule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub misfire_policy: Option<MisfirePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// Result of `scheduledTasks.runNow`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunNowResult {
    pub task_id: ScheduledTaskId,
    pub run_id: String,
    pub triggered_at_ms: i64,
}

/// Parses `"HH:MM"` (24-hour clock) matching T3 `parseTimeOfDay`.
#[must_use]
pub fn parse_time_of_day(value: &str) -> Option<(u8, u8)> {
    let mut parts = value.trim().split(':');
    let h_str = parts.next()?;
    let m_str = parts.next()?;
    if parts.next().is_some() || m_str.len() != 2 || h_str.is_empty() || h_str.len() > 2 {
        return None;
    }
    let hour = h_str.parse::<u8>().ok()?;
    let minute = m_str.parse::<u8>().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some((hour, minute))
}

/// Validates a [`TaskSchedule`] including IANA timezone lookup and cron/CEL syntax.
pub fn validate_schedule(schedule: &TaskSchedule) -> Result<(), WorkflowError> {
    match schedule {
        TaskSchedule::Cron {
            expression,
            timezone,
        } => {
            let _tz = resolve_tz(timezone)?;
            Cron::from_str(expression.trim())
                .map_err(|e| WorkflowError::Validation(format!("invalid cron expression: {e}")))?;
            Ok(())
        }
        TaskSchedule::FixedTime {
            time_of_day,
            weekdays,
            timezone,
        } => {
            let _tz = resolve_tz(timezone)?;
            if parse_time_of_day(time_of_day).is_none() {
                return Err(WorkflowError::Validation(format!(
                    "invalid timeOfDay {time_of_day:?}; expected HH:MM"
                )));
            }
            if weekdays.iter().any(|d| *d > 6) {
                return Err(WorkflowError::Validation(
                    "weekdays entries must be in 0..=6 (Sunday=0)".to_owned(),
                ));
            }
            Ok(())
        }
        TaskSchedule::Interval { every_ms } => {
            if *every_ms == 0 {
                return Err(WorkflowError::Validation(
                    "interval everyMs must be > 0".to_owned(),
                ));
            }
            Ok(())
        }
        TaskSchedule::Once { run_at } => {
            let _: Timestamp = run_at
                .trim()
                .parse()
                .map_err(|e| WorkflowError::Validation(format!("invalid RFC3339 runAt: {e}")))?;
            Ok(())
        }
        TaskSchedule::Webhook { cel_filter, .. } => {
            if let Some(expr) = cel_filter {
                cel::Program::compile(expr)
                    .map_err(|e| WorkflowError::Validation(format!("invalid CEL filter: {e}")))?;
            }
            Ok(())
        }
    }
}

/// Computes the next scheduled fire timestamp (Unix epoch ms) strictly after `from_ms`.
pub fn next_run_at_ms(schedule: &TaskSchedule, from_ms: i64) -> Result<Option<i64>, WorkflowError> {
    match schedule {
        TaskSchedule::Webhook { .. } => Ok(None),
        TaskSchedule::Once { run_at } => {
            let ts: Timestamp = run_at
                .trim()
                .parse()
                .map_err(|e| WorkflowError::Validation(format!("invalid runAt: {e}")))?;
            let target = ts.as_millisecond();
            Ok((target > from_ms).then_some(target))
        }
        TaskSchedule::Interval { every_ms } => {
            let step = (*every_ms).max(MIN_INTERVAL_MS) as i64;
            Ok(Some(from_ms.saturating_add(step)))
        }
        TaskSchedule::Cron {
            expression,
            timezone,
        } => {
            let tz = resolve_tz(timezone)?;
            let cron = Cron::from_str(expression.trim())
                .map_err(|e| WorkflowError::Validation(format!("invalid cron expression: {e}")))?;
            let from_ts = Timestamp::from_millisecond(from_ms)
                .map_err(|e| WorkflowError::Validation(format!("invalid timestamp: {e}")))?;
            let from_zoned = from_ts.to_zoned_datetime(tz);
            // Advance by minute boundary and scan using croner's pattern matching against jiff wall-clock components.
            let mut cur_ts = from_ms.saturating_div(1_000).saturating_mul(1_000);
            let max_ts = from_ms.saturating_add(4 * 366 * 24 * 60 * 60 * 1_000);
            let tz_clone = from_zoned.time_zone().clone();

            cur_ts = cur_ts.saturating_add(60_000 - cur_ts.rem_euclid(60_000));
            while cur_ts <= max_ts {
                let Ok(ts) = Timestamp::from_millisecond(cur_ts) else {
                    break;
                };
                let z = ts.to_zoned_datetime(tz_clone.clone());
                let dt = z.datetime();
                if matches_cron_at(&cron, dt) {
                    return Ok(Some(cur_ts));
                }
                // Coarse-skip heuristics to keep CPU usage near zero even for yearly crons.
                let pattern = &cron.pattern;
                if !pattern.month_match(dt.month() as u32).unwrap_or(false) {
                    let next_month = if dt.month() == 12 {
                        Date::new(dt.year() + 1, 1, 1)
                    } else {
                        Date::new(dt.year(), dt.month() + 1, 1)
                    };
                    if let Ok(d) = next_month
                        && let Ok(z_next) = tz_clone.to_zoned_datetime(d.at(0, 0, 0, 0))
                    {
                        cur_ts = z_next.timestamp().as_millisecond().max(cur_ts + 60_000);
                        continue;
                    }
                } else if !pattern
                    .day_match(i32::from(dt.year()), dt.month() as u32, dt.day() as u32)
                    .unwrap_or(false)
                {
                    if let Ok(d) = dt.date().tomorrow()
                        && let Ok(z_next) = tz_clone.to_zoned_datetime(d.at(0, 0, 0, 0))
                    {
                        cur_ts = z_next.timestamp().as_millisecond().max(cur_ts + 60_000);
                        continue;
                    }
                } else if !pattern.hour_match(dt.hour() as u32).unwrap_or(false) {
                    let mins_left = 60 - i64::from(dt.minute());
                    cur_ts = cur_ts.saturating_add(mins_left * 60_000);
                    continue;
                }
                cur_ts = cur_ts.saturating_add(60_000);
            }
            Ok(None)
        }
        TaskSchedule::FixedTime {
            time_of_day,
            weekdays,
            timezone,
        } => {
            let tz = resolve_tz(timezone)?;
            let Some((hour, minute)) = parse_time_of_day(time_of_day) else {
                return Err(WorkflowError::Validation(format!(
                    "invalid timeOfDay {time_of_day:?}"
                )));
            };
            let target_time = Time::new(hour as i8, minute as i8, 0, 0)
                .map_err(|e| WorkflowError::Validation(format!("invalid time: {e}")))?;
            let from_ts = Timestamp::from_millisecond(from_ms)
                .map_err(|e| WorkflowError::Validation(format!("invalid timestamp: {e}")))?;
            let base_date = from_ts.to_zoned_datetime(tz.clone()).date();

            for offset_days in 0..=8i64 {
                let candidate_date = if offset_days == 0 {
                    base_date
                } else {
                    match base_date.checked_add(jiff::Span::new().days(offset_days)) {
                        Ok(d) => d,
                        Err(_) => continue,
                    }
                };
                if !weekdays.is_empty() {
                    let wd = weekday_to_sun0(candidate_date.weekday());
                    if !weekdays.contains(&wd) {
                        continue;
                    }
                }
                let dt = candidate_date.to_datetime(target_time);
                // `jiff::tz::TimeZone::to_zoned_datetime` resolves DST gaps & fall-backs deterministically.
                if let Ok(zoned) = tz.to_zoned_datetime(dt) {
                    let ms = zoned.timestamp().as_millisecond();
                    if ms > from_ms {
                        return Ok(Some(ms));
                    }
                }
            }
            Ok(None)
        }
    }
}

/// Evaluates due slots between `due_at_ms` and `now_ms` according to [`MisfirePolicy`].
#[must_use]
pub fn evaluate_misfire_slots(
    schedule: &TaskSchedule,
    due_at_ms: i64,
    now_ms: i64,
    policy: MisfirePolicy,
    max_catch_up: usize,
) -> (usize, Option<i64>) {
    if due_at_ms > now_ms {
        return (0, Some(due_at_ms));
    }
    let next_future = next_run_at_ms(schedule, now_ms).ok().flatten();
    let is_missed = now_ms.saturating_sub(due_at_ms) > MISSED_FIXED_TIME_GRACE_MS;

    if !is_missed {
        return (1, next_future);
    }

    match policy {
        MisfirePolicy::Skip => (0, next_future),
        MisfirePolicy::RunOnce => (1, next_future),
        MisfirePolicy::CatchUp => {
            let mut count = 1usize;
            let mut cursor = due_at_ms;
            let cap = max_catch_up.max(1);
            while count < cap {
                match next_run_at_ms(schedule, cursor) {
                    Ok(Some(next)) if next <= now_ms => {
                        count += 1;
                        cursor = next;
                    }
                    Ok(_) | Err(_) => break,
                }
            }
            (count, next_future)
        }
    }
}

fn resolve_tz(name: &str) -> Result<TimeZone, WorkflowError> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("utc") {
        return Ok(TimeZone::UTC);
    }
    TimeZone::get(trimmed)
        .map_err(|e| WorkflowError::Validation(format!("unknown IANA timezone {trimmed:?}: {e}")))
}

fn matches_cron_at(cron: &Cron, dt: jiff::civil::DateTime) -> bool {
    let p = &cron.pattern;
    p.minute_match(dt.minute() as u32).unwrap_or(false)
        && p.hour_match(dt.hour() as u32).unwrap_or(false)
        && p.month_match(dt.month() as u32).unwrap_or(false)
        && p.day_match(i32::from(dt.year()), dt.month() as u32, dt.day() as u32)
            .unwrap_or(false)
}

const fn weekday_to_sun0(wd: jiff::civil::Weekday) -> u8 {
    wd.to_sunday_zero_offset() as u8
}

/// IANA timezone-aware Scheduled Tasks service backed by SQLite + `falq_durable::Kernel`.
#[derive(Clone, Debug)]
pub struct ScheduledTaskService {
    store: Arc<Store>,
    kernel: Arc<Kernel>,
    hub: Arc<Hub>,
}

impl ScheduledTaskService {
    /// Creates a new [`ScheduledTaskService`].
    #[must_use]
    pub fn new(store: Arc<Store>, kernel: Arc<Kernel>, hub: Arc<Hub>) -> Self {
        Self { store, kernel, hub }
    }

    /// `scheduledTasks.list`
    pub async fn list(&self) -> Result<Vec<ScheduledTask>, WorkflowError> {
        let rows = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT task_id, name, prompt, workflow_name, schedule_json, misfire_policy,
                            enabled, webhook_token, next_run_at_ms, last_run_at_ms, last_run_id,
                            created_at_ms, updated_at_ms
                     FROM scheduled_tasks ORDER BY updated_at_ms DESC, name ASC",
                )?;
                let out = stmt
                    .query_map([], map_task_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// `scheduledTasks.get`
    pub async fn get(&self, id: &ScheduledTaskId) -> Result<Option<ScheduledTask>, WorkflowError> {
        let id_str = id.as_str().to_owned();
        let row = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT task_id, name, prompt, workflow_name, schedule_json, misfire_policy,
                            enabled, webhook_token, next_run_at_ms, last_run_at_ms, last_run_id,
                            created_at_ms, updated_at_ms
                     FROM scheduled_tasks WHERE task_id = ?1 LIMIT 1",
                )?;
                Ok(stmt.query_row([&id_str], map_task_row).optional()?)
            })
            .await?;
        Ok(row)
    }

    /// `scheduledTasks.create`
    pub async fn create(
        &self,
        input: CreateScheduledTaskInput,
    ) -> Result<ScheduledTask, WorkflowError> {
        let name = input.name.trim().to_owned();
        if name.is_empty() {
            return Err(WorkflowError::Validation(
                "scheduled task name must not be empty".to_owned(),
            ));
        }
        validate_schedule(&input.schedule)?;

        let now = now_ms();
        let next_run = if input.enabled {
            next_run_at_ms(&input.schedule, now)?
        } else {
            None
        };
        let webhook_token = if matches!(input.schedule, TaskSchedule::Webhook { .. }) {
            Some(new_webhook_token())
        } else {
            None
        };
        let id = ScheduledTaskId::generate();
        let schedule_json = serde_json::to_string(&input.schedule)?;
        let misfire_str = misfire_to_str(input.misfire_policy).to_owned();
        let id_str = id.as_str().to_owned();
        let prompt = input.prompt.clone();
        let wf_name = input.workflow_name.clone();
        let tok_clone = webhook_token.clone();
        let enabled = input.enabled;

        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scheduled_tasks (
                        task_id, name, prompt, workflow_name, schedule_json, misfire_policy,
                        enabled, webhook_token, next_run_at_ms, created_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        id_str,
                        name,
                        prompt,
                        wf_name,
                        schedule_json,
                        misfire_str,
                        i64::from(enabled),
                        tok_clone,
                        next_run,
                        now,
                        now
                    ],
                )?;
                Ok(())
            })
            .await?;

        let task = ScheduledTask {
            id,
            name: input.name.trim().to_owned(),
            prompt: input.prompt,
            workflow_name: input.workflow_name,
            schedule: input.schedule,
            misfire_policy: input.misfire_policy,
            enabled: input.enabled,
            webhook_token,
            next_run_at_ms: next_run,
            last_run_at_ms: None,
            last_run_id: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.register_durable_timer(&task).await;
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::ScheduledTasks, "created", &task);
        Ok(task)
    }

    /// `scheduledTasks.update`
    pub async fn update(
        &self,
        input: UpdateScheduledTaskInput,
    ) -> Result<ScheduledTask, WorkflowError> {
        let existing = self
            .get(&input.id)
            .await?
            .ok_or_else(|| WorkflowError::NotFound(format!("scheduled task {}", input.id)))?;

        let name = input.name.map_or(existing.name, |s| s.trim().to_owned());
        if name.is_empty() {
            return Err(WorkflowError::Validation(
                "scheduled task name must not be empty".to_owned(),
            ));
        }
        let prompt = input.prompt.unwrap_or(existing.prompt);
        let workflow_name = input.workflow_name.unwrap_or(existing.workflow_name);
        let schedule = input.schedule.unwrap_or(existing.schedule);
        validate_schedule(&schedule)?;
        let misfire_policy = input.misfire_policy.unwrap_or(existing.misfire_policy);
        let enabled = input.enabled.unwrap_or(existing.enabled);

        let now = now_ms();
        let next_run = if enabled {
            next_run_at_ms(&schedule, now)?
        } else {
            None
        };
        let webhook_token = if matches!(schedule, TaskSchedule::Webhook { .. }) {
            existing.webhook_token.or_else(|| Some(new_webhook_token()))
        } else {
            None
        };

        let id_str = input.id.as_str().to_owned();
        let schedule_json = serde_json::to_string(&schedule)?;
        let misfire_str = misfire_to_str(misfire_policy).to_owned();
        let name_c = name.clone();
        let prompt_c = prompt.clone();
        let wf_c = workflow_name.clone();
        let tok_c = webhook_token.clone();

        self.store
            .write(move |conn| {
                conn.execute(
                    "UPDATE scheduled_tasks
                     SET name = ?1, prompt = ?2, workflow_name = ?3, schedule_json = ?4,
                         misfire_policy = ?5, enabled = ?6, webhook_token = ?7,
                         next_run_at_ms = ?8, updated_at_ms = ?9
                     WHERE task_id = ?10",
                    params![
                        name_c,
                        prompt_c,
                        wf_c,
                        schedule_json,
                        misfire_str,
                        i64::from(enabled),
                        tok_c,
                        next_run,
                        now,
                        id_str
                    ],
                )?;
                Ok(())
            })
            .await?;

        let updated = ScheduledTask {
            id: input.id,
            name,
            prompt,
            workflow_name,
            schedule,
            misfire_policy,
            enabled,
            webhook_token,
            next_run_at_ms: next_run,
            last_run_at_ms: existing.last_run_at_ms,
            last_run_id: existing.last_run_id,
            created_at_ms: existing.created_at_ms,
            updated_at_ms: now,
        };
        self.register_durable_timer(&updated).await;
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::ScheduledTasks, "updated", &updated);
        Ok(updated)
    }

    /// `scheduledTasks.delete`
    pub async fn delete(&self, id: &ScheduledTaskId) -> Result<bool, WorkflowError> {
        let id_str = id.as_str().to_owned();
        let removed = self
            .store
            .write(move |conn| {
                let n = conn.execute("DELETE FROM scheduled_tasks WHERE task_id = ?1", [&id_str])?;
                Ok(n > 0)
            })
            .await?;
        if removed {
            let _ = self.hub.publish_topic(
                &falq_types::StreamTopic::ScheduledTasks,
                "deleted",
                &serde_json::json!({ "id": id }),
            );
        }
        Ok(removed)
    }

    /// `scheduledTasks.setEnabled`
    pub async fn set_enabled(
        &self,
        id: &ScheduledTaskId,
        enabled: bool,
    ) -> Result<ScheduledTask, WorkflowError> {
        self.update(UpdateScheduledTaskInput {
            id: id.clone(),
            name: None,
            prompt: None,
            workflow_name: None,
            schedule: None,
            misfire_policy: None,
            enabled: Some(enabled),
        })
        .await
    }

    /// `scheduledTasks.runNow` — starts a durable run through `falq_durable::Kernel`.
    pub async fn run_now(&self, id: &ScheduledTaskId) -> Result<RunNowResult, WorkflowError> {
        let task = self
            .get(id)
            .await?
            .ok_or_else(|| WorkflowError::NotFound(format!("scheduled task {id}")))?;
        let now = now_ms();
        let payload = serde_json::json!({
            "taskId": task.id,
            "taskName": task.name,
            "prompt": task.prompt,
            "workflowName": task.workflow_name,
            "triggeredAtMs": now,
        });
        let (run_id, _) = self
            .kernel
            .start_run(
                StartRunParams::builder()
                    .kind("scheduled_task".to_owned())
                    .object_key(format!("task:{}", task.id))
                    .workflow_name(
                        task.workflow_name
                            .clone()
                            .unwrap_or_else(|| "scheduled_task".to_owned()),
                    )
                    .workflow_version("1.0.0".to_owned())
                    .title(task.name.clone())
                    .payload_json(payload.to_string())
                    .build(),
            )
            .await?;

        let id_str = task.id.as_str().to_owned();
        let run_id_c = run_id.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "UPDATE scheduled_tasks SET last_run_at_ms = ?1, last_run_id = ?2, updated_at_ms = ?1 WHERE task_id = ?3",
                    params![now, run_id_c, id_str],
                )?;
                Ok(())
            })
            .await?;

        let res = RunNowResult {
            task_id: task.id,
            run_id,
            triggered_at_ms: now,
        };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::ScheduledTasks, "ran", &res);
        Ok(res)
    }

    /// `scheduledTasks.rotateWebhookToken`
    pub async fn rotate_webhook_token(
        &self,
        id: &ScheduledTaskId,
    ) -> Result<String, WorkflowError> {
        let token = new_webhook_token();
        let id_str = id.as_str().to_owned();
        let tok_c = token.clone();
        let now = now_ms();
        let updated = self
            .store
            .write(move |conn| {
                let n = conn.execute(
                    "UPDATE scheduled_tasks SET webhook_token = ?1, updated_at_ms = ?2 WHERE task_id = ?3",
                    params![tok_c, now, id_str],
                )?;
                Ok(n > 0)
            })
            .await?;
        if !updated {
            return Err(WorkflowError::NotFound(format!("scheduled task {id}")));
        }
        Ok(token)
    }

    /// `scheduledTasks.subscribe`
    #[must_use]
    pub fn subscribe(&self, cursor_epoch: Option<&str>, cursor_offset: Option<u64>) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::ScheduledTasks,
            cursor_epoch,
            cursor_offset,
        )
    }

    /// Fires all enabled tasks whose `next_run_at_ms <= now`, applying their [`MisfirePolicy`].
    pub async fn poll_due_tasks(&self) -> Result<Vec<RunNowResult>, WorkflowError> {
        let now = now_ms();
        let due_tasks = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT task_id, name, prompt, workflow_name, schedule_json, misfire_policy,
                            enabled, webhook_token, next_run_at_ms, last_run_at_ms, last_run_id,
                            created_at_ms, updated_at_ms
                     FROM scheduled_tasks
                     WHERE enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?1
                     ORDER BY next_run_at_ms ASC",
                )?;
                let out = stmt
                    .query_map([now], map_task_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;

        let mut results = Vec::new();
        for task in due_tasks {
            let due_at = task.next_run_at_ms.unwrap_or(now);
            let (fire_count, next_at) =
                evaluate_misfire_slots(&task.schedule, due_at, now, task.misfire_policy, 10);

            for _ in 0..fire_count {
                if let Ok(res) = self.run_now(&task.id).await {
                    results.push(res);
                }
            }

            let id_str = task.id.as_str().to_owned();
            let disable_once =
                matches!(task.schedule, TaskSchedule::Once { .. }) && next_at.is_none();
            self.store
                .write(move |conn| {
                    conn.execute(
                        "UPDATE scheduled_tasks
                         SET next_run_at_ms = ?1,
                             enabled = CASE WHEN ?2 = 1 THEN 0 ELSE enabled END,
                             updated_at_ms = ?3
                         WHERE task_id = ?4",
                        params![next_at, i64::from(disable_once), now, id_str],
                    )?;
                    Ok(())
                })
                .await?;
        }
        Ok(results)
    }

    /// Registers a zero-RAM durable wakeup timer on `falq_durable::Kernel`.
    async fn register_durable_timer(&self, task: &ScheduledTask) {
        let Some(next_ms) = task.next_run_at_ms else {
            return;
        };
        let delta_ms = next_ms.saturating_sub(now_ms()).max(1);
        let timer_run_id = format!("sched_timer:{}", task.id);
        let _ = self
            .kernel
            .start_run(
                StartRunParams::builder()
                    .run_id(timer_run_id.clone())
                    .kind("scheduler_timer".to_owned())
                    .object_key(format!("task:{}", task.id))
                    .workflow_name("scheduler_timer".to_owned())
                    .workflow_version("1.0.0".to_owned())
                    .title(task.name.clone())
                    .build(),
            )
            .await;
        let _ = self
            .kernel
            .sleep(
                &timer_run_id,
                &format!("due_{next_ms}"),
                Duration::from_millis(delta_ms as u64),
            )
            .await;
    }
}

fn misfire_to_str(policy: MisfirePolicy) -> &'static str {
    match policy {
        MisfirePolicy::Skip => "skip",
        MisfirePolicy::RunOnce => "run_once",
        MisfirePolicy::CatchUp => "catch_up",
    }
}

fn parse_misfire(s: &str) -> MisfirePolicy {
    match s {
        "skip" => MisfirePolicy::Skip,
        "catch_up" => MisfirePolicy::CatchUp,
        _ => MisfirePolicy::RunOnce,
    }
}

fn map_task_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduledTask> {
    let schedule_json: String = r.get(4)?;
    let schedule: TaskSchedule = serde_json::from_str(&schedule_json)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e)))?;
    let misfire_str: String = r.get(5)?;
    Ok(ScheduledTask {
        id: ScheduledTaskId::from(r.get::<_, String>(0)?),
        name: r.get(1)?,
        prompt: r.get(2)?,
        workflow_name: r.get(3)?,
        schedule,
        misfire_policy: parse_misfire(&misfire_str),
        enabled: r.get::<_, i64>(6)? != 0,
        webhook_token: r.get(7)?,
        next_run_at_ms: r.get(8)?,
        last_run_at_ms: r.get(9)?,
        last_run_id: r.get(10)?,
        created_at_ms: r.get(11)?,
        updated_at_ms: r.get(12)?,
    })
}

fn new_webhook_token() -> String {
    let mut b = [0u8; 24];
    rand::rng().fill_bytes(&mut b);
    format!("whk_{}", hex::encode(b))
}
