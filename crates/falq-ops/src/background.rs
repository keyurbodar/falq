//! T3 Code `background/` (`BackgroundPolicy`, `HostPowerMonitor`, `KeepAwake`),
//! `os-jank.ts` (Tokio runtime lag monitor), `diagnostics/`, `triage/`, and `environmentTheme.ts`.

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::telemetry::PressureLevel;

/// Power source reported by OS power monitor (`HostPowerMonitor.ts`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum HostPowerSource {
    Ac,
    Battery,
    Unknown,
}

/// User-selected background activity profile (`settings.backgroundActivityProfile`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum BackgroundActivityProfile {
    Performance,
    #[default]
    Balanced,
    Eco,
}

impl BackgroundActivityProfile {
    #[must_use]
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "performance" => Self::Performance,
            "eco" | "low" => Self::Eco,
            _ => Self::Balanced,
        }
    }
}

/// Computed background execution policy decision (`BackgroundPolicy.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundPolicyDecision {
    pub profile: BackgroundActivityProfile,
    pub power_source: HostPowerSource,
    pub pressure: PressureLevel,
    pub allow_background_sweeps: bool,
    pub allow_pr_polling: bool,
    pub poll_interval_ms: u64,
    pub max_concurrent_background_jobs: usize,
}

/// Evaluates T3's background activity policy from profile + power + host pressure.
#[must_use]
pub fn evaluate_background_policy(
    profile: BackgroundActivityProfile,
    power_source: HostPowerSource,
    pressure: PressureLevel,
) -> BackgroundPolicyDecision {
    if matches!(pressure, PressureLevel::Critical) {
        return BackgroundPolicyDecision {
            profile,
            power_source,
            pressure,
            allow_background_sweeps: false,
            allow_pr_polling: false,
            poll_interval_ms: 120_000,
            max_concurrent_background_jobs: 0,
        };
    }
    let on_battery = matches!(power_source, HostPowerSource::Battery);
    match (profile, on_battery, pressure) {
        (BackgroundActivityProfile::Eco, _, _)
        | (_, true, PressureLevel::High) => BackgroundPolicyDecision {
            profile,
            power_source,
            pressure,
            allow_background_sweeps: false,
            allow_pr_polling: true,
            poll_interval_ms: 60_000,
            max_concurrent_background_jobs: 1,
        },
        (BackgroundActivityProfile::Performance, false, PressureLevel::Normal) => {
            BackgroundPolicyDecision {
                profile,
                power_source,
                pressure,
                allow_background_sweeps: true,
                allow_pr_polling: true,
                poll_interval_ms: 10_000,
                max_concurrent_background_jobs: 6,
            }
        }
        _ => BackgroundPolicyDecision {
            profile,
            power_source,
            pressure,
            allow_background_sweeps: !matches!(pressure, PressureLevel::High),
            allow_pr_polling: true,
            poll_interval_ms: if on_battery { 45_000 } else { 20_000 },
            max_concurrent_background_jobs: if on_battery { 2 } else { 4 },
        },
    }
}

/// Reads Linux `/sys/class/power_supply/*/online` to detect AC vs Battery power.
#[must_use]
pub fn detect_host_power_source() -> HostPowerSource {
    let Ok(entries) = std::fs::read_dir("/sys/class/power_supply") else {
        return HostPowerSource::Unknown;
    };
    let mut saw_supply = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let kind = std::fs::read_to_string(path.join("type"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if kind == "mains" {
            saw_supply = true;
            let online = std::fs::read_to_string(path.join("online")).unwrap_or_default();
            if online.trim() == "1" {
                return HostPowerSource::Ac;
            }
        } else if kind == "battery" {
            saw_supply = true;
        }
    }
    if saw_supply {
        HostPowerSource::Battery
    } else {
        HostPowerSource::Unknown
    }
}

/// Reference-counted OS keep-awake tracker (`KeepAwake.ts` parity).
#[derive(Debug, Default)]
pub struct KeepAwakeCoordinator {
    active_leases: AtomicUsize,
}

impl KeepAwakeCoordinator {
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Acquires a keep-awake lease while an agent turn or workflow is active.
    pub fn acquire(self: &Arc<Self>) -> KeepAwakeLease {
        self.active_leases.fetch_add(1, Ordering::SeqCst);
        KeepAwakeLease {
            coord: Arc::clone(self),
        }
    }

    /// Returns `true` when at least one active turn/workflow holds a keep-awake lease.
    #[must_use]
    pub fn is_awake_held(&self) -> bool {
        self.active_leases.load(Ordering::SeqCst) > 0
    }
}

/// RAII guard releasing a keep-awake lease on drop.
#[derive(Debug)]
pub struct KeepAwakeLease {
    coord: Arc<KeepAwakeCoordinator>,
}

impl Drop for KeepAwakeLease {
    fn drop(&mut self) {
        self.coord.active_leases.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Tokio runtime jank / event-loop lag monitor (`os-jank.ts` parity).
#[derive(Debug, Default)]
pub struct RuntimeJankMonitor {
    jank_events: AtomicU64,
    max_lag_ms: AtomicU64,
}

impl RuntimeJankMonitor {
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Records a single tick delay sample (`lag_ms >= 100` increments `jank_events`).
    pub fn record_lag_ms(&self, lag_ms: u64) {
        if lag_ms >= 100 {
            self.jank_events.fetch_add(1, Ordering::Relaxed);
        }
        self.max_lag_ms.fetch_max(lag_ms, Ordering::Relaxed);
    }

    /// Measures one Tokio sleep tick to verify runtime scheduling responsiveness.
    pub async fn probe_once(&self) -> u64 {
        let expected = Duration::from_millis(10);
        let start = Instant::now();
        tokio::time::sleep(expected).await;
        let lag = start.elapsed().saturating_sub(expected).as_millis() as u64;
        self.record_lag_ms(lag);
        lag
    }

    /// Returns a diagnostics snapshot (`server.getTraceDiagnostics`).
    #[must_use]
    pub fn snapshot(&self) -> TraceDiagnosticsSnapshot {
        TraceDiagnosticsSnapshot {
            jank_events: self.jank_events.load(Ordering::Relaxed),
            max_lag_ms: self.max_lag_ms.load(Ordering::Relaxed),
            otlp_configured: std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT").is_ok(),
        }
    }
}

/// Runtime trace & jank diagnostics payload (`server.getTraceDiagnostics`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TraceDiagnosticsSnapshot {
    pub jank_events: u64,
    pub max_lag_ms: u64,
    pub otlp_configured: bool,
}

/// Detects the OS/environment theme preference (`environmentTheme.ts` parity).
#[must_use]
pub fn detect_environment_theme() -> &'static str {
    if let Ok(val) = std::env::var("FALQ_THEME") {
        if val.eq_ignore_ascii_case("light") {
            return "light";
        }
        if val.eq_ignore_ascii_case("dark") {
            return "dark";
        }
    }
    "dark"
}
