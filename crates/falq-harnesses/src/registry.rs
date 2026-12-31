//! Provider discovery, binary probing, model catalog, auth/install lifecycle & subscriptions.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use falq_types::ProviderInstanceId;
use strum::IntoEnumIterator;
use tokio::sync::broadcast;

use crate::drivers::create_driver;
use crate::error::HarnessError;
use crate::types::{
    ChatgptHandoffEvent, CompatibilityAdvisory, CompatibilityStatus, ModelDescriptor,
    ProviderAuthState, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog,
    ProviderCatalogEntry, ProviderDriverKind, ProviderInstallSnapshot, ProviderInstallState,
};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Searches `PATH` plus standard user binary directories (`~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`)
/// for an executable matching `binary_name`.
#[must_use]
pub fn find_binary_on_path(binary_name: &str) -> Option<PathBuf> {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(binary_name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home_path = PathBuf::from(home);
        for rel in [
            ".local/bin",
            ".bun/bin",
            ".cargo/bin",
            ".npm-global/bin",
            ".pi/agent/bin",
        ] {
            let candidate = home_path.join(rel).join(binary_name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    for sys_dir in ["/usr/local/bin", "/opt/homebrew/bin"] {
        let candidate = Path::new(sys_dir).join(binary_name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// Canonical default model catalog for each external harness driver.
#[must_use]
pub fn default_models_for(driver: ProviderDriverKind) -> Vec<ModelDescriptor> {
    match driver {
        ProviderDriverKind::ClaudeAgent => vec![
            ModelDescriptor {
                id: "claude-sonnet-4-5".to_owned(),
                name: "Claude Sonnet 4.5".to_owned(),
                driver,
                context_window: 200_000,
                supports_thinking: true,
                supports_effort: true,
                supports_fast_mode: true,
                is_default: true,
            },
            ModelDescriptor {
                id: "claude-opus-4-5".to_owned(),
                name: "Claude Opus 4.5".to_owned(),
                driver,
                context_window: 200_000,
                supports_thinking: true,
                supports_effort: true,
                supports_fast_mode: false,
                is_default: false,
            },
        ],
        ProviderDriverKind::Codex => vec![
            ModelDescriptor {
                id: "gpt-5-codex".to_owned(),
                name: "GPT-5 Codex".to_owned(),
                driver,
                context_window: 272_000,
                supports_thinking: true,
                supports_effort: true,
                supports_fast_mode: true,
                is_default: true,
            },
            ModelDescriptor {
                id: "gpt-5".to_owned(),
                name: "GPT-5".to_owned(),
                driver,
                context_window: 272_000,
                supports_thinking: true,
                supports_effort: true,
                supports_fast_mode: true,
                is_default: false,
            },
        ],
        ProviderDriverKind::Copilot => vec![ModelDescriptor {
            id: "copilot-auto".to_owned(),
            name: "Copilot Auto".to_owned(),
            driver,
            context_window: 128_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
        }],
        ProviderDriverKind::OpenCode => vec![ModelDescriptor {
            id: "opencode-default".to_owned(),
            name: "OpenCode Default".to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
        }],
        ProviderDriverKind::Pi => vec![ModelDescriptor {
            id: "pi-default".to_owned(),
            name: "Pi Default".to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
        }],
        ProviderDriverKind::Cursor => vec![ModelDescriptor {
            id: "cursor-auto".to_owned(),
            name: "Cursor Auto".to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: false,
            supports_fast_mode: false,
            is_default: true,
        }],
        ProviderDriverKind::Acp => vec![ModelDescriptor {
            id: "acp-default".to_owned(),
            name: "ACP Agent Default".to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
        }],
        ProviderDriverKind::Muse => vec![ModelDescriptor {
            id: "muse-default".to_owned(),
            name: "Muse Default".to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
        }],
        ProviderDriverKind::Fx => vec![ModelDescriptor {
            id: "fx-default".to_owned(),
            name: "Fx Default".to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
        }],
    }
}

/// Evaluates compatibility advisory for a discovered provider binary.
#[must_use]
pub fn evaluate_compatibility(
    driver: ProviderDriverKind,
    version: Option<&str>,
) -> CompatibilityAdvisory {
    let recommended_range = match driver {
        ProviderDriverKind::ClaudeAgent => ">=2.1.280",
        ProviderDriverKind::Codex => ">=0.156.0",
        ProviderDriverKind::Copilot => ">=1.0.0",
        ProviderDriverKind::OpenCode => ">=2.0.18",
        ProviderDriverKind::Pi => ">=0.84.3",
        ProviderDriverKind::Cursor => ">=2026.05.09",
        ProviderDriverKind::Acp => ">=1.5.1",
        ProviderDriverKind::Muse => ">=0.1.0",
        ProviderDriverKind::Fx => ">=0.1.0",
    };
    let status = if version.is_some() {
        CompatibilityStatus::Supported
    } else {
        CompatibilityStatus::Unknown
    };
    CompatibilityAdvisory {
        status,
        message: if version.is_none() {
            Some(format!(
                "Version unknown; recommended {recommended_range}."
            ))
        } else {
            None
        },
        recommended_version: None,
        recommended_range: Some(recommended_range.to_owned()),
    }
}

struct RegistryState {
    entries: BTreeMap<String, ProviderCatalogEntry>,
    auth: BTreeMap<String, ProviderAuthStatus>,
    installs: BTreeMap<String, ProviderInstallSnapshot>,
    refreshed_at_ms: i64,
}

/// In-memory provider registry backing discovery, model catalog, auth & install lifecycle RPCs.
pub struct ProviderRegistry {
    state: RwLock<RegistryState>,
    auth_tx: broadcast::Sender<ProviderAuthStatus>,
    install_tx: broadcast::Sender<ProviderInstallSnapshot>,
    handoff_tx: broadcast::Sender<ChatgptHandoffEvent>,
}

impl std::fmt::Debug for ProviderRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderRegistry").finish()
    }
}

impl Default for ProviderRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl ProviderRegistry {
    /// Creates a new registry pre-seeded with all 7 external harness drivers.
    #[must_use]
    pub fn new() -> Self {
        let (auth_tx, _) = broadcast::channel(64);
        let (install_tx, _) = broadcast::channel(64);
        let (handoff_tx, _) = broadcast::channel(64);
        let mut entries = BTreeMap::new();
        let mut auth = BTreeMap::new();
        let mut installs = BTreeMap::new();
        let ts = now_ms();

        for driver in ProviderDriverKind::iter() {
            let id_str = driver.as_ref().to_owned();
            let instance_id = ProviderInstanceId::new(id_str.clone());
            let drv = create_driver(driver);
            let capabilities = drv.capabilities();
            let models = default_models_for(driver);
            entries.insert(
                id_str.clone(),
                ProviderCatalogEntry {
                    instance_id: instance_id.clone(),
                    driver,
                    display_name: driver.display_name().to_owned(),
                    enabled: true,
                    installed: false,
                    executable_path: None,
                    version: None,
                    auth_state: ProviderAuthState::Unauthenticated,
                    capabilities,
                    compatibility_advisory: Some(evaluate_compatibility(driver, None)),
                    models,
                },
            );
            auth.insert(
                id_str.clone(),
                ProviderAuthStatus {
                    instance_id: instance_id.clone(),
                    driver,
                    state: ProviderAuthState::Unauthenticated,
                    account_label: None,
                    method: None,
                    pending_url: None,
                    detail: None,
                    updated_at_ms: ts,
                },
            );
            installs.insert(
                id_str,
                ProviderInstallSnapshot {
                    instance_id,
                    driver,
                    state: ProviderInstallState::NotInstalled,
                    progress_pct: 0,
                    version: None,
                    message: None,
                    updated_at_ms: ts,
                },
            );
        }

        Self {
            state: RwLock::new(RegistryState {
                entries,
                auth,
                installs,
                refreshed_at_ms: ts,
            }),
            auth_tx,
            install_tx,
            handoff_tx,
        }
    }

    /// Wraps this registry in an `Arc`.
    #[must_use]
    pub fn shared() -> Arc<Self> {
        Arc::new(Self::new())
    }

    /// `provider.getCatalog`: returns the current provider catalog snapshot.
    pub fn get_catalog(&self) -> Result<ProviderCatalog, HarnessError> {
        let guard = self
            .state
            .read()
            .map_err(|_| HarnessError::Unavailable {
                driver: "registry".to_owned(),
                message: "registry lock poisoned".to_owned(),
            })?;
        Ok(ProviderCatalog {
            providers: guard.entries.values().cloned().collect(),
            refreshed_at_ms: guard.refreshed_at_ms,
        })
    }

    /// `provider.refresh`: probes local `PATH` for all registered external harness binaries.
    pub fn refresh(&self) -> Result<ProviderCatalog, HarnessError> {
        let ts = now_ms();
        let mut guard = self
            .state
            .write()
            .map_err(|_| HarnessError::Unavailable {
                driver: "registry".to_owned(),
                message: "registry lock poisoned".to_owned(),
            })?;
        for entry in guard.entries.values_mut() {
            let bin = entry.driver.default_binary();
            if let Some(found) = find_binary_on_path(bin) {
                entry.installed = true;
                entry.executable_path = Some(found.to_string_lossy().into_owned());
                entry.compatibility_advisory =
                    Some(evaluate_compatibility(entry.driver, entry.version.as_deref()));
            } else {
                entry.installed = false;
                entry.executable_path = None;
            }
        }
        guard.refreshed_at_ms = ts;
        Ok(ProviderCatalog {
            providers: guard.entries.values().cloned().collect(),
            refreshed_at_ms: ts,
        })
    }

    /// `provider.getCapabilities`: returns capability flags for a provider instance.
    pub fn get_capabilities(
        &self,
        instance_id: &str,
    ) -> Result<ProviderCapabilities, HarnessError> {
        let guard = self
            .state
            .read()
            .map_err(|_| HarnessError::Unavailable {
                driver: "registry".to_owned(),
                message: "registry lock poisoned".to_owned(),
            })?;
        guard
            .entries
            .get(instance_id)
            .map(|e| e.capabilities.clone())
            .ok_or_else(|| HarnessError::ProviderNotFound {
                instance_id: instance_id.to_owned(),
            })
    }

    /// `provider.listModels`: returns models for one provider instance or all providers.
    pub fn list_models(
        &self,
        instance_id: Option<&str>,
    ) -> Result<Vec<ModelDescriptor>, HarnessError> {
        let guard = self
            .state
            .read()
            .map_err(|_| HarnessError::Unavailable {
                driver: "registry".to_owned(),
                message: "registry lock poisoned".to_owned(),
            })?;
        if let Some(id) = instance_id {
            return guard
                .entries
                .get(id)
                .map(|e| e.models.clone())
                .ok_or_else(|| HarnessError::ProviderNotFound {
                    instance_id: id.to_owned(),
                });
        }
        Ok(guard
            .entries
            .values()
            .flat_map(|e| e.models.iter().cloned())
            .collect())
    }

    /// `provider.authStatus`: returns current auth status for a provider instance.
    pub fn auth_status(&self, instance_id: &str) -> Result<ProviderAuthStatus, HarnessError> {
        let guard = self
            .state
            .read()
            .map_err(|_| HarnessError::Unavailable {
                driver: "registry".to_owned(),
                message: "registry lock poisoned".to_owned(),
            })?;
        guard
            .auth
            .get(instance_id)
            .cloned()
            .ok_or_else(|| HarnessError::ProviderNotFound {
                instance_id: instance_id.to_owned(),
            })
    }

    /// `provider.auth.start`: transitions a provider into `Pending` auth flow and broadcasts.
    pub fn auth_start(
        &self,
        instance_id: &str,
        method: Option<String>,
        pending_url: Option<String>,
    ) -> Result<ProviderAuthStatus, HarnessError> {
        self.update_auth(instance_id, |status| {
            status.state = ProviderAuthState::Pending;
            status.method = method;
            status.pending_url = pending_url;
            status.detail = Some("awaiting user authorization".to_owned());
        })
    }

    /// `provider.auth.complete`: completes an auth flow and marks the provider `Authenticated`.
    pub fn auth_complete(
        &self,
        instance_id: &str,
        account_label: Option<String>,
    ) -> Result<ProviderAuthStatus, HarnessError> {
        self.update_auth(instance_id, |status| {
            status.state = ProviderAuthState::Authenticated;
            status.account_label = account_label;
            status.pending_url = None;
            status.detail = None;
        })
    }

    /// `provider.auth.respond`: records an interactive auth response (e.g. device/OTP code).
    pub fn auth_respond(
        &self,
        instance_id: &str,
        detail: Option<String>,
    ) -> Result<ProviderAuthStatus, HarnessError> {
        self.update_auth(instance_id, |status| {
            status.detail = detail.or_else(|| Some("response submitted".to_owned()));
        })
    }

    /// `provider.auth.cancel`: cancels an in-flight auth flow.
    pub fn auth_cancel(&self, instance_id: &str) -> Result<ProviderAuthStatus, HarnessError> {
        self.update_auth(instance_id, |status| {
            status.state = ProviderAuthState::Unauthenticated;
            status.pending_url = None;
            status.detail = Some("auth cancelled".to_owned());
        })
    }

    /// `provider.auth.removeMethod`: clears the stored auth method for a provider.
    pub fn auth_remove_method(
        &self,
        instance_id: &str,
        method: &str,
    ) -> Result<ProviderAuthStatus, HarnessError> {
        self.update_auth(instance_id, |status| {
            if status.method.as_deref() == Some(method) {
                status.method = None;
                status.state = ProviderAuthState::Unauthenticated;
            }
            status.detail = Some(format!("removed auth method {method}"));
        })
    }

    /// `provider.auth.logout`: logs out of a provider and resets its state.
    pub fn auth_logout(&self, instance_id: &str) -> Result<ProviderAuthStatus, HarnessError> {
        self.update_auth(instance_id, |status| {
            status.state = ProviderAuthState::Unauthenticated;
            status.account_label = None;
            status.method = None;
            status.pending_url = None;
            status.detail = None;
        })
    }

    /// `provider.auth.subscribe`: subscribes to live auth status updates.
    #[must_use]
    pub fn auth_subscribe(&self) -> broadcast::Receiver<ProviderAuthStatus> {
        self.auth_tx.subscribe()
    }

    /// `provider.install.start`: begins managed installation and broadcasts progress.
    pub fn install_start(
        &self,
        instance_id: &str,
        version: Option<String>,
    ) -> Result<ProviderInstallSnapshot, HarnessError> {
        self.update_install(instance_id, |snap| {
            snap.state = ProviderInstallState::Installing;
            snap.progress_pct = 10;
            snap.version = version;
            snap.message = Some("installation started".to_owned());
        })
    }

    /// `provider.install.cancel`: cancels an in-flight installation.
    pub fn install_cancel(
        &self,
        instance_id: &str,
    ) -> Result<ProviderInstallSnapshot, HarnessError> {
        self.update_install(instance_id, |snap| {
            snap.state = ProviderInstallState::Cancelled;
            snap.progress_pct = 0;
            snap.message = Some("installation cancelled".to_owned());
        })
    }

    /// `provider.install.remove`: removes a managed installation.
    pub fn install_remove(
        &self,
        instance_id: &str,
    ) -> Result<ProviderInstallSnapshot, HarnessError> {
        self.update_install(instance_id, |snap| {
            snap.state = ProviderInstallState::NotInstalled;
            snap.progress_pct = 0;
            snap.version = None;
            snap.message = Some("installation removed".to_owned());
        })
    }

    /// `provider.install.subscribe`: subscribes to live install progress snapshots.
    #[must_use]
    pub fn install_subscribe(&self) -> broadcast::Receiver<ProviderInstallSnapshot> {
        self.install_tx.subscribe()
    }

    /// `provider.chatgpt.handoff.subscribe`: subscribes to ChatGPT profile handoff events.
    #[must_use]
    pub fn chatgpt_handoff_subscribe(&self) -> broadcast::Receiver<ChatgptHandoffEvent> {
        self.handoff_tx.subscribe()
    }

    /// Emits a ChatGPT profile handoff event (used by reconnect/import profile RPCs).
    pub fn emit_chatgpt_handoff(
        &self,
        instance_id: &str,
        status: impl Into<String>,
        profile_id: Option<String>,
        message: Option<String>,
    ) -> ChatgptHandoffEvent {
        let ev = ChatgptHandoffEvent {
            instance_id: ProviderInstanceId::new(instance_id),
            status: status.into(),
            profile_id,
            message,
            updated_at_ms: now_ms(),
        };
        let _ = self.handoff_tx.send(ev.clone());
        ev
    }

    fn update_auth<F>(&self, instance_id: &str, f: F) -> Result<ProviderAuthStatus, HarnessError>
    where
        F: FnOnce(&mut ProviderAuthStatus),
    {
        let ts = now_ms();
        let snapshot = {
            let mut guard = self
                .state
                .write()
                .map_err(|_| HarnessError::Unavailable {
                    driver: "registry".to_owned(),
                    message: "registry lock poisoned".to_owned(),
                })?;
            let status = guard
                .auth
                .get_mut(instance_id)
                .ok_or_else(|| HarnessError::ProviderNotFound {
                    instance_id: instance_id.to_owned(),
                })?;
            f(status);
            status.updated_at_ms = ts;
            let snap = status.clone();
            if let Some(entry) = guard.entries.get_mut(instance_id) {
                entry.auth_state = snap.state;
            }
            snap
        };
        let _ = self.auth_tx.send(snapshot.clone());
        Ok(snapshot)
    }

    fn update_install<F>(
        &self,
        instance_id: &str,
        f: F,
    ) -> Result<ProviderInstallSnapshot, HarnessError>
    where
        F: FnOnce(&mut ProviderInstallSnapshot),
    {
        let ts = now_ms();
        let snapshot = {
            let mut guard = self
                .state
                .write()
                .map_err(|_| HarnessError::Unavailable {
                    driver: "registry".to_owned(),
                    message: "registry lock poisoned".to_owned(),
                })?;
            let snap = guard
                .installs
                .get_mut(instance_id)
                .ok_or_else(|| HarnessError::ProviderNotFound {
                    instance_id: instance_id.to_owned(),
                })?;
            f(snap);
            snap.updated_at_ms = ts;
            let out = snap.clone();
            if let Some(entry) = guard.entries.get_mut(instance_id) {
                entry.installed = matches!(out.state, ProviderInstallState::Installed);
                entry.version.clone_from(&out.version);
            }
            out
        };
        let _ = self.install_tx.send(snapshot.clone());
        Ok(snapshot)
    }
}
