//! SQLite corruption detection, quarantine, bidirectional `ASC`/`DESC` row salvage, and WAL caps.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};

use crate::{MAIN_SCHEMA_SQL, StoreError, now_ms};

/// Hard 64 MiB SQLite WAL journal cap (`PRAGMA journal_size_limit`).
pub const WAL_SIZE_CAP_BYTES: i64 = 64 * 1024 * 1024;

/// Default page batch for interruptible `PRAGMA incremental_vacuum`.
pub const DEFAULT_INCREMENTAL_VACUUM_PAGES: u32 = 256;

/// Outcome of opening and verifying `falq.db`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecoveryReport {
    /// Database passed `PRAGMA quick_check(1)` without issues.
    Healthy,
    /// Corrupt database was quarantined and surviving rows were salvaged into a fresh DB.
    Recovered {
        quarantine_path: PathBuf,
        salvaged_rows: usize,
    },
}

/// Core tables eligible for bidirectional (`ASC` + `DESC` by `rowid`) salvage when a page corrupts.
const SALVAGE_TABLES: &[(&str, &[&str])] = &[
    ("server_identity", &["key", "value"]),
    (
        "ops_settings",
        &["key", "value_json", "updated_at_ms"],
    ),
    (
        "vault_secrets",
        &["secret_key", "ciphertext", "nonce", "updated_at_ms"],
    ),
];

/// Runs `PRAGMA quick_check(1)` on `path`. If corruption is detected, quarantines the corrupt
/// files (`falq.db.corrupt.<ts>`) and salvages readable rows bidirectionally into a fresh DB.
pub fn verify_or_recover_db(path: &Path) -> Result<RecoveryReport, StoreError> {
    if !path.exists() {
        return Ok(RecoveryReport::Healthy);
    }

    let is_healthy = match Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(conn) => conn
            .query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))
            .map(|s| s.eq_ignore_ascii_case("ok"))
            .unwrap_or(false),
        Err(_) => false,
    };

    if is_healthy {
        return Ok(RecoveryReport::Healthy);
    }

    let ts = now_ms();
    let quarantine_path = path.with_extension(format!("db.corrupt.{ts}"));
    std::fs::rename(path, &quarantine_path)?;
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", path.display()));
        if sidecar.exists() {
            let sidecar_dst = PathBuf::from(format!("{}{suffix}", quarantine_path.display()));
            let _ = std::fs::rename(&sidecar, &sidecar_dst);
        }
    }

    let fresh = Connection::open(path)?;
    fresh.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA auto_vacuum = INCREMENTAL;",
    )?;
    fresh.execute_batch(MAIN_SCHEMA_SQL)?;

    let mut salvaged_rows = 0usize;
    if let Ok(corrupt) = Connection::open_with_flags(
        &quarantine_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        for &(table, cols) in SALVAGE_TABLES {
            salvaged_rows += salvage_table_bidirectional(&corrupt, &fresh, table, cols);
        }
    }

    tracing::warn!(
        quarantine = %quarantine_path.display(),
        salvaged_rows,
        "quarantined corrupt falq.db and rebuilt fresh database"
    );

    Ok(RecoveryReport::Recovered {
        quarantine_path,
        salvaged_rows,
    })
}

/// Reads a potentially half-corrupted table both `ORDER BY rowid ASC` and `ORDER BY rowid DESC`
/// so rows on either side of a corrupt B-tree page are recovered via `INSERT OR IGNORE`.
fn salvage_table_bidirectional(
    src: &Connection,
    dst: &Connection,
    table: &str,
    cols: &[&str],
) -> usize {
    let col_list = cols.join(", ");
    let placeholders = (1..=cols.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    let insert_sql = format!("INSERT OR IGNORE INTO {table} ({col_list}) VALUES ({placeholders})");
    let Ok(mut insert_stmt) = dst.prepare(&insert_sql) else {
        return 0;
    };

    let mut total = 0usize;
    for dir in ["ASC", "DESC"] {
        let select_sql = format!("SELECT {col_list} FROM {table} ORDER BY rowid {dir}");
        let Ok(mut select_stmt) = src.prepare(&select_sql) else {
            continue;
        };
        let Ok(mut rows) = select_stmt.query([]) else {
            continue;
        };
        while let Ok(Some(row)) = rows.next() {
            let mut values = Vec::with_capacity(cols.len());
            let mut ok = true;
            for idx in 0..cols.len() {
                match row.get::<_, rusqlite::types::Value>(idx) {
                    Ok(v) => values.push(v),
                    Err(_) => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok && let Ok(changed) = insert_stmt.execute(rusqlite::params_from_iter(values)) {
                total += changed;
            }
        }
    }
    total
}

/// Runs interruptible `PRAGMA incremental_vacuum` in bounded page chunks (default 256 pages/step).
pub fn run_interruptible_vacuum(
    conn: &Connection,
    pages_per_step: u32,
    max_steps: u32,
) -> Result<u64, StoreError> {
    let chunk = pages_per_step.max(1);
    let mut reclaimed = 0u64;
    for _ in 0..max_steps.max(1) {
        let before = conn
            .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))?
            .max(0) as u64;
        if before == 0 {
            break;
        }
        conn.execute_batch(&format!("PRAGMA incremental_vacuum({chunk});"))?;
        let after = conn
            .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))?
            .max(0) as u64;
        let freed = before.saturating_sub(after);
        reclaimed = reclaimed.saturating_add(freed);
        if freed == 0 {
            break;
        }
    }
    Ok(reclaimed)
}
