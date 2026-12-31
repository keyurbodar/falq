//! Full `axum 0.8` + `yawc` WebSocket edge handler (`falq.v1` JSON-RPC + `?encoding=pack` `FPK\x01`
//! + `permessage-deflate` + `sonic-rs` SIMD JSON + live broadcast fan-out + cross-origin guard).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use falq_types::DomainError;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use sonic_rs::JsonValueTrait;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use yawc::{CompressionLevel, Frame, HttpWebSocket, IncomingUpgrade, OpCode, Options};

use crate::{
    EventFrame, FALQ_SOCKET_PROTOCOL, Hub, MAX_WS_MESSAGE_BYTES, RecoveryStatus,
    encode_packed_frame,
};

/// Callback type for dispatching JSON-RPC 2.0 requests received over `/ws`.
pub type WsRpcDispatchFn = Arc<
    dyn Fn(
            String,
            serde_json::Value,
        ) -> Pin<Box<dyn Future<Output = Result<serde_json::Value, DomainError>> + Send>>
        + Send
        + Sync,
>;

/// Query parameters accepted on `/ws`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct WsQuery {
    pub encoding: Option<String>,
}

/// Validates that a browser `Origin` matches `Host` (when `Origin` is present).
/// Rejects cross-site WebSocket hijacking with `403 forbidden_origin`.
#[must_use]
pub fn is_origin_allowed(headers: &HeaderMap, extra_allowed: &[String]) -> bool {
    let Some(origin_raw) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let origin = origin_raw.trim().trim_end_matches('/');
    if extra_allowed
        .iter()
        .any(|allowed| allowed.trim().trim_end_matches('/').eq_ignore_ascii_case(origin))
    {
        return true;
    }
    let origin_host = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .unwrap_or(origin);
    if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok())
        && origin_host.eq_ignore_ascii_case(host.trim())
    {
        return true;
    }
    if let Some(fwd_host) = headers
        .get("x-forwarded-host")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        && origin_host.eq_ignore_ascii_case(fwd_host.trim())
    {
        return true;
    }
    false
}

/// Axum handler upgrading `/ws` via `yawc` with `permessage-deflate`, `falq.v1` subprotocol,
/// cross-origin guard, `1 MiB` frame cap, and live `Hub` streaming.
pub async fn ws_upgrade_handler(
    ws: IncomingUpgrade,
    headers: HeaderMap,
    Query(query): Query<WsQuery>,
    State(hub): State<Arc<Hub>>,
) -> Response {
    ws_upgrade_with_rpc(ws, headers, query, hub, None).await
}

/// Upgrades `/ws` with an optional JSON-RPC 2.0 dispatcher so non-subscription frames execute
/// against `falq-api`'s 285-variant `RpcMethod` router directly over the WebSocket.
pub async fn ws_upgrade_with_rpc(
    ws: IncomingUpgrade,
    headers: HeaderMap,
    query: WsQuery,
    hub: Arc<Hub>,
    rpc_dispatch: Option<WsRpcDispatchFn>,
) -> Response {
    if !is_origin_allowed(&headers, &[]) {
        tracing::warn!(
            origin = ?headers.get(header::ORIGIN),
            host = ?headers.get(header::HOST),
            xfh = ?headers.get("x-forwarded-host"),
            "ws rejected: origin_mismatch"
        );
        let err = DomainError::Forbidden {
            code: "forbidden_origin",
            reason: "origin_mismatch",
            message: "cross-origin WebSocket upgrade rejected".to_owned(),
        };
        let body = sonic_rs::to_string(&err.to_wire_body(None)).unwrap_or_default();
        return (StatusCode::FORBIDDEN, [(header::CONTENT_TYPE, "application/json")], body)
            .into_response();
    }

    let use_pack = query.encoding.as_deref() == Some("pack");
    let negotiated_falq_v1 = headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| {
            raw.split(',')
                .any(|p| p.trim().eq_ignore_ascii_case(FALQ_SOCKET_PROTOCOL))
        });

    let options = Options::default()
        .with_compression_level(CompressionLevel::fast())
        .with_max_payload_read(MAX_WS_MESSAGE_BYTES);

    let Ok((mut response, upgrade_fut)) = ws.upgrade(options) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if negotiated_falq_v1
        && let Ok(val) = HeaderValue::from_str(FALQ_SOCKET_PROTOCOL)
    {
        response.headers_mut().insert(header::SEC_WEBSOCKET_PROTOCOL, val);
    }

    tokio::spawn(async move {
        match upgrade_fut.await {
            Ok(socket) => {
                if let Err(err) = handle_ws_connection(socket, hub, use_pack, rpc_dispatch).await {
                    tracing::debug!("ws closed: {err}");
                }
            }
            Err(err) => tracing::debug!("ws upgrade failed: {err}"),
        }
    });

    response.into_response()
}

async fn handle_ws_connection(
    mut socket: HttpWebSocket,
    hub: Arc<Hub>,
    use_pack: bool,
    rpc_dispatch: Option<WsRpcDispatchFn>,
) -> Result<(), yawc::WebSocketError> {
    let (out_tx, mut out_rx) = mpsc::channel::<EventFrame>(256);
    let (raw_tx, mut raw_rx) = mpsc::channel::<String>(256);
    let mut forwarders: HashMap<String, JoinHandle<()>> = HashMap::new();
    // Server heartbeat (T3 socketHeartbeat.ts parity): 25s Ping + 10s Pong timeout.
    let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(25));
    ping_interval.tick().await;
    let mut awaiting_pong = false;

    loop {
        tokio::select! {
            _ = ping_interval.tick() => {
                if awaiting_pong {
                    break;
                }
                awaiting_pong = true;
                socket.send(Frame::ping(bytes::Bytes::from_static(b"falq"))).await?;
            }
            maybe_out = out_rx.recv() => {
                let Some(ev) = maybe_out else {
                    break;
                };
                send_event_frame(&mut socket, &ev, use_pack).await?;
            }
            maybe_raw = raw_rx.recv() => {
                let Some(text) = maybe_raw else {
                    break;
                };
                socket.send(Frame::text(text)).await?;
            }
            maybe_in = socket.next() => {
                let Some(frame) = maybe_in else {
                    break;
                };
                match frame.opcode() {
                    OpCode::Text => {
                        awaiting_pong = false;
                        handle_client_text(
                            frame.payload(),
                            &mut socket,
                            &hub,
                            use_pack,
                            &out_tx,
                            &raw_tx,
                            &mut forwarders,
                            rpc_dispatch.as_ref(),
                        ).await?;
                    }
                    OpCode::Pong => {
                        awaiting_pong = false;
                    }
                    OpCode::Ping => {
                        awaiting_pong = false;
                        socket.send(Frame::pong(frame.into_payload())).await?;
                    }
                    OpCode::Binary | OpCode::Continuation => {}
                    OpCode::Close => break,
                }
            }
        }
    }

    for (_, handle) in forwarders {
        handle.abort();
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn handle_client_text(
    payload: &[u8],
    socket: &mut HttpWebSocket,
    hub: &Arc<Hub>,
    use_pack: bool,
    out_tx: &mpsc::Sender<EventFrame>,
    raw_tx: &mpsc::Sender<String>,
    forwarders: &mut HashMap<String, JoinHandle<()>>,
    rpc_dispatch: Option<&WsRpcDispatchFn>,
) -> Result<(), yawc::WebSocketError> {
    let Ok(req) = sonic_rs::from_slice::<sonic_rs::Value>(payload) else {
        return Ok(());
    };

    // Dual-protocol support: Effect v4 `effect/rpc` JSON wire protocol (used by `@falq/client-runtime`)
    // alongside canonical `falq.v1` JSON-RPC 2.0.
    if let Some(tag) = req.get("_tag").and_then(|v| v.as_str()) {
        return handle_effect_rpc_frame(tag, payload, socket, hub, raw_tx, forwarders, rpc_dispatch)
            .await;
    }

    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let id = req.get("id");

    match method {
        "subscribe" => {
            let params = req.get("params");
            let channel = params
                .and_then(|p| p.get("channel"))
                .and_then(|v| v.as_str())
                .unwrap_or("app:events")
                .to_owned();
            let ep = params.and_then(|p| p.get("epoch")).and_then(|v| v.as_str());
            let off = params.and_then(|p| p.get("offset")).and_then(|v| v.as_u64());

            let sub = hub.subscribe(&channel, ep, off);

            // Send JSON-RPC ack first.
            let ack = sonic_rs::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "channel": channel,
                    "epoch": sub.epoch,
                    "offset": sub.latest_offset,
                    "recovered": sub.recovered,
                    "replayed": sub.replay.len()
                }
            });
            if let Ok(raw) = sonic_rs::to_string(&ack) {
                socket.send(Frame::text(raw)).await?;
            }

            // Replay missed frames or emit epoch_reset / history_gap / synchronized.
            match sub.status {
                RecoveryStatus::Fresh | RecoveryStatus::Recovered => {
                    for missed in &sub.replay {
                        send_event_frame(socket, missed, use_pack).await?;
                    }
                    let sync_frame = EventFrame {
                        channel: channel.clone(),
                        epoch: sub.epoch.clone(),
                        offset: sub.latest_offset,
                        event: "synchronized".to_owned(),
                        data: bytes::Bytes::from_static(b"{}"),
                    };
                    send_event_frame(socket, &sync_frame, use_pack).await?;
                }
                RecoveryStatus::EpochReset => {
                    let reset_frame = EventFrame {
                        channel: channel.clone(),
                        epoch: sub.epoch.clone(),
                        offset: 0,
                        event: "epoch_reset".to_owned(),
                        data: bytes::Bytes::from_static(b"{}"),
                    };
                    send_event_frame(socket, &reset_frame, use_pack).await?;
                }
                RecoveryStatus::HistoryGap => {
                    let gap_frame = EventFrame {
                        channel: channel.clone(),
                        epoch: sub.epoch.clone(),
                        offset: 0,
                        event: "history_gap".to_owned(),
                        data: bytes::Bytes::from_static(b"{}"),
                    };
                    send_event_frame(socket, &gap_frame, use_pack).await?;
                }
            }

            // Spawn live broadcast forwarder for this channel (replacing any existing subscription).
            if let Some(prev) = forwarders.remove(&channel) {
                prev.abort();
            }
            let mut rx = sub.rx;
            let tx = out_tx.clone();
            let ch_name = channel.clone();
            let ep_name = sub.epoch.clone();
            forwarders.insert(
                channel,
                tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(ev) => {
                                // Non-blocking LiveStreamBudget backpressure: a stalled slow client
                                // gets a clean `history_gap` instead of stalling broadcast fan-out.
                                match tx.try_send(ev) {
                                    Ok(()) => {}
                                    Err(mpsc::error::TrySendError::Full(_)) => {
                                        let gap = EventFrame {
                                            channel: ch_name.clone(),
                                            epoch: ep_name.clone(),
                                            offset: 0,
                                            event: "history_gap".to_owned(),
                                            data: bytes::Bytes::from_static(b"{}"),
                                        };
                                        let _ = tx.try_send(gap);
                                    }
                                    Err(mpsc::error::TrySendError::Closed(_)) => break,
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                let gap = EventFrame {
                                    channel: ch_name.clone(),
                                    epoch: ep_name.clone(),
                                    offset: 0,
                                    event: "history_gap".to_owned(),
                                    data: bytes::Bytes::from_static(b"{}"),
                                };
                                let _ = tx.try_send(gap);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }),
            );
        }
        "unsubscribe" => {
            if let Some(ch) = req
                .get("params")
                .and_then(|p| p.get("channel"))
                .and_then(|v| v.as_str())
                && let Some(handle) = forwarders.remove(ch)
            {
                handle.abort();
            }
            let ack = sonic_rs::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "ok": true }
            });
            if let Ok(raw) = sonic_rs::to_string(&ack) {
                socket.send(Frame::text(raw)).await?;
            }
        }
        "ping" => {
            let pong = sonic_rs::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "pong": true }
            });
            if let Ok(raw) = sonic_rs::to_string(&pong) {
                socket.send(Frame::text(raw)).await?;
            }
        }
        _ => {
            if let Some(dispatch) = rpc_dispatch
                && !method.is_empty()
            {
                let parsed_req: serde_json::Value =
                    serde_json::from_slice(payload).unwrap_or(serde_json::Value::Null);
                let rpc_id = parsed_req.get("id").cloned();
                let rpc_params = parsed_req
                    .get("params")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                let response_json = match dispatch(method.to_owned(), rpc_params).await {
                    Ok(result) => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": result,
                    }),
                    Err(err) => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "error": err.to_wire_body(None),
                    }),
                };
                if let Ok(raw) = serde_json::to_string(&response_json) {
                    socket.send(Frame::text(raw)).await?;
                }
            }
        }
    }

    Ok(())
}

async fn handle_effect_rpc_frame(
    tag: &str,
    payload: &[u8],
    socket: &mut HttpWebSocket,
    hub: &Arc<Hub>,
    raw_tx: &mpsc::Sender<String>,
    forwarders: &mut HashMap<String, JoinHandle<()>>,
    rpc_dispatch: Option<&WsRpcDispatchFn>,
) -> Result<(), yawc::WebSocketError> {
    match tag {
        "Ping" => {
            socket.send(Frame::text(r#"{"_tag":"Pong"}"#)).await?;
        }
        "Ack" | "Eof" => {}
        "Interrupt" => {
            if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(payload)
                && let Some(req_id) = parsed.get("requestId")
            {
                let key = format!("effect:{req_id}");
                if let Some(handle) = forwarders.remove(&key) {
                    handle.abort();
                }
            }
        }
        "Request" => {
            let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(payload) else {
                return Ok(());
            };
            let req_id = parsed.get("id").cloned().unwrap_or(serde_json::Value::Null);
            let rpc_tag = parsed
                .get("tag")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_owned();
            let rpc_payload = parsed
                .get("payload")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            let parsed_method = rpc_tag.parse::<falq_types::RpcMethod>().ok();
            let is_stream =
                parsed_method.is_some_and(|m| m.is_stream()) || rpc_tag == "terminal.attach";
            tracing::info!(rpc_tag = %rpc_tag, is_stream, "ws effect-rpc request");

            let Some(dispatch) = rpc_dispatch else {
                let fail = serde_json::json!({
                    "_tag": "Exit",
                    "requestId": req_id,
                    "exit": {
                        "_tag": "Failure",
                        "cause": [{ "_tag": "Fail", "error": { "_tag": "ServerRpcError", "code": "unavailable", "message": "rpc dispatcher unavailable" } }]
                    }
                });
                if let Ok(raw) = serde_json::to_string(&fail) {
                    socket.send(Frame::text(raw)).await?;
                }
                return Ok(());
            };

            // Spawn each Effect v4 RPC request concurrently on Tokio so slow RPCs never
            // block Ping/Pong or other requests on this WebSocket; Interrupt aborts cleanly.
            let dispatch_fn = Arc::clone(dispatch);
            let hub_clone = Arc::clone(hub);
            let tx = raw_tx.clone();
            let rid = req_id.clone();
            let key = format!("effect:{req_id}");
            if let Some(prev) = forwarders.remove(&key) {
                prev.abort();
            }
            let stream_channel = if rpc_tag == "terminal.attach" {
                let tid = rpc_payload
                    .get("threadId")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                let term_id = rpc_payload
                    .get("terminalId")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                format!("terminal:{tid}:{term_id}")
            } else {
                format!("rpc:{rpc_tag}")
            };
            forwarders.insert(
                key,
                tokio::spawn(async move {
                    match dispatch_fn(rpc_tag.clone(), rpc_payload).await {
                        Ok(value) => {
                            if is_stream {
                                let maybe_values = match value {
                                    serde_json::Value::Array(arr) if arr.is_empty() => None,
                                    serde_json::Value::Array(arr) => Some(arr),
                                    serde_json::Value::Null
                                    | serde_json::Value::Bool(_)
                                    | serde_json::Value::Number(_)
                                    | serde_json::Value::String(_)
                                    | serde_json::Value::Object(_) => Some(vec![value]),
                                };
                                if let Some(values) = maybe_values {
                                    let chunk = serde_json::json!({
                                        "_tag": "Chunk",
                                        "requestId": rid,
                                        "values": values,
                                    });
                                    if let Ok(raw) = serde_json::to_string(&chunk)
                                        && tx.send(raw).await.is_err()
                                    {
                                        return;
                                    }
                                }
                                let sub = hub_clone.subscribe(&stream_channel, None, None);
                                let mut rx = sub.rx;
                                while let Ok(ev) = rx.recv().await {
                                    if let Ok(mut val) =
                                        serde_json::from_slice::<serde_json::Value>(&ev.data)
                                    {
                                        // Normalize TerminalStreamEvent (`kind` -> `type`) for Effect TerminalAttachStreamEvent.
                                        if rpc_tag == "terminal.attach"
                                            && let Some(obj) = val.as_object_mut()
                                            && obj.get("type").is_none()
                                        {
                                            let ev_type = obj
                                                .remove("kind")
                                                .unwrap_or_else(|| serde_json::json!(ev.event));
                                            obj.insert("type".to_owned(), ev_type);
                                        }
                                        let live_chunk = serde_json::json!({
                                            "_tag": "Chunk",
                                            "requestId": rid,
                                            "values": [val],
                                        });
                                        if let Ok(raw) = serde_json::to_string(&live_chunk)
                                            && tx.send(raw).await.is_err()
                                        {
                                            break;
                                        }
                                    }
                                }
                            } else {
                                let exit = serde_json::json!({
                                    "_tag": "Exit",
                                    "requestId": rid,
                                    "exit": {
                                        "_tag": "Success",
                                        "value": value,
                                    }
                                });
                                if let Ok(raw) = serde_json::to_string(&exit) {
                                    let _ = tx.send(raw).await;
                                }
                            }
                        }
                        Err(err) => {
                            let tagged_err = match parsed_method {
                                Some(m) => serde_json::to_value(
                                    falq_wire::errors::RpcWireError::from_domain(m, &err),
                                )
                                .unwrap_or_else(|_| serde_json::json!({
                                    "_tag": "ServerRpcError",
                                    "code": err.to_wire_body(None).code,
                                    "message": err.to_string(),
                                })),
                                None => serde_json::json!({
                                    "_tag": "ServerRpcError",
                                    "code": err.to_wire_body(None).code,
                                    "message": err.to_string(),
                                }),
                            };
                            let exit = serde_json::json!({
                                "_tag": "Exit",
                                "requestId": rid,
                                "exit": {
                                    "_tag": "Failure",
                                    "cause": [{
                                        "_tag": "Fail",
                                        "error": tagged_err,
                                    }]
                                }
                            });
                            if let Ok(raw) = serde_json::to_string(&exit) {
                                let _ = tx.send(raw).await;
                            }
                        }
                    }
                }),
            );
        }
        _ => {}
    }
    Ok(())
}

async fn send_event_frame(
    socket: &mut HttpWebSocket,
    frame: &EventFrame,
    use_pack: bool,
) -> Result<(), yawc::WebSocketError> {
    if use_pack {
        let packed = encode_packed_frame(frame);
        socket.send(Frame::binary(packed)).await
    } else {
        let data_val: sonic_rs::Value =
            sonic_rs::from_slice(&frame.data).unwrap_or_else(|_| sonic_rs::json!({}));
        let envelope = sonic_rs::json!({
            "channel": frame.channel,
            "epoch": frame.epoch,
            "offset": frame.offset,
            "event": frame.event,
            "data": data_val
        });
        if let Ok(raw) = sonic_rs::to_string(&envelope) {
            socket.send(Frame::text(raw)).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use axum::Router;
    use axum::routing::get;
    use futures_util::{SinkExt, StreamExt};
    use yawc::{Frame, OpCode, WebSocket};

    use super::*;
    use crate::{apply_snapshot_delta, compute_snapshot_delta, decode_packed_frame};

    #[test]
    fn origin_guard_and_fdelta_snapshot_roundtrip() {
        let mut ok_headers = HeaderMap::new();
        ok_headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4242"));
        ok_headers.insert(header::ORIGIN, HeaderValue::from_static("http://127.0.0.1:4242"));
        assert!(is_origin_allowed(&ok_headers, &[]));

        let mut bad_headers = HeaderMap::new();
        bad_headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4242"));
        bad_headers.insert(header::ORIGIN, HeaderValue::from_static("https://evil.example"));
        assert!(!is_origin_allowed(&bad_headers, &[]));

        // Fossil delta compression round-trip on high-churn thread snapshots.
        let base = br#"{"threadId":"thr_1","turns":[{"id":"t1","text":"hello world repeated"}]}"#;
        let target =
            br#"{"threadId":"thr_1","turns":[{"id":"t1","text":"hello world repeated"},{"id":"t2","text":"delta"}]}"#;
        let delta = compute_snapshot_delta(base, target);
        assert!(delta.len() < target.len());
        let rebuilt = apply_snapshot_delta(base, &delta);
        assert_eq!(rebuilt.as_ref(), target);
    }

    #[tokio::test]
    async fn live_yawc_ws_upgrade_pack_and_epoch_recovery() {
        let hub = Hub::new();
        let app = Router::new()
            .route("/ws", get(ws_upgrade_handler))
            .with_state(Arc::clone(&hub));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 1. Connect with ?encoding=pack over real loopback TCP via yawc client!
        let url: url::Url = format!("ws://{addr}/ws?encoding=pack").parse().unwrap();
        let mut client = WebSocket::connect(url).await.unwrap();

        let sub_req = r#"{"jsonrpc":"2.0","id":1,"method":"subscribe","params":{"channel":"thread:live"}}"#;
        client.send(Frame::text(sub_req)).await.unwrap();

        // First frame: JSON-RPC subscribe ack.
        let ack_frame = client.next().await.unwrap();
        assert_eq!(ack_frame.opcode(), OpCode::Text);
        let ack_json: sonic_rs::Value = sonic_rs::from_slice(ack_frame.payload()).unwrap();
        let epoch = ack_json["result"]["epoch"].as_str().unwrap().to_owned();

        // Second frame: FPK\x01 binary "synchronized".
        let sync_frame = client.next().await.unwrap();
        assert_eq!(sync_frame.opcode(), OpCode::Binary);
        let decoded_sync = decode_packed_frame(sync_frame.payload()).unwrap();
        assert_eq!(decoded_sync.event, "synchronized");

        // Publish live event -> delivered instantaneously as FPK\x01 binary frame!
        let (_, off1) = hub
            .publish("thread:live", "turn.delta", &sonic_rs::json!({"text": "fast"}))
            .unwrap();
        let live_frame = client.next().await.unwrap();
        assert_eq!(live_frame.opcode(), OpCode::Binary);
        let decoded_live = decode_packed_frame(live_frame.payload()).unwrap();
        assert_eq!(decoded_live.offset, off1);
        assert_eq!(decoded_live.event, "turn.delta");

        // Disconnect client, publish a missed event, reconnect with (epoch, off1) -> replayed!
        drop(client);
        let (_, off2) = hub
            .publish("thread:live", "turn.done", &sonic_rs::json!({"ok": true}))
            .unwrap();

        let url2: url::Url = format!("ws://{addr}/ws?encoding=pack").parse().unwrap();
        let mut client2 = WebSocket::connect(url2).await.unwrap();
        let resub_req = format!(
            r#"{{"jsonrpc":"2.0","id":2,"method":"subscribe","params":{{"channel":"thread:live","epoch":"{epoch}","offset":{off1}}}}}"#
        );
        client2.send(Frame::text(resub_req)).await.unwrap();

        let ack2 = client2.next().await.unwrap();
        let ack2_json: sonic_rs::Value = sonic_rs::from_slice(ack2.payload()).unwrap();
        assert_eq!(ack2_json["result"]["recovered"].as_bool(), Some(true));
        assert_eq!(ack2_json["result"]["replayed"].as_u64(), Some(1));

        let replayed = decode_packed_frame(client2.next().await.unwrap().payload()).unwrap();
        assert_eq!(replayed.offset, off2);
        assert_eq!(replayed.event, "turn.done");

        let sync2 = decode_packed_frame(client2.next().await.unwrap().payload()).unwrap();
        assert_eq!(sync2.event, "synchronized");

        srv.abort();
    }
}
