//! `/goal` multi-turn pursuit state persisted in SQLite (`orch_goal_pursuits`).

use std::time::{SystemTime, UNIX_EPOCH};

use falq_store::StoreError;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumString};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::OrchestrationError;
use crate::service::OrchestrationService;

/// Lifecycle status of a `/goal` multi-turn pursuit.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display,
    EnumString, TS, ToSchema,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum GoalStatus {
    Active,
    Paused,
    Completed,
    Failed,
}

/// Persisted `/goal` multi-turn pursuit record (`orch_goal_pursuits`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalPursuitRecord {
    pub goal_id: String,
    pub thread_id: String,
    pub objective: String,
    pub criteria: Vec<String>,
    pub iteration: u32,
    pub max_iterations: u32,
    pub status: GoalStatus,
    pub updated_at_ms: i64,
}

impl OrchestrationService {
    /// Creates and persists a new active `/goal` pursuit for `thread_id`.
    pub async fn start_goal(
        &self,
        thread_id: &str,
        objective: &str,
        criteria: Vec<String>,
        max_iterations: u32,
    ) -> Result<GoalPursuitRecord, OrchestrationError> {
        let now = now_ms();
        let rec = GoalPursuitRecord {
            goal_id: format!("goal_{}", Uuid::new_v4().simple()),
            thread_id: thread_id.to_owned(),
            objective: objective.to_owned(),
            criteria,
            iteration: 0,
            max_iterations: max_iterations.max(1),
            status: GoalStatus::Active,
            updated_at_ms: now,
        };
        let criteria_json = serde_json::to_string(&rec.criteria)
            .map_err(|e| OrchestrationError::Invalid(format!("goal criteria json: {e}")))?;
        let r = rec.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO orch_goal_pursuits
                     (goal_id, thread_id, objective, criteria_json, iteration, max_iterations, status, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        r.goal_id,
                        r.thread_id,
                        r.objective,
                        criteria_json,
                        i64::from(r.iteration),
                        i64::from(r.max_iterations),
                        r.status.as_ref(),
                        r.updated_at_ms,
                    ],
                )?;
                Ok(())
            })
            .await?;
        Ok(rec)
    }

    /// Increments `iteration` on `goal_id`, transitioning to [`GoalStatus::Failed`]
    /// once `iteration >= max_iterations`.
    pub async fn advance_iteration(
        &self,
        goal_id: &str,
    ) -> Result<GoalPursuitRecord, OrchestrationError> {
        let gid = goal_id.to_owned();
        let now = now_ms();
        let updated = self
            .store
            .write(move |conn| {
                let mut cur = load_goal_by_id(conn, &gid)?
                    .ok_or_else(|| StoreError::NotFound(format!("goal {gid}")))?;
                if cur.status != GoalStatus::Active {
                    return Ok(cur);
                }
                cur.iteration = cur.iteration.saturating_add(1);
                if cur.iteration >= cur.max_iterations {
                    cur.status = GoalStatus::Failed;
                }
                cur.updated_at_ms = now;
                conn.execute(
                    "UPDATE orch_goal_pursuits
                     SET iteration = ?1, status = ?2, updated_at_ms = ?3
                     WHERE goal_id = ?4",
                    params![
                        i64::from(cur.iteration),
                        cur.status.as_ref(),
                        cur.updated_at_ms,
                        cur.goal_id,
                    ],
                )?;
                Ok(cur)
            })
            .await?;
        Ok(updated)
    }

    /// Pauses an active goal pursuit.
    pub async fn pause_goal(
        &self,
        goal_id: &str,
    ) -> Result<GoalPursuitRecord, OrchestrationError> {
        self.set_goal_status(goal_id, GoalStatus::Paused).await
    }

    /// Resumes a paused goal pursuit back to [`GoalStatus::Active`].
    pub async fn resume_goal(
        &self,
        goal_id: &str,
    ) -> Result<GoalPursuitRecord, OrchestrationError> {
        self.set_goal_status(goal_id, GoalStatus::Active).await
    }

    /// Marks a goal pursuit as [`GoalStatus::Completed`].
    pub async fn complete_goal(
        &self,
        goal_id: &str,
    ) -> Result<GoalPursuitRecord, OrchestrationError> {
        self.set_goal_status(goal_id, GoalStatus::Completed).await
    }

    /// Returns the most recently updated goal pursuit for `thread_id`, if any.
    pub async fn get_goal_for_thread(
        &self,
        thread_id: &str,
    ) -> Result<Option<GoalPursuitRecord>, OrchestrationError> {
        let tid = thread_id.to_owned();
        let rec = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT goal_id, thread_id, objective, criteria_json, iteration, max_iterations, status, updated_at_ms
                     FROM orch_goal_pursuits
                     WHERE thread_id = ?1
                     ORDER BY updated_at_ms DESC, rowid DESC
                     LIMIT 1",
                )?;
                let row = stmt.query_row([&tid], map_goal_row).optional()?;
                Ok(row)
            })
            .await?;
        Ok(rec)
    }

    async fn set_goal_status(
        &self,
        goal_id: &str,
        status: GoalStatus,
    ) -> Result<GoalPursuitRecord, OrchestrationError> {
        let gid = goal_id.to_owned();
        let now = now_ms();
        let updated = self
            .store
            .write(move |conn| {
                let mut cur = load_goal_by_id(conn, &gid)?
                    .ok_or_else(|| StoreError::NotFound(format!("goal {gid}")))?;
                cur.status = status;
                cur.updated_at_ms = now;
                conn.execute(
                    "UPDATE orch_goal_pursuits SET status = ?1, updated_at_ms = ?2 WHERE goal_id = ?3",
                    params![cur.status.as_ref(), cur.updated_at_ms, cur.goal_id],
                )?;
                Ok(cur)
            })
            .await?;
        Ok(updated)
    }
}

fn load_goal_by_id(
    conn: &rusqlite::Connection,
    goal_id: &str,
) -> Result<Option<GoalPursuitRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT goal_id, thread_id, objective, criteria_json, iteration, max_iterations, status, updated_at_ms
         FROM orch_goal_pursuits
         WHERE goal_id = ?1
         LIMIT 1",
    )?;
    Ok(stmt.query_row([goal_id], map_goal_row).optional()?)
}

fn map_goal_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<GoalPursuitRecord> {
    let criteria_json: String = r.get(3)?;
    let criteria: Vec<String> = serde_json::from_str(&criteria_json).unwrap_or_default();
    let status_str: String = r.get(6)?;
    let status = status_str.parse::<GoalStatus>().unwrap_or(GoalStatus::Active);
    Ok(GoalPursuitRecord {
        goal_id: r.get(0)?,
        thread_id: r.get(1)?,
        objective: r.get(2)?,
        criteria,
        iteration: r.get::<_, i64>(4)?.max(0) as u32,
        max_iterations: r.get::<_, i64>(5)?.max(1) as u32,
        status,
        updated_at_ms: r.get(7)?,
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use falq_durable::Kernel;
    use falq_realtime::Hub;
    use falq_store::{Store, StoreOptions};

    use super::*;
    use crate::schema::init_schema;

    #[tokio::test]
    async fn goal_pursuit_lifecycle_and_max_iterations() {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let svc = OrchestrationService::new(store, kernel, hub);

        let g = svc
            .start_goal("thr_goal_1", "Ship zero-polling timers", vec!["clippy green".into()], 2)
            .await
            .unwrap();
        assert_eq!(g.status, GoalStatus::Active);
        assert_eq!(g.iteration, 0);

        let paused = svc.pause_goal(&g.goal_id).await.unwrap();
        assert_eq!(paused.status, GoalStatus::Paused);

        let resumed = svc.resume_goal(&g.goal_id).await.unwrap();
        assert_eq!(resumed.status, GoalStatus::Active);

        let it1 = svc.advance_iteration(&g.goal_id).await.unwrap();
        assert_eq!(it1.iteration, 1);
        assert_eq!(it1.status, GoalStatus::Active);

        let it2 = svc.advance_iteration(&g.goal_id).await.unwrap();
        assert_eq!(it2.iteration, 2);
        assert_eq!(it2.status, GoalStatus::Failed);

        let fetched = svc.get_goal_for_thread("thr_goal_1").await.unwrap().unwrap();
        assert_eq!(fetched.goal_id, g.goal_id);
        assert_eq!(fetched.status, GoalStatus::Failed);

        let g2 = svc
            .start_goal("thr_goal_2", "Add presence hub", vec!["tests pass".into()], 5)
            .await
            .unwrap();
        let done = svc.complete_goal(&g2.goal_id).await.unwrap();
        assert_eq!(done.status, GoalStatus::Completed);
    }
}
