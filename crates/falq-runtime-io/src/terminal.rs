//! PTY terminal engine built on `portable-pty` and zero-alloc `vte::Parser`
//! (NOT `alacritty_terminal`).
//!
//! Features:
//! - Zero-alloc `vte::Parser` ANSI/VT state machine tracking window title (OSC 0/2),
//!   working directory (OSC 7), alt-screen (`CSI ? 1049 h/l` / `47`), and bell (`BEL`).
//! - VT-safe & UTF-8-safe ring-buffer history truncation (never slices mid-escape sequence
//!   or mid-UTF-8 codepoint).
//! - `expectedPid` CAS guards on `write`, `resize`, and `close` so stale requests never
//!   corrupt a restarted terminal session.
//! - Single-viewer terminal query reply election (`query_reply_owner`).
//! - Live output & metadata streaming over `falq_realtime::Hub`.
//! - All 7 `terminal.*` RPCs (`open`, `attach`, `observe`, `write`, `resize`, `clear`, `close`)
//!   plus `subscribeTerminalMetadata`, `restart`, and `list` helpers.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use falq_realtime::{Hub, Subscription};
use falq_types::{DomainError, TerminalId, ThreadId};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

/// Default retained PTY ring-buffer capacity per terminal (512 KiB).
pub const DEFAULT_HISTORY_MAX_BYTES: usize = 512 * 1024;
/// Default terminal column width.
pub const DEFAULT_COLS: u16 = 120;
/// Default terminal row height.
pub const DEFAULT_ROWS: u16 = 32;

/// Zero-alloc `vte::Perform` state tracker for a PTY stream.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TerminalVtState {
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub alt_screen: bool,
    pub bell_count: u64,
    pub last_bell_ms: Option<u64>,
}

struct VtTracker<'a> {
    state: &'a mut TerminalVtState,
    dirty: bool,
}

impl vte::Perform for VtTracker<'_> {
    fn execute(&mut self, byte: u8) {
        if byte == 0x07 {
            self.state.bell_count = self.state.bell_count.saturating_add(1);
            self.state.last_bell_ms = Some(now_ms());
            self.dirty = true;
        }
    }

    fn csi_dispatch(
        &mut self,
        params: &vte::Params,
        intermediates: &[u8],
        _ignore: bool,
        action: char,
    ) {
        if intermediates == *b"?" && (action == 'h' || action == 'l') {
            for param in params.iter() {
                if let Some(&code) = param.first()
                    && matches!(code, 47 | 1047 | 1049)
                {
                    let enter = action == 'h';
                    if self.state.alt_screen != enter {
                        self.state.alt_screen = enter;
                        self.dirty = true;
                    }
                }
            }
        }
    }

    fn osc_dispatch(&mut self, params: &[&[u8]], _bell_terminated: bool) {
        if params.len() < 2 {
            return;
        }
        match params[0] {
            b"0" | b"2" => {
                if let Ok(title) = std::str::from_utf8(params[1]) {
                    let owned = title.to_owned();
                    if self.state.title.as_deref() != Some(owned.as_str()) {
                        self.state.title = Some(owned);
                        self.dirty = true;
                    }
                }
            }
            b"7" => {
                if let Ok(raw_uri) = std::str::from_utf8(params[1])
                    && let Some(path) = parse_osc7_cwd(raw_uri)
                    && self.state.cwd.as_deref() != Some(path.as_str())
                {
                    self.state.cwd = Some(path);
                    self.dirty = true;
                }
            }
            _ => {}
        }
    }
}

/// Parses an OSC 7 `file://host/path` URI into a decoded local filesystem path.
#[must_use]
pub fn parse_osc7_cwd(raw_uri: &str) -> Option<String> {
    let trimmed = raw_uri.trim();
    if let Ok(parsed) = url::Url::parse(trimmed)
        && parsed.scheme() == "file"
    {
        return parsed.to_file_path().ok().map(|p| p.to_string_lossy().into_owned());
    }
    if trimmed.starts_with('/') {
        return Some(trimmed.to_owned());
    }
    None
}

/// VT-safe and UTF-8-safe ring buffer for terminal scrollback history.
///
/// When truncating older bytes to stay within `max_bytes`, this buffer ALWAYS
/// advances past any partial UTF-8 continuation bytes and past any incomplete
/// ANSI/VT escape sequence (CSI/OSC/DCS/ESC) so replaying the buffer to a client
/// never corrupts its terminal parser state.
#[derive(Clone, Debug)]
pub struct VtSafeRingBuffer {
    buf: Vec<u8>,
    max_bytes: usize,
    total_written: u64,
    truncated: bool,
}

impl VtSafeRingBuffer {
    /// Creates a new ring buffer capped at `max_bytes`.
    #[must_use]
    pub fn new(max_bytes: usize) -> Self {
        Self {
            buf: Vec::new(),
            max_bytes: max_bytes.max(1024),
            total_written: 0,
            truncated: false,
        }
    }

    /// Appends raw PTY output bytes and truncates safely if over capacity.
    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
        self.total_written = self.total_written.saturating_add(data.len() as u64);
        if self.buf.len() > self.max_bytes {
            let target_drop = self.buf.len() - self.max_bytes;
            let safe_cut = find_vt_safe_boundary(&self.buf, target_drop);
            if safe_cut > 0 {
                self.buf.drain(..safe_cut);
                self.truncated = true;
            }
        }
    }

    /// Clears all buffered history while keeping `total_written` monotonic.
    pub fn clear(&mut self) {
        self.buf.clear();
        self.truncated = false;
    }

    /// Returns the retained history as lossy UTF-8.
    #[must_use]
    pub fn as_utf8_lossy(&self) -> String {
        String::from_utf8_lossy(&self.buf).into_owned()
    }

    /// Returns the raw retained byte slice.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        &self.buf
    }

    /// Returns whether older bytes have been dropped since creation/clear.
    #[must_use]
    pub const fn was_truncated(&self) -> bool {
        self.truncated
    }

    /// Returns cumulative bytes written to this terminal session.
    #[must_use]
    pub const fn total_written(&self) -> u64 {
        self.total_written
    }
}

/// Finds the earliest index `>= min_offset` that is:
/// 1. Not inside a multi-byte UTF-8 sequence (not a continuation byte `0x80..=0xBF`), and
/// 2. Not inside an ESC/CSI/OSC/DCS control sequence.
#[must_use]
pub fn find_vt_safe_boundary(buf: &[u8], min_offset: usize) -> usize {
    if min_offset >= buf.len() {
        return buf.len();
    }
    let mut i = min_offset;

    // 1. If we landed inside an escape sequence starting before min_offset, advance to its end.
    let lookback_start = min_offset.saturating_sub(256);
    if let Some(esc_rel) = buf[lookback_start..min_offset].iter().rposition(|&b| b == 0x1B) {
        let esc_pos = lookback_start + esc_rel;
        if let Some(seq_end) = escape_sequence_end(&buf[esc_pos..]) {
            let abs_end = esc_pos + seq_end;
            if abs_end > i {
                i = abs_end.min(buf.len());
            }
        } else {
            // Incomplete sequence still open at end of buffer — don't split inside it.
            return esc_pos;
        }
    }

    // 2. Skip any UTF-8 continuation bytes (0b10xxxxxx).
    while i < buf.len() && (buf[i] & 0xC0) == 0x80 {
        i += 1;
    }

    i.min(buf.len())
}

/// Returns the byte length past the ESC sequence starting at `slice[0] == 0x1B`,
/// or `None` if the sequence is incomplete.
fn escape_sequence_end(slice: &[u8]) -> Option<usize> {
    if slice.len() < 2 || slice[0] != 0x1B {
        return None;
    }
    match slice[1] {
        // CSI: ESC [ ... (final byte 0x40..=0x7E)
        b'[' => {
            for (idx, &b) in slice.iter().enumerate().skip(2) {
                if (0x40..=0x7E).contains(&b) {
                    return Some(idx + 1);
                }
            }
            None
        }
        // OSC: ESC ] ... (BEL 0x07 or ST ESC \)
        b']' | b'P' | b'^' | b'_' => {
            let mut idx = 2usize;
            while idx < slice.len() {
                if slice[idx] == 0x07 {
                    return Some(idx + 1);
                }
                if slice[idx] == 0x1B && slice.get(idx + 1) == Some(&b'\\') {
                    return Some(idx + 2);
                }
                idx += 1;
            }
            None
        }
        // Two-byte ESC sequence (e.g. ESC M, ESC c, ESC 7, ESC 8)
        _ => Some(2),
    }
}

/// Runtime status of a PTY terminal session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum TerminalStatus {
    Running,
    Exited,
    Closed,
}

/// Snapshot metadata emitted over `terminal.open`, `terminal.attach`, `terminal.observe`,
/// and `subscribeTerminalMetadata`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
    pub session_generation: String,
    pub pid: Option<u32>,
    pub status: TerminalStatus,
    pub exit_code: Option<i32>,
    pub cols: u16,
    pub rows: u16,
    pub cwd: String,
    pub title: Option<String>,
    pub label: Option<String>,
    pub alt_screen: bool,
    pub bell_count: u64,
    pub query_reply_owner: Option<String>,
    pub history: String,
    pub history_truncated: bool,
    pub total_written_bytes: u64,
    pub updated_at_ms: u64,
}

/// Lightweight metadata event published on `terminal:metadata`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalMetadataEvent {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
    pub session_generation: String,
    pub pid: Option<u32>,
    pub status: TerminalStatus,
    pub title: Option<String>,
    pub cwd: String,
    pub alt_screen: bool,
    pub bell_count: u64,
    pub exit_code: Option<i32>,
    pub query_reply_owner: Option<String>,
    pub updated_at_ms: u64,
}

/// Live PTY event published on `terminal:{thread_id}:{terminal_id}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TerminalStreamEvent {
    Output {
        thread_id: ThreadId,
        terminal_id: TerminalId,
        pid: Option<u32>,
        data: String,
    },
    Cleared {
        thread_id: ThreadId,
        terminal_id: TerminalId,
        pid: Option<u32>,
    },
    Exited {
        thread_id: ThreadId,
        terminal_id: TerminalId,
        pid: Option<u32>,
        exit_code: Option<i32>,
    },
    Metadata {
        metadata: TerminalMetadataEvent,
    },
}

/// Request for `terminal.open`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenInput {
    pub thread_id: ThreadId,
    pub terminal_id: Option<TerminalId>,
    pub cwd: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub shell: Option<String>,
    pub label: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

/// Request for `terminal.attach` / `terminal.observe`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAttachInput {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
    pub viewer_id: String,
    pub cursor_epoch: Option<String>,
    pub cursor_offset: Option<u64>,
}

/// Result of `terminal.attach` / `terminal.observe`.
#[derive(Debug)]
pub struct TerminalAttachHandle {
    pub snapshot: TerminalSnapshot,
    pub elected_query_reply_owner: bool,
    pub subscription: Subscription,
}

/// Request for `terminal.write` with optional `expectedPid` CAS guard.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteInput {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
    pub data: String,
    pub expected_pid: Option<u32>,
}

/// Request for `terminal.resize` with optional `expectedPid` CAS guard.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeInput {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
    pub cols: u16,
    pub rows: u16,
    pub expected_pid: Option<u32>,
}

/// Request for `terminal.clear`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalClearInput {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
}

/// Request for `terminal.close` with optional `expectedPid` CAS guard.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseInput {
    pub thread_id: ThreadId,
    pub terminal_id: TerminalId,
    pub expected_pid: Option<u32>,
}

/// Shared mutable state for one terminal session.
struct TerminalShared {
    status: TerminalStatus,
    exit_code: Option<i32>,
    cols: u16,
    rows: u16,
    label: Option<String>,
    vt: TerminalVtState,
    history: VtSafeRingBuffer,
    query_reply_owner: Option<String>,
    updated_at_ms: u64,
}

struct TerminalSession {
    thread_id: ThreadId,
    terminal_id: TerminalId,
    session_generation: String,
    pid: Option<u32>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    shared: Arc<Mutex<TerminalShared>>,
}

impl TerminalSession {
    fn snapshot(&self) -> Result<TerminalSnapshot, DomainError> {
        let guard = self
            .shared
            .lock()
            .map_err(|_| DomainError::Internal("terminal state mutex poisoned".to_owned()))?;
        Ok(TerminalSnapshot {
            thread_id: self.thread_id.clone(),
            terminal_id: self.terminal_id.clone(),
            session_generation: self.session_generation.clone(),
            pid: self.pid,
            status: guard.status,
            exit_code: guard.exit_code,
            cols: guard.cols,
            rows: guard.rows,
            cwd: guard.vt.cwd.clone().unwrap_or_default(),
            title: guard.vt.title.clone(),
            label: guard.label.clone(),
            alt_screen: guard.vt.alt_screen,
            bell_count: guard.vt.bell_count,
            query_reply_owner: guard.query_reply_owner.clone(),
            history: guard.history.as_utf8_lossy(),
            history_truncated: guard.history.was_truncated(),
            total_written_bytes: guard.history.total_written(),
            updated_at_ms: guard.updated_at_ms,
        })
    }

    fn metadata_event(&self) -> Result<TerminalMetadataEvent, DomainError> {
        let guard = self
            .shared
            .lock()
            .map_err(|_| DomainError::Internal("terminal state mutex poisoned".to_owned()))?;
        Ok(TerminalMetadataEvent {
            thread_id: self.thread_id.clone(),
            terminal_id: self.terminal_id.clone(),
            session_generation: self.session_generation.clone(),
            pid: self.pid,
            status: guard.status,
            title: guard.vt.title.clone(),
            cwd: guard.vt.cwd.clone().unwrap_or_default(),
            alt_screen: guard.vt.alt_screen,
            bell_count: guard.vt.bell_count,
            exit_code: guard.exit_code,
            query_reply_owner: guard.query_reply_owner.clone(),
            updated_at_ms: guard.updated_at_ms,
        })
    }

    fn check_expected_pid(&self, expected_pid: Option<u32>, op: &str) -> Result<(), DomainError> {
        if let Some(expected) = expected_pid
            && self.pid != Some(expected)
        {
            return Err(DomainError::Conflict {
                code: "terminal_pid_mismatch",
                reason: "expected_pid_mismatch",
                message: format!(
                    "{op} rejected: expected pid {expected}, active pid is {:?}",
                    self.pid
                ),
            });
        }
        Ok(())
    }
}

/// Manages all live PTY terminal sessions and streams events through [`falq_realtime::Hub`].
pub struct TerminalManager {
    hub: Arc<Hub>,
    sessions: Mutex<HashMap<(String, String), Arc<TerminalSession>>>,
    history_max_bytes: usize,
}

impl std::fmt::Debug for TerminalManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.sessions.lock().map(|m| m.len()).unwrap_or(0);
        f.debug_struct("TerminalManager")
            .field("active_sessions", &count)
            .field("history_max_bytes", &self.history_max_bytes)
            .finish()
    }
}

impl TerminalManager {
    /// Creates a new [`TerminalManager`] streaming over `hub`.
    #[must_use]
    pub fn new(hub: Arc<Hub>) -> Self {
        Self {
            hub,
            sessions: Mutex::new(HashMap::new()),
            history_max_bytes: DEFAULT_HISTORY_MAX_BYTES,
        }
    }

    /// Canonical realtime channel for a terminal's live output/events.
    #[must_use]
    pub fn stream_channel(thread_id: &str, terminal_id: &str) -> String {
        format!("terminal:{thread_id}:{terminal_id}")
    }

    /// Canonical realtime channel for `subscribeTerminalMetadata`.
    #[must_use]
    pub fn metadata_channel() -> &'static str {
        "terminal:metadata"
    }

    /// `terminal.open`: spawns a real OS PTY shell session using `portable-pty` and starts
    /// a background reader thread feeding the zero-alloc `vte::Parser`.
    pub fn open(&self, input: TerminalOpenInput) -> Result<TerminalSnapshot, DomainError> {
        let terminal_id = input.terminal_id.unwrap_or_else(TerminalId::generate);
        let key = (input.thread_id.to_string(), terminal_id.to_string());
        if let Ok(map) = self.sessions.lock()
            && let Some(existing) = map.get(&key)
        {
            return existing.snapshot();
        }

        let cols = input.cols.unwrap_or(DEFAULT_COLS).clamp(10, 500);
        let rows = input.rows.unwrap_or(DEFAULT_ROWS).clamp(4, 200);
        let cwd = input
            .cwd
            .clone()
            .filter(|c| !c.trim().is_empty())
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .unwrap_or_else(|_| PathBuf::from("/"))
                    .to_string_lossy()
                    .into_owned()
            });

        let shell = input
            .shell
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| {
                if cfg!(windows) {
                    "cmd.exe".to_owned()
                } else {
                    "/bin/sh".to_owned()
                }
            });

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| DomainError::Internal(format!("openpty failed: {e}")))?;

        let mut cmd = CommandBuilder::new(&shell);
        cmd.cwd(&cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        for (k, v) in input.env {
            cmd.env(k, v);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| DomainError::Internal(format!("spawn shell '{shell}' failed: {e}")))?;
        drop(pair.slave);

        let pid = child.process_id();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| DomainError::Internal(format!("clone PTY reader failed: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| DomainError::Internal(format!("take PTY writer failed: {e}")))?;

        let session_generation = Uuid::new_v4().simple().to_string();
        let shared = Arc::new(Mutex::new(TerminalShared {
            status: TerminalStatus::Running,
            exit_code: None,
            cols,
            rows,
            label: input.label,
            vt: TerminalVtState {
                title: None,
                cwd: Some(cwd.clone()),
                alt_screen: false,
                bell_count: 0,
                last_bell_ms: None,
            },
            history: VtSafeRingBuffer::new(self.history_max_bytes),
            query_reply_owner: None,
            updated_at_ms: now_ms(),
        }));

        let session = Arc::new(TerminalSession {
            thread_id: input.thread_id.clone(),
            terminal_id: terminal_id.clone(),
            session_generation: session_generation.clone(),
            pid,
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            shared: Arc::clone(&shared),
        });

        {
            let mut map = self
                .sessions
                .lock()
                .map_err(|_| DomainError::Internal("terminal registry poisoned".to_owned()))?;
            map.insert(key, Arc::clone(&session));
        }

        // Spawn OS reader thread pumping PTY output through zero-alloc `vte::Parser` -> `Hub`.
        let hub = Arc::clone(&self.hub);
        let thread_id_bg = input.thread_id.clone();
        let terminal_id_bg = terminal_id.clone();
        let gen_bg = session_generation;
        let stream_chan = Self::stream_channel(&thread_id_bg, &terminal_id_bg);
        let spawn_res = std::thread::Builder::new()
            .name(format!("falq-pty-{}", &terminal_id_bg.as_str()[..terminal_id_bg.len().min(8)]))
            .spawn(move || {
                let mut parser = vte::Parser::new();
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let chunk = &buf[..n];
                            let mut meta_event = None;
                            if let Ok(mut guard) = shared.lock() {
                                let mut tracker = VtTracker {
                                    state: &mut guard.vt,
                                    dirty: false,
                                };
                                parser.advance(&mut tracker, chunk);
                                let dirty = tracker.dirty;
                                guard.history.push(chunk);
                                guard.updated_at_ms = now_ms();
                                if dirty {
                                    meta_event = Some(TerminalMetadataEvent {
                                        thread_id: thread_id_bg.clone(),
                                        terminal_id: terminal_id_bg.clone(),
                                        session_generation: gen_bg.clone(),
                                        pid,
                                        status: guard.status,
                                        title: guard.vt.title.clone(),
                                        cwd: guard.vt.cwd.clone().unwrap_or_default(),
                                        alt_screen: guard.vt.alt_screen,
                                        bell_count: guard.vt.bell_count,
                                        exit_code: guard.exit_code,
                                        query_reply_owner: guard.query_reply_owner.clone(),
                                        updated_at_ms: guard.updated_at_ms,
                                    });
                                }
                            }
                            let text = String::from_utf8_lossy(chunk).into_owned();
                            let _ = hub.publish(
                                &stream_chan,
                                "output",
                                &TerminalStreamEvent::Output {
                                    thread_id: thread_id_bg.clone(),
                                    terminal_id: terminal_id_bg.clone(),
                                    pid,
                                    data: text,
                                },
                            );
                            if let Some(meta) = meta_event {
                                let _ = hub.publish(Self::metadata_channel(), "metadata", &meta);
                            }
                        }
                        Err(_) => break,
                    }
                }
                let mut exit_meta = None;
                if let Ok(mut guard) = shared.lock() {
                    if guard.status == TerminalStatus::Running {
                        guard.status = TerminalStatus::Exited;
                    }
                    guard.updated_at_ms = now_ms();
                    exit_meta = Some(TerminalMetadataEvent {
                        thread_id: thread_id_bg.clone(),
                        terminal_id: terminal_id_bg.clone(),
                        session_generation: gen_bg,
                        pid,
                        status: guard.status,
                        title: guard.vt.title.clone(),
                        cwd: guard.vt.cwd.clone().unwrap_or_default(),
                        alt_screen: guard.vt.alt_screen,
                        bell_count: guard.vt.bell_count,
                        exit_code: guard.exit_code,
                        query_reply_owner: guard.query_reply_owner.clone(),
                        updated_at_ms: guard.updated_at_ms,
                    });
                }
                let _ = hub.publish(
                    &stream_chan,
                    "exited",
                    &TerminalStreamEvent::Exited {
                        thread_id: thread_id_bg,
                        terminal_id: terminal_id_bg,
                        pid,
                        exit_code: None,
                    },
                );
                if let Some(meta) = exit_meta {
                    let _ = hub.publish(Self::metadata_channel(), "metadata", &meta);
                }
            });
        if let Err(e) = spawn_res {
            tracing::warn!(error = %e, "failed to spawn PTY reader thread");
        }

        let meta = session.metadata_event()?;
        let _ = self.hub.publish(Self::metadata_channel(), "metadata", &meta);
        session.snapshot()
    }

    /// `terminal.attach`: attaches as an interactive viewer, electing this viewer as the
    /// single `query_reply_owner` if none is currently elected.
    pub fn attach(&self, input: TerminalAttachInput) -> Result<TerminalAttachHandle, DomainError> {
        let session = self.get_session(&input.thread_id, &input.terminal_id)?;
        let mut elected = false;
        if let Ok(mut guard) = session.shared.lock()
            && guard.query_reply_owner.is_none()
        {
            guard.query_reply_owner = Some(input.viewer_id.clone());
            guard.updated_at_ms = now_ms();
            elected = true;
        }
        let channel = Self::stream_channel(&input.thread_id, &input.terminal_id);
        let subscription = self.hub.subscribe(
            &channel,
            input.cursor_epoch.as_deref(),
            input.cursor_offset,
        );
        if elected {
            let meta = session.metadata_event()?;
            let _ = self.hub.publish(Self::metadata_channel(), "metadata", &meta);
        }
        Ok(TerminalAttachHandle {
            snapshot: session.snapshot()?,
            elected_query_reply_owner: elected,
            subscription,
        })
    }

    /// `terminal.observe`: read-only observation stream (never steals `query_reply_owner`).
    pub fn observe(&self, input: TerminalAttachInput) -> Result<TerminalAttachHandle, DomainError> {
        let session = self.get_session(&input.thread_id, &input.terminal_id)?;
        let channel = Self::stream_channel(&input.thread_id, &input.terminal_id);
        let subscription = self.hub.subscribe(
            &channel,
            input.cursor_epoch.as_deref(),
            input.cursor_offset,
        );
        Ok(TerminalAttachHandle {
            snapshot: session.snapshot()?,
            elected_query_reply_owner: false,
            subscription,
        })
    }

    /// Releases `query_reply_owner` when an interactive viewer disconnects.
    pub fn release_query_reply_owner(
        &self,
        thread_id: &ThreadId,
        terminal_id: &TerminalId,
        viewer_id: &str,
    ) -> Result<(), DomainError> {
        let session = self.get_session(thread_id, terminal_id)?;
        let mut released = false;
        if let Ok(mut guard) = session.shared.lock()
            && guard.query_reply_owner.as_deref() == Some(viewer_id)
        {
            guard.query_reply_owner = None;
            guard.updated_at_ms = now_ms();
            released = true;
        }
        if released {
            let meta = session.metadata_event()?;
            let _ = self.hub.publish(Self::metadata_channel(), "metadata", &meta);
        }
        Ok(())
    }

    /// `terminal.write`: writes UTF-8 bytes into the PTY with optional `expectedPid` CAS guard.
    pub fn write(&self, input: TerminalWriteInput) -> Result<(), DomainError> {
        let session = self.get_session(&input.thread_id, &input.terminal_id)?;
        session.check_expected_pid(input.expected_pid, "terminal.write")?;
        let mut writer = session
            .writer
            .lock()
            .map_err(|_| DomainError::Internal("terminal writer mutex poisoned".to_owned()))?;
        writer
            .write_all(input.data.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|e| DomainError::Internal(format!("PTY write failed: {e}")))
    }

    /// `terminal.resize`: resizes the PTY grid with optional `expectedPid` CAS guard.
    pub fn resize(&self, input: TerminalResizeInput) -> Result<TerminalSnapshot, DomainError> {
        let session = self.get_session(&input.thread_id, &input.terminal_id)?;
        session.check_expected_pid(input.expected_pid, "terminal.resize")?;
        let cols = input.cols.clamp(10, 500);
        let rows = input.rows.clamp(4, 200);
        {
            let master = session
                .master
                .lock()
                .map_err(|_| DomainError::Internal("terminal master mutex poisoned".to_owned()))?;
            master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| DomainError::Internal(format!("PTY resize failed: {e}")))?;
        }
        if let Ok(mut guard) = session.shared.lock() {
            guard.cols = cols;
            guard.rows = rows;
            guard.updated_at_ms = now_ms();
        }
        session.snapshot()
    }

    /// `terminal.clear`: clears the VT-safe scrollback ring buffer and emits a `Cleared` event.
    pub fn clear(&self, input: TerminalClearInput) -> Result<(), DomainError> {
        let session = self.get_session(&input.thread_id, &input.terminal_id)?;
        if let Ok(mut guard) = session.shared.lock() {
            guard.history.clear();
            guard.updated_at_ms = now_ms();
        }
        let channel = Self::stream_channel(&input.thread_id, &input.terminal_id);
        let _ = self.hub.publish(
            &channel,
            "cleared",
            &TerminalStreamEvent::Cleared {
                thread_id: input.thread_id,
                terminal_id: input.terminal_id,
                pid: session.pid,
            },
        );
        Ok(())
    }

    /// `terminal.close`: kills the child process and removes the session with optional `expectedPid` CAS guard.
    pub fn close(&self, input: TerminalCloseInput) -> Result<(), DomainError> {
        let session = self.get_session(&input.thread_id, &input.terminal_id)?;
        session.check_expected_pid(input.expected_pid, "terminal.close")?;
        {
            let mut map = self
                .sessions
                .lock()
                .map_err(|_| DomainError::Internal("terminal registry poisoned".to_owned()))?;
            map.remove(&(input.thread_id.to_string(), input.terminal_id.to_string()));
        }
        if let Ok(mut child) = session.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Ok(mut guard) = session.shared.lock() {
            guard.status = TerminalStatus::Closed;
            guard.updated_at_ms = now_ms();
        }
        let meta = session.metadata_event()?;
        let _ = self.hub.publish(Self::metadata_channel(), "metadata", &meta);
        Ok(())
    }

    /// Restarts an existing terminal session (kills old PID, opens fresh PTY with same ID & cwd).
    pub fn restart(&self, input: TerminalOpenInput) -> Result<TerminalSnapshot, DomainError> {
        if let Some(ref tid) = input.terminal_id {
            let _ = self.close(TerminalCloseInput {
                thread_id: input.thread_id.clone(),
                terminal_id: tid.clone(),
                expected_pid: None,
            });
        }
        self.open(input)
    }

    /// Lists all active terminal snapshots, optionally filtered by `thread_id`.
    pub fn list(&self, thread_id: Option<&ThreadId>) -> Result<Vec<TerminalSnapshot>, DomainError> {
        let sessions: Vec<Arc<TerminalSession>> = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| DomainError::Internal("terminal registry poisoned".to_owned()))?;
            map.values()
                .filter(|s| thread_id.is_none_or(|t| &s.thread_id == t))
                .cloned()
                .collect()
        };
        let mut out = Vec::with_capacity(sessions.len());
        for s in sessions {
            out.push(s.snapshot()?);
        }
        Ok(out)
    }

    /// `subscribeTerminalMetadata`: subscribes to global terminal metadata updates.
    #[must_use]
    pub fn subscribe_metadata(
        &self,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        self.hub
            .subscribe(Self::metadata_channel(), cursor_epoch, cursor_offset)
    }

    fn get_session(
        &self,
        thread_id: &ThreadId,
        terminal_id: &TerminalId,
    ) -> Result<Arc<TerminalSession>, DomainError> {
        let map = self
            .sessions
            .lock()
            .map_err(|_| DomainError::Internal("terminal registry poisoned".to_owned()))?;
        map.get(&(thread_id.to_string(), terminal_id.to_string()))
            .cloned()
            .ok_or_else(|| DomainError::NotFound {
                resource: "terminal",
                id: terminal_id.to_string(),
                code: "terminal_not_found",
            })
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
