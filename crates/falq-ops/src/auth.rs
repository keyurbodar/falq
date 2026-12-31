//! Authentication policy, pairing codes, MCP approval prefixes, `XXXX-XXXX` device codes,
//! single-use WS tickets (60s TTL in `moka`), constant-time CSRF (`subtle`), DPoP replay checks,
//! and 18-scope enforcement with dual-compat `{ scopes, permissions }` and
//! `{ requiredScope, requiredPermission }`.

use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use falq_store::Store;
use falq_types::{AuthScope, DomainError};
use moka::future::Cache;
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;
use ts_rs::TS;
use utoipa::ToSchema;

/// Exact T3 pairing code alphabet (32 unambiguous characters).
pub const PAIRING_CODE_ALPHABET: &str = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
/// Exact T3 pairing code random suffix length.
pub const PAIRING_CODE_LENGTH: usize = 12;
/// Single-use WebSocket ticket TTL (60 seconds).
pub const WS_TICKET_TTL: Duration = Duration::from_secs(60);
/// Default DPoP proof replay cache TTL (5 minutes).
pub const DPOP_REPLAY_TTL: Duration = Duration::from_secs(300);

const BASE64URL_ALPHABET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// MCP client access levels mapped to T3 approval code prefixes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema)]
pub enum McpClientAccess {
    #[serde(rename = "read-only")]
    ReadOnly,
    #[serde(rename = "approval-required")]
    ApprovalRequired,
    #[serde(rename = "auto-accept-edits")]
    AutoAcceptEdits,
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "full-access")]
    FullAccess,
}

impl McpClientAccess {
    /// Returns the exact prefix (`READ`, `SUPERVISED`, `EDITS`, `AUTO`, `FULL`).
    #[must_use]
    pub const fn code_prefix(self) -> &'static str {
        match self {
            Self::ReadOnly => "READ",
            Self::ApprovalRequired => "SUPERVISED",
            Self::AutoAcceptEdits => "EDITS",
            Self::Auto => "AUTO",
            Self::FullAccess => "FULL",
        }
    }

    /// Parses a case-insensitive MCP approval code prefix.
    #[must_use]
    pub fn from_prefix(prefix: &str) -> Option<Self> {
        match prefix.to_ascii_uppercase().as_str() {
            "READ" => Some(Self::ReadOnly),
            "SUPERVISED" => Some(Self::ApprovalRequired),
            "EDITS" => Some(Self::AutoAcceptEdits),
            "AUTO" => Some(Self::Auto),
            "FULL" => Some(Self::FullAccess),
            _ => None,
        }
    }
}

/// Generates a random 12-character pairing token from [`PAIRING_CODE_ALPHABET`].
#[must_use]
pub fn generate_pairing_token() -> String {
    let alphabet = PAIRING_CODE_ALPHABET.as_bytes();
    let mut rng = rand::rng();
    let mut buf = [0u8; PAIRING_CODE_LENGTH];
    rng.fill_bytes(&mut buf);
    let mut out = String::with_capacity(PAIRING_CODE_LENGTH);
    for b in buf {
        let idx = (b as usize) % alphabet.len();
        out.push(alphabet[idx] as char);
    }
    out
}

/// Formats an MCP approval code (e.g. `AUTO-Q8RZ3NWD5KTC`).
#[must_use]
pub fn format_mcp_approval_code(access: McpClientAccess, token: &str) -> String {
    format!("{}-{}", access.code_prefix(), token.to_ascii_uppercase())
}

/// Parses and validates an MCP approval code with prefix `READ- | SUPERVISED- | EDITS- | AUTO- | FULL-`.
#[must_use]
pub fn parse_mcp_approval_code(input: &str) -> Option<(McpClientAccess, String)> {
    let trimmed = input.trim();
    let (prefix, token) = trimmed.split_once('-')?;
    let access = McpClientAccess::from_prefix(prefix)?;
    if token.len() != PAIRING_CODE_LENGTH {
        return None;
    }
    let upper = token.to_ascii_uppercase();
    if !upper
        .bytes()
        .all(|b| PAIRING_CODE_ALPHABET.as_bytes().contains(&b))
    {
        return None;
    }
    Some((access, format_mcp_approval_code(access, &upper)))
}

/// Computes the T3 `XXXX-XXXX` device verification code from a proof key thumbprint.
#[must_use]
pub fn connect_device_verification_code(proof_key_thumbprint: &str) -> String {
    let alphabet = PAIRING_CODE_ALPHABET.as_bytes();
    let mut code = String::with_capacity(9);
    for ch in proof_key_thumbprint.chars().take(8) {
        let idx = BASE64URL_ALPHABET.find(ch).unwrap_or(0);
        if code.len() == 4 {
            code.push('-');
        }
        code.push(alphabet[idx % alphabet.len()] as char);
    }
    code
}

/// Constant-time CSRF token comparison using `subtle`.
#[must_use]
pub fn verify_csrf_token(expected: &str, provided: &str) -> bool {
    if expected.is_empty() || provided.is_empty() {
        return false;
    }
    bool::from(expected.as_bytes().ct_eq(provided.as_bytes()))
}

/// Computes a SHA-256 hex digest for storing pairing/share tokens safely.
#[must_use]
pub fn hash_token_hex(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    hex::encode(digest)
}

/// WebSocket ticket purpose (`rpc` or `media`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WsTicketKind {
    Rpc,
    Media,
}

/// Single-use WebSocket ticket metadata stored in `moka` (60s TTL).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WsTicketEntry {
    pub ticket: String,
    pub kind: WsTicketKind,
    pub subject: String,
    pub scopes: Vec<AuthScope>,
    pub expires_at_ms: i64,
}

/// Dual-compat auth access snapshot returned to clients (`{ scopes, permissions }`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthAccessSnapshot {
    pub authenticated: bool,
    pub subject: Option<String>,
    pub scopes: Vec<AuthScope>,
    /// Legacy alias mirroring `scopes` (plus legacy parents) for older clients.
    pub permissions: Vec<AuthScope>,
    pub proof_key_thumbprint: Option<String>,
    pub csrf_token: Option<String>,
}

/// Server authentication policy governing local/remote access, DPoP, CSRF, and scopes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerAuthPolicy {
    pub require_auth: bool,
    pub require_csrf: bool,
    pub require_dpop: bool,
    pub allow_loopback_bypass: bool,
    pub require_connect_device_approval: bool,
    pub allowed_scopes: Vec<AuthScope>,
}

impl Default for ServerAuthPolicy {
    fn default() -> Self {
        Self {
            require_auth: true,
            require_csrf: true,
            require_dpop: false,
            allow_loopback_bypass: true,
            require_connect_device_approval: false,
            allowed_scopes: standard_client_scopes(),
        }
    }
}

/// Returns all 16 standard client scopes (excludes `review:write` and `relay:configure`).
#[must_use]
pub fn standard_client_scopes() -> Vec<AuthScope> {
    use strum::IntoEnumIterator as _;
    AuthScope::iter()
        .filter(|s| s.is_standard_grant())
        .collect()
}

/// Returns all 17 grantable scopes (excludes legacy `review:write`).
#[must_use]
pub fn grantable_scopes() -> Vec<AuthScope> {
    use strum::IntoEnumIterator as _;
    AuthScope::iter().filter(|s| s.is_grantable()).collect()
}

/// Checks that `granted` contains `required` (never allowing legacy `review:write` to grant access).
/// Returns `DomainError::ScopeRequired` with dual-compat `{ requiredScope, requiredPermission }`.
pub fn enforce_scope(granted: &[AuthScope], required: AuthScope) -> Result<(), DomainError> {
    if !required.is_grantable() {
        return Err(DomainError::ScopeRequired {
            required_scope: required.to_string(),
            required_permission: required.legacy_parent().to_string(),
        });
    }
    if granted.contains(&required) {
        return Ok(());
    }
    Err(DomainError::ScopeRequired {
        required_scope: required.to_string(),
        required_permission: required.legacy_parent().to_string(),
    })
}

/// Builds a dual-compat [`AuthAccessSnapshot`] carrying both `scopes` and `permissions`.
#[must_use]
pub fn build_access_snapshot(
    authenticated: bool,
    subject: Option<String>,
    granted: Vec<AuthScope>,
    proof_key_thumbprint: Option<String>,
    csrf_token: Option<String>,
) -> AuthAccessSnapshot {
    let mut perm_set = HashSet::new();
    let mut permissions = Vec::new();
    for &s in &granted {
        if !s.is_grantable() {
            continue;
        }
        if perm_set.insert(s) {
            permissions.push(s);
        }
        let parent = s.legacy_parent();
        if parent.is_grantable() && perm_set.insert(parent) {
            permissions.push(parent);
        }
    }
    AuthAccessSnapshot {
        authenticated,
        subject,
        scopes: granted,
        permissions,
        proof_key_thumbprint,
        csrf_token,
    }
}

/// Claims extracted from a validated DPoP proof header.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DpopProofClaims {
    pub jti: String,
    pub htm: String,
    pub htu: String,
    pub iat: i64,
    pub jwk_thumbprint: String,
}

/// Stateful auth manager holding single-use WS tickets and DPoP replay markers in `moka`.
pub struct AuthManager {
    policy: ServerAuthPolicy,
    ws_tickets: Cache<String, WsTicketEntry>,
    dpop_replays: Cache<String, i64>,
}

impl fmt::Debug for AuthManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthManager")
            .field("policy", &self.policy)
            .finish()
    }
}

impl Default for AuthManager {
    fn default() -> Self {
        Self::new(ServerAuthPolicy::default())
    }
}

impl AuthManager {
    /// Creates a new [`AuthManager`] with bounded `moka` caches for tickets and DPoP JTIs.
    #[must_use]
    pub fn new(policy: ServerAuthPolicy) -> Self {
        let ws_tickets = Cache::builder()
            .max_capacity(16_384)
            .time_to_live(WS_TICKET_TTL)
            .build();
        let dpop_replays = Cache::builder()
            .max_capacity(65_536)
            .time_to_live(DPOP_REPLAY_TTL)
            .build();
        Self {
            policy,
            ws_tickets,
            dpop_replays,
        }
    }

    /// Returns the active [`ServerAuthPolicy`].
    #[must_use]
    pub fn policy(&self) -> &ServerAuthPolicy {
        &self.policy
    }

    /// Issues a single-use WebSocket ticket (`rpc` or `media`) with a 60s TTL.
    pub async fn issue_ws_ticket(
        &self,
        kind: WsTicketKind,
        subject: impl Into<String>,
        scopes: Vec<AuthScope>,
    ) -> WsTicketEntry {
        let mut raw = [0u8; 24];
        rand::rng().fill_bytes(&mut raw);
        let ticket = URL_SAFE_NO_PAD.encode(raw);
        let expires_at_ms = now_ms().saturating_add(WS_TICKET_TTL.as_millis() as i64);
        let entry = WsTicketEntry {
            ticket: ticket.clone(),
            kind,
            subject: subject.into(),
            scopes,
            expires_at_ms,
        };
        self.ws_tickets.insert(ticket, entry.clone()).await;
        entry
    }

    /// Atomically consumes a single-use WS ticket, rejecting reuse, expiration, or kind mismatch.
    pub async fn consume_ws_ticket(
        &self,
        ticket: &str,
        expected_kind: WsTicketKind,
    ) -> Result<WsTicketEntry, DomainError> {
        let Some(entry) = self.ws_tickets.remove(ticket).await else {
            return Err(DomainError::AuthInvalid {
                reason: "ws_ticket_invalid",
                credential_failure_reason: Some("unknown_or_consumed_ticket"),
                message: "WebSocket ticket is invalid or already used.".to_owned(),
            });
        };
        if entry.expires_at_ms < now_ms() {
            return Err(DomainError::AuthInvalid {
                reason: "ws_ticket_expired",
                credential_failure_reason: Some("expired_ticket"),
                message: "WebSocket ticket has expired.".to_owned(),
            });
        }
        if entry.kind != expected_kind {
            return Err(DomainError::AuthInvalid {
                reason: "ws_ticket_kind_mismatch",
                credential_failure_reason: Some("wrong_ticket_kind"),
                message: "WebSocket ticket kind does not match endpoint.".to_owned(),
            });
        }
        Ok(entry)
    }

    /// Validates DPoP proof structure, `htm`/`htu`, timestamp window (±60s), and replay `jti`.
    pub async fn validate_dpop_proof(
        &self,
        proof_jwt: &str,
        expected_method: &str,
        expected_uri: &str,
        expected_thumbprint: Option<&str>,
    ) -> Result<DpopProofClaims, DomainError> {
        let mut parts = proof_jwt.split('.');
        let (Some(h_b64), Some(p_b64), Some(s_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_malformed",
                credential_failure_reason: Some("invalid_jwt_format"),
                message: "DPoP proof must have 3 dot-separated segments.".to_owned(),
            });
        };
        if s_b64.is_empty() {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_unsigned",
                credential_failure_reason: Some("missing_signature"),
                message: "DPoP proof signature is empty.".to_owned(),
            });
        }
        let header_bytes = URL_SAFE_NO_PAD
            .decode(h_b64)
            .map_err(|_| DomainError::AuthInvalid {
                reason: "dpop_bad_header",
                credential_failure_reason: Some("invalid_base64"),
                message: "Invalid DPoP header encoding.".to_owned(),
            })?;
        let payload_bytes = URL_SAFE_NO_PAD
            .decode(p_b64)
            .map_err(|_| DomainError::AuthInvalid {
                reason: "dpop_bad_payload",
                credential_failure_reason: Some("invalid_base64"),
                message: "Invalid DPoP payload encoding.".to_owned(),
            })?;
        let header: serde_json::Value =
            serde_json::from_slice(&header_bytes).map_err(|_| DomainError::AuthInvalid {
                reason: "dpop_bad_header",
                credential_failure_reason: Some("invalid_json"),
                message: "Invalid DPoP header JSON.".to_owned(),
            })?;
        let payload: serde_json::Value =
            serde_json::from_slice(&payload_bytes).map_err(|_| DomainError::AuthInvalid {
                reason: "dpop_bad_payload",
                credential_failure_reason: Some("invalid_json"),
                message: "Invalid DPoP payload JSON.".to_owned(),
            })?;

        let typ = header.get("typ").and_then(|v| v.as_str()).unwrap_or("");
        if typ != "dpop+jwt" {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_bad_typ",
                credential_failure_reason: Some("invalid_typ"),
                message: "DPoP header typ must be dpop+jwt.".to_owned(),
            });
        }
        let jwk = header.get("jwk").ok_or_else(|| DomainError::AuthInvalid {
            reason: "dpop_missing_jwk",
            credential_failure_reason: Some("missing_jwk"),
            message: "DPoP header is missing jwk.".to_owned(),
        })?;
        let jwk_thumbprint = URL_SAFE_NO_PAD.encode(Sha256::digest(jwk.to_string().as_bytes()));
        if let Some(exp_tp) = expected_thumbprint
            && !verify_csrf_token(exp_tp, &jwk_thumbprint)
        {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_thumbprint_mismatch",
                credential_failure_reason: Some("proof_key_mismatch"),
                message: "DPoP key thumbprint does not match bound session.".to_owned(),
            });
        }

        let jti = payload
            .get("jti")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DomainError::AuthInvalid {
                reason: "dpop_missing_jti",
                credential_failure_reason: Some("missing_jti"),
                message: "DPoP payload missing jti.".to_owned(),
            })?
            .to_owned();
        let htm = payload
            .get("htm")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        let htu = payload
            .get("htu")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        let iat = payload.get("iat").and_then(|v| v.as_i64()).unwrap_or(0);

        if !htm.eq_ignore_ascii_case(expected_method) || htu != expected_uri {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_target_mismatch",
                credential_failure_reason: Some("htm_htu_mismatch"),
                message: "DPoP htm or htu does not match request.".to_owned(),
            });
        }
        let now_s = now_ms() / 1000;
        if (now_s - iat).abs() > 60 {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_iat_skew",
                credential_failure_reason: Some("clock_skew"),
                message: "DPoP iat is outside the allowed 60-second window.".to_owned(),
            });
        }

        if self.dpop_replays.get(&jti).await.is_some() {
            return Err(DomainError::AuthInvalid {
                reason: "dpop_replay",
                credential_failure_reason: Some("replayed_jti"),
                message: "DPoP proof jti was already used.".to_owned(),
            });
        }
        self.dpop_replays.insert(jti.clone(), now_s).await;

        Ok(DpopProofClaims {
            jti,
            htm,
            htu,
            iat,
            jwk_thumbprint,
        })
    }
}

/// Pi Roam workspace/thread role-based access control levels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceRole {
    Admin,
    Editor,
    Participant,
    Viewer,
}

impl WorkspaceRole {
    /// Returns the canonical lowercase role string persisted in SQLite.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Editor => "editor",
            Self::Participant => "participant",
            Self::Viewer => "viewer",
        }
    }

    /// Parses a persisted role string (case-insensitive).
    #[must_use]
    pub fn from_role_str(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "admin" => Some(Self::Admin),
            "editor" => Some(Self::Editor),
            "participant" => Some(Self::Participant),
            "viewer" => Some(Self::Viewer),
            _ => None,
        }
    }

    /// Exhaustively checks whether this role allows the requested [`AuthScope`].
    #[must_use]
    pub const fn allows_scope(&self, scope: AuthScope) -> bool {
        match (self, scope) {
            (_, AuthScope::ReviewWriteLegacy) => false,
            (
                Self::Admin,
                AuthScope::OrchestrationRead
                | AuthScope::OrchestrationOperate
                | AuthScope::SettingsWrite
                | AuthScope::ProvidersManage
                | AuthScope::EnvironmentMaintain
                | AuthScope::PreviewOperate
                | AuthScope::DiagnosticsRead
                | AuthScope::TerminalRead
                | AuthScope::TerminalOperate
                | AuthScope::FilesystemRead
                | AuthScope::FilesystemWrite
                | AuthScope::SourceControlWrite
                | AuthScope::AccessRead
                | AuthScope::AccessWrite
                | AuthScope::RelayRead
                | AuthScope::RelayWrite
                | AuthScope::RelayConfigureAdmin,
            ) => true,
            (
                Self::Editor,
                AuthScope::OrchestrationRead
                | AuthScope::OrchestrationOperate
                | AuthScope::SettingsWrite
                | AuthScope::ProvidersManage
                | AuthScope::PreviewOperate
                | AuthScope::DiagnosticsRead
                | AuthScope::TerminalRead
                | AuthScope::TerminalOperate
                | AuthScope::FilesystemRead
                | AuthScope::FilesystemWrite
                | AuthScope::SourceControlWrite
                | AuthScope::AccessRead
                | AuthScope::RelayRead
                | AuthScope::RelayWrite,
            ) => true,
            (
                Self::Editor,
                AuthScope::EnvironmentMaintain
                | AuthScope::AccessWrite
                | AuthScope::RelayConfigureAdmin,
            ) => false,
            (
                Self::Participant,
                AuthScope::OrchestrationRead
                | AuthScope::OrchestrationOperate
                | AuthScope::PreviewOperate
                | AuthScope::DiagnosticsRead
                | AuthScope::TerminalRead
                | AuthScope::TerminalOperate
                | AuthScope::FilesystemRead
                | AuthScope::AccessRead
                | AuthScope::RelayRead,
            ) => true,
            (
                Self::Participant,
                AuthScope::SettingsWrite
                | AuthScope::ProvidersManage
                | AuthScope::EnvironmentMaintain
                | AuthScope::FilesystemWrite
                | AuthScope::SourceControlWrite
                | AuthScope::AccessWrite
                | AuthScope::RelayWrite
                | AuthScope::RelayConfigureAdmin,
            ) => false,
            (
                Self::Viewer,
                AuthScope::OrchestrationRead
                | AuthScope::DiagnosticsRead
                | AuthScope::TerminalRead
                | AuthScope::FilesystemRead
                | AuthScope::AccessRead
                | AuthScope::RelayRead,
            ) => true,
            (
                Self::Viewer,
                AuthScope::OrchestrationOperate
                | AuthScope::SettingsWrite
                | AuthScope::ProvidersManage
                | AuthScope::EnvironmentMaintain
                | AuthScope::PreviewOperate
                | AuthScope::TerminalOperate
                | AuthScope::FilesystemWrite
                | AuthScope::SourceControlWrite
                | AuthScope::AccessWrite
                | AuthScope::RelayWrite
                | AuthScope::RelayConfigureAdmin,
            ) => false,
        }
    }
}

/// Persisted workspace RBAC membership record (`ops_workspace_members`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMemberRecord {
    pub workspace_id: String,
    pub member_id: String,
    pub role: WorkspaceRole,
    pub updated_at_ms: i64,
}

/// Assigns or updates a member's [`WorkspaceRole`] in SQLite.
pub async fn set_member_role(
    store: &Arc<Store>,
    workspace_id: &str,
    member_id: &str,
    role: WorkspaceRole,
) -> Result<WorkspaceMemberRecord, DomainError> {
    let ws = workspace_id.trim();
    let member = member_id.trim();
    if ws.is_empty() || member.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "invalid_workspace_member",
            message: "workspaceId and memberId are required.".to_owned(),
            detail: None,
        });
    }
    let now = now_ms();
    let ws_s = ws.to_owned();
    let member_s = member.to_owned();
    let role_s = role.as_str().to_owned();
    store
        .write(move |conn| {
            conn.execute(
                "INSERT INTO ops_workspace_members (workspace_id, member_id, role, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(workspace_id, member_id) DO UPDATE SET
                   role = excluded.role,
                   updated_at_ms = excluded.updated_at_ms",
                rusqlite::params![ws_s, member_s, role_s, now],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Internal(format!("set member role: {e}")))?;

    Ok(WorkspaceMemberRecord {
        workspace_id: ws.to_owned(),
        member_id: member.to_owned(),
        role,
        updated_at_ms: now,
    })
}

/// Fetches a member's [`WorkspaceRole`] from SQLite, if assigned.
pub async fn get_member_role(
    store: &Arc<Store>,
    workspace_id: &str,
    member_id: &str,
) -> Result<Option<WorkspaceRole>, DomainError> {
    let ws_s = workspace_id.trim().to_owned();
    let member_s = member_id.trim().to_owned();
    store
        .read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT role FROM ops_workspace_members WHERE workspace_id = ?1 AND member_id = ?2",
            )?;
            let mut rows = stmt.query(rusqlite::params![ws_s, member_s])?;
            if let Some(row) = rows.next()? {
                let role_str: String = row.get(0)?;
                Ok(WorkspaceRole::from_role_str(&role_str))
            } else {
                Ok(None)
            }
        })
        .await
        .map_err(|e| DomainError::Internal(format!("get member role: {e}")))
}

/// Lists all RBAC memberships for a workspace ordered by member ID.
pub async fn list_members(
    store: &Arc<Store>,
    workspace_id: &str,
) -> Result<Vec<WorkspaceMemberRecord>, DomainError> {
    let ws_s = workspace_id.trim().to_owned();
    store
        .read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT workspace_id, member_id, role, updated_at_ms
                 FROM ops_workspace_members
                 WHERE workspace_id = ?1
                 ORDER BY member_id ASC",
            )?;
            let rows = stmt
                .query_map([ws_s], |r| {
                    let role_str: String = r.get(2)?;
                    let role = WorkspaceRole::from_role_str(&role_str).unwrap_or(WorkspaceRole::Viewer);
                    Ok(WorkspaceMemberRecord {
                        workspace_id: r.get(0)?,
                        member_id: r.get(1)?,
                        role,
                        updated_at_ms: r.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("list workspace members: {e}")))
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
