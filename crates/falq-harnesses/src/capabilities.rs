//! Harness slash commands, skills discovery, and model context budget tracking
//! (T3 Code + ACP `AvailableCommandsUpdate` + Zeron `skills.rs` / `model_context.rs` parity).

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::types::TokenUsage;

/// Slash command advertised by a workspace or live ACP agent (`available_commands_update`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandSpec {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
}

/// Discovered skill descriptor (`SKILL.md` frontmatter).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SkillSpec {
    pub name: String,
    pub description: String,
    pub path: String,
    pub source: String,
}

/// Normalized context window utilization snapshot for a live harness session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelContextBudget {
    pub context_window: u64,
    pub used_tokens: u64,
    pub cache_read_tokens: u64,
    pub utilization_pct: u8,
    pub needs_compaction: bool,
}

impl ModelContextBudget {
    /// Computes context pressure from a model's context window and latest [`TokenUsage`].
    #[must_use]
    pub fn from_usage(context_window: u64, usage: &TokenUsage) -> Self {
        let cap = context_window.max(1);
        let used = usage
            .input_tokens
            .saturating_add(usage.output_tokens)
            .saturating_add(usage.cache_read_tokens);
        let pct = ((used.saturating_mul(100)) / cap).min(100) as u8;
        Self {
            context_window: cap,
            used_tokens: used,
            cache_read_tokens: usage.cache_read_tokens,
            utilization_pct: pct,
            needs_compaction: pct >= 80,
        }
    }
}

/// Discovers markdown slash commands from `.claude/commands`, `.falq/commands`, and `.cursor/commands`.
#[must_use]
pub fn discover_slash_commands(workspace_root: &Path) -> Vec<SlashCommandSpec> {
    let dirs = [
        (".claude/commands", "claude"),
        (".falq/commands", "falq"),
        (".cursor/commands", "cursor"),
    ];
    let mut by_name: BTreeMap<String, SlashCommandSpec> = BTreeMap::new();
    for (rel, source) in dirs {
        let base = workspace_root.join(rel);
        let Ok(entries) = std::fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let content = std::fs::read_to_string(&path).unwrap_or_default();
            let fm = parse_simple_frontmatter(&content);
            let name = fm
                .get("name")
                .cloned()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| stem.to_owned());
            let description = fm
                .get("description")
                .cloned()
                .unwrap_or_else(|| first_non_empty_body_line(&content));
            let argument_hint = fm
                .get("argument-hint")
                .or_else(|| fm.get("argument_hint"))
                .cloned();
            by_name.entry(name.clone()).or_insert(SlashCommandSpec {
                name,
                description,
                argument_hint,
                source: source.to_owned(),
                file_path: Some(path.to_string_lossy().into_owned()),
            });
        }
    }
    by_name.into_values().collect()
}

/// Discovers `SKILL.md` skills from `.agents/skills`, `.claude/skills`, and `.falq/skills`.
#[must_use]
pub fn discover_skills(workspace_root: &Path) -> Vec<SkillSpec> {
    let dirs = [
        (".agents/skills", "agents"),
        (".claude/skills", "claude"),
        (".falq/skills", "falq"),
    ];
    let mut by_name: BTreeMap<String, SkillSpec> = BTreeMap::new();
    for (rel, source) in dirs {
        let base = workspace_root.join(rel);
        let Ok(entries) = std::fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            let skill_dir = entry.path();
            let skill_md = skill_dir.join("SKILL.md");
            if !skill_md.is_file() {
                continue;
            }
            let content = std::fs::read_to_string(&skill_md).unwrap_or_default();
            let fm = parse_simple_frontmatter(&content);
            let fallback_name = skill_dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("skill")
                .to_owned();
            let name = fm
                .get("name")
                .cloned()
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_name);
            let description = fm
                .get("description")
                .cloned()
                .unwrap_or_else(|| first_non_empty_body_line(&content));
            by_name.entry(name.clone()).or_insert(SkillSpec {
                name,
                description,
                path: skill_md.to_string_lossy().into_owned(),
                source: source.to_owned(),
            });
        }
    }
    by_name.into_values().collect()
}

fn parse_simple_frontmatter(content: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let trimmed = content.trim_start();
    let Some(rest) = trimmed.strip_prefix("---") else {
        return out;
    };
    let rest = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n')).unwrap_or(rest);
    for line in rest.lines() {
        if line.trim() == "---" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches('"').trim_matches('\'').to_owned();
            if !key.is_empty() && !val.is_empty() {
                out.insert(key, val);
            }
        }
    }
    out
}

fn first_non_empty_body_line(content: &str) -> String {
    let mut in_fm = false;
    for (idx, line) in content.lines().enumerate() {
        let t = line.trim();
        if idx == 0 && t == "---" {
            in_fm = true;
            continue;
        }
        if in_fm {
            if t == "---" {
                in_fm = false;
            }
            continue;
        }
        if !t.is_empty() {
            return t.trim_start_matches('#').trim().to_owned();
        }
    }
    String::new()
}
