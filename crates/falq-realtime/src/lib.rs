//! Layer 1 Realtime Engine (`yawc` WS + `(epoch, offset)` recovery ring + `eyeball-im` `RowSplice` + `quinn` QUIC).

pub mod pack;
pub mod tunnel;
pub mod ws;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use dashmap::DashMap;
use serde::Serialize;
use tokio::sync::broadcast;
use uuid::Uuid;

pub use pack::{EventFrame, PACK_FRAME_MAGIC, RowSplice, decode_packed_frame, encode_packed_frame};

/// Canonical WebSocket subprotocol matching `socket.ts`.
pub const FALQ_SOCKET_PROTOCOL: &str = "falq.v1";
/// Browser bearer subprotocol prefix stripped during handshake.
pub const FALQ_BEARER_PREFIX: &str = "falq.bearer.";
/// Close code sent when session token expires (`FALQ_TOKEN_EXPIRED_CLOSE`).
pub const TOKEN_EXPIRED_CLOSE_CODE: u16 = 4001;
/// Max `/ws` frame size (1 MiB).
pub const MAX_WS_MESSAGE_BYTES: usize = 1 << 20;

const CHANNEL_HISTORY_CAP: usize = 256;

/// Result of subscribing to a channel with an optional `(epoch, offset)` cursor.
#[derive(Debug)]
pub struct Subscription {
    pub epoch: String,
    pub recovered: bool,
    pub replay: Vec<EventFrame>,
    pub rx: broadcast::Receiver<EventFrame>,
}

struct ChannelState {
    next_offset: u64,
    history: VecDeque<EventFrame>,
    tx: broadcast::Sender<EventFrame>,
}

impl ChannelState {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            next_offset: 0,
            history: VecDeque::with_capacity(CHANNEL_HISTORY_CAP),
            tx,
        }
    }
}

/// Zero-copy realtime pub/sub hub with per-channel `(epoch, offset)` replay recovery.
pub struct Hub {
    epoch: String,
    channels: DashMap<String, Arc<Mutex<ChannelState>>>,
}

impl std::fmt::Debug for Hub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hub")
            .field("epoch", &self.epoch)
            .field("channels", &self.channels.len())
            .finish()
    }
}

impl Hub {
    /// Creates a new [`Hub`] with a fresh server epoch.
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            epoch: Uuid::new_v4().simple().to_string(),
            channels: DashMap::new(),
        })
    }

    /// Returns the hub's current server epoch.
    #[must_use]
    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    /// Publishes an event onto `channel` and returns `(epoch, offset)`.
    pub fn publish<T: Serialize>(&self, channel: &str, event: &str, data: &T) -> Result<(String, u64), serde_json::Error> {
        let raw = Bytes::from(serde_json::to_vec(data)?);
        let state = self
            .channels
            .entry(channel.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(ChannelState::new())))
            .clone();

        let offset = if let Ok(mut guard) = state.lock() {
            guard.next_offset += 1;
            let off = guard.next_offset;
            let frame = EventFrame {
                channel: channel.to_owned(),
                epoch: self.epoch.clone(),
                offset: off,
                event: event.to_owned(),
                data: raw,
            };
            if guard.history.len() >= CHANNEL_HISTORY_CAP {
                guard.history.pop_front();
            }
            guard.history.push_back(frame.clone());
            let _ = guard.tx.send(frame);
            off
        } else {
            0
        };

        Ok((self.epoch.clone(), offset))
    }

    /// Subscribes to `channel`, replaying missed frames if `(cursor_epoch, cursor_offset)` is within the ring.
    #[must_use]
    pub fn subscribe(
        &self,
        channel: &str,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        let state = self
            .channels
            .entry(channel.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(ChannelState::new())))
            .clone();

        if let Ok(guard) = state.lock() {
            let rx = guard.tx.subscribe();
            let (recovered, replay) = match (cursor_epoch, cursor_offset) {
                (Some(ep), Some(off)) if ep == self.epoch => {
                    let earliest = guard.history.front().map(|f| f.offset);
                    let latest = guard.next_offset;
                    if off == latest {
                        (true, Vec::new())
                    } else if let Some(first) = earliest && off + 1 >= first {
                        let missed = guard
                            .history
                            .iter()
                            .filter(|f| f.offset > off)
                            .cloned()
                            .collect();
                        (true, missed)
                    } else {
                        (false, Vec::new())
                    }
                }
                (None, None) => (true, Vec::new()),
                _ => (false, Vec::new()),
            };
            Subscription {
                epoch: self.epoch.clone(),
                recovered,
                replay,
                rx,
            }
        } else {
            let (tx, rx) = broadcast::channel(1);
            drop(tx);
            Subscription {
                epoch: self.epoch.clone(),
                recovered: false,
                replay: Vec::new(),
                rx,
            }
        }
    }
}

/// Strips `falq.bearer.<token>` from `Sec-WebSocket-Protocol` if present.
#[must_use]
pub fn extract_bearer_subprotocol(header_val: &str) -> Option<&str> {
    header_val
        .split(',')
        .map(str::trim)
        .find_map(|p| p.strip_prefix(FALQ_BEARER_PREFIX))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use eyeball_im::ObservableVector;
    use futures_util::StreamExt;
    use serde::Serialize;

    use super::*;
    use crate::pack::vector_diff_to_splices;
    use crate::tunnel::{NodeFrame, bind_quic_server, decode_node_frame, encode_node_frame, make_self_signed_quic_configs};

    #[derive(Clone, Debug, Serialize)]
    struct Row {
        id: String,
        title: String,
    }

    #[tokio::test]
    async fn hub_epoch_offset_recovery_and_packed_frame_round_trip() {
        let hub = Hub::new();
        let (ep, off1) = hub.publish("thread:t1", "turn_delta", &serde_json::json!({"n": 1})).unwrap();
        let (_, off2) = hub.publish("thread:t1", "turn_delta", &serde_json::json!({"n": 2})).unwrap();
        assert_eq!(off1, 1);
        assert_eq!(off2, 2);

        // Resume from offset 1 -> recovers offset 2 cleanly!
        let sub = hub.subscribe("thread:t1", Some(&ep), Some(1));
        assert!(sub.recovered);
        assert_eq!(sub.replay.len(), 1);
        assert_eq!(sub.replay[0].offset, 2);

        // Stale epoch -> recovered=false (triggers epoch_reset on client).
        let stale = hub.subscribe("thread:t1", Some("old-epoch"), Some(1));
        assert!(!stale.recovered);

        // FPK\x01 binary round-trip.
        let packed = encode_packed_frame(&sub.replay[0]);
        let decoded = decode_packed_frame(&packed).unwrap();
        assert_eq!(decoded, sub.replay[0]);

        assert_eq!(
            extract_bearer_subprotocol("falq.v1, falq.bearer.tok123"),
            Some("tok123")
        );
    }

    #[tokio::test]
    async fn eyeball_im_vector_diff_to_row_splices() {
        let mut vec = ObservableVector::<Row>::new();
        let (_, mut stream) = vec.subscribe().into_values_and_stream();

        vec.push_back(Row { id: "r1".into(), title: "One".into() });
        vec.set(0, Row { id: "r1".into(), title: "One Updated".into() });
        vec.remove(0);

        let mut seq = 0u64;
        let d1 = stream.next().await.unwrap();
        let s1 = vector_diff_to_splices(1, 1, &mut seq, 1, d1, |r| r.id.clone());
        assert_eq!(s1[0].op, "insert");
        assert_eq!(s1[0].row_id, "r1");

        let d2 = stream.next().await.unwrap();
        let s2 = vector_diff_to_splices(1, 1, &mut seq, 1, d2, |r| r.id.clone());
        assert_eq!(s2[0].op, "update");

        let d3 = stream.next().await.unwrap();
        let s3 = vector_diff_to_splices(1, 1, &mut seq, 0, d3, |r| r.id.clone());
        assert_eq!(s3[0].op, "remove");
    }

    #[tokio::test]
    async fn quinn_quic_rkyv_loopback_tunnel() {
        let (server_cfg, client_cfg, _) = make_self_signed_quic_configs(vec!["localhost".into()]).unwrap();
        let server = bind_quic_server("127.0.0.1:0".parse().unwrap(), server_cfg).unwrap();
        let addr = server.local_addr().unwrap();

        let srv_task = tokio::spawn(async move {
            let incoming = server.accept().await.unwrap();
            let conn = incoming.await.unwrap();
            let (mut send, mut recv) = conn.accept_bi().await.unwrap();
            let req_bytes = recv.read_to_end(4096).await.unwrap();
            let frame = decode_node_frame(&req_bytes).unwrap();
            assert!(matches!(frame, NodeFrame::Hello { .. }));
            let ack = encode_node_frame(&NodeFrame::Ack {
                ok: true,
                message: "welcome".into(),
            })
            .unwrap();
            send.write_all(&ack).await.unwrap();
            send.finish().unwrap();
            let _ = send.stopped().await;
        });

        let mut client = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        client.set_default_client_config(client_cfg);
        let conn = client.connect(addr, "localhost").unwrap().await.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        let hello = encode_node_frame(&NodeFrame::Hello {
            machine_id: "vps-2".into(),
            hostname: "worker-2".into(),
            version: "0.1.0".into(),
        })
        .unwrap();
        send.write_all(&hello).await.unwrap();
        send.finish().unwrap();

        let ack_bytes = recv.read_to_end(4096).await.unwrap();
        let ack = decode_node_frame(&ack_bytes).unwrap();
        assert_eq!(
            ack,
            NodeFrame::Ack {
                ok: true,
                message: "welcome".into(),
            }
        );
        conn.close(0u32.into(), b"done");
        srv_task.await.unwrap();
    }
}
