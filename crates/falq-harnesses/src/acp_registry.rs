//! Official Agent Client Protocol (`agent-client-protocol`) registry & discovery
//! (T3 `server.*AcpRegistry*` + Zeron `acp_registry.rs` parity).

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use agent_client_protocol::schema::ProtocolVersion;
use falq_store::Store;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::registry::find_binary_on_path;

/// Descriptor for a registered ACP-compatible coding agent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryEntry {
    pub id: String,
    pub name: String,
    pub binary: String,
    pub default_args: Vec<String>,
    pub description: String,
    pub supports_slash_commands: bool,
    pub supports_modes: bool,
    pub installed: bool,
    pub protocol_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RemoteRegistryPayload {
    List(Vec<RemoteRegistryEntry>),
    Wrapped { agents: Vec<RemoteRegistryEntry> },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteRegistryEntry {
    id: String,
    name: String,
    #[serde(default)]
    binary: Option<String>,
    #[serde(default)]
    default_args: Vec<String>,
    #[serde(default)]
    description: String,
    #[serde(default = "default_true")]
    supports_slash_commands: bool,
    #[serde(default = "default_true")]
    supports_modes: bool,
    #[serde(default)]
    protocol_version: Option<String>,
}

const fn default_true() -> bool {
    true
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Returns the canonical ACP agent registry with live binary detection on `$PATH`.
#[must_use]
pub fn list_acp_registry_entries() -> Vec<AcpRegistryEntry> {
    let pv = format!("{:?}", ProtocolVersion::LATEST);
    let specs: &[(&str, &str, &str, &[&str], &str)] = &[
        (
            "claude-acp",
            "Claude Code (ACP)",
            "claude",
            &["--acp"],
            "Anthropic Claude Code over Agent Client Protocol",
        ),
        (
            "codex-acp",
            "OpenAI Codex (ACP)",
            "codex",
            &["--acp"],
            "OpenAI Codex CLI over Agent Client Protocol",
        ),
        (
            "gemini-cli",
            "Gemini CLI (ACP)",
            "gemini",
            &["--experimental-acp"],
            "Google Gemini CLI over Agent Client Protocol",
        ),
        (
            "opencode-acp",
            "OpenCode (ACP)",
            "opencode",
            &["acp"],
            "OpenCode coding agent over Agent Client Protocol",
        ),
        (
            "goose-acp",
            "Goose (ACP)",
            "goose",
            &["acp"],
            "Block Goose developer agent over Agent Client Protocol",
        ),
        (
            "kiro-acp",
            "Kiro (ACP)",
            "kiro-cli",
            &["acp"],
            "Kiro CLI coding agent over Agent Client Protocol",
        ),
        (
            "muse-acp",
            "Muse (ACP)",
            "muse",
            &["--acp"],
            "Muse coding agent over Agent Client Protocol",
        ),
        (
            "fx-acp",
            "Fx (ACP)",
            "fx",
            &["--acp"],
            "Fx coding agent over Agent Client Protocol",
        ),
    ];

    specs
        .iter()
        .map(|(id, name, bin, args, desc)| AcpRegistryEntry {
            id: (*id).to_owned(),
            name: (*name).to_owned(),
            binary: (*bin).to_owned(),
            default_args: args.iter().map(|a| (*a).to_owned()).collect(),
            description: (*desc).to_owned(),
            supports_slash_commands: true,
            supports_modes: true,
            installed: find_binary_on_path(bin).is_some(),
            protocol_version: pv.clone(),
        })
        .collect()
}

/// Searches the ACP registry by case-insensitive substring match on id, name, or description.
#[must_use]
pub fn search_acp_registry(query: &str) -> Vec<AcpRegistryEntry> {
    let q = query.trim().to_ascii_lowercase();
    let all = list_acp_registry_entries();
    if q.is_empty() {
        return all;
    }
    all.into_iter()
        .filter(|e| {
            e.id.to_ascii_lowercase().contains(&q)
                || e.name.to_ascii_lowercase().contains(&q)
                || e.description.to_ascii_lowercase().contains(&q)
        })
        .collect()
}

fn merge_with_builtins(remote: Vec<AcpRegistryEntry>) -> Vec<AcpRegistryEntry> {
    let mut merged: BTreeMap<String, AcpRegistryEntry> = BTreeMap::new();
    for entry in list_acp_registry_entries() {
        merged.insert(entry.id.clone(), entry);
    }
    for mut entry in remote {
        entry.installed = find_binary_on_path(&entry.binary).is_some();
        merged.insert(entry.id.clone(), entry);
    }
    merged.into_values().collect()
}

async fn load_cached_registry(store: &Store, url: &str) -> Option<Vec<AcpRegistryEntry>> {
    let url_owned = url.to_owned();
    let raw: Option<String> = store
        .read(move |conn| {
            let mut stmt = match conn
                .prepare("SELECT entries_json FROM acp_registry_cache WHERE url = ?1")
            {
                Ok(s) => s,
                Err(_) => return Ok(None),
            };
            let val = stmt
                .query_row([url_owned], |row| row.get::<_, String>(0))
                .ok();
            Ok(val)
        })
        .await
        .ok()
        .flatten();
    let json = raw?;
    serde_json::from_str::<Vec<AcpRegistryEntry>>(&json).ok()
}

async fn save_cached_registry(store: &Store, url: &str, entries: &[AcpRegistryEntry]) {
    let Ok(serialized) = serde_json::to_string(entries) else {
        return;
    };
    let url_owned = url.to_owned();
    let ts = now_ms();
    let _ = store
        .write(move |conn| {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS acp_registry_cache (
                    url TEXT PRIMARY KEY,
                    entries_json TEXT NOT NULL,
                    fetched_at_ms INTEGER NOT NULL
                );",
            )?;
            conn.execute(
                "INSERT INTO acp_registry_cache (url, entries_json, fetched_at_ms)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(url) DO UPDATE SET
                   entries_json = excluded.entries_json,
                   fetched_at_ms = excluded.fetched_at_ms",
                rusqlite::params![url_owned, serialized, ts],
            )?;
            Ok(())
        })
        .await;
}

/// Fetches a remote JSON ACP registry from `url`, optionally caching in `cache_store`.
///
/// Merges remote entries over the built-in specs and refreshes live `$PATH` installation
/// status. On network or parse failure, gracefully falls back to cached entries (if available)
/// or the built-in specs.
pub async fn fetch_remote_acp_registry(
    cache_store: Option<&Store>,
    url: &str,
) -> Vec<AcpRegistryEntry> {
    let pv = format!("{:?}", ProtocolVersion::LATEST);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build();

    if let Ok(client) = client
        && let Ok(resp) = client.get(url).send().await
        && resp.status().is_success()
        && let Ok(payload) = resp.json::<RemoteRegistryPayload>().await
    {
        let remote_items = match payload {
            RemoteRegistryPayload::List(items) => items,
            RemoteRegistryPayload::Wrapped { agents } => agents,
        };
        let converted: Vec<AcpRegistryEntry> = remote_items
            .into_iter()
            .map(|item| {
                let binary = item.binary.unwrap_or_else(|| item.id.clone());
                AcpRegistryEntry {
                    id: item.id,
                    name: item.name,
                    installed: find_binary_on_path(&binary).is_some(),
                    binary,
                    default_args: item.default_args,
                    description: item.description,
                    supports_slash_commands: item.supports_slash_commands,
                    supports_modes: item.supports_modes,
                    protocol_version: item.protocol_version.unwrap_or_else(|| pv.clone()),
                }
            })
            .collect();
        if let Some(store) = cache_store {
            save_cached_registry(store, url, &converted).await;
        }
        return merge_with_builtins(converted);
    }

    if let Some(store) = cache_store
        && let Some(cached) = load_cached_registry(store, url).await
        && !cached.is_empty()
    {
        return merge_with_builtins(cached);
    }

    list_acp_registry_entries()
}
