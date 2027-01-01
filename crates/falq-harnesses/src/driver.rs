//! Unified [`ProviderDriver`] trait over `AsyncRead + AsyncWrite + Unpin + Send`.
//!
//! Because drivers speak exclusively through a [`HarnessStream`], the exact same wire-protocol
//! parser and session state machine drives:
//! - Local child processes (`tokio::process::{ChildStdin, ChildStdout}` via [`ChildProcessStream`])
//! - Remote `falq-node` QUIC bi-streams (`tokio::io::{AsyncRead, AsyncWrite}` via any implementor)
//! - Deterministic in-memory `tokio::io::duplex` streams for zero-flake protocol tests.

use std::io;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll};

use arc_swap::ArcSwap;
use bytes::{Buf, Bytes, BytesMut};
use falq_types::ports::BoxFuture;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::mpsc;

use crate::error::HarnessError;
use crate::types::{
    ApprovalDecision, DriverEvent, HarnessOptions, ProviderCapabilities, ProviderDriverKind,
    TurnRequest,
};

/// Spawns a child process wrapped in its own OS process group (`ProcessGroup::leader()` on Unix)
/// with `KillOnDrop` so cancelling or dropping the handle atomically reaps the entire process tree
/// without leaving orphaned subshells or MCP helper processes.
pub fn spawn_managed_command<F>(
    program: impl AsRef<std::ffi::OsStr>,
    configure: F,
) -> io::Result<Box<dyn ChildWrapper>>
where
    F: FnOnce(&mut tokio::process::Command),
{
    let mut wrap = CommandWrap::with_new(program, configure);
    #[cfg(unix)]
    wrap.wrap(ProcessGroup::leader());
    wrap.wrap(KillOnDrop);
    wrap.spawn()
}

/// Convenience helper for spawning a supervised harness subprocess with piped stdin/stdout/stderr.
pub fn spawn_piped_harness(
    program: &Path,
    args: &[String],
    cwd: &Path,
    env: &[(String, String)],
) -> io::Result<Box<dyn ChildWrapper>> {
    spawn_managed_command(program, |cmd| {
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in env {
            cmd.env(k, v);
        }
    })
}

/// Zero-copy SIMD newline framer backed by a reusable 64 KiB [`BytesMut`] buffer and `memchr`.
///
/// Scans 32–64 bytes per cycle for `b'\n'` and hands out trimmed [`Bytes`] slices without
/// allocating a fresh `String` per line.
#[derive(Debug)]
pub struct NdjsonFramer {
    buf: BytesMut,
    eof: bool,
}

impl Default for NdjsonFramer {
    fn default() -> Self {
        Self::with_capacity(64 * 1024)
    }
}

impl NdjsonFramer {
    #[must_use]
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            buf: BytesMut::with_capacity(capacity),
            eof: false,
        }
    }

    /// Reads the next non-empty NDJSON line (trimmed of trailing `\r\n` and surrounding ASCII whitespace).
    /// Returns `Ok(None)` on clean EOF.
    pub async fn next_line<R: AsyncRead + Unpin + ?Sized>(
        &mut self,
        reader: &mut R,
    ) -> io::Result<Option<Bytes>> {
        loop {
            if let Some(pos) = memchr::memchr(b'\n', &self.buf) {
                let mut frame = self.buf.split_to(pos + 1).freeze();
                frame = trim_ascii_bytes(frame);
                if frame.is_empty() {
                    continue;
                }
                return Ok(Some(frame));
            }
            if self.eof {
                if self.buf.is_empty() {
                    return Ok(None);
                }
                let frame = trim_ascii_bytes(self.buf.split().freeze());
                return Ok((!frame.is_empty()).then_some(frame));
            }
            if self.buf.capacity() - self.buf.len() < 4096 {
                self.buf.reserve(16 * 1024);
            }
            let n = reader.read_buf(&mut self.buf).await?;
            if n == 0 {
                self.eof = true;
            }
        }
    }
}

fn trim_ascii_bytes(mut bytes: Bytes) -> Bytes {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    if start > 0 {
        bytes.advance(start);
    }
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(0, |idx| idx + 1);
    bytes.truncate(end);
    bytes
}

/// Object-safe bidirectional byte stream abstraction for local child processes and remote QUIC streams.
pub trait HarnessStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> HarnessStream for T {}

/// Type-erased [`HarnessStream`] handle.
pub type BoxedStream = Box<dyn HarnessStream>;

/// Combines separate `AsyncRead` and `AsyncWrite` halves into a single [`HarnessStream`].
#[derive(Debug)]
pub struct CombinedStream<R, W> {
    reader: R,
    writer: W,
}

impl<R, W> CombinedStream<R, W> {
    #[must_use]
    pub const fn new(reader: R, writer: W) -> Self {
        Self { reader, writer }
    }
}

impl<R: AsyncRead + Unpin, W: Unpin> AsyncRead for CombinedStream<R, W> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.reader).poll_read(cx, buf)
    }
}

impl<R: Unpin, W: AsyncWrite + Unpin> AsyncWrite for CombinedStream<R, W> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.writer).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.writer).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.writer).poll_shutdown(cx)
    }
}

/// Convenience alias for a local child process's stdio pair.
pub type ChildProcessStream = CombinedStream<ChildStdout, ChildStdin>;

/// Unified trait implemented by all 7 external agent harness drivers.
pub trait ProviderDriver: Send + Sync {
    /// Canonical driver kind identifier.
    fn kind(&self) -> ProviderDriverKind;

    /// Capabilities advertised by this driver.
    fn capabilities(&self) -> ProviderCapabilities;

    /// Builds command-line arguments for spawning a local binary with the given options.
    fn build_launch_args(&self, options: &HarnessOptions) -> Vec<String>;

    /// Executes a full session turn over any bidirectional [`HarnessStream`],
    /// streaming normalized [`DriverEvent`]s to `events`.
    fn run_turn<'a>(
        &'a self,
        stream: &'a mut dyn HarnessStream,
        request: &'a TurnRequest,
        events: mpsc::Sender<DriverEvent>,
    ) -> BoxFuture<'a, Result<(), HarnessError>>;

    /// Encodes a tool approval decision in this driver's native wire protocol.
    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError>;

    /// Encodes a turn interrupt / cancel frame in this driver's native wire protocol.
    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError>;

    /// Parses a single wire-protocol JSON line into zero or more normalized [`DriverEvent`]s.
    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError>;
}

/// Writes a single NDJSON line using SIMD `sonic-rs` serialization and flushes the stream.
pub async fn write_json_line(
    stream: &mut dyn HarnessStream,
    value: &serde_json::Value,
) -> Result<(), HarnessError> {
    let mut encoded = sonic_rs::to_vec(value).map_err(|e| HarnessError::Protocol {
        driver: "ndjson".to_owned(),
        message: format!("sonic-rs encode error: {e}"),
    })?;
    encoded.push(b'\n');
    stream.write_all(&encoded).await?;
    stream.flush().await?;
    Ok(())
}

/// Runs a standard NDJSON request/event loop over a [`HarnessStream`] using SIMD `memchr` framing
/// until `TurnCompleted`, `TurnFailed`, or EOF.
pub async fn pump_ndjson_events(
    driver: &dyn ProviderDriver,
    stream: &mut dyn HarnessStream,
    events: &mpsc::Sender<DriverEvent>,
) -> Result<(), HarnessError> {
    let mut framer = NdjsonFramer::default();
    while let Some(frame) = framer.next_line(stream).await? {
        let Ok(trimmed) = std::str::from_utf8(&frame) else {
            continue;
        };
        let parsed = driver.parse_line(trimmed)?;
        let mut done = false;
        for ev in parsed {
            if matches!(
                ev,
                DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. }
            ) {
                done = true;
            }
            if events.send(ev).await.is_err() {
                return Ok(());
            }
        }
        if done {
            break;
        }
    }
    Ok(())
}

/// Snapshot of a prewarmed or reconfigured harness driver launch configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverConfig {
    pub options: HarnessOptions,
    pub launch_args: Vec<String>,
    pub prewarmed: bool,
    pub revision: u64,
}

/// Prewarmed driver handle supporting lock-free atomic in-place reconfiguration via `ArcSwap`.
pub struct DriverHandle {
    driver: Arc<dyn ProviderDriver>,
    config: ArcSwap<DriverConfig>,
}

impl std::fmt::Debug for DriverHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DriverHandle")
            .field("kind", &self.driver.kind())
            .field("config", &self.config())
            .finish()
    }
}

impl DriverHandle {
    /// Prewarms a driver by computing its initial launch arguments eagerly.
    #[must_use]
    pub fn prewarm(driver: Arc<dyn ProviderDriver>, options: HarnessOptions) -> Self {
        let launch_args = driver.build_launch_args(&options);
        Self {
            driver,
            config: ArcSwap::from_pointee(DriverConfig {
                options,
                launch_args,
                prewarmed: true,
                revision: 1,
            }),
        }
    }

    /// Reconfigures the driver in place without tearing down the underlying handle.
    pub fn reconfigure(&self, options: HarnessOptions) -> DriverConfig {
        let launch_args = self.driver.build_launch_args(&options);
        let prev = self.config.load();
        let next = DriverConfig {
            options,
            launch_args,
            prewarmed: true,
            revision: prev.revision + 1,
        };
        self.config.store(Arc::new(next.clone()));
        next
    }

    /// Returns a lock-free snapshot of the current driver configuration.
    #[must_use]
    pub fn config(&self) -> DriverConfig {
        (**self.config.load()).clone()
    }

    /// Returns the underlying driver kind.
    #[must_use]
    pub fn kind(&self) -> ProviderDriverKind {
        self.driver.kind()
    }

    /// Returns a reference to the underlying [`ProviderDriver`].
    #[must_use]
    pub fn driver(&self) -> &Arc<dyn ProviderDriver> {
        &self.driver
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::drivers::ClaudeDriver;

    #[test]
    fn driver_handle_prewarms_and_reconfigures_in_place() {
        let driver: Arc<dyn ProviderDriver> = Arc::new(ClaudeDriver::new());
        let initial = HarnessOptions {
            model: Some("claude-sonnet-4-6".to_owned()),
            ..HarnessOptions::default()
        };
        let handle = DriverHandle::prewarm(driver, initial);
        assert!(handle.config().prewarmed);
        assert_eq!(handle.config().revision, 1);

        let updated = HarnessOptions {
            model: Some("claude-opus-4-6".to_owned()),
            ..HarnessOptions::default()
        };
        let cfg = handle.reconfigure(updated);
        assert_eq!(cfg.revision, 2);
        assert_eq!(cfg.options.model.as_deref(), Some("claude-opus-4-6"));
        assert!(cfg.launch_args.iter().any(|a| a == "claude-opus-4-6"));
    }
}
