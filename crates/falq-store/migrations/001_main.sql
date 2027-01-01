-- Falq Rust 2024 Normalized SQLite Schema (falq.db)
-- Zero legacy falq_meta JSON dump. WAL + PRAGMA auto_vacuum = INCREMENTAL.

CREATE TABLE IF NOT EXISTS durable_runs (
    run_id            TEXT PRIMARY KEY,
    kind              TEXT NOT NULL,
    object_key        TEXT NOT NULL,
    workflow_name     TEXT NOT NULL DEFAULT '',
    workflow_version  TEXT NOT NULL DEFAULT '',
    idempotency_key   TEXT NOT NULL DEFAULT '',
    parent_run_id     TEXT NOT NULL DEFAULT '',
    parent_step       TEXT NOT NULL DEFAULT '',
    detached          INTEGER NOT NULL DEFAULT 0,
    status            TEXT NOT NULL DEFAULT 'running',
    title             TEXT NOT NULL DEFAULT '',
    detail            TEXT NOT NULL DEFAULT '',
    payload_json      TEXT NOT NULL DEFAULT '{}',
    result_json       TEXT NOT NULL DEFAULT '',
    pauses            INTEGER NOT NULL DEFAULT 0,
    retired           INTEGER NOT NULL DEFAULT 0,
    resumes_at_ms     INTEGER NOT NULL DEFAULT 0,
    tags_json         TEXT NOT NULL DEFAULT '[]',
    subject_json      TEXT NOT NULL DEFAULT '',
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL,
    ended_at_ms       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_durable_runs_object ON durable_runs(object_key, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_durable_runs_idem ON durable_runs(workflow_name, workflow_version, idempotency_key) WHERE idempotency_key != '';
CREATE INDEX IF NOT EXISTS idx_durable_runs_parent ON durable_runs(parent_run_id) WHERE parent_run_id != '';
CREATE INDEX IF NOT EXISTS idx_durable_runs_status ON durable_runs(kind, status, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS durable_steps (
    run_id            TEXT NOT NULL,
    step_name         TEXT NOT NULL,
    step_seq          INTEGER NOT NULL DEFAULT 0,
    kind              TEXT NOT NULL DEFAULT 'step',
    replay_policy     TEXT NOT NULL DEFAULT 'idempotent',
    status            TEXT NOT NULL DEFAULT 'running',
    attempts          INTEGER NOT NULL DEFAULT 1,
    max_attempts      INTEGER NOT NULL DEFAULT 3,
    detail            TEXT NOT NULL DEFAULT '',
    thread_id         TEXT NOT NULL DEFAULT '',
    environment_id    TEXT NOT NULL DEFAULT '',
    output_json       TEXT NOT NULL DEFAULT '',
    said              TEXT NOT NULL DEFAULT '',
    error_text        TEXT NOT NULL DEFAULT '',
    started_at_ms     INTEGER NOT NULL,
    ended_at_ms       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, step_name)
);
CREATE INDEX IF NOT EXISTS idx_durable_steps_run_seq ON durable_steps(run_id, step_seq ASC);

CREATE TABLE IF NOT EXISTS durable_awakeables (
    awakeable_id      TEXT PRIMARY KEY,
    run_id            TEXT NOT NULL,
    name              TEXT NOT NULL,
    kind              TEXT NOT NULL DEFAULT 'wait',
    token             TEXT NOT NULL UNIQUE,
    thread_id         TEXT NOT NULL DEFAULT '',
    environment_id    TEXT NOT NULL DEFAULT '',
    request_json      TEXT NOT NULL DEFAULT '{}',
    status            TEXT NOT NULL DEFAULT 'pending',
    result_json       TEXT NOT NULL DEFAULT '',
    error_text        TEXT NOT NULL DEFAULT '',
    created_at_ms     INTEGER NOT NULL,
    resolved_at_ms    INTEGER NOT NULL DEFAULT 0,
    UNIQUE (run_id, name)
);
CREATE INDEX IF NOT EXISTS idx_durable_awakeables_pending ON durable_awakeables(status, created_at_ms ASC);

CREATE TABLE IF NOT EXISTS durable_early_signals (
    signal_key        TEXT PRIMARY KEY,
    payload_json      TEXT NOT NULL,
    created_at_ms     INTEGER NOT NULL,
    expires_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_durable_early_signals_exp ON durable_early_signals(expires_at_ms ASC);

CREATE TABLE IF NOT EXISTS durable_timers (
    run_id            TEXT NOT NULL,
    timer_name        TEXT NOT NULL,
    wake_at_ms        INTEGER NOT NULL,
    payload_json      TEXT NOT NULL DEFAULT '{}',
    fired             INTEGER NOT NULL DEFAULT 0,
    created_at_ms     INTEGER NOT NULL,
    PRIMARY KEY (run_id, timer_name)
);
CREATE INDEX IF NOT EXISTS idx_durable_timers_due ON durable_timers(fired, wake_at_ms ASC);

CREATE TABLE IF NOT EXISTS durable_pools (
    pool_name         TEXT PRIMARY KEY,
    max_concurrency   INTEGER NOT NULL DEFAULT 1,
    active_count      INTEGER NOT NULL DEFAULT 0,
    updated_at_ms     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_pool_waiters (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    pool_name         TEXT NOT NULL,
    run_id            TEXT NOT NULL,
    step_name         TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'waiting',
    enqueued_at_ms    INTEGER NOT NULL,
    UNIQUE (pool_name, run_id, step_name)
);
CREATE INDEX IF NOT EXISTS idx_durable_pool_waiters_fifo ON durable_pool_waiters(pool_name, status, id ASC);

CREATE TABLE IF NOT EXISTS durable_compensations (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id            TEXT NOT NULL,
    seq               INTEGER NOT NULL,
    step_name         TEXT NOT NULL,
    handler_name      TEXT NOT NULL,
    payload_json      TEXT NOT NULL DEFAULT '{}',
    status            TEXT NOT NULL DEFAULT 'pending',
    error_text        TEXT NOT NULL DEFAULT '',
    created_at_ms     INTEGER NOT NULL,
    executed_at_ms    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_durable_comp_lifo ON durable_compensations(run_id, seq DESC);

CREATE TABLE IF NOT EXISTS blobs (
    id                TEXT PRIMARY KEY,
    mime_type         TEXT NOT NULL,
    filename          TEXT NOT NULL DEFAULT '',
    size_bytes        INTEGER NOT NULL,
    stored_bytes      INTEGER NOT NULL,
    encoding          TEXT NOT NULL DEFAULT 'raw',
    thread_id         TEXT NOT NULL DEFAULT '',
    created_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blobs_thread ON blobs(thread_id) WHERE thread_id != '';

CREATE TABLE IF NOT EXISTS vault_secrets (
    secret_key        TEXT PRIMARY KEY,
    ciphertext        BLOB NOT NULL,
    nonce             BLOB NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS session_events_fts USING fts5(
    thread_id UNINDEXED,
    event_id UNINDEXED,
    heading,
    body,
    tokenize='porter unicode61'
);

-- Transactional Effect Outbox (T3 EffectOutbox.ts parity — co-committed with domain state)
CREATE TABLE IF NOT EXISTS durable_outbox (
    outbox_id         TEXT PRIMARY KEY,
    topic             TEXT NOT NULL,
    dedupe_key        TEXT NOT NULL DEFAULT '',
    payload_json      TEXT NOT NULL DEFAULT '{}',
    status            TEXT NOT NULL DEFAULT 'pending', -- pending | processing | completed | dead_letter
    attempts          INTEGER NOT NULL DEFAULT 0,
    max_attempts      INTEGER NOT NULL DEFAULT 5,
    available_at_ms   INTEGER NOT NULL,
    last_error        TEXT NOT NULL DEFAULT '',
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_durable_outbox_due ON durable_outbox(status, available_at_ms ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_outbox_dedupe ON durable_outbox(topic, dedupe_key) WHERE dedupe_key != '';

-- Idempotent Command Receipts (T3 CommandReceiptStore.ts parity — deduplicates client retries)
CREATE TABLE IF NOT EXISTS durable_command_receipts (
    command_id        TEXT PRIMARY KEY,
    command_type      TEXT NOT NULL,
    aggregate_id      TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'accepted',
    result_json       TEXT NOT NULL DEFAULT '{}',
    created_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_command_receipts_agg ON durable_command_receipts(aggregate_id, created_at_ms DESC);

-- Persistent Machine Identity (environment_id, local_session_id, host_label)
CREATE TABLE IF NOT EXISTS server_identity (
    key               TEXT PRIMARY KEY,
    value             TEXT NOT NULL
);
