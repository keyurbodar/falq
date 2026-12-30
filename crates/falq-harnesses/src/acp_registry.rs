//! Official Agent Client Protocol (`agent-client-protocol`) registry & discovery
//! (T3 `server.*AcpRegistry*` + Zeron `acp_registry.rs` parity).

use agent_client_protocol::schema::ProtocolVersion;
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
