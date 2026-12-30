//! Layer 1 Storage Engine:
//! - `falq.db`: native C `rusqlite` (bundled + FTS5 + WAL + `PRAGMA auto_vacuum = INCREMENTAL`)
//!   with 1 dedicated single-writer thread (Group Commit + per-op `SAVEPOINT`) and 4 WAL readers
//! - `cache.db`: isolated disposable SQLite WAL (`synchronous = OFF`) for ETag 304, telemetry, & `rkyv` doc caches
//! - `moka::future::Cache`: lock-free W-TinyLFU hot cache with stampede-free `try_get_with`
//! - `BlobStore`: content-addressed SHA-256 2-level sharded blobs jailed in `cap_std::fs::Dir` with transparent `zstd`
//! - `Vault`: AES-256-GCM + HKDF-SHA256 with `ArcSwap` live `SecretScrubber`

pub mod blobs;
pub mod cache;
pub mod vault;

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use moka::future::Cache;
use rusqlite::{Connection, OpenFlags};
use thiserror::Error;
use tokio::sync::{mpsc, oneshot};

pub use blobs::{BlobMeta, BlobStore};
pub use cache::{CacheStore, ETagEntry};
pub use vault::Vault;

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

type WriteOp = Box<dyn FnOnce(&mut Connection) -> Result<(), StoreError> + Send + 'static>;

struct WriteRequest {
    op: WriteOp,
    reply: oneshot::Sender<Result<(), StoreError>>,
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
    writer_tx: mpsc::Sender<WriteRequest>,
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
            .field("readers", &self.readers.len())
            .finish()
    }
}

impl Store {
    /// Opens `falq.db`, `cache.db`, `BlobStore`, `Vault`, and `moka` hot cache.
    pub fn open(opts: StoreOptions) -> Result<Arc<Self>, StoreError> {
        let read_conns = if opts.read_conns == 0 { 4 } else { opts.read_conns };

        let (writer_conn, reader_conns, cache_conn) = if let Some(ref dir) = opts.data_dir {
            std::fs::create_dir_all(dir)?;
            let main_path = dir.join("falq.db");
            let cache_path = dir.join("cache.db");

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

        // Dedicated single-writer OS thread with Group Commit + per-op SAVEPOINT isolation.
        let (writer_tx, mut writer_rx) = mpsc::channel::<WriteRequest>(1024);
        std::thread::Builder::new()
            .name("falq-sqlite-writer".to_owned())
            .spawn(move || {
                let mut conn = writer_conn;
                let mut batch = Vec::with_capacity(32);
                while let Some(first) = writer_rx.blocking_recv() {
                    batch.push(first);
                    while batch.len() < 32 {
                        match writer_rx.try_recv() {
                            Ok(req) => batch.push(req),
                            Err(_) => break,
                        }
                    }

                    if batch.len() == 1 {
                        if let Some(req) = batch.pop() {
                            let res = run_single_tx(&mut conn, req.op);
                            let _ = req.reply.send(res);
                        }
                        continue;
                    }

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
                                let res = (req.op)(&mut conn);
                                if res.is_ok() {
                                    let _ = conn.execute_batch(&format!("RELEASE SAVEPOINT {sp}"));
                                } else {
                                    let _ = conn.execute_batch(&format!(
                                        "ROLLBACK TO SAVEPOINT {sp}; RELEASE SAVEPOINT {sp}"
                                    ));
                                }
                                replies.push((req.reply, res));
                            }
                            let commit_res = conn.execute_batch("COMMIT");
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
                        }
                    }
                }
            })?;

        let hot_cache = Cache::builder().max_capacity(8_192).build();
        let cache = Arc::new(CacheStore::new(cache_conn));
        let blobs = Arc::new(BlobStore::new(opts.data_dir.as_deref())?);
        let vault = Arc::new(Vault::new(opts.data_dir.as_deref(), opts.vault_master_key)?);

        let store = Arc::new(Self {
            data_dir: opts.data_dir,
            writer_tx,
            readers: Arc::new(reader_conns),
            reader_idx: std::sync::atomic::AtomicUsize::new(0),
            hot_cache,
            cache,
            blobs,
            vault,
        });

        Ok(store)
    }

    /// Executes a write closure inside the Group-Commit SQLite writer thread.
    pub async fn write<T, F>(&self, f: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, StoreError> + Send + 'static,
    {
        let (val_tx, val_rx) = oneshot::channel();
        let (done_tx, done_rx) = oneshot::channel();
        let op: WriteOp = Box::new(move |conn| match f(conn) {
            Ok(v) => {
                let _ = val_tx.send(v);
                Ok(())
            }
            Err(e) => Err(e),
        });
        self.writer_tx
            .send(WriteRequest { op, reply: done_tx })
            .await
            .map_err(|_| StoreError::WriterClosed)?;
        done_rx.await.map_err(|_| StoreError::WriterClosed)??;
        val_rx.await.map_err(|_| StoreError::WriterClosed)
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
            conn.execute(
                "INSERT OR IGNORE INTO blobs (id, mime_type, filename, size_bytes, stored_bytes, encoding, thread_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![
                    m_clone.id,
                    m_clone.mime_type,
                    m_clone.filename,
                    m_clone.size_bytes,
                    m_clone.stored_bytes,
                    m_clone.encoding,
                    m_clone.thread_id,
                    m_clone.created_at_ms,
                ],
            )?;
            Ok(())
        })
        .await?;
        let id = meta.id.clone();
        self.read(move |conn| {
            let row = conn.query_row(
                "SELECT id, mime_type, filename, size_bytes, stored_bytes, encoding, thread_id, created_at_ms FROM blobs WHERE id = ?1",
                [&id],
                |r| {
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
                },
            )?;
            Ok(row)
        })
        .await
    }

    /// Reads blob metadata + decoded raw bytes.
    pub async fn get_blob(&self, id: &str) -> Result<(BlobMeta, Bytes), StoreError> {
        let id_owned = id.to_owned();
        let meta = self
            .read(move |conn| {
                conn.query_row(
                    "SELECT id, mime_type, filename, size_bytes, stored_bytes, encoding, thread_id, created_at_ms FROM blobs WHERE id = ?1",
                    [&id_owned],
                    |r| {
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
                    },
                )
                .map_err(|e| {
                    if matches!(e, rusqlite::Error::QueryReturnedNoRows) {
                        StoreError::NotFound(format!("blob {id_owned}"))
                    } else {
                        StoreError::Sqlite(e)
                    }
                })
            })
            .await?;
        let data = self.blobs.read_content(&meta.id, &meta.encoding)?;
        Ok((meta, data))
    }

    /// Encrypts and persists a Vault secret and refreshes the live `SecretScrubber`.
    pub async fn set_secret(&self, key: &str, plaintext: &str) -> Result<(), StoreError> {
        let (ct, nonce) = self.vault.encrypt(key, plaintext)?;
        let key_owned = key.to_owned();
        let ts = now_ms();
        self.write(move |conn| {
            conn.execute(
                "INSERT INTO vault_secrets (secret_key, ciphertext, nonce, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(secret_key) DO UPDATE SET
                   ciphertext = excluded.ciphertext,
                   nonce = excluded.nonce,
                   updated_at_ms = excluded.updated_at_ms",
                rusqlite::params![key_owned, ct, nonce, ts],
            )?;
            Ok(())
        })
        .await?;
        self.vault.track_plaintext(key, plaintext);
        Ok(())
    }

    /// Decrypts a Vault secret by key.
    pub async fn get_secret(&self, key: &str) -> Result<String, StoreError> {
        let key_owned = key.to_owned();
        let (ct, nonce): (Vec<u8>, Vec<u8>) = self
            .read(move |conn| {
                conn.query_row(
                    "SELECT ciphertext, nonce FROM vault_secrets WHERE secret_key = ?1",
                    [&key_owned],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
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

fn run_single_tx(conn: &mut Connection, op: WriteOp) -> Result<(), StoreError> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match op(conn) {
        Ok(()) => {
            conn.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

fn open_main_writer(path: &Path) -> Result<Connection, StoreError> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;
         PRAGMA mmap_size = 134217728;
         PRAGMA auto_vacuum = INCREMENTAL;",
    )?;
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
    }
}
