//! Isolated disposable in-memory `PreviewProjection` sessions for safely testing
//! plugin UI, mutations, and theme seeds without touching the live `Store` or `Hub`.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use falq_realtime::Hub;
use falq_store::{Store, StoreOptions};
use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::reactive_tables::ReactiveTableManager;
use crate::schema::{init_schema, now_ms};

/// Summary metadata for an active disposable preview session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSessionSummary {
    pub preview_id: String,
    pub plugin_id: Option<String>,
    pub theme_seed: Option<String>,
    pub created_at_ms: i64,
}

/// Live handle to an isolated in-memory preview session.
#[derive(Clone, Debug)]
pub struct PreviewSession {
    pub summary: PreviewSessionSummary,
    pub store: Arc<Store>,
    pub hub: Arc<Hub>,
    pub tables: Arc<ReactiveTableManager>,
}

/// Manages disposable in-memory [`PreviewSession`] instances.
pub struct PreviewProjectionManager {
    sessions: Mutex<BTreeMap<String, PreviewSession>>,
}

impl fmt::Debug for PreviewProjectionManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreviewProjectionManager").finish()
    }
}

impl Default for PreviewProjectionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PreviewProjectionManager {
    /// Creates an empty [`PreviewProjectionManager`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(BTreeMap::new()),
        }
    }

    /// Creates a new isolated in-memory preview session seeded with synthetic threads/events.
    pub async fn create_preview(
        &self,
        plugin_id: Option<String>,
        theme_seed: Option<String>,
    ) -> Result<PreviewSession, DomainError> {
        let preview_id = format!("preview-{}", Uuid::new_v4().simple());
        let created_at_ms = now_ms();

        // Completely isolated in-memory SQLite store + isolated Hub.
        let store = Store::open(StoreOptions::default())
            .map_err(|e| DomainError::Internal(format!("preview store open failed: {e}")))?;
        init_schema(&store).await?;
        let hub = Hub::new();
        let tables = Arc::new(ReactiveTableManager::new(Arc::clone(&store), Arc::clone(&hub)));

        // Seed synthetic preview thread & event rows strictly inside the preview store.
        let seed_plugin = plugin_id.as_deref().unwrap_or("falq.preview");
        tables
            .upsert_row(
                seed_plugin,
                "threads",
                "preview-thr-1",
                serde_json::json!({
                    "title": "Sample Preview Thread",
                    "status": "idle",
                    "themeSeed": theme_seed,
                    "synthetic": true,
                }),
            )
            .await?;
        tables
            .upsert_row(
                seed_plugin,
                "events",
                "preview-ev-1",
                serde_json::json!({
                    "threadId": "preview-thr-1",
                    "kind": "assistant_message",
                    "text": "Preview sandbox initialized with isolated Store and Hub.",
                    "synthetic": true,
                }),
            )
            .await?;

        let session = PreviewSession {
            summary: PreviewSessionSummary {
                preview_id: preview_id.clone(),
                plugin_id,
                theme_seed,
                created_at_ms,
            },
            store,
            hub,
            tables,
        };

        let mut guard = self.sessions.lock().await;
        guard.insert(preview_id, session.clone());
        Ok(session)
    }

    /// Returns a cloned handle to an active preview session, if it exists.
    pub async fn get_preview(&self, preview_id: &str) -> Option<PreviewSession> {
        let guard = self.sessions.lock().await;
        guard.get(preview_id).cloned()
    }

    /// Lists summary metadata for all active preview sessions.
    pub async fn list_previews(&self) -> Vec<PreviewSessionSummary> {
        let guard = self.sessions.lock().await;
        guard.values().map(|s| s.summary.clone()).collect()
    }

    /// Disposes of a preview session and drops its isolated in-memory `Store` and `Hub`.
    /// Returns `true` if a matching session existed and was removed.
    pub async fn close_preview(&self, preview_id: &str) -> bool {
        let mut guard = self.sessions.lock().await;
        guard.remove(preview_id).is_some()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn preview_mutations_never_leak_into_live_store_or_hub() {
        let live_store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&live_store).await.unwrap();
        let live_hub = Hub::new();
        let live_tables = ReactiveTableManager::new(Arc::clone(&live_store), Arc::clone(&live_hub));

        let live_channel = ReactiveTableManager::channel_name("demo.plugin", "threads");
        let mut live_sub = live_hub.subscribe(&live_channel, None, None);

        let previews = PreviewProjectionManager::new();
        let session = previews
            .create_preview(Some("demo.plugin".to_owned()), Some("#6366f1".to_owned()))
            .await
            .unwrap();

        // Preview has seeded synthetic data.
        let seeded = session.tables.list_rows("demo.plugin", "threads").await.unwrap();
        assert_eq!(seeded.len(), 1);
        assert_eq!(seeded[0].row_id, "preview-thr-1");

        // Mutate inside preview session.
        let preview_channel = ReactiveTableManager::channel_name("demo.plugin", "threads");
        let mut preview_sub = session.hub.subscribe(&preview_channel, None, None);
        session
            .tables
            .upsert_row(
                "demo.plugin",
                "threads",
                "preview-thr-2",
                serde_json::json!({"title": "Mutated In Preview"}),
            )
            .await
            .unwrap();
        let ev = preview_sub.rx.recv().await.unwrap();
        assert_eq!(ev.event, "row_splice");

        // Live Store and Live Hub must remain completely untouched.
        let live_rows = live_tables.list_rows("demo.plugin", "threads").await.unwrap();
        assert!(live_rows.is_empty());
        assert!(live_sub.rx.try_recv().is_err());

        // Disposing cleans up the preview manager cleanly.
        let id = session.summary.preview_id.clone();
        assert!(previews.close_preview(&id).await);
        assert!(previews.get_preview(&id).await.is_none());
        assert!(!previews.close_preview(&id).await);
    }
}
