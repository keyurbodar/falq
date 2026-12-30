-- Isolated disposable cache.db (WAL + synchronous=OFF)
-- Stores HTTP ETag 304 caches, host telemetry time-series, and rkyv PDF/doc preview caches.

CREATE TABLE IF NOT EXISTS http_etag_cache (
    cache_key     TEXT PRIMARY KEY,
    etag          TEXT NOT NULL DEFAULT '',
    content_type  TEXT NOT NULL DEFAULT '',
    body          BLOB NOT NULL,
    stored_at_ms  INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_http_etag_exp ON http_etag_cache(expires_at_ms ASC);

CREATE TABLE IF NOT EXISTS host_telemetry_samples (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    sampled_at_ms   INTEGER NOT NULL,
    cpu_pct         REAL NOT NULL DEFAULT 0,
    mem_used_bytes  INTEGER NOT NULL DEFAULT 0,
    mem_total_bytes INTEGER NOT NULL DEFAULT 0,
    disk_free_bytes INTEGER NOT NULL DEFAULT 0,
    payload_json    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_host_telemetry_ts ON host_telemetry_samples(sampled_at_ms DESC);

CREATE TABLE IF NOT EXISTS doc_preview_cache (
    cache_key     TEXT PRIMARY KEY,
    mtime_ns      INTEGER NOT NULL,
    size_bytes    INTEGER NOT NULL,
    payload       BLOB NOT NULL,
    stored_at_ms  INTEGER NOT NULL
);
