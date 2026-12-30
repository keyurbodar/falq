//! Host pressure & OS telemetry (`sysinfo` + Linux `/proc/pressure/{cpu,memory,io}` PSI),
//! pressure level classification (`normal` | `elevated` | `high` | `critical`),
//! persisted into `Store::cache` and published to `falq-realtime::Hub`.

use std::sync::{Arc, Mutex};

use falq_realtime::Hub;
use falq_store::{HostTelemetrySample, Store};
use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use sysinfo::{Disks, System};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::now_ms;

/// Realtime hub channel for host resource telemetry updates.
pub const RESOURCE_TELEMETRY_CHANNEL: &str = "resource:telemetry";

/// Host resource pressure classification matching T3 Code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum PressureLevel {
    Normal,
    Elevated,
    High,
    Critical,
}

impl PressureLevel {
    /// Lowercase wire string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Elevated => "elevated",
            Self::High => "high",
            Self::Critical => "critical",
        }
    }
}

/// Parsed Linux Pressure Stall Information (`some`/`full` `avg10`, `avg60`, `avg300`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PsiMetric {
    pub some_avg10: f64,
    pub some_avg60: f64,
    pub some_avg300: f64,
    pub full_avg10: f64,
    pub full_avg60: f64,
    pub full_avg300: f64,
}

/// Snapshot of Linux `/proc/pressure/{cpu,memory,io}`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LinuxPsiSnapshot {
    pub cpu: PsiMetric,
    pub memory: PsiMetric,
    pub io: PsiMetric,
}

/// Parses a single `/proc/pressure/*` file body (safe on any OS/mock input).
#[must_use]
pub fn parse_psi_content(content: &str) -> PsiMetric {
    let mut out = PsiMetric::default();
    for line in content.lines() {
        let mut parts = line.split_whitespace();
        let Some(kind) = parts.next() else {
            continue;
        };
        let is_some = match kind {
            "some" => true,
            "full" => false,
            _ => continue,
        };
        for kv in parts {
            let Some((k, v)) = kv.split_once('=') else {
                continue;
            };
            let Ok(num) = v.parse::<f64>() else {
                continue;
            };
            match (is_some, k) {
                (true, "avg10") => out.some_avg10 = num,
                (true, "avg60") => out.some_avg60 = num,
                (true, "avg300") => out.some_avg300 = num,
                (false, "avg10") => out.full_avg10 = num,
                (false, "avg60") => out.full_avg60 = num,
                (false, "avg300") => out.full_avg300 = num,
                _ => {}
            }
        }
    }
    out
}

/// Reads Linux `/proc/pressure/{cpu,memory,io}` when available.
#[must_use]
pub fn read_linux_psi() -> LinuxPsiSnapshot {
    let read_one = |path: &str| {
        std::fs::read_to_string(path)
            .map(|s| parse_psi_content(&s))
            .unwrap_or_default()
    };
    LinuxPsiSnapshot {
        cpu: read_one("/proc/pressure/cpu"),
        memory: read_one("/proc/pressure/memory"),
        io: read_one("/proc/pressure/io"),
    }
}

/// Classifies host resource pressure from CPU%, memory utilization%, and PSI stall averages.
#[must_use]
pub fn classify_pressure(cpu_percent: f64, mem_used_ratio: f64, psi: &LinuxPsiSnapshot) -> PressureLevel {
    let max_psi = psi
        .cpu
        .some_avg10
        .max(psi.memory.some_avg10)
        .max(psi.io.some_avg10);
    if cpu_percent >= 92.0 || mem_used_ratio >= 0.92 || max_psi >= 40.0 || psi.memory.full_avg10 >= 10.0 {
        PressureLevel::Critical
    } else if cpu_percent >= 75.0 || mem_used_ratio >= 0.82 || max_psi >= 20.0 {
        PressureLevel::High
    } else if cpu_percent >= 55.0 || mem_used_ratio >= 0.70 || max_psi >= 5.0 {
        PressureLevel::Elevated
    } else {
        PressureLevel::Normal
    }
}

/// Wire snapshot returned by `server.getHostResources` and published on `resource:telemetry`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HostResourcesSnapshot {
    pub sample_ts_ms: i64,
    pub cpu_percent: f64,
    pub memory_total_bytes: u64,
    pub memory_used_bytes: u64,
    pub rss_bytes: u64,
    pub disk_free_bytes: u64,
    pub psi: LinuxPsiSnapshot,
    pub pressure_level: PressureLevel,
}

/// Wire representation of a SQL `GROUP BY` telemetry bucket.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryBucketDto {
    pub bucket_start_ms: i64,
    pub sample_count: i64,
    pub avg_cpu_percent: f64,
    pub max_cpu_percent: f64,
    pub avg_rss_bytes: i64,
    pub max_rss_bytes: i64,
    pub min_disk_free_bytes: i64,
}

/// Storage statistics DTO matching `server.getDatabaseStorage`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseStorageDto {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
    pub db_bytes: u64,
    pub wal_bytes: u64,
    pub reclaimable_bytes: u64,
    pub compaction_recommended: bool,
}

/// Client error report payload (`server.reportClientError`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientErrorReport {
    pub message: String,
    #[serde(default)]
    pub stack: Option<String>,
    #[serde(default)]
    pub context: Option<serde_json::Value>,
}

/// Host telemetry collector backed by `sysinfo`, Linux PSI, `Store::cache`, and `falq-realtime::Hub`.
pub struct TelemetryService {
    store: Arc<Store>,
    hub: Arc<Hub>,
    system: Mutex<System>,
}

impl std::fmt::Debug for TelemetryService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TelemetryService").finish()
    }
}

impl TelemetryService {
    /// Creates a new [`TelemetryService`].
    #[must_use]
    pub fn new(store: Arc<Store>, hub: Arc<Hub>) -> Self {
        let mut sys = System::new();
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        Self {
            store,
            hub,
            system: Mutex::new(sys),
        }
    }

    /// Samples host CPU/RSS/disk/PSI, records into `Store::cache`, and publishes to `Hub`.
    pub fn sample_and_record(&self) -> Result<HostResourcesSnapshot, DomainError> {
        let (cpu_percent, memory_total_bytes, memory_used_bytes) = {
            let mut sys = self
                .system
                .lock()
                .map_err(|_| DomainError::Internal("sysinfo mutex poisoned".to_owned()))?;
            sys.refresh_cpu_usage();
            sys.refresh_memory();
            (
                sys.global_cpu_usage() as f64,
                sys.total_memory(),
                sys.used_memory(),
            )
        };

        let disks = Disks::new_with_refreshed_list();
        let disk_free_bytes = disks
            .list()
            .iter()
            .map(|d| d.available_space())
            .max()
            .unwrap_or(0);

        let psi = read_linux_psi();
        let mem_ratio = if memory_total_bytes > 0 {
            memory_used_bytes as f64 / memory_total_bytes as f64
        } else {
            0.0
        };
        let pressure_level = classify_pressure(cpu_percent, mem_ratio, &psi);
        let sample_ts_ms = now_ms();
        let rss_bytes = read_process_rss_bytes().unwrap_or(0);

        let sample = HostTelemetrySample {
            sample_ts_ms,
            cpu_percent,
            rss_bytes: rss_bytes as i64,
            heap_bytes: 0,
            disk_free_bytes: disk_free_bytes as i64,
            pressure_level: pressure_level.as_str().to_owned(),
        };
        self.store
            .cache
            .record_host_telemetry(&sample)
            .map_err(|e| DomainError::Internal(format!("record host telemetry: {e}")))?;

        let snap = HostResourcesSnapshot {
            sample_ts_ms,
            cpu_percent,
            memory_total_bytes,
            memory_used_bytes,
            rss_bytes,
            disk_free_bytes,
            psi,
            pressure_level,
        };
        let _ = self
            .hub
            .publish(RESOURCE_TELEMETRY_CHANNEL, "hostResources", &snap);
        Ok(snap)
    }

    /// Queries SQL `GROUP BY` telemetry buckets from `Store::cache`.
    pub fn query_buckets(
        &self,
        since_ms: i64,
        until_ms: i64,
        bucket_ms: i64,
    ) -> Result<Vec<TelemetryBucketDto>, DomainError> {
        let rows = self
            .store
            .cache
            .query_host_telemetry_buckets(since_ms, until_ms, bucket_ms)
            .map_err(|e| DomainError::Internal(format!("query telemetry buckets: {e}")))?;
        Ok(rows
            .into_iter()
            .map(|b| TelemetryBucketDto {
                bucket_start_ms: b.bucket_start_ms,
                sample_count: b.sample_count,
                avg_cpu_percent: b.avg_cpu_percent,
                max_cpu_percent: b.max_cpu_percent,
                avg_rss_bytes: b.avg_rss_bytes,
                max_rss_bytes: b.max_rss_bytes,
                min_disk_free_bytes: b.min_disk_free_bytes,
            })
            .collect())
    }

    /// Persists a client error report in `ops_client_errors`.
    pub async fn report_client_error(&self, report: ClientErrorReport) -> Result<String, DomainError> {
        let id = format!("err_{}", Uuid::new_v4().simple());
        let id_ret = id.clone();
        let ts = now_ms();
        let ctx_json = report
            .context
            .map(|v| serde_json::to_string(&v).unwrap_or_default());
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_client_errors (id, message, stack, context_json, recorded_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![id, report.message, report.stack, ctx_json, ts],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("persist client error: {e}")))?;
        Ok(id_ret)
    }

    /// Returns live `falq.db` storage statistics (`server.getDatabaseStorage`).
    pub async fn database_storage(&self) -> Result<DatabaseStorageDto, DomainError> {
        let s = self
            .store
            .database_storage_stats()
            .await
            .map_err(|e| DomainError::Internal(format!("database storage stats: {e}")))?;
        Ok(DatabaseStorageDto {
            page_size: s.page_size,
            page_count: s.page_count,
            freelist_count: s.freelist_count,
            db_bytes: s.db_bytes,
            wal_bytes: s.wal_bytes,
            reclaimable_bytes: s.reclaimable_bytes,
            compaction_recommended: s.compaction_recommended,
        })
    }

    /// Runs budgeted incremental SQLite vacuum (`server.reclaimDatabaseSpace`).
    pub async fn reclaim_database_space(&self, budget_ms: u64) -> Result<u32, DomainError> {
        self.store
            .reclaim_incremental_budgeted(budget_ms)
            .await
            .map_err(|e| DomainError::Internal(format!("reclaim database space: {e}")))
    }
}

fn read_process_rss_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
            return Some(kb.saturating_mul(1024));
        }
    }
    None
}
