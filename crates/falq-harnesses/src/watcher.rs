//! Kernel-level filesystem watcher (`notify` + `notify-debouncer-mini`) replacing polling:
//! watches provider config directories, `.claude/commands`, `.agents/skills`, and workspace files
//! and immediately publishes live catalog/command/skill updates onto `falq_realtime::Hub`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use falq_realtime::Hub;
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, new_debouncer};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::capabilities::{discover_skills, discover_slash_commands};
use crate::error::HarnessError;

/// Realtime channel where instant model/provider/command/skill change events are published.
pub const CATALOG_WATCH_CHANNEL: &str = "provider:catalog";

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
                let _ = hub.publish(CATALOG_WATCH_CHANNEL, "catalog.changed", &payload);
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

    /// Returns the paths actively watched by the OS kernel.
    #[must_use]
    pub fn watched_roots(&self) -> &[PathBuf] {
        &self.watched_roots
    }
}
