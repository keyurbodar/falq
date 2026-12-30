//! `falq-node` — Lightweight `quinn` QUIC/TLS 1.3 + `rkyv` Multi-VPS Remote Execution Daemon.

#![forbid(unsafe_code)]

use std::net::SocketAddr;

use clap::{Parser, Subcommand};
use falq_realtime::tunnel::{
    NodeFrame, bind_quic_server, decode_node_frame, encode_node_frame,
    make_self_signed_quic_configs,
};

#[derive(Debug, Parser)]
#[command(name = "falq-node", version, about = "Falq QUIC/TLS 1.3 Multi-VPS Execution Node")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Start the `quinn` QUIC/TLS 1.3 node listener.
    Serve {
        /// UDP bind address for QUIC.
        #[arg(long, env = "FALQ_NODE_BIND", default_value = "127.0.0.1:4243")]
        bind: SocketAddr,
        /// Machine identifier advertised in QUIC handshakes.
        #[arg(long, env = "FALQ_MACHINE_ID", default_value = "falq-node-local")]
        machine_id: String,
    },
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Serve { bind, machine_id } => {
            let (server_cfg, _, _) = make_self_signed_quic_configs(vec!["localhost".into()])?;
            let endpoint = bind_quic_server(bind, server_cfg)?;
            tracing::info!(%bind, %machine_id, "falq-node QUIC listener ready");

            while let Some(incoming) = endpoint.accept().await {
                let mid = machine_id.clone();
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else {
                        return;
                    };
                    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                        let Ok(req_bytes) = recv.read_to_end(4 * 1024 * 1024).await else {
                            break;
                        };
                        let reply = match decode_node_frame(&req_bytes) {
                            Ok(NodeFrame::Hello { machine_id: peer, .. }) => NodeFrame::Ack {
                                ok: true,
                                message: format!("paired {peer} with {mid}"),
                            },
                            Ok(_) => NodeFrame::Ack {
                                ok: true,
                                message: "frame accepted".to_owned(),
                            },
                            Err(e) => NodeFrame::Ack {
                                ok: false,
                                message: format!("invalid rkyv frame: {e}"),
                            },
                        };
                        if let Ok(raw) = encode_node_frame(&reply) {
                            let _ = send.write_all(&raw).await;
                            let _ = send.finish();
                            let _ = send.stopped().await;
                        }
                    }
                });
            }
        }
    }
    Ok(())
}
