//! Structural architecture & zero-slop enforcer (`cargo run -p falq-audit`).
//!
//! Scans the production codebase (excluding `#[cfg(test)]` blocks and protected paths)
//! and fails non-zero whenever banned anti-patterns are introduced:
//! 1. `NoopOk` / silent canned `Ok(json!({ "ok": true }))` stubs in `falq-api`
//! 2. Hardcoded empty collections (`"slashCommands": []`, `"skills": []`, etc.) in `falq-api`
//! 3. Hardcoded fake machine/session/model IDs (`"falq-local"`, `"local-session"`, `"claude-sonnet-4-5"`)
//! 4. Non-durable Layer-3 `turn_runner.rs` (turns MUST live in `falq-orchestration` on `falq-durable::Kernel`)
//! 5. Duplicate WebSocket protocols (`"jsonrpc": "2.0"` in `falq-realtime/src/ws.rs`)
//! 6. Duplicate pub/sub channels (`CATALOG_WATCH_CHANNEL` in `falq-harnesses/src/watcher.rs`)
//! 7. JS shape-patching Band-Aids (`mergeSettingsWithDefaults`, `hydrateThreadProjection`) in `protocol.ts`

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(Debug)]
struct Violation {
    rule: &'static str,
    file: String,
    line: usize,
    snippet: String,
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

fn prod_prefix(src: &str) -> &str {
    src.split("#[cfg(test)]").next().unwrap_or(src)
}

fn scan_lines(
    path: &Path,
    root: &Path,
    rule: &'static str,
    needles: &[&str],
    violations: &mut Vec<Violation>,
) {
    let Ok(content) = fs::read_to_string(path) else {
        return;
    };
    let prod = prod_prefix(&content);
    let rel = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned();
    for (idx, line) in prod.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") {
            continue;
        }
        for needle in needles {
            if trimmed.contains(needle) {
                violations.push(Violation {
                    rule,
                    file: rel.clone(),
                    line: idx + 1,
                    snippet: trimmed.chars().take(100).collect(),
                });
                break;
            }
        }
    }
}

fn main() -> ExitCode {
    let root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut violations = Vec::new();

    // Rule 1: Non-durable Layer-3 TurnRunner must not exist in falq-api.
    let old_turn_runner = root.join("crates/falq-api/src/turn_runner.rs");
    if old_turn_runner.exists() {
        violations.push(Violation {
            rule: "layer3-non-durable-turn-runner",
            file: "crates/falq-api/src/turn_runner.rs".to_owned(),
            line: 1,
            snippet: "TurnRunner must live in crates/falq-orchestration on falq-durable::Kernel"
                .to_owned(),
        });
    }

    // Rule 2: Scan crates/falq-api/src/** for stubs, NoopOk, hardcoded IDs, empty arrays.
    let mut api_files = Vec::new();
    collect_rs_files(&root.join("crates/falq-api/src"), &mut api_files);
    api_files.sort();
    for f in &api_files {
        scan_lines(
            f,
            &root,
            "banned-noop-stub",
            &["NoopOk", r#"Ok(json!({ "ok": true }))"#],
            &mut violations,
        );
        scan_lines(
            f,
            &root,
            "hardcoded-empty-capabilities",
            &[r#""slashCommands": []"#, r#""skills": []"#],
            &mut violations,
        );
        scan_lines(
            f,
            &root,
            "hardcoded-identity-or-model",
            &[
                r#""falq-local""#,
                r#""local-session""#,
                r#""local-user""#,
                r#""claude-sonnet-4-5""#,
            ],
            &mut violations,
        );
    }

    // Rule 3: No duplicate JSON-RPC 2.0 protocol in falq-realtime/src/ws.rs.
    let ws_rs = root.join("crates/falq-realtime/src/ws.rs");
    scan_lines(
        &ws_rs,
        &root,
        "duplicate-ws-protocol",
        &[r#""jsonrpc": "2.0""#],
        &mut violations,
    );

    // Rule 4: No duplicate legacy pub/sub channel in falq-harnesses/src/watcher.rs.
    let watcher_rs = root.join("crates/falq-harnesses/src/watcher.rs");
    scan_lines(
        &watcher_rs,
        &root,
        "duplicate-pubsub-channel",
        &["CATALOG_WATCH_CHANNEL"],
        &mut violations,
    );

    // Rule 5: No hardcoded outdated model defaults in falq-harnesses.
    let mut harness_files = Vec::new();
    collect_rs_files(&root.join("crates/falq-harnesses/src"), &mut harness_files);
    harness_files.sort();
    for f in &harness_files {
        scan_lines(
            f,
            &root,
            "outdated-hardcoded-model",
            &[r#""claude-sonnet-4-5""#],
            &mut violations,
        );
    }

    // Rule 6: No JS shape-patching Band-Aids in web/packages/client-runtime/src/rpc/protocol.ts.
    let protocol_ts = root.join("web/packages/client-runtime/src/rpc/protocol.ts");
    scan_lines(
        &protocol_ts,
        &root,
        "js-shape-bandaid",
        &[
            "function mergeSettingsWithDefaults",
            "function hydrateThreadProjection",
            "function hydrateMessageRecord",
        ],
        &mut violations,
    );

    // Rule 7: Ban `WITHOUT ROWID` in SQLite migrations (breaks sqlite3_update_hook reactivity).
    let migrations_dir = root.join("crates/falq-store/migrations");
    if let Ok(entries) = fs::read_dir(&migrations_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("sql") {
                scan_lines(
                    &path,
                    &root,
                    "sqlite-without-rowid",
                    &["WITHOUT ROWID", "without rowid"],
                    &mut violations,
                );
            }
        }
    }

    // Rule 8: Ban bare `DELETE FROM <table>;` without `WHERE` (SQLite truncate optimization skips update_hook).
    let mut all_crate_files = Vec::new();
    collect_rs_files(&root.join("crates"), &mut all_crate_files);
    all_crate_files.sort();
    for f in &all_crate_files {
        if f.to_string_lossy().contains("falq-audit") {
            continue;
        }
        let Ok(content) = fs::read_to_string(f) else {
            continue;
        };
        let prod = prod_prefix(&content);
        let rel = f
            .strip_prefix(&root)
            .unwrap_or(f)
            .to_string_lossy()
            .into_owned();
        for (idx, line) in prod.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.starts_with("//") {
                continue;
            }
            let upper = trimmed.to_ascii_uppercase();
            if let Some(pos) = upper.find("DELETE FROM ") {
                let rest = &upper[pos + "DELETE FROM ".len()..];
                // Flag single-line statements ending with `;` or `"` that have no `WHERE`.
                if (rest.contains(';') || rest.ends_with('"') || rest.ends_with("\","))
                    && !rest.contains("WHERE")
                {
                    violations.push(Violation {
                        rule: "sqlite-bare-delete",
                        file: rel.clone(),
                        line: idx + 1,
                        snippet: trimmed.chars().take(100).collect(),
                    });
                }
            }
        }
    }

    // Rule 9: Verify critical nested ServerSettings defaults exist in server.rs (prevents React undefined crashes).
    let server_rs = root.join("crates/falq-api/src/rpc/server.rs");
    if let Ok(content) = fs::read_to_string(&server_rs) {
        let prod = prod_prefix(&content);
        for required_default in [
            r#""sourceControlWritingStyle""#,
            r#""repo_conventions""#,
            r#""scratchWorkspaceRoot""#,
        ] {
            if !prod.contains(required_default) {
                violations.push(Violation {
                    rule: "missing-required-t3-default",
                    file: "crates/falq-api/src/rpc/server.rs".to_owned(),
                    line: 1,
                    snippet: format!("Missing required T3 default {required_default}"),
                });
            }
        }
    }

    if violations.is_empty() {
        println!("falq-audit: PASS (0 violations across all structural rules)");
        ExitCode::SUCCESS
    } else {
        eprintln!(
            "falq-audit: FAIL ({} structural violations found — delete/fix before shipping):",
            violations.len()
        );
        for v in &violations {
            eprintln!("  [{}] {}:{} -> {}", v.rule, v.file, v.line, v.snippet);
        }
        ExitCode::FAILURE
    }
}
