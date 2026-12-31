//! Stage 2A crate `falq-workflows`:
//! - Declarative Durable Workflows Engine on `falq_durable::Kernel` (all 10 `workflows.*` RPCs)
//! - IANA Timezone-Aware Scheduled Tasks Engine (`jiff` + `croner`, all 8 `scheduledTasks.*` RPCs)
//! - Webhooks Engine (`hmac` + `sha2` + `subtle` + `cel` + `067_WebhookDedupe.ts` parity)
//! - Declarative 6-Element Home Widgets (`homeWidgets.*` — 3 RPCs + subscribe)

pub mod definition;
pub mod engine;
pub mod home_widgets;
pub mod limit_recovery;
pub mod schedule;
pub mod webhook;

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use falq_durable::{DurableError, Kernel};
use falq_realtime::Hub;
use falq_store::{Store, StoreError};
use thiserror::Error;

pub use definition::{
    DefinitionFormat, DefinitionIssue, PoolSpec, StepKind, StepReplayPolicy, StepRetry,
    StoredWorkflowDefinition, ValidateDefinitionResult, WorkflowDefinition,
    WorkflowDefinitionSummary, WorkflowStepDef, evaluate_when, parse_definition,
    validate_definition, validate_definition_source,
};
pub use engine::{
    ExecutionOutcome, PendingAwakeableDto, RespondWorkflowInput, StartWorkflowInput,
    StartWorkflowResult, WORKFLOWS_CHANNEL, WorkflowCountsDto, WorkflowDetailDto, WorkflowRunDto,
    WorkflowService, WorkflowStepDto,
};
pub use home_widgets::{
    GRID_COLUMNS, HOME_WIDGETS_CHANNEL, HomeWidget, HomeWidgetDeleteResult, HomeWidgetElement,
    HomeWidgetListResult, HomeWidgetService, MAX_GRID_HEIGHT, MAX_HOME_WIDGETS, MAX_LIST_ITEMS,
    MAX_WIDGET_ELEMENTS, SaveHomeWidgetInput, WidgetActionKind, WidgetLayoutCell, WidgetListItem,
    WidgetTone, validate_widget,
};
pub use limit_recovery::{
    RateLimitSource, RateLimitWindow, detect_rate_limit, detect_rate_limit_at, park_until_reset,
};
pub use schedule::{
    CreateScheduledTaskInput, MIN_INTERVAL_MS, MISSED_FIXED_TIME_GRACE_MS, MisfirePolicy,
    RunNowResult, SCHEDULED_TASKS_CHANNEL, ScheduledTask, ScheduledTaskService, TaskSchedule,
    UpdateScheduledTaskInput, evaluate_misfire_slots, next_run_at_ms, parse_time_of_day,
    validate_schedule,
};
pub use webhook::{
    DEFAULT_COALESCE_WINDOW_SECS, DEFAULT_REPLAY_TTL_MS, DedupeDecision, SignatureEncoding,
    WebhookDeliveryRecord, WebhookEngine, WebhookRequest, WebhookSignatureConfig,
    compute_hmac_sha256, constant_time_equals, evaluate_cel_filter, verify_stripe_signature,
    verify_webhook_signature,
};

/// Errors produced by `falq-workflows`.
#[derive(Debug, Error)]
pub enum WorkflowError {
    #[error("validation error: {0}")]
    Validation(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("durable kernel error: {0}")]
    Durable(#[from] DurableError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Idempotent SQLite schema initialization for `falq-workflows`.
///
/// Creates tables matching T3 Code migrations:
/// - `workflow_definitions`
/// - `scheduled_tasks`
/// - `scheduled_task_webhook_replay_keys` (`067_WebhookDedupe.ts`)
/// - `scheduled_task_webhook_pending` (`067_WebhookDedupe.ts`)
/// - `webhook_delivery_log`
/// - `home_widgets` (`148_HomeWidgets.ts`)
pub async fn init_schema(store: &Store) -> Result<(), WorkflowError> {
    store
        .write(|conn| {
            conn.execute_batch(
                "
                CREATE TABLE IF NOT EXISTS workflow_definitions (
                    name              TEXT PRIMARY KEY,
                    version           TEXT NOT NULL DEFAULT '1.0.0',
                    format            TEXT NOT NULL DEFAULT 'toml',
                    description       TEXT NOT NULL DEFAULT '',
                    source            TEXT NOT NULL,
                    definition_json   TEXT NOT NULL,
                    step_count        INTEGER NOT NULL DEFAULT 0,
                    created_at_ms     INTEGER NOT NULL,
                    updated_at_ms     INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS scheduled_tasks (
                    task_id           TEXT PRIMARY KEY,
                    name              TEXT NOT NULL,
                    prompt            TEXT NOT NULL DEFAULT '',
                    workflow_name     TEXT,
                    schedule_json     TEXT NOT NULL,
                    misfire_policy    TEXT NOT NULL DEFAULT 'run_once',
                    enabled           INTEGER NOT NULL DEFAULT 1,
                    webhook_token     TEXT,
                    next_run_at_ms    INTEGER,
                    last_run_at_ms    INTEGER,
                    last_run_id       TEXT,
                    created_at_ms     INTEGER NOT NULL,
                    updated_at_ms     INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
                    ON scheduled_tasks(enabled, next_run_at_ms ASC);

                CREATE TABLE IF NOT EXISTS scheduled_task_webhook_replay_keys (
                    task_id           TEXT NOT NULL,
                    replay_key        TEXT NOT NULL,
                    delivery_id       TEXT NOT NULL,
                    expires_at_ms     INTEGER NOT NULL,
                    PRIMARY KEY (task_id, replay_key)
                );
                CREATE INDEX IF NOT EXISTS idx_webhook_replay_expiry
                    ON scheduled_task_webhook_replay_keys(expires_at_ms);
                CREATE INDEX IF NOT EXISTS idx_webhook_replay_delivery
                    ON scheduled_task_webhook_replay_keys(delivery_id);

                CREATE TABLE IF NOT EXISTS scheduled_task_webhook_pending (
                    delivery_id       TEXT PRIMARY KEY,
                    task_id           TEXT NOT NULL,
                    coalesce_key      TEXT NOT NULL,
                    due_at_ms         INTEGER NOT NULL,
                    state             TEXT NOT NULL DEFAULT 'pending',
                    request_json      TEXT NOT NULL,
                    delivery_ids_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_webhook_pending_due
                    ON scheduled_task_webhook_pending(state, due_at_ms);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_pending_key
                    ON scheduled_task_webhook_pending(task_id, coalesce_key) WHERE state = 'pending';

                CREATE TABLE IF NOT EXISTS webhook_delivery_log (
                    delivery_id       TEXT PRIMARY KEY,
                    task_id           TEXT NOT NULL,
                    status            TEXT NOT NULL,
                    decision          TEXT NOT NULL,
                    replay_key        TEXT NOT NULL DEFAULT '',
                    headers_json      TEXT NOT NULL DEFAULT '{}',
                    body_text         TEXT NOT NULL DEFAULT '',
                    received_at_ms    INTEGER NOT NULL,
                    error_text        TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_webhook_delivery_task
                    ON webhook_delivery_log(task_id, received_at_ms DESC);

                CREATE TABLE IF NOT EXISTS home_widgets (
                    widget_id         TEXT PRIMARY KEY,
                    title             TEXT NOT NULL,
                    elements_json     TEXT NOT NULL,
                    thread_id         TEXT,
                    created_at_ms     INTEGER NOT NULL,
                    updated_at_ms     INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_home_widgets_updated
                    ON home_widgets(updated_at_ms DESC);
                ",
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Facade bundling all Stage 2A services for clean wiring into `falq-api`.
#[derive(Clone, Debug)]
pub struct WorkflowsRuntime {
    pub workflows: WorkflowService,
    pub scheduled_tasks: ScheduledTaskService,
    pub webhooks: WebhookEngine,
    pub home_widgets: HomeWidgetService,
}

impl WorkflowsRuntime {
    /// Initializes SQLite tables and constructs all Stage 2A services.
    pub async fn init(
        store: Arc<Store>,
        kernel: Arc<Kernel>,
        hub: Arc<Hub>,
    ) -> Result<Self, WorkflowError> {
        init_schema(&store).await?;
        Ok(Self {
            workflows: WorkflowService::new(Arc::clone(&store), Arc::clone(&kernel), Arc::clone(&hub)),
            scheduled_tasks: ScheduledTaskService::new(
                Arc::clone(&store),
                kernel,
                Arc::clone(&hub),
            ),
            webhooks: WebhookEngine::new(Arc::clone(&store)),
            home_widgets: HomeWidgetService::new(store, hub),
        })
    }
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
