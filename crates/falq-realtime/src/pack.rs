//! `FPK\x01` binary framing (`?encoding=pack`) and `eyeball-im` `VectorDiff` -> `RowSplice` encoder.

use bytes::{BufMut, Bytes, BytesMut};
use eyeball_im::VectorDiff;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Canonical 4-byte magic header `"FPK\x01"` matching `socket.ts`.
pub const PACK_FRAME_MAGIC: [u8; 4] = [0x46, 0x50, 0x4b, 0x01];

/// Canonical envelope delivered over `/ws` channels.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventFrame {
    pub channel: String,
    pub epoch: String,
    pub offset: u64,
    pub event: String,
    pub data: Bytes,
}

/// Incremental row splice payload emitted by `eyeball-im` `ObservableVector` views.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowSplice {
    pub view_id: u64,
    pub epoch: u64,
    pub seq: u64,
    pub op: String, // insert | update | move | remove | reset
    pub row_id: String,
    pub index: u64,
    pub old_index: i64,
    pub payload_json: String,
    pub total_rows: u64,
}

#[derive(Debug, Error)]
pub enum PackError {
    #[error("invalid FPK\\x01 magic header")]
    InvalidMagic,
    #[error("truncated packed frame")]
    Truncated,
    #[error("invalid utf-8 in packed frame")]
    InvalidUtf8,
}

/// Encodes an [`EventFrame`] into Falq's `FPK\x01` binary format (`?encoding=pack`).
#[must_use]
pub fn encode_packed_frame(frame: &EventFrame) -> Bytes {
    let mut buf = BytesMut::with_capacity(64 + frame.data.len());
    buf.put_slice(&PACK_FRAME_MAGIC);
    put_pack_str(&mut buf, &frame.channel);
    put_pack_str(&mut buf, &frame.epoch);
    put_uleb128(&mut buf, frame.offset);
    put_pack_str(&mut buf, &frame.event);
    buf.put_slice(&frame.data);
    buf.freeze()
}

/// Decodes an `FPK\x01` binary frame back into an [`EventFrame`].
pub fn decode_packed_frame(raw: &[u8]) -> Result<EventFrame, PackError> {
    if raw.len() < 4 || raw[..4] != PACK_FRAME_MAGIC {
        return Err(PackError::InvalidMagic);
    }
    let mut pos = 4;
    let channel = read_pack_str(raw, &mut pos)?;
    let epoch = read_pack_str(raw, &mut pos)?;
    let offset = read_uleb128(raw, &mut pos)?;
    let event = read_pack_str(raw, &mut pos)?;
    let data = Bytes::copy_from_slice(&raw[pos..]);
    Ok(EventFrame {
        channel,
        epoch,
        offset,
        event,
        data,
    })
}

/// Converts an `eyeball_im::VectorDiff` into one or more canonical [`RowSplice`] frames.
pub fn vector_diff_to_splices<T, F>(
    view_id: u64,
    epoch: u64,
    seq: &mut u64,
    total_rows: u64,
    diff: VectorDiff<T>,
    row_id_fn: F,
) -> Vec<RowSplice>
where
    T: Serialize,
    F: Fn(&T) -> String,
{
    let mut out = Vec::new();
    match diff {
        VectorDiff::Append { values } => {
            let start = total_rows.saturating_sub(values.len() as u64);
            for (i, item) in values.into_iter().enumerate() {
                *seq += 1;
                out.push(RowSplice {
                    view_id,
                    epoch,
                    seq: *seq,
                    op: "insert".to_owned(),
                    row_id: row_id_fn(item),
                    index: start + i as u64,
                    old_index: -1,
                    payload_json: serde_json::to_string(&item).unwrap_or_default(),
                    total_rows,
                });
            }
        }
        VectorDiff::PushBack { value } => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "insert".to_owned(),
                row_id: row_id_fn(&value),
                index: total_rows.saturating_sub(1),
                old_index: -1,
                payload_json: serde_json::to_string(&value).unwrap_or_default(),
                total_rows,
            });
        }
        VectorDiff::PushFront { value } => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "insert".to_owned(),
                row_id: row_id_fn(&value),
                index: 0,
                old_index: -1,
                payload_json: serde_json::to_string(&value).unwrap_or_default(),
                total_rows,
            });
        }
        VectorDiff::Insert { index, value } => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "insert".to_owned(),
                row_id: row_id_fn(&value),
                index: index as u64,
                old_index: -1,
                payload_json: serde_json::to_string(&value).unwrap_or_default(),
                total_rows,
            });
        }
        VectorDiff::Set { index, value } => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "update".to_owned(),
                row_id: row_id_fn(&value),
                index: index as u64,
                old_index: index as i64,
                payload_json: serde_json::to_string(&value).unwrap_or_default(),
                total_rows,
            });
        }
        VectorDiff::Remove { index } => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "remove".to_owned(),
                row_id: String::new(),
                index: index as u64,
                old_index: index as i64,
                payload_json: String::new(),
                total_rows,
            });
        }
        VectorDiff::PopBack => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "remove".to_owned(),
                row_id: String::new(),
                index: total_rows,
                old_index: total_rows as i64,
                payload_json: String::new(),
                total_rows,
            });
        }
        VectorDiff::PopFront => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "remove".to_owned(),
                row_id: String::new(),
                index: 0,
                old_index: 0,
                payload_json: String::new(),
                total_rows,
            });
        }
        VectorDiff::Clear | VectorDiff::Truncate { .. } | VectorDiff::Reset { .. } => {
            *seq += 1;
            out.push(RowSplice {
                view_id,
                epoch,
                seq: *seq,
                op: "reset".to_owned(),
                row_id: String::new(),
                index: 0,
                old_index: -1,
                payload_json: String::new(),
                total_rows,
            });
        }
    }
    out
}

fn put_uleb128(buf: &mut BytesMut, mut v: u64) {
    loop {
        let mut byte = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            byte |= 0x80;
        }
        buf.put_u8(byte);
        if v == 0 {
            break;
        }
    }
}

fn read_uleb128(src: &[u8], pos: &mut usize) -> Result<u64, PackError> {
    let mut val = 0u64;
    let mut shift = 0u32;
    loop {
        let b = *src.get(*pos).ok_or(PackError::Truncated)?;
        *pos += 1;
        val |= u64::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 64 {
            return Err(PackError::Truncated);
        }
    }
}

fn put_pack_str(buf: &mut BytesMut, s: &str) {
    put_uleb128(buf, s.len() as u64);
    buf.put_slice(s.as_bytes());
}

fn read_pack_str(src: &[u8], pos: &mut usize) -> Result<String, PackError> {
    let len = read_uleb128(src, pos)? as usize;
    let end = pos.checked_add(len).ok_or(PackError::Truncated)?;
    let slice = src.get(*pos..end).ok_or(PackError::Truncated)?;
    *pos = end;
    std::str::from_utf8(slice)
        .map(str::to_owned)
        .map_err(|_| PackError::InvalidUtf8)
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    proptest! {
        #[test]
        fn packed_frame_roundtrip(
            channel in ".*",
            epoch in "[a-zA-Z0-9_-]{0,32}",
            offset in any::<u64>(),
            event in ".*",
            data in proptest::collection::vec(any::<u8>(), 0..512),
        ) {
            let frame = EventFrame {
                channel,
                epoch,
                offset,
                event,
                data: Bytes::from(data),
            };
            let encoded = encode_packed_frame(&frame);
            let decoded = decode_packed_frame(&encoded);
            prop_assert!(decoded.is_ok());
            if let Ok(decoded) = decoded {
                prop_assert_eq!(decoded, frame);
            }
        }
    }
}
