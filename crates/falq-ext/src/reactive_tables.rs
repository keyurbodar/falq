//! Rust-owned fine-grained reactive tables (Pi Roam "Things") backed by SQLite
//! (`ext_reactive_rows`) and `eyeball_im::ObservableVector<ReactiveRow>`.
//!
//! Every mutation persists to SQLite, updates the in-memory `ObservableVector`,
//! converts the resulting `VectorDiff` into surgical [`RowSplice`] frames, and
//! publishes them onto the [`Hub`] channel `ext:table:{plugin_id}:{table_name}`.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use eyeball_im::{ObservableVector, VectorDiff};
use falq_realtime::Hub;
use falq_realtime::pack::{RowSplice, vector_diff_to_splices};
use falq_store::Store;
use falq_types::DomainError;
use futures_util::StreamExt;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::schema::now_ms;

/// Canonical persistent row stored in `ext_reactive_rows` and replicated via `RowSplice`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReactiveRow {
    pub row_id: String,
    pub data: serde_json::Value,
    pub updated_at_ms: i64,
}

type TableKey = (String, String);

struct TableState {
    view_id: u64,
    epoch: u64,
    seq: u64,
    vec: ObservableVector<ReactiveRow>,
    stream: eyeball_im::VectorSubscriberStream<ReactiveRow>,
}

impl TableState {
    fn new(view_id: u64, initial_rows: Vec<ReactiveRow>) -> Self {
        let mut vec = ObservableVector::new();
        for row in initial_rows {
            vec.push_back(row);
        }
        let (_, stream) = vec.subscribe().into_values_and_stream();
        Self {
            view_id,
            epoch: 1,
            seq: 0,
            vec,
            stream,
        }
    }

    async fn drain_next_diff(&mut self) -> Option<VectorDiff<ReactiveRow>> {
        self.stream.next().await
    }
}

/// Manages persistent reactive plugin tables synchronized with `Hub` via `RowSplice` diffs.
pub struct ReactiveTableManager {
    store: Arc<Store>,
    hub: Arc<Hub>,
    tables: Mutex<BTreeMap<TableKey, TableState>>,
    next_view_id: AtomicU64,
}

impl fmt::Debug for ReactiveTableManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReactiveTableManager")
            .field("next_view_id", &self.next_view_id.load(Ordering::Relaxed))
            .finish()
    }
}

impl ReactiveTableManager {
    /// Creates a new [`ReactiveTableManager`] sharing the given [`Store`] and [`Hub`].
    #[must_use]
    pub fn new(store: Arc<Store>, hub: Arc<Hub>) -> Self {
        Self {
            store,
            hub,
            tables: Mutex::new(BTreeMap::new()),
            next_view_id: AtomicU64::new(1),
        }
    }

    /// Returns the canonical `Hub` channel name for a plugin table.
    #[must_use]
    pub fn channel_name(plugin_id: &str, table_name: &str) -> String {
        format!("ext:table:{plugin_id}:{table_name}")
    }

    async fn load_rows_from_db(
        &self,
        plugin_id: &str,
        table_name: &str,
    ) -> Result<Vec<ReactiveRow>, DomainError> {
        let pid = plugin_id.to_owned();
        let tname = table_name.to_owned();
        self.store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT row_id, data_json, updated_at_ms
                     FROM ext_reactive_rows
                     WHERE plugin_id = ?1 AND table_name = ?2
                     ORDER BY sort_order ASC, row_id ASC",
                )?;
                let rows = stmt
                    .query_map(params![pid, tname], |r| {
                        let row_id: String = r.get(0)?;
                        let data_json: String = r.get(1)?;
                        let updated_at_ms: i64 = r.get(2)?;
                        let data = serde_json::from_str(&data_json).unwrap_or(serde_json::Value::Null);
                        Ok(ReactiveRow {
                            row_id,
                            data,
                            updated_at_ms,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("reactive list_rows failed: {e}")))
    }

    async fn ensure_table_loaded<'a>(
        &self,
        tables: &'a mut BTreeMap<TableKey, TableState>,
        plugin_id: &str,
        table_name: &str,
    ) -> Result<&'a mut TableState, DomainError> {
        let key = (plugin_id.to_owned(), table_name.to_owned());
        if !tables.contains_key(&key) {
            let rows = self.load_rows_from_db(plugin_id, table_name).await?;
            let view_id = self.next_view_id.fetch_add(1, Ordering::Relaxed);
            tables.insert(key.clone(), TableState::new(view_id, rows));
        }
        tables
            .get_mut(&key)
            .ok_or_else(|| DomainError::Internal("reactive table state missing after load".to_owned()))
    }

    fn publish_splices(&self, plugin_id: &str, table_name: &str, splices: &[RowSplice]) {
        if splices.is_empty() {
            return;
        }
        let channel = Self::channel_name(plugin_id, table_name);
        for splice in splices {
            let _ = self.hub.publish(&channel, "row_splice", splice);
        }
    }

    /// Inserts or updates a row in SQLite + `ObservableVector`, emitting a live `RowSplice`.
    pub async fn upsert_row(
        &self,
        plugin_id: &str,
        table_name: &str,
        row_id: &str,
        data: serde_json::Value,
    ) -> Result<ReactiveRow, DomainError> {
        let updated_at_ms = now_ms();
        let data_json = serde_json::to_string(&data).map_err(|e| DomainError::InvalidRequest {
            reason: "invalid_json",
            message: format!("failed to serialize reactive row: {e}"),
            detail: None,
        })?;
        let row = ReactiveRow {
            row_id: row_id.to_owned(),
            data,
            updated_at_ms,
        };

        let mut tables = self.tables.lock().await;
        let state = self
            .ensure_table_loaded(&mut tables, plugin_id, table_name)
            .await?;

        let existing_idx = state.vec.iter().position(|r| r.row_id == row_id);
        let sort_order = existing_idx.unwrap_or(state.vec.len()) as i64;

        // Persist first so live state never diverges from durable SQLite on error.
        let pid = plugin_id.to_owned();
        let tname = table_name.to_owned();
        let rid = row_id.to_owned();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO ext_reactive_rows (plugin_id, table_name, row_id, sort_order, data_json, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(plugin_id, table_name, row_id) DO UPDATE SET
                       data_json = excluded.data_json,
                       updated_at_ms = excluded.updated_at_ms",
                )?;
                stmt.execute(params![pid, tname, rid, sort_order, data_json, updated_at_ms])?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("reactive upsert_row failed: {e}")))?;

        match existing_idx {
            Some(idx) => {
                state.vec.set(idx, row.clone());
            }
            None => {
                state.vec.push_back(row.clone());
            }
        }

        let total_rows = state.vec.len() as u64;
        let splices = if let Some(diff) = state.drain_next_diff().await {
            vector_diff_to_splices(
                state.view_id,
                state.epoch,
                &mut state.seq,
                total_rows,
                diff,
                |r| r.row_id.clone(),
            )
        } else {
            Vec::new()
        };
        drop(tables);

        self.publish_splices(plugin_id, table_name, &splices);
        Ok(row)
    }

    /// Deletes a row from SQLite + `ObservableVector`, emitting a live `remove` `RowSplice`.
    /// Returns `true` if a row existed and was removed.
    pub async fn delete_row(
        &self,
        plugin_id: &str,
        table_name: &str,
        row_id: &str,
    ) -> Result<bool, DomainError> {
        let mut tables = self.tables.lock().await;
        let state = self
            .ensure_table_loaded(&mut tables, plugin_id, table_name)
            .await?;

        let existing_idx = state.vec.iter().position(|r| r.row_id == row_id);
        let pid = plugin_id.to_owned();
        let tname = table_name.to_owned();
        let rid = row_id.to_owned();
        let deleted = self
            .store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "DELETE FROM ext_reactive_rows WHERE plugin_id = ?1 AND table_name = ?2 AND row_id = ?3",
                )?;
                let n = stmt.execute(params![pid, tname, rid])?;
                Ok(n > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("reactive delete_row failed: {e}")))?;

        let Some(idx) = existing_idx else {
            return Ok(deleted);
        };

        state.vec.remove(idx);
        let total_rows = state.vec.len() as u64;
        let mut splices = if let Some(diff) = state.drain_next_diff().await {
            vector_diff_to_splices(
                state.view_id,
                state.epoch,
                &mut state.seq,
                total_rows,
                diff,
                |r| r.row_id.clone(),
            )
        } else {
            Vec::new()
        };
        for splice in &mut splices {
            if splice.row_id.is_empty() {
                splice.row_id = row_id.to_owned();
            }
        }
        drop(tables);

        self.publish_splices(plugin_id, table_name, &splices);
        Ok(deleted || !splices.is_empty())
    }

    /// Lists all rows in `(plugin_id, table_name)` ordered by `sort_order, row_id`.
    pub async fn list_rows(
        &self,
        plugin_id: &str,
        table_name: &str,
    ) -> Result<Vec<ReactiveRow>, DomainError> {
        self.load_rows_from_db(plugin_id, table_name).await
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use falq_store::StoreOptions;

    use super::*;
    use crate::schema::init_schema;

    #[tokio::test]
    async fn upsert_update_delete_persist_and_emit_row_splices() {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let hub = Hub::new();
        let mgr = ReactiveTableManager::new(Arc::clone(&store), Arc::clone(&hub));

        let channel = ReactiveTableManager::channel_name("notes", "items");
        let mut sub = hub.subscribe(&channel, None, None);

        // 1. Insert row -> emits "insert" RowSplice and persists to SQLite.
        let inserted = mgr
            .upsert_row("notes", "items", "r1", serde_json::json!({"title": "Hello"}))
            .await
            .unwrap();
        assert_eq!(inserted.row_id, "r1");

        let frame1 = sub.rx.recv().await.unwrap();
        assert_eq!(frame1.event, "row_splice");
        let sp1: RowSplice = serde_json::from_slice(&frame1.data).unwrap();
        assert_eq!(sp1.op, "insert");
        assert_eq!(sp1.row_id, "r1");
        assert_eq!(sp1.total_rows, 1);

        // 2. Update same row -> emits "update" RowSplice and updates SQLite.
        mgr.upsert_row("notes", "items", "r1", serde_json::json!({"title": "Updated"}))
            .await
            .unwrap();

        let frame2 = sub.rx.recv().await.unwrap();
        let sp2: RowSplice = serde_json::from_slice(&frame2.data).unwrap();
        assert_eq!(sp2.op, "update");
        assert_eq!(sp2.row_id, "r1");
        assert_eq!(sp2.total_rows, 1);

        let rows = mgr.list_rows("notes", "items").await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].data["title"], "Updated");

        // 3. Delete row -> emits "remove" RowSplice and deletes from SQLite.
        let removed = mgr.delete_row("notes", "items", "r1").await.unwrap();
        assert!(removed);

        let frame3 = sub.rx.recv().await.unwrap();
        let sp3: RowSplice = serde_json::from_slice(&frame3.data).unwrap();
        assert_eq!(sp3.op, "remove");
        assert_eq!(sp3.row_id, "r1");
        assert_eq!(sp3.total_rows, 0);

        let rows_after = mgr.list_rows("notes", "items").await.unwrap();
        assert!(rows_after.is_empty());

        // Deleting a non-existent row returns false and emits nothing.
        assert!(!mgr.delete_row("notes", "items", "missing").await.unwrap());
    }
}
