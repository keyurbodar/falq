//! `falq` — Rust 2024 AI Agent OS & Control Plane Binary.
//!
//! Subcommands:
//! - `falq serve`   — boots `falq.db` + `cache.db` + `falq-durable` recovery loop + `axum 0.8` + `yawc` `/ws`
//! - `falq openapi` — emits the live OpenAPI 3.1 JSON spec to stdout
//! - `falq doctor`  — prints workspace/toolchain/DB diagnostics

#![forbid(unsafe_code)]

use std::fs::OpenOptions;
use std::io::Write as _;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use clap::{Parser, Subcommand};
use falq_api::{AppState, build_router_with_web_dir, openapi::build_openapi_doc};
use falq_harnesses::HarnessWatcher;
use falq_store::{Store, StoreOptions};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Parser)]
#[command(name = "falq", version, about = "Falq Rust 2024 AI Agent OS & Control Plane")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Start the Falq control plane HTTP + WebSocket server.
    Serve {
        /// Bind address (e.g. 127.0.0.1:4242).
        #[arg(long, env = "FALQ_BIND", default_value = "127.0.0.1:4242")]
        bind: SocketAddr,
        /// Persistent data directory for falq.db, cache.db, blobs, and vault.key.
        #[arg(long, env = "FALQ_DATA_DIR")]
        data_dir: Option<PathBuf>,
        /// Optional built Web UI dist directory to serve as SPA fallback.
        #[arg(long, env = "FALQ_WEB_DIST")]
        web_dist: Option<PathBuf>,
    },
    /// Print the OpenAPI 3.1 specification as JSON.
    Openapi,
    /// Print runtime diagnostics and installed ACP agents.
    Doctor,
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
        Commands::Openapi => {
            let doc = build_openapi_doc();
            println!("{}", serde_json::to_string_pretty(&doc)?);
        }
        Commands::Doctor => {
            let acp = falq_harnesses::list_acp_registry_entries();
            let installed: Vec<&str> = acp
                .iter()
                .filter(|a| a.installed)
                .map(|a| a.id.as_str())
                .collect();
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "service": "falq",
                    "version": env!("CARGO_PKG_VERSION"),
                    "pid": std::process::id(),
                    "acpAgentsInstalled": installed,
                    "acpAgentsTotal": acp.len(),
                }))?
            );
        }
        Commands::Serve {
            bind,
            data_dir,
            web_dist,
        } => {
            let resolved_dir = data_dir.or_else(|| {
                std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".falq"))
            });
            // Single-instance advisory lockfile (Rust std File::try_lock — zero unsafe).
            let _instance_lock = if let Some(dir) = resolved_dir.as_ref() {
                std::fs::create_dir_all(dir)?;
                let lock_path = dir.join("falq.lock");
                let mut lock_file = OpenOptions::new()
                    .create(true)
                    .read(true)
                    .write(true)
                    .truncate(false)
                    .open(&lock_path)?;
                if lock_file.try_lock().is_err() {
                    return Err(format!(
                        "another falq serve instance already holds lockfile {}",
                        lock_path.display()
                    )
                    .into());
                }
                let _ = lock_file.set_len(0);
                let _ = writeln!(lock_file, "{}", std::process::id());
                Some(lock_file)
            } else {
                None
            };
            let resolved_web_dist = web_dist.or_else(|| {
                let candidate = PathBuf::from("web/apps/web/dist");
                candidate.is_dir().then_some(candidate)
            });
            let store = Store::open(StoreOptions {
                data_dir: resolved_dir.clone(),
                ..Default::default()
            })?;
            let state = AppState::init(store).await?;

            // Startup crash recovery: park AtMostOnce runs, mark orphaned bg_tasks stopped.
            let orphaned = state.kernel.mark_orphaned_bg_tasks_stopped().await?;
            let resumable = state.kernel.recover_interrupted_runs().await?;
            tracing::info!(
                orphaned_bg_tasks = orphaned,
                resumable_runs = resumable.len(),
                epoch = state.hub.epoch(),
                "falq durable startup recovery complete"
            );

            let shutdown = CancellationToken::new();
            let recovery_handle = state.kernel.spawn_recovery_loop(
                Duration::from_millis(250),
                shutdown.clone(),
                |run_id| tracing::debug!(%run_id, "woke due durable timer"),
            );

            // Periodic idle SQLite WAL checkpoint + 4ms budgeted incremental vacuum + worktreeCleanup.
            let maint_store = std::sync::Arc::clone(&state.store);
            let maint_ops = std::sync::Arc::clone(&state.ops);
            let maint_shutdown = shutdown.clone();
            let maint_handle = tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_secs(60));
                tick.tick().await;
                loop {
                    tokio::select! {
                        () = maint_shutdown.cancelled() => break,
                        _ = tick.tick() => {
                            let _ = maint_store.reclaim_incremental_budgeted(4).await;
                            let _ = maint_store.run_idle_maintenance().await;

                            if let Some(ref val) = maint_ops.settings.snapshot().settings.worktree_cleanup
                                && !val.is_null()
                            {
                                let policy = falq_scm::WorktreeCleanupPolicy::from_settings_json(val);
                                let mut roots = Vec::<PathBuf>::new();
                                if let Ok(db_roots) = maint_store
                                    .read(|conn| {
                                        let mut out = Vec::<String>::new();
                                        if let Ok(mut stmt) =
                                            conn.prepare("SELECT root_path FROM projects")
                                            && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0))
                                        {
                                            for row in rows.flatten() {
                                                if !row.is_empty() {
                                                    out.push(row);
                                                }
                                            }
                                        }
                                        if let Ok(mut stmt) =
                                            conn.prepare("SELECT workspace_root FROM scm_projects")
                                            && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0))
                                        {
                                            for row in rows.flatten() {
                                                if !row.is_empty() {
                                                    out.push(row);
                                                }
                                            }
                                        }
                                        Ok(out)
                                    })
                                    .await
                                {
                                    for r in db_roots {
                                        let p = PathBuf::from(r);
                                        if p.is_dir() && !roots.contains(&p) {
                                            roots.push(p);
                                        }
                                    }
                                }
                                if let Ok(cwd) = std::env::current_dir()
                                    && cwd.is_dir()
                                    && !roots.contains(&cwd)
                                {
                                    roots.push(cwd);
                                }
                                for root in roots {
                                    match falq_scm::run_worktree_cleanup(&root, &[], &policy).await {
                                        Ok(report) if !report.pruned.is_empty() => {
                                            tracing::info!(
                                                repo = %root.display(),
                                                scanned = report.scanned,
                                                pruned = report.pruned.len(),
                                                skipped_dirty = report.skipped_dirty.len(),
                                                dry_run = policy.dry_run,
                                                "worktreeCleanup completed"
                                            );
                                        }
                                        Ok(report) => {
                                            tracing::debug!(
                                                repo = %root.display(),
                                                scanned = report.scanned,
                                                "worktreeCleanup found no eligible worktrees"
                                            );
                                        }
                                        Err(e) => {
                                            tracing::debug!(
                                                repo = %root.display(),
                                                error = %e,
                                                "worktreeCleanup skipped repo"
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            });

            // Start kernel filesystem watcher on current working directory if accessible.
            let _watcher = std::env::current_dir().ok().and_then(|cwd| {
                HarnessWatcher::start(cwd, Vec::new(), std::sync::Arc::clone(&state.hub)).ok()
            });

            let app = build_router_with_web_dir(state, resolved_web_dist);
            let listener = tokio::net::TcpListener::bind(bind).await?;
            tracing::info!(%bind, "falq control plane listening");

            let sig_shutdown = shutdown.clone();
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = tokio::signal::ctrl_c().await;
                    sig_shutdown.cancel();
                })
                .await?;

            shutdown.cancel();
            let _ = recovery_handle.await;
            let _ = maint_handle.await;
        }
    }
    Ok(())
}
