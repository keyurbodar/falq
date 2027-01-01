//! Kernel-level filesystem watcher (`notify` + `notify-debouncer-mini`) replacing polling:
//! watches provider config directories, `.claude/commands`, `.agents/skills`, and workspace files
//! and immediately publishes live catalog/command/skill updates onto `falq_realtime::Hub`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use falq_realtime::Hub;
use falq_types::StreamTopic;
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, new_debouncer};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::capabilities::{discover_skills, discover_slash_commands};
use crate::error::HarnessError;
use crate::registry::ProviderRegistry;
use crate::types::ProviderCatalog;

/// Returns existing provider config/cache directories to watch for live model updates.
#[must_use]
pub fn provider_watch_dirs() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Vec::new();
    };
    [
        ".codex",
        ".codex/skills",
        ".codex/prompts",
        ".claude",
        ".claude/skills",
        ".claude/commands",
        ".claude/cache/model-catalog",
        ".agents/skills",
        ".gemini/config/skills",
        ".config/opencode",
        ".config/opencode/skills",
        ".config/opencode/commands",
        ".local/share/opencode",
        ".pi/agent",
        ".pi/skills",
        ".config/muse",
        ".t3/skills",
        ".t3/commands",
    ]
    .into_iter()
    .map(|rel| home.join(rel))
    .filter(|p| p.is_dir())
    .collect()
}

/// Skips high-churn WAL/SHM/lock/log/session files so CLI model probes never self-trigger.
fn is_noisy_watch_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return true;
    };
    if name.ends_with(".lock")
        || name.ends_with("-wal")
        || name.ends_with("-shm")
        || name.ends_with(".sqlite")
        || name.ends_with(".sqlite3")
        || name.ends_with(".db")
        || name.ends_with(".jsonl")
        || name.ends_with(".tmp")
    {
        return true;
    }
    let lossy = path.to_string_lossy();
    lossy.contains("/log/")
        || lossy.contains("/logs/")
        || lossy.contains("/sessions/")
        || lossy.contains("/shell_snapshots/")
        || lossy.contains("/telemetry/")
        || lossy.contains("/backups/")
        || lossy.contains("/file-history/")
        || lossy.contains("/session-env/")
}

/// Live notification emitted whenever a watched provider config, skill, or command file changes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CatalogWatchEvent {
    pub kind: String,
    pub changed_paths: Vec<String>,
    pub command_count: usize,
    pub skill_count: usize,
}

/// Active kernel file-watcher handle; stops cleanly when dropped.
pub struct HarnessWatcher {
    _debouncer: notify_debouncer_mini::Debouncer<RecommendedWatcher>,
    watched_roots: Vec<PathBuf>,
}

impl std::fmt::Debug for HarnessWatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HarnessWatcher")
            .field("watched_roots", &self.watched_roots)
            .finish()
    }
}

impl HarnessWatcher {
    /// Starts a debounced kernel watcher (`inotify` / `FSEvents` / `ReadDirectoryChangesW`)
    /// over `workspace_root` and optional extra provider config paths.
    pub fn start(
        workspace_root: PathBuf,
        extra_paths: Vec<PathBuf>,
        hub: Arc<Hub>,
    ) -> Result<Self, HarnessError> {
        let ws_clone = workspace_root.clone();
        let mut debouncer = new_debouncer(
            Duration::from_millis(120),
            move |res: DebounceEventResult| {
                let Ok(events) = res else {
                    return;
                };
                if events.is_empty() {
                    return;
                }
                let changed_paths: Vec<String> = events
                    .into_iter()
                    .map(|e| e.path.to_string_lossy().into_owned())
                    .collect();
                let commands = discover_slash_commands(&ws_clone);
                let skills = discover_skills(&ws_clone);
                let payload = CatalogWatchEvent {
                    kind: "catalog.changed".to_owned(),
                    changed_paths,
                    command_count: commands.len(),
                    skill_count: skills.len(),
                };
                let _ = hub.publish_topic(&StreamTopic::ServerConfig, "catalog.changed", &payload);
            },
        )
        .map_err(|e| HarnessError::Protocol {
            driver: "watcher".to_owned(),
            message: format!("notify debouncer init failed: {e}"),
        })?;

        let mut watched_roots = Vec::new();
        for rel in [
            ".claude/commands",
            ".claude/skills",
            ".agents/skills",
            ".falq/commands",
            ".falq/skills",
            ".cursor/commands",
        ] {
            let p = workspace_root.join(rel);
            if p.exists() && debouncer.watcher().watch(&p, RecursiveMode::Recursive).is_ok() {
                watched_roots.push(p);
            }
        }
        for p in extra_paths {
            if p.exists() && debouncer.watcher().watch(&p, RecursiveMode::NonRecursive).is_ok() {
                watched_roots.push(p);
            }
        }

        Ok(Self {
            _debouncer: debouncer,
            watched_roots,
        })
    }

    /// Starts a debounced (250ms) kernel watcher over provider config/cache directories.
    /// Whenever any relevant file changes, calls `registry.refresh()` and invokes `on_refresh`.
    pub fn start_provider_watcher<F>(
        watch_dirs: Vec<PathBuf>,
        registry: Arc<ProviderRegistry>,
        on_refresh: F,
    ) -> Result<Self, HarnessError>
    where
        F: Fn(ProviderCatalog) + Send + Sync + 'static,
    {
        let mut debouncer = new_debouncer(
            Duration::from_millis(250),
            move |res: DebounceEventResult| {
                let Ok(events) = res else {
                    return;
                };
                if !events.iter().any(|e| !is_noisy_watch_path(&e.path)) {
                    return;
                }
                if let Ok(catalog) = registry.refresh() {
                    on_refresh(catalog);
                }
            },
        )
        .map_err(|e| HarnessError::Protocol {
            driver: "provider-watcher".to_owned(),
            message: format!("notify debouncer init failed: {e}"),
        })?;

        let mut watched_roots = Vec::new();
        for dir in watch_dirs {
            if dir.is_dir() && debouncer.watcher().watch(&dir, RecursiveMode::NonRecursive).is_ok()
            {
                watched_roots.push(dir);
            }
        }

        Ok(Self {
            _debouncer: debouncer,
            watched_roots,
        })
    }

    /// Returns the paths actively watched by the OS kernel.
    #[must_use]
    pub fn watched_roots(&self) -> &[PathBuf] {
        &self.watched_roots
    }
}
