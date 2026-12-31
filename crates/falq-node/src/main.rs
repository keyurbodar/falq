//! `falq-node` — Lightweight `quinn` QUIC/TLS 1.3 + `rkyv` Multi-VPS Remote Execution Daemon.

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use clap::{Parser, Subcommand};
use falq_realtime::tunnel::{
    NodeFrame, bind_quic_server, decode_node_frame, encode_node_frame,
    make_self_signed_quic_configs,
};
use falq_scm::WorktreeIsolationPolicy;
use serde_json::{Value, json};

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
                            Ok(NodeFrame::Hello {
                                machine_id: peer,
                                hostname: _,
                                version: _,
                            }) => NodeFrame::Ack {
                                ok: true,
                                message: format!("paired {peer} with {mid}"),
                            },
                            Ok(NodeFrame::Heartbeat { timestamp_ms }) => NodeFrame::Ack {
                                ok: true,
                                message: format!("heartbeat ack {timestamp_ms}"),
                            },
                            Ok(NodeFrame::OpenStream {
                                stream_kind,
                                target_id,
                            }) => NodeFrame::Ack {
                                ok: true,
                                message: format!("stream accepted: {stream_kind}:{target_id}"),
                            },
                            Ok(NodeFrame::Ack { ok, message }) => NodeFrame::Ack { ok, message },
                            Ok(NodeFrame::RpcRequest {
                                request_id,
                                method,
                                params_json,
                            }) => {
                                handle_rpc_request(&mid, request_id, &method, &params_json).await
                            }
                            Ok(NodeFrame::RpcResponse {
                                request_id,
                                ok: _,
                                payload_json: _,
                            }) => NodeFrame::Ack {
                                ok: false,
                                message: format!("unexpected RpcResponse frame {request_id}"),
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

fn rpc_ok(request_id: String, payload: Value) -> NodeFrame {
    NodeFrame::RpcResponse {
        request_id,
        ok: true,
        payload_json: payload.to_string(),
    }
}

fn rpc_err(request_id: String, message: impl Into<String>) -> NodeFrame {
    NodeFrame::RpcResponse {
        request_id,
        ok: false,
        payload_json: json!({ "error": message.into() }).to_string(),
    }
}

async fn handle_rpc_request(
    machine_id: &str,
    request_id: String,
    method: &str,
    params_json: &str,
) -> NodeFrame {
    let params: Value = match serde_json::from_str(params_json) {
        Ok(v) => v,
        Err(e) => return rpc_err(request_id, format!("invalid params JSON: {e}")),
    };

    match method {
        "server.probe" => {
            let hostname = std::env::var("HOSTNAME")
                .or_else(|_| std::env::var("HOST"))
                .unwrap_or_else(|_| machine_id.to_owned());
            rpc_ok(
                request_id,
                json!({
                    "machineId": machine_id,
                    "version": env!("CARGO_PKG_VERSION"),
                    "os": std::env::consts::OS,
                    "arch": std::env::consts::ARCH,
                    "hostname": hostname,
                }),
            )
        }
        "vcs.refreshStatus" => {
            let cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or(".");
            match falq_scm::git::status(Path::new(cwd)).await {
                Ok(snap) => match serde_json::to_value(&snap) {
                    Ok(v) => rpc_ok(request_id, v),
                    Err(e) => rpc_err(request_id, format!("serialize status failed: {e}")),
                },
                Err(e) => rpc_err(request_id, e.to_string()),
            }
        }
        "vcs.createWorktree" => {
            let repo_cwd = params
                .get("repoCwd")
                .or_else(|| params.get("cwd"))
                .and_then(Value::as_str);
            let worktree_path = params
                .get("worktreePath")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str);
            let branch = params.get("branch").and_then(Value::as_str);
            let (Some(repo_cwd), Some(worktree_path), Some(branch)) =
                (repo_cwd, worktree_path, branch)
            else {
                return rpc_err(
                    request_id,
                    "missing required params: repoCwd (or cwd), worktreePath, branch",
                );
            };
            let base_ref = params.get("baseRef").and_then(Value::as_str);
            let sparse_cone: Vec<String> = params
                .get("sparseCone")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();

            match falq_scm::git::create_worktree(
                Path::new(repo_cwd),
                Path::new(worktree_path),
                branch,
                base_ref,
                &sparse_cone,
                WorktreeIsolationPolicy::FailClosed,
            )
            .await
            {
                Ok(wt) => match serde_json::to_value(&wt) {
                    Ok(v) => rpc_ok(request_id, v),
                    Err(e) => rpc_err(request_id, format!("serialize worktree failed: {e}")),
                },
                Err(e) => rpc_err(request_id, e.to_string()),
            }
        }
        "threadHandoff.applyBundle" => {
            let Some(target_repo) = params
                .get("targetRepo")
                .or_else(|| params.get("cwd"))
                .and_then(Value::as_str)
            else {
                return rpc_err(request_id, "missing required param: targetRepo (or cwd)");
            };
            let rev_spec = params
                .get("revSpec")
                .and_then(Value::as_str)
                .unwrap_or("HEAD");

            let (bundle_path, temp_file): (PathBuf, Option<PathBuf>) =
                if let Some(hex_str) = params.get("bundleHex").and_then(Value::as_str) {
                    let bytes = match hex::decode(hex_str.trim()) {
                        Ok(b) => b,
                        Err(e) => return rpc_err(request_id, format!("invalid bundleHex: {e}")),
                    };
                    let tmp_path = std::env::temp_dir()
                        .join(format!("falq-handoff-{}.bundle", uuid::Uuid::new_v4()));
                    if let Err(e) = tokio::fs::write(&tmp_path, &bytes).await {
                        return rpc_err(
                            request_id,
                            format!("failed to write temp bundle file: {e}"),
                        );
                    }
                    (tmp_path.clone(), Some(tmp_path))
                } else if let Some(path_str) = params.get("bundlePath").and_then(Value::as_str) {
                    (PathBuf::from(path_str), None)
                } else {
                    return rpc_err(request_id, "missing required param: bundlePath or bundleHex");
                };

            let repo = Path::new(target_repo);
            let verify_res = falq_scm::git::verify_handoff_bundle(repo, &bundle_path).await;
            let bp_str = bundle_path.to_string_lossy().into_owned();
            let result = match verify_res {
                Ok(verified) => {
                    match falq_scm::git::run_git(repo, &["fetch", &bp_str, rev_spec]).await {
                        Ok(_) => rpc_ok(
                            request_id,
                            json!({
                                "applied": true,
                                "targetRepo": target_repo,
                                "revSpec": rev_spec,
                                "verified": verified,
                            }),
                        ),
                        Err(e) => rpc_err(request_id, format!("bundle fetch failed: {e}")),
                    }
                }
                Err(e) => rpc_err(request_id, format!("bundle verify failed: {e}")),
            };
            if let Some(tmp) = temp_file {
                let _ = tokio::fs::remove_file(tmp).await;
            }
            result
        }
        "delegate_task" => {
            let task_id = params
                .get("taskId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("ntask_{}", uuid::Uuid::new_v4()));
            let title = params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("remote-task");
            let target = params
                .get("target")
                .and_then(Value::as_str)
                .unwrap_or(machine_id);
            rpc_ok(
                request_id,
                json!({
                    "accepted": true,
                    "taskId": task_id,
                    "machineId": machine_id,
                    "target": target,
                    "title": title,
                    "status": "accepted",
                }),
            )
        }
        other => rpc_err(request_id, format!("unsupported remote rpc method: {other}")),
    }
}
