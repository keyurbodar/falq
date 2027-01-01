//! Provider discovery, binary probing, model catalog, auth/install lifecycle & subscriptions.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use falq_types::ProviderInstanceId;
use strum::IntoEnumIterator;
use tokio::sync::broadcast;

use crate::drivers::create_driver;
use crate::error::HarnessError;
use crate::model_cache::{ModelCatalogSnapshot, ModelContext};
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

const CLI_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

fn run_command_with_timeout(bin: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let bytes = reader.join().ok()?;
                if status.success() {
                    return String::from_utf8(bytes).ok();
                }
                return None;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn default_model(
    driver: ProviderDriverKind,
    id: &str,
    name: &str,
    context_window: u32,
    supports_effort: bool,
    supports_fast_mode: bool,
    is_default: bool,
) -> ModelDescriptor {
    ModelDescriptor {
        id: id.to_owned(),
        name: name.to_owned(),
        driver,
        context_window,
        supports_thinking: true,
        supports_effort,
        supports_fast_mode,
        is_default,
        effort_levels: Vec::new(),
        default_effort: None,
    }
}

/// Parses context-window tokens like `"200K"`, `"1M"`, `"1.0M"`, `"272000"`.
fn parse_context_window(raw: &str) -> u32 {
    let s = raw.trim().to_ascii_uppercase();
    if let Some(num) = s.strip_suffix('M')
        && let Ok(val) = num.parse::<f64>()
    {
        return (val * 1_000_000.0) as u32;
    }
    if let Some(num) = s.strip_suffix('K')
        && let Ok(val) = num.parse::<f64>()
    {
        return (val * 1_000.0) as u32;
    }
    s.parse::<u32>().unwrap_or(200_000)
}

/// Reads live Codex models from `~/.codex/models_cache.json`.
fn discover_codex_models_from(path: &Path) -> Option<Vec<ModelDescriptor>> {
    let raw = std::fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let arr = val.get("models")?.as_array()?;
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for item in arr {
        let visibility = item.get("visibility").and_then(serde_json::Value::as_str);
        if visibility == Some("hide") {
            continue;
        }
        let Some(slug) = item
            .get("slug")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty())
        else {
            continue;
        };
        if !seen.insert(slug.to_owned()) {
            continue;
        }
        let display_name = item
            .get("display_name")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(slug);
        let context_window = item
            .get("context_window")
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(272_000);
        let effort_levels: Vec<String> = item
            .get("supported_reasoning_levels")
            .and_then(serde_json::Value::as_array)
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(|lvl| {
                        lvl.as_str()
                            .or_else(|| lvl.get("effort").and_then(serde_json::Value::as_str))
                            .filter(|s| !s.trim().is_empty())
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let default_effort = item
            .get("default_reasoning_level")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        let supports_fast_mode = item
            .get("additional_speed_tiers")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|tiers| {
                tiers
                    .iter()
                    .any(|t| t.as_str().is_some_and(|s| s == "fast"))
            });
        let supports_effort = !effort_levels.is_empty();
        models.push(ModelDescriptor {
            id: slug.to_owned(),
            name: display_name.to_owned(),
            driver: ProviderDriverKind::Codex,
            context_window,
            supports_thinking: true,
            supports_effort,
            supports_fast_mode,
            is_default: models.is_empty(),
            effort_levels,
            default_effort,
        });
    }
    if models.is_empty() {
        None
    } else {
        Some(models)
    }
}

/// Discovers Claude models by combining current defaults with `~/.claude/settings.json`
/// and the newest `~/.claude/cache/model-catalog/*.json` snapshot.
fn discover_claude_models_from(claude_dir: &Path) -> Vec<ModelDescriptor> {
    let mut models = default_models_for(ProviderDriverKind::ClaudeAgent);
    let mut index_by_id: BTreeMap<String, usize> = models
        .iter()
        .enumerate()
        .map(|(idx, m)| (m.id.clone(), idx))
        .collect();

    // Parse newest cache catalog with `catalog.config.models`.
    let catalog_dir = claude_dir.join("cache").join("model-catalog");
    if let Ok(read_dir) = std::fs::read_dir(&catalog_dir) {
        let mut best: Option<(i64, Vec<serde_json::Value>)> = None;
        for entry in read_dir.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let Some(arr) = val
                .pointer("/catalog/config/models")
                .and_then(serde_json::Value::as_array)
                .filter(|a| !a.is_empty())
            else {
                continue;
            };
            let fetched_at = val
                .get("fetchedAt")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0);
            if best.as_ref().is_none_or(|(ts, _)| fetched_at >= *ts) {
                best = Some((fetched_at, arr.clone()));
            }
        }
        if let Some((_, arr)) = best {
            for item in arr {
                let Some(id) = item
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                else {
                    continue;
                };
                let name = item
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(id);
                let effort_levels: Vec<String> = item
                    .pointer("/thinking/effort_options")
                    .and_then(serde_json::Value::as_array)
                    .map(|opts| {
                        opts.iter()
                            .filter_map(|o| {
                                o.get("id")
                                    .and_then(serde_json::Value::as_str)
                                    .filter(|s| !s.trim().is_empty())
                                    .map(str::to_owned)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let supports_effort = !effort_levels.is_empty();
                let supports_fast_mode = item
                    .pointer("/capabilities/fast_mode")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                if let Some(&idx) = index_by_id.get(id) {
                    let existing = &mut models[idx];
                    existing.name = name.to_owned();
                    existing.supports_effort = supports_effort;
                    if !effort_levels.is_empty() {
                        existing.effort_levels = effort_levels;
                    }
                    if supports_fast_mode {
                        existing.supports_fast_mode = true;
                    }
                } else {
                    let idx = models.len();
                    index_by_id.insert(id.to_owned(), idx);
                    models.push(ModelDescriptor {
                        id: id.to_owned(),
                        name: name.to_owned(),
                        driver: ProviderDriverKind::ClaudeAgent,
                        context_window: 200_000,
                        supports_thinking: supports_effort || item.get("thinking").is_some(),
                        supports_effort,
                        supports_fast_mode,
                        is_default: false,
                        effort_levels,
                        default_effort: None,
                    });
                }
            }
        }
    }

    // Check `~/.claude/settings.json` for explicit configured model(s).
    let settings_path = claude_dir.join("settings.json");
    if let Ok(raw) = std::fs::read_to_string(settings_path)
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
    {
        if let Some(model_id) = val
            .get("model")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty())
            && !index_by_id.contains_key(model_id)
        {
            index_by_id.insert(model_id.to_owned(), models.len());
            models.push(default_model(
                ProviderDriverKind::ClaudeAgent,
                model_id,
                model_id,
                200_000,
                true,
                false,
                false,
            ));
        }
        if let Some(arr) = val.get("models").and_then(serde_json::Value::as_array) {
            for m in arr.iter().filter_map(serde_json::Value::as_str) {
                if !m.trim().is_empty() && !index_by_id.contains_key(m) {
                    index_by_id.insert(m.to_owned(), models.len());
                    models.push(default_model(
                        ProviderDriverKind::ClaudeAgent,
                        m,
                        m,
                        200_000,
                        true,
                        false,
                        false,
                    ));
                }
            }
        }
    }

    models
}

/// Parses `opencode models` output lines (`provider/model`).
fn parse_opencode_models_output(output: &str) -> Vec<ModelDescriptor> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.contains('/') || trimmed.contains(' ') {
            continue;
        }
        if !seen.insert(trimmed.to_owned()) {
            continue;
        }
        let short_name = trimmed.split_once('/').map_or(trimmed, |(_, m)| m);
        models.push(ModelDescriptor {
            id: trimmed.to_owned(),
            name: short_name.to_owned(),
            driver: ProviderDriverKind::OpenCode,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: models.is_empty(),
            effort_levels: Vec::new(),
            default_effort: None,
        });
    }
    models
}

/// Parses `pi --list-models` tabular output.
fn parse_pi_models_output(output: &str) -> Vec<ModelDescriptor> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 2 {
            continue;
        }
        if cols[0].eq_ignore_ascii_case("provider") && cols[1].eq_ignore_ascii_case("model") {
            continue;
        }
        let id = format!("{}/{}", cols[0], cols[1]);
        if !seen.insert(id.clone()) {
            continue;
        }
        let context_window = cols.get(2).map_or(200_000, |c| parse_context_window(c));
        let supports_thinking = cols
            .get(4)
            .is_none_or(|t| t.eq_ignore_ascii_case("yes") || t.eq_ignore_ascii_case("true"));
        models.push(ModelDescriptor {
            id,
            name: cols[1].to_owned(),
            driver: ProviderDriverKind::Pi,
            context_window,
            supports_thinking,
            supports_effort: supports_thinking,
            supports_fast_mode: false,
            is_default: models.is_empty(),
            effort_levels: Vec::new(),
            default_effort: None,
        });
    }
    models
}

/// Discovers Muse models from `~/.config/muse/settings.json` when available.
fn discover_muse_models_from(settings_path: &Path) -> Vec<ModelDescriptor> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    if let Ok(raw) = std::fs::read_to_string(settings_path)
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
    {
        let efforts_map = val
            .get("model_reasoning_efforts")
            .and_then(serde_json::Value::as_object);
        if let Some(model_id) = val
            .get("model")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty())
            && seen.insert(model_id.to_owned())
        {
            let default_effort = efforts_map
                .and_then(|m| m.get(model_id))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            models.push(ModelDescriptor {
                id: model_id.to_owned(),
                name: model_id.to_owned(),
                driver: ProviderDriverKind::Muse,
                context_window: 200_000,
                supports_thinking: true,
                supports_effort: true,
                supports_fast_mode: false,
                is_default: true,
                effort_levels: vec![
                    "low".to_owned(),
                    "medium".to_owned(),
                    "high".to_owned(),
                    "xhigh".to_owned(),
                    "max".to_owned(),
                ],
                default_effort,
            });
        }
        if let Some(map) = efforts_map {
            for (model_id, effort_val) in map {
                if !model_id.trim().is_empty() && seen.insert(model_id.clone()) {
                    models.push(ModelDescriptor {
                        id: model_id.clone(),
                        name: model_id.clone(),
                        driver: ProviderDriverKind::Muse,
                        context_window: 200_000,
                        supports_thinking: true,
                        supports_effort: true,
                        supports_fast_mode: false,
                        is_default: models.is_empty(),
                        effort_levels: vec![
                            "low".to_owned(),
                            "medium".to_owned(),
                            "high".to_owned(),
                            "xhigh".to_owned(),
                            "max".to_owned(),
                        ],
                        default_effort: effort_val.as_str().map(str::to_owned),
                    });
                }
            }
        }
    }
    if models.is_empty() {
        default_models_for(ProviderDriverKind::Muse)
    } else {
        models
    }
}

fn discover_models_for(driver: ProviderDriverKind, bin_path: Option<&Path>) -> Vec<ModelDescriptor> {
    match driver {
        ProviderDriverKind::ClaudeAgent => home_dir()
            .map(|h| discover_claude_models_from(&h.join(".claude")))
            .unwrap_or_else(|| default_models_for(driver)),
        ProviderDriverKind::Codex => home_dir()
            .and_then(|h| discover_codex_models_from(&h.join(".codex").join("models_cache.json")))
            .unwrap_or_else(|| default_models_for(driver)),
        ProviderDriverKind::OpenCode => bin_path
            .and_then(|bin| run_command_with_timeout(bin, &["models"], CLI_PROBE_TIMEOUT))
            .map(|out| parse_opencode_models_output(&out))
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| default_models_for(driver)),
        ProviderDriverKind::Pi => bin_path
            .and_then(|bin| run_command_with_timeout(bin, &["--list-models"], CLI_PROBE_TIMEOUT))
            .map(|out| parse_pi_models_output(&out))
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| default_models_for(driver)),
        ProviderDriverKind::Muse => home_dir()
            .map(|h| discover_muse_models_from(&h.join(".config").join("muse").join("settings.json")))
            .unwrap_or_else(|| default_models_for(driver)),
        ProviderDriverKind::Copilot
        | ProviderDriverKind::Cursor
        | ProviderDriverKind::Acp
        | ProviderDriverKind::Fx => default_models_for(driver),
    }
}

/// Canonical default model catalog for each external harness driver.
#[must_use]
pub fn default_models_for(driver: ProviderDriverKind) -> Vec<ModelDescriptor> {
    match driver {
        ProviderDriverKind::ClaudeAgent => vec![
            default_model(driver, "claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000, true, true, true),
            default_model(driver, "claude-opus-4-6", "Claude Opus 4.6", 200_000, true, true, false),
            default_model(driver, "claude-opus-4-7", "Claude Opus 4.7", 200_000, true, false, false),
            default_model(
                driver,
                "claude-haiku-4-5-20251001",
                "Claude Haiku 4.5",
                200_000,
                false,
                false,
                false,
            ),
        ],
        ProviderDriverKind::Codex => vec![
            default_model(driver, "gpt-5-codex", "GPT-5 Codex", 272_000, true, true, true),
            default_model(driver, "gpt-5", "GPT-5", 272_000, true, true, false),
        ],
        ProviderDriverKind::Copilot => vec![default_model(
            driver,
            "copilot-auto",
            "Copilot Auto",
            128_000,
            true,
            false,
            true,
        )],
        ProviderDriverKind::OpenCode => vec![default_model(
            driver,
            "opencode-default",
            "OpenCode Default",
            200_000,
            true,
            false,
            true,
        )],
        ProviderDriverKind::Pi => vec![default_model(
            driver,
            "pi-default",
            "Pi Default",
            200_000,
            true,
            false,
            true,
        )],
        ProviderDriverKind::Cursor => vec![default_model(
            driver,
            "cursor-auto",
            "Cursor Auto",
            200_000,
            false,
            false,
            true,
        )],
        ProviderDriverKind::Acp => vec![default_model(
            driver,
            "acp-default",
            "ACP Agent Default",
            200_000,
            true,
            false,
            true,
        )],
        ProviderDriverKind::Muse => vec![default_model(
            driver,
            "muse-ember-1.1",
            "Muse Ember 1.1",
            200_000,
            true,
            false,
            true,
        )],
        ProviderDriverKind::Fx => vec![default_model(
            driver,
            "fx-default",
            "Fx Default",
            200_000,
            true,
            false,
            true,
        )],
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
    model_context: ModelContext,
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

        let model_context = ModelContext::new();
        for (id, entry) in &entries {
            model_context.seed(id.clone(), entry.models.clone());
        }

        Self {
            state: RwLock::new(RegistryState {
                entries,
                auth,
                installs,
                refreshed_at_ms: ts,
            }),
            model_context,
            auth_tx,
            install_tx,
            handoff_tx,
        }
    }

    /// Returns the SHA-256 single-flight [`ModelContext`] cache backing this registry.
    #[must_use]
    pub const fn model_context(&self) -> &ModelContext {
        &self.model_context
    }

    /// Returns the current SHA-256 model catalog snapshot.
    #[must_use]
    pub fn model_catalog_snapshot(&self) -> ModelCatalogSnapshot {
        self.model_context.current()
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

    /// `provider.refresh`: probes local `PATH` and live model catalogs for all registered drivers.
    pub fn refresh(&self) -> Result<ProviderCatalog, HarnessError> {
        let probed: Vec<(String, Option<PathBuf>, Vec<ModelDescriptor>)> =
            ProviderDriverKind::iter()
                .map(|driver| {
                    let id = driver.as_ref().to_owned();
                    let found = find_binary_on_path(driver.default_binary());
                    let models = discover_models_for(driver, found.as_deref());
                    (id, found, models)
                })
                .collect();

        let ts = now_ms();
        let mut guard = self
            .state
            .write()
            .map_err(|_| HarnessError::Unavailable {
                driver: "registry".to_owned(),
                message: "registry lock poisoned".to_owned(),
            })?;
        let mut probe_results: BTreeMap<String, Result<Vec<ModelDescriptor>, HarnessError>> =
            BTreeMap::new();
        for (id, found, models) in probed {
            if let Some(entry) = guard.entries.get_mut(&id) {
                if let Some(path) = found {
                    entry.installed = true;
                    entry.executable_path = Some(path.to_string_lossy().into_owned());
                    entry.compatibility_advisory =
                        Some(evaluate_compatibility(entry.driver, entry.version.as_deref()));
                } else {
                    entry.installed = false;
                    entry.executable_path = None;
                }
                if models.is_empty() && !entry.models.is_empty() {
                    probe_results.insert(
                        id.clone(),
                        Err(HarnessError::Unavailable {
                            driver: id,
                            message: "empty model probe result".to_owned(),
                        }),
                    );
                } else {
                    entry.models.clone_from(&models);
                    probe_results.insert(id, Ok(models));
                }
            }
        }
        self.model_context.apply_probe_results(probe_results);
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn claude_defaults_use_sonnet_4_6() {
        let models = default_models_for(ProviderDriverKind::ClaudeAgent);
        assert_eq!(models[0].id, "claude-sonnet-4-6");
        assert!(models[0].is_default);
        assert!(models.iter().any(|m| m.id == "claude-opus-4-6"));
        assert!(models.iter().any(|m| m.id == "claude-opus-4-7"));
        assert!(models.iter().any(|m| m.id == "claude-haiku-4-5-20251001"));
        assert!(!models.iter().any(|m| m.id == "claude-sonnet-4-5"));
    }

    #[test]
    fn codex_cache_parser_filters_hidden_and_keeps_efforts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models_cache.json");
        std::fs::write(
            &path,
            r#"{
                "models": [
                    {
                        "slug": "gpt-6.3-astra",
                        "display_name": "GPT-6.3-Astra",
                        "visibility": "list",
                        "context_window": 272000,
                        "default_reasoning_level": "low",
                        "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}, {"effort": "max"}],
                        "additional_speed_tiers": ["fast"]
                    },
                    {
                        "slug": "gpt-reserve",
                        "display_name": "GPT-Reserve",
                        "visibility": "hide"
                    }
                ]
            }"#,
        )
        .unwrap();
        let parsed = discover_codex_models_from(&path).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "gpt-6.3-astra");
        assert_eq!(parsed[0].name, "GPT-6.3-Astra");
        assert_eq!(parsed[0].default_effort.as_deref(), Some("low"));
        assert_eq!(parsed[0].effort_levels, vec!["low", "high", "max"]);
        assert!(parsed[0].supports_fast_mode);
        assert!(parsed[0].is_default);
    }

    #[test]
    fn opencode_and_pi_parsers_extract_models() {
        let oc = parse_opencode_models_output("opencode/big-pickle\nclaude-agent/claude-opus-4-7\nnot a model\n");
        assert_eq!(oc.len(), 2);
        assert_eq!(oc[0].id, "opencode/big-pickle");
        assert!(oc[0].is_default);
        assert_eq!(oc[1].id, "claude-agent/claude-opus-4-7");

        let pi = parse_pi_models_output(
            "provider         model                 context  max-out  thinking  images\n\
             anthropic        claude-opus-4-7       1M       128K     yes       yes\n\
             opencode         amazon-ergo-1.0       200K     64K      no        no\n",
        );
        assert_eq!(pi.len(), 2);
        assert_eq!(pi[0].id, "anthropic/claude-opus-4-7");
        assert_eq!(pi[0].context_window, 1_000_000);
        assert!(pi[0].supports_thinking);
        assert_eq!(pi[1].id, "opencode/amazon-ergo-1.0");
        assert_eq!(pi[1].context_window, 200_000);
        assert!(!pi[1].supports_thinking);
    }

    #[test]
    fn live_registry_refresh_discovers_host_models() {
        let reg = ProviderRegistry::new();
        let cat = reg.refresh().unwrap();
        let claude = cat
            .providers
            .iter()
            .find(|p| p.driver == ProviderDriverKind::ClaudeAgent)
            .unwrap();
        assert!(claude.models.iter().any(|m| m.id == "claude-sonnet-4-6"));
        assert!(!claude.models.iter().any(|m| m.id == "claude-sonnet-4-5"));
        for p in &cat.providers {
            println!(
                "DISCOVERED driver={} installed={} count={}",
                p.driver.as_ref(),
                p.installed,
                p.models.len()
            );
        }
    }
}
