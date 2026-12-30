//! Isolated disposable `cache.db` store for HTTP ETag 304 caches, host telemetry samples,
//! and `rkyv` zero-copy PDF/document preview caches.

use std::sync::Mutex;

use bytes::Bytes;
use rusqlite::{Connection, OptionalExtension, params};

use crate::{StoreError, now_ms};

/// Cached HTTP ETag entry for conditional 304 requests.
#[derive(Clone, Debug)]
pub struct ETagEntry {
    pub key: String,
    pub etag: String,
    pub content_type: String,
    pub body: Bytes,
    pub stored_at_ms: i64,
    pub expires_at_ms: i64,
}

/// Disposable SQLite WAL cache store (`synchronous = OFF`).
pub struct CacheStore {
    conn: Mutex<Connection>,
}

impl std::fmt::Debug for CacheStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CacheStore").finish()
    }
}

impl CacheStore {
    pub(crate) fn new(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
        }
    }

    pub fn get_etag(&self, key: &str) -> Result<Option<ETagEntry>, StoreError> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let row = guard
            .query_row(
                "SELECT etag, content_type, body, stored_at_ms, expires_at_ms FROM http_etag_cache WHERE cache_key = ?1",
                [key],
                |r| {
                    let body: Vec<u8> = r.get(2)?;
                    Ok(ETagEntry {
                        key: key.to_owned(),
                        etag: r.get(0)?,
                        content_type: r.get(1)?,
                        body: Bytes::from(body),
                        stored_at_ms: r.get(3)?,
                        expires_at_ms: r.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn put_etag(&self, mut entry: ETagEntry) -> Result<(), StoreError> {
        let now = now_ms();
        if entry.stored_at_ms == 0 {
            entry.stored_at_ms = now;
        }
        if entry.expires_at_ms == 0 {
            entry.expires_at_ms = now + 24 * 60 * 60 * 1000;
        }
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        guard.execute(
            "INSERT INTO http_etag_cache (cache_key, etag, content_type, body, stored_at_ms, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(cache_key) DO UPDATE SET
               etag = excluded.etag,
               content_type = excluded.content_type,
               body = excluded.body,
               stored_at_ms = excluded.stored_at_ms,
               expires_at_ms = excluded.expires_at_ms",
            params![
                entry.key,
                entry.etag,
                entry.content_type,
                entry.body.as_ref(),
                entry.stored_at_ms,
                entry.expires_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn get_doc_preview(&self, key: &str, mtime_ns: i64, size_bytes: i64) -> Result<Option<Bytes>, StoreError> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let row: Option<Vec<u8>> = guard
            .query_row(
                "SELECT payload FROM doc_preview_cache WHERE cache_key = ?1 AND mtime_ns = ?2 AND size_bytes = ?3",
                params![key, mtime_ns, size_bytes],
                |r| r.get(0),
            )
            .optional()?;
        Ok(row.map(Bytes::from))
    }

    pub fn put_doc_preview(&self, key: &str, mtime_ns: i64, size_bytes: i64, payload: &[u8]) -> Result<(), StoreError> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        guard.execute(
            "INSERT INTO doc_preview_cache (cache_key, mtime_ns, size_bytes, payload, stored_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(cache_key) DO UPDATE SET
               mtime_ns = excluded.mtime_ns,
               size_bytes = excluded.size_bytes,
               payload = excluded.payload,
               stored_at_ms = excluded.stored_at_ms",
            params![key, mtime_ns, size_bytes, payload, now_ms()],
        )?;
        Ok(())
    }
}
