//! Normalized SQLite schema for `falq-ext` (marketplaces, installs, choices,
//! project overrides, reactive plugin tables, and indexed docs).

use std::time::{SystemTime, UNIX_EPOCH};

use falq_store::Store;
use falq_types::DomainError;

/// SQL DDL for all `falq-ext` persistence tables.
pub const EXT_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS ext_marketplaces (
    name           TEXT PRIMARY KEY,
    source_uri     TEXT NOT NULL,
    pinned_ref     TEXT,
    added_at_ms    INTEGER NOT NULL,
    updated_at_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ext_installs (
    plugin_id       TEXT PRIMARY KEY,
    source_kind     TEXT NOT NULL,
    source_uri      TEXT NOT NULL,
    pinned_version  TEXT,
    install_path    TEXT NOT NULL,
    enabled         INTEGER NOT NULL,
    default_state   TEXT NOT NULL,
    manifest_json   TEXT NOT NULL,
    installed_at_ms INTEGER NOT NULL,
    updated_at_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ext_choices (
    scope_key          TEXT NOT NULL,
    contract_id        TEXT NOT NULL,
    provider_plugin_id TEXT NOT NULL,
    updated_at_ms      INTEGER NOT NULL,
    PRIMARY KEY (scope_key, contract_id)
);

CREATE TABLE IF NOT EXISTS ext_project_overrides (
    project_id    TEXT NOT NULL,
    plugin_id     TEXT NOT NULL,
    enabled       INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, plugin_id)
);

CREATE TABLE IF NOT EXISTS ext_reactive_rows (
    plugin_id     TEXT NOT NULL,
    table_name    TEXT NOT NULL,
    row_id        TEXT NOT NULL,
    sort_order    INTEGER NOT NULL,
    data_json     TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, table_name, row_id)
);
CREATE INDEX IF NOT EXISTS idx_ext_reactive_rows_order
    ON ext_reactive_rows(plugin_id, table_name, sort_order ASC, row_id ASC);

CREATE TABLE IF NOT EXISTS ext_docs_index (
    plugin_id     TEXT NOT NULL,
    doc_path      TEXT NOT NULL,
    content       TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, doc_path)
);
"#;

/// Initializes all `falq-ext` tables inside the given [`Store`].
///
/// Idempotent (`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`).
pub async fn init_schema(store: &Store) -> Result<(), DomainError> {
    store
        .write(|conn| {
            conn.execute_batch(EXT_SCHEMA_SQL)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Internal(format!("ext schema init failed: {e}")))
}

/// Returns current UNIX epoch timestamp in milliseconds.
#[must_use]
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
