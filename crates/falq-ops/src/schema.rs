//! Idempotent SQLite schema bootstrap for `falq-ops` tables inside `falq.db`.

use std::sync::Arc;

use falq_store::{Store, StoreError};

/// DDL statements for all `falq-ops` tables. Safe to execute repeatedly on startup.
pub const OPS_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS ops_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    settings_json TEXT NOT NULL,
    digest TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_managed_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    document_json TEXT NOT NULL,
    signature_b64 TEXT NOT NULL,
    public_key_b64 TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    installed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_keybindings (
    id TEXT PRIMARY KEY,
    rule_json TEXT NOT NULL,
    position INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_usage_events (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    project_id TEXT,
    thread_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    recorded_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_usage_recorded_at
    ON ops_usage_events (recorded_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_ops_usage_provider_model
    ON ops_usage_events (provider, model);

CREATE TABLE IF NOT EXISTS ops_usage_rates (
    model_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    input_per_1m REAL NOT NULL,
    output_per_1m REAL NOT NULL,
    cache_read_per_1m REAL NOT NULL,
    cache_write_per_1m REAL NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_client_errors (
    id TEXT PRIMARY KEY,
    message TEXT NOT NULL,
    stack TEXT,
    context_json TEXT,
    recorded_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_pairing_codes (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    label TEXT,
    purpose TEXT NOT NULL,
    mcp_access TEXT,
    scopes_json TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    consumed_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_guest_shares (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    label TEXT,
    created_by TEXT,
    status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ops_guest_shares_thread
    ON ops_guest_shares (thread_id, status);

CREATE TABLE IF NOT EXISTS ops_guest_messages (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    resolved_at_ms INTEGER,
    FOREIGN KEY (share_id) REFERENCES ops_guest_shares(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ops_guest_messages_share_status
    ON ops_guest_messages (share_id, status, created_at_ms);

CREATE TABLE IF NOT EXISTS ops_peer_links (
    id TEXT PRIMARY KEY,
    peer_name TEXT NOT NULL,
    endpoint_url TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    status TEXT NOT NULL,
    fence_epoch INTEGER NOT NULL DEFAULT 1,
    last_seen_ms INTEGER,
    metadata_json TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_peer_requests (
    id TEXT PRIMARY KEY,
    link_id TEXT NOT NULL,
    thread_id TEXT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    answer_json TEXT,
    created_at_ms INTEGER NOT NULL,
    answered_at_ms INTEGER,
    FOREIGN KEY (link_id) REFERENCES ops_peer_links(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ops_acp_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL DEFAULT '{}',
    auth_state TEXT NOT NULL DEFAULT 'signed_out',
    binary_path TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_acp_sessions (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    title TEXT,
    summary_json TEXT NOT NULL DEFAULT '{}',
    created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_acp_sessions_provider
    ON ops_acp_sessions (provider_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS ops_workspace_members (
    workspace_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    role TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, member_id)
);
"#;

/// Initializes all `falq-ops` tables inside the provided [`Store`].
pub async fn init_schema(store: &Arc<Store>) -> Result<(), StoreError> {
    store
        .write(|conn| {
            conn.execute_batch(OPS_SCHEMA_SQL)?;
            Ok(())
        })
        .await
}
