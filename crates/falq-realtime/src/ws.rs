//! `axum 0.8` + `yawc` WebSocket upgrade handler (`permessage-deflate` + `falq.v1` JSON-RPC).

use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use yawc::{CompressionLevel, Frame, HttpWebSocket, IncomingUpgrade, OpCode, Options};

use crate::Hub;

/// Axum handler upgrading `/ws` via `yawc` with `permessage-deflate` compression.
pub async fn ws_upgrade_handler(
    ws: IncomingUpgrade,
    State(hub): State<Arc<Hub>>,
) -> Response {
    let options = Options::default().with_compression_level(CompressionLevel::fast());
    let Ok((response, upgrade_fut)) = ws.upgrade(options) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    tokio::spawn(async move {
        match upgrade_fut.await {
            Ok(socket) => {
                if let Err(err) = handle_ws_connection(socket, hub).await {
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
) -> Result<(), yawc::WebSocketError> {
    while let Some(frame) = socket.next().await {
        match frame.opcode() {
            OpCode::Text => {
                if let Ok(req) = serde_json::from_slice::<serde_json::Value>(frame.payload()) {
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let id = req.get("id").cloned();
                    if method == "subscribe" {
                        let channel = req
                            .get("params")
                            .and_then(|p| p.get("channel"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("app:events");
                        let ep = req
                            .get("params")
                            .and_then(|p| p.get("epoch"))
                            .and_then(|v| v.as_str());
                        let off = req
                            .get("params")
                            .and_then(|p| p.get("offset"))
                            .and_then(|v| v.as_u64());
                        let sub = hub.subscribe(channel, ep, off);
                        let ack = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "epoch": sub.epoch,
                                "recovered": sub.recovered,
                                "replayed": sub.replay.len()
                            }
                        });
                        if let Ok(raw) = serde_json::to_string(&ack) {
                            socket.send(Frame::text(raw)).await?;
                        }
                    }
                }
            }
            OpCode::Binary | OpCode::Continuation | OpCode::Ping | OpCode::Pong => {}
            OpCode::Close => break,
        }
    }
    Ok(())
}
