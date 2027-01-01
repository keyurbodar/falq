//! Layer 2 Vertical Domain (`crates/falq-ext`):
//! Owner-Trusted Plugin & Theme Microkernel (`get-bb` `ServiceGraph` + Pi Roam UI + Pure Bun IPC).
//!
//! - Zero sibling Layer-2 crate imports (depends only on `falq-types`, `falq-store`, `falq-realtime`).
//! - Wait-free `ArcSwap<ServiceGraphSnapshot>` hot path + 1-instruction `u64` `HookBitmask` skip.
//! - Single shared lazy Bun subprocess over private `0700` Unix socket (`CreditWindow(64)` + `papaya`).
//! - Rust-owned fine-grained reactivity (`ReactiveTableManager` on `eyeball-im` -> `RowSplice`).
//! - Decentralized `marketplace.json` / `.falq/plugins.json` / `.bb/plugins.json` + nested packs + `"default": "off"`.
//! - Pure-Rust `f64` OKLCH / WCAG 2.1 Theme Engine (7.0:1 primary, >=4.5:1 AA).
//! - Isolated in-memory `PreviewProjectionManager` for live plugin/theme previews.

#![forbid(unsafe_code)]

pub mod bun_ipc;
pub mod catalog;
pub mod error;
pub mod graph;
pub mod manifest;
pub mod preview;
pub mod projection;
pub mod reactive_tables;
pub mod safe_mode;
pub mod schema;
pub mod seams;
pub mod signing;
pub mod theme;
pub mod theme_compiler;

use std::path::PathBuf;
use std::sync::Arc;

use falq_realtime::Hub;
use falq_store::Store;
use falq_types::DomainError;

pub use bun_ipc::{BunWorkerConfig, BunWorkerPool, DEFAULT_CREDIT_WINDOW};
pub use catalog::{
    CatalogStore, DiscoveredPluginDir, ExtWatcher, InstalledPluginRecord, MarketplaceRecord,
    discover_plugins_recursive,
};
pub use error::ExtError;
pub use graph::{
    MountHandle, ServiceChoice, ServiceConsumerDep, ServiceContractSpec, ServiceGraph,
    ServiceGraphSnapshot, ServiceGraphStage, ServiceProviderEntry,
};
pub use manifest::{
    AccessLevel, CollectionManifest, DeclarativeComponentKind, DeclarativePanelNode,
    DeclarativePanelSpec, EngineRequirements, HOOK_BEFORE_COMPACT, HOOK_BEFORE_DISPATCH,
    HOOK_BEFORE_TOOL, HOOK_ON_ARTIFACT, HOOK_ON_SESSION_START, HOOK_ON_TURN_SETTLED,
    HOOK_ON_TURN_WRITE, MarketplaceManifest, PluginDefaultState, PluginManifest, PluginOpDecl,
    SemanticStyleToken, ServiceConsumerSpec, ServiceProviderSpec, TargetPlane, hook_enabled,
    parse_manifest_auto,
};
pub use preview::{
    AgentAuthoringToolDescriptor, ConsentActor, PreviewLifecycleState, PreviewProjectionManager,
    PreviewSession, PreviewSessionSummary, agent_authoring_tools,
};
pub use projection::{ProjectedSurfaces, project_catalog};
pub use reactive_tables::{ReactiveRow, ReactiveTableManager};
pub use safe_mode::{CrashGuard, REQUIRED_UI_SLOTS, SafeModeState};
pub use schema::init_schema;
pub use seams::{DeclarativePresentation, EnvironmentProvider, ProviderBridge};
pub use signing::{
    SignedPluginBundle, compute_payload_sha256, sign_bundle_for_test, verify_bundle_signature,
};
pub use theme::{GeneratedTheme, WcagContrastReport, generate_theme};
pub use theme_compiler::{compile_tmtheme_plist, compile_vscode_theme_json5};

/// Unified facade for `crates/falq-ext` mounted on `falq-api::AppState`.
#[derive(Debug)]
pub struct ExtService {
    pub graph: Arc<ServiceGraph>,
    pub catalog: Arc<CatalogStore>,
    pub tables: Arc<ReactiveTableManager>,
    pub bun: Arc<BunWorkerPool>,
    pub crash_guard: Arc<CrashGuard>,
    pub safe_mode: Arc<SafeModeState>,
    pub previews: Arc<PreviewProjectionManager>,
    hub: Arc<Hub>,
}

impl ExtService {
    /// Initializes SQLite tables and constructs all `falq-ext` subsystems over a shared `Store` + `Hub`.
    pub async fn open(
        store: Arc<Store>,
        hub: Arc<Hub>,
        socket_path: PathBuf,
    ) -> Result<Arc<Self>, DomainError> {
        init_schema(&store).await?;
        let graph = Arc::new(ServiceGraph::new());
        let catalog = Arc::new(CatalogStore::new(Arc::clone(&store)));
        let tables = Arc::new(ReactiveTableManager::new(Arc::clone(&store), Arc::clone(&hub)));
        let bun = BunWorkerPool::new(BunWorkerConfig {
            socket_path,
            bun_binary: "bun".to_owned(),
            max_in_flight: DEFAULT_CREDIT_WINDOW,
        });
        let crash_guard = Arc::new(CrashGuard::new());
        let safe_mode = Arc::new(SafeModeState::new());
        let previews = Arc::new(PreviewProjectionManager::new());

        Ok(Arc::new(Self {
            graph,
            catalog,
            tables,
            bun,
            crash_guard,
            safe_mode,
            previews,
            hub,
        }))
    }

    /// Broadcasts `extensions_reloaded` on `ext:lifecycle` after a catalog or graph commit.
    pub fn broadcast_reloaded(&self, reason: &str) {
        let snap = self.graph.live_snapshot();
        let _ = self.hub.publish(
            "ext:lifecycle",
            "extensions_reloaded",
            &serde_json::json!({
                "generation": snap.generation,
                "hookMask": snap.hook_mask,
                "activePlugins": snap.active_plugins,
                "reason": reason,
            }),
        );
    }
}
