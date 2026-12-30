//! Isolated disposable `cache.db` store for HTTP ETag 304 caches, SQL `GROUP BY` host telemetry
//! buckets, and typed `rkyv` zero-copy PDF/document preview caches.

use std::sync::Mutex;

use bytes::Bytes;
use rkyv::{Archive, Deserialize, Serialize};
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

/// Zero-copy `rkyv` document/PDF preview cache payload.
#[derive(Clone, Debug, PartialEq, Eq, Archive, Serialize, Deserialize)]
pub struct DocPreviewEntry {
    pub mime_type: String,
    pub title: String,
    pub page_count: u32,
    pub rendered_html: String,
    pub plain_text_excerpt: String,
}

/// Single OS host resource telemetry sample (`server.getProcessResourceHistory`).
#[derive(Clone, Debug, PartialEq)]
pub struct HostTelemetrySample {
    pub sample_ts_ms: i64,
    pub cpu_percent: f64,
    pub rss_bytes: i64,
    pub heap_bytes: i64,
    pub disk_free_bytes: i64,
    pub pressure_level: String,
}

/// Time-bucketed SQL `GROUP BY` telemetry aggregate.
#[derive(Clone, Debug, PartialEq)]
pub struct HostTelemetryBucket {
    pub bucket_start_ms: i64,
    pub sample_count: i64,
    pub avg_cpu_percent: f64,
    pub max_cpu_percent: f64,
    pub avg_rss_bytes: i64,
    pub max_rss_bytes: i64,
    pub min_disk_free_bytes: i64,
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
        let mut stmt = guard.prepare_cached(
            "SELECT etag, content_type, body, stored_at_ms, expires_at_ms FROM http_etag_cache WHERE cache_key = ?1",
        )?;
        let row = stmt
            .query_row([key], |r| {
                let body: Vec<u8> = r.get(2)?;
                Ok(ETagEntry {
                    key: key.to_owned(),
                    etag: r.get(0)?,
                    content_type: r.get(1)?,
                    body: Bytes::from(body),
                    stored_at_ms: r.get(3)?,
                    expires_at_ms: r.get(4)?,
                })
            })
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
        let mut stmt = guard.prepare_cached(
            "INSERT INTO http_etag_cache (cache_key, etag, content_type, body, stored_at_ms, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(cache_key) DO UPDATE SET
               etag = excluded.etag,
               content_type = excluded.content_type,
               body = excluded.body,
               stored_at_ms = excluded.stored_at_ms,
               expires_at_ms = excluded.expires_at_ms",
        )?;
        stmt.execute(params![
            entry.key,
            entry.etag,
            entry.content_type,
            entry.body.as_ref(),
            entry.stored_at_ms,
            entry.expires_at_ms,
        ])?;
        Ok(())
    }

    /// Stores a typed [`DocPreviewEntry`] serialized with zero-copy `rkyv`.
    pub fn put_doc_preview_rkyv(
        &self,
        key: &str,
        mtime_ns: i64,
        size_bytes: i64,
        entry: &DocPreviewEntry,
    ) -> Result<(), StoreError> {
        let bytes = rkyv::to_bytes::<rkyv::rancor::Error>(entry)
            .map_err(|e| StoreError::Invalid(format!("rkyv serialize doc preview: {e}")))?;
        self.put_doc_preview(key, mtime_ns, size_bytes, bytes.as_slice())
    }

    /// Loads and bytecheck-validates a typed [`DocPreviewEntry`] from `cache.db`.
    pub fn get_doc_preview_rkyv(
        &self,
        key: &str,
        mtime_ns: i64,
        size_bytes: i64,
    ) -> Result<Option<DocPreviewEntry>, StoreError> {
        let Some(raw) = self.get_doc_preview(key, mtime_ns, size_bytes)? else {
            return Ok(None);
        };
        let entry = rkyv::from_bytes::<DocPreviewEntry, rkyv::rancor::Error>(&raw)
            .map_err(|e| StoreError::Invalid(format!("rkyv deserialize doc preview: {e}")))?;
        Ok(Some(entry))
    }

    pub fn get_doc_preview(
        &self,
        key: &str,
        mtime_ns: i64,
        size_bytes: i64,
    ) -> Result<Option<Bytes>, StoreError> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let mut stmt = guard.prepare_cached(
            "SELECT payload FROM doc_preview_cache WHERE cache_key = ?1 AND mtime_ns = ?2 AND size_bytes = ?3",
        )?;
        let row: Option<Vec<u8>> = stmt
            .query_row(params![key, mtime_ns, size_bytes], |r| r.get(0))
            .optional()?;
        Ok(row.map(Bytes::from))
    }

    pub fn put_doc_preview(
        &self,
        key: &str,
        mtime_ns: i64,
        size_bytes: i64,
        payload: &[u8],
    ) -> Result<(), StoreError> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let mut stmt = guard.prepare_cached(
            "INSERT INTO doc_preview_cache (cache_key, mtime_ns, size_bytes, payload, stored_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(cache_key) DO UPDATE SET
               mtime_ns = excluded.mtime_ns,
               size_bytes = excluded.size_bytes,
               payload = excluded.payload,
               stored_at_ms = excluded.stored_at_ms",
        )?;
        stmt.execute(params![key, mtime_ns, size_bytes, payload, now_ms()])?;
        Ok(())
    }

    /// Appends a host resource telemetry sample into `cache.db`.
    pub fn record_host_telemetry(&self, sample: &HostTelemetrySample) -> Result<(), StoreError> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let mut stmt = guard.prepare_cached(
            "INSERT OR REPLACE INTO host_telemetry_samples
             (sample_ts_ms, cpu_percent, rss_bytes, heap_bytes, disk_free_bytes, pressure_level)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        stmt.execute(params![
            sample.sample_ts_ms,
            sample.cpu_percent,
            sample.rss_bytes,
            sample.heap_bytes,
            sample.disk_free_bytes,
            sample.pressure_level,
        ])?;
        Ok(())
    }

    /// Queries SQL `GROUP BY` time-bucketed telemetry aggregates for `[since_ms, until_ms]`.
    pub fn query_host_telemetry_buckets(
        &self,
        since_ms: i64,
        until_ms: i64,
        bucket_ms: i64,
    ) -> Result<Vec<HostTelemetryBucket>, StoreError> {
        let step = bucket_ms.max(1_000);
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let mut stmt = guard.prepare_cached(
            "SELECT
                (sample_ts_ms / ?1) * ?1 AS bucket_start_ms,
                COUNT(*) AS sample_count,
                AVG(cpu_percent) AS avg_cpu,
                MAX(cpu_percent) AS max_cpu,
                CAST(AVG(rss_bytes) AS INTEGER) AS avg_rss,
                MAX(rss_bytes) AS max_rss,
                MIN(disk_free_bytes) AS min_disk
             FROM host_telemetry_samples
             WHERE sample_ts_ms >= ?2 AND sample_ts_ms <= ?3
             GROUP BY bucket_start_ms
             ORDER BY bucket_start_ms ASC",
        )?;
        let rows = stmt
            .query_map(params![step, since_ms, until_ms], |r| {
                Ok(HostTelemetryBucket {
                    bucket_start_ms: r.get(0)?,
                    sample_count: r.get(1)?,
                    avg_cpu_percent: r.get(2)?,
                    max_cpu_percent: r.get(3)?,
                    avg_rss_bytes: r.get(4)?,
                    max_rss_bytes: r.get(5)?,
                    min_disk_free_bytes: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Prunes expired ETag entries and old host telemetry samples.
    pub fn prune_expired(&self, telemetry_retention_ms: i64) -> Result<usize, StoreError> {
        let now = now_ms();
        let cutoff = now.saturating_sub(telemetry_retention_ms);
        let guard = self
            .conn
            .lock()
            .map_err(|_| StoreError::Invalid("cache mutex poisoned".to_owned()))?;
        let n1 = guard.execute(
            "DELETE FROM http_etag_cache WHERE expires_at_ms > 0 AND expires_at_ms < ?1",
            [now],
        )?;
        let n2 = guard.execute(
            "DELETE FROM host_telemetry_samples WHERE sample_ts_ms < ?1",
            [cutoff],
        )?;
        Ok(n1 + n2)
    }
}
