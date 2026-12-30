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
