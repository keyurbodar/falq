//! Fast-open transcript tail slicing and 3-tier delta frame encoding.
//!
//! Provides:
//! - [`opening_tail`]: slices arbitrarily long threads to the most recent 128 parts
//!   with a `has_older_parts` cursor in O(1) slice time.
//! - [`TranscriptFrame`]: 3-tier delta encoding (`TextAppend`, `PartPatch`, `Full`)
//!   minimizing wire payloads during live streaming turns.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::projections::TurnItemRecord;

/// Default number of trailing transcript parts returned on initial thread open.
pub const OPENING_TAIL_LIMIT: usize = 128;

/// Normalized transcript part used by [`TranscriptOpeningTail`] and [`TranscriptFrame`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPart {
    pub part_id: String,
    pub ordinal: i64,
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub payload_json: String,
}

impl From<&TurnItemRecord> for TranscriptPart {
    fn from(item: &TurnItemRecord) -> Self {
        Self {
            part_id: item.item_id.clone(),
            ordinal: item.ordinal,
            kind: item.item_kind.clone(),
            text: item.body_text.clone(),
            status: item.status.clone(),
            payload_json: item.payload_json.clone(),
        }
    }
}

/// Fast-open snapshot of a thread's trailing transcript parts plus pagination cursor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOpeningTail {
    pub thread_id: String,
    pub parts: Vec<TranscriptPart>,
    pub has_older_parts: bool,
    pub oldest_ordinal: Option<i64>,
    pub total_parts: usize,
}

/// Slices a thread's ordered transcript parts to the most recent [`OPENING_TAIL_LIMIT`] (128)
/// parts and reports whether older parts remain behind the cursor.
#[must_use]
pub fn opening_tail(
    thread_id: impl Into<String>,
    parts: &[TranscriptPart],
) -> TranscriptOpeningTail {
    opening_tail_with_limit(thread_id, parts, OPENING_TAIL_LIMIT)
}

/// Slices a thread's ordered transcript parts to at most `limit` trailing parts.
#[must_use]
pub fn opening_tail_with_limit(
    thread_id: impl Into<String>,
    parts: &[TranscriptPart],
    limit: usize,
) -> TranscriptOpeningTail {
    let total_parts = parts.len();
    let keep = limit.max(1);
    if total_parts <= keep {
        return TranscriptOpeningTail {
            thread_id: thread_id.into(),
            parts: parts.to_vec(),
            has_older_parts: false,
            oldest_ordinal: parts.first().map(|p| p.ordinal),
            total_parts,
        };
    }
    let start = total_parts - keep;
    let slice = &parts[start..];
    TranscriptOpeningTail {
        thread_id: thread_id.into(),
        parts: slice.to_vec(),
        has_older_parts: true,
        oldest_ordinal: slice.first().map(|p| p.ordinal),
        total_parts,
    }
}

/// 3-tier delta frame for streaming transcript updates over realtime transports.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "tier", rename_all = "camelCase")]
pub enum TranscriptFrame {
    /// Tier 1 (smallest): appends a text suffix to an existing part.
    TextAppend { part_id: String, delta: String },
    /// Tier 2 (medium): replaces or appends a single changed part.
    PartPatch { part: TranscriptPart },
    /// Tier 3 (fallback): sends the opening tail snapshot for full resynchronization.
    Full {
        thread_id: String,
        parts: Vec<TranscriptPart>,
        has_older_parts: bool,
        oldest_ordinal: Option<i64>,
    },
}

/// Encodes the smallest [`TranscriptFrame`] transforming `prev` into `next`.
///
/// Returns `None` when `prev == next`.
#[must_use]
pub fn encode_transcript_frame(
    thread_id: &str,
    prev: &[TranscriptPart],
    next: &[TranscriptPart],
) -> Option<TranscriptFrame> {
    if prev == next {
        return None;
    }

    if prev.len() == next.len() {
        let mut changed_idx: Option<usize> = None;
        let mut multiple_changes = false;
        for (idx, (a, b)) in prev.iter().zip(next.iter()).enumerate() {
            if a != b {
                if changed_idx.is_some() {
                    multiple_changes = true;
                    break;
                }
                changed_idx = Some(idx);
            }
        }

        if !multiple_changes && let Some(idx) = changed_idx {
            let before = &prev[idx];
            let after = &next[idx];
            let only_text_changed = before.part_id == after.part_id
                && before.ordinal == after.ordinal
                && before.kind == after.kind
                && before.status == after.status
                && before.payload_json == after.payload_json
                && after.text.len() > before.text.len()
                && after.text.starts_with(&before.text);
            if only_text_changed {
                return Some(TranscriptFrame::TextAppend {
                    part_id: after.part_id.clone(),
                    delta: after.text[before.text.len()..].to_owned(),
                });
            }
            return Some(TranscriptFrame::PartPatch {
                part: after.clone(),
            });
        }
    }

    if next.len() == prev.len() + 1 && next[..prev.len()] == *prev {
        return Some(TranscriptFrame::PartPatch {
            part: next[prev.len()].clone(),
        });
    }

    let tail = opening_tail(thread_id, next);
    Some(TranscriptFrame::Full {
        thread_id: tail.thread_id,
        parts: tail.parts,
        has_older_parts: tail.has_older_parts,
        oldest_ordinal: tail.oldest_ordinal,
    })
}

/// Applies a [`TranscriptFrame`] onto an in-memory transcript part slice.
pub fn apply_transcript_frame(state: &mut Vec<TranscriptPart>, frame: &TranscriptFrame) {
    match frame {
        TranscriptFrame::TextAppend { part_id, delta } => {
            if let Some(existing) = state.iter_mut().find(|p| p.part_id == *part_id) {
                existing.text.push_str(delta);
            }
        }
        TranscriptFrame::PartPatch { part } => {
            if let Some(existing) = state.iter_mut().find(|p| p.part_id == part.part_id) {
                *existing = part.clone();
            } else {
                state.push(part.clone());
            }
        }
        TranscriptFrame::Full { parts, .. } => {
            state.clone_from(parts);
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn make_parts(count: usize) -> Vec<TranscriptPart> {
        (0..count)
            .map(|i| TranscriptPart {
                part_id: format!("part_{i:04}"),
                ordinal: i as i64,
                kind: "assistant_text".to_owned(),
                text: format!("Chunk number {i}: hello from the streaming agent harness."),
                status: "completed".to_owned(),
                payload_json: "{}".to_owned(),
            })
            .collect()
    }

    #[test]
    fn opening_tail_slices_1000_parts_to_128_under_1ms() {
        let parts = make_parts(1_000);
        let started = Instant::now();
        let tail = opening_tail("thr_perf", &parts);
        let elapsed = started.elapsed();

        assert_eq!(tail.parts.len(), OPENING_TAIL_LIMIT);
        assert!(tail.has_older_parts);
        assert_eq!(tail.oldest_ordinal, Some(872));
        assert_eq!(tail.total_parts, 1_000);
        assert!(
            elapsed.as_micros() < 1_000,
            "opening_tail took {:?}, expected < 1ms",
            elapsed
        );

        let small = make_parts(12);
        let small_tail = opening_tail("thr_small", &small);
        assert_eq!(small_tail.parts.len(), 12);
        assert!(!small_tail.has_older_parts);
        assert_eq!(small_tail.oldest_ordinal, Some(0));
    }

    #[test]
    fn text_append_is_over_10x_smaller_than_full_and_round_trips() {
        let prev = make_parts(128);
        let mut next = prev.clone();
        next[127].text.push('!');

        let delta_frame = encode_transcript_frame("thr_delta", &prev, &next).unwrap();
        assert!(matches!(delta_frame, TranscriptFrame::TextAppend { .. }));

        let tail = opening_tail("thr_delta", &next);
        let full_frame = TranscriptFrame::Full {
            thread_id: tail.thread_id,
            parts: tail.parts,
            has_older_parts: tail.has_older_parts,
            oldest_ordinal: tail.oldest_ordinal,
        };

        let delta_bytes = serde_json::to_vec(&delta_frame).unwrap().len();
        let full_bytes = serde_json::to_vec(&full_frame).unwrap().len();
        assert!(
            full_bytes > delta_bytes * 10,
            "expected Full ({full_bytes}B) > 10x TextAppend ({delta_bytes}B)"
        );

        let mut replayed = prev;
        apply_transcript_frame(&mut replayed, &delta_frame);
        assert_eq!(replayed, next);
    }

    #[test]
    fn part_patch_used_for_status_change_and_single_append() {
        let prev = make_parts(10);
        let mut next = prev.clone();
        next[9].status = "running".to_owned();
        let patch = encode_transcript_frame("thr_patch", &prev, &next).unwrap();
        assert!(matches!(patch, TranscriptFrame::PartPatch { .. }));

        let mut replayed = prev.clone();
        apply_transcript_frame(&mut replayed, &patch);
        assert_eq!(replayed, next);

        let mut appended = prev.clone();
        appended.push(TranscriptPart {
            part_id: "part_0010".to_owned(),
            ordinal: 10,
            kind: "assistant_text".to_owned(),
            text: "new".to_owned(),
            status: "running".to_owned(),
            payload_json: "{}".to_owned(),
        });
        let append_frame = encode_transcript_frame("thr_patch", &prev, &appended).unwrap();
        assert!(matches!(append_frame, TranscriptFrame::PartPatch { .. }));

        let mut replayed_append = prev;
        apply_transcript_frame(&mut replayed_append, &append_frame);
        assert_eq!(replayed_append, appended);
    }
}
