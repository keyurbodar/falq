//! Typed ACP registry, provider discovery, source control probing, diagnostics,
//! and client activity tracking for `falq-ops`.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};

use falq_store::Store;
use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::now_ms;

/// Persisted ACP provider entry stored in `ops_acp_providers`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpProviderRecord {
    pub id: String,
    pub name: String,
    pub config: serde_json::Value,
    pub auth_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub enabled: bool,
    pub updated_at_ms: i64,
}

/// Persisted ACP session entry stored in `ops_acp_sessions`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionRecord {
    pub id: String,
    pub provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub summary: serde_json::Value,
    pub created_at_ms: i64,
}

/// Curated or persisted ACP registry catalog entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub binary_name: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub enabled: bool,
    pub auth_state: String,
}

/// Local source-control CLI probe result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlToolInfo {
    pub name: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// Runtime mode capability limits for a provider.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRuntimeModeLimits {
    pub provider: String,
    pub default_runtime_mode: String,
    pub allowed_modes: Vec<String>,
    pub max_concurrent_turns: u32,
    pub supports_streaming: bool,
    pub supports_sandbox: bool,
    pub supports_mcp: bool,
}

/// Discovered local provider probe result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProvider {
    pub id: String,
    pub binary_name: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub enabled: bool,
    pub auth_state: String,
}

/// Latest client activity report.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientActivityResponse {
    pub ok: bool,
    pub last_activity_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
}

/// Result of checking an OTLP endpoint URL and TCP reachability.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OtlpEndpointCheckResponse {
    pub endpoint: String,
    pub valid: bool,
    pub reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// In-memory tracker for the latest client activity timestamp.
#[derive(Debug, Default)]
pub struct ActivityTracker {
    last_activity_ms: AtomicI64,
}

impl ActivityTracker {
    #[must_use]
    pub const fn new() -> Self {
        Self {
            last_activity_ms: AtomicI64::new(0),
        }
    }

    pub fn record(&self, ts_ms: i64) -> i64 {
        self.last_activity_ms.store(ts_ms, Ordering::Relaxed);
        ts_ms
    }

    #[must_use]
    pub fn last_activity_ms(&self) -> i64 {
        self.last_activity_ms.load(Ordering::Relaxed)
    }
}

struct BuiltinAgent {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    binary_name: &'static str,
}

const BUILTIN_ACP_AGENTS: &[BuiltinAgent] = &[
    BuiltinAgent {
        id: "claude",
        name: "Claude Code",
        description: "Anthropic Claude CLI coding agent",
        binary_name: "claude",
    },
    BuiltinAgent {
        id: "codex",
        name: "Codex CLI",
        description: "OpenAI Codex CLI coding agent",
        binary_name: "codex",
    },
    BuiltinAgent {
        id: "copilot",
        name: "GitHub Copilot",
        description: "GitHub Copilot CLI agent",
        binary_name: "copilot",
    },
    BuiltinAgent {
        id: "opencode",
        name: "OpenCode",
        description: "OpenCode terminal coding agent",
        binary_name: "opencode",
    },
    BuiltinAgent {
        id: "pi",
        name: "Pi",
        description: "Pi coding agent CLI",
        binary_name: "pi",
    },
    BuiltinAgent {
        id: "gemini",
        name: "Gemini CLI",
        description: "Google Gemini CLI coding agent",
        binary_name: "gemini",
    },
];

/// Searches `$PATH` for an executable matching `binary_name`.
#[must_use]
pub fn find_in_path(binary_name: &str) -> Option<String> {
    if binary_name.is_empty() || binary_name.contains('/') || binary_name.contains('\\') {
        return None;
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary_name);
        if is_executable_file(&candidate) {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// Probes local source-control CLIs (`git`, `gh`, `glab`, `tea`).
pub async fn discover_source_control_tools() -> Vec<SourceControlToolInfo> {
    let mut out = Vec::with_capacity(4);
    for tool in ["git", "gh", "glab", "tea"] {
        let path = find_in_path(tool);
        let version = if path.is_some() {
            probe_cli_version(tool).await
        } else {
            None
        };
        out.push(SourceControlToolInfo {
            name: tool.to_owned(),
            available: path.is_some(),
            path,
            version,
        });
    }
    out
}

async fn probe_cli_version(tool: &str) -> Option<String> {
    let output = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::process::Command::new(tool)
            .arg("--version")
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_owned)
}

/// Returns typed runtime mode limits for a provider (or all built-in providers).
#[must_use]
pub fn provider_runtime_mode_limits(provider: Option<&str>) -> Vec<ProviderRuntimeModeLimits> {
    let make = |id: &str| ProviderRuntimeModeLimits {
        provider: id.to_owned(),
        default_runtime_mode: "supervised".to_owned(),
        allowed_modes: vec![
            "read-only".to_owned(),
            "supervised".to_owned(),
            "auto-accept-edits".to_owned(),
            "auto".to_owned(),
            "full-access".to_owned(),
        ],
        max_concurrent_turns: match id {
            "claude" | "codex" => 4,
            _ => 2,
        },
        supports_streaming: true,
        supports_sandbox: true,
        supports_mcp: matches!(id, "claude" | "codex" | "gemini" | "opencode" | "pi"),
    };

    if let Some(p) = provider.filter(|s| !s.trim().is_empty()) {
        return vec![make(p.trim())];
    }
    BUILTIN_ACP_AGENTS.iter().map(|a| make(a.id)).collect()
}

/// Lists all persisted ACP providers from `ops_acp_providers`.
pub async fn list_acp_providers(store: &Arc<Store>) -> Result<Vec<AcpProviderRecord>, DomainError> {
    store
        .read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, config_json, auth_state, binary_path, enabled, updated_at_ms
                 FROM ops_acp_providers
                 ORDER BY updated_at_ms DESC, id ASC",
            )?;
            let rows = stmt
                .query_map([], map_provider_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("list acp providers: {e}")))
}

/// Upserts an ACP provider record into `ops_acp_providers`.
pub async fn set_acp_provider(
    store: &Arc<Store>,
    id: &str,
    name: Option<String>,
    config: serde_json::Value,
    auth_state: Option<String>,
    binary_path: Option<String>,
    enabled: bool,
) -> Result<AcpProviderRecord, DomainError> {
    let id_trimmed = id.trim();
    if id_trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_provider_id",
            message: "ACP provider id is required.".to_owned(),
            detail: None,
        });
    }
    let now = now_ms();
    let display_name = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| id_trimmed.to_owned());
    let auth = auth_state.unwrap_or_else(|| "signed_out".to_owned());
    let config_json =
        serde_json::to_string(&config).map_err(|e| DomainError::Internal(e.to_string()))?;

    let id_s = id_trimmed.to_owned();
    let name_s = display_name.clone();
    let auth_s = auth.clone();
    let bin_s = binary_path.clone();
    let enabled_i = i64::from(enabled);

    store
        .write(move |conn| {
            conn.execute(
                "INSERT INTO ops_acp_providers (id, name, config_json, auth_state, binary_path, enabled, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   config_json = excluded.config_json,
                   auth_state = excluded.auth_state,
                   binary_path = COALESCE(excluded.binary_path, ops_acp_providers.binary_path),
                   enabled = excluded.enabled,
                   updated_at_ms = excluded.updated_at_ms",
                rusqlite::params![id_s, name_s, config_json, auth_s, bin_s, enabled_i, now],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Internal(format!("set acp provider: {e}")))?;

    Ok(AcpProviderRecord {
        id: id_trimmed.to_owned(),
        name: display_name,
        config,
        auth_state: auth,
        binary_path,
        enabled,
        updated_at_ms: now,
    })
}

/// Disables an ACP provider in `ops_acp_providers`.
pub async fn disable_acp_provider(store: &Arc<Store>, id: &str) -> Result<bool, DomainError> {
    let id_trimmed = id.trim();
    if id_trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_provider_id",
            message: "ACP provider id is required.".to_owned(),
            detail: None,
        });
    }
    let id_s = id_trimmed.to_owned();
    let now = now_ms();
    store
        .write(move |conn| {
            let changed = conn.execute(
                "UPDATE ops_acp_providers SET enabled = 0, updated_at_ms = ?2 WHERE id = ?1",
                rusqlite::params![id_s, now],
            )?;
            Ok(changed > 0)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("disable acp provider: {e}")))
}

/// Clears a provider's managed `binary_path` in `ops_acp_providers`.
pub async fn uninstall_acp_managed_binary(
    store: &Arc<Store>,
    id: &str,
) -> Result<Option<String>, DomainError> {
    let id_trimmed = id.trim();
    if id_trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_agent_id",
            message: "ACP agent id is required.".to_owned(),
            detail: None,
        });
    }
    let id_s = id_trimmed.to_owned();
    let now = now_ms();
    store
        .write(move |conn| {
            let prev: Option<String> = conn
                .query_row(
                    "SELECT binary_path FROM ops_acp_providers WHERE id = ?1",
                    [&id_s],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            conn.execute(
                "UPDATE ops_acp_providers SET binary_path = NULL, updated_at_ms = ?2 WHERE id = ?1",
                rusqlite::params![id_s, now],
            )?;
            Ok(prev)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("uninstall acp managed binary: {e}")))
}

/// Marks an ACP provider as authenticated after URL auth callback acceptance.
pub async fn accept_acp_url_auth(
    store: &Arc<Store>,
    id: &str,
    auth_url: &str,
) -> Result<AcpProviderRecord, DomainError> {
    let id_trimmed = id.trim();
    if id_trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_agent_id",
            message: "ACP agent id is required.".to_owned(),
            detail: None,
        });
    }
    let url_trimmed = auth_url.trim();
    if !(url_trimmed.starts_with("https://") || url_trimmed.starts_with("http://")) {
        return Err(DomainError::InvalidRequest {
            reason: "invalid_auth_url",
            message: "Auth URL must use http:// or https://.".to_owned(),
            detail: None,
        });
    }
    let existing = list_acp_providers(store)
        .await?
        .into_iter()
        .find(|p| p.id == id_trimmed);
    let mut cfg = existing
        .as_ref()
        .map(|p| p.config.clone())
        .unwrap_or_else(|| serde_json::json!({}));
    if let Some(obj) = cfg.as_object_mut() {
        obj.insert(
            "lastAuthUrl".to_owned(),
            serde_json::Value::String(url_trimmed.to_owned()),
        );
    }
    let name = existing.as_ref().map(|p| p.name.clone());
    let bin = existing.as_ref().and_then(|p| p.binary_path.clone());
    let enabled = existing.map(|p| p.enabled).unwrap_or(true);
    set_acp_provider(
        store,
        id_trimmed,
        name,
        cfg,
        Some("authenticated".to_owned()),
        bin,
        enabled,
    )
    .await
}

/// Logs out one ACP provider (or all providers when `provider_id` is `None`).
pub async fn logout_acp_providers(
    store: &Arc<Store>,
    provider_id: Option<&str>,
) -> Result<usize, DomainError> {
    let now = now_ms();
    let pid = provider_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    store
        .write(move |conn| {
            let changed = if let Some(id) = pid {
                conn.execute(
                    "UPDATE ops_acp_providers SET auth_state = 'signed_out', updated_at_ms = ?2 WHERE id = ?1",
                    rusqlite::params![id, now],
                )?
            } else {
                conn.execute(
                    "UPDATE ops_acp_providers SET auth_state = 'signed_out', updated_at_ms = ?1",
                    [now],
                )?
            };
            Ok(changed)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("logout acp providers: {e}")))
}

/// Lists persisted ACP sessions from `ops_acp_sessions`.
pub async fn list_acp_sessions(
    store: &Arc<Store>,
    provider_id: Option<&str>,
) -> Result<Vec<AcpSessionRecord>, DomainError> {
    let pid = provider_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    store
        .read(move |conn| {
            if let Some(p) = pid {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, provider_id, title, summary_json, created_at_ms
                     FROM ops_acp_sessions WHERE provider_id = ?1
                     ORDER BY created_at_ms DESC",
                )?;
                let rows = stmt
                    .query_map([p], map_session_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            } else {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, provider_id, title, summary_json, created_at_ms
                     FROM ops_acp_sessions
                     ORDER BY created_at_ms DESC",
                )?;
                let rows = stmt
                    .query_map([], map_session_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            }
        })
        .await
        .map_err(|e| DomainError::Internal(format!("list acp sessions: {e}")))
}

/// Imports (persists) an ACP session into `ops_acp_sessions`.
pub async fn import_acp_session(
    store: &Arc<Store>,
    id: Option<String>,
    provider_id: &str,
    title: Option<String>,
    summary: serde_json::Value,
) -> Result<AcpSessionRecord, DomainError> {
    let pid = provider_id.trim();
    if pid.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_provider_id",
            message: "ACP session providerId is required.".to_owned(),
            detail: None,
        });
    }
    let sid = id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("acps_{}", Uuid::new_v4().simple()));
    let now = now_ms();
    let summary_json =
        serde_json::to_string(&summary).map_err(|e| DomainError::Internal(e.to_string()))?;

    let sid_s = sid.clone();
    let pid_s = pid.to_owned();
    let title_s = title.clone();
    store
        .write(move |conn| {
            conn.execute(
                "INSERT INTO ops_acp_sessions (id, provider_id, title, summary_json, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET
                   provider_id = excluded.provider_id,
                   title = excluded.title,
                   summary_json = excluded.summary_json",
                rusqlite::params![sid_s, pid_s, title_s, summary_json, now],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Internal(format!("import acp session: {e}")))?;

    Ok(AcpSessionRecord {
        id: sid,
        provider_id: pid.to_owned(),
        title,
        summary,
        created_at_ms: now,
    })
}

/// Deletes an ACP session by ID from `ops_acp_sessions`.
pub async fn delete_acp_session(store: &Arc<Store>, id: &str) -> Result<bool, DomainError> {
    let sid = id.trim();
    if sid.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "missing_session_id",
            message: "ACP session id is required.".to_owned(),
            detail: None,
        });
    }
    let sid_s = sid.to_owned();
    store
        .write(move |conn| {
            let n = conn.execute("DELETE FROM ops_acp_sessions WHERE id = ?1", [sid_s])?;
            Ok(n > 0)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("delete acp session: {e}")))
}

/// Searches the curated ACP registry merged with persisted `ops_acp_providers`.
pub async fn search_acp_registry(
    store: &Arc<Store>,
    query: Option<&str>,
) -> Result<Vec<AcpRegistryEntry>, DomainError> {
    let persisted = list_acp_providers(store).await?;
    let q = query.map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();

    let mut entries = Vec::new();
    for agent in BUILTIN_ACP_AGENTS {
        let saved = persisted.iter().find(|p| p.id == agent.id);
        let binary_path = saved
            .and_then(|p| p.binary_path.clone())
            .or_else(|| find_in_path(agent.binary_name));
        let entry = AcpRegistryEntry {
            id: agent.id.to_owned(),
            name: saved.map(|p| p.name.clone()).unwrap_or_else(|| agent.name.to_owned()),
            description: agent.description.to_owned(),
            binary_name: agent.binary_name.to_owned(),
            installed: binary_path.is_some(),
            binary_path,
            enabled: saved.map(|p| p.enabled).unwrap_or(false),
            auth_state: saved
                .map(|p| p.auth_state.clone())
                .unwrap_or_else(|| "signed_out".to_owned()),
        };
        if q.is_empty()
            || entry.id.to_ascii_lowercase().contains(&q)
            || entry.name.to_ascii_lowercase().contains(&q)
            || entry.description.to_ascii_lowercase().contains(&q)
        {
            entries.push(entry);
        }
    }

    for saved in persisted {
        if BUILTIN_ACP_AGENTS.iter().any(|a| a.id == saved.id) {
            continue;
        }
        let binary_path = saved.binary_path.clone().or_else(|| find_in_path(&saved.id));
        let entry = AcpRegistryEntry {
            id: saved.id.clone(),
            name: saved.name.clone(),
            description: "Custom ACP registry provider".to_owned(),
            binary_name: saved.id,
            installed: binary_path.is_some(),
            binary_path,
            enabled: saved.enabled,
            auth_state: saved.auth_state,
        };
        if q.is_empty()
            || entry.id.to_ascii_lowercase().contains(&q)
            || entry.name.to_ascii_lowercase().contains(&q)
        {
            entries.push(entry);
        }
    }

    Ok(entries)
}

/// Discovers local provider binaries merged with persisted ACP providers.
pub async fn discover_providers(store: &Arc<Store>) -> Result<Vec<DiscoveredProvider>, DomainError> {
    let persisted = list_acp_providers(store).await?;
    let mut out = Vec::with_capacity(BUILTIN_ACP_AGENTS.len());
    for agent in BUILTIN_ACP_AGENTS {
        let saved = persisted.iter().find(|p| p.id == agent.id);
        let binary_path = saved
            .and_then(|p| p.binary_path.clone())
            .or_else(|| find_in_path(agent.binary_name));
        out.push(DiscoveredProvider {
            id: agent.id.to_owned(),
            binary_name: agent.binary_name.to_owned(),
            available: binary_path.is_some(),
            binary_path,
            enabled: saved.map(|p| p.enabled).unwrap_or(false),
            auth_state: saved
                .map(|p| p.auth_state.clone())
                .unwrap_or_else(|| "signed_out".to_owned()),
        });
    }
    Ok(out)
}

/// Checks an OTLP endpoint URL and performs a bounded TCP connect probe.
pub async fn check_otlp_endpoint(endpoint: &str) -> OtlpEndpointCheckResponse {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return OtlpEndpointCheckResponse {
            endpoint: String::new(),
            valid: false,
            reachable: false,
            latency_ms: None,
            error: Some("Endpoint URL is required.".to_owned()),
        };
    }

    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return OtlpEndpointCheckResponse {
            endpoint: trimmed.to_owned(),
            valid: false,
            reachable: false,
            latency_ms: None,
            error: Some("Endpoint must use http:// or https://.".to_owned()),
        };
    };

    let authority = rest.split('/').next().unwrap_or(rest);
    if authority.is_empty() {
        return OtlpEndpointCheckResponse {
            endpoint: trimmed.to_owned(),
            valid: false,
            reachable: false,
            latency_ms: None,
            error: Some("Endpoint is missing a host.".to_owned()),
        };
    }
    let addr = if authority.contains(':') {
        authority.to_owned()
    } else if scheme == "https" {
        format!("{authority}:443")
    } else {
        format!("{authority}:80")
    };

    let start = Instant::now();
    match tokio::time::timeout(
        Duration::from_millis(750),
        tokio::net::TcpStream::connect(&addr),
    )
    .await
    {
        Ok(Ok(_stream)) => OtlpEndpointCheckResponse {
            endpoint: trimmed.to_owned(),
            valid: true,
            reachable: true,
            latency_ms: Some(start.elapsed().as_millis() as u64),
            error: None,
        },
        Ok(Err(e)) => OtlpEndpointCheckResponse {
            endpoint: trimmed.to_owned(),
            valid: true,
            reachable: false,
            latency_ms: None,
            error: Some(e.to_string()),
        },
        Err(_) => OtlpEndpointCheckResponse {
            endpoint: trimmed.to_owned(),
            valid: true,
            reachable: false,
            latency_ms: None,
            error: Some("Connection timed out.".to_owned()),
        },
    }
}

/// Validates a process signal request without unsafe calls.
pub fn validate_process_signal(pid: u32, signal: &str) -> Result<String, DomainError> {
    if pid <= 1 {
        return Err(DomainError::InvalidRequest {
            reason: "invalid_pid",
            message: "PID must be greater than 1.".to_owned(),
            detail: None,
        });
    }
    let sig = signal.trim().to_ascii_uppercase();
    let normalized = match sig.as_str() {
        "SIGTERM" | "TERM" => "SIGTERM",
        "SIGINT" | "INT" => "SIGINT",
        "SIGHUP" | "HUP" => "SIGHUP",
        "SIGUSR1" | "USR1" => "SIGUSR1",
        "SIGUSR2" | "USR2" => "SIGUSR2",
        _ => {
            return Err(DomainError::InvalidRequest {
                reason: "invalid_signal",
                message: format!("Unsupported signal: {signal}"),
                detail: None,
            });
        }
    };
    if pid == std::process::id() {
        return Err(DomainError::Forbidden {
            code: "signal_self_forbidden",
            reason: "signal_self_forbidden",
            message: "Signaling the active falq server process is forbidden.".to_owned(),
        });
    }
    Ok(normalized.to_owned())
}

/// Returns whether a process exists via `/proc/{pid}` on Linux.
#[must_use]
pub fn process_exists(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

fn map_provider_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AcpProviderRecord> {
    let config_str: String = r.get(2)?;
    let config = serde_json::from_str(&config_str).unwrap_or_else(|_| serde_json::json!({}));
    let enabled_i: i64 = r.get(5)?;
    Ok(AcpProviderRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        config,
        auth_state: r.get(3)?,
        binary_path: r.get(4)?,
        enabled: enabled_i != 0,
        updated_at_ms: r.get(6)?,
    })
}

fn map_session_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AcpSessionRecord> {
    let summary_str: String = r.get(3)?;
    let summary = serde_json::from_str(&summary_str).unwrap_or_else(|_| serde_json::json!({}));
    Ok(AcpSessionRecord {
        id: r.get(0)?,
        provider_id: r.get(1)?,
        title: r.get(2)?,
        summary,
        created_at_ms: r.get(4)?,
    })
}
