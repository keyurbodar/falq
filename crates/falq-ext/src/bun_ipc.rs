//! Single shared lazy Bun subprocess IPC bridge over a private `0700` Unix domain socket.
//!
//! - Lazy: spawns 0 child processes until the first `call_plugin(...)` or `reload_module(...)`.
//! - Backpressure: `CreditWindow(64)` via `tokio::sync::Semaphore`.
//! - Correlation: lock-free `papaya::HashMap` keyed by monotonic JSON-RPC request `id`.
//! - Framing: NDJSON via `sonic-rs` over `tokio::net::UnixStream`.

use std::fmt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use falq_types::DomainError;
use papaya::HashMap as LockFreeMap;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, Semaphore, oneshot};
use tokio::task::JoinHandle;

/// Default in-flight request credit window (`CreditWindow(64)`).
pub const DEFAULT_CREDIT_WINDOW: usize = 64;

/// Configuration for [`BunWorkerPool`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BunWorkerConfig {
    pub socket_path: PathBuf,
    pub bun_binary: String,
    pub max_in_flight: usize,
}

impl Default for BunWorkerConfig {
    fn default() -> Self {
        let socket_path = std::env::temp_dir()
            .join(format!("falq-bun-{}", std::process::id()))
            .join("worker.sock");
        Self {
            socket_path,
            bun_binary: "bun".to_owned(),
            max_in_flight: DEFAULT_CREDIT_WINDOW,
        }
    }
}

#[derive(Debug, Serialize)]
struct RpcRequest<'a> {
    id: u64,
    method: &'a str,
    plugin_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    op: Option<&'a str>,
    payload: &'a serde_json::Value,
}

#[derive(Debug, Deserialize)]
struct RpcResponse {
    id: u64,
    #[serde(default)]
    result: Option<serde_json::Value>,
    #[serde(default)]
    error: Option<String>,
}

type PendingSender = std::sync::Mutex<Option<oneshot::Sender<Result<serde_json::Value, String>>>>;

struct ActiveWorker {
    writer: Mutex<tokio::net::unix::OwnedWriteHalf>,
    reader_task: JoinHandle<()>,
    child: Option<Child>,
}

impl fmt::Debug for ActiveWorker {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActiveWorker")
            .field("has_child", &self.child.is_some())
            .finish()
    }
}

/// Shared lazy Bun IPC pool multiplexing all owner-trusted TS/React plugins over one socket.
pub struct BunWorkerPool {
    config: BunWorkerConfig,
    credits: Arc<Semaphore>,
    next_id: AtomicU64,
    pending: Arc<LockFreeMap<u64, PendingSender>>,
    worker: Mutex<Option<ActiveWorker>>,
    spawned: AtomicBool,
}

impl fmt::Debug for BunWorkerPool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BunWorkerPool")
            .field("socket_path", &self.config.socket_path)
            .field("bun_binary", &self.config.bun_binary)
            .field("max_in_flight", &self.config.max_in_flight)
            .field("spawned", &self.spawned.load(Ordering::Relaxed))
            .finish()
    }
}

impl BunWorkerPool {
    /// Creates a new lazy [`BunWorkerPool`]. Zero processes are spawned on construction.
    #[must_use]
    pub fn new(config: BunWorkerConfig) -> Arc<Self> {
        let max_in_flight = config.max_in_flight.max(1);
        Arc::new(Self {
            config: BunWorkerConfig {
                max_in_flight,
                ..config
            },
            credits: Arc::new(Semaphore::new(max_in_flight)),
            next_id: AtomicU64::new(1),
            pending: Arc::new(LockFreeMap::new()),
            worker: Mutex::new(None),
            spawned: AtomicBool::new(false),
        })
    }

    /// Returns `true` if a worker connection has been established.
    #[must_use]
    pub fn is_started(&self) -> bool {
        self.spawned.load(Ordering::Relaxed)
    }

    /// Returns the number of currently available `CreditWindow` permits.
    #[must_use]
    pub fn available_credits(&self) -> usize {
        self.credits.available_permits()
    }

    /// Connects directly to an already-listening Unix domain socket (used by tests
    /// and external supervisor-managed Bun workers).
    pub async fn attach_socket(&self, socket_path: &Path) -> Result<(), DomainError> {
        let mut guard = self.worker.lock().await;
        if guard.is_some() {
            return Ok(());
        }
        let stream = UnixStream::connect(socket_path).await.map_err(|e| {
            DomainError::UpstreamUnavailable {
                code: "bun_ipc_connect_failed",
                reason: "connect_failed",
                message: format!("failed to connect to bun worker socket {}: {e}", socket_path.display()),
            }
        })?;
        let active = self.start_io_loop(stream, None);
        *guard = Some(active);
        self.spawned.store(true, Ordering::Release);
        Ok(())
    }

    async fn ensure_started(&self) -> Result<(), DomainError> {
        if self.spawned.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut guard = self.worker.lock().await;
        if guard.is_some() {
            return Ok(());
        }

        // Prepare private 0700 parent directory and bind private UnixListener.
        if let Some(parent) = self.config.socket_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                DomainError::Internal(format!("failed to create bun socket dir: {e}"))
            })?;
            let perms = std::fs::Permissions::from_mode(0o700);
            std::fs::set_permissions(parent, perms).map_err(|e| {
                DomainError::Internal(format!("failed to chmod 0700 bun socket dir: {e}"))
            })?;
        }
        let _ = std::fs::remove_file(&self.config.socket_path);
        let listener = UnixListener::bind(&self.config.socket_path).map_err(|e| {
            DomainError::Internal(format!(
                "failed to bind bun unix socket {}: {e}",
                self.config.socket_path.display()
            ))
        })?;
        let sock_perms = std::fs::Permissions::from_mode(0o600);
        let _ = std::fs::set_permissions(&self.config.socket_path, sock_perms);

        // Spawn single shared Bun worker process pointing at the private socket.
        let child = Command::new(&self.config.bun_binary)
            .env("FALQ_BUN_SOCKET", &self.config.socket_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| DomainError::UpstreamUnavailable {
                code: "bun_spawn_failed",
                reason: "spawn_failed",
                message: format!("failed to spawn bun binary {}: {e}", self.config.bun_binary),
            })?;

        let (stream, _) = listener.accept().await.map_err(|e| {
            DomainError::UpstreamUnavailable {
                code: "bun_accept_failed",
                reason: "accept_failed",
                message: format!("bun worker failed to connect back: {e}"),
            }
        })?;

        let active = self.start_io_loop(stream, Some(child));
        *guard = Some(active);
        self.spawned.store(true, Ordering::Release);
        Ok(())
    }

    fn start_io_loop(&self, stream: UnixStream, child: Option<Child>) -> ActiveWorker {
        let (read_half, write_half) = stream.into_split();
        let pending = Arc::clone(&self.pending);

        let reader_task = tokio::spawn(async move {
            let mut reader = BufReader::new(read_half);
            let mut line = Vec::with_capacity(1024);
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line).await {
                    Ok(0) | Err(_) => {
                        fail_all_pending(&pending, "bun worker IPC stream closed");
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line
                            .strip_suffix(b"\n")
                            .unwrap_or(&line)
                            .strip_suffix(b"\r")
                            .unwrap_or(line.strip_suffix(b"\n").unwrap_or(&line));
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(resp) = sonic_rs::from_slice::<RpcResponse>(trimmed) {
                            let tx = {
                                let guard = pending.pin();
                                guard.remove(&resp.id).and_then(|cell| {
                                    cell.lock().ok().and_then(|mut opt| opt.take())
                                })
                            };
                            if let Some(sender) = tx {
                                let outcome = match resp.error {
                                    Some(err) => Err(err),
                                    None => Ok(resp.result.unwrap_or(serde_json::Value::Null)),
                                };
                                let _ = sender.send(outcome);
                            }
                        }
                    }
                }
            }
        });

        ActiveWorker {
            writer: Mutex::new(write_half),
            reader_task,
            child,
        }
    }

    async fn send_rpc(
        &self,
        method: &str,
        plugin_id: &str,
        op: Option<&str>,
        payload: &serde_json::Value,
    ) -> Result<serde_json::Value, DomainError> {
        let _permit = self
            .credits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| DomainError::Internal("bun worker credit semaphore closed".to_owned()))?;

        self.ensure_started().await?;

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = RpcRequest {
            id,
            method,
            plugin_id,
            op,
            payload,
        };
        let mut encoded = sonic_rs::to_vec(&req).map_err(|e| {
            DomainError::Internal(format!("failed to encode bun NDJSON request: {e}"))
        })?;
        encoded.push(b'\n');

        let (tx, rx) = oneshot::channel();
        {
            let guard = self.pending.pin();
            guard.insert(id, std::sync::Mutex::new(Some(tx)));
        }

        let write_res = {
            let worker_guard = self.worker.lock().await;
            if let Some(ref active) = *worker_guard {
                let mut writer = active.writer.lock().await;
                writer.write_all(&encoded).await.and(writer.flush().await)
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::NotConnected,
                    "bun worker not connected",
                ))
            }
        };

        if let Err(e) = write_res {
            let guard = self.pending.pin();
            guard.remove(&id);
            return Err(DomainError::UpstreamUnavailable {
                code: "bun_ipc_write_failed",
                reason: "write_failed",
                message: format!("failed to write to bun worker: {e}"),
            });
        }

        match rx.await {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(err_msg)) => Err(DomainError::Internal(format!(
                "bun plugin {plugin_id} error: {err_msg}"
            ))),
            Err(_) => Err(DomainError::UpstreamUnavailable {
                code: "bun_ipc_closed",
                reason: "worker_closed",
                message: "bun worker dropped response channel".to_owned(),
            }),
        }
    }

    /// Invokes a plugin operation inside the shared lazy Bun worker.
    pub async fn call_plugin(
        &self,
        plugin_id: &str,
        op: &str,
        payload: &serde_json::Value,
    ) -> Result<serde_json::Value, DomainError> {
        self.send_rpc("call_plugin", plugin_id, Some(op), payload).await
    }

    /// Hot-reloads a plugin module inside the shared lazy Bun worker.
    pub async fn reload_module(
        &self,
        plugin_id: &str,
        entry_path: &str,
    ) -> Result<serde_json::Value, DomainError> {
        let payload = serde_json::json!({ "entryPath": entry_path });
        self.send_rpc("reload_module", plugin_id, None, &payload).await
    }

    /// Cleanly shuts down the active Bun worker process and I/O task.
    pub async fn shutdown(&self) {
        let mut guard = self.worker.lock().await;
        if let Some(mut active) = guard.take() {
            active.reader_task.abort();
            if let Some(ref mut child) = active.child {
                let _ = child.kill().await;
            }
        }
        self.spawned.store(false, Ordering::Release);
        fail_all_pending(&self.pending, "bun worker pool shut down");
    }
}

fn fail_all_pending(pending: &LockFreeMap<u64, PendingSender>, reason: &str) {
    let guard = pending.pin();
    let keys: Vec<u64> = guard.keys().copied().collect();
    for k in keys {
        if let Some(cell) = guard.remove(&k)
            && let Ok(mut opt) = cell.lock()
            && let Some(tx) = opt.take()
        {
            let _ = tx.send(Err(reason.to_owned()));
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn credit_window_papaya_correlation_and_concurrent_ndjson_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let sock_dir = dir.path().join("ipc");
        std::fs::create_dir_all(&sock_dir).unwrap();
        std::fs::set_permissions(&sock_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let sock_path = sock_dir.join("bun.sock");

        let listener = UnixListener::bind(&sock_path).unwrap();

        // Simulated Bun worker echoing NDJSON JSON-RPC responses out-of-order/concurrently.
        let server_task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap() > 0 {
                let req: serde_json::Value = sonic_rs::from_str(line.trim()).unwrap();
                let id = req["id"].as_u64().unwrap();
                let resp = serde_json::json!({
                    "id": id,
                    "result": {
                        "echoMethod": req["method"],
                        "echoPlugin": req["plugin_id"],
                        "echoOp": req["op"],
                        "echoN": req["payload"]["n"],
                    }
                });
                let mut out = sonic_rs::to_vec(&resp).unwrap();
                out.push(b'\n');
                write_half.write_all(&out).await.unwrap();
                write_half.flush().await.unwrap();
                line.clear();
            }
        });

        let pool = BunWorkerPool::new(BunWorkerConfig {
            socket_path: sock_path.clone(),
            bun_binary: "bun".to_owned(),
            max_in_flight: DEFAULT_CREDIT_WINDOW,
        });

        // Lazy invariant: not started until attached/called.
        assert!(!pool.is_started());
        assert_eq!(pool.available_credits(), 64);

        pool.attach_socket(&sock_path).await.unwrap();
        assert!(pool.is_started());

        // Fire 24 concurrent calls exercising papaya lock-free correlation + CreditWindow(64).
        let mut handles = Vec::with_capacity(24);
        for i in 0u64..24 {
            let p = Arc::clone(&pool);
            handles.push(tokio::spawn(async move {
                let val = p
                    .call_plugin("demo-ext", "ping", &serde_json::json!({ "n": i }))
                    .await
                    .unwrap();
                (i, val)
            }));
        }

        for h in handles {
            let (i, val) = h.await.unwrap();
            assert_eq!(val["echoMethod"], "call_plugin");
            assert_eq!(val["echoPlugin"], "demo-ext");
            assert_eq!(val["echoOp"], "ping");
            assert_eq!(val["echoN"], i);
        }

        let reloaded = pool.reload_module("demo-ext", "/tmp/demo/index.ts").await.unwrap();
        assert_eq!(reloaded["echoMethod"], "reload_module");
        assert_eq!(pool.available_credits(), 64);

        pool.shutdown().await;
        server_task.abort();
    }
}
