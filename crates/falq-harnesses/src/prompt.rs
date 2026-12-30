//! Byte-for-byte immutable `<t3_code_instructions>` prompt prefix builder.
//!
//! Canonical ordering guarantees identical SHA-256 prefixes across turns so LLM prompt-cache
//! hit rates remain >90%. Volatile runtime context (timestamps, branch, active diffs, cwd state)
//! is appended strictly AFTER the closing `</t3_code_instructions>` tag.

use std::collections::BTreeMap;

use falq_types::{InteractionMode, RuntimeMode};
use sha2::{Digest, Sha256};

/// Opening tag of the immutable prompt prefix block.
pub const INSTRUCTIONS_OPEN_TAG: &str = "<t3_code_instructions>";
/// Closing tag of the immutable prompt prefix block.
pub const INSTRUCTIONS_CLOSE_TAG: &str = "</t3_code_instructions>";

/// Immutable inputs that participate in the cached prompt prefix.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ImmutablePromptSpec {
    pub workspace_identity: String,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    /// Stable tool names (sorted & deduplicated before rendering).
    pub eager_tools: Vec<String>,
    /// Stable named instruction sections (stored in `BTreeMap` for canonical key order).
    pub sections: BTreeMap<String, String>,
    /// Optional agent role statement.
    pub role: Option<String>,
}

/// Volatile per-turn context appended strictly AFTER `</t3_code_instructions>`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DynamicRuntimeContext {
    pub timestamp_iso: Option<String>,
    pub git_branch: Option<String>,
    pub working_directory: Option<String>,
    pub active_diff_summary: Option<String>,
    pub extra: BTreeMap<String, String>,
}

/// Output of [`build_prompt_envelope`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptEnvelope {
    /// Byte-for-byte immutable prefix block (`<t3_code_instructions>...</t3_code_instructions>`).
    pub immutable_prefix: String,
    /// SHA-256 hex digest of `immutable_prefix` for prompt-cache telemetry & regression tests.
    pub prefix_sha256: String,
    /// Dynamic runtime context rendered strictly after the immutable prefix.
    pub dynamic_suffix: String,
}

impl PromptEnvelope {
    /// Returns the combined system/context string with the immutable prefix strictly first.
    #[must_use]
    pub fn render_full(&self) -> String {
        if self.dynamic_suffix.is_empty() {
            return self.immutable_prefix.clone();
        }
        format!("{}\n\n{}", self.immutable_prefix, self.dynamic_suffix)
    }
}

/// Builds a deterministic, cache-friendly prompt envelope.
#[must_use]
pub fn build_prompt_envelope(
    spec: &ImmutablePromptSpec,
    dynamic: &DynamicRuntimeContext,
) -> PromptEnvelope {
    let mut prefix = String::with_capacity(512);
    prefix.push_str(INSTRUCTIONS_OPEN_TAG);
    prefix.push('\n');

    if !spec.workspace_identity.trim().is_empty() {
        prefix.push_str("workspace: ");
        prefix.push_str(spec.workspace_identity.trim());
        prefix.push('\n');
    }
    if let Some(ref role) = spec.role
        && !role.trim().is_empty()
    {
        prefix.push_str("role: ");
        prefix.push_str(role.trim());
        prefix.push('\n');
    }
    prefix.push_str("runtime_mode: ");
    prefix.push_str(spec.runtime_mode.as_ref());
    prefix.push('\n');
    prefix.push_str("interaction_mode: ");
    prefix.push_str(spec.interaction_mode.as_ref());
    prefix.push('\n');

    if !spec.eager_tools.is_empty() {
        let mut sorted_tools: Vec<&str> = spec
            .eager_tools
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        sorted_tools.sort_unstable();
        sorted_tools.dedup();
        if !sorted_tools.is_empty() {
            prefix.push_str("eager_tools: ");
            prefix.push_str(&sorted_tools.join(", "));
            prefix.push('\n');
        }
    }

    for (heading, body) in &spec.sections {
        let h = heading.trim();
        let b = body.trim();
        if h.is_empty() || b.is_empty() {
            continue;
        }
        prefix.push_str("\n## ");
        prefix.push_str(h);
        prefix.push('\n');
        prefix.push_str(b);
        prefix.push('\n');
    }

    prefix.push_str(INSTRUCTIONS_CLOSE_TAG);

    let mut hasher = Sha256::new();
    hasher.update(prefix.as_bytes());
    let prefix_sha256 = hex::encode(hasher.finalize());

    let mut suffix_parts: Vec<String> = Vec::new();
    if let Some(ref ts) = dynamic.timestamp_iso
        && !ts.trim().is_empty()
    {
        suffix_parts.push(format!("timestamp: {}", ts.trim()));
    }
    if let Some(ref cwd) = dynamic.working_directory
        && !cwd.trim().is_empty()
    {
        suffix_parts.push(format!("cwd: {}", cwd.trim()));
    }
    if let Some(ref branch) = dynamic.git_branch
        && !branch.trim().is_empty()
    {
        suffix_parts.push(format!("branch: {}", branch.trim()));
    }
    if let Some(ref diff) = dynamic.active_diff_summary
        && !diff.trim().is_empty()
    {
        suffix_parts.push(format!("active_diff:\n{}", diff.trim()));
    }
    for (k, v) in &dynamic.extra {
        let key = k.trim();
        let val = v.trim();
        if !key.is_empty() && !val.is_empty() {
            suffix_parts.push(format!("{key}: {val}"));
        }
    }

    let dynamic_suffix = if suffix_parts.is_empty() {
        String::new()
    } else {
        format!(
            "<runtime_context>\n{}\n</runtime_context>",
            suffix_parts.join("\n")
        )
    };

    PromptEnvelope {
        immutable_prefix: prefix,
        prefix_sha256,
        dynamic_suffix,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn prefix_is_byte_for_byte_immutable_across_dynamic_changes_and_input_order() {
        let mut s1 = BTreeMap::new();
        s1.insert("beta".to_owned(), "Rule B".to_owned());
        s1.insert("alpha".to_owned(), "Rule A".to_owned());

        let mut s2 = BTreeMap::new();
        s2.insert("alpha".to_owned(), "Rule A".to_owned());
        s2.insert("beta".to_owned(), "Rule B".to_owned());

        let spec_a = ImmutablePromptSpec {
            workspace_identity: "falq".to_owned(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            eager_tools: vec!["task_status".into(), "delegate_task".into(), "task_status".into()],
            sections: s1,
            role: Some("builder".into()),
        };
        let spec_b = ImmutablePromptSpec {
            workspace_identity: "falq".to_owned(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            eager_tools: vec!["delegate_task".into(), "task_status".into()],
            sections: s2,
            role: Some("builder".into()),
        };

        let dyn_a = DynamicRuntimeContext {
            timestamp_iso: Some("2026-12-30T10:00:00Z".into()),
            git_branch: Some("main".into()),
            ..Default::default()
        };
        let dyn_b = DynamicRuntimeContext {
            timestamp_iso: Some("2026-12-30T11:30:00Z".into()),
            git_branch: Some("feat/cache".into()),
            active_diff_summary: Some("2 files changed".into()),
            ..Default::default()
        };

        let env_a = build_prompt_envelope(&spec_a, &dyn_a);
        let env_b = build_prompt_envelope(&spec_b, &dyn_b);

        assert_eq!(env_a.immutable_prefix, env_b.immutable_prefix);
        assert_eq!(env_a.prefix_sha256, env_b.prefix_sha256);
        assert!(env_a.immutable_prefix.starts_with(INSTRUCTIONS_OPEN_TAG));
        assert!(env_a.immutable_prefix.ends_with(INSTRUCTIONS_CLOSE_TAG));
        assert!(!env_a.immutable_prefix.contains("2026-12-30"));
        assert!(env_b.render_full().starts_with(&env_b.immutable_prefix));
        assert!(env_b.render_full().find(INSTRUCTIONS_CLOSE_TAG).unwrap() < env_b.render_full().find("<runtime_context>").unwrap());
    }
}
