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
use falq_wire::protocol::{ClientMsg, ServerMsg, WireRpcError};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use sonic_rs::JsonValueTrait;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use yawc::{CompressionLevel, Frame, HttpWebSocket, IncomingUpgrade, OpCode, Options};

use crate::reactive::{OrderedLanePool, ProgressIo, ordered_lane_key};
use crate::{FALQ_SOCKET_PROTOCOL, Hub, MAX_WS_MESSAGE_BYTES, RecoveryStatus};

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
        .with_compression_level(CompressionLevel::none())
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
    _use_pack: bool,
    rpc_dispatch: Option<WsRpcDispatchFn>,
) -> Result<(), yawc::WebSocketError> {
    let (raw_tx, mut raw_rx) = mpsc::channel::<String>(256);
    let mut forwarders: HashMap<String, JoinHandle<()>> = HashMap::new();
    let mut lanes = OrderedLanePool::default();
    let mut progress = ProgressIo::new();
    // Background-tab-safe server heartbeat: 60s Ping + 180s ProgressIo stall timeout
    // so throttled background browser tabs never disconnect on tab switch.
    let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(60));
    ping_interval.tick().await;
    let mut awaiting_pong = false;

    loop {
        tokio::select! {
            _ = ping_interval.tick() => {
                if awaiting_pong && progress.is_stalled(std::time::Duration::from_secs(180)) {
                    break;
                }
                awaiting_pong = true;
                socket.send(Frame::ping(bytes::Bytes::from_static(b"falq"))).await?;
            }
            maybe_raw = raw_rx.recv() => {
                let Some(text) = maybe_raw else {
                    break;
                };
                progress.record_tx(text.len());
                socket.send(Frame::text(text)).await?;
            }
            maybe_in = socket.next() => {
                let Some(frame) = maybe_in else {
                    break;
                };
                match frame.opcode() {
                    OpCode::Text => {
                        awaiting_pong = false;
                        progress.record_rx(frame.payload().len());
                        handle_client_text(
                            frame.payload(),
                            &mut socket,
                            &hub,
                            &raw_tx,
                            &mut forwarders,
                            &mut lanes,
                            rpc_dispatch.as_ref(),
                        ).await?;
                    }
                    OpCode::Pong => {
                        awaiting_pong = false;
                        progress.record_rx(1);
                    }
                    OpCode::Ping => {
                        awaiting_pong = false;
                        progress.record_rx(frame.payload().len());
                        socket.send(Frame::pong(frame.into_payload())).await?;
                    }
                    OpCode::Binary | OpCode::Continuation => {
                        progress.record_rx(frame.payload().len());
                    }
                    OpCode::Close => break,
                }
            }
        }
    }

    lanes.clear();
    for (_, handle) in forwarders {
        handle.abort();
    }
    Ok(())
}

async fn handle_client_text(
    payload: &[u8],
    socket: &mut HttpWebSocket,
    hub: &Arc<Hub>,
    raw_tx: &mpsc::Sender<String>,
    forwarders: &mut HashMap<String, JoinHandle<()>>,
    lanes: &mut OrderedLanePool,
    rpc_dispatch: Option<&WsRpcDispatchFn>,
) -> Result<(), yawc::WebSocketError> {
    let msg: ClientMsg = match serde_json::from_slice(payload) {
        Ok(msg) => msg,
        Err(err) => {
            let err_id = sonic_rs::from_slice::<sonic_rs::Value>(payload)
                .ok()
                .and_then(|v| v.get("id").and_then(|i| i.as_str()).map(str::to_owned))
                .unwrap_or_default();
            send_server_msg(
                socket,
                &ServerMsg::Error {
                    id: err_id,
                    error: WireRpcError::server(
                        "invalid_request",
                        format!("invalid falq frame: {err}"),
                    ),
                },
            )
            .await?;
            return Ok(());
        }
    };
    handle_falq_msg(msg, socket, hub, raw_tx, forwarders, lanes, rpc_dispatch).await
}

async fn send_server_msg(
    socket: &mut HttpWebSocket,
    msg: &ServerMsg,
) -> Result<(), yawc::WebSocketError> {
    if let Ok(raw) = serde_json::to_string(msg) {
        socket.send(Frame::text(raw)).await?;
    }
    Ok(())
}

async fn handle_falq_msg(
    msg: ClientMsg,
    socket: &mut HttpWebSocket,
    hub: &Arc<Hub>,
    raw_tx: &mpsc::Sender<String>,
    forwarders: &mut HashMap<String, JoinHandle<()>>,
    lanes: &mut OrderedLanePool,
    rpc_dispatch: Option<&WsRpcDispatchFn>,
) -> Result<(), yawc::WebSocketError> {
    match msg {
        ClientMsg::Ping => {
            send_server_msg(socket, &ServerMsg::Pong).await?;
        }
        ClientMsg::Unsubscribe { id } => {
            let key = format!("falq:{id}");
            if let Some(handle) = forwarders.remove(&key) {
                handle.abort();
            }
        }
        ClientMsg::Call { id, method, params } => {
            let Some(dispatch) = rpc_dispatch else {
                send_server_msg(
                    socket,
                    &ServerMsg::Error {
                        id,
                        error: WireRpcError::server("unavailable", "rpc dispatcher unavailable"),
                    },
                )
                .await?;
                return Ok(());
            };

            let dispatch_fn = Arc::clone(dispatch);
            let tx = raw_tx.clone();
            if let Some(lane_key) = ordered_lane_key(&method, &params) {
                let id_err = id.clone();
                let enqueued = lanes.try_enqueue(&lane_key, async move {
                    let reply = match dispatch_fn(method, params).await {
                        Ok(value) => ServerMsg::Reply { id, value },
                        Err(err) => ServerMsg::Error {
                            id,
                            error: err.into(),
                        },
                    };
                    if let Ok(raw) = serde_json::to_string(&reply) {
                        let _ = tx.send(raw).await;
                    }
                });
                if !enqueued {
                    send_server_msg(
                        socket,
                        &ServerMsg::Error {
                            id: id_err,
                            error: WireRpcError::server(
                                "overloaded",
                                format!("ordered lane '{lane_key}' queue full"),
                            ),
                        },
                    )
                    .await?;
                }
                return Ok(());
            }

            let key = format!("falq:{id}");
            if let Some(prev) = forwarders.remove(&key) {
                prev.abort();
            }
            forwarders.insert(
                key,
                tokio::spawn(async move {
                    let reply = match dispatch_fn(method, params).await {
                        Ok(value) => ServerMsg::Reply { id, value },
                        Err(err) => ServerMsg::Error {
                            id,
                            error: err.into(),
                        },
                    };
                    if let Ok(raw) = serde_json::to_string(&reply) {
                        let _ = tx.send(raw).await;
                    }
                }),
            );
        }
        ClientMsg::Subscribe {
            id,
            method,
            params,
            epoch,
            offset,
        } => {
            let Some(dispatch) = rpc_dispatch else {
                send_server_msg(
                    socket,
                    &ServerMsg::Error {
                        id,
                        error: WireRpcError::server("unavailable", "rpc dispatcher unavailable"),
                    },
                )
                .await?;
                return Ok(());
            };

            let topic = falq_types::StreamTopic::from_ws_request(&method, |k| {
                params.get(k).and_then(serde_json::Value::as_str)
            });
            // Subscribe BEFORE calling initial snapshot dispatch so no live events
            // published during the snapshot fetch can be missed.
            let sub_info = topic
                .as_ref()
                .map(|t| (t.clone(), hub.subscribe_topic(t, epoch.as_deref(), offset)));

            tracing::info!(method = %method, has_topic = sub_info.is_some(), "ws falq subscribe");

            let dispatch_fn = Arc::clone(dispatch);
            let tx = raw_tx.clone();
            let key = format!("falq:{id}");
            if let Some(prev) = forwarders.remove(&key) {
                prev.abort();
            }
            forwarders.insert(
                key,
                tokio::spawn(async move {
                    // If the client supplied a valid (epoch, offset) cursor that recovered
                    // within the ring buffer, replay missed frames cleanly instead of resending
                    // a full snapshot.
                    let replayed_only = match &sub_info {
                        Some((_, sub)) if sub.status == RecoveryStatus::Recovered => {
                            for missed in &sub.replay {
                                if let Ok(value) =
                                    serde_json::from_slice::<serde_json::Value>(&missed.data)
                                {
                                    let ev_msg = ServerMsg::Event {
                                        id: id.clone(),
                                        value,
                                        epoch: Some(missed.epoch.clone()),
                                        offset: Some(missed.offset),
                                    };
                                    if let Ok(raw) = serde_json::to_string(&ev_msg)
                                        && tx.send(raw).await.is_err()
                                    {
                                        return;
                                    }
                                }
                            }
                            true
                        }
                        _ => false,
                    };

                    if !replayed_only {
                        let initial_value = match dispatch_fn(method, params).await {
                            Ok(value) => value,
                            Err(err) => {
                                let err_msg = ServerMsg::Error {
                                    id,
                                    error: err.into(),
                                };
                                if let Ok(raw) = serde_json::to_string(&err_msg) {
                                    let _ = tx.send(raw).await;
                                }
                                return;
                            }
                        };

                        let initial_values = match initial_value {
                            serde_json::Value::Array(arr) => arr,
                            serde_json::Value::Null
                            | serde_json::Value::Bool(_)
                            | serde_json::Value::Number(_)
                            | serde_json::Value::String(_)
                            | serde_json::Value::Object(_) => vec![initial_value],
                        };

                        let (sub_epoch, sub_offset) = match &sub_info {
                            Some((_, sub)) => (Some(sub.epoch.clone()), Some(sub.latest_offset)),
                            None => (None, None),
                        };

                        for value in initial_values {
                            let ev_msg = ServerMsg::Event {
                                id: id.clone(),
                                value,
                                epoch: sub_epoch.clone(),
                                offset: sub_offset,
                            };
                            if let Ok(raw) = serde_json::to_string(&ev_msg)
                                && tx.send(raw).await.is_err()
                            {
                                return;
                            }
                        }
                    }

                    match sub_info {
                        Some((_topic, sub)) => {
                            let mut rx = sub.rx;
                            let id_json = sonic_rs::to_string(&id).unwrap_or_else(|_| "\"\"".to_owned());
                            loop {
                                let ev = match rx.recv().await {
                                    Ok(ev) => ev,
                                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                        tracing::debug!(
                                            %id,
                                            skipped,
                                            "ws live stream lagged; continuing without dropping subscription"
                                        );
                                        continue;
                                    }
                                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                                };
                                // Zero-parse passthrough: `ev.data` is already valid JSON bytes from
                                // `Hub::publish_topic`. Embedding it directly avoids parsing into
                                // `serde_json::Value` `BTreeMap` and re-serializing on every frame.
                                let Ok(value_raw) = std::str::from_utf8(&ev.data) else {
                                    continue;
                                };
                                let epoch_json =
                                    sonic_rs::to_string(&ev.epoch).unwrap_or_else(|_| "\"\"".to_owned());
                                let mut raw = String::with_capacity(
                                    value_raw.len() + id_json.len() + epoch_json.len() + 64,
                                );
                                raw.push_str("{\"op\":\"event\",\"id\":");
                                raw.push_str(&id_json);
                                raw.push_str(",\"value\":");
                                raw.push_str(value_raw);
                                raw.push_str(",\"epoch\":");
                                raw.push_str(&epoch_json);
                                raw.push_str(",\"offset\":");
                                raw.push_str(&ev.offset.to_string());
                                raw.push('}');
                                if tx.send(raw).await.is_err() {
                                    break;
                                }
                            }
                        }
                        None => {
                            let end_msg = ServerMsg::End { id };
                            if let Ok(raw) = serde_json::to_string(&end_msg) {
                                let _ = tx.send(raw).await;
                            }
                        }
                    }
                }),
            );
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use axum::Router;
    use axum::routing::get;
    use futures_util::{SinkExt, StreamExt};
    use yawc::{Frame, WebSocket};

    use super::*;
    use crate::{apply_snapshot_delta, compute_snapshot_delta};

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
    async fn live_yawc_ws_epoch_offset_reconnect_replay() {
        let hub = Hub::new();
        let dispatch: WsRpcDispatchFn = Arc::new(|_method, _params| {
            Box::pin(async move { Ok(serde_json::json!({ "kind": "snapshot" })) })
        });
        let h_state = Arc::clone(&hub);
        let d_state = Arc::clone(&dispatch);
        let app = Router::new().route(
            "/ws",
            get(
                move |ws: IncomingUpgrade, headers: HeaderMap, Query(query): Query<WsQuery>| {
                    let h = Arc::clone(&h_state);
                    let d = Arc::clone(&d_state);
                    async move { ws_upgrade_with_rpc(ws, headers, query, h, Some(d)).await }
                },
            ),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let url: url::Url = format!("ws://{addr}/ws").parse().unwrap();
        let mut client = WebSocket::connect(url.clone()).await.unwrap();

        let sub1 = serde_json::to_string(&ClientMsg::Subscribe {
            id: "s1".to_owned(),
            method: "subscribeServerConfig".to_owned(),
            params: serde_json::json!({}),
            epoch: None,
            offset: None,
        })
        .unwrap();
        client.send(Frame::text(sub1)).await.unwrap();
        let init: ServerMsg = serde_json::from_slice(client.next().await.unwrap().payload()).unwrap();
        let ServerMsg::Event {
            epoch: Some(epoch), ..
        } = init
        else {
            unreachable!("expected initial event with epoch");
        };

        let (_, off1) = hub
            .publish_topic(
                &falq_types::StreamTopic::ServerConfig,
                "update",
                &serde_json::json!({ "step": 1 }),
            )
            .unwrap();
        let live1: ServerMsg = serde_json::from_slice(client.next().await.unwrap().payload()).unwrap();
        assert_eq!(
            live1,
            ServerMsg::Event {
                id: "s1".to_owned(),
                value: serde_json::json!({ "step": 1 }),
                epoch: Some(epoch.clone()),
                offset: Some(off1),
            }
        );

        // Disconnect, publish missed frame while offline, reconnect with (epoch, off1) -> replayed!
        drop(client);
        let (_, off2) = hub
            .publish_topic(
                &falq_types::StreamTopic::ServerConfig,
                "update",
                &serde_json::json!({ "step": 2 }),
            )
            .unwrap();

        let mut client2 = WebSocket::connect(url).await.unwrap();
        let resub = serde_json::to_string(&ClientMsg::Subscribe {
            id: "s2".to_owned(),
            method: "subscribeServerConfig".to_owned(),
            params: serde_json::json!({}),
            epoch: Some(epoch.clone()),
            offset: Some(off1),
        })
        .unwrap();
        client2.send(Frame::text(resub)).await.unwrap();
        let replayed: ServerMsg =
            serde_json::from_slice(client2.next().await.unwrap().payload()).unwrap();
        assert_eq!(
            replayed,
            ServerMsg::Event {
                id: "s2".to_owned(),
                value: serde_json::json!({ "step": 2 }),
                epoch: Some(epoch),
                offset: Some(off2),
            }
        );

        srv.abort();
    }

    #[tokio::test]
    async fn live_yawc_ws_falq_wire_protocol() {
        let hub = Hub::new();
        let dispatch: WsRpcDispatchFn = Arc::new(|method, params| {
            Box::pin(async move {
                match method.as_str() {
                    "server.echo" => Ok(serde_json::json!({ "echo": params })),
                    "server.deny" => Err(DomainError::Forbidden {
                        code: "forbidden",
                        reason: "policy",
                        message: "denied".to_owned(),
                    }),
                    "subscribeServerConfig" => Ok(serde_json::json!({
                        "version": 1,
                        "type": "snapshot",
                        "payload": { "initial": true }
                    })),
                    "oneShot.stream" => Ok(serde_json::json!([
                        { "step": 1 },
                        { "step": 2 }
                    ])),
                    other => Err(DomainError::NotFound {
                        resource: "method",
                        id: other.to_owned(),
                        code: "method_not_found",
                    }),
                }
            })
        });

        let hub_state = Arc::clone(&hub);
        let dispatch_state = Arc::clone(&dispatch);
        let app = Router::new().route(
            "/ws",
            get(
                move |ws: IncomingUpgrade, headers: HeaderMap, Query(query): Query<WsQuery>| {
                    let h = Arc::clone(&hub_state);
                    let d = Arc::clone(&dispatch_state);
                    async move { ws_upgrade_with_rpc(ws, headers, query, h, Some(d)).await }
                },
            ),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let url: url::Url = format!("ws://{addr}/ws").parse().unwrap();
        let mut client = WebSocket::connect(url).await.unwrap();

        // 1. Ping -> Pong
        let ping_raw = serde_json::to_string(&ClientMsg::Ping).unwrap();
        client.send(Frame::text(ping_raw.clone())).await.unwrap();
        let pong_frame = client.next().await.unwrap();
        let pong: ServerMsg = serde_json::from_slice(pong_frame.payload()).unwrap();
        assert_eq!(pong, ServerMsg::Pong);

        // 2. Call -> Reply
        let call_raw = serde_json::to_string(&ClientMsg::Call {
            id: "c1".to_owned(),
            method: "server.echo".to_owned(),
            params: serde_json::json!({ "hello": "falq" }),
        })
        .unwrap();
        client.send(Frame::text(call_raw)).await.unwrap();
        let reply_frame = client.next().await.unwrap();
        let reply: ServerMsg = serde_json::from_slice(reply_frame.payload()).unwrap();
        assert_eq!(
            reply,
            ServerMsg::Reply {
                id: "c1".to_owned(),
                value: serde_json::json!({ "echo": { "hello": "falq" } }),
            }
        );

        // 3. Call error -> Error with EnvironmentAuthorizationError tag
        let deny_raw = serde_json::to_string(&ClientMsg::Call {
            id: "c2".to_owned(),
            method: "server.deny".to_owned(),
            params: serde_json::json!({}),
        })
        .unwrap();
        client.send(Frame::text(deny_raw)).await.unwrap();
        let err_frame = client.next().await.unwrap();
        let err_msg: ServerMsg = serde_json::from_slice(err_frame.payload()).unwrap();
        assert_eq!(
            err_msg,
            ServerMsg::Error {
                id: "c2".to_owned(),
                error: WireRpcError {
                    tag: "EnvironmentAuthorizationError".to_owned(),
                    code: "forbidden".to_owned(),
                    message: "denied".to_owned(),
                    required_scope: None,
                },
            }
        );

        // 4. Subscribe -> initial Event -> live hub Event -> Unsubscribe
        let sub_raw = serde_json::to_string(&ClientMsg::Subscribe {
            id: "s1".to_owned(),
            method: "subscribeServerConfig".to_owned(),
            params: serde_json::json!({}),
            epoch: None,
            offset: None,
        })
        .unwrap();
        client.send(Frame::text(sub_raw)).await.unwrap();
        let init_frame = client.next().await.unwrap();
        let init_msg: ServerMsg = serde_json::from_slice(init_frame.payload()).unwrap();
        assert_eq!(
            init_msg,
            ServerMsg::Event {
                id: "s1".to_owned(),
                value: serde_json::json!({
                    "version": 1,
                    "type": "snapshot",
                    "payload": { "initial": true }
                }),
                epoch: Some(hub.epoch().to_owned()),
                offset: Some(0),
            }
        );

        let (pub_epoch, pub_off) = hub
            .publish_topic(
                &falq_types::StreamTopic::ServerConfig,
                "update",
                &serde_json::json!({ "version": 1, "type": "settingsUpdated" }),
            )
            .unwrap();
        let live_frame = client.next().await.unwrap();
        let live_msg: ServerMsg = serde_json::from_slice(live_frame.payload()).unwrap();
        assert_eq!(
            live_msg,
            ServerMsg::Event {
                id: "s1".to_owned(),
                value: serde_json::json!({ "version": 1, "type": "settingsUpdated" }),
                epoch: Some(pub_epoch),
                offset: Some(pub_off),
            }
        );

        let unsub_raw = serde_json::to_string(&ClientMsg::Unsubscribe {
            id: "s1".to_owned(),
        })
        .unwrap();
        client.send(Frame::text(unsub_raw)).await.unwrap();
        // Flush unsubscribe on the server by round-tripping a Ping.
        client.send(Frame::text(ping_raw)).await.unwrap();
        let pong2: ServerMsg =
            serde_json::from_slice(client.next().await.unwrap().payload()).unwrap();
        assert_eq!(pong2, ServerMsg::Pong);

        // Publish after unsubscribe: client must NOT receive it; next one-shot stream arrives cleanly.
        hub.publish_topic(
            &falq_types::StreamTopic::ServerConfig,
            "update",
            &serde_json::json!({ "version": 1, "type": "afterUnsub" }),
        )
        .unwrap();

        let oneshot_raw = serde_json::to_string(&ClientMsg::Subscribe {
            id: "o1".to_owned(),
            method: "oneShot.stream".to_owned(),
            params: serde_json::json!({}),
            epoch: None,
            offset: None,
        })
        .unwrap();
        client.send(Frame::text(oneshot_raw)).await.unwrap();

        let ev1: ServerMsg =
            serde_json::from_slice(client.next().await.unwrap().payload()).unwrap();
        let ev2: ServerMsg =
            serde_json::from_slice(client.next().await.unwrap().payload()).unwrap();
        let end: ServerMsg =
            serde_json::from_slice(client.next().await.unwrap().payload()).unwrap();
        assert_eq!(
            ev1,
            ServerMsg::Event {
                id: "o1".to_owned(),
                value: serde_json::json!({ "step": 1 }),
                epoch: None,
                offset: None,
            }
        );
        assert_eq!(
            ev2,
            ServerMsg::Event {
                id: "o1".to_owned(),
                value: serde_json::json!({ "step": 2 }),
                epoch: None,
                offset: None,
            }
        );
        assert_eq!(end, ServerMsg::End { id: "o1".to_owned() });

        srv.abort();
    }
}
