//! `quinn` QUIC/TLS 1.3 + `rkyv` zero-copy framing for multi-VPS `falq-node` tunnels.

use std::net::SocketAddr;
use std::sync::Arc;

use quinn::{ClientConfig, Endpoint, ServerConfig};
use rkyv::{Archive, Deserialize, Serialize};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use thiserror::Error;

/// Zero-copy `rkyv` node control frame exchanged over `quinn` QUIC streams.
#[derive(Archive, Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum NodeFrame {
    Hello {
        machine_id: String,
        hostname: String,
        version: String,
    },
    Heartbeat {
        timestamp_ms: i64,
    },
    OpenStream {
        stream_kind: String, // "harness" | "pty" | "git" | "host-plugin"
        target_id: String,
    },
    Ack {
        ok: bool,
        message: String,
    },
    RpcRequest {
        request_id: String,
        method: String,
        params_json: String,
    },
    RpcResponse {
        request_id: String,
        ok: bool,
        payload_json: String,
    },
}

#[derive(Debug, Error)]
pub enum TunnelError {
    #[error("cert gen error: {0}")]
    Cert(String),
    #[error("tls config error: {0}")]
    Tls(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("quinn connect error: {0}")]
    Connect(#[from] quinn::ConnectError),
    #[error("quinn connection error: {0}")]
    Connection(#[from] quinn::ConnectionError),
    #[error("quinn write error: {0}")]
    Write(#[from] quinn::WriteError),
    #[error("quinn read error: {0}")]
    ReadToEnd(#[from] quinn::ReadToEndError),
    #[error("quinn stream closed: {0}")]
    StreamClosed(#[from] quinn::ClosedStream),
    #[error("rkyv error: {0}")]
    Codec(String),
}

/// Generates a self-signed TLS 1.3 certificate + QUIC `ServerConfig` & matching `ClientConfig`
/// for encrypted `falq` <-> `falq-node` QUIC tunnels.
pub fn make_self_signed_quic_configs(
    subject_alt_names: Vec<String>,
) -> Result<(ServerConfig, ClientConfig, Vec<u8>), TunnelError> {
    let cert = rcgen::generate_simple_self_signed(subject_alt_names)
        .map_err(|e| TunnelError::Cert(e.to_string()))?;
    let cert_der_bytes = cert.cert.der().to_vec();
    let cert_der = CertificateDer::from(cert_der_bytes.clone());
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.key_pair.serialize_der()));

    let server_cfg = ServerConfig::with_single_cert(vec![cert_der.clone()], key_der)
        .map_err(|e| TunnelError::Tls(e.to_string()))?;

    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(cert_der)
        .map_err(|e| TunnelError::Tls(e.to_string()))?;

    let client_crypto = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| TunnelError::Tls(e.to_string()))?
    .with_root_certificates(roots)
    .with_no_client_auth();

    let client_cfg = ClientConfig::new(Arc::new(
        quinn::crypto::rustls::QuicClientConfig::try_from(client_crypto)
            .map_err(|e| TunnelError::Tls(e.to_string()))?,
    ));

    Ok((server_cfg, client_cfg, cert_der_bytes))
}

/// Binds a QUIC server endpoint on `addr`.
pub fn bind_quic_server(addr: SocketAddr, cfg: ServerConfig) -> Result<Endpoint, TunnelError> {
    Ok(Endpoint::server(cfg, addr)?)
}

/// Serializes a [`NodeFrame`] with `rkyv`.
pub fn encode_node_frame(frame: &NodeFrame) -> Result<Vec<u8>, TunnelError> {
    rkyv::to_bytes::<rkyv::rancor::Error>(frame)
        .map(|v| v.into_vec())
        .map_err(|e| TunnelError::Codec(e.to_string()))
}

/// Deserializes and validates a [`NodeFrame`] with `rkyv::from_bytes`.
pub fn decode_node_frame(bytes: &[u8]) -> Result<NodeFrame, TunnelError> {
    rkyv::from_bytes::<NodeFrame, rkyv::rancor::Error>(bytes)
        .map_err(|e| TunnelError::Codec(e.to_string()))
}

/// Opens a bidirectional QUIC stream, sends a [`NodeFrame::RpcRequest`], and awaits the
/// [`NodeFrame::RpcResponse`].
pub async fn send_rpc_over_quic(
    endpoint: &Endpoint,
    addr: SocketAddr,
    server_name: &str,
    method: String,
    params_json: String,
) -> Result<NodeFrame, TunnelError> {
    let conn = endpoint.connect(addr, server_name)?.await?;
    let (mut send, mut recv) = conn.open_bi().await?;
    let request_id = uuid::Uuid::new_v4().to_string();
    let frame = NodeFrame::RpcRequest {
        request_id,
        method,
        params_json,
    };
    let raw = encode_node_frame(&frame)?;
    send.write_all(&raw).await?;
    send.finish()?;
    let resp_bytes = recv.read_to_end(16 * 1024 * 1024).await?;
    decode_node_frame(&resp_bytes)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn quinn_quic_rpc_request_response_roundtrip() {
        let (server_cfg, client_cfg, _) =
            make_self_signed_quic_configs(vec!["localhost".into()]).unwrap();
        let server = bind_quic_server("127.0.0.1:0".parse().unwrap(), server_cfg).unwrap();
        let addr = server.local_addr().unwrap();

        let srv_task = tokio::spawn(async move {
            let incoming = server.accept().await.unwrap();
            let conn = incoming.await.unwrap();
            let (mut send, mut recv) = conn.accept_bi().await.unwrap();
            let req_bytes = recv.read_to_end(4 * 1024 * 1024).await.unwrap();
            let frame = decode_node_frame(&req_bytes).unwrap();
            let reply = match frame {
                NodeFrame::RpcRequest {
                    request_id,
                    method,
                    params_json,
                } => {
                    assert_eq!(method, "server.probe");
                    let payload = serde_json::json!({
                        "machineId": "vps-loopback",
                        "echo": params_json,
                    });
                    NodeFrame::RpcResponse {
                        request_id,
                        ok: true,
                        payload_json: payload.to_string(),
                    }
                }
                other @ (NodeFrame::Hello { .. }
                | NodeFrame::Heartbeat { .. }
                | NodeFrame::OpenStream { .. }
                | NodeFrame::Ack { .. }
                | NodeFrame::RpcResponse { .. }) => {
                    panic!("expected RpcRequest, got {other:?}");
                }
            };
            let raw = encode_node_frame(&reply).unwrap();
            send.write_all(&raw).await.unwrap();
            send.finish().unwrap();
            let _ = send.stopped().await;
        });

        let mut client = Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        client.set_default_client_config(client_cfg);

        let resp = send_rpc_over_quic(
            &client,
            addr,
            "localhost",
            "server.probe".to_owned(),
            r#"{"ping":true}"#.to_owned(),
        )
        .await
        .unwrap();

        match resp {
            NodeFrame::RpcResponse {
                request_id,
                ok,
                payload_json,
            } => {
                assert!(!request_id.is_empty());
                assert!(ok);
                let val: serde_json::Value = serde_json::from_str(&payload_json).unwrap();
                assert_eq!(val["machineId"], "vps-loopback");
                assert_eq!(val["echo"], r#"{"ping":true}"#);
            }
            other @ (NodeFrame::Hello { .. }
            | NodeFrame::Heartbeat { .. }
            | NodeFrame::OpenStream { .. }
            | NodeFrame::Ack { .. }
            | NodeFrame::RpcRequest { .. }) => {
                panic!("expected RpcResponse, got {other:?}");
            }
        }

        client.wait_idle().await;
        srv_task.await.unwrap();
    }
}
