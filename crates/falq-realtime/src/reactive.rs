//! Lock-free `RowCache`, `ProgressIo` (4 KiB ping-fragmenter + liveness tracker), and
//! bounded per-key FIFO `OrderedLanePool` for head-of-line-free WebSocket RPC execution.

use std::collections::HashMap;
use std::future::Future;
use std::hash::Hash;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use papaya::HashMap as LockFreeMap;
use tokio::sync::mpsc;

/// Chunk size (4 KiB) for fragmenting large payloads so heartbeats interleave on slow links.
pub const PING_FRAGMENT_BYTES: usize = 4 * 1024;

/// Default bounded queue depth per ordered FIFO lane (e.g. per `terminalId`).
pub const DEFAULT_LANE_CAPACITY: usize = 64;

/// O(1) lock-free dirty-row cache for mutable projections (e.g., `Shell` thread summaries).
pub struct RowCache<K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    rows: LockFreeMap<K, V>,
    generation: AtomicU64,
}

impl<K, V> std::fmt::Debug for RowCache<K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RowCache")
            .field("len", &self.rows.len())
            .field("generation", &self.generation.load(Ordering::Relaxed))
            .finish()
    }
}

impl<K, V> Default for RowCache<K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    fn default() -> Self {
        Self::new()
    }
}

impl<K, V> RowCache<K, V>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    #[must_use]
    pub fn new() -> Self {
        Self {
            rows: LockFreeMap::new(),
            generation: AtomicU64::new(0),
        }
    }

    /// Upserts a single dirty row in O(1) and bumps the cache generation.
    pub fn upsert(&self, key: K, value: V) -> u64 {
        let guard = self.rows.pin();
        guard.insert(key, value);
        self.generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Removes a deleted row in O(1) and bumps the cache generation.
    pub fn remove(&self, key: &K) -> bool {
        let guard = self.rows.pin();
        let removed = guard.remove(key).is_some();
        if removed {
            self.generation.fetch_add(1, Ordering::AcqRel);
        }
        removed
    }

    /// Fetches a single row by key in O(1).
    #[must_use]
    pub fn get(&self, key: &K) -> Option<V> {
        let guard = self.rows.pin();
        guard.get(key).cloned()
    }

    /// Returns a snapshot of all cached rows.
    #[must_use]
    pub fn snapshot(&self) -> Vec<V> {
        let guard = self.rows.pin();
        guard.values().cloned().collect()
    }

    /// Current monotonic generation counter.
    #[must_use]
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
}

/// Tracks I/O forward progress on a WebSocket connection so throttled slow links are not
/// falsely killed by idle ping timers, while genuinely dead sockets are evicted promptly.
#[derive(Debug)]
pub struct ProgressIo {
    last_progress: Instant,
    bytes_tx: u64,
    bytes_rx: u64,
}

impl Default for ProgressIo {
    fn default() -> Self {
        Self::new()
    }
}

impl ProgressIo {
    #[must_use]
    pub fn new() -> Self {
        Self {
            last_progress: Instant::now(),
            bytes_tx: 0,
            bytes_rx: 0,
        }
    }

    pub fn record_rx(&mut self, bytes: usize) {
        self.bytes_rx = self.bytes_rx.saturating_add(bytes as u64);
        self.last_progress = Instant::now();
    }

    pub fn record_tx(&mut self, bytes: usize) {
        self.bytes_tx = self.bytes_tx.saturating_add(bytes as u64);
        self.last_progress = Instant::now();
    }

    /// Returns `true` if no bytes have moved in either direction for at least `timeout`.
    #[must_use]
    pub fn is_stalled(&self, timeout: Duration) -> bool {
        self.last_progress.elapsed() >= timeout
    }

    /// Splits a large byte slice into `PING_FRAGMENT_BYTES` (4 KiB) chunks for ping-interleaved writes.
    #[must_use]
    pub fn fragment_4k(payload: &[u8]) -> Vec<&[u8]> {
        if payload.is_empty() {
            return Vec::new();
        }
        payload.chunks(PING_FRAGMENT_BYTES).collect()
    }

    #[must_use]
    pub fn totals(&self) -> (u64, u64) {
        (self.bytes_rx, self.bytes_tx)
    }
}

type LaneJob = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;

/// Bounded per-key FIFO execution lanes (e.g. keyed by `terminalId`).
///
/// Guarantees strict FIFO ordering for order-sensitive operations on the same key while
/// allowing unrelated keys and concurrent RPCs to execute with zero head-of-line blocking.
pub struct OrderedLanePool {
    capacity: usize,
    lanes: HashMap<String, mpsc::Sender<LaneJob>>,
}

impl std::fmt::Debug for OrderedLanePool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrderedLanePool")
            .field("capacity", &self.capacity)
            .field("active_lanes", &self.lanes.len())
            .finish()
    }
}

impl Default for OrderedLanePool {
    fn default() -> Self {
        Self::new(DEFAULT_LANE_CAPACITY)
    }
}

impl OrderedLanePool {
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            lanes: HashMap::new(),
        }
    }

    /// Enqueues an async job on the bounded FIFO lane for `key`.
    /// Returns `false` if the lane is full (backpressure).
    pub fn try_enqueue<F>(&mut self, key: &str, fut: F) -> bool
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let tx = self.lanes.entry(key.to_owned()).or_insert_with(|| {
            let (tx, mut rx) = mpsc::channel::<LaneJob>(self.capacity);
            tokio::spawn(async move {
                while let Some(job) = rx.recv().await {
                    job.await;
                }
            });
            tx
        });
        tx.try_send(Box::pin(fut)).is_ok()
    }

    /// Drops all lane senders so background lane workers exit cleanly once drained.
    pub fn clear(&mut self) {
        self.lanes.clear();
    }
}

/// Returns the ordered lane key for order-sensitive WS RPC methods (`terminal.write`, `terminal.resize`,
/// `terminal.clear`, `terminal.close`), or `None` for methods that can run concurrently.
#[must_use]
pub fn ordered_lane_key(method: &str, params: &serde_json::Value) -> Option<String> {
    match method {
        "terminal.write" | "terminal.resize" | "terminal.clear" | "terminal.close" => {
            let tid = params
                .get("terminalId")
                .or_else(|| params.get("id"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("default");
            Some(format!("term:{tid}"))
        }
        _ => None,
    }
}

/// Shared handle type for `RowCache`.
pub type SharedRowCache<K, V> = Arc<RowCache<K, V>>;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn row_cache_upsert_get_remove_and_generation() {
        let cache = RowCache::<String, String>::new();
        assert_eq!(cache.generation(), 0);
        assert_eq!(cache.upsert("t1".into(), "running".into()), 1);
        assert_eq!(cache.get(&"t1".into()).as_deref(), Some("running"));
        assert!(cache.remove(&"t1".into()));
        assert_eq!(cache.get(&"t1".into()), None);
        assert_eq!(cache.generation(), 2);
    }

    #[test]
    fn progress_io_fragments_large_payload_into_4k_chunks() {
        let payload = vec![b'x'; PING_FRAGMENT_BYTES * 2 + 512];
        let chunks = ProgressIo::fragment_4k(&payload);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].len(), PING_FRAGMENT_BYTES);
        assert_eq!(chunks[1].len(), PING_FRAGMENT_BYTES);
        assert_eq!(chunks[2].len(), 512);

        let mut io = ProgressIo::new();
        io.record_rx(128);
        io.record_tx(256);
        assert_eq!(io.totals(), (128, 256));
        assert!(!io.is_stalled(Duration::from_secs(10)));
    }

    #[tokio::test]
    async fn ordered_lane_preserves_strict_fifo_for_same_key() {
        let mut pool = OrderedLanePool::new(32);
        let order = Arc::new(Mutex::new(Vec::<usize>::new()));

        for i in 0..20 {
            let order_c = Arc::clone(&order);
            assert!(pool.try_enqueue("term:abc", async move {
                // Reverse sleep duration proves FIFO lane does not reorder fast items ahead of slow ones.
                if i % 3 == 0 {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
                order_c.lock().unwrap().push(i);
            }));
        }

        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        assert!(pool.try_enqueue("term:abc", async move {
            let _ = done_tx.send(());
        }));
        done_rx.await.unwrap();

        let got = order.lock().unwrap().clone();
        let expected: Vec<usize> = (0..20).collect();
        assert_eq!(got, expected);
    }
}
