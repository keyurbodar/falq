//! Plugin manifest, collection/marketplace manifest, hook bitmask, and
//! declarative UI panel specifications.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::ExtError;

/// Hook bitmask flag: invoked before prompt dispatch.
pub const HOOK_BEFORE_DISPATCH: u64 = 1 << 0;
/// Hook bitmask flag: invoked before tool execution.
pub const HOOK_BEFORE_TOOL: u64 = 1 << 1;
/// Hook bitmask flag: invoked synchronously inside SQLite `SAVEPOINT` on turn write.
pub const HOOK_ON_TURN_WRITE: u64 = 1 << 2;
/// Hook bitmask flag: invoked after a turn settles.
pub const HOOK_ON_TURN_SETTLED: u64 = 1 << 3;
/// Hook bitmask flag: invoked before context compaction.
pub const HOOK_BEFORE_COMPACT: u64 = 1 << 4;
/// Hook bitmask flag: invoked when a session starts.
pub const HOOK_ON_SESSION_START: u64 = 1 << 5;
/// Hook bitmask flag: invoked when an artifact is produced.
pub const HOOK_ON_ARTIFACT: u64 = 1 << 6;

/// Single-instruction check for whether a hook flag is enabled in a bitmask.
#[inline]
#[must_use]
pub const fn hook_enabled(mask: u64, flag: u64) -> bool {
    (mask & flag) != 0
}

/// Maps a manifest hook name to its `u64` bitmask flag.
#[must_use]
pub fn hook_name_to_flag(name: &str) -> Option<u64> {
    match name {
        "beforeDispatch" | "before_dispatch" => Some(HOOK_BEFORE_DISPATCH),
        "beforeTool" | "before_tool" => Some(HOOK_BEFORE_TOOL),
        "onTurnWrite" | "on_turn_write" => Some(HOOK_ON_TURN_WRITE),
        "onTurnSettled" | "on_turn_settled" => Some(HOOK_ON_TURN_SETTLED),
        "beforeCompact" | "before_compact" => Some(HOOK_BEFORE_COMPACT),
        "onSessionStart" | "on_session_start" => Some(HOOK_ON_SESSION_START),
        "onArtifact" | "on_artifact" => Some(HOOK_ON_ARTIFACT),
        _ => None,
    }
}

/// Computes the combined hook bitmask from a list of hook names.
#[must_use]
pub fn compute_hook_mask(hooks: &[String]) -> u64 {
    let mut mask = 0u64;
    for name in hooks {
        if let Some(flag) = hook_name_to_flag(name) {
            mask |= flag;
        }
    }
    mask
}

/// Declarative access level for plugin operations.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum AccessLevel {
    #[default]
    Owner,
    Member,
    Everyone,
}

/// Execution plane for plugin operations.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum TargetPlane {
    #[default]
    ControlPlane,
    Host,
}

/// Default activation state when a plugin is discovered.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum PluginDefaultState {
    #[default]
    On,
    Off,
}

/// Optional engine version requirements validated with SemVer.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EngineRequirements {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub falq: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bun: Option<String>,
}

/// Service contract provided by a plugin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServiceProviderSpec {
    pub id: String,
    pub version: String,
    #[serde(default)]
    pub is_core: bool,
}

/// Service contract consumed/injected by a plugin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServiceConsumerSpec {
    pub contract_id: String,
    #[serde(default = "default_version_range")]
    pub version_range: String,
    #[serde(default)]
    pub optional: bool,
}

fn default_version_range() -> String {
    "*".to_owned()
}

/// Operation declaration projected across HTTP/WS, MCP, CLI, and SDK surfaces.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PluginOpDecl {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub access: AccessLevel,
    #[serde(default)]
    pub target: TargetPlane,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | null")]
    pub input_schema: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | null")]
    pub output_schema: Option<serde_json::Value>,
}

/// All 25 declarative UI component kinds supported by zero-JS panels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum DeclarativeComponentKind {
    Text,
    Heading,
    Markdown,
    Code,
    Badge,
    Status,
    Button,
    Link,
    Input,
    Textarea,
    Select,
    Toggle,
    Checkbox,
    List,
    Table,
    Card,
    Section,
    Stack,
    Row,
    Grid,
    Divider,
    Spacer,
    Progress,
    Metric,
    EmptyState,
}

impl DeclarativeComponentKind {
    /// Total number of supported declarative component kinds.
    pub const COUNT: usize = 25;
}

/// All 17 semantic `$token` style references for declarative UI panels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub enum SemanticStyleToken {
    #[serde(rename = "$bg")]
    Bg,
    #[serde(rename = "$surface")]
    Surface,
    #[serde(rename = "$surfaceMuted")]
    SurfaceMuted,
    #[serde(rename = "$border")]
    Border,
    #[serde(rename = "$text")]
    Text,
    #[serde(rename = "$textMuted")]
    TextMuted,
    #[serde(rename = "$textSubtle")]
    TextSubtle,
    #[serde(rename = "$accent")]
    Accent,
    #[serde(rename = "$accentText")]
    AccentText,
    #[serde(rename = "$success")]
    Success,
    #[serde(rename = "$warning")]
    Warning,
    #[serde(rename = "$danger")]
    Danger,
    #[serde(rename = "$info")]
    Info,
    #[serde(rename = "$radiusSm")]
    RadiusSm,
    #[serde(rename = "$radiusMd")]
    RadiusMd,
    #[serde(rename = "$spaceSm")]
    SpaceSm,
    #[serde(rename = "$spaceMd")]
    SpaceMd,
}

impl SemanticStyleToken {
    /// Total number of supported semantic style tokens.
    pub const COUNT: usize = 17;
}

/// Recursive node inside a declarative UI panel.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativePanelNode {
    pub kind: DeclarativeComponentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<SemanticStyleToken>,
    #[serde(default)]
    #[ts(type = "Record<string, unknown>")]
    pub props: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    #[schema(no_recursion)]
    pub children: Vec<DeclarativePanelNode>,
}

/// Declarative `ui: "components"` panel spec for Android/web zero-JS rendering.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativePanelSpec {
    pub id: String,
    pub title: String,
    pub slot: String,
    #[serde(default)]
    pub nodes: Vec<DeclarativePanelNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mobile_hint: Option<String>,
}

/// Canonical Falq plugin manifest.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default, alias = "default")]
    pub default_state: PluginDefaultState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engines: Option<EngineRequirements>,
    #[serde(default)]
    pub provides: Vec<ServiceProviderSpec>,
    #[serde(default)]
    pub injects: Vec<ServiceConsumerSpec>,
    #[serde(default)]
    pub hooks: Vec<String>,
    #[serde(default)]
    pub ops: Vec<PluginOpDecl>,
    #[serde(default)]
    pub tables: Vec<String>,
    #[serde(default)]
    pub ui_slots: Vec<String>,
    #[serde(default)]
    pub panels: Vec<DeclarativePanelSpec>,
    #[serde(default)]
    pub nested_plugins: Vec<String>,
    #[serde(default)]
    pub access: AccessLevel,
    #[serde(default)]
    pub target: TargetPlane,
}

impl PluginManifest {
    /// Computes the `u64` hook bitmask for this manifest's declared hooks.
    #[must_use]
    pub fn hook_mask(&self) -> u64 {
        compute_hook_mask(&self.hooks)
    }

    /// Validates required fields and SemVer versions.
    pub fn validate(&self) -> Result<(), ExtError> {
        if self.id.trim().is_empty() {
            return Err(ExtError::InvalidManifest("plugin id cannot be empty".into()));
        }
        if self.name.trim().is_empty() {
            return Err(ExtError::InvalidManifest("plugin name cannot be empty".into()));
        }
        semver::Version::parse(&self.version).map_err(|e| {
            ExtError::InvalidManifest(format!("invalid plugin version '{}': {e}", self.version))
        })?;
        for provider in &self.provides {
            semver::Version::parse(&provider.version).map_err(|e| {
                ExtError::InvalidManifest(format!(
                    "invalid provider '{}' version '{}': {e}",
                    provider.id, provider.version
                ))
            })?;
        }
        for consumer in &self.injects {
            semver::VersionReq::parse(&consumer.version_range).map_err(|e| {
                ExtError::InvalidManifest(format!(
                    "invalid consumer '{}' version_range '{}': {e}",
                    consumer.contract_id, consumer.version_range
                ))
            })?;
        }
        if let Some(entry) = self.entry.as_deref() {
            falq_guard::path::validate_relative_path(entry).map_err(|e| {
                ExtError::InvalidManifest(format!("invalid plugin entry path '{entry}': {e}"))
            })?;
        }
        for nested in &self.nested_plugins {
            falq_guard::path::validate_relative_path(nested).map_err(|e| {
                ExtError::InvalidManifest(format!("invalid nested plugin path '{nested}': {e}"))
            })?;
        }
        Ok(())
    }
}

/// Parses a `PluginManifest` automatically from `falq.plugin.json`,
/// `falq.plugin.toml`, or `package.json` (`"falq"`, `"bb"`, or `"piRoam"` field).
pub fn parse_manifest_auto(path_name: &str, raw: &str) -> Result<PluginManifest, ExtError> {
    let lower = path_name.to_ascii_lowercase();
    let manifest = if lower.ends_with(".toml") {
        toml::from_str::<PluginManifest>(raw)
            .map_err(|e| ExtError::InvalidManifest(format!("TOML parse error in {path_name}: {e}")))?
    } else if lower.ends_with("package.json") {
        parse_package_json_manifest(path_name, raw)?
    } else {
        serde_json::from_str::<PluginManifest>(raw)
            .map_err(|e| ExtError::InvalidManifest(format!("JSON parse error in {path_name}: {e}")))?
    };
    manifest.validate()?;
    Ok(manifest)
}

fn parse_package_json_manifest(path_name: &str, raw: &str) -> Result<PluginManifest, ExtError> {
    let mut root: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| ExtError::InvalidManifest(format!("JSON parse error in {path_name}: {e}")))?;

    let root_name = root.get("name").and_then(|v| v.as_str()).map(str::to_owned);
    let root_version = root.get("version").and_then(|v| v.as_str()).map(str::to_owned);
    let root_desc = root.get("description").and_then(|v| v.as_str()).map(str::to_owned);
    let root_main = root.get("main").and_then(|v| v.as_str()).map(str::to_owned);

    let obj = root
        .as_object_mut()
        .ok_or_else(|| ExtError::InvalidManifest(format!("{path_name}: root must be an object")))?;

    let mut nested = obj
        .remove("falq")
        .or_else(|| obj.remove("bb"))
        .or_else(|| obj.remove("piRoam"))
        .ok_or_else(|| {
            ExtError::InvalidManifest(format!(
                "{path_name}: missing 'falq', 'bb', or 'piRoam' field"
            ))
        })?;

    if let Some(nested_obj) = nested.as_object_mut() {
        if !nested_obj.contains_key("id")
            && let Some(ref name) = root_name
        {
            nested_obj.insert("id".to_owned(), serde_json::Value::String(name.clone()));
        }
        if !nested_obj.contains_key("name")
            && let Some(name) = root_name
        {
            nested_obj.insert("name".to_owned(), serde_json::Value::String(name));
        }
        if !nested_obj.contains_key("version")
            && let Some(version) = root_version
        {
            nested_obj.insert("version".to_owned(), serde_json::Value::String(version));
        }
        if !nested_obj.contains_key("description")
            && let Some(desc) = root_desc
        {
            nested_obj.insert("description".to_owned(), serde_json::Value::String(desc));
        }
        if !nested_obj.contains_key("entry")
            && let Some(main) = root_main
        {
            nested_obj.insert("entry".to_owned(), serde_json::Value::String(main));
        }
    }

    serde_json::from_value::<PluginManifest>(nested)
        .map_err(|e| ExtError::InvalidManifest(format!("invalid plugin field in {path_name}: {e}")))
}

/// Entry in a decentralized plugin collection or marketplace catalog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectionEntry {
    pub id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
}

/// Collection / marketplace manifest parsed from `marketplace.json`,
/// `.falq/plugins.json`, `.bb/plugins.json`, or `package.json` `workspaces`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectionManifest {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub plugins: Vec<CollectionEntry>,
    #[serde(default)]
    pub workspaces: Vec<String>,
}

/// Alias for `CollectionManifest`.
pub type MarketplaceManifest = CollectionManifest;

impl CollectionManifest {
    /// Parses a collection/marketplace manifest automatically by file name.
    pub fn parse_auto(path_name: &str, raw: &str) -> Result<Self, ExtError> {
        let lower = path_name.to_ascii_lowercase();
        let value: serde_json::Value = serde_json::from_str(raw).map_err(|e| {
            ExtError::InvalidManifest(format!("JSON parse error in {path_name}: {e}"))
        })?;

        if lower.ends_with("package.json") {
            let name = value
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            let workspaces = match value.get("workspaces") {
                Some(serde_json::Value::Array(items)) => items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect(),
                Some(serde_json::Value::Object(map)) => map
                    .get("packages")
                    .and_then(|v| v.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default(),
                Some(
                    serde_json::Value::Null
                    | serde_json::Value::Bool(_)
                    | serde_json::Value::Number(_)
                    | serde_json::Value::String(_),
                )
                | None => Vec::new(),
            };
            let plugins = workspaces
                .iter()
                .map(|ws| CollectionEntry {
                    id: ws.clone(),
                    path: ws.clone(),
                    version: None,
                    description: None,
                    git_ref: None,
                })
                .collect();
            return Ok(Self {
                name,
                plugins,
                workspaces,
            });
        }

        if let Some(arr) = value.as_array() {
            let plugins = arr
                .iter()
                .map(|item| {
                    if let Some(s) = item.as_str() {
                        Ok(CollectionEntry {
                            id: s.to_owned(),
                            path: s.to_owned(),
                            version: None,
                            description: None,
                            git_ref: None,
                        })
                    } else {
                        serde_json::from_value::<CollectionEntry>(item.clone()).map_err(|e| {
                            ExtError::InvalidManifest(format!(
                                "invalid entry in {path_name}: {e}"
                            ))
                        })
                    }
                })
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(Self {
                name: path_name.to_owned(),
                plugins,
                workspaces: Vec::new(),
            });
        }

        serde_json::from_value::<Self>(value).map_err(|e| {
            ExtError::InvalidManifest(format!("invalid collection manifest {path_name}: {e}"))
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn parse_json_toml_and_package_json_variants() {
        let json_raw = r#"{
            "id": "demo",
            "name": "Demo Plugin",
            "version": "1.2.3",
            "default": "off",
            "hooks": ["beforeDispatch", "onTurnSettled"],
            "provides": [{"id": "svc.demo", "version": "1.0.0", "isCore": true}],
            "injects": [{"contractId": "svc.other", "versionRange": "^2.0", "optional": true}]
        }"#;
        let m = parse_manifest_auto("falq.plugin.json", json_raw).unwrap();
        assert_eq!(m.id, "demo");
        assert_eq!(m.default_state, PluginDefaultState::Off);
        assert!(hook_enabled(m.hook_mask(), HOOK_BEFORE_DISPATCH));
        assert!(hook_enabled(m.hook_mask(), HOOK_ON_TURN_SETTLED));
        assert!(!hook_enabled(m.hook_mask(), HOOK_ON_TURN_WRITE));

        let toml_raw = r#"
id = "toml-demo"
name = "TOML Demo"
version = "0.4.0"
hooks = ["beforeTool"]
"#;
        let mt = parse_manifest_auto("falq.plugin.toml", toml_raw).unwrap();
        assert_eq!(mt.id, "toml-demo");
        assert!(hook_enabled(mt.hook_mask(), HOOK_BEFORE_TOOL));

        for field in ["falq", "bb", "piRoam"] {
            let pkg = format!(
                r#"{{"name": "pkg-{field}", "version": "2.0.0", "{field}": {{"hooks": ["onArtifact"]}}}}"#
            );
            let mp = parse_manifest_auto("package.json", &pkg).unwrap();
            assert_eq!(mp.id, format!("pkg-{field}"));
            assert_eq!(mp.version, "2.0.0");
            assert!(hook_enabled(mp.hook_mask(), HOOK_ON_ARTIFACT));
        }
    }

    #[test]
    fn parse_collection_formats() {
        let ws = r#"{"name": "suite", "workspaces": ["plugins/a", "plugins/b"]}"#;
        let cm = CollectionManifest::parse_auto("package.json", ws).unwrap();
        assert_eq!(cm.workspaces.len(), 2);
        assert_eq!(cm.plugins.len(), 2);

        let mp = r#"{"name": "market", "plugins": [{"id": "a", "path": "./a", "gitRef": "main"}]}"#;
        let cm2 = CollectionManifest::parse_auto("marketplace.json", mp).unwrap();
        assert_eq!(cm2.plugins.len(), 1);
        assert_eq!(cm2.plugins[0].git_ref.as_deref(), Some("main"));

        let arr = r#"["./x", "./y"]"#;
        let cm3 = CollectionManifest::parse_auto(".bb/plugins.json", arr).unwrap();
        assert_eq!(cm3.plugins.len(), 2);
    }

    #[test]
    fn declarative_counts_match_spec() {
        assert_eq!(DeclarativeComponentKind::COUNT, 25);
        assert_eq!(SemanticStyleToken::COUNT, 17);
        let tok: SemanticStyleToken = serde_json::from_str("\"$accentText\"").unwrap();
        assert_eq!(tok, SemanticStyleToken::AccentText);
    }
}
