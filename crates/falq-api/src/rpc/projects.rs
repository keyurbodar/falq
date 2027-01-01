//! Project filesystem, workspace folder, editor launch, and agent session RPC handlers.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use falq_harnesses::find_binary_on_path;
use falq_scm::setup::load_project_config;
use falq_scm::{fs_safe, git, search};
use falq_types::DomainError;
use rusqlite::OptionalExtension;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::AppState;
use crate::rpc::orchestration::publish_shell_snapshot;

fn map_scm_err(err: falq_scm::ScmError) -> DomainError {
    match err {
        falq_scm::ScmError::PathEscape(msg) => DomainError::Forbidden {
            code: "path_escape",
            reason: "path_traversal",
            message: msg,
        },
        falq_scm::ScmError::NotFound(msg) => DomainError::NotFound {
            resource: "workspace_path",
            id: msg,
            code: "not_found",
        },
        falq_scm::ScmError::Invalid(msg) => DomainError::InvalidRequest {
            reason: "invalid_request",
            message: msg,
            detail: None,
        },
        other @ (falq_scm::ScmError::Git(_)
        | falq_scm::ScmError::WorktreeIsolationFailed(_)
        | falq_scm::ScmError::CheckoutBusy(_)
        | falq_scm::ScmError::SetupFailed(_)
        | falq_scm::ScmError::Forge(_)
        | falq_scm::ScmError::Store(_)
        | falq_scm::ScmError::Io(_)) => DomainError::Internal(other.to_string()),
    }
}

fn root_param(params: &Value) -> String {
    params
        .get("workspaceRoot")
        .or_else(|| params.get("root"))
        .or_else(|| params.get("cwd"))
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

fn stable_commands_hash(commands: &[String]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for cmd in commands {
        for b in cmd.as_bytes() {
            hash ^= u64::from(*b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        hash ^= 0x0a;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn extract_layout_commands(root: &Path) -> (Option<String>, Vec<String>) {
    let Some(cfg) = load_project_config(root) else {
        return (None, Vec::new());
    };
    let mut commands = Vec::new();
    if let Some(setup) = cfg.setup_script
        && !setup.trim().is_empty()
    {
        commands.push(setup);
    }
    if let Some(teardown) = cfg.teardown_script
        && !teardown.trim().is_empty()
    {
        commands.push(teardown);
    }
    (Some(cfg.source_file), commands)
}

fn editor_candidates(editor: &str) -> Vec<String> {
    let lower = editor.trim().to_ascii_lowercase();
    match lower.as_str() {
        "vscode" | "code" | "vs-code" => vec!["code".to_owned()],
        "vscode-insiders" | "code-insiders" => vec!["code-insiders".to_owned()],
        "cursor" => vec!["cursor".to_owned()],
        "zed" => vec!["zed".to_owned()],
        "windsurf" => vec!["windsurf".to_owned()],
        "nvim" | "neovim" => vec!["nvim".to_owned()],
        "vim" => vec!["vim".to_owned()],
        "emacs" => vec!["emacs".to_owned()],
        "intellij" | "idea" => vec!["idea".to_owned()],
        "webstorm" => vec!["webstorm".to_owned()],
        "sublime" | "subl" => vec!["subl".to_owned()],
        _ => vec![lower],
    }
}

async fn resolve_canonical_inside_root(root: &Path, rel: &str) -> Result<PathBuf, DomainError> {
    let raw_path = Path::new(rel);
    if raw_path.is_absolute() {
        return tokio::fs::canonicalize(raw_path)
            .await
            .or_else(|_| Ok(raw_path.to_path_buf()));
    }
    let rel_clean = fs_safe::validate_relative_path(rel).map_err(map_scm_err)?;
    let canon_root = tokio::fs::canonicalize(root).await.map_err(|e| {
        DomainError::InvalidRequest {
            reason: "invalid_workspace_root",
            message: format!("invalid workspace root {}: {e}", root.display()),
            detail: None,
        }
    })?;
    let target = canon_root.join(&rel_clean);
    if target.exists() {
        let canon_target = tokio::fs::canonicalize(&target).await.map_err(|e| {
            DomainError::Forbidden {
                code: "path_escape",
                reason: "path_traversal",
                message: format!("cannot resolve {rel}: {e}"),
            }
        })?;
        if !canon_target.starts_with(&canon_root) {
            return Err(DomainError::Forbidden {
                code: "path_escape",
                reason: "path_traversal",
                message: format!("symlink escape blocked: {rel}"),
            });
        }
        return Ok(canon_target);
    }
    // Check nearest existing ancestor stays inside workspace root.
    let mut anc = target.parent();
    while let Some(dir) = anc {
        if dir.exists() {
            let canon_dir = tokio::fs::canonicalize(dir).await.map_err(|e| {
                DomainError::Forbidden {
                    code: "path_escape",
                    reason: "path_traversal",
                    message: format!("cannot resolve parent of {rel}: {e}"),
                }
            })?;
            if !canon_dir.starts_with(&canon_root) {
                return Err(DomainError::Forbidden {
                    code: "path_escape",
                    reason: "path_traversal",
                    message: format!("symlink escape blocked: {rel}"),
                });
            }
            break;
        }
        anc = dir.parent();
    }
    Ok(target)
}

fn ms_to_iso(ms: i64) -> String {
    if ms <= 0 {
        return falq_wire::now_iso_utc();
    }
    jiff::Timestamp::from_millisecond(ms)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| falq_wire::now_iso_utc())
}

fn expand_tilde(raw: &str) -> PathBuf {
    if raw == "~" {
        if let Ok(home) = std::env::var("HOME")
            && !home.is_empty()
        {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = raw.strip_prefix("~/")
        && let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(raw)
}

fn mime_type_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "pdf" => Some("application/pdf"),
        "json" => Some("application/json"),
        "js" | "mjs" | "cjs" => Some("text/javascript"),
        "ts" | "tsx" | "mts" | "cts" => Some("text/typescript"),
        "html" | "htm" => Some("text/html"),
        "css" => Some("text/css"),
        "md" | "markdown" => Some("text/markdown"),
        "txt" | "log" => Some("text/plain"),
        "rs" | "py" | "go" | "java" | "c" | "h" | "cpp" | "cc" | "hpp" | "sh" | "toml" | "yaml"
        | "yml" | "xml" | "csv" => Some("text/plain"),
        "zip" => Some("application/zip"),
        "gz" | "tgz" => Some("application/gzip"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        _ => None,
    }
}

fn is_image_path(path: &str) -> bool {
    let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico" | "avif" | "bmp" | "tiff" | "tif"
    )
}

fn regex_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

fn compute_match_ranges(
    line: &str,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    is_regex: bool,
) -> Vec<Value> {
    if query.is_empty() || is_regex {
        return Vec::new();
    }
    let line_chars: Vec<char> = line.chars().collect();
    let query_chars: Vec<char> = if case_sensitive {
        query.chars().collect()
    } else {
        query.chars().flat_map(char::to_lowercase).collect()
    };
    if query_chars.is_empty() {
        return Vec::new();
    }
    // Precompute UTF-16 code unit offset at each char index.
    let mut utf16_offsets = Vec::with_capacity(line_chars.len() + 1);
    let mut off = 0usize;
    for ch in &line_chars {
        utf16_offsets.push(off);
        off += ch.len_utf16();
    }
    utf16_offsets.push(off);

    let mut ranges = Vec::new();
    let mut idx = 0usize;
    while idx < line_chars.len() {
        let mut q_idx = 0usize;
        let mut c_idx = idx;
        let mut matched = true;
        while q_idx < query_chars.len() {
            let Some(&ch) = line_chars.get(c_idx) else {
                matched = false;
                break;
            };
            if case_sensitive {
                if Some(&ch) != query_chars.get(q_idx) {
                    matched = false;
                    break;
                }
                q_idx += 1;
            } else {
                for lc in ch.to_lowercase() {
                    if query_chars.get(q_idx) != Some(&lc) {
                        matched = false;
                        break;
                    }
                    q_idx += 1;
                }
                if !matched {
                    break;
                }
            }
            c_idx += 1;
        }
        if matched && q_idx == query_chars.len() {
            let boundary_ok = if whole_word {
                let left_ok = idx == 0
                    || line_chars
                        .get(idx - 1)
                        .is_none_or(|c| !is_word_char(*c));
                let right_ok = line_chars.get(c_idx).is_none_or(|c| !is_word_char(*c));
                left_ok && right_ok
            } else {
                true
            };
            if boundary_ok {
                let start = utf16_offsets.get(idx).copied().unwrap_or(0);
                let end = utf16_offsets.get(c_idx).copied().unwrap_or(start);
                ranges.push(json!({ "start": start, "end": end }));
                idx = c_idx.max(idx + 1);
                continue;
            }
        }
        idx += 1;
    }
    ranges
}

fn build_project_json(
    id: &str,
    name: &str,
    workspace_root: &str,
    metadata_json: &str,
    created_at_ms: i64,
    updated_at_ms: i64,
    deleted_at_ms: Option<i64>,
) -> Value {
    let meta: Value = serde_json::from_str(metadata_json).unwrap_or_else(|_| json!({}));
    let default_model_selection = meta
        .get("defaultModelSelection")
        .cloned()
        .unwrap_or(Value::Null);
    let scripts = meta
        .get("scripts")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let mut obj = Map::new();
    obj.insert("id".to_owned(), Value::String(id.to_owned()));
    obj.insert("title".to_owned(), Value::String(name.to_owned()));
    obj.insert(
        "workspaceRoot".to_owned(),
        Value::String(workspace_root.to_owned()),
    );
    obj.insert("defaultModelSelection".to_owned(), default_model_selection);
    obj.insert("scripts".to_owned(), scripts);
    obj.insert("createdAt".to_owned(), Value::String(ms_to_iso(created_at_ms)));
    obj.insert("updatedAt".to_owned(), Value::String(ms_to_iso(updated_at_ms)));
    obj.insert(
        "deletedAt".to_owned(),
        deleted_at_ms.map_or(Value::Null, |ms| Value::String(ms_to_iso(ms))),
    );
    for opt_key in [
        "repositoryIdentity",
        "faviconPath",
        "projectIcon",
        "defaultThreadEnvMode",
        "autoPull",
        "trackedFolders",
        "pinnedAt",
        "archivedAt",
    ] {
        if let Some(v) = meta.get(opt_key) {
            obj.insert(opt_key.to_owned(), v.clone());
        }
    }
    Value::Object(obj)
}

async fn handle_project_mutation(
    state: &AppState,
    action: &str,
    params: &Value,
) -> Result<Value, DomainError> {
    let project_id = params
        .get("projectId")
        .or_else(|| params.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DomainError::InvalidRequest {
            reason: "missing_project_id",
            message: "projectId is required".to_owned(),
            detail: None,
        })?
        .to_owned();
    let now = jiff::Timestamp::now().as_millisecond();

    match action {
        "project.create" => {
            let title = params
                .get("title")
                .or_else(|| params.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_title",
                    message: "title is required".to_owned(),
                    detail: None,
                })?
                .to_owned();
            let workspace_root = params
                .get("workspaceRoot")
                .or_else(|| params.get("rootPath"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_workspace_root",
                    message: "workspaceRoot is required".to_owned(),
                    detail: None,
                })?
                .to_owned();
            if params
                .get("createWorkspaceRootIfMissing")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                tokio::fs::create_dir_all(Path::new(&workspace_root))
                    .await
                    .map_err(|e| DomainError::Internal(format!("create workspace root: {e}")))?;
            }
            let mut meta = Map::new();
            for key in ["defaultModelSelection", "scripts", "trackedFolders"] {
                if let Some(v) = params.get(key) {
                    meta.insert(key.to_owned(), v.clone());
                }
            }
            let meta_json = Value::Object(meta).to_string();
            let pid_db = project_id.clone();
            let title_db = title.clone();
            let root_db = workspace_root.clone();
            let meta_db = meta_json.clone();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "INSERT OR REPLACE INTO projects
                            (project_id, name, root_path, default_branch, metadata_json, created_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, 'main', ?4, ?5, ?5)",
                        rusqlite::params![pid_db, title_db, root_db, meta_db, now],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("persist project create: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(build_project_json(
                &project_id,
                &title,
                &workspace_root,
                &meta_json,
                now,
                now,
                None,
            ))
        }
        "project.update" => {
            let pid_lookup = project_id.clone();
            let existing = state
                .store
                .read(move |conn| {
                    conn.query_row(
                        "SELECT name, root_path, metadata_json, created_at_ms
                         FROM projects WHERE project_id = ?1",
                        [pid_lookup],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, i64>(3)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(Into::into)
                })
                .await
                .map_err(|e| DomainError::Internal(format!("lookup project: {e}")))?;
            let Some((old_name, old_root, old_meta_json, created_at_ms)) = existing else {
                return Err(DomainError::NotFound {
                    resource: "project",
                    id: project_id,
                    code: "project_not_found",
                });
            };
            let title = params
                .get("title")
                .or_else(|| params.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or(old_name);
            let workspace_root = params
                .get("workspaceRoot")
                .or_else(|| params.get("rootPath"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or(old_root);
            let mut meta_map = serde_json::from_str::<Value>(&old_meta_json)
                .ok()
                .and_then(|v| match v {
                    Value::Object(m) => Some(m),
                    Value::Null
                    | Value::Bool(_)
                    | Value::Number(_)
                    | Value::String(_)
                    | Value::Array(_) => None,
                })
                .unwrap_or_default();
            for key in [
                "defaultModelSelection",
                "autoPull",
                "projectIcon",
                "faviconPath",
                "defaultThreadEnvMode",
                "scripts",
                "trackedFolders",
            ] {
                if let Some(v) = params.get(key) {
                    meta_map.insert(key.to_owned(), v.clone());
                }
            }
            if let Some(pinned) = params.get("pinned").and_then(Value::as_bool) {
                meta_map.insert(
                    "pinnedAt".to_owned(),
                    if pinned {
                        Value::String(ms_to_iso(now))
                    } else {
                        Value::Null
                    },
                );
            }
            if let Some(archived) = params.get("archived").and_then(Value::as_bool) {
                meta_map.insert(
                    "archivedAt".to_owned(),
                    if archived {
                        Value::String(ms_to_iso(now))
                    } else {
                        Value::Null
                    },
                );
            }
            let meta_json = Value::Object(meta_map).to_string();
            let pid_db = project_id.clone();
            let title_db = title.clone();
            let root_db = workspace_root.clone();
            let meta_db = meta_json.clone();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "UPDATE projects
                         SET name = ?1, root_path = ?2, metadata_json = ?3, updated_at_ms = ?4
                         WHERE project_id = ?5",
                        rusqlite::params![title_db, root_db, meta_db, now, pid_db],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("persist project update: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(build_project_json(
                &project_id,
                &title,
                &workspace_root,
                &meta_json,
                created_at_ms,
                now,
                None,
            ))
        }
        "project.delete" => {
            let pid_lookup = project_id.clone();
            let existing = state
                .store
                .read(move |conn| {
                    conn.query_row(
                        "SELECT name, root_path, metadata_json, created_at_ms
                         FROM projects WHERE project_id = ?1",
                        [pid_lookup],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, i64>(3)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(Into::into)
                })
                .await
                .map_err(|e| DomainError::Internal(format!("lookup project: {e}")))?;
            let Some((name, root_path, meta_json, created_at_ms)) = existing else {
                return Err(DomainError::NotFound {
                    resource: "project",
                    id: project_id,
                    code: "project_not_found",
                });
            };
            let pid_db = project_id.clone();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "DELETE FROM projects WHERE project_id = ?1",
                        [pid_db],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("delete project: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(build_project_json(
                &project_id,
                &name,
                &root_path,
                &meta_json,
                created_at_ms,
                now,
                Some(now),
            ))
        }
        other => Err(DomainError::InvalidRequest {
            reason: "invalid_mutate_action",
            message: format!("unsupported mutate action '{other}'"),
            detail: None,
        }),
    }
}

/// Domain-scoped project/filesystem/workspace/agent-session RPC variants (zero wildcard arms).
pub(crate) enum ProjectsRpc {
    ListEntries,
    ListIgnoredFiles,
    ReadFile,
    SearchContents,
    SearchEntries,
    WriteFile,
    Mutate,
    EnsureScratch,
    CreateNew,
    CreateFromThread,
    MoveWorkspace,
    OpenInEditor,
    FilesystemBrowse,
    FilesystemGetMetadata,
    WorkspaceListFolders,
    WorkspaceScanFolders,
    WorkspaceTaskFolder,
    WorkspaceAddTaskFolderRepository,
    WorkspaceLayoutCommands,
    WorkspaceApproveLayoutCommands,
    AgentSessionsScan,
    AgentSessionsImport,
}

/// Dispatches `projects.*`, `filesystem.*`, `workspace.*`, `threads.moveWorkspace`,
/// `shell.openInEditor`, and `agentSessions.*`.
pub(crate) async fn dispatch(
    state: &AppState,
    method: ProjectsRpc,
    params: Value,
) -> Result<Value, DomainError> {
    match method {
        ProjectsRpc::ListEntries => {
            let root = root_param(&params);
            let root_path = Path::new(&root);
            let include_hidden = params
                .get("includeHidden")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let dir_rel = params
                .get("directoryPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != ".");
            let canon_root = tokio::fs::canonicalize(root_path).await.ok();
            let target_dir = if let Some(rel) = dir_rel {
                resolve_canonical_inside_root(root_path, rel).await?
            } else {
                canon_root.clone().unwrap_or_else(|| root_path.to_path_buf())
            };
            let raw_entries = fs_safe::list_entries(&target_dir, include_hidden)
                .map_err(map_scm_err)?;
            let strip_base = canon_root.as_deref().unwrap_or(root_path);
            let mapped: Vec<Value> = raw_entries
                .into_iter()
                .filter_map(|e| {
                    let rel = Path::new(&e.path)
                        .strip_prefix(strip_base)
                        .ok()
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_else(|| e.path.replace('\\', "/"));
                    if rel.is_empty() {
                        return None;
                    }
                    Some(json!({
                        "path": rel,
                        "kind": if e.is_dir { "directory" } else { "file" },
                    }))
                })
                .collect();
            let truncated = mapped.len() > 2000;
            Ok(json!({
                "entries": mapped.into_iter().take(2000).collect::<Vec<_>>(),
                "truncated": truncated,
            }))
        }
        ProjectsRpc::ListIgnoredFiles => {
            let root = root_param(&params);
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 5000))
                .unwrap_or(500);
            let query_lower = params
                .get("query")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            let root_path = Path::new(&root);
            let mut list: Vec<String> = match git::run_git(
                root_path,
                &["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
            )
            .await
            {
                Ok(raw) => raw
                    .split(|b| *b == 0)
                    .filter(|s| !s.is_empty())
                    .map(|s| String::from_utf8_lossy(s).replace('\\', "/"))
                    .collect(),
                Err(_) => {
                    let fetch = if query_lower.is_some() {
                        5000
                    } else {
                        limit.saturating_add(1)
                    };
                    search::list_ignored_files(root_path, fetch)
                }
            };
            list.retain(|rel| {
                !rel.is_empty()
                    && query_lower
                        .as_deref()
                        .is_none_or(|q| rel.to_ascii_lowercase().contains(q))
            });
            list.sort();
            let truncated = list.len() > limit;
            let files: Vec<Value> = list
                .into_iter()
                .take(limit)
                .map(|rel| {
                    let byte_length = std::fs::metadata(root_path.join(&rel))
                        .map(|m| m.len())
                        .unwrap_or(0);
                    json!({
                        "path": rel,
                        "byteLength": byte_length,
                    })
                })
                .collect();
            Ok(json!({
                "files": files,
                "truncated": truncated,
            }))
        }
        ProjectsRpc::ReadFile => {
            let root = root_param(&params);
            let rel = params
                .get("relativePath")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let allow_missing = params
                .get("allowMissing")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let max_bytes = params
                .get("maxBytes")
                .and_then(Value::as_u64)
                .unwrap_or(2 * 1024 * 1024);
            let read_res = {
                let p = Path::new(rel);
                if p.is_absolute() {
                    if let (Some(parent), Some(fname)) = (p.parent(), p.file_name().and_then(|s| s.to_str())) {
                        fs_safe::read_file_safe(parent, fname, max_bytes)
                    } else {
                        fs_safe::read_file_safe(Path::new(&root), rel, max_bytes)
                    }
                } else {
                    fs_safe::read_file_safe(Path::new(&root), rel, max_bytes)
                }
            };
            match read_res {
                Ok(contents) => {
                    let byte_length = contents.len() as u64;
                    Ok(json!({
                        "relativePath": rel,
                        "contents": contents,
                        "byteLength": byte_length,
                        "truncated": false,
                        "exists": true,
                        "readOnly": false,
                    }))
                }
                Err(falq_scm::ScmError::NotFound(_)) if allow_missing => Ok(json!({
                    "relativePath": rel,
                    "contents": "",
                    "byteLength": 0,
                    "truncated": false,
                    "exists": false,
                    "readOnly": false,
                })),
                Err(err) => Err(map_scm_err(err)),
            }
        }
        ProjectsRpc::WriteFile => {
            let root = root_param(&params);
            let rel = params
                .get("relativePath")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let contents = params
                .get("contents")
                .or_else(|| params.get("content"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let written =
                fs_safe::write_file_safe(Path::new(&root), rel, contents).map_err(map_scm_err)?;
            Ok(json!({
                "written": true,
                "relativePath": rel,
                "bytesWritten": written,
            }))
        }
        ProjectsRpc::SearchContents => {
            let root = root_param(&params);
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 2000))
                .unwrap_or(100);
            if query.is_empty() {
                return Ok(json!({
                    "matches": [],
                    "truncated": false,
                }));
            }
            let case_sensitive = params
                .get("caseSensitive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let whole_word = params
                .get("wholeWord")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let use_regex = params
                .get("useRegex")
                .or_else(|| params.get("isRegex"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let fetch_limit = limit.saturating_add(1);
            let (effective_query, effective_regex) = if !use_regex && whole_word {
                (format!(r"\b{}\b", regex_escape(query)), true)
            } else {
                (query.to_owned(), use_regex)
            };
            let mut regex_fallback_error: Option<String> = None;
            let raw_matches = match search::search_contents(
                Path::new(&root),
                &effective_query,
                case_sensitive,
                effective_regex,
                fetch_limit,
            ) {
                Ok(hits) => hits,
                Err(falq_scm::ScmError::Invalid(msg)) if use_regex => {
                    regex_fallback_error = Some(msg);
                    search::search_contents(
                        Path::new(&root),
                        query,
                        case_sensitive,
                        false,
                        fetch_limit,
                    )
                    .map_err(map_scm_err)?
                }
                Err(err) => return Err(map_scm_err(err)),
            };
            let range_is_regex = use_regex && regex_fallback_error.is_none();
            let truncated = raw_matches.len() > limit;
            let matches: Vec<Value> = raw_matches
                .into_iter()
                .filter(|m| !m.path.is_empty())
                .take(limit)
                .map(|m| {
                    let match_ranges = compute_match_ranges(
                        &m.line_text,
                        query,
                        case_sensitive,
                        whole_word,
                        range_is_regex,
                    );
                    json!({
                        "path": m.path,
                        "lineNumber": m.line_number.max(1),
                        "lineContent": m.line_text,
                        "matchRanges": match_ranges,
                    })
                })
                .collect();
            let mut resp = Map::new();
            resp.insert("matches".to_owned(), Value::Array(matches));
            resp.insert("truncated".to_owned(), Value::Bool(truncated));
            if let Some(err) = regex_fallback_error {
                resp.insert("regexFallbackError".to_owned(), Value::String(err));
            }
            Ok(Value::Object(resp))
        }
        ProjectsRpc::SearchEntries => {
            let root = root_param(&params);
            let query = params
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 2000))
                .unwrap_or(100);
            let kind = params.get("kind").and_then(Value::as_str);
            let image_only = params
                .get("imageOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if kind == Some("directory") {
                return Ok(json!({
                    "entries": [],
                    "truncated": false,
                }));
            }
            let fetch_limit = if image_only {
                5000
            } else {
                limit.saturating_add(1)
            };
            let raw_entries: Vec<_> = search::search_entries(Path::new(&root), query, fetch_limit)
                .into_iter()
                .filter(|m| !m.path.is_empty() && (!image_only || is_image_path(&m.path)))
                .collect();
            let truncated = raw_entries.len() > limit;
            let entries: Vec<Value> = raw_entries
                .into_iter()
                .take(limit)
                .map(|m| {
                    json!({
                        "path": m.path,
                        "kind": "file",
                    })
                })
                .collect();
            Ok(json!({
                "entries": entries,
                "truncated": truncated,
            }))
        }
        ProjectsRpc::Mutate => {
            let action = params
                .get("action")
                .or_else(|| params.get("op"))
                .or_else(|| params.get("type"))
                .or_else(|| params.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if matches!(action, "project.create" | "project.update" | "project.delete") {
                return handle_project_mutation(state, action, &params).await;
            }
            let root = root_param(&params);
            let root_path = Path::new(&root);
            let rel = params
                .get("relativePath")
                .or_else(|| params.get("path"))
                .or_else(|| params.get("from"))
                .and_then(Value::as_str)
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_path",
                    message: "relativePath or path is required".to_owned(),
                    detail: None,
                })?;

            let target = resolve_canonical_inside_root(root_path, rel).await?;
            match action {
                "createFile" | "create_file" | "touch" => {
                    if let Some(parent) = target.parent() {
                        tokio::fs::create_dir_all(parent)
                            .await
                            .map_err(|e| DomainError::Internal(format!("create parent dir: {e}")))?;
                    }
                    let content = params
                        .get("contents")
                        .or_else(|| params.get("content"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    tokio::fs::write(&target, content.as_bytes())
                        .await
                        .map_err(|e| DomainError::Internal(format!("create file: {e}")))?;
                    Ok(json!({
                        "mutated": true,
                        "action": "createFile",
                        "path": rel,
                        "bytesWritten": content.len(),
                    }))
                }
                "createDir" | "create_dir" | "mkdir" => {
                    tokio::fs::create_dir_all(&target)
                        .await
                        .map_err(|e| DomainError::Internal(format!("create dir: {e}")))?;
                    Ok(json!({
                        "mutated": true,
                        "action": "createDir",
                        "path": rel,
                    }))
                }
                "rename" | "move" => {
                    let new_rel = params
                        .get("newRelativePath")
                        .or_else(|| params.get("newPath"))
                        .or_else(|| params.get("to"))
                        .and_then(Value::as_str)
                        .ok_or_else(|| DomainError::InvalidRequest {
                            reason: "missing_destination",
                            message: "newRelativePath or to is required".to_owned(),
                            detail: None,
                        })?;
                    let dest = resolve_canonical_inside_root(root_path, new_rel).await?;
                    if let Some(parent) = dest.parent() {
                        tokio::fs::create_dir_all(parent)
                            .await
                            .map_err(|e| DomainError::Internal(format!("create dest parent: {e}")))?;
                    }
                    tokio::fs::rename(&target, &dest)
                        .await
                        .map_err(|e| DomainError::Internal(format!("rename path: {e}")))?;
                    Ok(json!({
                        "mutated": true,
                        "action": "rename",
                        "from": rel,
                        "to": new_rel,
                    }))
                }
                "delete" | "remove" => {
                    let meta = tokio::fs::symlink_metadata(&target).await.map_err(|e| {
                        DomainError::NotFound {
                            resource: "workspace_path",
                            id: format!("{rel}: {e}"),
                            code: "not_found",
                        }
                    })?;
                    if meta.is_dir() && !meta.file_type().is_symlink() {
                        tokio::fs::remove_dir_all(&target)
                            .await
                            .map_err(|e| DomainError::Internal(format!("remove dir: {e}")))?;
                    } else {
                        tokio::fs::remove_file(&target)
                            .await
                            .map_err(|e| DomainError::Internal(format!("remove file: {e}")))?;
                    }
                    Ok(json!({
                        "mutated": true,
                        "action": "delete",
                        "path": rel,
                    }))
                }
                other => Err(DomainError::InvalidRequest {
                    reason: "invalid_mutate_action",
                    message: format!("unsupported mutate action '{other}'"),
                    detail: None,
                }),
            }
        }
        ProjectsRpc::EnsureScratch => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("scratch_{}", Uuid::new_v4().simple()));
            let root_path = params
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(crate::rpc::server::canonical_scratch_root()));
            tokio::fs::create_dir_all(&root_path)
                .await
                .map_err(|e| DomainError::Internal(format!("create scratch dir: {e}")))?;
            let root_str = root_path.to_string_lossy().into_owned();
            let pid = id.clone();
            let root_db = root_str.clone();
            let now = jiff::Timestamp::now().as_millisecond();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "INSERT OR REPLACE INTO projects
                            (project_id, name, root_path, default_branch, metadata_json, created_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, 'main', '{\"scratch\":true}', ?4, ?4)",
                        rusqlite::params![pid, "Scratch", root_db, now],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("persist scratch project: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({
                "id": id,
                "projectId": id,
                "name": "No project",
                "title": "No project",
                "workspaceRoot": root_str,
                "rootPath": root_str,
                "isScratch": true,
                "projectIcon": { "kind": "lucide", "name": "message-square-dashed", "color": "gray" },
            }))
        }
        ProjectsRpc::CreateNew => {
            let id = params
                .get("id")
                .or_else(|| params.get("projectId"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("proj_{}", Uuid::new_v4().simple()));
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("New Project")
                .to_owned();
            let root_str = params
                .get("workspaceRoot")
                .or_else(|| params.get("rootPath"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    std::env::temp_dir()
                        .join("falq-projects")
                        .join(&id)
                        .to_string_lossy()
                        .into_owned()
                });
            let root_path = Path::new(&root_str);
            tokio::fs::create_dir_all(root_path)
                .await
                .map_err(|e| DomainError::Internal(format!("create project dir: {e}")))?;
            if !root_path.join(".git").exists() {
                git::git_init(root_path, None).await.map_err(map_scm_err)?;
            }
            let pid = id.clone();
            let name_db = name.clone();
            let root_db = root_str.clone();
            let now = jiff::Timestamp::now().as_millisecond();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "INSERT OR REPLACE INTO projects
                            (project_id, name, root_path, default_branch, metadata_json, created_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, 'main', '{}', ?4, ?4)",
                        rusqlite::params![pid, name_db, root_db, now],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("persist project: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({
                "id": id,
                "projectId": id,
                "name": name,
                "workspaceRoot": root_str,
                "rootPath": root_str,
            }))
        }
        ProjectsRpc::CreateFromThread => {
            let thread_id = params
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_thread_id",
                    message: "threadId is required".to_owned(),
                    detail: None,
                })?
                .to_owned();
            let tid_lookup = thread_id.clone();
            let thread_info = state
                .store
                .read(move |conn| {
                    conn.query_row(
                        "SELECT title, workspace_path, worktree_path, branch_name
                         FROM threads WHERE thread_id = ?1",
                        [tid_lookup],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(Into::into)
                })
                .await
                .map_err(|e| DomainError::Internal(format!("lookup thread: {e}")))?;
            let Some((title, ws_path, wt_path, branch_name)) = thread_info else {
                return Err(DomainError::NotFound {
                    resource: "thread",
                    id: thread_id,
                    code: "thread_not_found",
                });
            };
            let root_str = if !wt_path.trim().is_empty() {
                wt_path
            } else if !ws_path.trim().is_empty() {
                ws_path
            } else {
                return Err(DomainError::InvalidRequest {
                    reason: "missing_thread_workspace",
                    message: "thread has no workspacePath or worktreePath".to_owned(),
                    detail: None,
                });
            };
            tokio::fs::create_dir_all(Path::new(&root_str))
                .await
                .map_err(|e| DomainError::Internal(format!("create project dir: {e}")))?;
            let project_id = format!("proj_{}", Uuid::new_v4().simple());
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    if !title.trim().is_empty() {
                        Some(title)
                    } else {
                        Path::new(&root_str)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .map(str::to_owned)
                    }
                })
                .unwrap_or_else(|| "Project".to_owned());
            let default_branch = if branch_name.trim().is_empty() {
                "main".to_owned()
            } else {
                branch_name
            };
            let pid_db = project_id.clone();
            let name_db = name.clone();
            let root_db = root_str.clone();
            let branch_db = default_branch.clone();
            let tid_db = thread_id.clone();
            let now = jiff::Timestamp::now().as_millisecond();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "INSERT INTO projects
                            (project_id, name, root_path, default_branch, metadata_json, created_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, ?4, '{}', ?5, ?5)",
                        rusqlite::params![pid_db, name_db, root_db, branch_db, now],
                    )?;
                    conn.execute(
                        "UPDATE threads SET project_id = ?1, updated_at_ms = ?2 WHERE thread_id = ?3",
                        rusqlite::params![pid_db, now, tid_db],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("create project from thread: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({
                "id": project_id,
                "projectId": project_id,
                "threadId": thread_id,
                "name": name,
                "workspaceRoot": root_str,
                "rootPath": root_str,
                "defaultBranch": default_branch,
            }))
        }
        ProjectsRpc::MoveWorkspace => {
            let thread_id = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let workspace_path = params
                .get("workspacePath")
                .or_else(|| params.get("workspaceRoot"))
                .and_then(Value::as_str)
                .unwrap_or("");
            state
                .orchestration
                .move_thread_workspace(thread_id, workspace_path)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({
                "projectId": params
                    .get("projectId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("default"),
                "cwd": if workspace_path.trim().is_empty() { "." } else { workspace_path },
            }))
        }
        ProjectsRpc::OpenInEditor => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or(".");
            let editor = params
                .get("editor")
                .and_then(Value::as_str)
                .unwrap_or("vscode");
            let found = editor_candidates(editor)
                .into_iter()
                .find_map(|bin| find_binary_on_path(&bin));
            let Some(binary_path) = found else {
                return Err(DomainError::NotFound {
                    resource: "editor",
                    id: editor.to_owned(),
                    code: "editor_not_found",
                });
            };
            std::process::Command::new(&binary_path)
                .arg(path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| DomainError::Internal(format!("spawn editor {editor}: {e}")))?;
            Ok(json!({
                "opened": true,
                "editor": editor,
                "binary": binary_path.to_string_lossy(),
                "path": path,
            }))
        }
        ProjectsRpc::FilesystemBrowse => {
            let raw_input = params
                .get("partialPath")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            let base_cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(expand_tilde);
            let target = match raw_input {
                Some(raw) => {
                    let expanded = expand_tilde(raw.trim());
                    if expanded.is_absolute() {
                        expanded
                    } else if let Some(cwd) = base_cwd {
                        cwd.join(expanded)
                    } else {
                        std::env::current_dir()
                            .unwrap_or_else(|_| PathBuf::from("."))
                            .join(expanded)
                    }
                }
                None => base_cwd.unwrap_or_else(|| {
                    std::env::var("HOME")
                        .map(PathBuf::from)
                        .or_else(|_| std::env::current_dir())
                        .unwrap_or_else(|_| PathBuf::from("."))
                }),
            };
            let (dir, prefix) = if target.is_dir() {
                (target, None)
            } else if let Some(parent) = target.parent()
                && !parent.as_os_str().is_empty()
                && parent.is_dir()
            {
                let pref = target
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(str::to_owned);
                (parent.to_path_buf(), pref)
            } else {
                (target, None)
            };
            let include_hidden = params
                .get("includeHidden")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| prefix.as_deref().is_some_and(|p| p.starts_with('.')));
            let raw_entries =
                fs_safe::list_entries(&dir, include_hidden).map_err(map_scm_err)?;
            let prefix_lower = prefix.as_deref().map(str::to_ascii_lowercase);
            let entries: Vec<Value> = raw_entries
                .into_iter()
                .filter(|e| {
                    !e.name.is_empty()
                        && !e.path.is_empty()
                        && prefix_lower
                            .as_deref()
                            .is_none_or(|p| e.name.to_ascii_lowercase().starts_with(p))
                })
                .map(|e| {
                    json!({
                        "name": e.name,
                        "fullPath": e.path,
                    })
                })
                .collect();
            let parent_path = dir.to_string_lossy().into_owned();
            let parent_path = if parent_path.trim().is_empty() {
                "/".to_owned()
            } else {
                parent_path
            };
            Ok(json!({
                "parentPath": parent_path,
                "entries": entries,
            }))
        }
        ProjectsRpc::FilesystemGetMetadata => {
            let paths: Vec<Option<String>> =
                if let Some(arr) = params.get("paths").and_then(Value::as_array) {
                    arr.iter()
                        .take(64)
                        .map(|v| v.as_str().map(str::to_owned))
                        .collect()
                } else if let Some(single) = params.get("path").and_then(Value::as_str) {
                    vec![Some(single.to_owned())]
                } else {
                    Vec::new()
                };
            let mut entries = Vec::with_capacity(paths.len());
            for maybe_path in paths {
                let Some(raw) = maybe_path.filter(|s| !s.trim().is_empty()) else {
                    entries.push(Value::Null);
                    continue;
                };
                let expanded = expand_tilde(&raw);
                match tokio::fs::metadata(&expanded).await {
                    Ok(m) if m.is_file() => {
                        let mut obj = Map::new();
                        obj.insert("kind".to_owned(), Value::String("file".to_owned()));
                        obj.insert("byteLength".to_owned(), Value::from(m.len()));
                        if let Some(mime) = mime_type_for_path(&expanded) {
                            obj.insert("mimeType".to_owned(), Value::String(mime.to_owned()));
                        }
                        entries.push(Value::Object(obj));
                    }
                    Ok(m) if m.is_dir() => {
                        entries.push(json!({ "kind": "directory" }));
                    }
                    Ok(_) => {
                        entries.push(json!({ "kind": "other" }));
                    }
                    Err(_) => {
                        entries.push(Value::Null);
                    }
                }
            }
            Ok(json!({ "entries": entries }))
        }
        ProjectsRpc::WorkspaceListFolders => {
            let raw_projects: Vec<(String, String, String)> = state
                .store
                .read(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT project_id, name, root_path FROM projects ORDER BY updated_at_ms DESC",
                    )?;
                    let rows = stmt
                        .query_map([], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                            ))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .await
                .unwrap_or_default();
            let mut folders = Vec::with_capacity(raw_projects.len());
            for (id, raw_name, raw_path) in raw_projects {
                if raw_path.trim().is_empty() {
                    continue;
                }
                let name = if !raw_name.trim().is_empty() {
                    raw_name.trim().to_owned()
                } else if !id.trim().is_empty() {
                    id.trim().to_owned()
                } else {
                    "folder".to_owned()
                };
                let path = Path::new(&raw_path);
                let (folder_state, has_commits) = if !path.is_dir() {
                    ("missing", None)
                } else if path.join(".git").exists() {
                    let commits = git::run_git_text(path, &["rev-parse", "--verify", "HEAD"])
                        .await
                        .is_ok();
                    ("git", Some(commits))
                } else {
                    ("plain", None)
                };
                let mut obj = Map::new();
                obj.insert("name".to_owned(), Value::String(name));
                obj.insert("path".to_owned(), Value::String(raw_path));
                obj.insert("state".to_owned(), Value::String(folder_state.to_owned()));
                obj.insert("discovered".to_owned(), Value::Bool(false));
                if let Some(commits) = has_commits {
                    obj.insert("hasCommits".to_owned(), Value::Bool(commits));
                }
                folders.push(Value::Object(obj));
            }
            Ok(json!({ "folders": folders }))
        }
        ProjectsRpc::WorkspaceScanFolders => {
            let root_raw = params
                .get("workspaceRoot")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    std::env::current_dir()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_else(|_| "/".to_owned())
                });
            let root_path = std::path::PathBuf::from(&root_raw);
            let is_git_repo = root_path.join(".git").exists();
            let mut folders = Vec::new();
            if let Ok(entries) = std::fs::read_dir(&root_path) {
                for entry in entries.flatten().take(64) {
                    let p = entry.path();
                    if !p.is_dir() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with('.') {
                        continue;
                    }
                    let child_git = p.join(".git").exists();
                    if child_git {
                        folders.push(json!({
                            "path": p.to_string_lossy(),
                            "name": name,
                            "isGitRepository": true,
                            "source": "child",
                        }));
                    }
                }
            }
            Ok(json!({
                "workspaceRoot": root_raw,
                "isGitRepository": is_git_repo,
                "codeWorkspaceFile": Value::Null,
                "folders": folders,
            }))
        }
        ProjectsRpc::WorkspaceTaskFolder => {
            let project_id = params
                .get("projectId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let thread_id = params
                .get("threadId")
                .or_else(|| params.get("taskId"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let explicit_root = params
                .get("workspaceRoot")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);

            let row = state
                .store
                .read(move |conn| {
                    if let Some(pid) = project_id {
                        conn.query_row(
                            "SELECT project_id, name, root_path, default_branch FROM projects WHERE project_id = ?1",
                            [pid],
                            |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, String>(1)?,
                                    r.get::<_, String>(2)?,
                                    r.get::<_, String>(3)?,
                                ))
                            },
                        )
                        .optional()
                        .map_err(Into::into)
                    } else if let Some(tid) = thread_id {
                        conn.query_row(
                            "SELECT p.project_id, p.name, p.root_path, p.default_branch
                             FROM threads t
                             LEFT JOIN projects p ON p.project_id = t.project_id
                             WHERE t.thread_id = ?1 AND p.project_id IS NOT NULL",
                            [tid],
                            |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, String>(1)?,
                                    r.get::<_, String>(2)?,
                                    r.get::<_, String>(3)?,
                                ))
                            },
                        )
                        .optional()
                        .map_err(Into::into)
                    } else if let Some(root) = explicit_root {
                        conn.query_row(
                            "SELECT project_id, name, root_path, default_branch FROM projects WHERE root_path = ?1",
                            [root],
                            |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, String>(1)?,
                                    r.get::<_, String>(2)?,
                                    r.get::<_, String>(3)?,
                                ))
                            },
                        )
                        .optional()
                        .map_err(Into::into)
                    } else {
                        Ok(None)
                    }
                })
                .await
                .unwrap_or(None);

            match row {
                Some((id, _name, root_path, default_branch)) => {
                    Ok(json!({
                        "taskFolder": {
                            "root": root_path,
                            "projectId": id,
                            "projectRoot": root_path,
                            "anchor": root_path,
                            "projectPath": root_path,
                            "projectIsWorktree": false,
                            "repositories": [],
                            "baseBranch": if default_branch.trim().is_empty() { Value::Null } else { Value::String(default_branch) },
                        }
                    }))
                }
                None => Ok(json!({ "taskFolder": Value::Null })),
            }
        }
        ProjectsRpc::WorkspaceAddTaskFolderRepository => {
            let repo_path = params
                .get("repositoryPath")
                .or_else(|| params.get("workspaceRoot"))
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_repository_path",
                    message: "repositoryPath or path is required".to_owned(),
                    detail: None,
                })?
                .to_owned();
            let p = Path::new(&repo_path);
            if !tokio::fs::try_exists(p).await.unwrap_or(false) {
                return Err(DomainError::NotFound {
                    resource: "repository_path",
                    id: repo_path,
                    code: "not_found",
                });
            }
            let is_git_repo = git::repo_root(p).await.is_ok();
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .or_else(|| p.file_name().and_then(|s| s.to_str()).map(str::to_owned))
                .unwrap_or_else(|| "repository".to_owned());
            let pid = params
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("proj_{}", Uuid::new_v4().simple()));
            let pid_db = pid.clone();
            let name_db = name.clone();
            let path_db = repo_path.clone();
            let now = jiff::Timestamp::now().as_millisecond();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "INSERT OR REPLACE INTO projects
                            (project_id, name, root_path, default_branch, metadata_json, created_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, 'main', '{}', ?4, ?4)",
                        rusqlite::params![pid_db, name_db, path_db, now],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("persist task folder repository: {e}")))?;
            publish_shell_snapshot(&state.store, &state.hub).await;
            Ok(json!({
                "added": true,
                "projectId": pid,
                "name": name,
                "path": repo_path,
                "isGitRepo": is_git_repo,
            }))
        }
        ProjectsRpc::WorkspaceLayoutCommands => {
            let root = root_param(&params);
            let (source_file, commands) = extract_layout_commands(Path::new(&root));
            let hash = stable_commands_hash(&commands);
            let root_db = root.clone();
            let approved_hash: Option<String> = state
                .store
                .read(move |conn| {
                    conn.query_row(
                        "SELECT commands_hash FROM scm_workspace_layout_approvals WHERE workspace_path = ?1",
                        [root_db],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(Into::into)
                })
                .await
                .unwrap_or(None);
            let approved = !commands.is_empty() && approved_hash.as_deref() == Some(hash.as_str());
            Ok(json!({
                "workspaceRoot": root,
                "sourceFile": source_file,
                "commands": commands,
                "commandsHash": hash,
                "approved": approved,
            }))
        }
        ProjectsRpc::WorkspaceApproveLayoutCommands => {
            let root = root_param(&params);
            let explicit_commands: Option<Vec<String>> = params
                .get("commands")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                });
            let commands = match explicit_commands {
                Some(cmds) => cmds,
                None => extract_layout_commands(Path::new(&root)).1,
            };
            let hash = params
                .get("commandsHash")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| stable_commands_hash(&commands));
            let root_db = root.clone();
            let hash_db = hash.clone();
            let now = jiff::Timestamp::now().as_millisecond();
            state
                .store
                .write(move |conn| {
                    conn.execute(
                        "INSERT OR REPLACE INTO scm_workspace_layout_approvals
                            (workspace_path, commands_hash, approved_at_ms)
                         VALUES (?1, ?2, ?3)",
                        rusqlite::params![root_db, hash_db, now],
                    )?;
                    Ok(())
                })
                .await
                .map_err(|e| DomainError::Internal(format!("persist layout approval: {e}")))?;
            Ok(json!({
                "commands": commands,
            }))
        }
        ProjectsRpc::AgentSessionsScan => {
            let provider = params
                .get("providerId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            let sessions = state
                .orchestration
                .agent_sessions_scan(provider)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;

            struct CandidateAcc {
                title: String,
                sources: Vec<&'static str>,
                thread_count: u64,
                last_active_ms: i64,
                all_imported: bool,
            }

            let mut by_path: std::collections::BTreeMap<String, CandidateAcc> =
                std::collections::BTreeMap::new();
            for s in sessions {
                let path = s.workspace_path.trim().to_owned();
                if path.is_empty() {
                    continue;
                }
                let src = match s.provider_id.trim().to_ascii_lowercase().as_str() {
                    "claude" | "claudeagent" | "claude-agent" | "claude_agent" => {
                        Some("claudeAgent")
                    }
                    "codex" => Some("codex"),
                    "pi" => Some("pi"),
                    _ => None,
                };
                let active_ms = s.discovered_at_ms.max(s.imported_at_ms);
                let acc = by_path.entry(path.clone()).or_insert_with(|| {
                    let derived_title = Path::new(&path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(str::trim)
                        .filter(|n| !n.is_empty())
                        .or_else(|| {
                            let t = s.title.trim();
                            if t.is_empty() { None } else { Some(t) }
                        })
                        .unwrap_or(&path)
                        .to_owned();
                    CandidateAcc {
                        title: derived_title,
                        sources: Vec::new(),
                        thread_count: 0,
                        last_active_ms: 0,
                        all_imported: true,
                    }
                });
                if let Some(src_name) = src
                    && !acc.sources.contains(&src_name)
                {
                    acc.sources.push(src_name);
                }
                acc.thread_count = acc.thread_count.saturating_add(1);
                if active_ms > acc.last_active_ms {
                    acc.last_active_ms = active_ms;
                }
                if !s.imported {
                    acc.all_imported = false;
                }
            }

            let candidates: Vec<Value> = by_path
                .into_iter()
                .map(|(path, acc)| {
                    let last_active_at = if acc.last_active_ms > 0 {
                        Value::String(ms_to_iso(acc.last_active_ms))
                    } else {
                        Value::Null
                    };
                    json!({
                        "path": path,
                        "title": acc.title,
                        "sources": acc.sources,
                        "threadCount": acc.thread_count,
                        "lastActiveAt": last_active_at,
                        "alreadyImported": acc.all_imported,
                    })
                })
                .collect();

            Ok(json!({
                "candidates": candidates,
                "scannedAt": falq_wire::now_iso_utc(),
                "truncated": false,
            }))
        }
        ProjectsRpc::AgentSessionsImport => {
            let provider = params
                .get("providerId")
                .and_then(Value::as_str)
                .unwrap_or("claudeAgent");
            let ext_id = params
                .get("externalId")
                .or_else(|| params.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let ws = params
                .get("workspacePath")
                .and_then(Value::as_str)
                .unwrap_or(".");
            let title = params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Imported Session");
            let _rec = state
                .orchestration
                .agent_sessions_import(provider, ext_id, ws, title)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({
                "importedCount": 1,
                "skippedCount": 0,
            }))
        }
    }
}
