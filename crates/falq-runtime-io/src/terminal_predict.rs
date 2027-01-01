//! Mosh-style conservative local echo predictor and sequenced input deduplicator.
//!
//! - [`EchoPredictor`] speculatively echoes only safe printable ASCII (`0x20..=0x7e`),
//!   disables itself immediately on password / no-echo mode (`set_echo_enabled(false)`)
//!   and control/escape sequences (`\x1b`, `\x03`, `\r`, `\n`, etc.), and rolls back
//!   all unconfirmed predictions on server echo mismatch.
//! - [`InputDeduplicator`] tracks `(client_id, input_seq)` pairs with a bounded sliding
//!   window so replayed WebSocket frames never double-type commands.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

/// Default maximum number of unconfirmed predicted characters held in flight.
pub const DEFAULT_MAX_PENDING_PREDICTIONS: usize = 64;

/// Default sliding-window size for per-client sequence deduplication.
pub const DEFAULT_DEDUP_WINDOW: usize = 256;

/// A single speculatively echoed printable ASCII character.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EchoPrediction {
    pub seq: u64,
    pub col_offset: usize,
    pub ch: char,
}

/// Outcome of reconciling incoming server PTY output against pending predictions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileResult {
    pub confirmed: usize,
    pub rolled_back: usize,
}

/// Mosh-style conservative local echo predictor.
#[derive(Clone, Debug)]
pub struct EchoPredictor {
    echo_enabled: bool,
    pending: VecDeque<EchoPrediction>,
    next_seq: u64,
    max_pending: usize,
    confirmed_count: u64,
    rolled_back_count: u64,
}

impl Default for EchoPredictor {
    fn default() -> Self {
        Self::new()
    }
}

impl EchoPredictor {
    /// Creates a new predictor with echo enabled and [`DEFAULT_MAX_PENDING_PREDICTIONS`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            echo_enabled: true,
            pending: VecDeque::new(),
            next_seq: 1,
            max_pending: DEFAULT_MAX_PENDING_PREDICTIONS,
            confirmed_count: 0,
            rolled_back_count: 0,
        }
    }

    /// Toggles server echo expectation. Disabling immediately purges all pending
    /// predictions so password/secret characters can never leak locally.
    pub fn set_echo_enabled(&mut self, enabled: bool) {
        self.echo_enabled = enabled;
        if !enabled {
            self.pending.clear();
        }
    }

    /// Returns whether speculative local echo is currently enabled.
    #[must_use]
    pub const fn is_echo_enabled(&self) -> bool {
        self.echo_enabled
    }

    /// Returns the currently unconfirmed predictions.
    #[must_use]
    pub const fn pending(&self) -> &VecDeque<EchoPrediction> {
        &self.pending
    }

    /// Total predictions confirmed by matching server echo.
    #[must_use]
    pub const fn confirmed_count(&self) -> u64 {
        self.confirmed_count
    }

    /// Total predictions rolled back due to server echo mismatch.
    #[must_use]
    pub const fn rolled_back_count(&self) -> u64 {
        self.rolled_back_count
    }

    /// Drops all pending predictions without incrementing rollback counters.
    pub fn clear(&mut self) {
        self.pending.clear();
    }

    /// Predicts safe local echo for `input`.
    ///
    /// Returns an empty vector (and clears pending predictions on control/escape sequences)
    /// when echo is disabled (e.g., password prompts) or when `input` contains any
    /// non-printable-ASCII byte (`< 0x20` or `> 0x7e`).
    pub fn predict_input(&mut self, input: &str) -> Vec<EchoPrediction> {
        if !self.echo_enabled || input.is_empty() {
            return Vec::new();
        }

        // Reject any escape, control, newline, or non-ASCII byte conservatively.
        if !input.bytes().all(is_predictable_ascii) {
            self.pending.clear();
            return Vec::new();
        }

        let mut emitted = Vec::with_capacity(input.len());
        for ch in input.chars() {
            if self.pending.len() >= self.max_pending {
                break;
            }
            let seq = self.next_seq;
            self.next_seq = self.next_seq.saturating_add(1);
            let prediction = EchoPrediction {
                seq,
                col_offset: self.pending.len(),
                ch,
            };
            self.pending.push_back(prediction.clone());
            emitted.push(prediction);
        }
        emitted
    }

    /// Reconciles server PTY output against unconfirmed predictions front-to-back.
    ///
    /// Any mismatch immediately rolls back all remaining pending predictions so the
    /// rendered line converges cleanly to authoritative server state.
    pub fn reconcile_server_output(&mut self, server_output: &str) -> ReconcileResult {
        let mut result = ReconcileResult::default();
        for ch in server_output.chars() {
            let Some(front) = self.pending.front() else {
                break;
            };
            if front.ch == ch {
                self.pending.pop_front();
                result.confirmed = result.confirmed.saturating_add(1);
                self.confirmed_count = self.confirmed_count.saturating_add(1);
            } else {
                let rolled = self.pending.len();
                self.pending.clear();
                result.rolled_back = result.rolled_back.saturating_add(rolled);
                self.rolled_back_count = self.rolled_back_count.saturating_add(rolled as u64);
                break;
            }
        }
        result
    }
}

#[inline]
const fn is_predictable_ascii(byte: u8) -> bool {
    matches!(byte, 0x20..=0x7e)
}

#[derive(Clone, Debug)]
struct ClientSeqWindow {
    highest_seq: u64,
    seen: BTreeSet<u64>,
    window: usize,
}

impl ClientSeqWindow {
    fn new(window: usize) -> Self {
        Self {
            highest_seq: 0,
            seen: BTreeSet::new(),
            window: window.max(1),
        }
    }

    fn accept(&mut self, seq: u64) -> bool {
        if seq == 0 {
            return false;
        }
        if self.seen.contains(&seq) {
            return false;
        }
        let min_retained = self.highest_seq.saturating_sub(self.window as u64);
        if self.highest_seq > self.window as u64 && seq <= min_retained {
            return false;
        }
        if seq > self.highest_seq {
            self.highest_seq = seq;
            let cutoff = self.highest_seq.saturating_sub(self.window as u64);
            self.seen.retain(|&s| s > cutoff);
        }
        self.seen.insert(seq)
    }
}

/// Sequenced input deduplicator keyed by `(client_id, input_seq)`.
///
/// Prevents replayed or retried WebSocket frames from double-typing terminal commands.
#[derive(Clone, Debug)]
pub struct InputDeduplicator {
    clients: BTreeMap<String, ClientSeqWindow>,
    window: usize,
    total_seen: usize,
}

impl Default for InputDeduplicator {
    fn default() -> Self {
        Self::new()
    }
}

impl InputDeduplicator {
    /// Creates a new deduplicator with [`DEFAULT_DEDUP_WINDOW`].
    #[must_use]
    pub fn new() -> Self {
        Self::with_window(DEFAULT_DEDUP_WINDOW)
    }

    /// Creates a new deduplicator retaining up to `window` sequence numbers per client.
    #[must_use]
    pub fn with_window(window: usize) -> Self {
        Self {
            clients: BTreeMap::new(),
            window: window.max(1),
            total_seen: 0,
        }
    }

    /// Returns `true` if `(client_id, input_seq)` has not been seen before and records it.
    /// Returns `false` if this frame is a replay/duplicate (or `input_seq == 0`).
    pub fn accept(&mut self, client_id: &str, input_seq: u64) -> bool {
        let entry = self
            .clients
            .entry(client_id.to_owned())
            .or_insert_with(|| ClientSeqWindow::new(self.window));
        if entry.accept(input_seq) {
            self.total_seen = self.total_seen.saturating_add(1);
            true
        } else {
            false
        }
    }

    /// Clears sequence tracking for a disconnected client.
    pub fn reset_client(&mut self, client_id: &str) {
        self.clients.remove(client_id);
    }

    /// Returns the total number of unique frames accepted.
    #[must_use]
    pub const fn total_accepted(&self) -> usize {
        self.total_seen
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn predicts_printable_ascii_and_confirms_server_echo() {
        let mut pred = EchoPredictor::new();
        let emitted = pred.predict_input("ls -la");
        assert_eq!(emitted.len(), 6);
        assert_eq!(pred.pending().len(), 6);

        let r1 = pred.reconcile_server_output("ls ");
        assert_eq!(r1.confirmed, 3);
        assert_eq!(r1.rolled_back, 0);
        assert_eq!(pred.pending().len(), 3);

        let r2 = pred.reconcile_server_output("-la");
        assert_eq!(r2.confirmed, 3);
        assert_eq!(r2.rolled_back, 0);
        assert!(pred.pending().is_empty());
        assert_eq!(pred.confirmed_count(), 6);
    }

    #[test]
    fn password_no_echo_mode_leaks_zero_predictions() {
        let mut pred = EchoPredictor::new();
        let initial = pred.predict_input("su");
        assert_eq!(initial.len(), 2);

        pred.set_echo_enabled(false);
        assert!(pred.pending().is_empty());
        assert!(!pred.is_echo_enabled());

        let secret = pred.predict_input("s3cr3tP@ss!");
        assert!(secret.is_empty());
        assert!(pred.pending().is_empty());
    }

    #[test]
    fn control_and_escape_sequences_disable_prediction_and_clear_pending() {
        let mut pred = EchoPredictor::new();
        for seq in ["\x1b", "\x1b[A", "\x03", "\r", "\n", "\t", "a\nb"] {
            assert_eq!(pred.predict_input("hi").len(), 2);
            let emitted = pred.predict_input(seq);
            assert!(emitted.is_empty(), "expected no prediction for {seq:?}");
            assert!(
                pred.pending().is_empty(),
                "expected pending cleared for {seq:?}"
            );
        }
    }

    #[test]
    fn server_mismatch_rolls_back_cleanly() {
        let mut pred = EchoPredictor::new();
        assert_eq!(pred.predict_input("hello").len(), 5);

        // Server echoes "heX" — 'h' and 'e' match, 'X' mismatches 'l'.
        let r = pred.reconcile_server_output("heX");
        assert_eq!(r.confirmed, 2);
        assert_eq!(r.rolled_back, 3);
        assert!(pred.pending().is_empty());
        assert_eq!(pred.confirmed_count(), 2);
        assert_eq!(pred.rolled_back_count(), 3);
    }

    #[test]
    fn input_deduplicator_blocks_replayed_frames_and_isolates_clients() {
        let mut dedup = InputDeduplicator::with_window(8);
        assert!(!dedup.accept("c1", 0));
        assert!(dedup.accept("c1", 1));
        assert!(!dedup.accept("c1", 1));
        assert!(dedup.accept("c1", 3));
        // Out-of-order frame still within window is accepted once.
        assert!(dedup.accept("c1", 2));
        assert!(!dedup.accept("c1", 2));

        // Different client has independent sequence space.
        assert!(dedup.accept("c2", 1));
        assert!(!dedup.accept("c2", 1));

        // Advance past window — old seqs are rejected.
        assert!(dedup.accept("c1", 20));
        assert!(!dedup.accept("c1", 5));
        assert!(dedup.accept("c1", 19));
        assert_eq!(dedup.total_accepted(), 6);

        dedup.reset_client("c1");
        assert!(dedup.accept("c1", 1));
    }
}
