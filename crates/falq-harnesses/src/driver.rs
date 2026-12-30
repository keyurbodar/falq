//! Unified [`ProviderDriver`] trait over `AsyncRead + AsyncWrite + Unpin + Send`.
//!
//! Because drivers speak exclusively through a [`HarnessStream`], the exact same wire-protocol
//! parser and session state machine drives:
//! - Local child processes (`tokio::process::{ChildStdin, ChildStdout}` via [`ChildProcessStream`])
//! - Remote `falq-node` QUIC bi-streams (`tokio::io::{AsyncRead, AsyncWrite}` via any implementor)
//! - Deterministic in-memory `tokio::io::duplex` streams for zero-flake protocol tests.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use falq_types::ports::BoxFuture;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::mpsc;

use crate::error::HarnessError;
use crate::types::{
    ApprovalDecision, DriverEvent, HarnessOptions, ProviderCapabilities, ProviderDriverKind,
    TurnRequest,
};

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

/// Writes a single NDJSON line and flushes the stream.
pub async fn write_json_line(
    stream: &mut dyn HarnessStream,
    value: &serde_json::Value,
) -> Result<(), HarnessError> {
    let mut encoded = serde_json::to_vec(value)?;
    encoded.push(b'\n');
    stream.write_all(&encoded).await?;
    stream.flush().await?;
    Ok(())
}

/// Runs a standard NDJSON request/event loop over a [`HarnessStream`] until `TurnCompleted`,
/// `TurnFailed`, or EOF.
pub async fn pump_ndjson_events(
    driver: &dyn ProviderDriver,
    stream: &mut dyn HarnessStream,
    events: &mpsc::Sender<DriverEvent>,
) -> Result<(), HarnessError> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    loop {
        line.clear();
        let bytes_read = reader.read_line(&mut line).await?;
        if bytes_read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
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
