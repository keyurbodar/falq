//! Decentralized marketplaces, recursive nested plugin pack discovery,
//! `README.md` / `docs/*.md` indexing, SQLite catalog persistence, and
//! `notify-debouncer-mini` hot-reload watcher.

use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use falq_realtime::Hub;
use falq_store::Store;
use falq_types::DomainError;
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, Debouncer, new_debouncer};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::schema::now_ms;

/// Default maximum recursion depth when discovering nested plugin packs.
pub const DEFAULT_MAX_DISCOVERY_DEPTH: usize = 4;

/// Canonical `Hub` channel for extension lifecycle notifications (`extensions_reloaded`).
pub const EXT_LIFECYCLE_CHANNEL: &str = "ext:lifecycle";

const MANIFEST_FILENAMES: &[&str] = &[
    "falq.plugin.json",
    "falq.plugin.toml",
    "package.json",
    "marketplace.json",
];

const RELATIVE_MANIFEST_PATHS: &[&str] = &[".falq/plugins.json", ".bb/plugins.json"];

/// Persisted marketplace source row (`ext_marketplaces`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceRecord {
    pub name: String,
    pub source_uri: String,
    pub pinned_ref: Option<String>,
    pub added_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted installed plugin row (`ext_installs`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub plugin_id: String,
    pub source_kind: String,
    pub source_uri: String,
    pub pinned_version: Option<String>,
    pub install_path: String,
    pub enabled: bool,
    pub default_state: String,
    pub manifest_json: String,
    pub installed_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Discovered plugin directory on disk with indexed documentation files.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPluginDir {
    pub id: String,
    pub root_dir: PathBuf,
    pub manifest_path: PathBuf,
    pub docs: Vec<(String, String)>,
    pub parent_pack: Option<String>,
}

/// Walks `root` up to `max_depth` looking for plugin manifests and nested packs.
///
/// Uses a canonicalized `HashSet<PathBuf>` cycle guard so symlink loops terminate safely.
/// Detects `falq.plugin.json`, `falq.plugin.toml`, `package.json`, `.falq/plugins.json`,
/// `.bb/plugins.json`, and `marketplace.json`, and indexes `README.md` + `docs/*.md`.
#[must_use]
pub fn discover_plugins_recursive(root: &Path, max_depth: usize) -> Vec<DiscoveredPluginDir> {
    let mut visited = HashSet::new();
    let mut found = Vec::new();
    walk_dir_recursive(root, 0, max_depth, None, &mut visited, &mut found);
    found
}

fn walk_dir_recursive(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    parent_pack: Option<&str>,
    visited: &mut HashSet<PathBuf>,
    out: &mut Vec<DiscoveredPluginDir>,
) {
    if depth > max_depth {
        return;
    }
    let Ok(canonical) = std::fs::canonicalize(dir) else {
        return;
    };
    if !visited.insert(canonical) {
        return;
    }

    let mut next_parent: Option<String> = parent_pack.map(str::to_owned);
    if let Some(manifest_path) = detect_manifest(dir) {
        let id = infer_plugin_id(dir, &manifest_path);
        let docs = collect_docs(dir);
        let is_pack = manifest_path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == "marketplace.json" || n == "plugins.json");
        out.push(DiscoveredPluginDir {
            id: id.clone(),
            root_dir: dir.to_path_buf(),
            manifest_path,
            docs,
            parent_pack: parent_pack.map(str::to_owned),
        });
        if is_pack || depth == 0 {
            next_parent = Some(id);
        }
    }

    if depth == max_depth {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| !n.starts_with('.') && n != "node_modules" && n != "target")
        })
        .collect();
    subdirs.sort();

    for sub in subdirs {
        walk_dir_recursive(&sub, depth + 1, max_depth, next_parent.as_deref(), visited, out);
    }
}

fn detect_manifest(dir: &Path) -> Option<PathBuf> {
    for rel in RELATIVE_MANIFEST_PATHS {
        let candidate = dir.join(rel);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    for name in MANIFEST_FILENAMES {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn infer_plugin_id(dir: &Path, manifest_path: &Path) -> String {
    let ext = manifest_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    if ext == "json"
        && let Ok(text) = std::fs::read_to_string(manifest_path)
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
        && let Some(id) = val
            .get("id")
            .or_else(|| val.get("name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
    {
        return id.to_owned();
    }
    if ext == "toml"
        && let Ok(text) = std::fs::read_to_string(manifest_path)
        && let Ok(val) = toml::from_str::<toml::Value>(&text)
        && let Some(id) = val
            .get("id")
            .or_else(|| val.get("name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
    {
        return id.to_owned();
    }
    dir.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("plugin")
        .to_owned()
}

fn collect_docs(dir: &Path) -> Vec<(String, String)> {
    let mut docs = Vec::new();
    let readme = dir.join("README.md");
    if readme.is_file()
        && let Ok(content) = std::fs::read_to_string(&readme)
    {
        docs.push(("README.md".to_owned(), content));
    }

    let docs_dir = dir.join("docs");
    if docs_dir.is_dir()
        && let Ok(entries) = std::fs::read_dir(&docs_dir)
    {
        let mut md_files: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        md_files.sort();
        for path in md_files {
            if let Some(name) = path.file_name().and_then(|n| n.to_str())
                && let Ok(content) = std::fs::read_to_string(&path)
            {
                docs.push((format!("docs/{name}"), content));
            }
        }
    }
    docs
}

/// SQLite-backed catalog store for marketplaces, installed plugins, choices, overrides, and docs.
#[derive(Clone, Debug)]
pub struct CatalogStore {
    store: Arc<Store>,
}

impl CatalogStore {
    /// Creates a new [`CatalogStore`] backed by `store`.
    #[must_use]
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    /// Inserts or updates a marketplace source.
    pub async fn add_marketplace(
        &self,
        name: &str,
        source_uri: &str,
        pinned_ref: Option<&str>,
    ) -> Result<MarketplaceRecord, DomainError> {
        let ts = now_ms();
        let rec = MarketplaceRecord {
            name: name.to_owned(),
            source_uri: source_uri.to_owned(),
            pinned_ref: pinned_ref.map(str::to_owned),
            added_at_ms: ts,
            updated_at_ms: ts,
        };
        let r = rec.clone();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO ext_marketplaces (name, source_uri, pinned_ref, added_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(name) DO UPDATE SET
                       source_uri = excluded.source_uri,
                       pinned_ref = excluded.pinned_ref,
                       updated_at_ms = excluded.updated_at_ms",
                )?;
                stmt.execute(params![r.name, r.source_uri, r.pinned_ref, r.added_at_ms, r.updated_at_ms])?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("add_marketplace failed: {e}")))?;
        Ok(rec)
    }

    /// Lists all configured marketplaces sorted by name.
    pub async fn list_marketplaces(&self) -> Result<Vec<MarketplaceRecord>, DomainError> {
        self.store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT name, source_uri, pinned_ref, added_at_ms, updated_at_ms
                     FROM ext_marketplaces ORDER BY name ASC",
                )?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok(MarketplaceRecord {
                            name: r.get(0)?,
                            source_uri: r.get(1)?,
                            pinned_ref: r.get(2)?,
                            added_at_ms: r.get(3)?,
                            updated_at_ms: r.get(4)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("list_marketplaces failed: {e}")))
    }

    /// Removes a marketplace by name. Returns `true` if a row was deleted.
    pub async fn remove_marketplace(&self, name: &str) -> Result<bool, DomainError> {
        let n = name.to_owned();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached("DELETE FROM ext_marketplaces WHERE name = ?1")?;
                let changed = stmt.execute([n])?;
                Ok(changed > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("remove_marketplace failed: {e}")))
    }

    /// Records or updates an installed plugin, honoring `"default": "off"` safe inspection.
    pub async fn record_install(
        &self,
        record: InstalledPluginRecord,
        docs: Vec<(String, String)>,
    ) -> Result<InstalledPluginRecord, DomainError> {
        let ts = now_ms();
        let saved = InstalledPluginRecord {
            installed_at_ms: if record.installed_at_ms == 0 { ts } else { record.installed_at_ms },
            updated_at_ms: ts,
            ..record
        };
        let r = saved.clone();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO ext_installs (
                        plugin_id, source_kind, source_uri, pinned_version, install_path,
                        enabled, default_state, manifest_json, installed_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(plugin_id) DO UPDATE SET
                        source_kind = excluded.source_kind,
                        source_uri = excluded.source_uri,
                        pinned_version = excluded.pinned_version,
                        install_path = excluded.install_path,
                        enabled = excluded.enabled,
                        default_state = excluded.default_state,
                        manifest_json = excluded.manifest_json,
                        updated_at_ms = excluded.updated_at_ms",
                )?;
                stmt.execute(params![
                    r.plugin_id,
                    r.source_kind,
                    r.source_uri,
                    r.pinned_version,
                    r.install_path,
                    i32::from(r.enabled),
                    r.default_state,
                    r.manifest_json,
                    r.installed_at_ms,
                    r.updated_at_ms,
                ])?;
                if !docs.is_empty() {
                    let mut del = conn.prepare_cached("DELETE FROM ext_docs_index WHERE plugin_id = ?1")?;
                    del.execute([&r.plugin_id])?;
                    let mut ins = conn.prepare_cached(
                        "INSERT INTO ext_docs_index (plugin_id, doc_path, content, updated_at_ms)
                         VALUES (?1, ?2, ?3, ?4)",
                    )?;
                    for (path, content) in docs {
                        ins.execute(params![r.plugin_id, path, content, ts])?;
                    }
                }
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("record_install failed: {e}")))?;
        Ok(saved)
    }

    /// Lists all installed plugins sorted by `plugin_id`.
    pub async fn list_installs(&self) -> Result<Vec<InstalledPluginRecord>, DomainError> {
        self.store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT plugin_id, source_kind, source_uri, pinned_version, install_path,
                            enabled, default_state, manifest_json, installed_at_ms, updated_at_ms
                     FROM ext_installs ORDER BY plugin_id ASC",
                )?;
                let rows = stmt
                    .query_map([], |r| {
                        let enabled_int: i32 = r.get(5)?;
                        Ok(InstalledPluginRecord {
                            plugin_id: r.get(0)?,
                            source_kind: r.get(1)?,
                            source_uri: r.get(2)?,
                            pinned_version: r.get(3)?,
                            install_path: r.get(4)?,
                            enabled: enabled_int != 0,
                            default_state: r.get(6)?,
                            manifest_json: r.get(7)?,
                            installed_at_ms: r.get(8)?,
                            updated_at_ms: r.get(9)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("list_installs failed: {e}")))
    }

    /// Enables or disables an installed plugin globally.
    pub async fn set_enabled(&self, plugin_id: &str, enabled: bool) -> Result<bool, DomainError> {
        let pid = plugin_id.to_owned();
        let ts = now_ms();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "UPDATE ext_installs SET enabled = ?1, updated_at_ms = ?2 WHERE plugin_id = ?3",
                )?;
                let changed = stmt.execute(params![i32::from(enabled), ts, pid])?;
                Ok(changed > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("set_enabled failed: {e}")))
    }

    /// Sets a per-project enable/disable override for a plugin.
    pub async fn set_project_override(
        &self,
        project_id: &str,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<(), DomainError> {
        let prj = project_id.to_owned();
        let pid = plugin_id.to_owned();
        let ts = now_ms();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO ext_project_overrides (project_id, plugin_id, enabled, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(project_id, plugin_id) DO UPDATE SET
                       enabled = excluded.enabled,
                       updated_at_ms = excluded.updated_at_ms",
                )?;
                stmt.execute(params![prj, pid, i32::from(enabled), ts])?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("set_project_override failed: {e}")))
    }

    /// Reads an optional per-project enable/disable override.
    pub async fn get_project_override(
        &self,
        project_id: &str,
        plugin_id: &str,
    ) -> Result<Option<bool>, DomainError> {
        let prj = project_id.to_owned();
        let pid = plugin_id.to_owned();
        self.store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT enabled FROM ext_project_overrides WHERE project_id = ?1 AND plugin_id = ?2",
                )?;
                let val: Option<i32> = stmt
                    .query_row(params![prj, pid], |r| r.get(0))
                    .optional()?;
                Ok(val.map(|v| v != 0))
            })
            .await
            .map_err(|e| DomainError::Internal(format!("get_project_override failed: {e}")))
    }

    /// Persists a `falq plugin use` contract provider selection choice.
    pub async fn set_contract_choice(
        &self,
        scope_key: &str,
        contract_id: &str,
        provider_plugin_id: &str,
    ) -> Result<(), DomainError> {
        let scope = scope_key.to_owned();
        let contract = contract_id.to_owned();
        let provider = provider_plugin_id.to_owned();
        let ts = now_ms();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO ext_choices (scope_key, contract_id, provider_plugin_id, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(scope_key, contract_id) DO UPDATE SET
                       provider_plugin_id = excluded.provider_plugin_id,
                       updated_at_ms = excluded.updated_at_ms",
                )?;
                stmt.execute(params![scope, contract, provider, ts])?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("set_contract_choice failed: {e}")))
    }

    /// Returns indexed `(doc_path, content)` entries for `plugin_id`.
    pub async fn get_docs(&self, plugin_id: &str) -> Result<Vec<(String, String)>, DomainError> {
        let pid = plugin_id.to_owned();
        self.store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT doc_path, content FROM ext_docs_index WHERE plugin_id = ?1 ORDER BY doc_path ASC",
                )?;
                let rows = stmt
                    .query_map([pid], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("get_docs failed: {e}")))
    }

    /// Removes an installed plugin along with its docs and project overrides.
    pub async fn remove_install(&self, plugin_id: &str) -> Result<bool, DomainError> {
        let pid = plugin_id.to_owned();
        self.store
            .write(move |conn| {
                conn.execute("DELETE FROM ext_docs_index WHERE plugin_id = ?1", [&pid])?;
                conn.execute("DELETE FROM ext_project_overrides WHERE plugin_id = ?1", [&pid])?;
                let changed = conn.execute("DELETE FROM ext_installs WHERE plugin_id = ?1", [&pid])?;
                Ok(changed > 0)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("remove_install failed: {e}")))
    }
}

/// Debounced filesystem watcher publishing `extensions_reloaded` onto `Hub` channel `"ext:lifecycle"`.
pub struct ExtWatcher {
    debouncer: Debouncer<RecommendedWatcher>,
}

impl fmt::Debug for ExtWatcher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExtWatcher").finish_non_exhaustive()
    }
}

impl ExtWatcher {
    /// Creates a new [`ExtWatcher`] debouncing filesystem changes and publishing to `hub`.
    pub fn start(
        hub: Arc<Hub>,
        debounce: Duration,
        roots: &[PathBuf],
    ) -> Result<Self, DomainError> {
        let mut debouncer = new_debouncer(debounce, move |res: DebounceEventResult| {
            if let Ok(events) = res {
                let paths: Vec<String> = events
                    .into_iter()
                    .map(|ev| ev.path.display().to_string())
                    .collect();
                if !paths.is_empty() {
                    let payload = serde_json::json!({
                        "event": "extensions_reloaded",
                        "paths": paths,
                        "timestampMs": now_ms(),
                    });
                    let _ = hub.publish(EXT_LIFECYCLE_CHANNEL, "extensions_reloaded", &payload);
                }
            }
        })
        .map_err(|e| DomainError::Internal(format!("failed to start ext watcher: {e}")))?;

        for root in roots {
            if root.exists() {
                debouncer
                    .watcher()
                    .watch(root, RecursiveMode::Recursive)
                    .map_err(|e| {
                        DomainError::Internal(format!(
                            "failed to watch plugin root {}: {e}",
                            root.display()
                        ))
                    })?;
            }
        }

        Ok(Self { debouncer })
    }

    /// Registers an additional plugin root directory to watch recursively.
    pub fn watch_root(&mut self, root: &Path) -> Result<(), DomainError> {
        self.debouncer
            .watcher()
            .watch(root, RecursiveMode::Recursive)
            .map_err(|e| {
                DomainError::Internal(format!(
                    "failed to watch plugin root {}: {e}",
                    root.display()
                ))
            })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use falq_store::StoreOptions;

    use super::*;
    use crate::schema::init_schema;

    #[test]
    fn recursive_nested_pack_discovery_respects_depth_and_indexes_docs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        // Depth 0: marketplace pack.
        std::fs::write(
            root.join("marketplace.json"),
            r#"{"name":"acme-suite","plugins":[]}"#,
        )
        .unwrap();
        std::fs::write(root.join("README.md"), "# Acme Suite").unwrap();

        // Depth 1: plugin with docs/.
        let p1 = root.join("alpha");
        std::fs::create_dir_all(p1.join("docs")).unwrap();
        std::fs::write(p1.join("falq.plugin.json"), r#"{"id":"acme.alpha"}"#).unwrap();
        std::fs::write(p1.join("README.md"), "# Alpha").unwrap();
        std::fs::write(p1.join("docs/guide.md"), "## Guide").unwrap();

        // Depth 2: nested plugin using .falq/plugins.json.
        let p2 = p1.join("sub").join("beta");
        std::fs::create_dir_all(p2.join(".falq")).unwrap();
        std::fs::write(p2.join(".falq/plugins.json"), r#"{"id":"acme.beta"}"#).unwrap();

        // Depth 4: beyond max_depth = 2 (should NOT be returned when max_depth = 2).
        let deep = root.join("a").join("b").join("c").join("too-deep");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("falq.plugin.toml"), "id = \"acme.deep\"\n").unwrap();

        let limited = discover_plugins_recursive(root, 2);
        let limited_ids: Vec<&str> = limited.iter().map(|d| d.id.as_str()).collect();
        assert!(limited_ids.contains(&"acme-suite"));
        assert!(limited_ids.contains(&"acme.alpha"));
        assert!(!limited_ids.contains(&"acme.deep"));

        let alpha = limited.iter().find(|d| d.id == "acme.alpha").unwrap();
        assert_eq!(alpha.parent_pack.as_deref(), Some("acme-suite"));
        assert_eq!(alpha.docs.len(), 2);
        assert_eq!(alpha.docs[0].0, "README.md");
        assert_eq!(alpha.docs[1].0, "docs/guide.md");

        let full = discover_plugins_recursive(root, DEFAULT_MAX_DISCOVERY_DEPTH);
        let full_ids: Vec<&str> = full.iter().map(|d| d.id.as_str()).collect();
        assert!(full_ids.contains(&"acme.beta"));
        assert!(full_ids.contains(&"acme.deep"));
    }

    #[tokio::test]
    async fn sqlite_marketplace_and_default_off_toggle_persistence() {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let catalog = CatalogStore::new(store);

        catalog
            .add_marketplace("community", "https://example.com/marketplace.json", Some("main"))
            .await
            .unwrap();
        let markets = catalog.list_marketplaces().await.unwrap();
        assert_eq!(markets.len(), 1);
        assert_eq!(markets[0].name, "community");
        assert_eq!(markets[0].pinned_ref.as_deref(), Some("main"));

        // Install with "default": "off" for safe inspection before enabling.
        catalog
            .record_install(
                InstalledPluginRecord {
                    plugin_id: "acme.theme".to_owned(),
                    source_kind: "local".to_owned(),
                    source_uri: "/tmp/acme-theme".to_owned(),
                    pinned_version: Some("1.0.0".to_owned()),
                    install_path: "/tmp/acme-theme".to_owned(),
                    enabled: false,
                    default_state: "off".to_owned(),
                    manifest_json: r#"{"id":"acme.theme","default":"off"}"#.to_owned(),
                    installed_at_ms: 0,
                    updated_at_ms: 0,
                },
                vec![("README.md".to_owned(), "# Acme Theme".to_owned())],
            )
            .await
            .unwrap();

        let installs = catalog.list_installs().await.unwrap();
        assert_eq!(installs.len(), 1);
        assert!(!installs[0].enabled);
        assert_eq!(installs[0].default_state, "off");

        let docs = catalog.get_docs("acme.theme").await.unwrap();
        assert_eq!(docs, vec![("README.md".to_owned(), "# Acme Theme".to_owned())]);

        assert!(catalog.set_enabled("acme.theme", true).await.unwrap());
        let updated = catalog.list_installs().await.unwrap();
        assert!(updated[0].enabled);

        catalog
            .set_project_override("proj-1", "acme.theme", false)
            .await
            .unwrap();
        assert_eq!(
            catalog.get_project_override("proj-1", "acme.theme").await.unwrap(),
            Some(false)
        );

        catalog
            .set_contract_choice("global", "theme.provider", "acme.theme")
            .await
            .unwrap();

        assert!(catalog.remove_install("acme.theme").await.unwrap());
        assert!(catalog.list_installs().await.unwrap().is_empty());
        assert!(catalog.remove_marketplace("community").await.unwrap());
        assert!(catalog.list_marketplaces().await.unwrap().is_empty());
    }
}
