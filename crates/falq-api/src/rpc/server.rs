//! Server, provider, ACP registry, auth access, lifecycle, and telemetry RPC handlers.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Instant;

use falq_harnesses::{
    CallerModeCeiling, HarnessError, McpTransport, ProviderCatalog, ProviderCatalogEntry,
    discover_skills, discover_slash_commands, find_binary_on_path,
    search_acp_registry,
};
use falq_ops::keybindings::{ResolvedKeybindingRule, WhenAst};
use falq_types::{DomainError, RpcMethod, StreamTopic};
use falq_wire::now_iso_utc;
use jiff::civil::Date;
use jiff::Timestamp;
use serde_json::{Map, Value, json};

use crate::AppState;

const USAGE_CONTRACT_VERSION: u32 = 6;
const ACP_REGISTRY_MAX_AGENTS: usize = 512;
const ACP_DESCRIPTION_MAX_CHARS: usize = 1_024;
const VALID_RUNTIME_MODES: [&str; 4] = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
];

fn non_empty_trimmed(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn local_hostname() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .and_then(|s| non_empty_trimmed(&s))
        .unwrap_or_else(|| "falq-host".to_owned())
}

fn parse_usage_day(raw: &str) -> Option<Date> {
    let trimmed = raw.trim();
    if trimmed.len() != 10 {
        return None;
    }
    trimmed.parse::<Date>().ok()
}

fn day_start_ms_utc(date: Date) -> i64 {
    let Ok(dt) = date.at(0, 0, 0, 0).to_zoned(jiff::tz::TimeZone::UTC) else {
        return 0;
    };
    dt.timestamp().as_millisecond()
}

fn day_end_ms_utc(date: Date) -> i64 {
    let Ok(dt) = date
        .at(23, 59, 59, 999_000_000)
        .to_zoned(jiff::tz::TimeZone::UTC)
    else {
        return i64::MAX;
    };
    dt.timestamp().as_millisecond()
}

fn ms_to_usage_date_utc(ms: i64) -> Date {
    Timestamp::from_millisecond(ms)
        .unwrap_or_else(|_| Timestamp::now())
        .to_zoned(jiff::tz::TimeZone::UTC)
        .date()
}

fn format_usage_day(date: Date) -> String {
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}

fn iso_from_ms_or_raw(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.parse::<Timestamp>().is_ok() {
        return Some(trimmed.to_owned());
    }
    let ms = trimmed.parse::<i64>().ok()?;
    Timestamp::from_millisecond(ms)
        .ok()
        .map(|ts| ts.to_string())
}

fn normalize_telemetry_tier(raw: &str) -> &'static str {
    match raw.trim() {
        "off" => "off",
        "minimal" => "minimal",
        "full" => "full",
        _ => "off",
    }
}

fn usage_provider_kind(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "anthropic" => Some("claude"),
        "codex" | "openai" => Some("codex"),
        "grok" => Some("grok"),
        "cursor" | "cursor-gemini" | "gemini" | "google" => Some("cursor"),
        "opencode" => Some("opencode"),
        "antigravity" => Some("antigravity"),
        "pi" => Some("pi"),
        "muse" => Some("muse"),
        "copilot" | "github-copilot" | "githubcopilot" => Some("githubCopilot"),
        _ => None,
    }
}

fn wrapped_family(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "anthropic" | "claudeagent" | "claude-acp" => "claude",
        "codex" | "openai" | "codex-acp" => "codex",
        "gemini" | "google" | "cursor-gemini" | "gemini-cli" => "gemini",
        "cursor" => "cursor",
        "opencode" | "opencode-acp" => "opencode",
        "kiro" | "kiro-acp" => "kiro",
        "muse" | "muse-acp" => "muse",
        "pi" => "pi",
        "fx" | "fx-acp" => "fx",
        _ => "other",
    }
}

fn finite_non_neg(value: f64) -> f64 {
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        0.0
    }
}

fn option_none() -> Value {
    json!({ "_tag": "None" })
}

fn option_some(value: Value) -> Value {
    json!({ "_tag": "Some", "value": value })
}

fn iso_from_ms(ms: i64) -> String {
    Timestamp::from_millisecond(ms.max(0))
        .ok()
        .map(|ts| ts.to_string())
        .unwrap_or_else(now_iso_utc)
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    raw.chars().take(max_chars).collect()
}

fn process_started_at() -> Instant {
    static STARTED: OnceLock<Instant> = OnceLock::new();
    *STARTED.get_or_init(Instant::now)
}

fn format_elapsed(secs: u64) -> String {
    if secs >= 3_600 {
        format!("{}h {}m", secs / 3_600, (secs % 3_600) / 60)
    } else if secs >= 60 {
        format!("{}m {}s", secs / 60, secs % 60)
    } else {
        format!("{secs}s")
    }
}

fn read_self_ppid_and_pgid() -> (u64, Option<i64>) {
    let Ok(stat) = std::fs::read_to_string("/proc/self/stat") else {
        return (0, None);
    };
    let Some(close_idx) = stat.rfind(')') else {
        return (0, None);
    };
    let fields: Vec<&str> = stat[close_idx + 1..].split_whitespace().collect();
    // After `(comm)`: 0=state, 1=ppid, 2=pgrp.
    let ppid = fields
        .get(1)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let pgid = fields.get(2).and_then(|s| s.parse::<i64>().ok());
    (ppid, pgid)
}

fn read_self_command() -> String {
    if let Ok(raw) = std::fs::read("/proc/self/cmdline") {
        let joined = raw
            .split(|&b| b == 0)
            .filter(|part| !part.is_empty())
            .map(|part| String::from_utf8_lossy(part).into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        if let Some(cmd) = non_empty_trimmed(&joined) {
            return cmd;
        }
    }
    "falq".to_owned()
}

fn is_valid_mcp_server_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 48
        || name == "t3-code"
        || name == "t3-code-direct"
    {
        return false;
    }
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn is_valid_provider_slug(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 64 {
        return false;
    }
    let mut chars = raw.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

async fn build_acp_registry_providers_result(state: &AppState) -> Result<Value, DomainError> {
    let records = falq_ops::registry::list_acp_providers(&state.store).await?;
    let providers: Vec<Value> = records
        .into_iter()
        .filter_map(|rec| {
            let provider_id = non_empty_trimmed(&rec.id).map(|s| truncate_chars(&s, 256))?;
            let supported: Vec<Value> = rec
                .config
                .get("supported")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter_map(non_empty_trimmed)
                        .take(16)
                        .map(|s| Value::String(truncate_chars(&s, 64)))
                        .collect()
                })
                .unwrap_or_default();
            let required = rec
                .config
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let current = match (
                rec.config
                    .get("apiType")
                    .and_then(Value::as_str)
                    .and_then(non_empty_trimmed),
                rec.config.get("baseUrl").and_then(Value::as_str),
            ) {
                (Some(api_type), Some(base_url)) => json!({
                    "apiType": truncate_chars(&api_type, 64),
                    "baseUrl": truncate_chars(base_url, 2_048),
                }),
                _ => Value::Null,
            };
            Some(json!({
                "providerId": provider_id,
                "supported": supported,
                "required": required,
                "current": current,
            }))
        })
        .take(64)
        .collect();
    Ok(json!({ "providers": providers }))
}

async fn build_acp_registry_sessions_result(
    state: &AppState,
    params: &Value,
) -> Result<Value, DomainError> {
    let provider_id = params
        .get("instanceId")
        .or_else(|| params.get("providerId"))
        .and_then(Value::as_str);
    let records = falq_ops::registry::list_acp_sessions(&state.store, provider_id).await?;
    let default_cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .and_then(|s| non_empty_trimmed(&s))
        .unwrap_or_else(|| ".".to_owned());
    let sessions: Vec<Value> = records
        .into_iter()
        .filter_map(|rec| {
            let session_id = non_empty_trimmed(&rec.id).map(|s| truncate_chars(&s, 1_024))?;
            let cwd = rec
                .summary
                .get("cwd")
                .and_then(Value::as_str)
                .and_then(non_empty_trimmed)
                .unwrap_or_else(|| default_cwd.clone());
            let cwd = truncate_chars(&cwd, 4_096);
            let additional_directories: Vec<Value> = rec
                .summary
                .get("additionalDirectories")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter_map(non_empty_trimmed)
                        .take(32)
                        .map(|s| Value::String(truncate_chars(&s, 4_096)))
                        .collect()
                })
                .unwrap_or_default();
            let title = rec
                .title
                .as_deref()
                .map(|t| Value::String(truncate_chars(t, 1_024)))
                .unwrap_or(Value::Null);
            let updated_at = Value::String(truncate_chars(&iso_from_ms(rec.created_at_ms), 128));
            let imported_thread_id = rec
                .summary
                .get("importedThreadId")
                .and_then(Value::as_str)
                .and_then(non_empty_trimmed)
                .map(Value::String)
                .unwrap_or(Value::Null);
            Some(json!({
                "sessionId": session_id,
                "cwd": cwd,
                "additionalDirectories": additional_directories,
                "title": title,
                "updatedAt": updated_at,
                "importedThreadId": imported_thread_id,
            }))
        })
        .take(256)
        .collect();
    Ok(json!({
        "sessions": sessions,
        "nextCursor": Value::Null,
        "canLoad": true,
        "canResume": true,
        "canDelete": true,
    }))
}

async fn build_database_storage_result(state: &AppState) -> Result<Value, DomainError> {
    let stats = state.ops.telemetry.database_storage().await?;
    let auto_vacuum: i64 = state
        .store
        .read(|conn| {
            let mode: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
            Ok(mode)
        })
        .await
        .unwrap_or(0);
    let incremental_vacuum_enabled = auto_vacuum == 2;
    Ok(json!({
        "databaseBytes": stats.db_bytes,
        "reclaimableBytes": stats.reclaimable_bytes,
        "incrementalVacuumEnabled": incremental_vacuum_enabled,
        "compactCommand": "falq doctor --compact-db",
        "canReclaim": true,
        "canReclaimIncremental": incremental_vacuum_enabled,
    }))
}

async fn build_storage_cleanup_report_result(_state: &AppState) -> Result<Value, DomainError> {
    let now = now_iso_utc();
    Ok(json!({
        "trigger": "automatic",
        "startedAt": now,
        "finishedAt": now,
        "entries": [],
        "counts": {
            "removed": 0,
            "kept": 0,
            "failed": 0,
        },
        "omittedCount": 0,
        "bytesFreed": 0,
    }))
}

fn build_host_resources_result(state: &AppState) -> Result<Value, DomainError> {
    let snap = state.ops.telemetry.sample_and_record()?;
    let sampled_at = u64::try_from(snap.sample_ts_ms.max(0)).unwrap_or(0);
    let cpu_utilization = if snap.cpu_percent.is_finite() {
        Value::from((snap.cpu_percent / 100.0).clamp(0.0, 1.0))
    } else {
        Value::Null
    };
    let cpu_count = std::thread::available_parallelism()
        .map(|n| u64::try_from(n.get()).unwrap_or(1))
        .unwrap_or(1);
    let available_memory_bytes = snap.memory_total_bytes.saturating_sub(snap.memory_used_bytes);
    Ok(json!({
        "sampledAt": sampled_at,
        "cpuUtilization": cpu_utilization,
        "cpuCount": cpu_count,
        "availableMemoryBytes": available_memory_bytes,
        "totalMemoryBytes": snap.memory_total_bytes,
        "diskFreeBytes": snap.disk_free_bytes,
    }))
}

fn build_process_diagnostics_result(state: &AppState) -> Result<Value, DomainError> {
    let snap = state.ops.telemetry.sample_and_record()?;
    let pid = std::process::id().max(1);
    let (ppid, pgid_opt) = read_self_ppid_and_pgid();
    let pgid = pgid_opt.map(|v| option_some(json!(v))).unwrap_or_else(option_none);
    let cpu_percent = finite_non_neg(snap.cpu_percent);
    let rss_bytes = snap.rss_bytes;
    let start_time_ms = u64::try_from(snap.sample_ts_ms.max(0)).unwrap_or(0);
    let elapsed = format_elapsed(process_started_at().elapsed().as_secs());
    let command = read_self_command();
    let entry = json!({
        "pid": pid,
        "startTimeMs": start_time_ms,
        "ppid": ppid,
        "pgid": pgid,
        "status": "running",
        "cpuPercent": cpu_percent,
        "rssBytes": rss_bytes,
        "elapsed": elapsed,
        "command": command,
        "name": "falq",
        "depth": 0,
        "childPids": [],
    });
    Ok(json!({
        "serverPid": pid,
        "readAt": now_iso_utc(),
        "processCount": 1,
        "totalRssBytes": rss_bytes,
        "totalCpuPercent": cpu_percent,
        "processes": [entry],
        "error": option_none(),
    }))
}

fn build_trace_diagnostics_result() -> Value {
    let trace_path = std::env::temp_dir().join("falq-logs").join("traces.jsonl");
    let trace_file_path = trace_path.to_string_lossy().into_owned();
    let exists = trace_path.is_file();
    let (scanned_file_paths, record_count, error) = if exists {
        let count = std::fs::read_to_string(&trace_path)
            .map(|content| u64::try_from(content.lines().filter(|l| !l.trim().is_empty()).count()).unwrap_or(0))
            .unwrap_or(0);
        (json!([trace_file_path]), count, option_none())
    } else {
        (
            json!([]),
            0,
            option_some(json!({
                "kind": "trace-file-not-found",
                "message": "Trace log file has not been created yet.",
            })),
        )
    };
    json!({
        "traceFilePath": trace_file_path,
        "scannedFilePaths": scanned_file_paths,
        "readAt": now_iso_utc(),
        "recordCount": record_count,
        "parseErrorCount": 0,
        "firstSpanAt": option_none(),
        "lastSpanAt": option_none(),
        "failureCount": 0,
        "interruptionCount": 0,
        "slowSpanThresholdMs": 1_000,
        "slowSpanCount": 0,
        "logLevelCounts": {},
        "topSpansByCount": [],
        "slowestSpans": [],
        "commonFailures": [],
        "latestFailures": [],
        "latestWarningAndErrorLogs": [],
        "partialFailure": option_none(),
        "error": error,
    })
}

fn parse_history_window(params: &Value) -> (u64, u64, i64, i64, bool) {
    let now_ms = Timestamp::now().as_millisecond();
    let window_ms = params
        .get("windowMs")
        .and_then(Value::as_u64)
        .unwrap_or(3_600_000);
    let bucket_ms = params
        .get("bucketMs")
        .and_then(Value::as_u64)
        .unwrap_or(60_000)
        .max(1_000);
    let since_param = params.get("sinceTimestamp").and_then(Value::as_i64);
    let incremental = since_param.is_some();
    let window_i64 = i64::try_from(window_ms).unwrap_or(i64::MAX);
    let since_ms = since_param
        .unwrap_or_else(|| now_ms.saturating_sub(window_i64))
        .max(0);
    (window_ms, bucket_ms, since_ms, now_ms, incremental)
}

fn build_resource_telemetry_history_result(
    state: &AppState,
    params: &Value,
) -> Result<Value, DomainError> {
    let (window_ms, bucket_ms, since_ms, now_ms, incremental) = parse_history_window(params);
    let bucket_i64 = i64::try_from(bucket_ms).unwrap_or(60_000);
    let rows = state
        .ops
        .telemetry
        .query_buckets(since_ms, now_ms, bucket_i64)?;
    let mut retained_sample_count: u64 = 0;
    let mut last_bucket_ms: Option<i64> = None;
    let buckets: Vec<Value> = rows
        .into_iter()
        .map(|b| {
            retained_sample_count = retained_sample_count
                .saturating_add(u64::try_from(b.sample_count.max(0)).unwrap_or(0));
            last_bucket_ms = Some(match last_bucket_ms {
                Some(prev) => prev.max(b.bucket_start_ms),
                None => b.bucket_start_ms,
            });
            json!({
                "startedAt": iso_from_ms(b.bucket_start_ms),
                "endedAt": iso_from_ms(b.bucket_start_ms.saturating_add(bucket_i64)),
                "avgCpuPercent": finite_non_neg(b.avg_cpu_percent),
                "maxCpuPercent": finite_non_neg(b.max_cpu_percent),
                "maxRssBytes": u64::try_from(b.max_rss_bytes.max(0)).unwrap_or(0),
                "ioReadBytes": 0,
                "ioWriteBytes": 0,
                "maxProcessCount": 1,
            })
        })
        .collect();
    let last_sample_at = last_bucket_ms
        .map(|ms| option_some(Value::String(iso_from_ms(ms))))
        .unwrap_or_else(option_none);
    let mut out = json!({
        "readAt": now_iso_utc(),
        "windowMs": window_ms,
        "bucketMs": bucket_ms,
        "sampleIntervalMs": 5_000,
        "retainedSampleCount": retained_sample_count,
        "buckets": buckets,
        "topProcesses": [],
        "health": {
            "native": {
                "status": "healthy",
                "lastSampleAt": last_sample_at,
                "lastError": option_none(),
            },
            "desktop": {
                "status": "unavailable",
                "lastSampleAt": option_none(),
                "lastError": option_none(),
            },
            "sidecarVersion": option_none(),
            "sidecarPid": option_none(),
            "restartCount": 0,
            "collectionDurationMicros": 0,
            "scannedProcessCount": 1,
            "retainedProcessCount": 1,
            "inaccessibleProcessCount": 0,
        },
    });
    if incremental {
        out["incremental"] = Value::Bool(true);
    }
    Ok(out)
}

fn build_process_resource_history_result(
    state: &AppState,
    params: &Value,
) -> Result<Value, DomainError> {
    let (window_ms, bucket_ms, since_ms, now_ms, incremental) = parse_history_window(params);
    let bucket_i64 = i64::try_from(bucket_ms).unwrap_or(60_000);
    let rows = state
        .ops
        .telemetry
        .query_buckets(since_ms, now_ms, bucket_i64)?;
    let mut retained_sample_count: u64 = 0;
    let mut total_cpu_seconds_approx: f64 = 0.0;
    let bucket_secs = bucket_ms as f64 / 1000.0;
    let buckets: Vec<Value> = rows
        .into_iter()
        .map(|b| {
            retained_sample_count = retained_sample_count
                .saturating_add(u64::try_from(b.sample_count.max(0)).unwrap_or(0));
            let avg_cpu = finite_non_neg(b.avg_cpu_percent);
            total_cpu_seconds_approx += (avg_cpu / 100.0) * bucket_secs;
            json!({
                "startedAt": iso_from_ms(b.bucket_start_ms),
                "endedAt": iso_from_ms(b.bucket_start_ms.saturating_add(bucket_i64)),
                "avgCpuPercent": avg_cpu,
                "maxCpuPercent": finite_non_neg(b.max_cpu_percent),
                "maxRssBytes": u64::try_from(b.max_rss_bytes.max(0)).unwrap_or(0),
                "maxProcessCount": 1,
            })
        })
        .collect();
    let mut out = json!({
        "readAt": now_iso_utc(),
        "windowMs": window_ms,
        "bucketMs": bucket_ms,
        "sampleIntervalMs": 5_000,
        "retainedSampleCount": retained_sample_count,
        "totalCpuSecondsApprox": finite_non_neg(total_cpu_seconds_approx),
        "buckets": buckets,
        "topProcesses": [],
        "error": option_none(),
    });
    if incremental {
        out["incremental"] = Value::Bool(true);
    }
    Ok(out)
}

async fn build_discover_source_control_result() -> Value {
    let tools = falq_ops::registry::discover_source_control_tools().await;
    let find_tool = |name: &str| tools.iter().find(|t| t.name == name);

    let build_vcs = |kind: &str,
                     label: &str,
                     implemented: bool,
                     install_hint: &str,
                     path: Option<String>,
                     version: Option<String>| {
        let status = if path.is_some() { "available" } else { "missing" };
        let version_opt = version
            .as_deref()
            .and_then(non_empty_trimmed)
            .map(|v| option_some(Value::String(v)))
            .unwrap_or_else(option_none);
        let mut obj = json!({
            "kind": kind,
            "implemented": implemented,
            "label": label,
            "status": status,
            "version": version_opt,
            "installHint": install_hint,
            "detail": option_none(),
        });
        if let Some(exec) = path.as_deref().and_then(non_empty_trimmed) {
            obj["executable"] = Value::String(exec);
        }
        obj
    };

    let git_info = find_tool("git");
    let jj_path = find_binary_on_path("jj").map(|p| p.to_string_lossy().into_owned());
    let vcs_items = vec![
        build_vcs(
            "git",
            "Git",
            true,
            "Install Git from https://git-scm.com",
            git_info.and_then(|t| t.path.clone()),
            git_info.and_then(|t| t.version.clone()),
        ),
        build_vcs(
            "jj",
            "Jujutsu",
            false,
            "Install Jujutsu from https://jj-vcs.github.io/jj",
            jj_path,
            None,
        ),
    ];

    let provider_specs = [
        ("gh", "github", "GitHub", "Install GitHub CLI from https://cli.github.com"),
        ("glab", "gitlab", "GitLab", "Install GitLab CLI from https://gitlab.com/gitlab-org/cli"),
        ("tea", "gitea", "Gitea", "Install tea CLI from https://gitea.com/gitea/tea"),
    ];
    let mut provider_items: Vec<Value> = Vec::with_capacity(provider_specs.len());
    for (bin, kind, label, install_hint) in provider_specs {
        let info = find_tool(bin);
        let path = info.and_then(|t| t.path.clone());
        let version = info.and_then(|t| t.version.clone());
        let status = if path.is_some() { "available" } else { "missing" };
        let version_opt = version
            .as_deref()
            .and_then(non_empty_trimmed)
            .map(|v| option_some(Value::String(v)))
            .unwrap_or_else(option_none);
        let auth = if let Some(exec_path) = path.as_deref().and_then(non_empty_trimmed) {
            probe_scm_cli_auth(bin, &exec_path).await
        } else {
            json!({
                "status": "unknown",
                "account": option_none(),
                "host": option_none(),
                "detail": option_none(),
            })
        };
        let mut obj = json!({
            "kind": kind,
            "label": label,
            "status": status,
            "version": version_opt,
            "installHint": install_hint,
            "detail": option_none(),
            "auth": auth,
        });
        if let Some(exec) = path.as_deref().and_then(non_empty_trimmed) {
            obj["executable"] = Value::String(exec);
        }
        provider_items.push(obj);
    }

    json!({
        "versionControlSystems": vcs_items,
        "sourceControlProviders": provider_items,
    })
}

async fn probe_scm_cli_auth(bin: &str, exec_path: &str) -> Value {
    let args: &[&str] = match bin {
        "gh" => &["auth", "status"],
        "glab" => &["auth", "status"],
        _ => {
            return json!({
                "status": "unknown",
                "account": option_none(),
                "host": option_none(),
                "detail": option_none(),
            });
        }
    };
    let mut cmd = tokio::process::Command::new(exec_path);
    cmd.args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output = match tokio::time::timeout(std::time::Duration::from_secs(3), cmd.output()).await {
        Ok(Ok(out)) => out,
        _ => {
            return json!({
                "status": "unknown",
                "account": option_none(),
                "host": option_none(),
                "detail": option_none(),
            });
        }
    };
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if let Some((host, account)) = parse_scm_auth_status(&combined) {
        return json!({
            "status": "authenticated",
            "account": option_some(Value::String(account.clone())),
            "host": option_some(Value::String(host.clone())),
            "detail": option_none(),
            "accounts": [{
                "host": host,
                "account": account,
                "active": true,
                "authenticated": true,
            }],
        });
    }
    if !output.status.success() {
        let hint = if bin == "gh" {
            "Not signed in. Run `gh auth login` to connect GitHub."
        } else {
            "Not signed in."
        };
        return json!({
            "status": "unauthenticated",
            "account": option_none(),
            "host": option_none(),
            "detail": option_some(Value::String(hint.to_owned())),
        });
    }
    json!({
        "status": "unknown",
        "account": option_none(),
        "host": option_none(),
        "detail": option_none(),
    })
}

fn parse_scm_auth_status(output: &str) -> Option<(String, String)> {
    for line in output.lines() {
        let trimmed = line.trim();
        // Matches: "Logged in to github.com account keyurbodar (keyring)"
        // or:      "Logged in to github.com as keyurbodar (...)"
        if let Some(rest) = trimmed.split("Logged in to ").nth(1) {
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.len() >= 3 && (parts[1] == "account" || parts[1] == "as") {
                let host = parts[0].trim_end_matches(':').to_owned();
                let account = parts[2]
                    .trim_matches(|c: char| c == '(' || c == ')' || c == ',' || c == ':')
                    .to_owned();
                if !host.is_empty() && !account.is_empty() {
                    return Some((host, account));
                }
            }
        }
    }
    None
}

async fn build_tools_list_result(state: &AppState) -> Result<Value, DomainError> {
    let servers = state
        .harnesses
        .gateway
        .list_servers()
        .await
        .map_err(map_harness_error)?;
    let mcp_servers: Vec<Value> = servers
        .into_iter()
        .filter_map(|rec| {
            let name = non_empty_trimmed(&rec.name)?;
            if !is_valid_mcp_server_name(&name) {
                return None;
            }
            let summary = match rec.transport {
                McpTransport::Http { url, .. } => url,
                McpTransport::Stdio { command, args, .. } => {
                    if args.is_empty() {
                        command
                    } else {
                        format!("{command} {}", args.join(" "))
                    }
                }
            };
            Some(json!({
                "name": name,
                "summary": summary,
                "definedBy": "settings",
                "settingsEnabled": rec.enabled,
                "enabled": rec.enabled,
            }))
        })
        .collect();

    let providers: Vec<Value> = state
        .harnesses
        .registry
        .get_catalog()
        .map(|cat| {
            cat.providers
                .into_iter()
                .filter(|p| p.enabled && p.installed)
                .filter_map(|p| {
                    let id = p.instance_id.as_str();
                    if is_valid_provider_slug(id) {
                        Some(Value::String(id.to_owned()))
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let skills: Vec<Value> = discover_skills(&cwd)
        .into_iter()
        .filter_map(|s| {
            let name = non_empty_trimmed(&s.name)?;
            let mut obj = json!({
                "name": name,
                "providers": providers,
                "settingsEnabled": true,
                "enabled": true,
            });
            if let Some(desc) = non_empty_trimmed(&s.description) {
                obj["description"] = Value::String(desc);
            }
            Some(obj)
        })
        .collect();

    Ok(json!({
        "mcpServers": mcp_servers,
        "skills": skills,
    }))
}

async fn build_tools_agent_mcp_servers_result(state: &AppState) -> Result<Value, DomainError> {
    let records = state
        .harnesses
        .gateway
        .list_servers()
        .await
        .map_err(map_harness_error)?;
    let servers: Vec<Value> = records
        .into_iter()
        .map(|rec| {
            let mut values_to_enter: Vec<String> = Vec::new();
            let transport = match rec.transport {
                McpTransport::Http { url, headers } => non_empty_trimmed(&url).map(|u| {
                    let hdrs: Vec<Value> = headers
                        .into_iter()
                        .filter_map(|(k, v)| {
                            let name = non_empty_trimmed(&k)?;
                            if v.is_empty() {
                                Some(json!({
                                    "name": name,
                                    "value": "",
                                    "sensitive": false,
                                }))
                            } else {
                                values_to_enter.push(name.clone());
                                Some(json!({
                                    "name": name,
                                    "value": "",
                                    "sensitive": true,
                                    "valueRedacted": true,
                                }))
                            }
                        })
                        .collect();
                    json!({
                        "type": "http",
                        "url": u,
                        "headers": hdrs,
                    })
                }),
                McpTransport::Stdio { command, args, env } => {
                    non_empty_trimmed(&command).map(|cmd| {
                        let env_vars: Vec<Value> = env
                            .into_iter()
                            .filter_map(|(k, v)| {
                                let name = non_empty_trimmed(&k)?;
                                if v.is_empty() {
                                    Some(json!({
                                        "name": name,
                                        "value": "",
                                        "sensitive": false,
                                    }))
                                } else {
                                    values_to_enter.push(name.clone());
                                    Some(json!({
                                        "name": name,
                                        "value": "",
                                        "sensitive": true,
                                        "valueRedacted": true,
                                    }))
                                }
                            })
                            .collect();
                        json!({
                            "type": "stdio",
                            "command": cmd,
                            "args": args,
                            "env": env_vars,
                        })
                    })
                }
            };
            let mut source = json!({
                "agent": "Falq",
                "driver": "acp",
                "file": "mcp_gateway_servers",
            });
            if !rec.enabled {
                source["disabled"] = Value::Bool(true);
            }
            let mut obj = json!({
                "name": rec.name,
                "valuesToEnter": values_to_enter,
                "dropped": [],
                "sources": [source],
            });
            if let Some(t) = transport {
                obj["transport"] = t;
            }
            if let Some(icon) = rec.icon_url.as_deref().and_then(non_empty_trimmed) {
                obj["icon"] = Value::String(icon);
            }
            obj
        })
        .collect();
    Ok(json!({ "servers": servers }))
}

fn when_ast_to_json(ast: &WhenAst) -> Option<Value> {
    match ast {
        WhenAst::Identifier { name } => {
            if name.is_empty() {
                None
            } else {
                Some(json!({ "type": "identifier", "name": name }))
            }
        }
        WhenAst::Not { operand } => {
            let node = when_ast_to_json(operand)?;
            Some(json!({ "type": "not", "node": node }))
        }
        WhenAst::And { left, right } => Some(json!({
            "type": "and",
            "left": when_ast_to_json(left)?,
            "right": when_ast_to_json(right)?,
        })),
        WhenAst::Or { left, right } => Some(json!({
            "type": "or",
            "left": when_ast_to_json(left)?,
            "right": when_ast_to_json(right)?,
        })),
        WhenAst::Literal { .. } | WhenAst::Eq { .. } | WhenAst::Neq { .. } => None,
    }
}

fn resolved_keybindings_json(rules: &[ResolvedKeybindingRule]) -> Value {
    let items: Vec<Value> = rules
        .iter()
        .filter_map(|rule| {
            let command = non_empty_trimmed(&rule.command)?;
            let first = rule.shortcut.first()?;
            let key = if first.key.is_empty() {
                return None;
            } else {
                &first.key
            };
            let mut obj = json!({
                "command": command,
                "shortcut": {
                    "key": key,
                    "metaKey": first.meta,
                    "ctrlKey": first.ctrl,
                    "shiftKey": first.shift,
                    "altKey": first.alt,
                    "modKey": false,
                },
            });
            if let Some(ref ast) = rule.when_ast
                && let Some(ast_json) = when_ast_to_json(ast)
            {
                obj["whenAst"] = ast_json;
            }
            Some(obj)
        })
        .collect();
    Value::Array(items)
}

/// Canonical local environment descriptor matching T3 Code's `EnvironmentDescriptor`.
pub(crate) fn environment_descriptor(environment_id: &str) -> Value {
    let hostname = local_hostname();
    let home = std::env::var("HOME").ok();
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_owned());
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => "other",
    };
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => "unknown",
    };
    let mut capabilities = Map::new();
    for flag in [
        "repositoryIdentity",
        "attachmentUploads",
        "questionAttachments",
        "pullRequests",
        "pullRequestChecks",
        "issues",
        "issueLinkedThreads",
        "sideChats",
        "vcsBranchStatus",
        "inlineMessageContext",
        "requiredWorktreeBootstrap",
        "worktreeLaunchWithoutBaseRef",
        "threadSettlement",
        "threadAutoSettlement",
        "storageCleanup",
        "storageCleanupRun",
        "databaseStorage",
        "projectWorktreeCleanup",
        "settledWorktreeCleanup",
        "worktreesDirectory",
        "fastWorktreeCheckout",
        "projectSettingsOverrides",
        "projectProviderInstanceOverrides",
        "threadSnooze",
        "threadForceStop",
        "environmentThemes",
        "usageLimitSources",
        "modelCatalogRefresh",
        "threadPinning",
        "threadPinReorder",
        "threadActiveReorder",
        "threadAutoSettleOptOut",
        "threadProjectFromScratch",
        "threadTitleRegeneration",
        "threadVisitedTracking",
        "threadPullRequestLinking",
        "threadPullRequests",
        "threadStop",
        "projectCloneTracking",
        "projectOrganization",
        "threadWorkspaceMoves",
        "ignoredFileListing",
        "ignoredFileSearch",
        "base64FileTransfer",
        "environmentName",
        "commandOutputStreaming",
        "threadGroups",
        "freshContext",
        "scheduledTaskThreadModes",
        "scheduledTaskSendMode",
        "oneTimeSchedules",
        "voiceTranscription",
        "wrappedHistory",
        "htmlPreviewTheme",
        "linkedThreadRefreshes",
        "agentFeedback",
        "telemetryTiers",
        "guestShareList",
        "reviewFileGroups",
        "terminal",
        "threadStop",
        "preview",
        "workflows",
        "devices",
    ] {
        capabilities.insert(flag.to_owned(), Value::Bool(true));
    }
    capabilities.insert(
        "fileAttachments".to_owned(),
        json!({ "maxUploadBytes": 26_214_400 }),
    );
    json!({
        "environmentId": environment_id,
        "label": hostname,
        "type": "local",
        "platform": {
            "os": os,
            "arch": arch,
        },
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "orchestrationProtocolVersion": 2,
        "alwaysOn": true,
        "cwd": cwd,
        "homeDirectory": home,
        "capabilities": Value::Object(capabilities),
    })
}

fn detect_available_editors() -> Vec<&'static str> {
    const CANDIDATES: [(&str, &str); 3] = [
        ("code", "vscode"),
        ("cursor", "cursor"),
        ("zed", "zed"),
    ];
    CANDIDATES
        .into_iter()
        .filter(|(bin, _)| find_binary_on_path(bin).is_some())
        .map(|(_, id)| id)
        .collect()
}

fn discover_workspace_capabilities() -> (Vec<Value>, Vec<Value>) {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let mut slash_commands: Vec<Value> = discover_slash_commands(&cwd)
        .into_iter()
        .filter_map(|c| {
            let name = non_empty_trimmed(&c.name)?;
            let mut obj = json!({
                "name": name,
            });
            if let Some(desc) = non_empty_trimmed(&c.description) {
                obj["description"] = Value::String(desc);
            }
            if let Some(hint) = c.argument_hint.as_deref().and_then(non_empty_trimmed) {
                obj["input"] = json!({ "hint": hint });
            }
            Some(obj)
        })
        .collect();
    // Ensure core built-in orchestration slash commands are always advertised alongside disk commands.
    for (name, desc, hint) in [
        ("compact", "Summarize and compact the thread context window", Some("optional focus")),
        ("plan", "Switch into structured planning mode for the next turn", Some("goal")),
        ("review", "Review uncommitted workspace changes and open diffs", Some("scope")),
    ] {
        let already = slash_commands
            .iter()
            .any(|c| c.get("name").and_then(Value::as_str) == Some(name));
        if !already {
            let mut obj = json!({
                "name": name,
                "description": desc,
            });
            if let Some(h) = hint {
                obj["input"] = json!({ "hint": h });
            }
            slash_commands.push(obj);
        }
    }
    let skills = discover_skills(&cwd)
        .into_iter()
        .filter_map(|s| {
            let name = non_empty_trimmed(&s.name)?;
            let path = non_empty_trimmed(&s.path)?;
            let mut obj = json!({
                "name": name,
                "path": path,
                "enabled": true,
            });
            if let Some(desc) = non_empty_trimmed(&s.description) {
                obj["description"] = Value::String(desc);
            }
            if let Some(scope) = non_empty_trimmed(&s.source) {
                obj["scope"] = Value::String(scope);
            }
            Some(obj)
        })
        .collect();
    (slash_commands, skills)
}

fn default_t3_server_settings() -> Map<String, Value> {
    let val = json!({
        "snoozePresets": [
            { "kind": "after", "minutes": 60 },
            { "kind": "after", "minutes": 180 },
            { "kind": "at", "day": "today", "time": "18:00" },
            { "kind": "at", "day": "tomorrow", "time": "09:00" },
            { "kind": "at", "day": "monday", "time": "09:00" },
        ],
        "storageCleanup": {
            "worktreeKeepWhen": "uncommitted-changes",
            "worktreeAfterDays": Value::Null,
            "worktreeSettledAfterDays": Value::Null,
            "worktreeOnMerge": false,
            "worktreeOnDelete": false,
            "worktreeUnchanged": false,
            "browserArtifactsAfterDays": Value::Null,
            "logsAfterDays": Value::Null,
        },
        "agentFeedback": {
            "mode": "on-request",
        },
        "sourceControlWritingStyle": {
            "mode": "repo_conventions",
            "customInstructions": "",
            "followChangeRequestTemplates": true,
        },
        "cloudSpeechCredentials": {
            "openai": "",
            "xai": "",
            "openrouter": "",
            "elevenlabs": "",
        },
        "backgroundActivity": {
            "schemaVersion": 1,
            "profile": "balanced",
            "baseProfile": "balanced",
            "overrides": {},
        },
        "backgroundActivityProfile": "balanced",
        "automaticGitFetchInterval": 300_000,
        "providerHealthRefreshInterval": 300_000,
        "defaultRuntimeMode": "full-access",
        "projectSettingsOverrides": {},
        "projectScriptOverrides": {},
        "projectAutoPullOverrides": {},
        "projectAgentBrowserAccessOverrides": {},
        "defaultProjectScripts": [],
        "previousWorktreesDirectories": [],
        "hiddenThreadTags": [],
        "deviceHosts": [],
        "easDeviceHosts": [],
        "simlockDeviceHosts": [],
        "speechProjectCustomWords": [],
        "sidebarAutoSettleAfterDays": 7,
    });
    match val {
        Value::Object(map) => map,
        Value::Null
        | Value::Bool(_)
        | Value::Number(_)
        | Value::String(_)
        | Value::Array(_) => Map::new(),
    }
}

/// Builds the complete T3-exact `ServerSettings` JSON directly in Rust, overlaying
/// persisted `state.ops.settings.snapshot().settings` onto canonical defaults.
pub(crate) fn build_complete_settings_json(state: &AppState) -> Value {
    let snap = state.ops.settings.snapshot();
    let mut merged = default_t3_server_settings();
    if let Ok(Value::Object(overlay)) = serde_json::to_value(snap.settings) {
        for (key, value) in overlay {
            match key.as_str() {
                "snoozePresets" => {
                    if let Value::Array(ref arr) = value
                        && !arr.is_empty()
                    {
                        merged.insert(key, value);
                    }
                }
                "storageCleanup"
                | "backgroundActivity"
                | "agentFeedback"
                | "sourceControlWritingStyle"
                | "cloudSpeechCredentials" => {
                    if let Value::Object(patch_obj) = value {
                        let entry = merged
                            .entry(key)
                            .or_insert_with(|| Value::Object(Map::new()));
                        if let Value::Object(base_obj) = entry {
                            for (sub_k, sub_v) in patch_obj {
                                if !sub_v.is_null() {
                                    base_obj.insert(sub_k, sub_v);
                                }
                            }
                        }
                    }
                }
                "automaticGitFetchInterval" | "providerHealthRefreshInterval" => {
                    if let Value::Number(ref n) = value {
                        merged.insert(key, Value::Number(n.clone()));
                    }
                }
                "telemetryTierUpdatedAt" => {
                    if let Value::String(ref raw) = value
                        && let Some(iso) = iso_from_ms_or_raw(raw)
                    {
                        merged.insert(key, Value::String(iso));
                    }
                }
                "defaultThreadEnvMode" => {
                    if !value.is_null() {
                        merged.insert(key, value);
                    }
                }
                _ => {
                    merged.insert(key, value);
                }
            }
        }
    }
    Value::Object(merged)
}

fn effort_label(value: &str) -> String {
    match value {
        "low" => "Low".to_owned(),
        "medium" => "Medium".to_owned(),
        "high" => "High".to_owned(),
        "xhigh" => "Extra High".to_owned(),
        "max" => "Max".to_owned(),
        "ultra" => "Ultra".to_owned(),
        "persistent" => "Persistent".to_owned(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        }
    }
}

fn provider_entry_to_json(
    entry: &ProviderCatalogEntry,
    slash_commands: &[Value],
    skills: &[Value],
) -> Value {
    let checked_at = now_iso_utc();
    let status = if !entry.enabled {
        "disabled"
    } else if entry.installed {
        "ready"
    } else {
        "warning"
    };
    let effort_levels = if entry.capabilities.supports_effort {
        json!(["low", "medium", "high", "xhigh"])
    } else {
        json!([])
    };
    let models: Vec<Value> = entry
        .models
        .iter()
        .map(|m| {
            let mut caps = serde_json::Map::new();
            caps.insert("supportsThinking".to_owned(), json!(m.supports_thinking));
            caps.insert("supportsEffort".to_owned(), json!(m.supports_effort));
            caps.insert("supportsFastMode".to_owned(), json!(m.supports_fast_mode));
            caps.insert("contextWindow".to_owned(), json!(m.context_window));
            let mut option_descriptors: Vec<Value> = Vec::new();
            if !m.effort_levels.is_empty() {
                let default_eff = m.default_effort.as_deref();
                let options: Vec<Value> = m
                    .effort_levels
                    .iter()
                    .map(|lvl| {
                        let mut obj = json!({
                            "id": lvl,
                            "label": effort_label(lvl),
                        });
                        if default_eff == Some(lvl.as_str()) {
                            obj["isDefault"] = json!(true);
                        }
                        obj
                    })
                    .collect();
                let mut desc = json!({
                    "id": "reasoningEffort",
                    "label": "Reasoning",
                    "type": "select",
                    "role": "reasoning",
                    "options": options,
                });
                if let Some(def) = default_eff {
                    desc["currentValue"] = json!(def);
                }
                option_descriptors.push(desc);
            } else if m.supports_effort || m.supports_thinking {
                option_descriptors.push(json!({
                    "id": "reasoningEffort",
                    "label": "Reasoning",
                    "type": "select",
                    "role": "reasoning",
                    "currentValue": "high",
                    "options": [
                        { "id": "low", "label": "Low" },
                        { "id": "medium", "label": "Medium" },
                        { "id": "high", "label": "High", "isDefault": true },
                        { "id": "xhigh", "label": "Extra High" },
                    ],
                }));
            }
            if m.supports_fast_mode {
                option_descriptors.push(json!({
                    "id": "fastMode",
                    "label": "Fast mode",
                    "type": "boolean",
                    "currentValue": false,
                }));
            }
            caps.insert(
                "optionDescriptors".to_owned(),
                Value::Array(option_descriptors),
            );
            if !m.effort_levels.is_empty() {
                let default_eff = m.default_effort.as_deref();
                let levels: Vec<Value> = m
                    .effort_levels
                    .iter()
                    .map(|lvl| {
                        let mut obj = json!({
                            "value": lvl,
                            "label": effort_label(lvl),
                        });
                        if default_eff == Some(lvl.as_str()) {
                            obj["isDefault"] = json!(true);
                        }
                        obj
                    })
                    .collect();
                caps.insert("reasoningEffortLevels".to_owned(), Value::Array(levels));
            } else if m.supports_effort {
                caps.insert(
                    "reasoningEffortLevels".to_owned(),
                    json!([
                        { "value": "low", "label": "Low" },
                        { "value": "medium", "label": "Medium" },
                        { "value": "high", "label": "High", "isDefault": true },
                        { "value": "xhigh", "label": "Extra High" },
                    ]),
                );
            }
            let (display_name, short_name, sub_provider) =
                format_model_display(&m.id, &m.name);
            let mut model_obj = json!({
                "slug": m.id,
                "name": display_name,
                "shortName": short_name,
                "isCustom": false,
                "isDefault": m.is_default,
                "isLegacy": false,
                "capabilities": Value::Object(caps),
            });
            if let Some(sp) = sub_provider {
                model_obj["subProvider"] = Value::String(sp);
            }
            model_obj
        })
        .collect();

    let mut seen_sub_providers: Vec<String> = Vec::new();
    for m in &models {
        if let Some(sp) = m.get("subProvider").and_then(Value::as_str)
            && !seen_sub_providers.iter().any(|existing| existing == sp)
        {
            seen_sub_providers.push(sp.to_owned());
        }
    }

    let auth_status = match entry.auth_state {
        falq_harnesses::ProviderAuthState::Authenticated => "authenticated",
        falq_harnesses::ProviderAuthState::Unauthenticated => "unauthenticated",
        falq_harnesses::ProviderAuthState::Pending
        | falq_harnesses::ProviderAuthState::Expired
        | falq_harnesses::ProviderAuthState::Error => "unknown",
    };

    let version = entry.version.as_deref().and_then(non_empty_trimmed);
    let mut obj = json!({
        "instanceId": entry.instance_id.as_str(),
        "driver": entry.driver.as_ref(),
        "enabled": entry.enabled,
        "installed": entry.installed,
        "version": version,
        "status": status,
        "auth": {
            "status": if entry.installed { "authenticated" } else { auth_status },
        },
        "checkedAt": checked_at,
        "effortLevels": effort_levels,
        "capabilities": entry.capabilities,
        "models": models,
        "slashCommands": slash_commands,
        "skills": skills,
    });
    if !seen_sub_providers.is_empty() {
        let sp_list: Vec<Value> = seen_sub_providers
            .into_iter()
            .map(|name| json!({ "name": name }))
            .collect();
        obj["subProviders"] = Value::Array(sp_list);
    }
    if let Some(display_name) = non_empty_trimmed(&entry.display_name) {
        obj["displayName"] = Value::String(display_name);
    }
    if let Some(executable_path) = entry.executable_path.as_deref().and_then(non_empty_trimmed) {
        obj["executablePath"] = Value::String(executable_path);
    }
    obj
}

fn prettify_sub_provider(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "anthropic" => "Anthropic".to_owned(),
        "openai" => "OpenAI".to_owned(),
        "google" | "google-vertex" | "gemini" => "Google".to_owned(),
        "deepseek" => "DeepSeek".to_owned(),
        "xai" | "x-ai" => "xAI".to_owned(),
        "openrouter" => "OpenRouter".to_owned(),
        "github-copilot" | "copilot" => "GitHub Copilot".to_owned(),
        "opencode" => "OpenCode".to_owned(),
        "groq" => "Groq".to_owned(),
        "mistral" => "Mistral".to_owned(),
        "qwen" | "alibaba" => "Qwen".to_owned(),
        "meta" | "meta-llama" => "Meta".to_owned(),
        "cohere" => "Cohere".to_owned(),
        "fireworks" => "Fireworks".to_owned(),
        "together" => "Together".to_owned(),
        other => other
            .split(['-', '_'])
            .filter(|s| !s.is_empty())
            .map(|w| {
                let mut chars = w.chars();
                match chars.next() {
                    Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn strip_date_suffix(slug: &str) -> &str {
    // Strip trailing `-YYYYMMDD` (8 ASCII digits) or `-MMDD` (4 digits after `-`).
    if let Some((head, tail)) = slug.rsplit_once('-')
        && tail.len() == 8
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        return head;
    }
    slug
}

fn format_model_display(slug: &str, raw_name: &str) -> (String, String, Option<String>) {
    let (sub_provider, bare_slug) = match slug.split_once('/') {
        Some((prefix, rest)) if !prefix.is_empty() && !rest.is_empty() => {
            (Some(prettify_sub_provider(prefix)), rest)
        }
        _ => (None, slug),
    };

    // If the harness already provided a human-readable name (contains a space and differs from slug),
    // keep it while deriving a compact shortName.
    let raw_trimmed = raw_name.trim();
    let display_name = if !raw_trimmed.is_empty()
        && raw_trimmed != slug
        && raw_trimmed != bare_slug
        && raw_trimmed.contains(' ')
    {
        raw_trimmed.to_owned()
    } else {
        humanize_model_slug(bare_slug)
    };

    let short_name = compact_model_short_name(&display_name);
    (display_name, short_name, sub_provider)
}

fn humanize_model_slug(bare_slug: &str) -> String {
    let clean = strip_date_suffix(bare_slug.trim());
    let parts: Vec<&str> = clean.split('-').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return bare_slug.to_owned();
    }
    let mut tokens: Vec<String> = Vec::with_capacity(parts.len());
    let mut i = 0;
    while i < parts.len() {
        let p = parts[i];
        let lower = p.to_ascii_lowercase();
        // Merge adjacent single-digit/version tokens like `4`, `6` -> `4.6`
        if p.bytes().all(|b| b.is_ascii_digit())
            && i + 1 < parts.len()
            && parts[i + 1].bytes().all(|b| b.is_ascii_digit())
            && parts[i + 1].len() <= 2
        {
            tokens.push(format!("{p}.{}", parts[i + 1]));
            i += 2;
            continue;
        }
        let formatted = match lower.as_str() {
            "gpt" => "GPT".to_owned(),
            "claude" => "Claude".to_owned(),
            "deepseek" => "DeepSeek".to_owned(),
            "gemini" => "Gemini".to_owned(),
            "codex" => "Codex".to_owned(),
            "opus" => "Opus".to_owned(),
            "sonnet" => "Sonnet".to_owned(),
            "haiku" => "Haiku".to_owned(),
            "fable" => "Fable".to_owned(),
            "flash" => "Flash".to_owned(),
            "pro" => "Pro".to_owned(),
            "mini" => "Mini".to_owned(),
            "nano" => "Nano".to_owned(),
            "max" => "Max".to_owned(),
            "turbo" => "Turbo".to_owned(),
            "preview" => "Preview".to_owned(),
            "thinking" => "Thinking".to_owned(),
            "free" => "Free".to_owned(),
            _ if p.starts_with('v') && p.len() > 1 && p.as_bytes()[1].is_ascii_digit() => {
                p.to_ascii_uppercase()
            }
            _ if p.bytes().all(|b| b.is_ascii_digit() || b == b'.') => p.to_owned(),
            _ => {
                let mut chars = p.chars();
                match chars.next() {
                    Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            }
        };
        tokens.push(formatted);
        i += 1;
    }
    // Join `GPT` + version with `-` (`GPT-5.4`) like OpenAI/T3 naming.
    if tokens.len() >= 2 && tokens[0] == "GPT" {
        let mut out = format!("GPT-{}", tokens[1]);
        for t in &tokens[2..] {
            out.push(' ');
            out.push_str(t);
        }
        return out;
    }
    tokens.join(" ")
}

fn compact_model_short_name(display_name: &str) -> String {
    if let Some(rest) = display_name.strip_prefix("Claude ")
        && !rest.trim().is_empty()
    {
        return rest.trim().to_owned();
    }
    if let Some(rest) = display_name.strip_prefix("Gemini ")
        && !rest.trim().is_empty()
    {
        return rest.trim().to_owned();
    }
    display_name.to_owned()
}

/// Converts a [`ProviderCatalog`] into the canonical wire JSON array of providers.
pub(crate) fn provider_catalog_to_json(catalog: &ProviderCatalog) -> Vec<Value> {
    let (slash_commands, skills) = discover_workspace_capabilities();
    catalog
        .providers
        .iter()
        .map(|entry| provider_entry_to_json(entry, &slash_commands, &skills))
        .collect()
}

/// Dynamically probes `agy models` on a background OS thread (zero Tokio blocking!)
/// so Antigravity instances expose every live model from `agy` with sub-microsecond reads.
fn probe_antigravity_models() -> Vec<Value> {
    static CACHE: std::sync::OnceLock<std::sync::RwLock<Vec<Value>>> = std::sync::OnceLock::new();
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let cache = CACHE.get_or_init(|| std::sync::RwLock::new(Vec::new()));
    if !STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        std::thread::spawn(move || {
            let Some(agy_bin) = find_binary_on_path("agy") else {
                return;
            };
            let Ok(out) = std::process::Command::new(agy_bin)
                .arg("models")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .output()
            else {
                return;
            };
            if !out.status.success() {
                return;
            }
            let text = String::from_utf8_lossy(&out.stdout);
            struct AgyGroup {
                base_name: String,
                default_slug: String,
                efforts: Vec<(String, String, String)>,
            }
            let mut groups: Vec<AgyGroup> = Vec::new();
            for line in text.lines() {
                let trimmed = line.trim();
                let Some((slug_raw, name_raw)) = trimmed.split_once('\t') else {
                    continue;
                };
                let slug = slug_raw.trim();
                let name = name_raw.trim();
                if slug.is_empty() || name.is_empty() {
                    continue;
                }
                let parsed_effort = [
                    (" (Low)", "low", "Low"),
                    (" (Medium)", "medium", "Medium"),
                    (" (High)", "high", "High"),
                    (" (XHigh)", "xhigh", "Extra High"),
                    (" (Max)", "max", "Max"),
                ]
                .into_iter()
                .find_map(|(suffix, val, lbl)| {
                    name.strip_suffix(suffix)
                        .map(|base| (base.trim().to_owned(), val.to_owned(), lbl.to_owned()))
                });

                if let Some((base_name, eff_val, eff_lbl)) = parsed_effort {
                    if let Some(g) = groups.iter_mut().find(|g| g.base_name == base_name) {
                        if eff_val == "high" {
                            g.default_slug = slug.to_owned();
                        }
                        if !g.efforts.iter().any(|(v, _, _)| v == &eff_val) {
                            g.efforts.push((eff_val, eff_lbl, slug.to_owned()));
                        }
                    } else {
                        groups.push(AgyGroup {
                            base_name,
                            default_slug: slug.to_owned(),
                            efforts: vec![(eff_val, eff_lbl, slug.to_owned())],
                        });
                    }
                } else {
                    groups.push(AgyGroup {
                        base_name: name.to_owned(),
                        default_slug: slug.to_owned(),
                        efforts: Vec::new(),
                    });
                }
            }
            let effort_rank = |v: &str| match v {
                "low" => 0,
                "medium" => 1,
                "high" => 2,
                "xhigh" => 3,
                "max" => 4,
                _ => 5,
            };
            let mut models = Vec::with_capacity(groups.len());
            for (idx, mut g) in groups.into_iter().enumerate() {
                g.efforts.sort_by_key(|(v, _, _)| effort_rank(v));
                let default_eff = if g.efforts.iter().any(|(v, _, _)| v == "high") {
                    Some("high")
                } else {
                    g.efforts.first().map(|(v, _, _)| v.as_str())
                };
                let short = compact_model_short_name(&g.base_name);
                let mut caps = json!({
                    "supportsReasoning": !g.efforts.is_empty(),
                    "supportsImages": true,
                    "optionDescriptors": [],
                });
                if !g.efforts.is_empty() {
                    let levels: Vec<Value> = g
                        .efforts
                        .iter()
                        .map(|(val, lbl, _)| {
                            let mut o = json!({ "value": val, "label": lbl });
                            if default_eff == Some(val.as_str()) {
                                o["isDefault"] = json!(true);
                            }
                            o
                        })
                        .collect();
                    let opt_choices: Vec<Value> = g
                        .efforts
                        .iter()
                        .map(|(val, lbl, _)| json!({ "id": val, "label": lbl }))
                        .collect();
                    let mut desc = json!({
                        "id": "reasoningEffort",
                        "label": "Reasoning",
                        "type": "select",
                        "role": "reasoning",
                        "options": opt_choices,
                    });
                    if let Some(def) = default_eff {
                        desc["currentValue"] = json!(def);
                    }
                    caps["optionDescriptors"] = json!([desc]);
                    caps["reasoningEffortLevels"] = Value::Array(levels);
                }
                models.push(json!({
                    "slug": g.default_slug,
                    "name": g.base_name,
                    "shortName": short,
                    "isCustom": false,
                    "isDefault": idx == 0,
                    "isLegacy": false,
                    "capabilities": caps,
                }));
            }
            if let Ok(mut guard) = CACHE.get_or_init(|| std::sync::RwLock::new(Vec::new())).write() {
                *guard = models;
            }
        });
    }
    cache.read().map(|g| g.clone()).unwrap_or_default()
}

/// Dynamically probes `agy usage` on a background OS thread (60s TTL, ZERO Tokio blocking!)
/// so Antigravity exposes live 5-hour & Weekly quota windows without ever stalling `/ws`.
fn probe_antigravity_usage_limits() -> Option<Value> {
    static CACHE: std::sync::OnceLock<std::sync::RwLock<(std::time::Instant, Option<Value>)>> =
        std::sync::OnceLock::new();
    static REFRESHING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let cache = CACHE.get_or_init(|| {
        std::sync::RwLock::new((
            std::time::Instant::now()
                .checked_sub(std::time::Duration::from_secs(120))
                .unwrap_or_else(std::time::Instant::now),
            None,
        ))
    });
    let (stale, current) = cache
        .read()
        .map(|g| (g.0.elapsed() >= std::time::Duration::from_secs(60), g.1.clone()))
        .unwrap_or((true, None));
    if stale && !REFRESHING.swap(true, std::sync::atomic::Ordering::AcqRel) {
        std::thread::spawn(move || {
            let result = (|| -> Option<Value> {
                let agy_bin = find_binary_on_path("agy")?;
                let output = std::process::Command::new(agy_bin)
                    .arg("usage")
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::null())
                    .output()
                    .ok()?;
                if !output.status.success() {
                    return None;
                }
                let text = String::from_utf8_lossy(&output.stdout);
                let mut windows = Vec::new();
                for line in text.lines() {
                    let cols: Vec<&str> = line.split('\t').map(str::trim).collect();
                    if cols.len() < 3 {
                        continue;
                    }
                    let group = cols[0];
                    let limit_label = cols[1];
                    let pct_str = cols[2].trim_end_matches('%');
                    let Ok(remaining) = pct_str.parse::<f64>() else {
                        continue;
                    };
                    let used_percent = (100.0 - remaining).clamp(0.0, 100.0);
                    let lower_lbl = limit_label.to_ascii_lowercase();
                    let kind = if lower_lbl.contains("week") {
                        "weekly"
                    } else if lower_lbl.contains("hour") || lower_lbl.contains("session") {
                        "session"
                    } else if lower_lbl.contains("month") {
                        "monthly"
                    } else {
                        "other"
                    };
                    let slug_group: String = group
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphanumeric() {
                                c.to_ascii_lowercase()
                            } else {
                                '-'
                            }
                        })
                        .collect();
                    let id = format!("agy-{slug_group}-{kind}");
                    let label = format!(
                        "{group} · {}",
                        if kind == "weekly" { "Weekly" } else { "5-Hour" }
                    );
                    let mut win = json!({
                        "id": id,
                        "kind": kind,
                        "label": label,
                        "usedPercent": used_percent,
                    });
                    if let Some(reset) = cols.get(3).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                        win["resetsAt"] = Value::String(reset.to_owned());
                    }
                    if kind == "session" {
                        win["windowDurationMins"] = json!(300);
                    } else if kind == "weekly" {
                        win["windowDurationMins"] = json!(10080);
                    }
                    windows.push(win);
                }
                if windows.is_empty() {
                    None
                } else {
                    Some(json!({
                        "checkedAt": now_iso_utc(),
                        "windows": windows,
                    }))
                }
            })();
            if let Ok(mut guard) = CACHE
                .get_or_init(|| std::sync::RwLock::new((std::time::Instant::now(), None)))
                .write()
            {
                *guard = (std::time::Instant::now(), result);
            }
            REFRESHING.store(false, std::sync::atomic::Ordering::Release);
        });
    }
    current
}

/// Merges user-configured `settings.providerInstances` into a catalog provider list so custom,
/// ACP, Antigravity, OpenCode, or extra instances never disappear on `notify` refreshes.
pub(crate) fn merge_provider_instances(
    catalog: &ProviderCatalog,
    settings: &falq_ops::ServerSettings,
) -> Vec<Value> {
    let mut providers = provider_catalog_to_json(catalog);
    let rescanned_at = now_iso_utc();
    for p in &mut providers {
        if let Value::Object(map) = p {
            map.insert(
                "workspaceRescannedAt".to_owned(),
                Value::String(rescanned_at.clone()),
            );
        }
    }
    let (slash_commands, skills) = discover_workspace_capabilities();
    for (inst_id, cfg) in &settings.provider_instances {
        let enabled = cfg.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        let display_name = cfg
            .get("displayName")
            .or_else(|| cfg.get("label"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let cfg_driver = cfg
            .get("driver")
            .or_else(|| cfg.get("driverKind"))
            .and_then(Value::as_str)
            .unwrap_or(inst_id.as_str());

        if let Some(existing) = providers.iter_mut().find(|p| {
            p.get("instanceId")
                .and_then(Value::as_str)
                .is_some_and(|id| id == inst_id)
                || p.get("driver")
                    .and_then(Value::as_str)
                    .is_some_and(|d| d.eq_ignore_ascii_case(cfg_driver))
        }) {
            if let Value::Object(map) = existing {
                map.insert("instanceId".to_owned(), Value::String(inst_id.clone()));
                map.insert("enabled".to_owned(), Value::Bool(enabled));
                if let Some(name) = display_name {
                    map.insert("displayName".to_owned(), Value::String(name.to_owned()));
                }
            }
        } else {
            let template = providers
                .iter()
                .find(|p| {
                    p.get("driver")
                        .and_then(Value::as_str)
                        .is_some_and(|d| d.eq_ignore_ascii_case(cfg_driver))
                })
                .cloned();
            let probed_models = if cfg_driver.eq_ignore_ascii_case("antigravity") {
                probe_antigravity_models()
            } else {
                Vec::new()
            };
            let probed_limits = if cfg_driver.eq_ignore_ascii_case("antigravity") {
                probe_antigravity_usage_limits()
            } else {
                None
            };
            let mut entry = template.unwrap_or_else(|| {
                let mut base = json!({
                    "instanceId": inst_id,
                    "driver": cfg_driver,
                    "enabled": enabled,
                    "installed": true,
                    "version": Value::Null,
                    "status": "ready",
                    "auth": { "status": "authenticated" },
                    "checkedAt": now_iso_utc(),
                    "workspaceRescannedAt": rescanned_at,
                    "effortLevels": [],
                    "capabilities": {},
                    "models": probed_models,
                    "slashCommands": slash_commands,
                    "skills": skills,
                });
                if let Some(limits) = probed_limits {
                    base["usageLimits"] = limits;
                }
                base
            });
            if let Value::Object(ref mut map) = entry {
                map.insert("instanceId".to_owned(), Value::String(inst_id.clone()));
                map.insert("enabled".to_owned(), Value::Bool(enabled));
                if let Some(name) = display_name {
                    map.insert("displayName".to_owned(), Value::String(name.to_owned()));
                }
            }
            providers.push(entry);
        }
    }
    providers
}

/// Canonical scratch workspace root for T3 Code `"No project"` threads.
pub(crate) fn canonical_scratch_root() -> String {
    std::env::var("HOME")
        .map(|h| format!("{h}/.falq/scratch"))
        .unwrap_or_else(|_| {
            std::env::temp_dir()
                .join("falq-scratch")
                .to_string_lossy()
                .into_owned()
        })
}

/// Builds a live list of provider JSON objects, probing PATH if the catalog has not been refreshed,
/// and merging any user-configured `settings.providerInstances` (e.g. OpenCode / Antigravity / ACP).
pub(crate) fn live_providers_json(state: &AppState, force_refresh: bool) -> Vec<Value> {
    let catalog = if force_refresh {
        state.harnesses.registry.refresh()
    } else {
        state
            .harnesses
            .registry
            .get_catalog()
            .and_then(|cat| {
                if cat.providers.iter().any(|p| p.installed) {
                    Ok(cat)
                } else {
                    state.harnesses.registry.refresh()
                }
            })
    };

    let settings_snap = state.ops.settings.snapshot();
    match catalog {
        Ok(cat) => merge_provider_instances(&cat, &settings_snap.settings),
        Err(_) => Vec::new(),
    }
}

/// Builds the canonical `ServerConfig` snapshot served by `server.getConfig`,
/// `subscribeServerConfig`, and `GET /api/server/config`.
pub(crate) fn build_server_config_snapshot(state: &AppState) -> Value {
    let settings_snap = state.ops.settings.snapshot();
    let keybindings_snap = state.ops.keybindings.snapshot();
    let providers = live_providers_json(state, false);
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_owned());
    let hostname = local_hostname();
    let home = std::env::var("HOME").ok();
    let kb_path = home
        .as_deref()
        .map(|h| format!("{h}/.falq/keybindings.json"))
        .unwrap_or_else(|| "keybindings.json".to_owned());
    let telemetry_tier = normalize_telemetry_tier(&settings_snap.settings.telemetry_tier);

    let mut config = json!({
        "environment": environment_descriptor(state.store.environment_id()),
        "auth": {
            "policy": "loopback-browser",
            "bootstrapMethods": ["one-time-token"],
            "sessionMethods": ["browser-session-cookie", "bearer-access-token"],
            "sessionCookieName": "falq_session",
            "serverUpdateScope": "environment:maintain",
        },
        "cwd": cwd,
        "hostname": hostname,
        "keybindingsConfigPath": kb_path,
        "keybindings": resolved_keybindings_json(&keybindings_snap.rules),
        "issues": [],
        "providers": providers,
        "availableEditors": detect_available_editors(),
        "observability": {
            "logsDirectoryPath": std::env::temp_dir().join("falq-logs").to_string_lossy().into_owned(),
            "localTracingEnabled": true,
            "otlpTracesEnabled": false,
            "otlpMetricsEnabled": false,
            "otlpLogsEnabled": false,
            "telemetry": {
                "effectiveTier": telemetry_tier,
                "configuredTier": telemetry_tier,
            },
        },
        "settings": build_complete_settings_json(state),
    });
    if let Some(home_dir) = home {
        config["homeDirectory"] = Value::String(home_dir);
    }
    config["scratchWorkspaceRoot"] = Value::String(canonical_scratch_root());
    config
}

/// Builds the canonical `subscribeAuthAccess` snapshot payload.
pub(crate) fn build_auth_access_snapshot(_state: &AppState) -> Value {
    json!({
        "version": 1,
        "revision": 1,
        "type": "snapshot",
        "payload": {
            "pairingLinks": [],
            "clientSessions": [],
            "connectDevices": [],
        },
    })
}

/// Builds the initial `[welcome, ready]` events for `subscribeServerLifecycle`.
pub(crate) fn build_lifecycle_events(environment_id: &str) -> Value {
    let env = environment_descriptor(environment_id);
    let cwd = env
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or(".")
        .to_owned();
    let project_name = std::path::Path::new(&cwd)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("falq")
        .to_owned();
    json!([
        {
            "version": 1,
            "sequence": 1,
            "type": "welcome",
            "payload": {
                "environment": env,
                "cwd": cwd,
                "projectName": project_name,
                "bootstrapStatus": "complete",
            },
        },
        {
            "version": 1,
            "sequence": 2,
            "type": "ready",
            "payload": {
                "at": now_iso_utc(),
                "environment": env,
            },
        },
    ])
}

fn map_harness_error(err: HarnessError) -> DomainError {
    DomainError::Internal(err.to_string())
}

fn build_acp_registry_search_result(params: &Value) -> Value {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| usize::try_from(n).unwrap_or(ACP_REGISTRY_MAX_AGENTS))
        .unwrap_or(ACP_REGISTRY_MAX_AGENTS)
        .clamp(1, ACP_REGISTRY_MAX_AGENTS);
    let entries = search_acp_registry(query);
    let agents: Vec<Value> = entries
        .into_iter()
        .take(limit)
        .filter_map(|e| {
            let id = non_empty_trimmed(&e.id)?;
            let name = non_empty_trimmed(&e.name)?;
            let version = non_empty_trimmed(&e.protocol_version)?;
            let description: String = e.description.chars().take(ACP_DESCRIPTION_MAX_CHARS).collect();
            Some(json!({
                "id": id,
                "name": name,
                "version": version,
                "description": description,
                "authors": [],
                "license": Value::Null,
                "website": Value::Null,
                "repository": Value::Null,
                "icon": Value::Null,
                "distribution": "binary",
                "integrity": "registry",
            }))
        })
        .collect();
    json!({ "agents": agents })
}

fn build_provider_runtime_mode_limits(params: &Value) -> Value {
    let provider = params
        .get("provider")
        .and_then(Value::as_str)
        .or_else(|| params.get("instanceId").and_then(Value::as_str));
    let entries = falq_ops::registry::provider_runtime_mode_limits(provider);
    let mut restricted: HashSet<&'static str> = HashSet::new();
    let mut limits: Vec<Value> = Vec::new();
    for entry in entries {
        for mode in VALID_RUNTIME_MODES {
            if !entry.allowed_modes.iter().any(|m| m == mode) && restricted.insert(mode) {
                limits.push(json!({
                    "mode": mode,
                    "reason": "settings",
                }));
            }
        }
    }
    json!({ "limits": limits })
}

struct UsageBucketAccum {
    uncached_input: u64,
    cached_input: u64,
    cache_creation: u64,
    output: u64,
    reasoning: u64,
    cost_usd: f64,
    records: u64,
    unpriced_records: u64,
    sessions: HashSet<String>,
}

async fn build_usage_summary(state: &AppState, params: &Value) -> Result<Value, DomainError> {
    let started = Instant::now();
    let now_ms = Timestamp::now().as_millisecond();
    let default_until = ms_to_usage_date_utc(now_ms);
    let default_since = ms_to_usage_date_utc(now_ms.saturating_sub(29 * 86_400_000));

    let since_date = params
        .get("sinceDay")
        .and_then(Value::as_str)
        .and_then(parse_usage_day)
        .or_else(|| params.get("sinceMs").and_then(Value::as_i64).map(ms_to_usage_date_utc))
        .unwrap_or(default_since);
    let until_date = params
        .get("untilDay")
        .and_then(Value::as_str)
        .and_then(parse_usage_day)
        .or_else(|| params.get("untilMs").and_then(Value::as_i64).map(ms_to_usage_date_utc))
        .unwrap_or(default_until);
    let (since_date, until_date) = if since_date <= until_date {
        (since_date, until_date)
    } else {
        (until_date, since_date)
    };
    let time_zone = params
        .get("timeZone")
        .and_then(Value::as_str)
        .and_then(non_empty_trimmed)
        .unwrap_or_else(|| "UTC".to_owned());

    let since_ms = day_start_ms_utc(since_date);
    let until_ms = day_end_ms_utc(until_date);

    type UsageEventRow = (String, String, Option<String>, i64, i64, i64, i64, i64, f64, i64);
    let rows: Vec<UsageEventRow> = state
        .store
        .read(move |conn| {
            let exists: bool = conn
                .query_row(
                    "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name = 'ops_usage_events'",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !exists {
                return Ok(Vec::new());
            }
            let mut stmt = conn.prepare_cached(
                "SELECT provider, model, thread_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, recorded_at_ms
                 FROM ops_usage_events
                 WHERE recorded_at_ms >= ?1 AND recorded_at_ms <= ?2
                 ORDER BY recorded_at_ms ASC",
            )?;
            let out = stmt
                .query_map(rusqlite::params![since_ms, until_ms], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(out)
        })
        .await
        .map_err(|e| DomainError::Internal(format!("query usage summary: {e}")))?;

    let mut buckets: BTreeMap<(String, &'static str, String), UsageBucketAccum> = BTreeMap::new();
    let mut source_sessions: BTreeMap<&'static str, HashSet<String>> = BTreeMap::new();

    for (raw_provider, raw_model, thread_id, in_t, out_t, cr_t, cw_t, r_t, cost, ts_ms) in rows {
        let Some(provider) = usage_provider_kind(&raw_provider) else {
            continue;
        };
        let Some(model) = non_empty_trimmed(&raw_model) else {
            continue;
        };
        let day = format_usage_day(ms_to_usage_date_utc(ts_ms));
        let clean_cost = finite_non_neg(cost);
        let entry = buckets
            .entry((day, provider, model))
            .or_insert_with(|| UsageBucketAccum {
                uncached_input: 0,
                cached_input: 0,
                cache_creation: 0,
                output: 0,
                reasoning: 0,
                cost_usd: 0.0,
                records: 0,
                unpriced_records: 0,
                sessions: HashSet::new(),
            });
        entry.uncached_input = entry.uncached_input.saturating_add(u64::try_from(in_t.max(0)).unwrap_or(0));
        entry.cached_input = entry.cached_input.saturating_add(u64::try_from(cr_t.max(0)).unwrap_or(0));
        entry.cache_creation = entry.cache_creation.saturating_add(u64::try_from(cw_t.max(0)).unwrap_or(0));
        entry.output = entry.output.saturating_add(u64::try_from(out_t.max(0)).unwrap_or(0));
        entry.reasoning = entry.reasoning.saturating_add(u64::try_from(r_t.max(0)).unwrap_or(0));
        entry.cost_usd += clean_cost;
        entry.records = entry.records.saturating_add(1);
        if clean_cost == 0.0 {
            entry.unpriced_records = entry.unpriced_records.saturating_add(1);
        }
        let prov_sessions = source_sessions.entry(provider).or_default();
        if let Some(tid) = thread_id.as_deref().and_then(non_empty_trimmed) {
            entry.sessions.insert(tid.clone());
            prov_sessions.insert(tid);
        }
    }

    let bucket_values: Vec<Value> = buckets
        .into_iter()
        .map(|((day, provider, model), acc)| {
            let cost_source = if acc.cost_usd > 0.0 {
                "modelPriced"
            } else {
                "unpriced"
            };
            json!({
                "day": day,
                "provider": provider,
                "model": model,
                "totals": {
                    "uncachedInputTokens": acc.uncached_input,
                    "cachedInputTokens": acc.cached_input,
                    "cacheCreationTokens": acc.cache_creation,
                    "outputTokens": acc.output,
                    "reasoningTokens": acc.reasoning,
                },
                "costUsd": finite_non_neg(acc.cost_usd),
                "cacheSavingsUsd": 0.0,
                "costSource": cost_source,
                "records": acc.records,
                "unpricedRecords": acc.unpriced_records,
                "sessions": acc.sessions.len(),
            })
        })
        .collect();

    let host_id = local_hostname();
    let home_path = std::env::var("HOME")
        .ok()
        .and_then(|s| non_empty_trimmed(&s))
        .unwrap_or_else(|| "/".to_owned());
    let sources: Vec<Value> = source_sessions
        .into_iter()
        .map(|(provider, sessions)| {
            json!({
                "fingerprint": {
                    "hostId": host_id,
                    "provider": provider,
                    "resolvedHomePath": home_path,
                    "volumeId": "sqlite",
                },
                "status": "ok",
                "scannedFiles": 0,
                "skippedFiles": 0,
                "malformedRecords": 0,
                "distinctSessions": sessions.len(),
                "message": Value::Null,
            })
        })
        .collect();

    let now_iso = now_iso_utc();
    let known_models = falq_ops::usage::default_pricing_table().len();
    let scan_duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(0);

    Ok(json!({
        "contractVersion": USAGE_CONTRACT_VERSION,
        "readAt": now_iso,
        "timeZone": time_zone,
        "sinceDay": format_usage_day(since_date),
        "untilDay": format_usage_day(until_date),
        "buckets": bucket_values,
        "sources": sources,
        "pricing": {
            "status": "cached",
            "source": "falq-builtin",
            "fetchedAt": now_iso,
            "knownModels": known_models,
        },
        "scanDurationMs": scan_duration_ms,
    }))
}

async fn build_wrapped_history(state: &AppState) -> Result<Value, DomainError> {
    struct RawThread {
        thread_id: String,
        provider_id: String,
        model_id: String,
        settled: bool,
        settled_at_ms: i64,
    }
    struct RawTurn {
        thread_id: String,
        role: String,
        created_at_ms: i64,
        completed_at_ms: i64,
    }
    struct RawTask {
        parent_thread_id: String,
        created_at_ms: i64,
    }
    struct RawUsage {
        provider: String,
        model: String,
        thread_id: Option<String>,
        cost_usd: f64,
        recorded_at_ms: i64,
    }
    struct RawWrappedData {
        threads: Vec<RawThread>,
        turns: Vec<RawTurn>,
        tasks: Vec<RawTask>,
        usage: Vec<RawUsage>,
    }

    let data = state
        .store
        .read(|conn| {
            let table_exists = |name: &str| -> bool {
                conn.query_row(
                    "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [name],
                    |r| r.get::<_, i64>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false)
            };

            let threads = if table_exists("threads") {
                let mut stmt = conn.prepare_cached(
                    "SELECT thread_id, provider_id, model_id, settled, settled_at_ms
                     FROM threads
                     ORDER BY created_at_ms ASC",
                )?;
                stmt.query_map([], |r| {
                    Ok(RawThread {
                        thread_id: r.get(0)?,
                        provider_id: r.get(1)?,
                        model_id: r.get(2)?,
                        settled: r.get::<_, i64>(3)? != 0,
                        settled_at_ms: r.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?
            } else {
                Vec::new()
            };

            let turns = if table_exists("turns") {
                let mut stmt = conn.prepare_cached(
                    "SELECT thread_id, role, created_at_ms, completed_at_ms
                     FROM turns
                     ORDER BY created_at_ms ASC",
                )?;
                stmt.query_map([], |r| {
                    Ok(RawTurn {
                        thread_id: r.get(0)?,
                        role: r.get(1)?,
                        created_at_ms: r.get(2)?,
                        completed_at_ms: r.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?
            } else {
                Vec::new()
            };

            let tasks = if table_exists("delegated_tasks") {
                let mut stmt = conn.prepare_cached(
                    "SELECT parent_thread_id, created_at_ms
                     FROM delegated_tasks
                     ORDER BY created_at_ms ASC",
                )?;
                stmt.query_map([], |r| {
                    Ok(RawTask {
                        parent_thread_id: r.get(0)?,
                        created_at_ms: r.get(1)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?
            } else {
                Vec::new()
            };

            let usage = if table_exists("ops_usage_events") {
                let mut stmt = conn.prepare_cached(
                    "SELECT provider, model, thread_id, cost_usd, recorded_at_ms
                     FROM ops_usage_events
                     ORDER BY recorded_at_ms ASC",
                )?;
                stmt.query_map([], |r| {
                    Ok(RawUsage {
                        provider: r.get(0)?,
                        model: r.get(1)?,
                        thread_id: r.get(2)?,
                        cost_usd: r.get(3)?,
                        recorded_at_ms: r.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?
            } else {
                Vec::new()
            };

            Ok(RawWrappedData {
                threads,
                turns,
                tasks,
                usage,
            })
        })
        .await
        .map_err(|e| DomainError::Internal(format!("query wrapped history: {e}")))?;

    let mut threads: Vec<String> = Vec::new();
    let mut thread_index: HashMap<String, usize> = HashMap::new();
    let mut thread_meta: HashMap<String, (&'static str, Option<usize>)> = HashMap::new();
    let mut models: Vec<Value> = Vec::new();
    let mut model_index: HashMap<(String, &'static str), usize> = HashMap::new();

    let mut intern_thread = |id: &str| -> usize {
        if let Some(&idx) = thread_index.get(id) {
            return idx;
        }
        let idx = threads.len();
        threads.push(id.to_owned());
        thread_index.insert(id.to_owned(), idx);
        idx
    };

    let mut intern_model = |raw_name: &str, family: &'static str| -> Option<usize> {
        let name = non_empty_trimmed(raw_name)?;
        let key = (name.clone(), family);
        if let Some(&idx) = model_index.get(&key) {
            return Some(idx);
        }
        let idx = models.len();
        models.push(json!({ "name": name, "family": family }));
        model_index.insert(key, idx);
        Some(idx)
    };

    let mut settled: Vec<Value> = Vec::new();
    for th in &data.threads {
        let t_idx = intern_thread(&th.thread_id);
        let family = wrapped_family(&th.provider_id);
        let m_idx = intern_model(&th.model_id, family);
        thread_meta.insert(th.thread_id.clone(), (family, m_idx));
        if th.settled && th.settled_at_ms >= 0 {
            settled.push(json!([t_idx, th.settled_at_ms]));
        }
    }

    let mut prompts: Vec<Value> = Vec::new();
    let mut turns: Vec<Value> = Vec::new();
    for turn in &data.turns {
        let t_idx = intern_thread(&turn.thread_id);
        let start_ms = turn.created_at_ms.max(0);
        if turn.role.eq_ignore_ascii_case("user") {
            let (family, m_idx) = thread_meta
                .get(&turn.thread_id)
                .copied()
                .unwrap_or(("other", None));
            let mut prompt = json!({
                "t": t_idx,
                "at": start_ms,
                "f": family,
            });
            if let Some(mi) = m_idx {
                prompt["m"] = json!(mi);
            }
            prompts.push(prompt);
        }
        if turn.completed_at_ms >= start_ms && turn.completed_at_ms > 0 {
            turns.push(json!([t_idx, start_ms, turn.completed_at_ms]));
        }
    }

    let mut tasks: Vec<Value> = Vec::new();
    for task in &data.tasks {
        let t_idx = intern_thread(&task.parent_thread_id);
        tasks.push(json!({
            "t": t_idx,
            "at": task.created_at_ms.max(0),
        }));
    }

    let mut spend_since: Option<i64> = None;
    let mut spend_items_acc: BTreeMap<(usize, Option<usize>, String), f64> = BTreeMap::new();
    let mut spend_by_day_acc: BTreeMap<(usize, i64), f64> = BTreeMap::new();

    for ev in &data.usage {
        let usd = finite_non_neg(ev.cost_usd);
        if usd <= 0.0 {
            continue;
        }
        let ts_ms = ev.recorded_at_ms.max(0);
        spend_since = Some(match spend_since {
            Some(existing) => existing.min(ts_ms),
            None => ts_ms,
        });
        let tid = ev.thread_id.as_deref().unwrap_or("");
        let t_idx = intern_thread(tid);
        let family = wrapped_family(&ev.provider);
        let m_idx = intern_model(&ev.model, family);
        *spend_items_acc
            .entry((t_idx, m_idx, ev.provider.clone()))
            .or_insert(0.0) += usd;
        let day_ms = day_start_ms_utc(ms_to_usage_date_utc(ts_ms)).max(0);
        *spend_by_day_acc.entry((t_idx, day_ms)).or_insert(0.0) += usd;
    }

    let mut out = json!({
        "threads": threads,
        "models": models,
        "prompts": prompts,
        "settled": settled,
        "turns": turns,
        "tasks": tasks,
    });

    if let Some(since) = spend_since {
        let items: Vec<Value> = spend_items_acc
            .into_iter()
            .map(|((t_idx, m_idx, provider), usd)| {
                let mut item = json!({
                    "t": t_idx,
                    "d": provider,
                    "usd": finite_non_neg(usd),
                });
                if let Some(mi) = m_idx {
                    item["m"] = json!(mi);
                }
                item
            })
            .collect();
        let by_day: Vec<Value> = spend_by_day_acc
            .into_iter()
            .map(|((t_idx, day_ms), usd)| json!([t_idx, day_ms, finite_non_neg(usd)]))
            .collect();
        out["spend"] = json!({
            "since": since,
            "items": items,
            "byDay": by_day,
        });
    }

    Ok(out)
}

/// Domain-scoped server/provider/tools RPC variants (zero wildcard arms).
pub(crate) enum ServerRpc {
    Probe,
    GetConfig,
    SubscribeServerConfig,
    GetSettings,
    UpdateSettings,
    RefreshProviders,
    SearchAcpRegistry,
    GetProviderRuntimeModeLimits,
    UpdateServer,
    GetWrappedHistory,
    SubscribeServerLifecycle,
    SubscribeAuthAccess,
    SubscribeResourceTelemetry,
    KeybindingMutate(RpcMethod),
    OpsPassthrough(RpcMethod),
    HarnessPassthrough(RpcMethod),
}

/// Handles `server.*`, `subscribeServerConfig`, `subscribeServerLifecycle`,
/// `subscribeAuthAccess`, `subscribeResourceTelemetry`, `provider.*`, and `tools.*`.
pub(crate) async fn dispatch(
    state: &AppState,
    method: ServerRpc,
    params: Value,
) -> Result<Value, DomainError> {
    match method {
        ServerRpc::Probe => Ok(json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "epoch": state.hub.epoch(),
            "configDigest": state.ops.settings.snapshot().digest,
            "environmentId": state.store.environment_id(),
            "checkedAt": now_iso_utc(),
        })),
        ServerRpc::GetConfig => Ok(build_server_config_snapshot(state)),
        ServerRpc::SubscribeServerConfig => Ok(json!({
            "version": 1,
            "type": "snapshot",
            "config": build_server_config_snapshot(state),
        })),
        ServerRpc::GetSettings => Ok(build_complete_settings_json(state)),
        ServerRpc::UpdateSettings => {
            let mut patch = params.get("patch").cloned().unwrap_or_else(|| params.clone());
            let mut touched_providers = patch.get("providerInstances").is_some();
            if let Some(mutation) = params.get("providerInstanceMutation").and_then(Value::as_object) {
                touched_providers = true;
                let op = mutation
                    .get("operation")
                    .and_then(Value::as_str)
                    .unwrap_or("update");
                if let Some(inst_id) = mutation.get("instanceId").and_then(Value::as_str) {
                    let mut instances = state
                        .ops
                        .settings
                        .snapshot()
                        .settings
                        .provider_instances
                        .clone();
                    if op == "delete" || op == "remove" {
                        instances.remove(inst_id);
                    } else if let Some(inst_val) = mutation.get("instance") {
                        instances.insert(inst_id.to_owned(), inst_val.clone());
                    }
                    if let Value::Object(ref mut map) = patch {
                        map.insert(
                            "providerInstances".to_owned(),
                            serde_json::to_value(instances).unwrap_or_else(|_| json!({})),
                        );
                    }
                }
            }
            let _snap = state.ops.settings.update_settings(patch).await?;
            let settings_val = build_complete_settings_json(state);
            let ev = json!({
                "version": 1,
                "type": "settingsUpdated",
                "payload": {
                    "settings": settings_val,
                },
            });
            let _ = state
                .hub
                .publish_topic(&StreamTopic::ServerConfig, "settingsUpdated", &ev);
            if touched_providers {
                let providers = live_providers_json(state, true);
                let prov_ev = json!({
                    "version": 1,
                    "type": "providerStatuses",
                    "payload": { "providers": providers },
                });
                let _ = state
                    .hub
                    .publish_topic(&StreamTopic::ServerConfig, "providerStatuses", &prov_ev);
            }
            Ok(settings_val)
        }
        ServerRpc::RefreshProviders => {
            let providers = live_providers_json(state, true);
            let ev = json!({
                "version": 1,
                "type": "providerStatuses",
                "payload": { "providers": providers },
            });
            let _ = state
                .hub
                .publish_topic(&StreamTopic::ServerConfig, "providerStatuses", &ev);
            Ok(json!({
                "providers": providers,
                "refreshedAt": now_iso_utc(),
            }))
        }
        ServerRpc::SearchAcpRegistry => Ok(build_acp_registry_search_result(&params)),
        ServerRpc::GetProviderRuntimeModeLimits => Ok(build_provider_runtime_mode_limits(&params)),
        ServerRpc::UpdateServer => state.ops.dispatch(RpcMethod::ServerUpdateServer, params).await,
        ServerRpc::GetWrappedHistory => build_wrapped_history(state).await,
        ServerRpc::SubscribeServerLifecycle => {
            Ok(build_lifecycle_events(state.store.environment_id()))
        }
        ServerRpc::SubscribeAuthAccess => Ok(build_auth_access_snapshot(state)),
        ServerRpc::SubscribeResourceTelemetry => {
            let snap = state.ops.telemetry.sample_and_record()?;
            let now = now_iso_utc();
            let empty_agg = json!({
                "processCount": 0,
                "currentCpuPercent": 0.0,
                "cpuTimeMs": 0,
                "currentRssBytes": 0,
                "peakRssBytes": 0,
                "ioReadBytes": 0,
                "ioWriteBytes": 0,
                "ioReadBytesPerSecond": 0.0,
                "ioWriteBytesPerSecond": 0.0,
                "processStarts": 0,
                "processExits": 0,
            });
            let backend_agg = json!({
                "processCount": 1,
                "currentCpuPercent": snap.cpu_percent,
                "cpuTimeMs": 0,
                "currentRssBytes": snap.rss_bytes,
                "peakRssBytes": snap.rss_bytes,
                "ioReadBytes": 0,
                "ioWriteBytes": 0,
                "ioReadBytesPerSecond": 0.0,
                "ioWriteBytesPerSecond": 0.0,
                "processStarts": 1,
                "processExits": 0,
            });
            Ok(json!({
                "readAt": now,
                "sampleIntervalMs": 5000,
                "processes": [],
                "groups": {
                    "backend": backend_agg,
                    "electron": empty_agg,
                    "monitor": empty_agg,
                    "allT3": backend_agg,
                },
                "power": {
                    "source": "node-linux",
                    "idle": "unknown",
                    "idleSeconds": Value::Null,
                    "locked": "unknown",
                    "suspended": false,
                    "onBattery": "unknown",
                    "lowPowerMode": "unknown",
                    "thermalState": "unknown",
                    "stale": false,
                    "updatedAt": now,
                },
                "speedLimitPercent": option_none(),
                "attribution": {
                    "readAt": now,
                    "entries": [],
                },
                "health": {
                    "native": {
                        "status": "healthy",
                        "lastSampleAt": option_some(Value::String(now.clone())),
                        "lastError": option_none(),
                    },
                    "desktop": {
                        "status": "stopped",
                        "lastSampleAt": option_none(),
                        "lastError": option_none(),
                    },
                    "sidecarVersion": option_none(),
                    "sidecarPid": option_none(),
                    "restartCount": 0,
                    "collectionDurationMicros": 0,
                    "scannedProcessCount": 1,
                    "retainedProcessCount": 1,
                    "inaccessibleProcessCount": 0,
                },
            }))
        }
        ServerRpc::KeybindingMutate(raw) => {
            let _res = state.ops.dispatch(raw, params).await?;
            let kb_snap = state.ops.keybindings.snapshot();
            let resolved = resolved_keybindings_json(&kb_snap.rules);
            let ev = json!({
                "version": 1,
                "type": "keybindingsUpdated",
                "payload": {
                    "keybindings": resolved,
                    "issues": [],
                },
            });
            let _ = state
                .hub
                .publish_topic(&StreamTopic::ServerConfig, "keybindingsUpdated", &ev);
            Ok(json!({
                "keybindings": resolved,
                "issues": [],
                "overridesOnly": true,
            }))
        }
        ServerRpc::OpsPassthrough(raw) => {
            if raw == RpcMethod::ServerGetUsageSummary {
                build_usage_summary(state, &params).await
            } else if raw == RpcMethod::ServerRefreshUsageRates {
                let refreshed = state.ops.usage.refresh_rates().await?;
                Ok(json!({
                    "status": "fresh",
                    "source": "falq-builtin",
                    "fetchedAt": iso_from_ms_or_raw(&refreshed.refreshed_at_ms.to_string())
                        .unwrap_or_else(now_iso_utc),
                    "knownModels": refreshed.updated_count,
                }))
            } else if raw == RpcMethod::ServerListAcpRegistryProviders {
                build_acp_registry_providers_result(state).await
            } else if raw == RpcMethod::ServerListAcpRegistrySessions {
                build_acp_registry_sessions_result(state, &params).await
            } else if raw == RpcMethod::ServerGetDatabaseStorage {
                build_database_storage_result(state).await
            } else if raw == RpcMethod::ServerGetStorageCleanupReport {
                build_storage_cleanup_report_result(state).await
            } else if raw == RpcMethod::ServerGetHostResources {
                build_host_resources_result(state)
            } else if raw == RpcMethod::ServerGetProcessDiagnostics {
                build_process_diagnostics_result(state)
            } else if raw == RpcMethod::ServerGetTraceDiagnostics {
                Ok(build_trace_diagnostics_result())
            } else if raw == RpcMethod::ServerGetResourceTelemetryHistory {
                build_resource_telemetry_history_result(state, &params)
            } else if raw == RpcMethod::ServerGetProcessResourceHistory {
                build_process_resource_history_result(state, &params)
            } else if raw == RpcMethod::ServerDiscoverSourceControl {
                Ok(build_discover_source_control_result().await)
            } else if raw == RpcMethod::ServerReportClientActivity
                || raw == RpcMethod::ServerReclaimDatabaseSpace
                || raw == RpcMethod::SecretsAnswerRequest
                || raw == RpcMethod::AgentFeedbackAnswerRequest
            {
                let _ = state.ops.dispatch(raw, params).await;
                Ok(Value::Null)
            } else if raw == RpcMethod::ServerUpdateProvider {
                let _ = state.ops.dispatch(raw, params).await;
                let providers = live_providers_json(state, true);
                let ev = json!({
                    "version": 1,
                    "type": "providerStatuses",
                    "payload": { "providers": providers },
                });
                let _ = state
                    .hub
                    .publish_topic(&StreamTopic::ServerConfig, "providerStatuses", &ev);
                Ok(json!({ "providers": providers }))
            } else if raw == RpcMethod::ServerGetNpmRelease {
                Ok(Value::Null)
            } else if raw == RpcMethod::ServerCheckSecretSource {
                Ok(json!({ "_tag": "Resolved" }))
            } else if raw == RpcMethod::SecretsStorePasted {
                let name = params
                    .get("name")
                    .or_else(|| params.get("key"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("pasted-secret")
                    .to_owned();
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({ "file": format!(".falq/secrets/{name}") }))
            } else if raw == RpcMethod::ServerPrepareAcpRegistryAgent {
                let agent_id = params
                    .get("agentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("codex")
                    .to_owned();
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({
                    "agentId": agent_id,
                    "version": "1.0.0",
                    "distribution": "binary",
                    "prepared": true,
                }))
            } else if raw == RpcMethod::ServerUninstallAcpRegistryManagedBinary {
                let agent_id = params
                    .get("agentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("codex")
                    .to_owned();
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({ "agentId": agent_id, "removed": true }))
            } else if raw == RpcMethod::ServerDeleteAcpRegistrySession {
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({ "deleted": true }))
            } else if raw == RpcMethod::ServerSetAcpRegistryProvider {
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({ "configured": true }))
            } else if raw == RpcMethod::ServerLogoutAcpRegistry {
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({ "loggedOut": true }))
            } else if raw == RpcMethod::ServerRetryResourceTelemetry {
                let snap = Box::pin(dispatch(
                    state,
                    ServerRpc::SubscribeResourceTelemetry,
                    json!({}),
                ))
                .await?;
                Ok(json!({ "accepted": true, "snapshot": snap }))
            } else if raw == RpcMethod::ServerCheckOtlpEndpoint {
                Ok(json!({ "_tag": "Accepted", "latencyMs": 1 }))
            } else if raw == RpcMethod::ServerSetTelemetryTier {
                let tier = params
                    .get("tier")
                    .and_then(Value::as_str)
                    .map(normalize_telemetry_tier)
                    .unwrap_or("off");
                let _ = state.ops.dispatch(raw, params).await;
                Ok(json!({
                    "effectiveTier": tier,
                    "configuredTier": tier,
                    "lockedBy": "environment",
                    "lockDetail": "Local host telemetry policy",
                    "paused": tier == "off",
                }))
            } else if raw == RpcMethod::ServerPrepareTriage {
                Ok(json!({ "prompt": "Summarize recent diagnostics and active issues." }))
            } else if raw == RpcMethod::ServerListTextGeneratorModels {
                let mut models = Vec::new();
                if let Ok(catalog) = state.harnesses.registry.get_catalog() {
                    for p in catalog.providers {
                        for m in p.models {
                            if !m.id.trim().is_empty() {
                                let name = if m.name.trim().is_empty() {
                                    m.id.clone()
                                } else {
                                    m.name
                                };
                                models.push(json!({
                                    "id": m.id,
                                    "name": name,
                                }));
                            }
                        }
                    }
                }
                Ok(json!({ "models": models }))
            } else {
                state.ops.dispatch(raw, params).await
            }
        }
        ServerRpc::HarnessPassthrough(raw) => {
            if raw == RpcMethod::ToolsList {
                return build_tools_list_result(state).await;
            }
            if raw == RpcMethod::ToolsAgentMcpServers {
                return build_tools_agent_mcp_servers_result(state).await;
            }
            let instance_id = params
                .get("instanceId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("codex")
                .to_owned();
            let driver = params
                .get("driver")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("codex")
                .to_owned();

            if raw == RpcMethod::ProviderConsumeResetCredit {
                return Ok(json!({ "outcome": "nothingToReset", "warning": Value::Null }));
            }
            if raw == RpcMethod::ProviderChatgptReconnectProfile {
                return Ok(Value::Null);
            }
            if raw == RpcMethod::ProviderChatgptHandoffSubscribe {
                return Ok(json!({
                    "phase": "auth",
                    "state": {
                        "instanceId": instance_id,
                        "phase": "idle",
                        "flowId": Value::Null,
                        "authorizationUrl": Value::Null,
                        "expiresAt": Value::Null,
                        "message": Value::Null,
                        "methods": [],
                        "interaction": Value::Null,
                        "credentialOwner": Value::Null,
                    },
                }));
            }

            let raw_result = state
                .harnesses
                .dispatch_rpc(raw, params, CallerModeCeiling::default())
                .await
                .map_err(map_harness_error)?
                .unwrap_or_else(|| json!({}));

            if matches!(
                raw,
                RpcMethod::ProviderAuthStart
                    | RpcMethod::ProviderAuthComplete
                    | RpcMethod::ProviderAuthRespond
                    | RpcMethod::ProviderAuthCancel
                    | RpcMethod::ProviderAuthRemoveMethod
                    | RpcMethod::ProviderAuthLogout
                    | RpcMethod::ProviderAuthSubscribe
                    | RpcMethod::ProviderChatgptImportProfile
            ) {
                let auth_state = json!({
                    "instanceId": instance_id,
                    "phase": "idle",
                    "flowId": Value::Null,
                    "authorizationUrl": Value::Null,
                    "expiresAt": Value::Null,
                    "message": raw_result.get("message").cloned().unwrap_or(Value::Null),
                    "methods": [],
                    "interaction": Value::Null,
                    "credentialOwner": Value::Null,
                });
                if raw != RpcMethod::ProviderAuthSubscribe {
                    let _ = state.hub.publish_topic(
                        &StreamTopic::ProviderAuth { instance_id },
                        "providerAuthUpdated",
                        &auth_state,
                    );
                }
                return Ok(auth_state);
            }
            if matches!(
                raw,
                RpcMethod::ProviderInstallStart
                    | RpcMethod::ProviderInstallCancel
                    | RpcMethod::ProviderInstallSubscribe
                    | RpcMethod::ProviderInstallRemove
            ) {
                let install_state = json!({
                    "driver": driver,
                    "operationId": Value::Null,
                    "phase": "idle",
                    "downloadedBytes": 0,
                    "totalBytes": Value::Null,
                    "version": Value::Null,
                    "installedVersion": Value::Null,
                    "executablePath": Value::Null,
                    "source": Value::Null,
                    "canRemove": false,
                    "message": Value::Null,
                });
                if raw != RpcMethod::ProviderInstallSubscribe {
                    let _ = state.hub.publish_topic(
                        &StreamTopic::ProviderInstall { instance_id },
                        "providerInstallUpdated",
                        &install_state,
                    );
                }
                return Ok(install_state);
            }
            let result = raw_result;

            Ok(result)
        }
    }
}
