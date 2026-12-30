//! Multi-VPS Peer Links (all 10 `peerLinks.*` RPCs: list, names, link, unlink, answerRequest,
//! subscribeThread, threadHistoryPage, threadItem, pairClient, pairLink), peer fencing,
//! and Server Updates metadata.

use std::sync::Arc;

use falq_realtime::Hub;
use falq_store::Store;
use falq_types::{DomainError, EnvironmentId, ThreadId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{generate_pairing_token, hash_token_hex, now_ms};

/// Persisted multi-VPS peer link record (`peerLinks.list`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinkRecord {
    pub id: String,
    pub peer_name: String,
    pub endpoint_url: String,
    pub environment_id: EnvironmentId,
    pub status: String,
    pub fence_epoch: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Input for `peerLinks.link`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinkInput {
    pub peer_name: String,
    pub endpoint_url: String,
    #[serde(default)]
    pub environment_id: Option<EnvironmentId>,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
}

/// Pairing credential result returned by `peerLinks.pairClient` / `peerLinks.pairLink`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PeerPairingResult {
    pub id: String,
    pub code: String,
    pub purpose: String,
    pub expires_at_ms: i64,
}

/// Input for `peerLinks.answerRequest`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PeerAnswerRequestInput {
    pub request_id: String,
    pub answer: serde_json::Value,
}

/// Server release/update metadata (`server.getNpmRelease`, `server.updateServer`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerReleaseInfo {
    pub current_version: String,
    pub latest_version: String,
    pub channel: String,
    pub update_available: bool,
    pub checked_at_ms: i64,
}

/// Multi-VPS peer link service backed by SQLite (`ops_peer_links`, `ops_peer_requests`).
pub struct PeerLinksService {
    store: Arc<Store>,
    hub: Arc<Hub>,
}

impl std::fmt::Debug for PeerLinksService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PeerLinksService").finish()
    }
}

impl PeerLinksService {
    /// Creates a new [`PeerLinksService`].
    #[must_use]
    pub fn new(store: Arc<Store>, hub: Arc<Hub>) -> Self {
        Self { store, hub }
    }

    /// Lists all configured peer links (`peerLinks.list`).
    pub async fn list(&self) -> Result<Vec<PeerLinkRecord>, DomainError> {
        self.store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, peer_name, endpoint_url, environment_id, status, fence_epoch, last_seen_ms, metadata_json, created_at_ms, updated_at_ms
                     FROM ops_peer_links ORDER BY created_at_ms DESC",
                )?;
                let rows = stmt
                    .query_map([], map_peer_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("list peer links: {e}")))
    }

    /// Returns peer display names (`peerLinks.names`).
    pub async fn names(&self) -> Result<Vec<String>, DomainError> {
        Ok(self.list().await?.into_iter().map(|p| p.peer_name).collect())
    }

    /// Links a remote VPS peer (`peerLinks.link`).
    pub async fn link(&self, input: PeerLinkInput) -> Result<PeerLinkRecord, DomainError> {
        let name = input.peer_name.trim();
        let url = input.endpoint_url.trim();
        if name.is_empty() || url.is_empty() {
            return Err(DomainError::InvalidRequest {
                reason: "invalid_peer_link",
                message: "peerName and endpointUrl are required.".to_owned(),
                detail: None,
            });
        }
        let id = format!("prl_{}", Uuid::new_v4().simple());
        let env_id = input.environment_id.unwrap_or_else(EnvironmentId::generate);
        let now = now_ms();
        let meta_json = input
            .metadata
            .as_ref()
            .map(|v| serde_json::to_string(v).unwrap_or_default());

        let record = PeerLinkRecord {
            id: id.clone(),
            peer_name: name.to_owned(),
            endpoint_url: url.to_owned(),
            environment_id: env_id.clone(),
            status: "connected".to_owned(),
            fence_epoch: 1,
            last_seen_ms: Some(now),
            metadata: input.metadata,
            created_at_ms: now,
            updated_at_ms: now,
        };

        let name_s = name.to_owned();
        let url_s = url.to_owned();
        let env_s = env_id.to_string();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_peer_links (id, peer_name, endpoint_url, environment_id, status, fence_epoch, last_seen_ms, metadata_json, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, 'connected', 1, ?5, ?6, ?5, ?5)",
                    rusqlite::params![id, name_s, url_s, env_s, now, meta_json],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("insert peer link: {e}")))?;

        let _ = self.hub.publish("peer:links", "peerLinked", &record);
        Ok(record)
    }

    /// Removes a peer link (`peerLinks.unlink`).
    pub async fn unlink(&self, link_id: &str) -> Result<bool, DomainError> {
        let id_s = link_id.to_owned();
        let removed = self
            .store
            .write(move |conn| {
                let n = conn.execute("DELETE FROM ops_peer_links WHERE id = ?1", [id_s])?;
                Ok(n > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("unlink peer: {e}")))?;
        if removed {
            let _ = self
                .hub
                .publish("peer:links", "peerUnlinked", &serde_json::json!({ "id": link_id }));
        }
        Ok(removed)
    }

    /// Increments a peer's fencing epoch and marks it fenced if requested (`fence`).
    pub async fn fence(&self, link_id: &str) -> Result<u64, DomainError> {
        let id_s = link_id.to_owned();
        let now = now_ms();
        let epoch: i64 = self
            .store
            .write(move |conn| {
                let changed = conn.execute(
                    "UPDATE ops_peer_links SET fence_epoch = fence_epoch + 1, status = 'fenced', updated_at_ms = ?2
                     WHERE id = ?1",
                    rusqlite::params![id_s, now],
                )?;
                if changed == 0 {
                    return Err(falq_store::StoreError::NotFound(format!("peer link {id_s}")));
                }
                let ep: i64 = conn.query_row(
                    "SELECT fence_epoch FROM ops_peer_links WHERE id = ?1",
                    [&id_s],
                    |r| r.get(0),
                )?;
                Ok(ep)
            })
            .await
            .map_err(|e| match e {
                falq_store::StoreError::NotFound(_) => DomainError::NotFound {
                    resource: "peer_link",
                    id: link_id.to_owned(),
                    code: "peer_link_not_found",
                },
                other @ (falq_store::StoreError::Sqlite(_)
                | falq_store::StoreError::Io(_)
                | falq_store::StoreError::WriterClosed
                | falq_store::StoreError::Crypto(_)
                | falq_store::StoreError::Invalid(_)) => {
                    DomainError::Internal(format!("fence peer link: {other}"))
                }
            })?;
        Ok(epoch.max(0) as u64)
    }

    /// Answers a pending peer request (`peerLinks.answerRequest`).
    pub async fn answer_request(&self, input: PeerAnswerRequestInput) -> Result<bool, DomainError> {
        let rid = input.request_id;
        let ans_json = serde_json::to_string(&input.answer)
            .map_err(|e| DomainError::Internal(e.to_string()))?;
        let now = now_ms();
        self.store
            .write(move |conn| {
                let n = conn.execute(
                    "UPDATE ops_peer_requests SET status = 'answered', answer_json = ?2, answered_at_ms = ?3
                     WHERE id = ?1",
                    rusqlite::params![rid, ans_json, now],
                )?;
                Ok(n > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("answer peer request: {e}")))
    }

    /// Issues a one-time pairing credential for `peerLinks.pairClient` or `peerLinks.pairLink`.
    pub async fn create_pairing_code(
        &self,
        purpose: &str,
        label: Option<String>,
    ) -> Result<PeerPairingResult, DomainError> {
        let id = format!("prc_{}", Uuid::new_v4().simple());
        let code = generate_pairing_token();
        let code_hash = hash_token_hex(&code);
        let now = now_ms();
        let expires_at_ms = now.saturating_add(10 * 60 * 1000);
        let purpose_s = purpose.to_owned();
        let id_s = id.clone();

        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_pairing_codes (id, code_hash, label, purpose, mcp_access, scopes_json, expires_at_ms, consumed_at_ms, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, NULL, '[]', ?5, NULL, ?6)",
                    rusqlite::params![id_s, code_hash, label, purpose_s, expires_at_ms, now],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("create peer pairing code: {e}")))?;

        Ok(PeerPairingResult {
            id,
            code,
            purpose: purpose.to_owned(),
            expires_at_ms,
        })
    }

    /// Returns the hub subscription channel name for `peerLinks.subscribeThread`.
    #[must_use]
    pub fn peer_thread_channel(link_id: &str, thread_id: &ThreadId) -> String {
        format!("peer:{link_id}:thread:{thread_id}")
    }

    /// Returns local release metadata (`server.getNpmRelease`).
    #[must_use]
    pub fn release_info() -> ServerReleaseInfo {
        let current = env!("CARGO_PKG_VERSION").to_owned();
        ServerReleaseInfo {
            latest_version: current.clone(),
            current_version: current,
            channel: "stable".to_owned(),
            update_available: false,
            checked_at_ms: now_ms(),
        }
    }
}

fn map_peer_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PeerLinkRecord> {
    let env_id: String = r.get(3)?;
    let epoch: i64 = r.get(5)?;
    let meta_str: Option<String> = r.get(7)?;
    let metadata = meta_str.and_then(|s| serde_json::from_str(&s).ok());
    Ok(PeerLinkRecord {
        id: r.get(0)?,
        peer_name: r.get(1)?,
        endpoint_url: r.get(2)?,
        environment_id: EnvironmentId::from(env_id),
        status: r.get(4)?,
        fence_epoch: epoch.max(0) as u64,
        last_seen_ms: r.get(6)?,
        metadata,
        created_at_ms: r.get(8)?,
        updated_at_ms: r.get(9)?,
    })
}
