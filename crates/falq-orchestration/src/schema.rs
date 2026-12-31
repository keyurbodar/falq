//! Normalized Orchestration V2 SQLite schema initializer (`init_schema`).

use falq_store::{Store, StoreError};

/// DDL creating all 12 normalized orchestration tables + indexes on `falq.db`.
pub const ORCHESTRATION_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS projects (
    project_id        TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    root_path         TEXT NOT NULL,
    default_branch    TEXT NOT NULL DEFAULT 'main',
    metadata_json     TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_root ON projects(root_path);

CREATE TABLE IF NOT EXISTS threads (
    thread_id         TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL DEFAULT '',
    parent_thread_id  TEXT NOT NULL DEFAULT '',
    forked_from_run   TEXT NOT NULL DEFAULT '',
    role              TEXT NOT NULL DEFAULT 'primary',
    target            TEXT NOT NULL DEFAULT '',
    title             TEXT NOT NULL DEFAULT '',
    title_is_placeholder INTEGER NOT NULL DEFAULT 0,
    status            TEXT NOT NULL DEFAULT 'idle',
    work_state        TEXT NOT NULL DEFAULT 'idle',
    runtime_mode      TEXT NOT NULL DEFAULT 'auto',
    interaction_mode  TEXT NOT NULL DEFAULT 'default',
    provider_id       TEXT NOT NULL DEFAULT '',
    model_id          TEXT NOT NULL DEFAULT '',
    workspace_path    TEXT NOT NULL DEFAULT '',
    branch_name       TEXT NOT NULL DEFAULT '',
    worktree_path     TEXT NOT NULL DEFAULT '',
    group_id          TEXT NOT NULL DEFAULT '',
    tags_json         TEXT NOT NULL DEFAULT '[]',
    tool_overrides_json TEXT NOT NULL DEFAULT '{}',
    pr_url            TEXT NOT NULL DEFAULT '',
    pr_state          TEXT NOT NULL DEFAULT '',
    issue_url         TEXT NOT NULL DEFAULT '',
    auto_settle       INTEGER NOT NULL DEFAULT 1,
    settled           INTEGER NOT NULL DEFAULT 0,
    settled_at_ms     INTEGER NOT NULL DEFAULT 0,
    archived          INTEGER NOT NULL DEFAULT 0,
    archived_at_ms    INTEGER NOT NULL DEFAULT 0,
    pinned            INTEGER NOT NULL DEFAULT 0,
    pin_order         INTEGER NOT NULL DEFAULT 0,
    active_order      INTEGER NOT NULL DEFAULT 0,
    snoozed_until_ms  INTEGER NOT NULL DEFAULT 0,
    snoozed_at_ms     INTEGER NOT NULL DEFAULT 0,
    unread            INTEGER NOT NULL DEFAULT 0,
    last_visited_ms   INTEGER NOT NULL DEFAULT 0,
    last_run_completed_ms INTEGER NOT NULL DEFAULT 0,
    last_seq          INTEGER NOT NULL DEFAULT 0,
    guest_share_id    TEXT NOT NULL DEFAULT '',
    metadata_json     TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id) WHERE parent_thread_id != '';
CREATE INDEX IF NOT EXISTS idx_threads_worktree ON threads(worktree_path) WHERE worktree_path != '';
CREATE INDEX IF NOT EXISTS idx_threads_shell ON threads(archived, settled, pinned, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS turns (
    turn_id           TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    run_id            TEXT NOT NULL DEFAULT '',
    ordinal           INTEGER NOT NULL,
    role              TEXT NOT NULL DEFAULT 'user',
    dispatch_mode     TEXT NOT NULL DEFAULT 'send',
    status            TEXT NOT NULL DEFAULT 'queued',
    prompt_text       TEXT NOT NULL DEFAULT '',
    output_text       TEXT NOT NULL DEFAULT '',
    queue_order       INTEGER NOT NULL DEFAULT 0,
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL,
    completed_at_ms   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_turns_thread_ord ON turns(thread_id, ordinal ASC);
CREATE INDEX IF NOT EXISTS idx_turns_status ON turns(thread_id, status, queue_order ASC);

CREATE TABLE IF NOT EXISTS turn_items (
    item_id           TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    turn_id           TEXT NOT NULL,
    ordinal           INTEGER NOT NULL,
    item_kind         TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'completed',
    heading           TEXT NOT NULL DEFAULT '',
    body_text         TEXT NOT NULL DEFAULT '',
    payload_json      TEXT NOT NULL DEFAULT '{}',
    is_attachment_placeholder INTEGER NOT NULL DEFAULT 0,
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_items_turn ON turn_items(turn_id, ordinal ASC);
CREATE INDEX IF NOT EXISTS idx_turn_items_thread ON turn_items(thread_id, created_at_ms ASC);

CREATE TABLE IF NOT EXISTS thread_events (
    event_id          TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    seq               INTEGER NOT NULL,
    event_type        TEXT NOT NULL,
    command_id        TEXT NOT NULL DEFAULT '',
    payload_json      TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL,
    UNIQUE (thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread_seq ON thread_events(thread_id, seq ASC);

CREATE TABLE IF NOT EXISTS thread_checkpoints (
    checkpoint_id     TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    run_id            TEXT NOT NULL DEFAULT '',
    turn_id           TEXT NOT NULL DEFAULT '',
    label             TEXT NOT NULL DEFAULT '',
    git_ref           TEXT NOT NULL DEFAULT '',
    seq_at_capture    INTEGER NOT NULL,
    safety_status     TEXT NOT NULL DEFAULT 'safe',
    rolled_back       INTEGER NOT NULL DEFAULT 0,
    snapshot_json     TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_thread ON thread_checkpoints(thread_id, seq_at_capture DESC);

CREATE TABLE IF NOT EXISTS thread_handoffs (
    handoff_id        TEXT PRIMARY KEY,
    source_thread_id  TEXT NOT NULL,
    target_thread_id  TEXT NOT NULL DEFAULT '',
    target_provider   TEXT NOT NULL DEFAULT '',
    target_workspace  TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'pending',
    summary_text      TEXT NOT NULL DEFAULT '',
    payload_json      TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handoffs_source ON thread_handoffs(source_thread_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS side_chats (
    side_chat_id      TEXT PRIMARY KEY,
    parent_thread_id  TEXT NOT NULL,
    child_thread_id   TEXT NOT NULL UNIQUE,
    trigger_kind      TEXT NOT NULL DEFAULT 'btw',
    status            TEXT NOT NULL DEFAULT 'open',
    merged_summary    TEXT NOT NULL DEFAULT '',
    created_at_ms     INTEGER NOT NULL,
    merged_at_ms      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_side_chats_parent ON side_chats(parent_thread_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS agent_feedback (
    feedback_id       TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    request_id        TEXT NOT NULL,
    decision          TEXT NOT NULL,
    comment           TEXT NOT NULL DEFAULT '',
    payload_json      TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_feedback_thread ON agent_feedback(thread_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS agent_sessions (
    session_id        TEXT PRIMARY KEY,
    provider_id       TEXT NOT NULL,
    external_id       TEXT NOT NULL,
    thread_id         TEXT NOT NULL DEFAULT '',
    workspace_path    TEXT NOT NULL DEFAULT '',
    title             TEXT NOT NULL DEFAULT '',
    imported          INTEGER NOT NULL DEFAULT 0,
    metadata_json     TEXT NOT NULL DEFAULT '{}',
    discovered_at_ms  INTEGER NOT NULL,
    imported_at_ms    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_provider ON agent_sessions(provider_id, discovered_at_ms DESC);

CREATE TABLE IF NOT EXISTS delegated_tasks (
    task_id           TEXT PRIMARY KEY,
    parent_thread_id  TEXT NOT NULL,
    child_thread_id   TEXT NOT NULL,
    role              TEXT NOT NULL DEFAULT 'worker',
    target            TEXT NOT NULL DEFAULT '',
    prompt            TEXT NOT NULL DEFAULT '',
    wake_policy       TEXT NOT NULL DEFAULT 'on_complete',
    runtime_mode      TEXT NOT NULL DEFAULT 'auto',
    interaction_mode  TEXT NOT NULL DEFAULT 'default',
    status            TEXT NOT NULL DEFAULT 'requested',
    completion_ack    INTEGER NOT NULL DEFAULT 0,
    result_summary    TEXT NOT NULL DEFAULT '',
    is_remote         INTEGER NOT NULL DEFAULT 0,
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegated_parent ON delegated_tasks(parent_thread_id, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_delegated_child ON delegated_tasks(child_thread_id);

CREATE TABLE IF NOT EXISTS attachments_claims (
    claim_id          TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    blob_id           TEXT NOT NULL DEFAULT '',
    filename          TEXT NOT NULL,
    mime_type         TEXT NOT NULL,
    size_bytes        INTEGER NOT NULL DEFAULT 0,
    upload_token      TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'pending',
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_thread ON attachments_claims(thread_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS orch_goal_pursuits (
    goal_id           TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    objective         TEXT NOT NULL,
    criteria_json     TEXT NOT NULL DEFAULT '[]',
    iteration         INTEGER NOT NULL DEFAULT 0,
    max_iterations    INTEGER NOT NULL DEFAULT 10,
    status            TEXT NOT NULL DEFAULT 'active',
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_goal_pursuits_thread ON orch_goal_pursuits(thread_id, updated_at_ms DESC);
"#;

/// Idempotently initializes all 12 normalized orchestration tables on `store`.
pub async fn init_schema(store: &Store) -> Result<(), StoreError> {
    store
        .write(|conn| {
            conn.execute_batch(ORCHESTRATION_SCHEMA_SQL)?;
            Ok(())
        })
        .await
}
