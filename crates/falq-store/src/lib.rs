//! Layer 1 Storage Engine:
//! - `falq.db`: native C `rusqlite` (bundled + FTS5 + WAL + `PRAGMA auto_vacuum = INCREMENTAL`)
//!   with 1 dedicated single-writer thread (Group Commit + per-op `SAVEPOINT`) and 4 WAL readers
//! - `cache.db`: isolated disposable SQLite WAL (`synchronous = OFF`) for ETag 304, telemetry, & `rkyv` doc caches
//! - `moka::future::Cache`: lock-free W-TinyLFU hot cache with stampede-free `try_get_with`
//! - `BlobStore`: content-addressed SHA-256 2-level sharded blobs jailed in `cap_std::fs::Dir` with transparent `zstd`
//! - `Vault`: AES-256-GCM + HKDF-SHA256 with `ArcSwap` live `SecretScrubber`

pub mod blobs;
pub mod cache;
pub mod onepassword;
pub mod reactive;
pub mod recovery;
pub mod vault;

use std::collections::BTreeSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use moka::future::Cache;
use rusqlite::{Connection, OpenFlags};
use thiserror::Error;
use tokio::sync::{broadcast, mpsc, oneshot};

pub use blobs::{BlobMeta, BlobStore};
pub use cache::{CacheStore, DocPreviewEntry, ETagEntry, HostTelemetryBucket, HostTelemetrySample};
pub use onepassword::{
    DEFAULT_OP_TIMEOUT, OpSecretRef, parse_op_uri, resolve_op_secret, resolve_op_secret_cached,
    resolve_op_secret_with_timeout,
};
pub use reactive::{DirtyScope, ScopeKey, WriteTx};
pub use recovery::{
    DEFAULT_INCREMENTAL_VACUUM_PAGES, RecoveryReport, WAL_SIZE_CAP_BYTES,
    run_interruptible_vacuum, verify_or_recover_db,
};
pub use vault::Vault;

/// T3 Code `DatabaseStorage.ts` compaction recommendation threshold (1 GiB).
pub const DATABASE_COMPACTION_RECOMMENDED_BYTES: u64 = 1024 * 1024 * 1024;

/// Snapshot of `falq.db` disk & freelist metrics (`server.getDatabaseStorage`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DatabaseStorageStats {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
    pub db_bytes: u64,
    pub wal_bytes: u64,
    pub reclaimable_bytes: u64,
    pub compaction_recommended: bool,
}

/// Outcome of a blob garbage collection pass (`Store::gc_blobs`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BlobGcReport {
    pub stale_temp_files_removed: usize,
    pub unreferenced_blobs_removed: usize,
    pub bytes_freed: u64,
}

const MAIN_SCHEMA_SQL: &str = include_str!("../migrations/001_main.sql");
const CACHE_SCHEMA_SQL: &str = include_str!("../migrations/002_cache.sql");

/// Typed storage errors.
#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("writer channel closed")]
    WriterClosed,
    #[error("crypto error: {0}")]
    Crypto(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid argument: {0}")]
    Invalid(String),
}

type WriteOp =
    Box<dyn FnOnce(&mut Connection, &mut BTreeSet<ScopeKey>) -> Result<(), StoreError> + Send + 'static>;

struct WriteRequest {
    op: WriteOp,
    reply: oneshot::Sender<Result<(), StoreError>>,
}

enum WriterCmd {
    Tx(WriteRequest),
    Maintenance(oneshot::Sender<Result<(i64, i64, i64), StoreError>>),
}

/// Configuration for opening a [`Store`].
#[derive(Clone, Debug, Default)]
pub struct StoreOptions {
    /// Empty or `None` opens a shared in-memory store for fast isolated tests.
    pub data_dir: Option<PathBuf>,
    /// Number of WAL reader connections (defaults to 4).
    pub read_conns: usize,
    /// Optional 32-byte Vault master key (auto-generated & persisted in `data_dir` if `None`).
    pub vault_master_key: Option<[u8; 32]>,
}

/// Primary Ring-1 storage handle shared across the Falq workspace.
pub struct Store {
    data_dir: Option<PathBuf>,
    environment_id: String,
    local_session_id: String,
    local_subject: String,
    writer_tx: mpsc::Sender<WriterCmd>,
    commit_tx: broadcast::Sender<DirtyScope>,
    readers: Arc<Vec<Mutex<Connection>>>,
    reader_idx: std::sync::atomic::AtomicUsize,
    pub hot_cache: Cache<String, Bytes>,
    pub cache: Arc<CacheStore>,
    pub blobs: Arc<BlobStore>,
    pub vault: Arc<Vault>,
}

impl fmt::Debug for Store {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Store")
            .field("data_dir", &self.data_dir)
            .field("environment_id", &self.environment_id)
            .field("readers", &self.readers.len())
            .finish()
    }
}

fn load_or_create_identity(conn: &Connection, key: &str, prefix: &str) -> Result<String, StoreError> {
    if let Ok(existing) = conn.query_row(
        "SELECT value FROM server_identity WHERE key = ?1",
        rusqlite::params![key],
        |row| row.get::<_, String>(0),
    ) && !existing.trim().is_empty()
    {
        return Ok(existing);
    }
    let bytes: [u8; 6] = rand::random();
    let generated = format!("{prefix}_{}", hex::encode(bytes));
    conn.execute(
        "INSERT OR REPLACE INTO server_identity (key, value) VALUES (?1, ?2)",
        rusqlite::params![key, generated],
    )?;
    Ok(generated)
}

impl Store {
    /// Opens `falq.db`, `cache.db`, `BlobStore`, `Vault`, and `moka` hot cache.
    pub fn open(opts: StoreOptions) -> Result<Arc<Self>, StoreError> {
        let read_conns = if opts.read_conns == 0 { 4 } else { opts.read_conns };

        let (writer_conn, reader_conns, cache_conn) = if let Some(ref dir) = opts.data_dir {
            std::fs::create_dir_all(dir)?;
            let main_path = dir.join("falq.db");
            let cache_path = dir.join("cache.db");

            let _ = verify_or_recover_db(&main_path)?;
            let w = open_main_writer(&main_path)?;
            let mut rs = Vec::with_capacity(read_conns);
            for _ in 0..read_conns {
                rs.push(Mutex::new(open_main_reader(&main_path)?));
            }
            let c = open_cache_db(&cache_path)?;
            (w, rs, c)
        } else {
            static NEXT_MEM_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
            let seq = NEXT_MEM_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let mem_id = format!("falq_mem_{}_{seq}", std::process::id());
            let uri = format!("file:{mem_id}_main?mode=memory&cache=shared");
            let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            let w = Connection::open_with_flags(&uri, flags)?;
            w.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
            w.execute_batch(MAIN_SCHEMA_SQL)?;

            let r = Connection::open_with_flags(&uri, flags)?;
            r.execute_batch("PRAGMA busy_timeout = 5000;")?;
            let c = Connection::open_in_memory()?;
            c.execute_batch(CACHE_SCHEMA_SQL)?;
            (w, vec![Mutex::new(r)], c)
        };

        let environment_id = load_or_create_identity(&writer_conn, "environment_id", "env")?;
        let local_session_id = load_or_create_identity(&writer_conn, "local_session_id", "sess")?;
        let local_subject = std::env::var("USER")
            .or_else(|_| std::env::var("LOGNAME"))
            .unwrap_or_else(|_| "owner".to_owned());

        // Dedicated single-writer OS thread with Group Commit + per-op SAVEPOINT isolation
        // and STRICTLY POST-COMMIT DirtyScope emission (never inside SQLite commit_hook).
        let (writer_tx, mut writer_rx) = mpsc::channel::<WriterCmd>(1024);
        let (commit_tx, _) = broadcast::channel::<DirtyScope>(1024);
        let commit_tx_writer = commit_tx.clone();
        std::thread::Builder::new()
            .name("falq-sqlite-writer".to_owned())
            .spawn(move || {
                let mut conn = writer_conn;
                let dirty_tables: Arc<Mutex<BTreeSet<String>>> = Arc::new(Mutex::new(BTreeSet::new()));
                let dt_update = Arc::clone(&dirty_tables);
                let _ = conn.update_hook(Some(move |_action, _db: &str, table: &str, _rowid: i64| {
                    if let Ok(mut guard) = dt_update.lock() {
                        guard.insert(table.to_owned());
                    }
                }));
                let dt_rollback = Arc::clone(&dirty_tables);
                let _ = conn.rollback_hook(Some(move || {
                    if let Ok(mut guard) = dt_rollback.lock() {
                        guard.clear();
                    }
                }));

                let mut batch = Vec::with_capacity(32);
                while let Some(first) = writer_rx.blocking_recv() {
                    match first {
                        WriterCmd::Maintenance(reply) => {
                            let res = run_maintenance(&conn);
                            let _ = reply.send(res);
                            continue;
                        }
                        WriterCmd::Tx(req) => batch.push(req),
                    }
                    let mut pending_maint = None;
                    while batch.len() < 32 {
                        match writer_rx.try_recv() {
                            Ok(WriterCmd::Tx(req)) => batch.push(req),
                            Ok(WriterCmd::Maintenance(reply)) => {
                                pending_maint = Some(reply);
                                break;
                            }
                            Err(_) => break,
                        }
                    }

                    if let Ok(mut guard) = dirty_tables.lock() {
                        guard.clear();
                    }
                    let mut batch_scopes = BTreeSet::new();

                    if batch.len() == 1 {
                        if let Some(req) = batch.pop() {
                            let res = run_single_tx(&mut conn, req.op, &mut batch_scopes);
                            let committed = res.is_ok();
                            let _ = req.reply.send(res);
                            if committed {
                                emit_post_commit(&commit_tx_writer, &dirty_tables, batch_scopes);
                            }
                        }
                    } else {
                        // Group Commit: one BEGIN IMMEDIATE ... COMMIT with SAVEPOINT per op so
                        // one failing operation never rolls back sibling writes in the batch.
                        match conn.execute_batch("BEGIN IMMEDIATE") {
                            Err(e) => {
                                let msg = e.to_string();
                                for req in batch.drain(..) {
                                    let _ = req.reply.send(Err(StoreError::Invalid(msg.clone())));
                                }
                            }
                            Ok(()) => {
                                let mut replies = Vec::with_capacity(batch.len());
                                for (idx, req) in batch.drain(..).enumerate() {
                                    let sp = format!("sp_{idx}");
                                    let _ = conn.execute_batch(&format!("SAVEPOINT {sp}"));
                                    let mut op_scopes = BTreeSet::new();
                                    let res = (req.op)(&mut conn, &mut op_scopes);
                                    if res.is_ok() {
                                        let _ = conn.execute_batch(&format!("RELEASE SAVEPOINT {sp}"));
                                        batch_scopes.extend(op_scopes);
                                    } else {
                                        let _ = conn.execute_batch(&format!(
                                            "ROLLBACK TO SAVEPOINT {sp}; RELEASE SAVEPOINT {sp}"
                                        ));
                                    }
                                    replies.push((req.reply, res));
                                }
                                let commit_res = conn.execute_batch("COMMIT");
                                let committed = commit_res.is_ok();
                                for (reply, op_res) in replies {
                                    match (&commit_res, op_res) {
                                        (Ok(()), r) => {
                                            let _ = reply.send(r);
                                        }
                                        (Err(ce), _) => {
                                            let _ = reply.send(Err(StoreError::Invalid(ce.to_string())));
                                        }
                                    }
                                }
                                if committed {
                                    emit_post_commit(&commit_tx_writer, &dirty_tables, batch_scopes);
                                }
                            }
                        }
                    }
                    if let Some(reply) = pending_maint {
                        let _ = reply.send(run_maintenance(&conn));
                    }
                }
            })?;

        let hot_cache = Cache::builder().max_capacity(8_192).build();
        let cache = Arc::new(CacheStore::new(cache_conn));
        let blobs = Arc::new(BlobStore::new(opts.data_dir.as_deref())?);
        let vault = Arc::new(Vault::new(opts.data_dir.as_deref(), opts.vault_master_key)?);

        // Hydrate live SIMD SecretScrubber from any persisted vault_secrets rows on startup.
        if let Some(first_reader) = reader_conns.first()
            && let Ok(guard) = first_reader.lock()
        {
            let _ = vault.hydrate_from_conn(&guard);
        }

        let store = Arc::new(Self {
            data_dir: opts.data_dir,
            environment_id,
            local_session_id,
            local_subject,
            writer_tx,
            commit_tx,
            readers: Arc::new(reader_conns),
            reader_idx: std::sync::atomic::AtomicUsize::new(0),
            hot_cache,
            cache,
            blobs,
            vault,
        });

        Ok(store)
    }

    /// Persistent machine `EnvironmentId` stored in SQLite `server_identity`.
    #[must_use]
    pub fn environment_id(&self) -> &str {
        &self.environment_id
    }

    /// Persistent local browser session ID stored in SQLite `server_identity`.
    #[must_use]
    pub fn local_session_id(&self) -> &str {
        &self.local_session_id
    }

    /// Local OS user subject for loopback sessions.
    #[must_use]
    pub fn local_subject(&self) -> &str {
        &self.local_subject
    }

    /// Subscribes to post-commit [`DirtyScope`] notifications (emitted strictly after `COMMIT`).
    #[must_use]
    pub fn subscribe_commits(&self) -> broadcast::Receiver<DirtyScope> {
        self.commit_tx.subscribe()
    }

    /// Executes a write transaction with explicit [`ScopeKey`] tagging via [`WriteTx`].
    pub async fn write_tx<T, F>(&self, f: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&mut WriteTx<'_>) -> Result<T, StoreError> + Send + 'static,
    {
        let (val_tx, val_rx) = oneshot::channel();
        let (done_tx, done_rx) = oneshot::channel();
        let op: WriteOp = Box::new(move |conn, scopes| {
            let mut tx = WriteTx::new(conn, scopes);
            match f(&mut tx) {
                Ok(v) => {
                    let _ = val_tx.send(v);
                    Ok(())
                }
                Err(e) => Err(e),
            }
        });
        self.writer_tx
            .send(WriterCmd::Tx(WriteRequest { op, reply: done_tx }))
            .await
            .map_err(|_| StoreError::WriterClosed)?;
        done_rx.await.map_err(|_| StoreError::WriterClosed)??;
        val_rx.await.map_err(|_| StoreError::WriterClosed)
    }

    /// Executes a write closure inside the Group-Commit SQLite writer thread.
    pub async fn write<T, F>(&self, f: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, StoreError> + Send + 'static,
    {
        self.write_tx(move |tx| f(tx.conn())).await
    }

    /// Executes a read-only query against one of the WAL reader connections on `spawn_blocking`.
    pub async fn read<T, F>(&self, f: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, StoreError> + Send + 'static,
    {
        let readers = Arc::clone(&self.readers);
        let idx = self
            .reader_idx
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            % readers.len();
        tokio::task::spawn_blocking(move || {
            let guard = readers[idx]
                .lock()
                .map_err(|_| StoreError::Invalid("reader mutex poisoned".to_owned()))?;
            f(&guard)
        })
        .await
        .map_err(|e| StoreError::Invalid(format!("read task panicked: {e}")))?
    }

    /// Runs `PRAGMA incremental_vacuum(pages)` to reclaim freelist pages without locking readers.
    pub async fn reclaim_incremental(&self, pages: u32) -> Result<(), StoreError> {
        let p = pages.max(1);
        self.write(move |conn| {
            conn.execute_batch(&format!("PRAGMA incremental_vacuum({p});"))?;
            Ok(())
        })
        .await
    }

    /// Idle SQLite WAL maintenance (`DatabaseMaintenance.ts` parity):
    /// runs non-blocking `PRAGMA wal_checkpoint(PASSIVE)` and `PRAGMA optimize` outside any tx.
    pub async fn run_idle_maintenance(&self) -> Result<(i64, i64, i64), StoreError> {
        let (tx, rx) = oneshot::channel();
        self.writer_tx
            .send(WriterCmd::Maintenance(tx))
            .await
            .map_err(|_| StoreError::WriterClosed)?;
        rx.await.map_err(|_| StoreError::WriterClosed)?
    }

    /// Adaptive time-bounded `PRAGMA incremental_vacuum` (4ms budget matching T3 `DatabaseStorage.ts`).
    pub async fn reclaim_incremental_budgeted(&self, budget_ms: u64) -> Result<u32, StoreError> {
        let budget = std::time::Duration::from_millis(budget_ms.max(1));
        self.write(move |conn| {
            let start = std::time::Instant::now();
            let mut batch_pages = 8u32;
            let mut total_reclaimed = 0u32;
            while start.elapsed() < budget {
                let freelist_before = conn
                    .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))?
                    .max(0) as u64;
                if freelist_before == 0 {
                    break;
                }
                conn.execute_batch(&format!("PRAGMA incremental_vacuum({batch_pages});"))?;
                let freelist_after = conn
                    .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))?
                    .max(0) as u64;
                let freed = freelist_before.saturating_sub(freelist_after) as u32;
                total_reclaimed = total_reclaimed.saturating_add(freed);
                if freed == 0 {
                    break;
                }
                batch_pages = (batch_pages * 2).min(64);
            }
            Ok(total_reclaimed)
        })
        .await
    }

    /// Returns live `falq.db` page, freelist, and WAL size statistics.
    pub async fn database_storage_stats(&self) -> Result<DatabaseStorageStats, StoreError> {
        let wal_bytes = self
            .data_dir
            .as_ref()
            .and_then(|d| std::fs::metadata(d.join("falq.db-wal")).ok())
            .map(|m| m.len())
            .unwrap_or(0);
        self.read(move |conn| {
            let page_size = conn
                .query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))?
                .max(0) as u64;
            let page_count = conn
                .query_row("PRAGMA page_count", [], |r| r.get::<_, i64>(0))?
                .max(0) as u64;
            let freelist_count = conn
                .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))?
                .max(0) as u64;
            let db_bytes = page_size.saturating_mul(page_count);
            let reclaimable_bytes = page_size.saturating_mul(freelist_count);
            let compaction_recommended = db_bytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES
                || reclaimable_bytes >= (DATABASE_COMPACTION_RECOMMENDED_BYTES / 4);
            Ok(DatabaseStorageStats {
                page_size,
                page_count,
                freelist_count,
                db_bytes,
                wal_bytes,
                reclaimable_bytes,
                compaction_recommended,
            })
        })
        .await
    }

    /// Garbage-collects stale `.tmp`/`.part` files and unreferenced/expired blobs.
    pub async fn gc_blobs(
        &self,
        referenced_ids: &std::collections::HashSet<String>,
        stale_tmp_age: std::time::Duration,
        pending_ttl_ms: i64,
    ) -> Result<BlobGcReport, StoreError> {
        let stale_temp_files_removed = self.blobs.gc_stale_temp_files(stale_tmp_age)?;
        let cutoff_ms = now_ms().saturating_sub(pending_ttl_ms);
        let candidates: Vec<(String, String, i64, i64)> = self
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, thread_id, stored_bytes, created_at_ms FROM blobs",
                )?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await?;

        let mut to_delete: Vec<(String, u64)> = Vec::new();
        for (id, thread_id, stored_bytes, created_at_ms) in candidates {
            if referenced_ids.contains(&id) {
                continue;
            }
            let is_expired_pending =
                thread_id.starts_with("pending-") && created_at_ms <= cutoff_ms;
            let is_unreferenced = thread_id.is_empty() || is_expired_pending;
            if is_unreferenced {
                to_delete.push((id, stored_bytes.max(0) as u64));
            }
        }

        let mut report = BlobGcReport {
            stale_temp_files_removed,
            unreferenced_blobs_removed: 0,
            bytes_freed: 0,
        };
        if to_delete.is_empty() {
            return Ok(report);
        }

        let ids_only: Vec<String> = to_delete.iter().map(|(id, _)| id.clone()).collect();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM blobs WHERE id = ?1")?;
            for id in &ids_only {
                stmt.execute([id])?;
            }
            Ok(())
        })
        .await?;

        for (id, bytes) in to_delete {
            let _ = self.blobs.delete_content(&id);
            self.hot_cache.invalidate(&format!("blob:{id}")).await;
            report.unreferenced_blobs_removed += 1;
            report.bytes_freed = report.bytes_freed.saturating_add(bytes);
        }
        Ok(report)
    }

    /// Stores a content-addressed blob (disk via `cap-std` + metadata row in `blobs`).
    pub async fn put_blob(
        &self,
        mime_type: String,
        filename: String,
        thread_id: String,
        data: &[u8],
    ) -> Result<BlobMeta, StoreError> {
        let meta = self.blobs.write_content(&mime_type, &filename, &thread_id, data)?;
        let m_clone = meta.clone();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT OR IGNORE INTO blobs (id, mime_type, filename, size_bytes, stored_bytes, encoding, thread_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            stmt.execute(rusqlite::params![
                m_clone.id,
                m_clone.mime_type,
                m_clone.filename,
                m_clone.size_bytes,
                m_clone.stored_bytes,
                m_clone.encoding,
                m_clone.thread_id,
                m_clone.created_at_ms,
            ])?;
            Ok(())
        })
        .await?;
        if data.len() <= 256 * 1024 {
            self.hot_cache
                .insert(format!("blob:{}", meta.id), Bytes::copy_from_slice(data))
                .await;
        }
        let id = meta.id.clone();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, mime_type, filename, size_bytes, stored_bytes, encoding, thread_id, created_at_ms FROM blobs WHERE id = ?1",
            )?;
            let row = stmt.query_row([&id], |r| {
                Ok(BlobMeta {
                    id: r.get(0)?,
                    mime_type: r.get(1)?,
                    filename: r.get(2)?,
                    size_bytes: r.get(3)?,
                    stored_bytes: r.get(4)?,
                    encoding: r.get(5)?,
                    thread_id: r.get(6)?,
                    created_at_ms: r.get(7)?,
                })
            })?;
            Ok(row)
        })
        .await
    }

    /// Reads blob metadata + decoded raw bytes (backed by stampede-free `moka` `hot_cache`).
    pub async fn get_blob(&self, id: &str) -> Result<(BlobMeta, Bytes), StoreError> {
        let id_owned = id.to_owned();
        let meta = self
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, mime_type, filename, size_bytes, stored_bytes, encoding, thread_id, created_at_ms FROM blobs WHERE id = ?1",
                )?;
                stmt.query_row([&id_owned], |r| {
                    Ok(BlobMeta {
                        id: r.get(0)?,
                        mime_type: r.get(1)?,
                        filename: r.get(2)?,
                        size_bytes: r.get(3)?,
                        stored_bytes: r.get(4)?,
                        encoding: r.get(5)?,
                        thread_id: r.get(6)?,
                        created_at_ms: r.get(7)?,
                    })
                })
                .map_err(|e| {
                    if matches!(e, rusqlite::Error::QueryReturnedNoRows) {
                        StoreError::NotFound(format!("blob {id_owned}"))
                    } else {
                        StoreError::Sqlite(e)
                    }
                })
            })
            .await?;

        if meta.size_bytes <= 256 * 1024 {
            let cache_key = format!("blob:{}", meta.id);
            let blobs = Arc::clone(&self.blobs);
            let bid = meta.id.clone();
            let enc = meta.encoding.clone();
            let data = self
                .hot_cache
                .try_get_with(cache_key, async move {
                    tokio::task::spawn_blocking(move || blobs.read_content(&bid, &enc))
                        .await
                        .map_err(|e| StoreError::Invalid(format!("blob read panicked: {e}")))?
                })
                .await
                .map_err(|e| StoreError::Invalid(e.to_string()))?;
            return Ok((meta, data));
        }

        let data = self.blobs.read_content(&meta.id, &meta.encoding)?;
        Ok((meta, data))
    }

    /// Encrypts and persists a Vault secret and refreshes the live SIMD `SecretScrubber`.
    pub async fn set_secret(&self, key: &str, plaintext: &str) -> Result<(), StoreError> {
        let (ct, nonce) = self.vault.encrypt(key, plaintext)?;
        let key_owned = key.to_owned();
        let ts = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO vault_secrets (secret_key, ciphertext, nonce, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(secret_key) DO UPDATE SET
                   ciphertext = excluded.ciphertext,
                   nonce = excluded.nonce,
                   updated_at_ms = excluded.updated_at_ms",
            )?;
            stmt.execute(rusqlite::params![key_owned, ct, nonce, ts])?;
            Ok(())
        })
        .await?;
        self.vault.track_plaintext(key, plaintext);
        Ok(())
    }

    /// Removes a Vault secret from SQLite and the live `SecretScrubber`.
    pub async fn delete_secret(&self, key: &str) -> Result<bool, StoreError> {
        let key_owned = key.to_owned();
        let removed = self
            .write(move |conn| {
                let mut stmt =
                    conn.prepare_cached("DELETE FROM vault_secrets WHERE secret_key = ?1")?;
                let n = stmt.execute([&key_owned])?;
                Ok(n > 0)
            })
            .await?;
        self.vault.untrack(key);
        Ok(removed)
    }

    /// Decrypts a Vault secret by key.
    pub async fn get_secret(&self, key: &str) -> Result<String, StoreError> {
        let key_owned = key.to_owned();
        let (ct, nonce): (Vec<u8>, Vec<u8>) = self
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT ciphertext, nonce FROM vault_secrets WHERE secret_key = ?1",
                )?;
                stmt.query_row([&key_owned], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(|e| {
                        if matches!(e, rusqlite::Error::QueryReturnedNoRows) {
                            StoreError::NotFound(format!("secret {key_owned}"))
                        } else {
                            StoreError::Sqlite(e)
                        }
                    })
            })
            .await?;
        self.vault.decrypt(key, &ct, &nonce)
    }
}

fn emit_post_commit(
    tx: &broadcast::Sender<DirtyScope>,
    dirty_tables: &Arc<Mutex<BTreeSet<String>>>,
    scopes: BTreeSet<ScopeKey>,
) {
    let tables = dirty_tables
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default();
    let scope = DirtyScope {
        tables,
        scopes,
        committed_at_ms: now_ms(),
    };
    if !scope.is_empty() {
        let _ = tx.send(scope);
    }
}

fn run_maintenance(conn: &Connection) -> Result<(i64, i64, i64), StoreError> {
    let (busy, log_frames, checkpointed): (i64, i64, i64) =
        conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
    let _ = run_interruptible_vacuum(conn, DEFAULT_INCREMENTAL_VACUUM_PAGES, 2);
    conn.execute_batch("PRAGMA optimize;")?;
    Ok((busy, log_frames, checkpointed))
}

fn run_single_tx(
    conn: &mut Connection,
    op: WriteOp,
    scopes: &mut BTreeSet<ScopeKey>,
) -> Result<(), StoreError> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match op(conn, scopes) {
        Ok(()) => {
            conn.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            scopes.clear();
            Err(e)
        }
    }
}

fn open_main_writer(path: &Path) -> Result<Connection, StoreError> {
    let conn = Connection::open(path)?;
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout = 5000;
         PRAGMA journal_mode = WAL;
         PRAGMA journal_size_limit = {WAL_SIZE_CAP_BYTES};
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;
         PRAGMA mmap_size = 134217728;
         PRAGMA auto_vacuum = INCREMENTAL;"
    ))?;
    conn.execute_batch(MAIN_SCHEMA_SQL)?;
    Ok(conn)
}

fn open_main_reader(path: &Path) -> Result<Connection, StoreError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -8192;
         PRAGMA mmap_size = 134217728;",
    )?;
    Ok(conn)
}

fn open_cache_db(path: &Path) -> Result<Connection, StoreError> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 2000;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = OFF;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -4096;
         PRAGMA auto_vacuum = INCREMENTAL;",
    )?;
    conn.execute_batch(CACHE_SCHEMA_SQL)?;
    Ok(conn)
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn blobs_vault_cache_and_fts5_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(StoreOptions {
            data_dir: Some(dir.path().to_path_buf()),
            ..Default::default()
        })
        .unwrap();

        // 1. Compressible text blob -> zstd + SHA-256 dedupe.
        let text = "hello falq rust zstd compression test\n".repeat(100);
        let m1 = store
            .put_blob("text/plain".into(), "notes.txt".into(), "thr-1".into(), text.as_bytes())
            .await
            .unwrap();
        assert_eq!(m1.encoding, "zstd");
        assert!(m1.stored_bytes < m1.size_bytes);

        let m2 = store
            .put_blob("text/plain".into(), "copy.txt".into(), "thr-2".into(), text.as_bytes())
            .await
            .unwrap();
        assert_eq!(m1.id, m2.id);

        let (got_meta, got_bytes) = store.get_blob(&m1.id).await.unwrap();
        assert_eq!(got_meta.id, m1.id);
        assert_eq!(got_bytes.as_ref(), text.as_bytes());

        // 2. Binary PNG stays raw.
        let png = [0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A].repeat(64);
        let pm = store
            .put_blob("image/png".into(), "shot.png".into(), "thr-1".into(), &png)
            .await
            .unwrap();
        assert_eq!(pm.encoding, "raw");

        // 3. Vault AES-256-GCM + SecretScrubber.
        let secret = "sk-ant-super-secret-token-987654321";
        store.set_secret("anthropic.api_key", secret).await.unwrap();
        assert_eq!(store.get_secret("anthropic.api_key").await.unwrap(), secret);
        let scrubbed = store.vault.scrub(&format!("Authorization: Bearer {secret} ok"));
        assert!(!scrubbed.contains(secret));
        assert!(scrubbed.contains("[REDACTED]"));

        // 4. Isolated cache.db ETag 304 + DocPreview cache.
        store
            .cache
            .put_etag(ETagEntry {
                key: "gh:/repos/acme/app/pulls".into(),
                etag: "\"abc123\"".into(),
                content_type: "application/json".into(),
                body: Bytes::from_static(b"[{\"number\":1}]"),
                stored_at_ms: 0,
                expires_at_ms: 0,
            })
            .unwrap();
        let got_etag = store.cache.get_etag("gh:/repos/acme/app/pulls").unwrap().unwrap();
        assert_eq!(got_etag.etag, "\"abc123\"");

        // 5. FTS5 search works natively in bundled C SQLite!
        store
            .write(|conn| {
                conn.execute(
                    "INSERT INTO session_events_fts (thread_id, event_id, heading, body) VALUES (?1, ?2, ?3, ?4)",
                    ["thr-1", "ev-1", "Deploy", "Rust durability kernel with zero GC"],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let hits: i64 = store
            .read(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM session_events_fts WHERE session_events_fts MATCH 'durability'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(hits, 1);

        store.reclaim_incremental(16).await.unwrap();

        // 6. rkyv DocPreviewCache + SQL GROUP BY HostTelemetryBuckets.
        let doc = DocPreviewEntry {
            mime_type: "application/pdf".into(),
            title: "Design Spec".into(),
            page_count: 12,
            rendered_html: "<h1>Design Spec</h1>".into(),
            plain_text_excerpt: "Zero GC Rust".into(),
        };
        store
            .cache
            .put_doc_preview_rkyv("/docs/spec.pdf", 123456, 4096, &doc)
            .unwrap();
        let got_doc = store
            .cache
            .get_doc_preview_rkyv("/docs/spec.pdf", 123456, 4096)
            .unwrap()
            .unwrap();
        assert_eq!(got_doc, doc);

        for (ts, cpu, rss) in [(60_000, 10.0, 100), (65_000, 30.0, 200), (120_000, 50.0, 300)] {
            store
                .cache
                .record_host_telemetry(&HostTelemetrySample {
                    sample_ts_ms: ts,
                    cpu_percent: cpu,
                    rss_bytes: rss,
                    heap_bytes: rss / 2,
                    disk_free_bytes: 1_000_000,
                    pressure_level: "normal".into(),
                })
                .unwrap();
        }
        let buckets = store
            .cache
            .query_host_telemetry_buckets(0, 200_000, 60_000)
            .unwrap();
        assert_eq!(buckets.len(), 2);
        assert_eq!(buckets[0].sample_count, 2);
        assert!((buckets[0].avg_cpu_percent - 20.0).abs() < 0.01);

        // 7. DatabaseStorageStats + budgeted incremental vacuum.
        let stats = store.database_storage_stats().await.unwrap();
        assert!(stats.db_bytes > 0);
        assert!(!stats.compaction_recommended);
        let _ = store.reclaim_incremental_budgeted(4).await.unwrap();

        // 8. cap-std traversal rejection & Blob GC.
        assert!(store.get_blob("../../etc/passwd").await.is_err());
        let orphan = store
            .put_blob("text/plain".into(), "orphan.txt".into(), String::new(), b"orphan-data")
            .await
            .unwrap();
        let mut keep = std::collections::HashSet::new();
        keep.insert(m1.id.clone());
        let gc = store
            .gc_blobs(&keep, std::time::Duration::from_secs(0), 0)
            .await
            .unwrap();
        assert_eq!(gc.unreferenced_blobs_removed, 1);
        assert!(store.get_blob(&orphan.id).await.is_err());
        assert!(store.get_blob(&m1.id).await.is_ok());

        // 9. Reopen store from same data_dir -> Vault auto-hydrates persisted secrets into SIMD scrubber!
        drop(store);
        let reopened = Store::open(StoreOptions {
            data_dir: Some(dir.path().to_path_buf()),
            ..Default::default()
        })
        .unwrap();
        let rescrubbed = reopened.vault.scrub(&format!("leaked={secret}"));
        assert_eq!(rescrubbed, "leaked=[REDACTED]");
    }

    #[tokio::test]
    async fn post_commit_dirty_scope_is_immediately_visible_and_rollback_emits_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(StoreOptions {
            data_dir: Some(dir.path().to_path_buf()),
            ..Default::default()
        })
        .unwrap();

        let mut rx = store.subscribe_commits();

        // 1. Committed write_tx emits both update_hook table and explicit ScopeKey, and reader sees row immediately.
        store
            .write_tx(|tx| {
                tx.conn().execute(
                    "INSERT OR REPLACE INTO server_identity (key, value) VALUES (?1, ?2)",
                    rusqlite::params!["reactive_probe", "v1"],
                )?;
                tx.mark_scope(ScopeKey::Settings);
                Ok(())
            })
            .await
            .unwrap();

        let dirty = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(dirty.touches_table("server_identity"));
        assert!(dirty.touches_scope(&ScopeKey::Settings));

        let read_back: String = store
            .read(|conn| {
                Ok(conn.query_row(
                    "SELECT value FROM server_identity WHERE key = 'reactive_probe'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(read_back, "v1");

        // 2. Rolled-back transaction must NOT emit any DirtyScope.
        let err: Result<(), StoreError> = store
            .write_tx(|tx| {
                tx.conn().execute(
                    "INSERT OR REPLACE INTO server_identity (key, value) VALUES (?1, ?2)",
                    rusqlite::params!["reactive_probe", "rolled_back"],
                )?;
                tx.mark_scope(ScopeKey::Shell);
                Err(StoreError::Invalid("forced rollback".to_owned()))
            })
            .await;
        assert!(err.is_err());
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn corrupt_sqlite_db_is_quarantined_and_recovered() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("falq.db");
        std::fs::write(&db_path, b"not a valid sqlite3 header at all!").unwrap();

        let report = verify_or_recover_db(&db_path).unwrap();
        assert!(matches!(
            report,
            RecoveryReport::Recovered {
                ref quarantine_path,
                ..
            } if quarantine_path.exists()
        ));

        // Fresh DB opens cleanly and passes quick_check.
        assert_eq!(verify_or_recover_db(&db_path).unwrap(), RecoveryReport::Healthy);
    }
}
