//! Guest Share management (`guestShare.create`, `guestShare.list`, `guestShare.revoke`),
//! 24h TTL, Unicode control/bidi validation on display names (<= 40 chars), message validation
//! (<= 4000 chars), and 3 pending / 20 resolved message caps.

use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use falq_store::Store;
use falq_types::{DomainError, ShareId, ThreadId};
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{hash_token_hex, now_ms};

/// Exact T3 guest share TTL (24 hours).
pub const GUEST_SHARE_TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// Maximum allowed guest display name length (Unicode scalar values).
pub const MAX_GUEST_NAME_LEN: usize = 40;
/// Maximum allowed guest message body length (Unicode scalar values).
pub const MAX_GUEST_MESSAGE_LEN: usize = 4000;
/// Maximum pending guest messages per share.
pub const MAX_PENDING_GUEST_MESSAGES: i64 = 3;
/// Maximum resolved guest messages per share.
pub const MAX_RESOLVED_GUEST_MESSAGES: i64 = 20;

/// Returns `true` if `ch` is a Unicode control or bidirectional override/isolate character.
#[must_use]
pub fn is_forbidden_name_char(ch: char) -> bool {
    ch.is_control()
        || matches!(
            ch,
            '\u{200E}' // LRM
                | '\u{200F}' // RLM
                | '\u{061C}' // ALM
                | '\u{202A}'..='\u{202E}' // LRE..RLO
                | '\u{2066}'..='\u{2069}' // LRI..PDI
        )
}

/// Validates a guest display name (non-empty, <= 40 chars, no control or bidi override chars).
pub fn validate_guest_name(name: &str) -> Result<String, DomainError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "guest_name_empty",
            message: "Guest name cannot be empty.".to_owned(),
            detail: None,
        });
    }
    if trimmed.chars().count() > MAX_GUEST_NAME_LEN {
        return Err(DomainError::InvalidRequest {
            reason: "guest_name_too_long",
            message: format!("Guest name must be at most {MAX_GUEST_NAME_LEN} characters."),
            detail: None,
        });
    }
    if trimmed.chars().any(is_forbidden_name_char) {
        return Err(DomainError::InvalidRequest {
            reason: "guest_name_forbidden_chars",
            message: "Guest name must not contain control or bidirectional override characters."
                .to_owned(),
            detail: None,
        });
    }
    Ok(trimmed.to_owned())
}

/// Validates a guest message body (non-empty, <= 4000 chars).
pub fn validate_guest_message(body: &str) -> Result<String, DomainError> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "guest_message_empty",
            message: "Guest message cannot be empty.".to_owned(),
            detail: None,
        });
    }
    if trimmed.chars().count() > MAX_GUEST_MESSAGE_LEN {
        return Err(DomainError::InvalidRequest {
            reason: "guest_message_too_long",
            message: format!("Guest message must be at most {MAX_GUEST_MESSAGE_LEN} characters."),
            detail: None,
        });
    }
    Ok(trimmed.to_owned())
}

/// Input for `guestShare.create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GuestShareCreateInput {
    pub thread_id: ThreadId,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub created_by: Option<String>,
}

/// Result returned by `guestShare.create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GuestShareCreateResult {
    pub share: GuestShareRecord,
    /// Raw single-issue invite token (only returned on creation; stored hashed).
    pub invite_token: String,
}

/// Persisted guest share summary returned by `guestShare.list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GuestShareRecord {
    pub id: ShareId,
    pub thread_id: ThreadId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub status: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

/// Persisted guest message submitted against an active share.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GuestMessageRecord {
    pub id: String,
    pub share_id: ShareId,
    pub sender_name: String,
    pub body: String,
    pub status: String,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at_ms: Option<i64>,
}

/// Guest share service backed by SQLite (`ops_guest_shares`, `ops_guest_messages`).
pub struct GuestShareService {
    store: Arc<Store>,
}

impl std::fmt::Debug for GuestShareService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GuestShareService").finish()
    }
}

impl GuestShareService {
    /// Creates a new [`GuestShareService`].
    #[must_use]
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    /// Creates a new guest share with a 24h TTL (`guestShare.create`).
    pub async fn create(
        &self,
        input: GuestShareCreateInput,
    ) -> Result<GuestShareCreateResult, DomainError> {
        let label = match input.label {
            Some(ref raw) if !raw.trim().is_empty() => Some(validate_guest_name(raw)?),
            _ => None,
        };
        let mut token_bytes = [0u8; 24];
        rand::rng().fill_bytes(&mut token_bytes);
        let invite_token = URL_SAFE_NO_PAD.encode(token_bytes);
        let token_hash = hash_token_hex(&invite_token);
        let id = ShareId::generate();
        let now = now_ms();
        let expires_at_ms = now.saturating_add(GUEST_SHARE_TTL_MS);

        let record = GuestShareRecord {
            id: id.clone(),
            thread_id: input.thread_id.clone(),
            label: label.clone(),
            created_by: input.created_by.clone(),
            status: "active".to_owned(),
            created_at_ms: now,
            expires_at_ms,
            revoked_at_ms: None,
        };

        let id_s = id.to_string();
        let tid_s = input.thread_id.to_string();
        let created_by = input.created_by;
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_guest_shares (id, thread_id, token_hash, label, created_by, status, created_at_ms, expires_at_ms, revoked_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?7, NULL)",
                    rusqlite::params![id_s, tid_s, token_hash, label, created_by, now, expires_at_ms],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("create guest share: {e}")))?;

        Ok(GuestShareCreateResult {
            share: record,
            invite_token,
        })
    }

    /// Lists guest shares, optionally filtered by `thread_id` (`guestShare.list`).
    pub async fn list(&self, thread_id: Option<ThreadId>) -> Result<Vec<GuestShareRecord>, DomainError> {
        let tid_filter = thread_id.map(|t| t.to_string());
        self.store
            .read(move |conn| {
                let mut rows = Vec::new();
                if let Some(ref tid) = tid_filter {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, thread_id, label, created_by, status, created_at_ms, expires_at_ms, revoked_at_ms
                         FROM ops_guest_shares WHERE thread_id = ?1 ORDER BY created_at_ms DESC",
                    )?;
                    let mapped = stmt.query_map([tid], map_share_row)?;
                    for r in mapped {
                        rows.push(r?);
                    }
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, thread_id, label, created_by, status, created_at_ms, expires_at_ms, revoked_at_ms
                         FROM ops_guest_shares ORDER BY created_at_ms DESC",
                    )?;
                    let mapped = stmt.query_map([], map_share_row)?;
                    for r in mapped {
                        rows.push(r?);
                    }
                }
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("list guest shares: {e}")))
    }

    /// Revokes an active guest share (`guestShare.revoke`).
    pub async fn revoke(&self, share_id: &ShareId) -> Result<bool, DomainError> {
        let id_s = share_id.to_string();
        let now = now_ms();
        self.store
            .write(move |conn| {
                let changed = conn.execute(
                    "UPDATE ops_guest_shares SET status = 'revoked', revoked_at_ms = ?2
                     WHERE id = ?1 AND status = 'active'",
                    rusqlite::params![id_s, now],
                )?;
                Ok(changed > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("revoke guest share: {e}")))
    }

    /// Submits a guest message enforcing name/body validation and the 3 pending cap.
    pub async fn submit_message(
        &self,
        share_id: &ShareId,
        sender_name: &str,
        body: &str,
    ) -> Result<GuestMessageRecord, DomainError> {
        let valid_name = validate_guest_name(sender_name)?;
        let valid_body = validate_guest_message(body)?;
        let sid_check = share_id.to_string();
        let now = now_ms();

        let (status, expires_at_ms, pending_count): (String, i64, i64) = self
            .store
            .read(move |conn| {
                let (st, exp): (String, i64) = conn.query_row(
                    "SELECT status, expires_at_ms FROM ops_guest_shares WHERE id = ?1",
                    [&sid_check],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let pending: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM ops_guest_messages WHERE share_id = ?1 AND status = 'pending'",
                    [&sid_check],
                    |r| r.get(0),
                )?;
                Ok((st, exp, pending))
            })
            .await
            .map_err(|_| DomainError::NotFound {
                resource: "guest_share",
                id: share_id.to_string(),
                code: "guest_share_not_found",
            })?;

        if status != "active" || expires_at_ms < now {
            return Err(DomainError::Forbidden {
                code: "guest_share_inactive",
                reason: "guest_share_inactive",
                message: "This guest share link is inactive or expired.".to_owned(),
            });
        }
        if pending_count >= MAX_PENDING_GUEST_MESSAGES {
            return Err(DomainError::Conflict {
                code: "guest_pending_limit",
                reason: "guest_pending_limit",
                message: format!(
                    "At most {MAX_PENDING_GUEST_MESSAGES} pending guest messages are allowed per share."
                ),
            });
        }

        let msg_id = format!("gms_{}", Uuid::new_v4().simple());
        let record = GuestMessageRecord {
            id: msg_id.clone(),
            share_id: share_id.clone(),
            sender_name: valid_name.clone(),
            body: valid_body.clone(),
            status: "pending".to_owned(),
            created_at_ms: now,
            resolved_at_ms: None,
        };
        let sid_s = share_id.to_string();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_guest_messages (id, share_id, sender_name, body, status, created_at_ms, resolved_at_ms)
                     VALUES (?1, ?2, ?3, ?4, 'pending', ?5, NULL)",
                    rusqlite::params![msg_id, sid_s, valid_name, valid_body, now],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("insert guest message: {e}")))?;

        Ok(record)
    }

    /// Marks a pending guest message resolved, pruning oldest resolved rows beyond the 20 cap.
    pub async fn resolve_message(&self, share_id: &ShareId, message_id: &str) -> Result<bool, DomainError> {
        let sid_s = share_id.to_string();
        let mid_s = message_id.to_owned();
        let now = now_ms();
        self.store
            .write(move |conn| {
                let changed = conn.execute(
                    "UPDATE ops_guest_messages SET status = 'resolved', resolved_at_ms = ?3
                     WHERE id = ?1 AND share_id = ?2 AND status = 'pending'",
                    rusqlite::params![mid_s, sid_s, now],
                )?;
                // Enforce max 20 resolved messages per share by pruning oldest.
                conn.execute(
                    "DELETE FROM ops_guest_messages
                     WHERE share_id = ?1 AND status = 'resolved' AND id NOT IN (
                         SELECT id FROM ops_guest_messages
                         WHERE share_id = ?1 AND status = 'resolved'
                         ORDER BY resolved_at_ms DESC, created_at_ms DESC
                         LIMIT ?2
                     )",
                    rusqlite::params![sid_s, MAX_RESOLVED_GUEST_MESSAGES],
                )?;
                Ok(changed > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("resolve guest message: {e}")))
    }
}

fn map_share_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<GuestShareRecord> {
    let id: String = r.get(0)?;
    let tid: String = r.get(1)?;
    Ok(GuestShareRecord {
        id: ShareId::from(id),
        thread_id: ThreadId::from(tid),
        label: r.get(2)?,
        created_by: r.get(3)?,
        status: r.get(4)?,
        created_at_ms: r.get(5)?,
        expires_at_ms: r.get(6)?,
        revoked_at_ms: r.get(7)?,
    })
}
