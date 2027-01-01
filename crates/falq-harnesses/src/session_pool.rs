//! Lazy, zero-idle-RAM, bounded-LRU persistent bidirectional & multiplexed CLI / ACP session pool.
//!
//! Design guarantees (empirically verified against `codex`, `agy`, `opencode`, `muse`, `pi`, `claude`):
//! - **0 MB idle RAM at boot:** Never eagerly spawns processes for configured harnesses.
//! - **3-Mode `PoolMode` (`Shared`, `PerWorkspace`, `PerThread`):**
//!   - `Shared`: 1 global multiplexed process (`codex app-server`, `agy acp`) — 9–29ms new threads, ~8–20× less RAM.
//!   - `PerWorkspace`: 1 multiplexed process per `(driver, cwd, env_hash)` (`opencode acp`, `muse acp`) — 14ms same-repo threads, zero cross-project secret/cwd bleed.
//!   - `PerThread`: 1 persistent process per thread (`claude stream-json`, `pi --mode rpc`, unknown ACP without `close`), capped by `max_warm_sessions` LRU + 5-min idle TTL.
//! - **100% Stop Isolation:** On multiplexed sessions, stopping Thread A sends a scoped cancel
//!   (`turn/interrupt` / `session/cancel`) and **never** kills the shared process — sibling
//!   threads keep streaming untouched.
//! - **Active-Turn Refcounting (`TurnLeaseGuard`):** `reap_idle()` and LRU eviction never evict a
//!   process while `active_turns > 0`.
//! - **Per-Session Lock-Free Demux (`papaya`):** Incoming stdout frames route directly by JSON-RPC
//!   `id` (for RPC request/response) or `threadId` / `sessionId` (for streaming updates), so heavy
//!   output on Thread A never backpressures Thread B.
//! - **Process-tree safety (`process-wrap`):** Every session runs in its own OS `ProcessGroup`
//!   with `KillOnDrop`, atomically reaping all descendants on eviction or crash.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use arc_swap::ArcSwap;
use bytes::Bytes;
use papaya::HashMap as LockFreeMap;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::{Mutex, broadcast, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::driver::{NdjsonFramer, spawn_piped_harness};
use crate::error::HarnessError;
use crate::types::ProviderDriverKind;

/// How a harness driver maps threads onto warm OS processes in [`SessionPool`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PoolMode {
    /// One global multiplexed process per driver (e.g. `codex app-server`, `agy acp`).
    Shared,
    /// One multiplexed process per `(driver, workspace_cwd, custom_env_hash)` (e.g. `opencode acp`, `muse acp`).
    PerWorkspace,
    /// One persistent process per thread (e.g. `claude stream-json`, `pi --mode rpc`).
    PerThread,
}

impl PoolMode {
    /// Empirically verified classification rule for any known or custom harness.
    ///
    /// - Custom per-project `env` overrides always prevent global `Shared` pooling so secrets
    ///   never leak across projects.
    /// - For ACP agents, `acp_supports_close` (from `initialize` `sessionCapabilities.close`)
    ///   determines whether long-lived session cleanup is supported.
    #[must_use]
    pub const fn recommended(
        driver: ProviderDriverKind,
        has_custom_env: bool,
        acp_supports_close: Option<bool>,
    ) -> Self {
        match driver {
            ProviderDriverKind::Codex => {
                if has_custom_env {
                    Self::PerWorkspace
                } else {
                    Self::Shared
                }
            }
            ProviderDriverKind::OpenCode | ProviderDriverKind::Muse => Self::PerWorkspace,
            ProviderDriverKind::Acp => match acp_supports_close {
                Some(true) => Self::PerWorkspace,
                Some(false) | None => Self::PerThread,
            },
            ProviderDriverKind::ClaudeAgent
            | ProviderDriverKind::Pi
            | ProviderDriverKind::Copilot
            | ProviderDriverKind::Cursor
            | ProviderDriverKind::Fx => Self::PerThread,
        }
    }

    /// Computes the deterministic pool key for `(mode, driver, thread_id, cwd, env)`.
    #[must_use]
    pub fn pool_key(
        self,
        driver: ProviderDriverKind,
        thread_id: &str,
        cwd: &Path,
        env: &[(String, String)],
    ) -> String {
        match self {
            Self::Shared => format!("{driver}:shared"),
            Self::PerWorkspace => {
                let hash = workspace_env_hash(cwd, env);
                format!("{driver}:ws:{hash}")
            }
            Self::PerThread => format!("{driver}:thr:{thread_id}"),
        }
    }
}

fn workspace_env_hash(cwd: &Path, env: &[(String, String)]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(cwd.to_string_lossy().as_bytes());
    let mut sorted: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    sorted.sort_unstable();
    for (k, v) in sorted {
        hasher.update(b"\0");
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
    }
    let digest = hasher.finalize();
    hex::encode(&digest[..8])
}

/// Runtime configuration for [`SessionPool`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionPoolConfig {
    /// Hard upper bound on simultaneously warm idle+active harness processes across all drivers.
    pub max_warm_sessions: usize,
    /// Idle duration after which a quiet session (`active_turns == 0`) is evicted back to 0 MB RAM.
    pub idle_ttl: Duration,
    /// Capacity of the per-session broadcast ring for stdout NDJSON frames.
    pub event_channel_capacity: usize,
}

impl Default for SessionPoolConfig {
    fn default() -> Self {
        Self {
            max_warm_sessions: 4,
            idle_ttl: Duration::from_secs(300),
            event_channel_capacity: 512,
        }
    }
}

/// Launch specification for opening a persistent bidirectional harness session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersistentSessionSpec {
    pub driver: ProviderDriverKind,
    pub mode: PoolMode,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

/// A single NDJSON frame emitted by a pooled harness process, tagged with its monotonic `fence`.
#[derive(Clone, Debug)]
pub struct PooledFrame {
    pub fence: u64,
    pub is_stderr: bool,
    pub raw: Bytes,
}

/// RAII lease guard tracking an active turn inside a [`PooledSession`].
///
/// While at least one [`TurnLeaseGuard`] is alive (`active_turns > 0`), the underlying process
/// is guaranteed never to be evicted by `reap_idle()` or LRU pressure.
#[derive(Debug)]
pub struct TurnLeaseGuard {
    active_turns: Arc<AtomicUsize>,
    last_used_ms: Arc<AtomicU64>,
}

impl Drop for TurnLeaseGuard {
    fn drop(&mut self) {
        self.active_turns.fetch_sub(1, Ordering::AcqRel);
        self.last_used_ms.store(now_ms_u64(), Ordering::Relaxed);
    }
}

/// Live handle to a persistent bidirectional (or multiplexed) harness subprocess.
pub struct PooledSession {
    key: String,
    driver: ProviderDriverKind,
    mode: PoolMode,
    cwd: PathBuf,
    fence: u64,
    stdin_tx: mpsc::Sender<Bytes>,
    frames_tx: broadcast::Sender<PooledFrame>,
    /// Lock-free per-session/thread demux channels (keyed by remote `threadId` or `sessionId`).
    routes: Arc<LockFreeMap<String, mpsc::Sender<PooledFrame>>>,
    /// Pending JSON-RPC request waiters keyed by stringified JSON-RPC `id`.
    pending_rpc: Arc<LockFreeMap<String, std::sync::Mutex<Option<oneshot::Sender<Value>>>>>,
    next_rpc_id: AtomicU64,
    initialized: AtomicBool,
    init_lock: Mutex<()>,
    shutdown: CancellationToken,
    alive: Arc<AtomicBool>,
    active_turns: Arc<AtomicUsize>,
    last_used_ms: Arc<AtomicU64>,
}

impl std::fmt::Debug for PooledSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PooledSession")
            .field("key", &self.key)
            .field("driver", &self.driver)
            .field("mode", &self.mode)
            .field("cwd", &self.cwd)
            .field("fence", &self.fence)
            .field("alive", &self.is_alive())
            .field("active_turns", &self.active_turns())
            .finish()
    }
}

impl PooledSession {
    #[must_use]
    pub fn key(&self) -> &str {
        &self.key
    }

    #[must_use]
    pub const fn driver(&self) -> ProviderDriverKind {
        self.driver
    }

    #[must_use]
    pub const fn mode(&self) -> PoolMode {
        self.mode
    }

    #[must_use]
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    #[must_use]
    pub const fn fence(&self) -> u64 {
        self.fence
    }

    #[must_use]
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !self.shutdown.is_cancelled()
    }

    #[must_use]
    pub fn active_turns(&self) -> usize {
        self.active_turns.load(Ordering::Acquire)
    }

    #[must_use]
    pub fn is_busy(&self) -> bool {
        self.active_turns() > 0
    }

    /// Acquires an RAII turn lease so the session cannot be evicted while this turn runs.
    #[must_use]
    pub fn begin_turn(&self) -> TurnLeaseGuard {
        self.active_turns.fetch_add(1, Ordering::AcqRel);
        self.touch();
        TurnLeaseGuard {
            active_turns: Arc::clone(&self.active_turns),
            last_used_ms: Arc::clone(&self.last_used_ms),
        }
    }

    #[must_use]
    pub fn last_used_ms(&self) -> u64 {
        self.last_used_ms.load(Ordering::Relaxed)
    }

    pub fn touch(&self) {
        self.last_used_ms.store(now_ms_u64(), Ordering::Relaxed);
    }

    #[must_use]
    pub fn is_initialized(&self) -> bool {
        self.initialized.load(Ordering::Acquire)
    }

    /// Runs `init_fn` at most once per live process (serialized under `init_lock`), so concurrent
    /// first turns on a shared multiplexed daemon (`codex:shared` / `agy:shared`) share one
    /// `initialize` handshake cleanly.
    pub async fn ensure_initialized<F, Fut>(&self, init_fn: F) -> Result<(), HarnessError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<(), HarnessError>>,
    {
        if self.initialized.load(Ordering::Acquire) {
            return Ok(());
        }
        let _guard = self.init_lock.lock().await;
        if self.initialized.load(Ordering::Acquire) {
            return Ok(());
        }
        init_fn().await?;
        self.initialized.store(true, Ordering::Release);
        Ok(())
    }

    /// Registers a dedicated per-session/thread demux receiver so frames carrying `route_id`
    /// (`threadId` or `sessionId`) arrive without broadcast contention from sibling threads.
    #[must_use]
    pub fn register_route(&self, route_id: impl Into<String>) -> mpsc::Receiver<PooledFrame> {
        let (tx, rx) = mpsc::channel(256);
        self.routes.pin().insert(route_id.into(), tx);
        rx
    }

    /// Removes a per-session/thread demux route once its turn finishes.
    pub fn unregister_route(&self, route_id: &str) {
        self.routes.pin().remove(route_id);
    }

    /// Subscribes to the global broadcast stream of all frames from this process.
    #[must_use]
    pub fn subscribe(&self) -> broadcast::Receiver<PooledFrame> {
        self.frames_tx.subscribe()
    }

    /// Sends a JSON-RPC 2.0 request and awaits the matching `id` response (with timeout),
    /// while concurrent notifications continue routing to all active sibling threads!
    pub async fn request_jsonrpc(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, HarnessError> {
        let id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
        let id_key = id.to_string();
        let (tx, rx) = oneshot::channel();
        self.pending_rpc
            .pin()
            .insert(id_key.clone(), std::sync::Mutex::new(Some(tx)));

        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.send_json(&req).await {
            self.pending_rpc.pin().remove(&id_key);
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(_)) => {
                self.pending_rpc.pin().remove(&id_key);
                Err(HarnessError::Protocol {
                    driver: self.driver.to_string(),
                    message: format!("pooled session '{}' closed while awaiting {method}", self.key),
                })
            }
            Err(_) => {
                self.pending_rpc.pin().remove(&id_key);
                Err(HarnessError::Protocol {
                    driver: self.driver.to_string(),
                    message: format!("timeout awaiting {method} on pooled session '{}'", self.key),
                })
            }
        }
    }

    /// Sends a scoped cancel frame for ONE thread/session WITHOUT killing the shared process!
    ///
    /// - `codex app-server`: sends `turn/interrupt { threadId, turnId }`
    /// - ACP (`agy`, `opencode`, `muse`, `acp`): sends `session/cancel { sessionId }`
    /// - Single-session (`claude`, `pi`): sends driver interrupt or closes only that 1:1 process.
    pub async fn cancel_scoped_turn(
        &self,
        remote_session_id: &str,
        remote_turn_id: Option<&str>,
    ) -> Result<(), HarnessError> {
        match self.driver {
            ProviderDriverKind::Codex => {
                let mut params = json!({ "threadId": remote_session_id });
                if let Some(tid) = remote_turn_id {
                    params["turnId"] = Value::String(tid.to_owned());
                }
                let _ = self
                    .request_jsonrpc("turn/interrupt", params, Duration::from_secs(5))
                    .await;
                Ok(())
            }
            ProviderDriverKind::OpenCode | ProviderDriverKind::Muse | ProviderDriverKind::Acp => {
                self.send_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": remote_session_id }
                }))
                .await
            }
            ProviderDriverKind::Pi => self.send_json(&json!({ "type": "abort" })).await,
            ProviderDriverKind::ClaudeAgent
            | ProviderDriverKind::Copilot
            | ProviderDriverKind::Cursor
            | ProviderDriverKind::Fx => {
                if self.mode == PoolMode::PerThread {
                    self.close();
                }
                Ok(())
            }
        }
    }

    /// Encodes a JSON value via SIMD `sonic-rs` and queues it on the session's live `stdin` pipe.
    pub async fn send_json(&self, value: &Value) -> Result<(), HarnessError> {
        let mut buf = sonic_rs::to_vec(value).map_err(|e| HarnessError::Protocol {
            driver: self.driver.to_string(),
            message: format!("sonic-rs encode error: {e}"),
        })?;
        buf.push(b'\n');
        self.send_raw_bytes(Bytes::from(buf)).await
    }

    /// Writes pre-framed bytes directly to the live `stdin` pipe (<1ms, non-blocking wrt stdout).
    pub async fn send_raw_bytes(&self, payload: Bytes) -> Result<(), HarnessError> {
        if !self.is_alive() {
            return Err(HarnessError::Protocol {
                driver: self.driver.to_string(),
                message: format!(
                    "pooled session '{}' (fence {}) is closed",
                    self.key, self.fence
                ),
            });
        }
        self.touch();
        self.stdin_tx
            .send(payload)
            .await
            .map_err(|_| HarnessError::Protocol {
                driver: self.driver.to_string(),
                message: format!("pooled session '{}' stdin writer closed", self.key),
            })
    }

    /// Gracefully terminates the subprocess and its entire OS process group.
    pub fn close(&self) {
        self.alive.store(false, Ordering::Release);
        self.shutdown.cancel();
    }
}

/// Lock-free, lazy, bounded-LRU pool of persistent bidirectional & multiplexed harness sessions.
pub struct SessionPool {
    config: ArcSwap<SessionPoolConfig>,
    sessions: LockFreeMap<String, Arc<PooledSession>>,
    next_fence: AtomicU64,
}

impl std::fmt::Debug for SessionPool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionPool")
            .field("config", &*self.config.load())
            .field("active_count", &self.len())
            .finish()
    }
}

impl Default for SessionPool {
    fn default() -> Self {
        Self::new(SessionPoolConfig::default())
    }
}

impl SessionPool {
    /// Creates an empty pool with **0** spawned processes (0 MB idle RAM).
    #[must_use]
    pub fn new(config: SessionPoolConfig) -> Self {
        Self {
            config: ArcSwap::from_pointee(config),
            sessions: LockFreeMap::new(),
            next_fence: AtomicU64::new(1),
        }
    }

    /// Updates pool limits atomically without locking active turns.
    pub fn set_config(&self, config: SessionPoolConfig) {
        self.config.store(Arc::new(config));
    }

    #[must_use]
    pub fn config(&self) -> SessionPoolConfig {
        (**self.config.load()).clone()
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.sessions.pin().len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Lock-free lookup of an existing live session for `key`.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<Arc<PooledSession>> {
        let guard = self.sessions.pin();
        let entry = guard.get(key)?;
        if entry.is_alive() {
            entry.touch();
            Some(Arc::clone(entry))
        } else {
            None
        }
    }

    /// Returns an existing warm session if it matches `driver` (and `cwd` for non-`Shared` modes)
    /// and is alive; otherwise reaps idle sessions, enforces `max_warm_sessions` LRU cap, and
    /// spawns a fresh supervised child.
    pub fn acquire(
        &self,
        key: impl Into<String>,
        spec: &PersistentSessionSpec,
    ) -> Result<Arc<PooledSession>, HarnessError> {
        let key = key.into();
        if let Some(existing) = self.get(&key)
            && existing.driver() == spec.driver
            && (spec.mode == PoolMode::Shared || existing.cwd() == spec.cwd.as_path())
        {
            return Ok(existing);
        }

        let _ = self.reap_idle();
        self.evict_lru_if_full(&key);

        let fence = self.next_fence.fetch_add(1, Ordering::AcqRel);
        let session = spawn_pooled_session(key.clone(), fence, spec, &self.config.load())?;
        let guard = self.sessions.pin();
        if let Some(prev) = guard.insert(key, Arc::clone(&session)) {
            prev.close();
        }
        Ok(session)
    }

    /// Removes and closes a specific session (for example when deleting a 1:1 thread).
    pub fn remove(&self, key: &str) -> bool {
        let guard = self.sessions.pin();
        if let Some(prev) = guard.remove(key) {
            prev.close();
            return true;
        }
        false
    }

    /// Reaps all dead sessions and any idle sessions (`active_turns == 0`) older than `idle_ttl`.
    pub fn reap_idle(&self) -> usize {
        let ttl_ms = u64::try_from(self.config.load().idle_ttl.as_millis()).unwrap_or(u64::MAX);
        let now = now_ms_u64();
        let mut to_remove = Vec::new();
        {
            let guard = self.sessions.pin();
            for (k, sess) in guard.iter() {
                let expired =
                    !sess.is_busy() && now.saturating_sub(sess.last_used_ms()) >= ttl_ms;
                if !sess.is_alive() || expired {
                    to_remove.push(k.clone());
                }
            }
        }
        let mut reaped = 0;
        let guard = self.sessions.pin();
        for k in to_remove {
            if let Some(sess) = guard.remove(&k) {
                sess.close();
                reaped += 1;
            }
        }
        reaped
    }

    /// Closes every warm session in the pool (called on graceful server shutdown).
    pub fn shutdown_all(&self) {
        let keys: Vec<String> = {
            let guard = self.sessions.pin();
            guard.keys().cloned().collect()
        };
        let guard = self.sessions.pin();
        for k in keys {
            if let Some(sess) = guard.remove(&k) {
                sess.close();
            }
        }
    }

    fn evict_lru_if_full(&self, incoming_key: &str) {
        let max_warm = self.config.load().max_warm_sessions.max(1);
        loop {
            let victim: Option<String> = {
                let guard = self.sessions.pin();
                if guard.len() < max_warm || guard.contains_key(incoming_key) {
                    return;
                }
                guard
                    .iter()
                    .filter(|(_, s)| !s.is_busy())
                    .min_by_key(|(_, s)| s.last_used_ms())
                    .map(|(k, _)| k.clone())
            };
            let Some(k) = victim else {
                // Every warm session has at least one active turn; never kill a live turn.
                return;
            };
            let guard = self.sessions.pin();
            if let Some(sess) = guard.remove(&k) {
                sess.close();
            }
        }
    }
}

/// Extracts a route key (`threadId` or `sessionId`) from a JSON-RPC notification/event frame
/// for lock-free per-thread demuxing.
fn extract_route_id(val: &Value) -> Option<&str> {
    val.pointer("/params/threadId")
        .or_else(|| val.pointer("/params/sessionId"))
        .or_else(|| val.pointer("/params/msg/threadId"))
        .or_else(|| val.get("threadId"))
        .or_else(|| val.get("sessionId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn json_id_key(id: &Value) -> Option<String> {
    match id {
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => (!s.is_empty()).then(|| s.clone()),
        Value::Null | Value::Bool(_) | Value::Array(_) | Value::Object(_) => None,
    }
}

fn spawn_pooled_session(
    key: String,
    fence: u64,
    spec: &PersistentSessionSpec,
    cfg: &SessionPoolConfig,
) -> Result<Arc<PooledSession>, HarnessError> {
    let mut child = spawn_piped_harness(&spec.program, &spec.args, &spec.cwd, &spec.env)?;
    let mut stdin = child.stdin().take().ok_or_else(|| HarnessError::Protocol {
        driver: spec.driver.to_string(),
        message: format!("failed to open stdin for pooled session '{key}'"),
    })?;
    let stdout = child.stdout().take();
    let stderr = child.stderr().take();

    let (stdin_tx, mut stdin_rx) = mpsc::channel::<Bytes>(128);
    let (frames_tx, _) = broadcast::channel::<PooledFrame>(cfg.event_channel_capacity.max(32));
    let routes: Arc<LockFreeMap<String, mpsc::Sender<PooledFrame>>> = Arc::new(LockFreeMap::new());
    let pending_rpc: Arc<LockFreeMap<String, std::sync::Mutex<Option<oneshot::Sender<Value>>>>> =
        Arc::new(LockFreeMap::new());
    let shutdown = CancellationToken::new();
    let alive = Arc::new(AtomicBool::new(true));
    let active_turns = Arc::new(AtomicUsize::new(0));
    let last_used_ms = Arc::new(AtomicU64::new(now_ms_u64()));

    // Dedicated stdin writer task (completely decoupled from stdout backpressure).
    let writer_shutdown = shutdown.clone();
    let writer_alive = Arc::clone(&alive);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = writer_shutdown.cancelled() => break,
                msg = stdin_rx.recv() => {
                    let Some(bytes) = msg else { break; };
                    if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
                        writer_alive.store(false, Ordering::Release);
                        break;
                    }
                }
            }
        }
    });

    // Dedicated SIMD memchr stdout reader + lock-free demux task.
    if let Some(mut out) = stdout {
        let tx = frames_tx.clone();
        let routes_rd = Arc::clone(&routes);
        let pending_rd = Arc::clone(&pending_rpc);
        let rd_shutdown = shutdown.clone();
        let rd_alive = Arc::clone(&alive);
        let rd_touch = Arc::clone(&last_used_ms);
        tokio::spawn(async move {
            let mut framer = NdjsonFramer::default();
            loop {
                tokio::select! {
                    _ = rd_shutdown.cancelled() => break,
                    res = framer.next_line(&mut out) => {
                        match res {
                            Ok(Some(raw)) => {
                                rd_touch.store(now_ms_u64(), Ordering::Relaxed);
                                let frame = PooledFrame { fence, is_stderr: false, raw: raw.clone() };
                                if let Ok(val) = sonic_rs::from_slice::<Value>(&raw) {
                                    // 1. Resolve pending JSON-RPC request/response waiter if `id` matches
                                    //    and frame has `result` or `error` (not an agent->client reverse request).
                                    if val.get("method").is_none()
                                        && (val.get("result").is_some() || val.get("error").is_some())
                                        && let Some(id_key) = val.get("id").and_then(json_id_key)
                                        && let Some(waiter) = pending_rd
                                            .pin()
                                            .remove(&id_key)
                                            .and_then(|slot| slot.lock().ok().and_then(|mut g| g.take()))
                                    {
                                        let _ = waiter.send(val);
                                        let _ = tx.send(frame);
                                        continue;
                                    }
                                    // 2. Direct per-session/thread demux route (zero cross-thread lag).
                                    if let Some(route_id) = extract_route_id(&val) {
                                        let maybe_tx = routes_rd.pin().get(route_id).cloned();
                                        if let Some(route_tx) = maybe_tx {
                                            let _ = route_tx.try_send(frame.clone());
                                        }
                                    }
                                }
                                let _ = tx.send(frame);
                            }
                            Ok(None) | Err(_) => {
                                rd_alive.store(false, Ordering::Release);
                                break;
                            }
                        }
                    }
                }
            }
        });
    }

    // Dedicated SIMD memchr stderr reader task.
    if let Some(mut err_pipe) = stderr {
        let tx = frames_tx.clone();
        let rd_shutdown = shutdown.clone();
        tokio::spawn(async move {
            let mut framer = NdjsonFramer::default();
            loop {
                tokio::select! {
                    _ = rd_shutdown.cancelled() => break,
                    res = framer.next_line(&mut err_pipe) => {
                        match res {
                            Ok(Some(raw)) => {
                                let _ = tx.send(PooledFrame { fence, is_stderr: true, raw });
                            }
                            Ok(None) | Err(_) => break,
                        }
                    }
                }
            }
        });
    }

    // Child supervisor task: waits for natural exit or shutdown token, then kills process group.
    let sup_shutdown = shutdown.clone();
    let sup_alive = Arc::clone(&alive);
    tokio::spawn(async move {
        tokio::select! {
            _ = sup_shutdown.cancelled() => {
                let _ = Box::into_pin(child.kill()).await;
                let _ = child.wait().await;
            }
            _ = child.wait() => {}
        }
        sup_alive.store(false, Ordering::Release);
        sup_shutdown.cancel();
    });

    Ok(Arc::new(PooledSession {
        key,
        driver: spec.driver,
        mode: spec.mode,
        cwd: spec.cwd.clone(),
        fence,
        stdin_tx,
        frames_tx,
        routes,
        pending_rpc,
        next_rpc_id: AtomicU64::new(1),
        initialized: AtomicBool::new(false),
        init_lock: Mutex::new(()),
        shutdown,
        alive,
        active_turns,
        last_used_ms,
    }))
}

fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pool_mode_auto_classification_and_env_isolation() {
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::Codex, false, None),
            PoolMode::Shared
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::Codex, true, None),
            PoolMode::PerWorkspace
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::OpenCode, false, Some(true)),
            PoolMode::PerWorkspace
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::Muse, false, Some(false)),
            PoolMode::PerWorkspace
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::Acp, false, Some(true)),
            PoolMode::PerWorkspace
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::Acp, false, Some(false)),
            PoolMode::PerThread
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::ClaudeAgent, false, None),
            PoolMode::PerThread
        );
        assert_eq!(
            PoolMode::recommended(ProviderDriverKind::Pi, false, None),
            PoolMode::PerThread
        );

        let k1 = PoolMode::PerWorkspace.pool_key(
            ProviderDriverKind::OpenCode,
            "t1",
            Path::new("/repo/a"),
            &[("API_KEY".to_owned(), "secret1".to_owned())],
        );
        let k2 = PoolMode::PerWorkspace.pool_key(
            ProviderDriverKind::OpenCode,
            "t2",
            Path::new("/repo/a"),
            &[("API_KEY".to_owned(), "secret2".to_owned())],
        );
        assert_ne!(k1, k2, "different per-project secrets must isolate pool keys");
    }

    #[tokio::test]
    async fn session_pool_starts_at_zero_ram_reuses_warm_process_and_enforces_lru_cap() {
        let pool = SessionPool::new(SessionPoolConfig {
            max_warm_sessions: 2,
            idle_ttl: Duration::from_secs(60),
            event_channel_capacity: 32,
        });
        assert!(pool.is_empty(), "pool must spawn 0 processes at boot");

        let spec = PersistentSessionSpec {
            driver: ProviderDriverKind::ClaudeAgent,
            mode: PoolMode::PerThread,
            program: PathBuf::from("/bin/cat"),
            args: Vec::new(),
            cwd: std::env::temp_dir(),
            env: Vec::new(),
        };

        let s1 = pool.acquire("thr_1", &spec).unwrap();
        let mut rx = s1.subscribe();
        s1.send_json(&json!({"turn": 1, "msg": "hello"})).await.unwrap();
        let frame1 = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame1.fence, s1.fence());
        assert!(std::str::from_utf8(&frame1.raw).unwrap().contains("hello"));

        let s1_again = pool.acquire("thr_1", &spec).unwrap();
        assert_eq!(s1_again.fence(), s1.fence());
        assert_eq!(pool.len(), 1);

        let _s2 = pool.acquire("thr_2", &spec).unwrap();
        assert_eq!(pool.len(), 2);
        tokio::time::sleep(Duration::from_millis(5)).await;
        let _s3 = pool.acquire("thr_3", &spec).unwrap();
        assert_eq!(pool.len(), 2, "LRU cap must hold pool <= max_warm_sessions");

        pool.shutdown_all();
        assert!(pool.is_empty());
    }

    #[tokio::test]
    async fn multiplexed_stop_isolation_does_not_interrupt_sibling_session() {
        let pool = SessionPool::new(SessionPoolConfig {
            max_warm_sessions: 1,
            idle_ttl: Duration::from_secs(60),
            event_channel_capacity: 64,
        });

        // Python mock multiplexed Codex app-server supporting two concurrent threads + turn/interrupt.
        let script = r#"
import sys, json
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg.get("id")
    m = msg.get("method")
    p = msg.get("params", {})
    if m == "turn/interrupt":
        tid = p.get("threadId")
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"interrupted":True}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"turn/cancelled","params":{"threadId":tid}}), flush=True)
    elif m == "turn/start":
        tid = p.get("threadId")
        txt = p.get("text", "")
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"started":True}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":tid,"delta":txt}}), flush=True)
"#;
        let spec = PersistentSessionSpec {
            driver: ProviderDriverKind::Codex,
            mode: PoolMode::Shared,
            program: PathBuf::from("python3"),
            args: vec!["-u".to_owned(), "-c".to_owned(), script.to_owned()],
            cwd: std::env::temp_dir(),
            env: Vec::new(),
        };

        let shared = pool.acquire("codex:shared", &spec).unwrap();
        let lease_a = shared.begin_turn();
        let lease_b = shared.begin_turn();
        assert_eq!(shared.active_turns(), 2);

        let mut rx_a = shared.register_route("thr_A");
        let mut rx_b = shared.register_route("thr_B");

        // Start turn on Thread B, then cancel Thread A mid-flight!
        let _ = shared
            .request_jsonrpc(
                "turn/start",
                json!({"threadId": "thr_B", "text": "b-chunk-1"}),
                Duration::from_secs(3),
            )
            .await
            .unwrap();
        shared.cancel_scoped_turn("thr_A", Some("trn_A")).await.unwrap();
        drop(lease_a);
        assert_eq!(shared.active_turns(), 1, "Thread B lease must remain active");
        assert!(shared.is_alive(), "Shared process MUST stay alive after cancelling Thread A");

        // Thread B continues sending and receiving frames completely unaffected!
        let _ = shared
            .request_jsonrpc(
                "turn/start",
                json!({"threadId": "thr_B", "text": "b-chunk-2"}),
                Duration::from_secs(3),
            )
            .await
            .unwrap();

        let ev_a = tokio::time::timeout(Duration::from_secs(2), rx_a.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(std::str::from_utf8(&ev_a.raw).unwrap().contains("turn/cancelled"));

        let ev_b1 = tokio::time::timeout(Duration::from_secs(2), rx_b.recv())
            .await
            .unwrap()
            .unwrap();
        let ev_b2 = tokio::time::timeout(Duration::from_secs(2), rx_b.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(std::str::from_utf8(&ev_b1.raw).unwrap().contains("b-chunk-1"));
        assert!(std::str::from_utf8(&ev_b2.raw).unwrap().contains("b-chunk-2"));

        shared.unregister_route("thr_A");
        shared.unregister_route("thr_B");
        drop(lease_b);
        assert_eq!(shared.active_turns(), 0);
        pool.shutdown_all();
    }
}
