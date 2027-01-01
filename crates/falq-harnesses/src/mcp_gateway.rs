//! MCP Gateway server registry & CRUD persisted in `falq-store`.
//!
//! Backs `mcpGateway.servers`, `mcpGateway.serverIcons`, `mcpGateway.signIn.start`,
//! `mcpGateway.signIn.complete`, `mcpGateway.signOut`, and `tools.agentMcpServers`.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use falq_store::Store;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::HarnessError;

/// Prefix where agents reach OAuth-proxied HTTP MCP servers through Falq.
pub const MCP_GATEWAY_PATH_PREFIX: &str = "/mcp/up/";

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS mcp_gateway_servers (
    name              TEXT PRIMARY KEY,
    transport_type    TEXT NOT NULL,
    url               TEXT NOT NULL DEFAULT '',
    command           TEXT NOT NULL DEFAULT '',
    args_json         TEXT NOT NULL DEFAULT '[]',
    env_json          TEXT NOT NULL DEFAULT '{}',
    headers_json      TEXT NOT NULL DEFAULT '{}',
    icon_url          TEXT NOT NULL DEFAULT '',
    auth_state        TEXT NOT NULL DEFAULT 'none',
    enabled           INTEGER NOT NULL DEFAULT 1,
    updated_at_ms     INTEGER NOT NULL
);
";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Transport configuration for a registered MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum McpTransport {
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
}

/// Sign-in state of a gateway MCP server.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum McpAuthState {
    None,
    Pending,
    SignedIn,
    SignInRequired,
}

impl McpAuthState {
    fn as_db_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Pending => "pending",
            Self::SignedIn => "signed_in",
            Self::SignInRequired => "sign_in_required",
        }
    }

    fn from_db_str(s: &str) -> Self {
        match s {
            "pending" => Self::Pending,
            "signed_in" => Self::SignedIn,
            "sign_in_required" => Self::SignInRequired,
            _ => Self::None,
        }
    }
}

/// Persisted MCP server entry returned by `mcpGateway.servers` and `tools.agentMcpServers`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpServerRecord {
    pub name: String,
    pub transport: McpTransport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    pub auth_state: McpAuthState,
    pub enabled: bool,
    pub updated_at_ms: i64,
}

/// Icon descriptor returned by `mcpGateway.serverIcons`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpServerIcon {
    pub name: String,
    pub icon_url: String,
}

/// Response payload for `mcpGateway.signIn.start`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpSignInStartResponse {
    pub name: String,
    pub auth_state: McpAuthState,
    pub authorization_url: String,
    pub state_token: String,
}

/// Sign-in / authorization grant state for an MCP tool caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum GrantStatus {
    Active,
    Revoked,
}

/// Record representing an issued or revoked MCP access grant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpGrantRecord {
    pub grant_id: String,
    pub server_name: String,
    pub subject: String,
    pub status: GrantStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_reason: Option<String>,
    pub updated_at_ms: i64,
}

/// Tracks active and revoked MCP grants in memory so revoked grants immediately
/// fail subsequent tool calls.
#[derive(Debug, Default)]
pub struct GrantState {
    grants: std::sync::RwLock<BTreeMap<String, McpGrantRecord>>,
}

impl GrantState {
    /// Creates an empty [`GrantState`].
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Issues (or reactivates) an MCP grant for `server_name` and `subject`.
    pub fn issue(
        &self,
        grant_id: impl Into<String>,
        server_name: impl Into<String>,
        subject: impl Into<String>,
    ) -> McpGrantRecord {
        let record = McpGrantRecord {
            grant_id: grant_id.into(),
            server_name: server_name.into(),
            subject: subject.into(),
            status: GrantStatus::Active,
            revoked_reason: None,
            updated_at_ms: now_ms(),
        };
        let mut guard = self.grants.write().unwrap_or_else(|e| e.into_inner());
        guard.insert(record.grant_id.clone(), record.clone());
        record
    }

    /// Revokes a specific grant immediately.
    pub fn revoke(&self, grant_id: &str, reason: impl Into<String>) -> Option<McpGrantRecord> {
        let mut guard = self.grants.write().unwrap_or_else(|e| e.into_inner());
        let rec = guard.get_mut(grant_id)?;
        rec.status = GrantStatus::Revoked;
        rec.revoked_reason = Some(reason.into());
        rec.updated_at_ms = now_ms();
        Some(rec.clone())
    }

    /// Revokes all active grants belonging to `server_name` and returns the count revoked.
    pub fn revoke_server(&self, server_name: &str, reason: impl Into<String>) -> usize {
        let reason_str = reason.into();
        let ts = now_ms();
        let mut count = 0usize;
        let mut guard = self.grants.write().unwrap_or_else(|e| e.into_inner());
        for rec in guard.values_mut() {
            if rec.server_name == server_name && rec.status == GrantStatus::Active {
                rec.status = GrantStatus::Revoked;
                rec.revoked_reason = Some(reason_str.clone());
                rec.updated_at_ms = ts;
                count += 1;
            }
        }
        count
    }

    /// Looks up a grant record by ID.
    #[must_use]
    pub fn get(&self, grant_id: &str) -> Option<McpGrantRecord> {
        let guard = self.grants.read().unwrap_or_else(|e| e.into_inner());
        guard.get(grant_id).cloned()
    }

    /// Returns `true` only when the grant exists and is still [`GrantStatus::Active`].
    #[must_use]
    pub fn is_active(&self, grant_id: &str) -> bool {
        self.get(grant_id)
            .is_some_and(|g| g.status == GrantStatus::Active)
    }

    /// Verifies that `grant_id` is present and active before executing an MCP tool call.
    pub fn ensure_active(&self, grant_id: &str) -> Result<McpGrantRecord, HarnessError> {
        let Some(rec) = self.get(grant_id) else {
            return Err(HarnessError::EscalationDenied {
                reason: "mcp_grant_missing",
                message: format!("MCP grant {grant_id} does not exist"),
            });
        };
        match rec.status {
            GrantStatus::Active => Ok(rec),
            GrantStatus::Revoked => {
                let reason = rec
                    .revoked_reason
                    .as_deref()
                    .unwrap_or("grant revoked");
                Err(HarnessError::EscalationDenied {
                    reason: "mcp_grant_revoked",
                    message: format!("MCP grant {grant_id} was revoked: {reason}"),
                })
            }
        }
    }

    /// Returns a snapshot of all tracked grants ordered by ID.
    #[must_use]
    pub fn list(&self) -> Vec<McpGrantRecord> {
        let guard = self.grants.read().unwrap_or_else(|e| e.into_inner());
        guard.values().cloned().collect()
    }
}

/// Persistent MCP Gateway backed by `falq-store`.
pub struct McpGatewayStore {
    store: Arc<Store>,
    grants: GrantState,
}

impl std::fmt::Debug for McpGatewayStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpGatewayStore")
            .field("grants", &self.grants)
            .finish()
    }
}

impl McpGatewayStore {
    /// Initializes the `mcp_gateway_servers` table idempotently inside `store`.
    pub async fn open(store: Arc<Store>) -> Result<Self, HarnessError> {
        store
            .write(|conn| {
                conn.execute_batch(SCHEMA_SQL)?;
                Ok(())
            })
            .await?;
        Ok(Self {
            store,
            grants: GrantState::new(),
        })
    }

    /// Returns the in-memory [`GrantState`] revocation tracker.
    #[must_use]
    pub const fn grants(&self) -> &GrantState {
        &self.grants
    }

    /// Upserts an MCP server definition into SQLite.
    pub async fn upsert_server(&self, record: &McpServerRecord) -> Result<McpServerRecord, HarnessError> {
        let name = record.name.trim().to_owned();
        if name.is_empty() {
            return Err(HarnessError::InvalidRequest {
                reason: "invalid_server_name",
                message: "MCP server name must be non-empty".to_owned(),
            });
        }
        let (transport_type, url, command, args_json, env_json, headers_json) =
            match &record.transport {
                McpTransport::Http { url, headers } => (
                    "http".to_owned(),
                    url.clone(),
                    String::new(),
                    "[]".to_owned(),
                    "{}".to_owned(),
                    serde_json::to_string(headers)?,
                ),
                McpTransport::Stdio { command, args, env } => (
                    "stdio".to_owned(),
                    String::new(),
                    command.clone(),
                    serde_json::to_string(args)?,
                    serde_json::to_string(env)?,
                    "{}".to_owned(),
                ),
            };
        let icon_url = record.icon_url.clone().unwrap_or_default();
        let auth_state = record.auth_state.as_db_str().to_owned();
        let enabled = i64::from(record.enabled);
        let ts = now_ms();
        let name_db = name.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO mcp_gateway_servers
                     (name, transport_type, url, command, args_json, env_json, headers_json, icon_url, auth_state, enabled, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                     ON CONFLICT(name) DO UPDATE SET
                       transport_type = excluded.transport_type,
                       url = excluded.url,
                       command = excluded.command,
                       args_json = excluded.args_json,
                       env_json = excluded.env_json,
                       headers_json = excluded.headers_json,
                       icon_url = excluded.icon_url,
                       auth_state = excluded.auth_state,
                       enabled = excluded.enabled,
                       updated_at_ms = excluded.updated_at_ms",
                    rusqlite::params![
                        name_db,
                        transport_type,
                        url,
                        command,
                        args_json,
                        env_json,
                        headers_json,
                        icon_url,
                        auth_state,
                        enabled,
                        ts
                    ],
                )?;
                Ok(())
            })
            .await?;

        let mut saved = record.clone();
        saved.name = name;
        saved.updated_at_ms = ts;
        Ok(saved)
    }

    /// Removes an MCP server by name.
    pub async fn delete_server(&self, name: &str) -> Result<bool, HarnessError> {
        let name_owned = name.to_owned();
        let deleted = self
            .store
            .write(move |conn| {
                let n = conn.execute(
                    "DELETE FROM mcp_gateway_servers WHERE name = ?1",
                    [&name_owned],
                )?;
                Ok(n > 0)
            })
            .await?;
        if deleted {
            self.grants.revoke_server(name, "server deleted");
        }
        Ok(deleted)
    }

    /// `mcpGateway.servers` / `tools.agentMcpServers`: lists all persisted MCP servers.
    pub async fn list_servers(&self) -> Result<Vec<McpServerRecord>, HarnessError> {
        let rows = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT name, transport_type, url, command, args_json, env_json, headers_json, icon_url, auth_state, enabled, updated_at_ms
                     FROM mcp_gateway_servers ORDER BY name ASC",
                )?;
                let mapped = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                            r.get::<_, i64>(9)?,
                            r.get::<_, i64>(10)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(mapped)
            })
            .await?;

        let mut out = Vec::with_capacity(rows.len());
        for (
            name,
            transport_type,
            url,
            command,
            args_json,
            env_json,
            headers_json,
            icon_url,
            auth_state,
            enabled,
            updated_at_ms,
        ) in rows
        {
            let transport = if transport_type == "stdio" {
                McpTransport::Stdio {
                    command,
                    args: serde_json::from_str(&args_json).unwrap_or_default(),
                    env: serde_json::from_str(&env_json).unwrap_or_default(),
                }
            } else {
                McpTransport::Http {
                    url,
                    headers: serde_json::from_str(&headers_json).unwrap_or_default(),
                }
            };
            out.push(McpServerRecord {
                name,
                transport,
                icon_url: if icon_url.is_empty() {
                    None
                } else {
                    Some(icon_url)
                },
                auth_state: McpAuthState::from_db_str(&auth_state),
                enabled: enabled != 0,
                updated_at_ms,
            });
        }
        Ok(out)
    }

    /// `mcpGateway.serverIcons`: returns icons for servers that declare one.
    pub async fn server_icons(&self) -> Result<Vec<McpServerIcon>, HarnessError> {
        let servers = self.list_servers().await?;
        Ok(servers
            .into_iter()
            .filter_map(|s| {
                s.icon_url.map(|icon_url| McpServerIcon {
                    name: s.name,
                    icon_url,
                })
            })
            .collect())
    }

    /// `mcpGateway.signIn.start`: transitions server to `Pending` and returns OAuth URL + state.
    pub async fn sign_in_start(
        &self,
        name: &str,
        authorization_url: String,
    ) -> Result<McpSignInStartResponse, HarnessError> {
        let updated = self.set_auth_state(name, McpAuthState::Pending).await?;
        if !updated {
            return Err(HarnessError::McpServerNotFound {
                name: name.to_owned(),
            });
        }
        Ok(McpSignInStartResponse {
            name: name.to_owned(),
            auth_state: McpAuthState::Pending,
            authorization_url,
            state_token: uuid::Uuid::new_v4().simple().to_string(),
        })
    }

    /// `mcpGateway.signIn.complete`: marks the server as `SignedIn`.
    pub async fn sign_in_complete(&self, name: &str) -> Result<McpAuthState, HarnessError> {
        let updated = self.set_auth_state(name, McpAuthState::SignedIn).await?;
        if !updated {
            return Err(HarnessError::McpServerNotFound {
                name: name.to_owned(),
            });
        }
        Ok(McpAuthState::SignedIn)
    }

    /// `mcpGateway.signOut`: revokes the server's sign-in state.
    pub async fn sign_out(&self, name: &str) -> Result<McpAuthState, HarnessError> {
        let updated = self
            .set_auth_state(name, McpAuthState::SignInRequired)
            .await?;
        if !updated {
            return Err(HarnessError::McpServerNotFound {
                name: name.to_owned(),
            });
        }
        self.grants.revoke_server(name, "signed out");
        Ok(McpAuthState::SignInRequired)
    }

    async fn set_auth_state(&self, name: &str, state: McpAuthState) -> Result<bool, HarnessError> {
        let name_owned = name.to_owned();
        let state_str = state.as_db_str().to_owned();
        let ts = now_ms();
        let n = self
            .store
            .write(move |conn| {
                let changed = conn.execute(
                    "UPDATE mcp_gateway_servers SET auth_state = ?1, updated_at_ms = ?2 WHERE name = ?3",
                    rusqlite::params![state_str, ts, name_owned],
                )?;
                Ok(changed > 0)
            })
            .await?;
        Ok(n)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn grant_state_revokes_active_mcp_grants_cleanly() {
        let grants = GrantState::new();
        let g1 = grants.issue("grant_1", "github", "user_a");
        let g2 = grants.issue("grant_2", "github", "user_b");
        let g3 = grants.issue("grant_3", "linear", "user_a");
        assert_eq!(g1.status, GrantStatus::Active);
        assert!(grants.is_active(&g1.grant_id));
        assert!(grants.ensure_active(&g1.grant_id).is_ok());

        // Revoke single grant.
        let revoked = grants.revoke(&g1.grant_id, "manual revoke").unwrap();
        assert_eq!(revoked.status, GrantStatus::Revoked);
        assert!(!grants.is_active(&g1.grant_id));
        let err = grants.ensure_active(&g1.grant_id).unwrap_err();
        assert!(matches!(
            err,
            HarnessError::EscalationDenied {
                reason: "mcp_grant_revoked",
                ..
            }
        ));

        // Revoke remaining active grants for server.
        assert_eq!(grants.revoke_server("github", "signed out"), 1);
        assert!(!grants.is_active(&g2.grant_id));
        assert!(grants.is_active(&g3.grant_id));
        assert!(grants.ensure_active("unknown_grant").is_err());
    }
}
