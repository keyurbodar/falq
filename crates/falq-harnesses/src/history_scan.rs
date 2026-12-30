//! External CLI Session History Scanner (`claudeHistoryWorker.ts` / `agentSessions.scan` parity).
//!
//! Scans `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl` to discover
//! importable historical coding-agent sessions with bounded reads.

use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

/// Metadata for an external CLI session discovered on disk.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredExternalSession {
    pub session_id: String,
    pub provider: String,
    pub project_cwd: String,
    pub title: String,
    pub message_count: usize,
    pub updated_at_ms: i64,
    pub file_path: String,
}

/// Scans `root_dir` (up to `limit` `.jsonl` session files) for Claude/Codex session logs.
#[must_use]
pub fn scan_jsonl_sessions(
    provider: &str,
    root_dir: &Path,
    limit: usize,
) -> Vec<DiscoveredExternalSession> {
    let mut files = Vec::new();
    collect_jsonl_files(root_dir, &mut files, limit.clamp(1, 200));

    let mut out = Vec::with_capacity(files.len());
    for path in files {
        if let Some(sess) = parse_jsonl_session_summary(provider, &path) {
            out.push(sess);
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

fn collect_jsonl_files(dir: &Path, out: &mut Vec<PathBuf>, cap: usize) {
    if out.len() >= cap {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= cap {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl_files(&path, out, cap);
        } else if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

fn parse_jsonl_session_summary(provider: &str, path: &Path) -> Option<DiscoveredExternalSession> {
    let file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let updated_at_ms = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let session_id = path.file_stem()?.to_string_lossy().into_owned();
    let reader = BufReader::new(file);
    let mut message_count = 0usize;
    let mut title = String::new();
    let mut project_cwd = String::new();

    for line in reader.lines().take(256).flatten() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        message_count += 1;
        if project_cwd.is_empty()
            && let Some(cwd) = val.get("cwd").and_then(serde_json::Value::as_str)
        {
            project_cwd = cwd.to_owned();
        }
        if title.is_empty() {
            let candidate = val
                .pointer("/message/content")
                .and_then(serde_json::Value::as_str)
                .or_else(|| val.get("content").and_then(serde_json::Value::as_str))
                .or_else(|| val.get("prompt").and_then(serde_json::Value::as_str));
            if let Some(text) = candidate {
                let first_line = text.lines().next().unwrap_or("").trim();
                if !first_line.is_empty() {
                    title = first_line.chars().take(80).collect();
                }
            }
        }
    }

    if title.is_empty() {
        title = format!("{provider} session {session_id}");
    }
    Some(DiscoveredExternalSession {
        session_id,
        provider: provider.to_owned(),
        project_cwd,
        title,
        message_count,
        updated_at_ms,
        file_path: path.to_string_lossy().into_owned(),
    })
}
