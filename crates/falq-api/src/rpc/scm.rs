//! Source control, VCS, worktree, diff/review, PR, and issue tracker RPC handlers.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use falq_scm::diff::compute_change_breakdown;
use falq_scm::fs_safe::{read_file_safe, validate_relative_path};
use falq_scm::git;
use falq_scm::remote::parse_remote_url;
use falq_scm::types::{
    ActiveCheckoutThread, ForgeKind, IssueTrackerConnection, ParsedRemoteUrl,
    ProjectCloneSnapshot, StackedAction, WorktreeSetupPhase, WorktreeSetupSnapshot,
    WorktreeSetupStageId, WorktreeSetupStageStatus,
};
use falq_types::{DomainError, StreamTopic};
use rusqlite::OptionalExtension;
use serde_json::{Map, Value, json};

use crate::AppState;

const DEFAULT_DIFF_MAX_BYTES: usize = 512 * 1024;
const GITHUB_API_BASE: &str = "https://api.github.com";
const WORKTREE_SETUP_DETAIL_MAX_LEN: usize = 200;
const WORKTREE_SETUP_TAIL_MAX_LEN: usize = 400;
const WORKTREE_SETUP_ERROR_MAX_LEN: usize = 1000;

fn cwd_param(params: &Value) -> String {
    params
        .get("cwd")
        .or_else(|| params.get("workspaceRoot"))
        .or_else(|| params.get("path"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_owned())
        })
}

fn str_param<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(val) = params.get(*key).and_then(Value::as_str) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn pr_number_param(params: &Value) -> Option<u64> {
    params
        .get("prNumber")
        .or_else(|| params.get("number"))
        .or_else(|| params.get("pullRequestNumber"))
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })
}

fn ms_to_iso_utc(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned())
}

fn non_blank_or(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    if raw.chars().count() <= max_chars {
        raw.to_owned()
    } else {
        raw.chars().take(max_chars).collect()
    }
}

fn fnv1a_hex(data: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in data.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn forge_provider_kind(forge: ForgeKind) -> &'static str {
    match forge {
        ForgeKind::GitHub => "github",
        ForgeKind::GitLab => "gitlab",
        ForgeKind::Bitbucket => "bitbucket",
        ForgeKind::Gitea => "gitea",
        ForgeKind::Forgejo => "forgejo",
        ForgeKind::Codeberg => "codeberg",
        ForgeKind::AzureDevOps => "azure-devops",
        ForgeKind::SourceHut => "sourcehut",
        ForgeKind::Unknown => "unknown",
    }
}

fn forge_display_name(forge: ForgeKind) -> &'static str {
    match forge {
        ForgeKind::GitHub => "GitHub",
        ForgeKind::GitLab => "GitLab",
        ForgeKind::Bitbucket => "Bitbucket",
        ForgeKind::Gitea => "Gitea",
        ForgeKind::Forgejo => "Forgejo",
        ForgeKind::Codeberg => "Codeberg",
        ForgeKind::AzureDevOps => "Azure DevOps",
        ForgeKind::SourceHut => "SourceHut",
        ForgeKind::Unknown => "Git",
    }
}

fn normalize_provider_kind(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase().replace('_', "-");
    let mut out = String::with_capacity(lower.len());
    for ch in lower.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' {
            out.push(ch);
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty()
        || !trimmed
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_lowercase)
    {
        "github".to_owned()
    } else if trimmed.len() > 64 {
        trimmed[..64].to_owned()
    } else {
        trimmed
    }
}

fn is_valid_review_merge_base(s: &str) -> bool {
    s == "HEAD"
        || (matches!(s.len(), 40 | 64)
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
}

fn extract_host_from_web_url(url: &str) -> String {
    url.strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .and_then(|rest| rest.split('/').next())
        .filter(|h| !h.trim().is_empty())
        .unwrap_or("github.com")
        .to_owned()
}

fn pr_state_from_github(pr: &Value) -> &'static str {
    if pr.get("merged_at").is_some_and(|v| !v.is_null()) {
        "merged"
    } else if pr.get("state").and_then(Value::as_str) == Some("closed") {
        "closed"
    } else {
        "open"
    }
}

fn map_github_actor(val: &Value) -> Option<Value> {
    let login = val.get("login").and_then(Value::as_str)?.trim();
    if login.is_empty() {
        return None;
    }
    let name = val
        .get("name")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_owned()))
        .unwrap_or(Value::Null);
    let avatar_url = val
        .get("avatar_url")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_owned()))
        .unwrap_or(Value::Null);
    let is_bot = val
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("bot"));
    Some(json!({
        "isBot": is_bot,
        "login": login,
        "name": name,
        "avatarUrl": avatar_url,
    }))
}

fn map_github_label(val: &Value) -> Option<Value> {
    let name = val.get("name").and_then(Value::as_str)?.trim();
    if name.is_empty() {
        return None;
    }
    let color = val
        .get("color")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_owned()))
        .unwrap_or(Value::Null);
    let description = val
        .get("description")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_owned()))
        .unwrap_or(Value::Null);
    Some(json!({
        "name": name,
        "color": color,
        "description": description,
    }))
}

fn map_github_check_status(run: &Value) -> &'static str {
    let status = run.get("status").and_then(Value::as_str).unwrap_or("");
    let conclusion = run.get("conclusion").and_then(Value::as_str).unwrap_or("");
    if status != "completed" {
        return "pending";
    }
    match conclusion {
        "success" => "success",
        "failure" | "timed_out" | "startup_failure" => "failure",
        "action_required" => "action-required",
        "skipped" | "stale" => "skipped",
        "cancelled" => "cancelled",
        "neutral" => "neutral",
        _ => "pending",
    }
}

async fn resolve_remote(cwd: &str) -> Option<ParsedRemoteUrl> {
    let url = git::run_git_text(Path::new(cwd), &["remote", "get-url", "origin"])
        .await
        .ok()?;
    parse_remote_url(&url)
}

async fn resolve_repo_key(params: &Value, cwd: &str) -> Option<String> {
    if let Some(explicit) = str_param(params, &["repoKey", "repository", "fullName", "repo"]) {
        return Some(explicit.to_owned());
    }
    resolve_remote(cwd).await.map(|r| r.full_name)
}

async fn resolve_project_title(
    state: &AppState,
    project_id: Option<&str>,
    cwd: &str,
    remote: Option<&ParsedRemoteUrl>,
) -> String {
    if let Some(pid) = project_id {
        let pid_owned = pid.to_owned();
        let db_name = state
            .store
            .read(move |conn| {
                conn.query_row(
                    "SELECT name FROM projects WHERE project_id = ?1",
                    [pid_owned],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(Into::into)
            })
            .await
            .unwrap_or(None);
        if let Some(name) = db_name
            && !name.trim().is_empty()
        {
            return name.trim().to_owned();
        }
    }
    if let Some(r) = remote
        && !r.repo.trim().is_empty()
    {
        return r.repo.trim().to_owned();
    }
    Path::new(cwd)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_owned())
        .unwrap_or_else(|| "workspace".to_owned())
}

async fn resolve_github_token(state: &AppState) -> Option<String> {
    for key in ["github.token", "GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(tok) = state.store.get_secret(key).await
            && !tok.trim().is_empty()
        {
            return Some(tok);
        }
    }
    for key in ["GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(tok) = std::env::var(key)
            && !tok.trim().is_empty()
        {
            return Some(tok);
        }
    }
    None
}

async fn resolve_routing_identity(
    state: &AppState,
    params: &Value,
    cwd: &str,
) -> (String, String, String, String, Option<ParsedRemoteUrl>) {
    let remote = resolve_remote(cwd).await;
    let host = str_param(params, &["host"])
        .map(str::to_owned)
        .or_else(|| remote.as_ref().map(|r| r.host.clone()))
        .unwrap_or_else(|| "github.com".to_owned());
    let provider = remote
        .as_ref()
        .map(|r| forge_provider_kind(r.forge).to_owned())
        .unwrap_or_else(|| "github".to_owned());
    let trackers = state
        .scm
        .forge
        .list_issue_trackers()
        .await
        .unwrap_or_default();
    let matched_account = trackers
        .iter()
        .find(|t| t.connected && normalize_provider_kind(&t.kind) == provider)
        .map(|t| t.id.clone());
    let has_token = resolve_github_token(state).await.is_some();
    let account_id = matched_account.unwrap_or_else(|| {
        if has_token {
            "github-token".to_owned()
        } else {
            "default".to_owned()
        }
    });
    let viewer = if has_token && provider == "github" {
        match fetch_github_json(state, "/user").await {
            Ok((val, _)) => val
                .get("login")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            Err(_) => None,
        }
    } else {
        None
    };
    let viewer = match viewer {
        Some(v) => v,
        None => git::run_git_text(Path::new(cwd), &["config", "user.name"])
            .await
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| remote.as_ref().map(|r| non_blank_or(&r.owner, "local")))
            .unwrap_or_else(|| "local".to_owned()),
    };
    (account_id, host, provider, viewer, remote)
}

async fn tracker_accounts_json(state: &AppState) -> Vec<Value> {
    let trackers = state
        .scm
        .forge
        .list_issue_trackers()
        .await
        .unwrap_or_default();
    let mut accounts: Vec<Value> = trackers
        .into_iter()
        .map(|t| {
            json!({
                "id": t.id,
                "kind": t.kind,
                "displayName": t.display_name,
                "baseUrl": t.base_url,
                "connected": t.connected,
            })
        })
        .collect();
    if resolve_github_token(state).await.is_some()
        && !accounts
            .iter()
            .any(|a| a.get("kind").and_then(Value::as_str) == Some("github"))
    {
        accounts.push(json!({
            "id": "github-token",
            "kind": "github",
            "displayName": "GitHub",
            "baseUrl": "https://github.com",
            "connected": true,
        }));
    }
    accounts
}

async fn fetch_github_json(state: &AppState, api_path: &str) -> Result<(Value, bool), String> {
    let token = resolve_github_token(state).await;
    let url = format!("{GITHUB_API_BASE}{api_path}");
    let cache_key = format!("gh:{api_path}");
    state
        .scm
        .forge
        .get_json_etag_cached(&cache_key, &url, token.as_deref())
        .await
        .map_err(|e| e.to_string())
}

fn parse_numstat_counts(raw: &str) -> Vec<(String, u32, u32)> {
    let mut files = Vec::new();
    for line in raw.lines().filter(|l| !l.trim().is_empty()) {
        let mut parts = line.splitn(3, '\t');
        let Some(add_s) = parts.next() else {
            continue;
        };
        let Some(del_s) = parts.next() else {
            continue;
        };
        let Some(path) = parts.next() else {
            continue;
        };
        let additions = add_s.parse::<u32>().unwrap_or(0);
        let deletions = del_s.parse::<u32>().unwrap_or(0);
        files.push((path.to_owned(), additions, deletions));
    }
    files
}

fn parse_name_status_map(raw: &str) -> BTreeMap<String, (&'static str, Option<String>)> {
    let mut map = BTreeMap::new();
    for line in raw.lines().filter(|l| !l.trim().is_empty()) {
        let parts: Vec<&str> = line.split('\t').collect();
        let Some(code) = parts.first().copied() else {
            continue;
        };
        if code.starts_with('R') && parts.len() >= 3 {
            let ct = if code == "R100" {
                "rename-pure"
            } else {
                "rename-changed"
            };
            map.insert(parts[2].to_owned(), (ct, Some(parts[1].to_owned())));
        } else if let Some(path) = parts.get(1) {
            let ct = match code.chars().next() {
                Some('A') => "new",
                Some('D') => "deleted",
                _ => "change",
            };
            map.insert((*path).to_owned(), (ct, None));
        }
    }
    map
}

fn normalize_numstat_path(raw: &str) -> String {
    if let (Some(open), Some(close)) = (raw.find('{'), raw.find('}'))
        && open < close
    {
        let inner = &raw[open + 1..close];
        if let Some((_, new_part)) = inner.split_once(" => ") {
            return format!("{}{new_part}{}", &raw[..open], &raw[close + 1..]);
        }
    }
    if let Some((_, new_part)) = raw.split_once(" => ") {
        new_part.to_owned()
    } else {
        raw.to_owned()
    }
}

fn parse_review_file_stats(
    numstat_raw: &str,
    name_status_raw: &str,
    untracked_paths: &[String],
    include_fingerprints: bool,
    diff_text: &str,
) -> Vec<Value> {
    let status_map = parse_name_status_map(name_status_raw);
    let mut seen = BTreeSet::new();
    let mut files = Vec::new();
    for (raw_path, additions, deletions) in parse_numstat_counts(numstat_raw) {
        let path = normalize_numstat_path(&raw_path);
        let lookup = status_map
            .get(&raw_path)
            .or_else(|| status_map.get(&path))
            .cloned();
        let (change_type, previous_path) = lookup.unwrap_or(("change", None));
        seen.insert(path.clone());
        let mut obj = Map::new();
        obj.insert("path".to_owned(), json!(path));
        obj.insert(
            "previousPath".to_owned(),
            previous_path.map(Value::String).unwrap_or(Value::Null),
        );
        obj.insert("changeType".to_owned(), json!(change_type));
        obj.insert("additions".to_owned(), json!(additions));
        obj.insert("deletions".to_owned(), json!(deletions));
        if include_fingerprints {
            let fp_seed = format!("{path}:{additions}:{deletions}:{}", fnv1a_hex(diff_text));
            obj.insert("fingerprint".to_owned(), json!(fnv1a_hex(&fp_seed)));
        }
        files.push(Value::Object(obj));
    }
    for untracked in untracked_paths {
        if seen.contains(untracked) {
            continue;
        }
        let mut obj = Map::new();
        obj.insert("path".to_owned(), json!(untracked));
        obj.insert("previousPath".to_owned(), Value::Null);
        obj.insert("changeType".to_owned(), json!("new"));
        obj.insert("additions".to_owned(), json!(0));
        obj.insert("deletions".to_owned(), json!(0));
        if include_fingerprints {
            obj.insert("fingerprint".to_owned(), json!(fnv1a_hex(untracked)));
        }
        files.push(Value::Object(obj));
    }
    files
}

fn truncate_utf8(input: &str, max_bytes: usize) -> (String, bool) {
    if input.len() <= max_bytes {
        return (input.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (input[..end].to_owned(), true)
}

async fn resolve_default_base_ref(repo_dir: &Path) -> Option<String> {
    if let Ok(origin_head) =
        git::run_git_text(repo_dir, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).await
    {
        let trimmed = origin_head.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    for candidate in ["origin/main", "origin/master", "main", "master"] {
        if git::run_git_text(repo_dir, &["rev-parse", "--verify", candidate])
            .await
            .is_ok()
        {
            return Some(candidate.to_owned());
        }
    }
    None
}

struct DiffSourceRequest<'a> {
    cwd: &'a str,
    kind: &'a str,
    base_ref: Option<&'a str>,
    head_ref: Option<&'a str>,
    merge_base_hint: Option<&'a str>,
    commit_sha: Option<&'a str>,
    ignore_whitespace: bool,
    tracked_only: bool,
    metadata_only: bool,
    include_fingerprints: bool,
    file_filter: Option<&'a str>,
    max_bytes: usize,
}

async fn build_review_diff_source(req: DiffSourceRequest<'_>) -> Value {
    let repo_dir = Path::new(req.cwd);
    let has_head = git::run_git_text(repo_dir, &["rev-parse", "--verify", "HEAD"])
        .await
        .is_ok();

    let (id, title, effective_base, effective_head, merge_base_out, commit_subject, numstat_raw, name_status_raw, patch_raw, untracked) =
        match req.kind {
            "commit" => {
                let sha = req.commit_sha.unwrap_or("HEAD");
                let subject = git::run_git_text(repo_dir, &["log", "-1", "--format=%s", sha])
                    .await
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                let mut ns_args = vec!["show", "--numstat", "-M", "--format=", sha];
                let mut st_args = vec!["show", "--name-status", "-M", "--format=", sha];
                let mut df_args = vec!["show", "--patch", "-M", "--format=", sha];
                if req.ignore_whitespace {
                    ns_args.push("-w");
                    st_args.push("-w");
                    df_args.push("-w");
                }
                if let Some(f) = req.file_filter {
                    ns_args.push("--");
                    ns_args.push(f);
                    st_args.push("--");
                    st_args.push(f);
                    df_args.push("--");
                    df_args.push(f);
                }
                let ns = git::run_git_text(repo_dir, &ns_args)
                    .await
                    .unwrap_or_default();
                let st = git::run_git_text(repo_dir, &st_args)
                    .await
                    .unwrap_or_default();
                let patch = if req.metadata_only {
                    String::new()
                } else {
                    git::run_git_text(repo_dir, &df_args)
                        .await
                        .unwrap_or_default()
                };
                let short_sha: String = sha.chars().take(7).collect();
                (
                    format!("commit:{sha}"),
                    subject
                        .clone()
                        .unwrap_or_else(|| format!("Commit {short_sha}")),
                    None,
                    Some(sha.to_owned()),
                    None,
                    subject,
                    ns,
                    st,
                    patch,
                    Vec::new(),
                )
            }
            "branch-range" => {
                let resolved_base = match req.base_ref {
                    Some(b) => Some(b.to_owned()),
                    None => resolve_default_base_ref(repo_dir).await,
                };
                let head_label = req.head_ref.unwrap_or("HEAD").to_owned();
                let merge_base = match (req.merge_base_hint, resolved_base.as_deref()) {
                    (Some(mb), _) if is_valid_review_merge_base(mb) => Some(mb.to_owned()),
                    (_, Some(b)) if has_head => git::run_git_text(
                        repo_dir,
                        &["merge-base", b, &head_label],
                    )
                    .await
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| is_valid_review_merge_base(s)),
                    _ => None,
                };
                let range_spec = match (&merge_base, resolved_base.as_deref()) {
                    (Some(mb), _) => Some(format!("{mb}..{head_label}")),
                    (None, Some(b)) => Some(format!("{b}..{head_label}")),
                    (None, None) => None,
                };
                let (ns, st, patch) = if let Some(ref r) = range_spec {
                    let mut ns_args = vec!["diff", "--numstat", "-M", r.as_str()];
                    let mut st_args = vec!["diff", "--name-status", "-M", r.as_str()];
                    let mut df_args = vec!["diff", "-M", r.as_str()];
                    if req.ignore_whitespace {
                        ns_args.push("-w");
                        st_args.push("-w");
                        df_args.push("-w");
                    }
                    if let Some(f) = req.file_filter {
                        ns_args.push("--");
                        ns_args.push(f);
                        st_args.push("--");
                        st_args.push(f);
                        df_args.push("--");
                        df_args.push(f);
                    }
                    let ns = git::run_git_text(repo_dir, &ns_args)
                        .await
                        .unwrap_or_default();
                    let st = git::run_git_text(repo_dir, &st_args)
                        .await
                        .unwrap_or_default();
                    let patch = if req.metadata_only {
                        String::new()
                    } else {
                        git::run_git_text(repo_dir, &df_args)
                            .await
                            .unwrap_or_default()
                    };
                    (ns, st, patch)
                } else {
                    (String::new(), String::new(), String::new())
                };
                (
                    "branch-range".to_owned(),
                    "Branch changes".to_owned(),
                    resolved_base,
                    Some(head_label),
                    merge_base,
                    None,
                    ns,
                    st,
                    patch,
                    Vec::new(),
                )
            }
            _ => {
                let mut ns_args = vec!["diff", "--numstat", "-M"];
                let mut st_args = vec!["diff", "--name-status", "-M"];
                let mut df_args = vec!["diff", "-M"];
                if has_head {
                    ns_args.push("HEAD");
                    st_args.push("HEAD");
                    df_args.push("HEAD");
                }
                if req.ignore_whitespace {
                    ns_args.push("-w");
                    st_args.push("-w");
                    df_args.push("-w");
                }
                if let Some(f) = req.file_filter {
                    ns_args.push("--");
                    ns_args.push(f);
                    st_args.push("--");
                    st_args.push(f);
                    df_args.push("--");
                    df_args.push(f);
                }
                let ns = git::run_git_text(repo_dir, &ns_args)
                    .await
                    .unwrap_or_default();
                let st = git::run_git_text(repo_dir, &st_args)
                    .await
                    .unwrap_or_default();
                let patch = if req.metadata_only {
                    String::new()
                } else {
                    git::run_git_text(repo_dir, &df_args)
                        .await
                        .unwrap_or_default()
                };
                let untracked = if req.tracked_only {
                    Vec::new()
                } else {
                    match git::status(repo_dir).await {
                        Ok(git_st) => git_st
                            .entries
                            .into_iter()
                            .filter(|e| e.untracked)
                            .filter(|e| req.file_filter.is_none_or(|f| e.path == f))
                            .map(|e| e.path)
                            .collect(),
                        Err(_) => Vec::new(),
                    }
                };
                (
                    "working-tree".to_owned(),
                    "Working tree changes".to_owned(),
                    if has_head {
                        Some("HEAD".to_owned())
                    } else {
                        None
                    },
                    None,
                    None,
                    None,
                    ns,
                    st,
                    patch,
                    untracked,
                )
            }
        };

    let (diff, truncated) = truncate_utf8(&patch_raw, req.max_bytes);
    let diff_hash = fnv1a_hex(&if req.metadata_only {
        format!("{numstat_raw}|{name_status_raw}")
    } else {
        diff.clone()
    });
    let files = parse_review_file_stats(
        &numstat_raw,
        &name_status_raw,
        &untracked,
        req.include_fingerprints,
        &diff,
    );

    let mut obj = Map::new();
    obj.insert("id".to_owned(), json!(id));
    obj.insert("kind".to_owned(), json!(req.kind));
    obj.insert("title".to_owned(), json!(title));
    if let Some(subj) = commit_subject {
        obj.insert("commitSubject".to_owned(), json!(subj));
    }
    obj.insert(
        "baseRef".to_owned(),
        effective_base.map(Value::String).unwrap_or(Value::Null),
    );
    obj.insert(
        "headRef".to_owned(),
        effective_head.map(Value::String).unwrap_or(Value::Null),
    );
    if let Some(mb) = merge_base_out {
        obj.insert("mergeBase".to_owned(), json!(mb));
    }
    obj.insert("diff".to_owned(), json!(diff));
    obj.insert("diffHash".to_owned(), json!(diff_hash));
    obj.insert("truncated".to_owned(), json!(truncated));
    if req.metadata_only {
        obj.insert("patchesDeferred".to_owned(), json!(true));
    }
    obj.insert("files".to_owned(), json!(files));
    Value::Object(obj)
}

async fn build_vcs_status_parts(cwd: &str, omit_files: bool) -> (Value, Value) {
    let repo_dir = Path::new(cwd);
    let remote_info = resolve_remote(cwd).await;
    let source_control_provider = remote_info.as_ref().map(|r| {
        json!({
            "kind": forge_provider_kind(r.forge),
            "name": forge_display_name(r.forge),
            "baseUrl": r.web_url,
        })
    });

    match git::status(repo_dir).await {
        Ok(st) => {
            let dirty = !st.entries.is_empty();
            let has_head = st.head_oid.is_some();
            let numstat_args: Vec<&str> = if has_head {
                vec!["diff", "--numstat", "HEAD"]
            } else {
                vec!["diff", "--numstat"]
            };
            let numstat_raw = git::run_git_text(repo_dir, &numstat_args)
                .await
                .unwrap_or_default();
            let mut stats_by_path: BTreeMap<String, (u32, u32)> = BTreeMap::new();
            for (path, add, del) in parse_numstat_counts(&numstat_raw) {
                stats_by_path.insert(path, (add, del));
            }

            let mut total_insertions: u64 = 0;
            let mut total_deletions: u64 = 0;
            let mut wt_files = Vec::new();
            let mut digest_seed = String::new();
            for entry in &st.entries {
                if entry.path.trim().is_empty() {
                    continue;
                }
                let (ins, del) = stats_by_path.get(&entry.path).copied().unwrap_or((0, 0));
                total_insertions = total_insertions.saturating_add(u64::from(ins));
                total_deletions = total_deletions.saturating_add(u64::from(del));
                digest_seed.push_str(&entry.path);
                digest_seed.push(':');
                digest_seed.push_str(&ins.to_string());
                digest_seed.push(',');
                digest_seed.push_str(&del.to_string());
                digest_seed.push('\n');
                wt_files.push(json!({
                    "path": entry.path,
                    "insertions": ins,
                    "deletions": del,
                }));
            }
            let file_count = wt_files.len();
            let mut working_tree = Map::new();
            if !st.repo_root.trim().is_empty() {
                working_tree.insert("rootPath".to_owned(), json!(st.repo_root));
            }
            working_tree.insert(
                "files".to_owned(),
                if omit_files {
                    json!([])
                } else {
                    json!(wt_files)
                },
            );
            if omit_files {
                working_tree.insert("filesOmitted".to_owned(), json!(true));
            }
            working_tree.insert("fileCount".to_owned(), json!(file_count));
            working_tree.insert("filesDigest".to_owned(), json!(fnv1a_hex(&digest_seed)));
            working_tree.insert("insertions".to_owned(), json!(total_insertions));
            working_tree.insert("deletions".to_owned(), json!(total_deletions));

            let mut local = Map::new();
            local.insert("isRepo".to_owned(), json!(true));
            if let Some(scp) = source_control_provider {
                local.insert("sourceControlProvider".to_owned(), scp);
            }
            local.insert("hasPrimaryRemote".to_owned(), json!(remote_info.is_some()));
            local.insert(
                "isDefaultRef".to_owned(),
                json!(matches!(st.branch.as_deref(), Some("main" | "master"))),
            );
            local.insert(
                "refName".to_owned(),
                st.branch
                    .filter(|s| !s.trim().is_empty())
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );
            if let Some(sha) = st.head_oid.filter(|s| !s.trim().is_empty()) {
                local.insert("headSha".to_owned(), json!(sha));
            }
            local.insert("hasWorkingTreeChanges".to_owned(), json!(dirty));
            local.insert("workingTree".to_owned(), Value::Object(working_tree));

            let remote = json!({
                "hasUpstream": st.upstream.is_some(),
                "aheadCount": st.ahead,
                "behindCount": st.behind,
                "pr": Value::Null,
            });
            (Value::Object(local), remote)
        }
        Err(_) => {
            let local = json!({
                "isRepo": false,
                "hasPrimaryRemote": false,
                "isDefaultRef": false,
                "refName": Value::Null,
                "hasWorkingTreeChanges": false,
                "workingTree": {
                    "files": [],
                    "fileCount": 0,
                    "insertions": 0,
                    "deletions": 0,
                },
            });
            let remote = json!({
                "hasUpstream": false,
                "aheadCount": 0,
                "behindCount": 0,
                "pr": Value::Null,
            });
            (local, remote)
        }
    }
}

async fn build_vcs_branch_json(cwd: &str) -> Value {
    match git::status(Path::new(cwd)).await {
        Ok(st) => json!({
            "refName": st.branch,
            "isRepo": true,
        }),
        Err(_) => json!({
            "refName": Value::Null,
            "isRepo": false,
        }),
    }
}

fn map_worktree_setup_snapshot(snap: WorktreeSetupSnapshot, include_project_check: bool) -> Value {
    let phase = match snap.phase {
        WorktreeSetupPhase::Running => "running",
        WorktreeSetupPhase::Done => "done",
        WorktreeSetupPhase::Failed => "failed",
        WorktreeSetupPhase::Cancelled => "cancelled",
    };
    let mut stages = Vec::new();
    let mut earliest_start_ms = snap.updated_at_ms;
    for stage in snap.stages {
        let id = match stage.id {
            WorktreeSetupStageId::Prepare => {
                if !include_project_check {
                    continue;
                }
                "check-project"
            }
            WorktreeSetupStageId::Fetch => "fetch",
            WorktreeSetupStageId::Checkout => "checkout",
            WorktreeSetupStageId::Submodules => "submodules",
            WorktreeSetupStageId::SetupScript => "setup-script",
            WorktreeSetupStageId::Agent => "agent",
        };
        if let Some(ms) = stage.started_at_ms
            && ms < earliest_start_ms
        {
            earliest_start_ms = ms;
        }
        let status = match stage.status {
            WorktreeSetupStageStatus::Pending => "pending",
            WorktreeSetupStageStatus::Running => "running",
            WorktreeSetupStageStatus::Done => "done",
            WorktreeSetupStageStatus::Skipped | WorktreeSetupStageStatus::Cancelled => "skipped",
            WorktreeSetupStageStatus::Failed => "failed",
        };
        let tail: Vec<String> = stage
            .tail_lines
            .into_iter()
            .map(|line| truncate_chars(&line, WORKTREE_SETUP_TAIL_MAX_LEN))
            .collect();
        stages.push(json!({
            "id": id,
            "status": status,
            "startedAt": stage.started_at_ms.map(ms_to_iso_utc),
            "endedAt": stage.ended_at_ms.map(ms_to_iso_utc),
            "percent": stage.percent.map(|p| p.min(100)),
            "detail": stage.detail.map(|d| truncate_chars(&d, WORKTREE_SETUP_DETAIL_MAX_LEN)),
            "tail": tail,
        }));
    }
    let ended_at = match snap.phase {
        WorktreeSetupPhase::Running => Value::Null,
        WorktreeSetupPhase::Done | WorktreeSetupPhase::Failed | WorktreeSetupPhase::Cancelled => {
            json!(ms_to_iso_utc(snap.updated_at_ms))
        }
    };
    json!({
        "threadId": non_blank_or(&snap.thread_id, "unknown"),
        "phase": phase,
        "startedAt": ms_to_iso_utc(earliest_start_ms),
        "endedAt": ended_at,
        "branch": snap.branch.filter(|s| !s.trim().is_empty()),
        "baseRef": snap.base_ref.filter(|s| !s.trim().is_empty()),
        "worktreePath": snap.worktree_path.filter(|s| !s.trim().is_empty()),
        "setupScript": Value::Null,
        "stages": stages,
        "error": snap.error.map(|e| truncate_chars(&e, WORKTREE_SETUP_ERROR_MAX_LEN)),
        "sequence": snap.sequence,
    })
}

fn map_project_clone_snapshot(snap: ProjectCloneSnapshot) -> Value {
    let status_lower = snap.status.to_ascii_lowercase();
    let phase = match status_lower.as_str() {
        "done" | "completed" | "succeeded" => "done",
        "failed" | "error" => "failed",
        "cancelled" | "canceled" => "cancelled",
        _ => "running",
    };
    let stage = match status_lower.as_str() {
        "counting" => "counting",
        "receiving" => "receiving",
        "resolving" => "resolving",
        "checkout" | "done" | "completed" => "checkout",
        _ => "connecting",
    };
    let ts = ms_to_iso_utc(snap.updated_at_ms);
    let ended_at = if phase == "running" {
        Value::Null
    } else {
        json!(ts)
    };
    let error = if phase == "failed" {
        snap.message
            .as_deref()
            .map(|m| truncate_chars(m, 1000))
            .map(Value::String)
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    json!({
        "projectId": non_blank_or(&snap.job_id, "clone"),
        "remoteUrl": non_blank_or(&snap.url, "unknown"),
        "destinationPath": non_blank_or(&snap.target_dir, "."),
        "repository": Value::Null,
        "phase": phase,
        "stage": stage,
        "percent": snap.percent.map(|p| p.min(100)),
        "detail": snap.message.map(|m| truncate_chars(&m, 200)),
        "error": error,
        "startedAt": ts,
        "endedAt": ended_at,
        "sequence": snap.updated_at_ms.max(0) as u64,
    })
}

async fn query_pr_linked_threads(
    state: &AppState,
    repo_key: Option<&str>,
    pr_number: Option<u64>,
) -> Vec<Value> {
    let rk = repo_key.map(str::to_owned);
    state
        .store
        .read(move |conn| {
            let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
                let thread_id: String = r.get(0)?;
                let project_id: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
                let title: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
                let archived_at_ms: i64 = r.get::<_, Option<i64>>(3)?.unwrap_or(0);
                let settled: i64 = r.get::<_, Option<i64>>(4)?.unwrap_or(0);
                let archived_at = if archived_at_ms > 0 {
                    Value::String(ms_to_iso_utc(archived_at_ms))
                } else {
                    Value::Null
                };
                Ok(json!({
                    "id": non_blank_or(&thread_id, "unknown"),
                    "projectId": non_blank_or(&project_id, "default"),
                    "title": title,
                    "archivedAt": archived_at,
                    "settled": settled != 0,
                }))
            };
            match (rk, pr_number) {
                (Some(r_key), Some(num)) => {
                    let mut stmt = conn.prepare(
                        "SELECT l.thread_id, t.project_id, t.title, t.archived_at_ms, t.settled
                         FROM scm_pr_linked_threads l
                         LEFT JOIN threads t ON t.thread_id = l.thread_id
                         WHERE l.repo_key = ?1 AND l.pr_number = ?2
                         ORDER BY l.created_at_ms DESC",
                    )?;
                    let rows = stmt
                        .query_map(rusqlite::params![r_key, num as i64], map_row)?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                }
                (Some(r_key), None) => {
                    let mut stmt = conn.prepare(
                        "SELECT l.thread_id, t.project_id, t.title, t.archived_at_ms, t.settled
                         FROM scm_pr_linked_threads l
                         LEFT JOIN threads t ON t.thread_id = l.thread_id
                         WHERE l.repo_key = ?1
                         ORDER BY l.created_at_ms DESC",
                    )?;
                    let rows = stmt
                        .query_map([r_key], map_row)?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                }
                (None, _) => {
                    let mut stmt = conn.prepare(
                        "SELECT l.thread_id, t.project_id, t.title, t.archived_at_ms, t.settled
                         FROM scm_pr_linked_threads l
                         LEFT JOIN threads t ON t.thread_id = l.thread_id
                         ORDER BY l.created_at_ms DESC LIMIT 100",
                    )?;
                    let rows = stmt
                        .query_map([], map_row)?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                }
            }
        })
        .await
        .unwrap_or_default()
}

async fn query_all_issues_filtered(state: &AppState, repo_key: Option<&str>) -> Vec<Value> {
    let rk = repo_key.map(str::to_owned);
    state
        .store
        .read(move |conn| {
            let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
                let raw_labels: String = r.get(8)?;
                let labels: Vec<String> = serde_json::from_str(&raw_labels).unwrap_or_default();
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "tracker_id": r.get::<_, String>(1)?,
                    "repo_key": r.get::<_, String>(2)?,
                    "number": r.get::<_, i64>(3)? as u64,
                    "title": r.get::<_, String>(4)?,
                    "body": r.get::<_, Option<String>>(5)?,
                    "state": r.get::<_, String>(6)?,
                    "author": r.get::<_, String>(7)?,
                    "labels": labels,
                    "html_url": r.get::<_, Option<String>>(9)?,
                    "updated_at_ms": r.get::<_, i64>(10)?,
                }))
            };
            if let Some(r_key) = rk {
                let mut stmt = conn.prepare(
                    "SELECT id, tracker_id, repo_key, number, title, body, state, author, labels_json, html_url, updated_at_ms
                     FROM scm_issues WHERE repo_key = ?1 ORDER BY number DESC",
                )?;
                let rows = stmt
                    .query_map([r_key], map_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            } else {
                let mut stmt = conn.prepare(
                    "SELECT id, tracker_id, repo_key, number, title, body, state, author, labels_json, html_url, updated_at_ms
                     FROM scm_issues ORDER BY updated_at_ms DESC LIMIT 200",
                )?;
                let rows = stmt
                    .query_map([], map_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            }
        })
        .await
        .unwrap_or_default()
}

fn map_issue_to_contract(
    row: &Value,
    default_host: &str,
    default_tracker: &str,
    project_id: &str,
    project_title: &str,
    include_project_fields: bool,
) -> Value {
    let number = row.get("number").and_then(Value::as_u64).unwrap_or(1);
    let key = number.to_string();
    let display_key = format!("#{number}");
    let scope = row
        .get("repo_key")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("workspace");
    let title = row
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Untitled issue");
    let raw_url = row
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let host = raw_url
        .map(extract_host_from_web_url)
        .unwrap_or_else(|| default_host.to_owned());
    let url = raw_url
        .map(str::to_owned)
        .unwrap_or_else(|| format!("https://{host}/{scope}/issues/{number}"));
    let raw_state = row
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("open")
        .trim();
    let category = if raw_state.eq_ignore_ascii_case("closed")
        || raw_state.eq_ignore_ascii_case("done")
        || raw_state.eq_ignore_ascii_case("completed")
    {
        "closed"
    } else {
        "open"
    };
    let updated_ms = row
        .get("updated_at_ms")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let updated_at = ms_to_iso_utc(updated_ms);
    let closed_at = if category == "closed" {
        Value::String(updated_at.clone())
    } else {
        Value::Null
    };
    let author = row
        .get("author")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|login| {
            json!({
                "login": login,
                "name": Value::Null,
                "avatarUrl": Value::Null,
            })
        })
        .unwrap_or(Value::Null);
    let labels: Vec<Value> = row
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|name| json!({ "name": name, "color": Value::Null }))
                .collect()
        })
        .unwrap_or_default();

    let mut obj = Map::new();
    obj.insert(
        "tracker".to_owned(),
        json!(normalize_provider_kind(default_tracker)),
    );
    obj.insert("host".to_owned(), json!(non_blank_or(&host, "github.com")));
    obj.insert("scope".to_owned(), json!(scope));
    obj.insert("key".to_owned(), json!(key));
    obj.insert("displayKey".to_owned(), json!(display_key));
    obj.insert("title".to_owned(), json!(title));
    obj.insert("url".to_owned(), json!(url));
    obj.insert("author".to_owned(), author);
    obj.insert(
        "state".to_owned(),
        json!({ "category": category, "name": non_blank_or(raw_state, category) }),
    );
    obj.insert("createdAt".to_owned(), json!(updated_at));
    obj.insert("updatedAt".to_owned(), json!(updated_at));
    obj.insert("closedAt".to_owned(), closed_at);
    obj.insert("assignees".to_owned(), json!([]));
    obj.insert("labels".to_owned(), json!(labels));
    obj.insert("commentCount".to_owned(), json!(0));
    if include_project_fields {
        obj.insert("projectId".to_owned(), json!(project_id));
        obj.insert("projectTitle".to_owned(), json!(project_title));
    }
    Value::Object(obj)
}

fn map_tracker_connection(t: IssueTrackerConnection) -> Value {
    let tracker = normalize_provider_kind(&t.kind);
    let host = t
        .base_url
        .as_deref()
        .map(extract_host_from_web_url)
        .unwrap_or_else(|| format!("{tracker}.com"));
    json!({
        "tracker": tracker,
        "displayName": non_blank_or(&t.display_name, &tracker),
        "host": host,
        "scopeNoun": if tracker == "linear" { "team" } else { "project" },
        "credential": {
            "label": "API token",
            "helpUrl": Value::Null,
        },
        "connected": t.connected,
        "account": Value::Null,
        "detail": Value::Null,
        "scopes": [],
    })
}

fn parse_frontmatter_list(raw: &str) -> Vec<String> {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(|s| s.trim().trim_matches('"').trim_matches('\'').trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn parse_issue_template(rel_path: &str, filename: &str, content: &str) -> Value {
    let mut name = filename
        .trim_end_matches(".md")
        .trim_end_matches(".yml")
        .trim_end_matches(".yaml")
        .to_owned();
    let mut about = String::new();
    let mut title = String::new();
    let mut labels = Vec::new();
    let mut assignees = Vec::new();
    let mut body = content.to_owned();

    if let Some(after_open) = content.strip_prefix("---\n")
        && let Some((fm, rest)) = after_open.split_once("\n---\n")
    {
        for line in fm.lines() {
            let Some((k, v)) = line.split_once(':') else {
                continue;
            };
            let val = v.trim().trim_matches('"').trim_matches('\'');
            match k.trim() {
                "name" if !val.is_empty() => name = val.to_owned(),
                "about" | "description" => about = val.to_owned(),
                "title" => title = val.to_owned(),
                "labels" => labels = parse_frontmatter_list(v),
                "assignees" => assignees = parse_frontmatter_list(v),
                _ => {}
            }
        }
        body = rest.to_owned();
    }

    json!({
        "key": non_blank_or(rel_path, filename),
        "name": non_blank_or(&name, filename),
        "about": about,
        "title": title,
        "body": body,
        "labels": labels,
        "assignees": assignees,
    })
}

fn scan_issue_templates(cwd: &str) -> Vec<Value> {
    let root = Path::new(cwd);
    let dirs = [
        ".github/ISSUE_TEMPLATE",
        ".gitea/ISSUE_TEMPLATE",
        ".gitlab/issue_templates",
    ];
    let mut templates = Vec::new();
    for rel_dir in dirs {
        let dir = root.join(rel_dir);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if name.eq_ignore_ascii_case("config.yml") || name.eq_ignore_ascii_case("config.yaml") {
                continue;
            }
            let content = std::fs::read_to_string(&path).unwrap_or_default();
            let rel_path = format!("{rel_dir}/{name}");
            templates.push(parse_issue_template(&rel_path, name, &content));
        }
    }
    templates.sort_by(|a, b| {
        a.get("key")
            .and_then(Value::as_str)
            .cmp(&b.get("key").and_then(Value::as_str))
    });
    templates
}

fn map_github_pr_preview(pr: &Value, project_id: &str, repository: &str) -> Value {
    let number = pr.get("number").and_then(Value::as_u64).unwrap_or(1).max(1);
    let created_at = pr
        .get("created_at")
        .and_then(Value::as_str)
        .unwrap_or("1970-01-01T00:00:00Z");
    let updated_at = pr
        .get("updated_at")
        .and_then(Value::as_str)
        .unwrap_or(created_at);
    let author = pr
        .get("user")
        .and_then(map_github_actor)
        .unwrap_or(Value::Null);
    json!({
        "projectId": project_id,
        "repository": repository,
        "number": number,
        "title": non_blank_or(pr.get("title").and_then(Value::as_str).unwrap_or(""), "Untitled"),
        "url": non_blank_or(pr.get("html_url").or_else(|| pr.get("url")).and_then(Value::as_str).unwrap_or(""), "https://github.com"),
        "author": author,
        "state": pr_state_from_github(pr),
        "isDraft": pr.get("draft").and_then(Value::as_bool).unwrap_or(false),
        "createdAt": created_at,
        "updatedAt": updated_at,
    })
}

fn map_github_pr_summary(pr: &Value, project_id: &str, repository: &str, provider: &str) -> Value {
    let number = pr.get("number").and_then(Value::as_u64).unwrap_or(1).max(1);
    let created_at = pr
        .get("created_at")
        .and_then(Value::as_str)
        .unwrap_or("1970-01-01T00:00:00Z");
    let updated_at = pr
        .get("updated_at")
        .and_then(Value::as_str)
        .unwrap_or(created_at);
    let author = pr
        .get("user")
        .and_then(map_github_actor)
        .unwrap_or(Value::Null);
    json!({
        "provider": normalize_provider_kind(provider),
        "projectId": project_id,
        "repository": repository,
        "number": number,
        "title": non_blank_or(pr.get("title").and_then(Value::as_str).unwrap_or(""), "Untitled"),
        "url": non_blank_or(pr.get("html_url").or_else(|| pr.get("url")).and_then(Value::as_str).unwrap_or(""), "https://github.com"),
        "state": pr_state_from_github(pr),
        "isDraft": pr.get("draft").and_then(Value::as_bool).unwrap_or(false),
        "headBranch": non_blank_or(pr.pointer("/head/ref").and_then(Value::as_str).unwrap_or(""), "HEAD"),
        "baseBranch": non_blank_or(pr.pointer("/base/ref").and_then(Value::as_str).unwrap_or(""), "main"),
        "closedAt": pr.get("closed_at").cloned().unwrap_or(Value::Null),
        "mergedAt": pr.get("merged_at").cloned().unwrap_or(Value::Null),
        "updatedAt": updated_at,
        "author": author,
        "additions": pr.get("additions").and_then(Value::as_u64).unwrap_or(0),
        "deletions": pr.get("deletions").and_then(Value::as_u64).unwrap_or(0),
        "changedFiles": pr.get("changed_files").and_then(Value::as_u64).unwrap_or(0),
    })
}

fn map_github_pr_detail(
    pr: &Value,
    project_id: &str,
    project_title: &str,
    workspace_root: &str,
    repository: &str,
    provider: &str,
) -> Value {
    let number = pr.get("number").and_then(Value::as_u64).unwrap_or(1).max(1);
    let created_at = pr
        .get("created_at")
        .and_then(Value::as_str)
        .unwrap_or("1970-01-01T00:00:00Z");
    let updated_at = pr
        .get("updated_at")
        .and_then(Value::as_str)
        .unwrap_or(created_at);
    let author = pr
        .get("user")
        .and_then(map_github_actor)
        .unwrap_or(Value::Null);
    let labels: Vec<Value> = pr
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(map_github_label).collect())
        .unwrap_or_default();
    let reviewers: Vec<Value> = pr
        .get("requested_reviewers")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(map_github_actor).collect())
        .unwrap_or_default();
    let mergeability = match pr.get("mergeable").and_then(Value::as_bool) {
        Some(true) => "mergeable",
        Some(false) => "conflicting",
        None => "unknown",
    };
    json!({
        "provider": normalize_provider_kind(provider),
        "capabilities": {
            "diff": true,
            "comment": false,
            "actions": [],
            "mergeMethods": [],
            "search": true,
            "review": {
                "inlineComment": false,
                "reply": false,
                "resolve": false,
                "verdicts": [],
            },
            "reviewers": {
                "request": false,
                "listCandidates": true,
            },
        },
        "viewerPermissions": {
            "actions": [],
            "comment": false,
            "resolve": false,
            "verdicts": [],
            "requestReviewers": false,
        },
        "projectId": project_id,
        "projectTitle": project_title,
        "workspaceRoot": workspace_root,
        "repository": repository,
        "number": number,
        "title": non_blank_or(pr.get("title").and_then(Value::as_str).unwrap_or(""), "Untitled"),
        "body": pr.get("body").and_then(Value::as_str).unwrap_or(""),
        "url": non_blank_or(pr.get("html_url").or_else(|| pr.get("url")).and_then(Value::as_str).unwrap_or(""), "https://github.com"),
        "author": author,
        "state": pr_state_from_github(pr),
        "isDraft": pr.get("draft").and_then(Value::as_bool).unwrap_or(false),
        "mergeability": mergeability,
        "additions": pr.get("additions").and_then(Value::as_u64).unwrap_or(0),
        "deletions": pr.get("deletions").and_then(Value::as_u64).unwrap_or(0),
        "changedFiles": pr.get("changed_files").and_then(Value::as_u64).unwrap_or(0),
        "headBranch": non_blank_or(pr.pointer("/head/ref").and_then(Value::as_str).unwrap_or(""), "HEAD"),
        "baseBranch": non_blank_or(pr.pointer("/base/ref").and_then(Value::as_str).unwrap_or(""), "main"),
        "createdAt": created_at,
        "updatedAt": updated_at,
        "mergedAt": pr.get("merged_at").cloned().unwrap_or(Value::Null),
        "closedAt": pr.get("closed_at").cloned().unwrap_or(Value::Null),
        "reviewers": reviewers,
        "labels": labels,
        "checks": [],
        "mergeCapabilities": {
            "merge": false,
            "squash": false,
            "rebase": false,
        },
    })
}

/// Domain-scoped SCM/VCS/PR/Issue RPC variants (zero wildcard arms).
pub(crate) enum ScmRpc {
    SubscribeVcsStatus,
    VcsRefreshStatus,
    SubscribeVcsBranch,
    VcsRefreshBranch,
    VcsInit,
    VcsPull,
    VcsListRefs,
    VcsCreateRef,
    VcsSwitchRef,
    VcsCreateWorktree,
    VcsRemoveWorktree,
    ReviewGetBranchCommits,
    ReviewGetDiffPreview,
    ReviewGetDiffFileContents,
    GitRunStackedAction,
    GitResolvePullRequest,
    SubscribeWorktreeSetup,
    SubscribeProjectClones,
    PullRequestsList,
    PullRequestsListStats,
    PullRequestsFilterOptions,
    PullRequestsSummary,
    PullRequestsRouting,
    PullRequestsRoutingIdentity,
    PullRequestsStack,
    PullRequestsLinkedThreads,
    PullRequestsDetail,
    PullRequestsPreview,
    PullRequestsChecks,
    PullRequestsActivity,
    PullRequestsArtifacts,
    PullRequestsReviewGuide,
    PullRequestsThreadComments,
    PullRequestsFilesViewed,
    PullRequestsChangeBreakdown,
    PullRequestsReviewerCandidates,
    PullRequestsLabelCandidates,
    PullRequestsSubscribeRefreshes,
    PullRequestsSubscribeLinkedThreadRefreshes,
    IssuesList,
    IssuesDetail,
    IssuesSummaries,
    IssuesComments,
    IssuesTemplates,
    IssuesCandidates,
    IssuesLinkedThreads,
    IssueTrackersList,
    SourceControlStarred,
    SourceControlStar,
    SourceControlLookupRepository,
    SourceControlAppAccess,
    SourceControlSignInCancel,
}

/// Dispatches `vcs.*`, `git.*`, `review.*`, `pullRequests.*`, `issues.*`,
/// `issueTrackers.*`, `sourceControl.*`, `projectClone.*`, `worktreeSetup.*`,
/// and VCS/PR subscriptions.
pub(crate) async fn dispatch(
    state: &AppState,
    method: ScmRpc,
    params: Value,
) -> Result<Value, DomainError> {
    let cwd = cwd_param(&params);
    match method {
        ScmRpc::SubscribeVcsStatus => {
            let include_remote = params
                .get("includeRemote")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let omit_files = params
                .get("omitWorkingTreeFiles")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (local, remote) = build_vcs_status_parts(&cwd, omit_files).await;
            Ok(json!({
                "_tag": "snapshot",
                "local": local,
                "remote": if include_remote { remote } else { Value::Null },
            }))
        }
        ScmRpc::VcsRefreshStatus => {
            let (local, remote) = build_vcs_status_parts(&cwd, false).await;
            let event = json!({
                "_tag": "snapshot",
                "local": local,
                "remote": remote,
            });
            let _ = state
                .hub
                .publish_topic(&StreamTopic::VcsStatus { cwd }, "vcsStatus", &event);
            let mut merged = match local {
                Value::Object(m) => m,
                Value::Null
                | Value::Bool(_)
                | Value::Number(_)
                | Value::String(_)
                | Value::Array(_) => Map::new(),
            };
            if let Value::Object(rm) = remote {
                for (k, v) in rm {
                    merged.insert(k, v);
                }
            }
            Ok(Value::Object(merged))
        }
        ScmRpc::SubscribeVcsBranch => Ok(build_vcs_branch_json(&cwd).await),
        ScmRpc::VcsRefreshBranch => {
            let branch = build_vcs_branch_json(&cwd).await;
            let _ = state
                .hub
                .publish_topic(&StreamTopic::VcsBranch { cwd }, "vcsBranch", &branch);
            Ok(Value::Null)
        }
        ScmRpc::VcsInit => {
            let branch = str_param(&params, &["initialBranch", "branch"]);
            git::git_init(Path::new(&cwd), branch)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
        ScmRpc::VcsPull => {
            let out = git::pull(Path::new(&cwd))
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let st = git::status(Path::new(&cwd)).await.ok();
            let ref_name = st
                .as_ref()
                .and_then(|s| s.branch.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "HEAD".to_owned());
            let upstream_ref = st
                .and_then(|s| s.upstream)
                .filter(|s| !s.trim().is_empty());
            let status = if out.to_ascii_lowercase().contains("up to date")
                || out.to_ascii_lowercase().contains("up-to-date")
            {
                "skipped_up_to_date"
            } else {
                "pulled"
            };
            Ok(json!({
                "status": status,
                "refName": ref_name,
                "upstreamRef": upstream_ref,
            }))
        }
        ScmRpc::VcsListRefs => {
            let repo_dir = Path::new(&cwd);
            let is_repo = git::repo_root(repo_dir).await.is_ok();
            let has_primary_remote = resolve_remote(&cwd).await.is_some();
            let raw_refs = if is_repo {
                git::list_refs(repo_dir).await.unwrap_or_default()
            } else {
                Vec::new()
            };
            let query = str_param(&params, &["query"]).map(str::to_ascii_lowercase);
            let ref_kind = str_param(&params, &["refKind"]).unwrap_or("all");
            let cursor = params.get("cursor").and_then(Value::as_u64).unwrap_or(0) as usize;
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 200))
                .unwrap_or(200);
            let filtered: Vec<Value> = raw_refs
                .into_iter()
                .filter(|r| match ref_kind {
                    "local" => !r.is_remote,
                    "remote" => r.is_remote,
                    _ => true,
                })
                .filter(|r| {
                    query.as_ref().is_none_or(|q| {
                        r.short_name.to_ascii_lowercase().contains(q)
                            || r.name.to_ascii_lowercase().contains(q)
                    })
                })
                .map(|r| {
                    let display = non_blank_or(&r.short_name, &r.name);
                    let remote_name = if r.is_remote {
                        display
                            .split_once('/')
                            .map(|(rem, _)| Value::String(rem.to_owned()))
                    } else {
                        None
                    };
                    let mut obj = Map::new();
                    obj.insert("name".to_owned(), json!(display));
                    obj.insert("isRemote".to_owned(), json!(r.is_remote));
                    if let Some(rn) = remote_name {
                        obj.insert("remoteName".to_owned(), rn);
                    }
                    obj.insert("current".to_owned(), json!(r.is_current));
                    obj.insert(
                        "isDefault".to_owned(),
                        json!(matches!(
                            r.short_name.as_str(),
                            "main" | "master" | "origin/main" | "origin/master"
                        )),
                    );
                    obj.insert("worktreePath".to_owned(), Value::Null);
                    Value::Object(obj)
                })
                .collect();
            let total_count = filtered.len();
            let page: Vec<Value> = filtered.into_iter().skip(cursor).take(limit).collect();
            let next_cursor = if cursor + page.len() < total_count {
                Some(cursor + page.len())
            } else {
                None
            };
            Ok(json!({
                "refs": page,
                "isRepo": is_repo,
                "hasPrimaryRemote": has_primary_remote,
                "nextCursor": next_cursor,
                "totalCount": total_count,
            }))
        }
        ScmRpc::VcsCreateRef => {
            let name = str_param(&params, &["name", "refName"]).ok_or_else(|| {
                DomainError::InvalidRequest {
                    reason: "missing_ref_name",
                    message: "refName is required".to_owned(),
                    detail: None,
                }
            })?;
            let start = str_param(&params, &["startPoint"]);
            git::create_ref(Path::new(&cwd), name, start)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({
                "refName": name,
            }))
        }
        ScmRpc::VcsSwitchRef => {
            let name = str_param(&params, &["name", "refName"]).ok_or_else(|| {
                DomainError::InvalidRequest {
                    reason: "missing_ref_name",
                    message: "refName is required".to_owned(),
                    detail: None,
                }
            })?;
            let active_threads: Vec<ActiveCheckoutThread> = state
                .store
                .read(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT thread_id, title, project_id, worktree_path
                         FROM threads WHERE status = 'running'",
                    )?;
                    let rows = stmt
                        .query_map([], |r| {
                            let wp: String = r.get(3)?;
                            Ok(ActiveCheckoutThread {
                                thread_id: r.get(0)?,
                                title: r.get(1)?,
                                project_id: r.get(2)?,
                                worktree_path: if wp.is_empty() { None } else { Some(wp) },
                            })
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .await
                .unwrap_or_default();
            git::switch_ref(Path::new(&cwd), name, &active_threads)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({
                "refName": name,
            }))
        }
        ScmRpc::VcsCreateWorktree => {
            let branch = str_param(&params, &["newRefName", "refName", "branch"]).ok_or_else(
                || DomainError::InvalidRequest {
                    reason: "missing_branch",
                    message: "refName or branch is required".to_owned(),
                    detail: None,
                },
            )?;
            let wt_path = str_param(&params, &["worktreePath", "path"])
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    let slug: String = branch
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                        .collect();
                    std::env::temp_dir()
                        .join(format!("falq-wt-{slug}"))
                        .to_string_lossy()
                        .into_owned()
                });
            let base = str_param(&params, &["baseRefName", "baseRef"]);
            let info = git::create_worktree(
                Path::new(&cwd),
                Path::new(&wt_path),
                branch,
                base,
                &[],
                falq_scm::WorktreeIsolationPolicy::FailClosed,
            )
            .await
            .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({
                "worktree": {
                    "path": non_blank_or(&info.path, &wt_path),
                    "refName": non_blank_or(info.branch.as_deref().unwrap_or(branch), branch),
                }
            }))
        }
        ScmRpc::VcsRemoveWorktree => {
            let wt_path = str_param(&params, &["worktreePath", "path"]).ok_or_else(|| {
                DomainError::InvalidRequest {
                    reason: "missing_worktree_path",
                    message: "worktreePath is required".to_owned(),
                    detail: None,
                }
            })?;
            let force = params.get("force").and_then(Value::as_bool).unwrap_or(false);
            git::remove_worktree(Path::new(&cwd), Path::new(wt_path), force)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
        ScmRpc::ReviewGetBranchCommits => {
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 200))
                .unwrap_or(50);
            let raw_commits = git::log_commits(Path::new(&cwd), limit + 1)
                .await
                .unwrap_or_default();
            let truncated = raw_commits.len() > limit;
            let commits: Vec<Value> = raw_commits
                .into_iter()
                .take(limit)
                .map(|c| {
                    json!({
                        "sha": c.oid,
                        "subject": c.subject,
                        "committedAt": ms_to_iso_utc(c.timestamp_ms),
                    })
                })
                .collect();
            Ok(json!({
                "commits": commits,
                "truncated": truncated,
            }))
        }
        ScmRpc::ReviewGetDiffPreview => {
            let base_ref = str_param(&params, &["baseRef"]);
            let head_ref = str_param(&params, &["headRef"]);
            let merge_base_hint = str_param(&params, &["mergeBase"]);
            let commit_sha = str_param(&params, &["commitSha"]);
            let source_kind = str_param(&params, &["sourceKind"]);
            let ignore_whitespace = params
                .get("ignoreWhitespace")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let tracked_only = params
                .get("trackedOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let metadata_only = params
                .get("metadataOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let include_fingerprints = params
                .get("includeFileFingerprints")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let max_bytes = params
                .get("maxBytes")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1024, 4 * 1024 * 1024))
                .unwrap_or(DEFAULT_DIFF_MAX_BYTES);

            let single_file = params
                .get("file")
                .and_then(|f| f.get("path"))
                .and_then(Value::as_str)
                .or_else(|| str_param(&params, &["path", "relativePath"]));
            let validated_filter = if let Some(f) = single_file {
                let rel = validate_relative_path(f).map_err(|e| DomainError::InvalidRequest {
                    reason: "invalid_diff_path",
                    message: e.to_string(),
                    detail: None,
                })?;
                Some(rel.to_string_lossy().into_owned())
            } else {
                None
            };

            let file_source_kind = params
                .get("file")
                .and_then(|f| f.get("sourceKind"))
                .and_then(Value::as_str);

            let mut sources = Vec::new();
            if let Some(files_arr) = params.get("files").and_then(Value::as_array) {
                for item in files_arr {
                    let Some(fp) = item.get("path").and_then(Value::as_str) else {
                        continue;
                    };
                    let Ok(rel) = validate_relative_path(fp) else {
                        continue;
                    };
                    let rel_s = rel.to_string_lossy().into_owned();
                    let kind = item
                        .get("sourceKind")
                        .and_then(Value::as_str)
                        .unwrap_or("working-tree");
                    sources.push(
                        build_review_diff_source(DiffSourceRequest {
                            cwd: &cwd,
                            kind,
                            base_ref,
                            head_ref,
                            merge_base_hint,
                            commit_sha,
                            ignore_whitespace,
                            tracked_only,
                            metadata_only,
                            include_fingerprints,
                            file_filter: Some(rel_s.as_str()),
                            max_bytes,
                        })
                        .await,
                    );
                }
            } else if let Some(sha) = commit_sha {
                sources.push(
                    build_review_diff_source(DiffSourceRequest {
                        cwd: &cwd,
                        kind: "commit",
                        base_ref,
                        head_ref,
                        merge_base_hint,
                        commit_sha: Some(sha),
                        ignore_whitespace,
                        tracked_only,
                        metadata_only,
                        include_fingerprints,
                        file_filter: validated_filter.as_deref(),
                        max_bytes,
                    })
                    .await,
                );
            } else if let Some(kind) = file_source_kind.or(source_kind) {
                sources.push(
                    build_review_diff_source(DiffSourceRequest {
                        cwd: &cwd,
                        kind,
                        base_ref,
                        head_ref,
                        merge_base_hint,
                        commit_sha: None,
                        ignore_whitespace,
                        tracked_only,
                        metadata_only,
                        include_fingerprints,
                        file_filter: validated_filter.as_deref(),
                        max_bytes,
                    })
                    .await,
                );
            } else {
                sources.push(
                    build_review_diff_source(DiffSourceRequest {
                        cwd: &cwd,
                        kind: "working-tree",
                        base_ref,
                        head_ref,
                        merge_base_hint,
                        commit_sha: None,
                        ignore_whitespace,
                        tracked_only,
                        metadata_only,
                        include_fingerprints,
                        file_filter: validated_filter.as_deref(),
                        max_bytes,
                    })
                    .await,
                );
                sources.push(
                    build_review_diff_source(DiffSourceRequest {
                        cwd: &cwd,
                        kind: "branch-range",
                        base_ref,
                        head_ref,
                        merge_base_hint,
                        commit_sha: None,
                        ignore_whitespace,
                        tracked_only,
                        metadata_only,
                        include_fingerprints,
                        file_filter: validated_filter.as_deref(),
                        max_bytes,
                    })
                    .await,
                );
            }

            Ok(json!({
                "cwd": cwd,
                "generatedAt": falq_wire::now_iso_utc(),
                "sources": sources,
            }))
        }
        ScmRpc::ReviewGetDiffFileContents => {
            let new_raw = str_param(&params, &["newPath", "relativePath", "path", "filePath"])
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_path",
                    message: "newPath or path is required".to_owned(),
                    detail: None,
                })?;
            let old_raw = str_param(&params, &["oldPath"]).unwrap_or(new_raw);
            let new_buf =
                validate_relative_path(new_raw).map_err(|e| DomainError::InvalidRequest {
                    reason: "invalid_path",
                    message: e.to_string(),
                    detail: None,
                })?;
            let old_buf =
                validate_relative_path(old_raw).map_err(|e| DomainError::InvalidRequest {
                    reason: "invalid_path",
                    message: e.to_string(),
                    detail: None,
                })?;
            let new_str = new_buf.to_string_lossy().replace('\\', "/");
            let old_str = old_buf.to_string_lossy().replace('\\', "/");
            let change_type = str_param(&params, &["changeType"]).unwrap_or("change");
            let base_ref = str_param(&params, &["baseRef"]).unwrap_or("HEAD");
            let head_ref = str_param(&params, &["headRef"]);
            let max_bytes = params
                .get("maxBytes")
                .and_then(Value::as_u64)
                .unwrap_or(2 * 1024 * 1024);

            let repo_root = git::repo_root(Path::new(&cwd))
                .await
                .unwrap_or_else(|_| Path::new(&cwd).to_path_buf());

            let old_contents = if change_type == "new" {
                String::new()
            } else {
                let old_spec = format!("{base_ref}:{old_str}");
                git::run_git(&repo_root, &["show", &old_spec])
                    .await
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default()
            };

            let new_contents = if change_type == "deleted" {
                String::new()
            } else if let Some(h_ref) = head_ref {
                let new_spec = format!("{h_ref}:{new_str}");
                git::run_git(&repo_root, &["show", &new_spec])
                    .await
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default()
            } else {
                read_file_safe(&repo_root, &new_str, max_bytes).unwrap_or_default()
            };

            Ok(json!({
                "oldContents": old_contents,
                "newContents": new_contents,
            }))
        }
        ScmRpc::GitRunStackedAction => {
            let action_id = str_param(&params, &["actionId"]).unwrap_or("action");
            let action_str = str_param(&params, &["action"]).unwrap_or("commit");
            let action = match action_str {
                "commit_and_push" | "commitAndPush" | "commit_push" => StackedAction::CommitAndPush,
                "commit_push_and_pr" | "commitPushAndPr" | "commit_push_pr" => {
                    StackedAction::CommitPushAndPr
                }
                _ => StackedAction::Commit,
            };
            let message = str_param(&params, &["message", "commitMessage"]).ok_or_else(|| {
                DomainError::InvalidRequest {
                    reason: "missing_commit_message",
                    message: "commit message is required".to_owned(),
                    detail: None,
                }
            })?;
            let remote = str_param(&params, &["remote"]).unwrap_or("origin");
            let oid = git::run_stacked_action(Path::new(&cwd), action, message, remote)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let push_status = match action {
                StackedAction::Commit => "skipped_not_requested",
                StackedAction::CommitAndPush | StackedAction::CommitPushAndPr => "pushed",
            };
            let wire_action = match action {
                StackedAction::Commit => "commit",
                StackedAction::CommitAndPush => "commit_push",
                StackedAction::CommitPushAndPr => "commit_push_pr",
            };
            Ok(json!({
                "actionId": action_id,
                "cwd": cwd,
                "action": wire_action,
                "kind": "action_finished",
                "result": {
                    "action": wire_action,
                    "branch": { "status": "skipped_not_requested" },
                    "commit": {
                        "status": "created",
                        "commitSha": oid,
                        "subject": message.lines().next().unwrap_or(message),
                    },
                    "push": { "status": push_status },
                    "pr": { "status": "skipped_not_requested" },
                    "toast": {
                        "title": "Action completed",
                        "cta": { "kind": "none" },
                    },
                },
            }))
        }
        ScmRpc::GitResolvePullRequest => {
            let remote = resolve_remote(&cwd).await;
            let status = git::status(Path::new(&cwd)).await.ok();
            let branch = status.as_ref().and_then(|s| s.branch.clone());
            let mut found: Option<Value> = None;
            if let (Some(rem), Some(br)) = (remote.as_ref(), branch.as_deref())
                && rem.forge == ForgeKind::GitHub
            {
                let api = format!(
                    "/repos/{}/pulls?head={}:{}&state=all&per_page=1",
                    rem.full_name, rem.owner, br
                );
                if let Ok((val, _)) = fetch_github_json(state, &api).await
                    && let Some(pr) = val.as_array().and_then(|a| a.first())
                {
                    let number = pr.get("number").and_then(Value::as_u64).unwrap_or(1).max(1);
                    found = Some(json!({
                        "number": number,
                        "title": non_blank_or(pr.get("title").and_then(Value::as_str).unwrap_or(""), "Untitled"),
                        "url": non_blank_or(pr.get("html_url").and_then(Value::as_str).unwrap_or(""), &rem.web_url),
                        "baseBranch": non_blank_or(pr.pointer("/base/ref").and_then(Value::as_str).unwrap_or(""), "main"),
                        "headBranch": non_blank_or(pr.pointer("/head/ref").and_then(Value::as_str).unwrap_or(""), br),
                        "state": pr_state_from_github(pr),
                    }));
                }
            }
            if let Some(pull_request) = found {
                Ok(json!({ "pullRequest": pull_request }))
            } else {
                Err(DomainError::NotFound {
                    resource: "pull_request",
                    id: branch.unwrap_or_else(|| cwd.clone()),
                    code: "pull_request_not_found",
                })
            }
        }
        ScmRpc::SubscribeWorktreeSetup => {
            let thread_id = str_param(&params, &["threadId"]).unwrap_or("");
            let include_project_check = params
                .get("includeProjectCheck")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if let Some(snap) = state.scm.worktree_setup.get(thread_id) {
                Ok(map_worktree_setup_snapshot(snap, include_project_check))
            } else {
                Ok(Value::Null)
            }
        }
        ScmRpc::SubscribeProjectClones => {
            let clones: Vec<Value> = state
                .scm
                .project_clones
                .list()
                .into_iter()
                .map(map_project_clone_snapshot)
                .collect();
            Ok(json!([clones]))
        }
        ScmRpc::PullRequestsList => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let remote = resolve_remote(&cwd).await;
            let pr_state = str_param(&params, &["state"]).unwrap_or("open");
            let pull_requests = match (repo_key.as_deref(), remote.as_ref()) {
                (Some(rk), Some(r)) if r.forge == ForgeKind::GitHub => {
                    let api = format!("/repos/{rk}/pulls?state={pr_state}&per_page=50");
                    fetch_github_json(state, &api)
                        .await
                        .ok()
                        .and_then(|(val, _)| val.as_array().cloned())
                        .unwrap_or_default()
                }
                (Some(rk), None) => {
                    let api = format!("/repos/{rk}/pulls?state={pr_state}&per_page=50");
                    fetch_github_json(state, &api)
                        .await
                        .ok()
                        .and_then(|(val, _)| val.as_array().cloned())
                        .unwrap_or_default()
                }
                _ => Vec::new(),
            };
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            let project_title =
                resolve_project_title(state, Some(project_id), &cwd, remote.as_ref()).await;
            let host = remote
                .as_ref()
                .map(|r| r.host.as_str())
                .unwrap_or("github.com");
            let provider = remote
                .as_ref()
                .map(|r| forge_provider_kind(r.forge))
                .unwrap_or("github");
            let repo_str = repo_key.as_deref().unwrap_or("unknown/repo");
            let entries: Vec<Value> = pull_requests
                .iter()
                .filter_map(|pr| {
                    let number = pr.get("number").and_then(Value::as_u64)?;
                    if number == 0 {
                        return None;
                    }
                    let created_at = pr
                        .get("created_at")
                        .and_then(Value::as_str)
                        .unwrap_or("1970-01-01T00:00:00Z");
                    let updated_at = pr
                        .get("updated_at")
                        .and_then(Value::as_str)
                        .unwrap_or(created_at);
                    let author = pr
                        .get("user")
                        .and_then(map_github_actor)
                        .unwrap_or(Value::Null);
                    let labels: Vec<Value> = pr
                        .get("labels")
                        .and_then(Value::as_array)
                        .map(|arr| arr.iter().filter_map(map_github_label).collect())
                        .unwrap_or_default();
                    Some(json!({
                        "provider": provider,
                        "host": host,
                        "projectId": project_id,
                        "projectTitle": project_title,
                        "repository": repo_str,
                        "number": number,
                        "title": non_blank_or(pr.get("title").and_then(Value::as_str).unwrap_or(""), "Untitled"),
                        "url": non_blank_or(pr.get("html_url").or_else(|| pr.get("url")).and_then(Value::as_str).unwrap_or(""), "https://github.com"),
                        "author": author,
                        "headBranch": non_blank_or(pr.pointer("/head/ref").and_then(Value::as_str).unwrap_or(""), "HEAD"),
                        "baseBranch": non_blank_or(pr.pointer("/base/ref").and_then(Value::as_str).unwrap_or(""), "main"),
                        "state": pr_state_from_github(pr),
                        "isDraft": pr.get("draft").and_then(Value::as_bool).unwrap_or(false),
                        "mergeability": "unknown",
                        "additions": pr.get("additions").and_then(Value::as_u64).unwrap_or(0),
                        "deletions": pr.get("deletions").and_then(Value::as_u64).unwrap_or(0),
                        "createdAt": created_at,
                        "updatedAt": updated_at,
                        "viewerReviewRequested": false,
                        "labels": labels,
                    }))
                })
                .collect();
            Ok(json!({
                "viewers": {},
                "providers": [],
                "entries": entries,
                "errors": [],
                "truncated": false,
                "nextCursors": {},
            }))
        }
        ScmRpc::PullRequestsListStats => {
            let mut stats = Vec::new();
            if let Some(refs) = params.get("refs").and_then(Value::as_array) {
                for r in refs.iter().take(50) {
                    let Some(repo) = r.get("repository").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(num) = r.get("number").and_then(Value::as_u64) else {
                        continue;
                    };
                    let project_id = r
                        .get("projectId")
                        .and_then(Value::as_str)
                        .unwrap_or("default");
                    let api = format!("/repos/{repo}/pulls/{num}");
                    if let Ok((pr, _)) = fetch_github_json(state, &api).await {
                        stats.push(json!({
                            "projectId": project_id,
                            "repository": repo,
                            "number": num,
                            "additions": pr.get("additions").and_then(Value::as_u64).unwrap_or(0),
                            "deletions": pr.get("deletions").and_then(Value::as_u64).unwrap_or(0),
                        }));
                    }
                }
            }
            Ok(json!({ "stats": stats }))
        }
        ScmRpc::PullRequestsFilterOptions => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let mut authors = BTreeSet::new();
            let mut labels = BTreeSet::new();
            if let Some(ref rk) = repo_key {
                let api = format!("/repos/{rk}/pulls?state=all&per_page=50");
                if let Ok((val, _)) = fetch_github_json(state, &api).await
                    && let Some(arr) = val.as_array()
                {
                    for pr in arr {
                        if let Some(login) = pr
                            .pointer("/user/login")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            authors.insert(login.to_owned());
                        }
                        if let Some(lbls) = pr.get("labels").and_then(Value::as_array) {
                            for l in lbls {
                                if let Some(name) = l
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    labels.insert(name.to_owned());
                                }
                            }
                        }
                    }
                }
            }
            let author_entries: Vec<Value> = authors
                .into_iter()
                .map(|login| json!({ "login": login, "name": Value::Null, "avatarUrl": Value::Null }))
                .collect();
            let label_entries: Vec<Value> = labels
                .into_iter()
                .map(|name| json!({ "name": name, "color": Value::Null }))
                .collect();
            Ok(json!({
                "labels": label_entries,
                "authors": author_entries,
                "references": [],
                "truncated": false,
            }))
        }
        ScmRpc::PullRequestsSummary => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let pr_num = pr_number_param(&params);
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            let remote = resolve_remote(&cwd).await;
            let provider = remote
                .as_ref()
                .map(|r| forge_provider_kind(r.forge))
                .unwrap_or("github");
            if let (Some(rk), Some(num)) = (repo_key.as_deref(), pr_num) {
                let api = format!("/repos/{rk}/pulls/{num}");
                let (pr, _) = fetch_github_json(state, &api)
                    .await
                    .map_err(DomainError::Internal)?;
                return Ok(map_github_pr_summary(&pr, project_id, rk, provider));
            }
            Err(DomainError::NotFound {
                resource: "pull_request",
                id: pr_num.map(|n| n.to_string()).unwrap_or_default(),
                code: "pull_request_not_found",
            })
        }
        ScmRpc::PullRequestsDetail => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let pr_num = pr_number_param(&params);
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            let remote = resolve_remote(&cwd).await;
            let project_title =
                resolve_project_title(state, Some(project_id), &cwd, remote.as_ref()).await;
            let workspace_root = git::repo_root(Path::new(&cwd))
                .await
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| cwd.clone());
            let provider = remote
                .as_ref()
                .map(|r| forge_provider_kind(r.forge))
                .unwrap_or("github");
            if let (Some(rk), Some(num)) = (repo_key.as_deref(), pr_num) {
                let api = format!("/repos/{rk}/pulls/{num}");
                let (pr, _) = fetch_github_json(state, &api)
                    .await
                    .map_err(DomainError::Internal)?;
                return Ok(map_github_pr_detail(
                    &pr,
                    project_id,
                    &project_title,
                    &non_blank_or(&workspace_root, "."),
                    rk,
                    provider,
                ));
            }
            Err(DomainError::NotFound {
                resource: "pull_request",
                id: pr_num.map(|n| n.to_string()).unwrap_or_default(),
                code: "pull_request_not_found",
            })
        }
        ScmRpc::PullRequestsRouting => {
            let project_id = str_param(&params, &["projectId"]);
            let (account_id, host, provider, viewer, remote) =
                resolve_routing_identity(state, &params, &cwd).await;
            let project_title =
                resolve_project_title(state, project_id, &cwd, remote.as_ref()).await;
            let workspace_root = git::repo_root(Path::new(&cwd))
                .await
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| cwd.clone());
            Ok(json!({
                "accountId": account_id,
                "host": host,
                "provider": provider,
                "viewer": viewer,
                "projectTitle": non_blank_or(&project_title, "workspace"),
                "workspaceRoot": non_blank_or(&workspace_root, "."),
            }))
        }
        ScmRpc::PullRequestsRoutingIdentity => {
            let (account_id, host, provider, viewer, _) =
                resolve_routing_identity(state, &params, &cwd).await;
            Ok(json!({
                "accountId": account_id,
                "host": host,
                "provider": provider,
                "viewer": viewer,
            }))
        }
        ScmRpc::PullRequestsStack => Ok(Value::Null),
        ScmRpc::PullRequestsLinkedThreads => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let pr_num = pr_number_param(&params);
            let threads = query_pr_linked_threads(state, repo_key.as_deref(), pr_num).await;
            Ok(json!({ "threads": threads }))
        }
        ScmRpc::PullRequestsPreview => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let pr_num = pr_number_param(&params);
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            if let (Some(rk), Some(num)) = (repo_key.as_deref(), pr_num) {
                let api = format!("/repos/{rk}/pulls/{num}");
                let (pr, _) = fetch_github_json(state, &api)
                    .await
                    .map_err(DomainError::Internal)?;
                return Ok(map_github_pr_preview(&pr, project_id, rk));
            }
            Err(DomainError::NotFound {
                resource: "pull_request",
                id: pr_num.map(|n| n.to_string()).unwrap_or_default(),
                code: "pull_request_not_found",
            })
        }
        ScmRpc::PullRequestsChecks => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let git_ref = str_param(&params, &["ref", "headSha", "sha"]);
            let Some(rk) = repo_key else {
                return Ok(Value::Null);
            };
            let Some(sha) = git_ref else {
                return Ok(Value::Null);
            };
            let api = format!("/repos/{rk}/commits/{sha}/check-runs");
            let Ok((val, _)) = fetch_github_json(state, &api).await else {
                return Ok(Value::Null);
            };
            let checks: Vec<Value> = val
                .get("check_runs")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|run| {
                            let name = run.get("name").and_then(Value::as_str)?.trim();
                            if name.is_empty() {
                                return None;
                            }
                            let description = run
                                .pointer("/output/title")
                                .and_then(Value::as_str)
                                .map(|s| Value::String(s.to_owned()))
                                .unwrap_or(Value::Null);
                            let url = run
                                .get("html_url")
                                .or_else(|| run.get("details_url"))
                                .and_then(Value::as_str)
                                .map(|s| Value::String(s.to_owned()))
                                .unwrap_or(Value::Null);
                            Some(json!({
                                "name": name,
                                "status": map_github_check_status(run),
                                "description": description,
                                "url": url,
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "state": "open",
                "checks": checks,
            }))
        }
        ScmRpc::PullRequestsActivity => Ok(json!({
            "comments": [],
            "commentCount": 0,
            "commentsTruncated": false,
            "reviewThreads": [],
            "commits": [],
        })),
        ScmRpc::PullRequestsArtifacts => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let items: Vec<Value> = if let Some(rk) = repo_key {
                let api = format!("/repos/{rk}/actions/artifacts?per_page=30");
                fetch_github_json(state, &api)
                    .await
                    .ok()
                    .and_then(|(val, _)| val.get("artifacts").and_then(Value::as_array).cloned())
                    .map(|arr| {
                        arr.into_iter()
                            .enumerate()
                            .map(|(idx, a)| {
                                json!({
                                    "number": idx + 1,
                                    "name": a.get("name").and_then(Value::as_str).unwrap_or("artifact"),
                                    "author": Value::Null,
                                    "commitSha": a.pointer("/workflow_run/head_sha").cloned().unwrap_or(Value::Null),
                                    "markdown": Value::Null,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            Ok(json!({
                "items": items,
                "hasNextPage": false,
            }))
        }
        ScmRpc::PullRequestsReviewGuide => Ok(json!({
            "guide": Value::Null,
            "run": Value::Null,
            "currentHeadSha": Value::Null,
        })),
        ScmRpc::PullRequestsThreadComments => {
            let repo_key = resolve_repo_key(&params, &cwd).await.unwrap_or_default();
            let pr_num = pr_number_param(&params).unwrap_or(0);
            let comments: Vec<Value> = if !repo_key.is_empty() && pr_num > 0 {
                state
                    .scm
                    .forge
                    .list_review_annotations(&repo_key, pr_num)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .map(|ann| {
                        let author = if ann.author.trim().is_empty() {
                            Value::Null
                        } else {
                            json!({
                                "login": ann.author.trim(),
                                "name": Value::Null,
                                "avatarUrl": Value::Null,
                            })
                        };
                        json!({
                            "id": non_blank_or(&ann.id, "comment"),
                            "author": author,
                            "body": ann.body,
                            "createdAt": ms_to_iso_utc(ann.created_at_ms),
                            "url": Value::Null,
                        })
                    })
                    .collect()
            } else {
                Vec::new()
            };
            Ok(json!({
                "comments": comments,
                "nextCursor": Value::Null,
            }))
        }
        ScmRpc::PullRequestsFilesViewed => {
            let repo_key = resolve_repo_key(&params, &cwd).await.unwrap_or_default();
            let pr_num = pr_number_param(&params).unwrap_or(0);
            let files: Vec<Value> = if !repo_key.is_empty() && pr_num > 0 {
                state
                    .scm
                    .forge
                    .get_files_viewed(&repo_key, pr_num)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| !p.is_empty())
                    .map(|path| json!({ "path": path, "state": "viewed" }))
                    .collect()
            } else {
                Vec::new()
            };
            Ok(json!({
                "files": files,
                "truncated": false,
            }))
        }
        ScmRpc::PullRequestsChangeBreakdown => {
            let base_ref = str_param(&params, &["baseRef"]).unwrap_or("HEAD");
            let names_raw = git::run_git_text(Path::new(&cwd), &["diff", "--name-only", base_ref])
                .await
                .unwrap_or_default();
            let mut file_diffs = Vec::new();
            let mut docs_add = 0u32;
            let mut docs_del = 0u32;
            let mut test_add = 0u32;
            let mut test_del = 0u32;
            let mut code_add = 0u32;
            let mut code_del = 0u32;
            for rel in names_raw.lines().filter(|l| !l.trim().is_empty()) {
                let old_c = git::run_git(Path::new(&cwd), &["show", &format!("{base_ref}:{rel}")])
                    .await
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default();
                let new_c = read_file_safe(Path::new(&cwd), rel, 1024 * 1024).unwrap_or_default();
                let fd = falq_scm::diff::compute_file_diff(rel, &old_c, &new_c);
                let lower = rel.to_ascii_lowercase();
                if lower.contains("test") || lower.contains("spec") {
                    test_add = test_add.saturating_add(fd.additions);
                    test_del = test_del.saturating_add(fd.deletions);
                } else if lower.ends_with(".md") || lower.starts_with("docs/") {
                    docs_add = docs_add.saturating_add(fd.additions);
                    docs_del = docs_del.saturating_add(fd.deletions);
                } else {
                    code_add = code_add.saturating_add(fd.additions);
                    code_del = code_del.saturating_add(fd.deletions);
                }
                file_diffs.push(fd);
            }
            let _ = compute_change_breakdown(&file_diffs);
            Ok(json!({
                "code": { "additions": code_add, "deletions": code_del },
                "tests": { "additions": test_add, "deletions": test_del },
                "mocks": { "additions": 0, "deletions": 0 },
                "generated": { "additions": 0, "deletions": 0 },
                "docs": { "additions": docs_add, "deletions": docs_del },
            }))
        }
        ScmRpc::PullRequestsReviewerCandidates => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let candidates: Vec<Value> = if let Some(rk) = repo_key {
                let api = format!("/repos/{rk}/collaborators?per_page=50");
                fetch_github_json(state, &api)
                    .await
                    .ok()
                    .and_then(|(val, _)| val.as_array().cloned())
                    .map(|arr| {
                        arr.into_iter()
                            .filter_map(|u| {
                                let login = u.get("login").and_then(Value::as_str)?.trim();
                                if login.is_empty() {
                                    return None;
                                }
                                let id = u
                                    .get("id")
                                    .and_then(Value::as_u64)
                                    .map(|n| n.to_string())
                                    .unwrap_or_else(|| login.to_owned());
                                Some(json!({
                                    "id": id,
                                    "login": login,
                                    "name": Value::Null,
                                    "avatarUrl": u.get("avatar_url").cloned().unwrap_or(Value::Null),
                                    "kind": "user",
                                    "isRequested": false,
                                }))
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            Ok(json!({
                "candidates": candidates,
                "truncated": false,
            }))
        }
        ScmRpc::PullRequestsLabelCandidates => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let candidates: Vec<Value> = if let Some(rk) = repo_key {
                let api = format!("/repos/{rk}/labels?per_page=100");
                fetch_github_json(state, &api)
                    .await
                    .ok()
                    .and_then(|(val, _)| val.as_array().cloned())
                    .map(|arr| {
                        arr.into_iter()
                            .filter_map(|l| {
                                let name = l.get("name").and_then(Value::as_str)?.trim();
                                if name.is_empty() {
                                    return None;
                                }
                                Some(json!({
                                    "name": name,
                                    "color": l.get("color").cloned().unwrap_or(Value::Null),
                                    "description": l.get("description").cloned().unwrap_or(Value::Null),
                                    "isApplied": false,
                                }))
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            Ok(json!({
                "candidates": candidates,
                "truncated": false,
            }))
        }
        ScmRpc::PullRequestsSubscribeRefreshes => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let pr_num = pr_number_param(&params);
            let linked = query_pr_linked_threads(state, repo_key.as_deref(), pr_num).await;
            Ok(json!({
                "revision": linked.len() as u64,
            }))
        }
        ScmRpc::PullRequestsSubscribeLinkedThreadRefreshes => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let pr_num = pr_number_param(&params);
            let linked = query_pr_linked_threads(state, repo_key.as_deref(), pr_num).await;
            Ok(json!(linked.len() as u64))
        }
        ScmRpc::IssuesList => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            let remote = resolve_remote(&cwd).await;
            let project_title =
                resolve_project_title(state, Some(project_id), &cwd, remote.as_ref()).await;
            let host = str_param(&params, &["host"])
                .or_else(|| remote.as_ref().map(|r| r.host.as_str()))
                .unwrap_or("github.com");
            let tracker = remote
                .as_ref()
                .map(|r| forge_provider_kind(r.forge))
                .unwrap_or("github");
            let rows = query_all_issues_filtered(state, repo_key.as_deref()).await;
            let entries: Vec<Value> = rows
                .iter()
                .map(|r| map_issue_to_contract(r, host, tracker, project_id, &project_title, true))
                .collect();
            Ok(json!({
                "viewers": {},
                "trackers": [],
                "entries": entries,
                "errors": [],
                "nextCursors": {},
                "scopes": [],
            }))
        }
        ScmRpc::IssuesDetail => {
            let issue_id = str_param(&params, &["issueId", "id"]).map(str::to_owned);
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let issue_num = params
                .get("key")
                .and_then(Value::as_str)
                .and_then(|s| s.trim().trim_start_matches('#').parse::<u64>().ok())
                .or_else(|| pr_number_param(&params));
            let row = state
                .store
                .read(move |conn| {
                    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
                        let raw_labels: String = r.get(8)?;
                        let labels: Vec<String> =
                            serde_json::from_str(&raw_labels).unwrap_or_default();
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "tracker_id": r.get::<_, String>(1)?,
                            "repo_key": r.get::<_, String>(2)?,
                            "number": r.get::<_, i64>(3)? as u64,
                            "title": r.get::<_, String>(4)?,
                            "body": r.get::<_, Option<String>>(5)?,
                            "state": r.get::<_, String>(6)?,
                            "author": r.get::<_, String>(7)?,
                            "labels": labels,
                            "html_url": r.get::<_, Option<String>>(9)?,
                            "updated_at_ms": r.get::<_, i64>(10)?,
                        }))
                    };
                    if let Some(id) = issue_id {
                        conn.query_row(
                            "SELECT id, tracker_id, repo_key, number, title, body, state, author, labels_json, html_url, updated_at_ms
                             FROM scm_issues WHERE id = ?1",
                            [id],
                            map_row,
                        )
                        .optional()
                        .map_err(Into::into)
                    } else if let (Some(rk), Some(num)) = (repo_key, issue_num) {
                        conn.query_row(
                            "SELECT id, tracker_id, repo_key, number, title, body, state, author, labels_json, html_url, updated_at_ms
                             FROM scm_issues WHERE repo_key = ?1 AND number = ?2",
                            rusqlite::params![rk, num as i64],
                            map_row,
                        )
                        .optional()
                        .map_err(Into::into)
                    } else {
                        Ok(None)
                    }
                })
                .await
                .unwrap_or(None);
            let Some(issue_row) = row else {
                return Err(DomainError::NotFound {
                    resource: "issue",
                    id: issue_num.map(|n| n.to_string()).unwrap_or_default(),
                    code: "issue_not_found",
                });
            };
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            let remote = resolve_remote(&cwd).await;
            let project_title =
                resolve_project_title(state, Some(project_id), &cwd, remote.as_ref()).await;
            let host = str_param(&params, &["host"])
                .or_else(|| remote.as_ref().map(|r| r.host.as_str()))
                .unwrap_or("github.com");
            let tracker = str_param(&params, &["tracker"])
                .or_else(|| remote.as_ref().map(|r| forge_provider_kind(r.forge)))
                .unwrap_or("github");
            let mut obj = match map_issue_to_contract(
                &issue_row,
                host,
                tracker,
                project_id,
                &project_title,
                true,
            ) {
                Value::Object(m) => m,
                Value::Null
                | Value::Bool(_)
                | Value::Number(_)
                | Value::String(_)
                | Value::Array(_) => Map::new(),
            };
            obj.insert("writable".to_owned(), json!(false));
            obj.insert(
                "capabilities".to_owned(),
                json!({
                    "create": false,
                    "edit": false,
                    "comment": false,
                    "labels": true,
                    "assignees": true,
                    "reactions": false,
                    "templates": true,
                    "linkedPullRequests": false,
                    "events": false,
                    "search": true,
                }),
            );
            obj.insert(
                "viewerPermissions".to_owned(),
                json!({
                    "setState": false,
                    "comment": false,
                    "edit": false,
                    "labels": false,
                    "assignees": false,
                }),
            );
            obj.insert("states".to_owned(), json!([]));
            obj.insert("viewer".to_owned(), Value::Null);
            obj.insert(
                "body".to_owned(),
                json!(issue_row.get("body").and_then(Value::as_str).unwrap_or("")),
            );
            obj.insert("comments".to_owned(), json!([]));
            obj.insert("commentsCursor".to_owned(), Value::Null);
            obj.insert("events".to_owned(), json!([]));
            obj.insert("linkedPullRequests".to_owned(), json!([]));
            Ok(Value::Object(obj))
        }
        ScmRpc::IssuesSummaries => {
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let project_id = str_param(&params, &["projectId"]).unwrap_or("default");
            let remote = resolve_remote(&cwd).await;
            let host = str_param(&params, &["host"])
                .or_else(|| remote.as_ref().map(|r| r.host.as_str()))
                .unwrap_or("github.com");
            let tracker = str_param(&params, &["tracker"])
                .or_else(|| remote.as_ref().map(|r| forge_provider_kind(r.forge)))
                .unwrap_or("github");
            let rows = query_all_issues_filtered(state, repo_key.as_deref()).await;
            let summaries: Vec<Value> = rows
                .iter()
                .map(|r| map_issue_to_contract(r, host, tracker, project_id, "workspace", false))
                .collect();
            Ok(Value::Array(summaries))
        }
        ScmRpc::IssuesComments => {
            let issue_id = str_param(&params, &["issueId", "id"])
                .unwrap_or("")
                .to_owned();
            let comments = if issue_id.is_empty() {
                Vec::new()
            } else {
                state
                    .store
                    .read(move |conn| {
                        let mut stmt = conn.prepare(
                            "SELECT id, author, body, created_at_ms
                             FROM scm_issue_comments
                             WHERE issue_id = ?1 ORDER BY created_at_ms ASC",
                        )?;
                        let rows = stmt
                            .query_map([issue_id], |r| {
                                let id: String = r.get(0)?;
                                let author_raw: String = r.get(1)?;
                                let body: String = r.get(2)?;
                                let created_ms: i64 = r.get(3)?;
                                let author = if author_raw.trim().is_empty() {
                                    Value::Null
                                } else {
                                    json!({
                                        "login": author_raw.trim(),
                                        "name": Value::Null,
                                        "avatarUrl": Value::Null,
                                    })
                                };
                                Ok(json!({
                                    "id": non_blank_or(&id, "comment"),
                                    "author": author,
                                    "body": body,
                                    "createdAt": ms_to_iso_utc(created_ms),
                                    "url": Value::Null,
                                }))
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    })
                    .await
                    .unwrap_or_default()
            };
            Ok(json!({
                "comments": comments,
                "nextCursor": Value::Null,
            }))
        }
        ScmRpc::IssuesTemplates => Ok(json!({
            "templates": scan_issue_templates(&cwd),
            "blankIssuesEnabled": true,
        })),
        ScmRpc::IssuesCandidates => {
            let query = str_param(&params, &["query"])
                .unwrap_or("")
                .to_ascii_lowercase();
            let repo_key = resolve_repo_key(&params, &cwd).await;
            let all = query_all_issues_filtered(state, repo_key.as_deref()).await;
            let mut label_names = BTreeSet::new();
            let mut assignee_logins = BTreeSet::new();
            for item in &all {
                if let Some(arr) = item.get("labels").and_then(Value::as_array) {
                    for l in arr {
                        if let Some(name) = l
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            && (query.is_empty() || name.to_ascii_lowercase().contains(&query))
                        {
                            label_names.insert(name.to_owned());
                        }
                    }
                }
                if let Some(author) = item
                    .get("author")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && (query.is_empty() || author.to_ascii_lowercase().contains(&query))
                {
                    assignee_logins.insert(author.to_owned());
                }
            }
            let labels: Vec<Value> = label_names
                .into_iter()
                .map(|name| {
                    json!({
                        "name": name,
                        "color": Value::Null,
                        "description": Value::Null,
                    })
                })
                .collect();
            let assignees: Vec<Value> = assignee_logins
                .into_iter()
                .map(|login| {
                    json!({
                        "id": login,
                        "login": login,
                        "name": Value::Null,
                        "avatarUrl": Value::Null,
                    })
                })
                .collect();
            Ok(json!({
                "labels": labels,
                "assignees": assignees,
                "truncated": false,
            }))
        }
        ScmRpc::IssuesLinkedThreads => {
            let issue_id = str_param(&params, &["issueId", "id"])
                .unwrap_or("")
                .to_owned();
            let threads = if issue_id.is_empty() {
                Vec::new()
            } else {
                state
                    .store
                    .read(move |conn| {
                        let mut stmt = conn.prepare(
                            "SELECT l.thread_id, t.project_id, t.title, t.archived_at_ms, t.settled
                             FROM scm_issue_linked_threads l
                             LEFT JOIN threads t ON t.thread_id = l.thread_id
                             WHERE l.issue_id = ?1 ORDER BY l.created_at_ms DESC",
                        )?;
                        let rows = stmt
                            .query_map([issue_id], |r| {
                                let thread_id: String = r.get(0)?;
                                let project_id: String =
                                    r.get::<_, Option<String>>(1)?.unwrap_or_default();
                                let title: String =
                                    r.get::<_, Option<String>>(2)?.unwrap_or_default();
                                let archived_at_ms: i64 =
                                    r.get::<_, Option<i64>>(3)?.unwrap_or(0);
                                let settled: i64 = r.get::<_, Option<i64>>(4)?.unwrap_or(0);
                                let archived_at = if archived_at_ms > 0 {
                                    Value::String(ms_to_iso_utc(archived_at_ms))
                                } else {
                                    Value::Null
                                };
                                Ok(json!({
                                    "id": non_blank_or(&thread_id, "unknown"),
                                    "projectId": non_blank_or(&project_id, "default"),
                                    "title": title,
                                    "archivedAt": archived_at,
                                    "settled": settled != 0,
                                }))
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    })
                    .await
                    .unwrap_or_default()
            };
            Ok(json!({ "threads": threads }))
        }
        ScmRpc::IssueTrackersList => {
            let trackers: Vec<Value> = state
                .scm
                .forge
                .list_issue_trackers()
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?
                .into_iter()
                .map(map_tracker_connection)
                .collect();
            Ok(json!({
                "trackers": trackers,
                "accounts": [],
                "bindings": {},
                "accountBindings": {},
            }))
        }
        ScmRpc::SourceControlStarred => {
            let repos = state
                .scm
                .forge
                .list_starred_repos()
                .await
                .unwrap_or_default();
            let target = str_param(&params, &["repository", "fullName", "repo"]);
            let is_starred = target.is_some_and(|name| {
                repos
                    .iter()
                    .any(|r| r.eq_ignore_ascii_case(name))
            });
            Ok(Value::Bool(is_starred))
        }
        ScmRpc::SourceControlStar => {
            let Some(full_name) = str_param(&params, &["repository", "fullName", "repo"]) else {
                return Ok(Value::Bool(false));
            };
            let starred = params
                .get("starred")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            match state.scm.forge.set_repo_starred(full_name, starred).await {
                Ok(()) => Ok(Value::Bool(starred)),
                Err(_) => Ok(Value::Bool(false)),
            }
        }
        ScmRpc::SourceControlLookupRepository => {
            let raw_url = str_param(&params, &["url", "repository", "repoUrl"]);
            let parsed = if let Some(u) = raw_url {
                parse_remote_url(u)
            } else {
                resolve_remote(&cwd).await
            };
            let Some(repo) = parsed else {
                return Err(DomainError::NotFound {
                    resource: "repository",
                    id: raw_url.unwrap_or(&cwd).to_owned(),
                    code: "repository_not_found",
                });
            };
            let provider = str_param(&params, &["provider"])
                .map(normalize_provider_kind)
                .unwrap_or_else(|| forge_provider_kind(repo.forge).to_owned());
            let ssh_url = format!("git@{}:{}.git", repo.host, repo.full_name);
            Ok(json!({
                "provider": provider,
                "nameWithOwner": non_blank_or(&repo.full_name, &repo.repo),
                "url": non_blank_or(&repo.web_url, &repo.raw_url),
                "sshUrl": ssh_url,
            }))
        }
        ScmRpc::SourceControlAppAccess => {
            let accounts = tracker_accounts_json(state).await;
            let connected = accounts
                .iter()
                .any(|a| a.get("connected").and_then(Value::as_bool).unwrap_or(false));
            Ok(json!({
                "status": if connected { "covered" } else { "signed-out" },
            }))
        }
        ScmRpc::SourceControlSignInCancel => Ok(Value::Null),
    }
}
