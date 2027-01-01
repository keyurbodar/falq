//! High-performance native Git CLI engine:
//! - `git status --porcelain=v2 -z` NUL-delimited parser
//! - branch / status / log / stage / unstage / commit / push / pull / stash / stacked-actions
//! - worktree add (with `WorktreeIsolationPolicy::FailClosed`), remove, prune, list
//! - sparse-checkout cone configuration
//! - safe branch naming (`agent/<slug>/<id>`)
//! - dirty-tree binary diff replay & handoff git bundles
//! - shared-checkout guard (`assert_checkout_idle`)

use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::process::Command;

use crate::types::{
    ActiveCheckoutThread, GitCommitSummary, GitRefInfo, GitStatusEntry, GitStatusSnapshot,
    GitWorktreeInfo, StackedAction, WorktreeIsolationPolicy,
};
use crate::ScmError;

/// Runs a git subcommand inside `cwd` without invoking a shell, applying hardened
/// `falq_guard::git` protocol/hook/fsmonitor flags and non-interactive environment.
pub async fn run_git(cwd: &Path, args: &[&str]) -> Result<Vec<u8>, ScmError> {
    let mut cmd = Command::new("git");
    cmd.args(falq_guard::git::HARDENED_GIT_FLAGS)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for &(k, v) in falq_guard::git::HARDENED_GIT_ENV {
        cmd.env(k, v);
    }
    let output = cmd
        .output()
        .await
        .map_err(|e| ScmError::Git(format!("failed to spawn git {:?}: {e}", args)))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(ScmError::Git(format!(
            "git {} failed (exit {:?}): {}",
            args.join(" "),
            output.status.code(),
            stderr
        )));
    }
    Ok(output.stdout)
}

/// Runs a git subcommand and decodes stdout as trimmed UTF-8.
pub async fn run_git_text(cwd: &Path, args: &[&str]) -> Result<String, ScmError> {
    let bytes = run_git(cwd, args).await?;
    Ok(String::from_utf8_lossy(&bytes).trim().to_owned())
}

/// Initializes a new git repository (`vcs.init`).
pub async fn git_init(dir: &Path, initial_branch: Option<&str>) -> Result<String, ScmError> {
    if let Some(branch) = initial_branch {
        run_git_text(dir, &["init", "-b", branch]).await
    } else {
        run_git_text(dir, &["init"]).await
    }
}

/// Resolves the canonical repository root for `cwd`.
pub async fn repo_root(cwd: &Path) -> Result<PathBuf, ScmError> {
    let out = run_git_text(cwd, &["rev-parse", "--show-toplevel"]).await?;
    Ok(PathBuf::from(out))
}

/// Parses `git status --porcelain=v2 --branch -z` output with zero quoting ambiguities.
#[must_use]
pub fn parse_porcelain_v2_z(repo_root: &str, raw: &[u8]) -> GitStatusSnapshot {
    let mut snap = GitStatusSnapshot {
        repo_root: repo_root.to_owned(),
        ..Default::default()
    };

    let records: Vec<&[u8]> = raw.split(|b| *b == 0).filter(|s| !s.is_empty()).collect();
    let mut idx = 0usize;

    while idx < records.len() {
        let rec = String::from_utf8_lossy(records[idx]);
        idx += 1;

        if let Some(oid) = rec.strip_prefix("# branch.oid ") {
            if oid == "(initial)" {
                snap.head_oid = None;
            } else {
                snap.head_oid = Some(oid.to_owned());
            }
        } else if let Some(head) = rec.strip_prefix("# branch.head ") {
            if head == "(detached)" {
                snap.detached = true;
                snap.branch = None;
            } else {
                snap.detached = false;
                snap.branch = Some(head.to_owned());
            }
        } else if let Some(upstream) = rec.strip_prefix("# branch.upstream ") {
            snap.upstream = Some(upstream.to_owned());
        } else if let Some(ab) = rec.strip_prefix("# branch.ab ") {
            for part in ab.split_whitespace() {
                if let Some(a) = part.strip_prefix('+') {
                    snap.ahead = a.parse().unwrap_or(0);
                } else if let Some(b) = part.strip_prefix('-') {
                    snap.behind = b.parse().unwrap_or(0);
                }
            }
        } else if let Some(rest) = rec.strip_prefix("1 ") {
            // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            let parts: Vec<&str> = rest.splitn(8, ' ').collect();
            if parts.len() == 8 {
                let xy: Vec<char> = parts[0].chars().collect();
                let x = xy.first().copied().unwrap_or('.');
                let y = xy.get(1).copied().unwrap_or('.');
                snap.entries.push(GitStatusEntry {
                    path: parts[7].to_owned(),
                    orig_path: None,
                    index_status: x,
                    worktree_status: y,
                    staged: x != '.',
                    unstaged: y != '.',
                    untracked: false,
                    conflicted: false,
                });
            }
        } else if let Some(rest) = rec.strip_prefix("2 ") {
            // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
            let parts: Vec<&str> = rest.splitn(9, ' ').collect();
            let orig_path = if idx < records.len() {
                let op = String::from_utf8_lossy(records[idx]).into_owned();
                idx += 1;
                Some(op)
            } else {
                None
            };
            if parts.len() == 9 {
                let xy: Vec<char> = parts[0].chars().collect();
                let x = xy.first().copied().unwrap_or('.');
                let y = xy.get(1).copied().unwrap_or('.');
                snap.entries.push(GitStatusEntry {
                    path: parts[8].to_owned(),
                    orig_path,
                    index_status: x,
                    worktree_status: y,
                    staged: x != '.',
                    unstaged: y != '.',
                    untracked: false,
                    conflicted: false,
                });
            }
        } else if let Some(rest) = rec.strip_prefix("u ") {
            // Unmerged entry: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let parts: Vec<&str> = rest.splitn(10, ' ').collect();
            if parts.len() == 10 {
                let xy: Vec<char> = parts[0].chars().collect();
                let x = xy.first().copied().unwrap_or('U');
                let y = xy.get(1).copied().unwrap_or('U');
                snap.entries.push(GitStatusEntry {
                    path: parts[9].to_owned(),
                    orig_path: None,
                    index_status: x,
                    worktree_status: y,
                    staged: true,
                    unstaged: true,
                    untracked: false,
                    conflicted: true,
                });
            }
        } else if let Some(path) = rec.strip_prefix("? ") {
            snap.entries.push(GitStatusEntry {
                path: path.to_owned(),
                orig_path: None,
                index_status: '?',
                worktree_status: '?',
                staged: false,
                unstaged: false,
                untracked: true,
                conflicted: false,
            });
        }
    }

    snap
}

/// Captures live repository status using `git status --porcelain=v2 --branch -z`.
pub async fn status(cwd: &Path) -> Result<GitStatusSnapshot, ScmError> {
    let root = repo_root(cwd).await?;
    let raw = run_git(&root, &["status", "--porcelain=v2", "--branch", "-z"]).await?;
    Ok(parse_porcelain_v2_z(&root.to_string_lossy(), &raw))
}

/// Lists branches and tags (`vcs.listRefs`).
pub async fn list_refs(cwd: &Path) -> Result<Vec<GitRefInfo>, ScmError> {
    let fmt = "%(refname)\x1f%(refname:short)\x1f%(objectname)\x1f%(HEAD)";
    let out = run_git_text(
        cwd,
        &[
            "for-each-ref",
            &format!("--format={fmt}"),
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )
    .await?;
    let mut refs = Vec::new();
    for line in out.lines().filter(|l| !l.trim().is_empty()) {
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() == 4 {
            refs.push(GitRefInfo {
                name: parts[0].to_owned(),
                short_name: parts[1].to_owned(),
                oid: parts[2].to_owned(),
                is_remote: parts[0].starts_with("refs/remotes/"),
                is_current: parts[3].trim() == "*",
            });
        }
    }
    Ok(refs)
}

/// Creates a new branch ref (`vcs.createRef`).
pub async fn create_ref(
    cwd: &Path,
    branch_name: &str,
    start_point: Option<&str>,
) -> Result<(), ScmError> {
    validate_branch_name(branch_name)?;
    if let Some(sp) = start_point {
        run_git(cwd, &["branch", branch_name, sp]).await?;
    } else {
        run_git(cwd, &["branch", branch_name]).await?;
    }
    Ok(())
}

/// Switches to an existing branch ref (`vcs.switchRef`), guarded by active checkout check.
pub async fn switch_ref(
    cwd: &Path,
    branch_name: &str,
    active_threads: &[ActiveCheckoutThread],
) -> Result<(), ScmError> {
    assert_checkout_idle("switch_ref", cwd, active_threads)?;
    run_git(cwd, &["switch", branch_name]).await?;
    Ok(())
}

/// Reads commit history (`review.getBranchCommits`).
pub async fn log_commits(cwd: &Path, limit: usize) -> Result<Vec<GitCommitSummary>, ScmError> {
    let lim = limit.clamp(1, 500).to_string();
    let out = run_git_text(
        cwd,
        &[
            "log",
            "-n",
            &lim,
            "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s",
        ],
    )
    .await?;
    let mut commits = Vec::new();
    for line in out.lines().filter(|l| !l.trim().is_empty()) {
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() == 6 {
            let secs = parts[4].parse::<i64>().unwrap_or(0);
            commits.push(GitCommitSummary {
                oid: parts[0].to_owned(),
                short_oid: parts[1].to_owned(),
                author_name: parts[2].to_owned(),
                author_email: parts[3].to_owned(),
                timestamp_ms: secs.saturating_mul(1000),
                subject: parts[5].to_owned(),
            });
        }
    }
    Ok(commits)
}

/// Stages specified paths (or all if empty).
pub async fn stage(cwd: &Path, paths: &[&str]) -> Result<(), ScmError> {
    if paths.is_empty() {
        run_git(cwd, &["add", "-A"]).await?;
    } else {
        let mut args = vec!["add", "--"];
        args.extend_from_slice(paths);
        run_git(cwd, &args).await?;
    }
    Ok(())
}

/// Unstages specified paths (or all if empty).
pub async fn unstage(cwd: &Path, paths: &[&str]) -> Result<(), ScmError> {
    if paths.is_empty() {
        run_git(cwd, &["reset", "HEAD"]).await?;
    } else {
        let mut args = vec!["reset", "HEAD", "--"];
        args.extend_from_slice(paths);
        run_git(cwd, &args).await?;
    }
    Ok(())
}

/// Commits currently staged changes and returns the new commit OID.
pub async fn commit(cwd: &Path, message: &str) -> Result<String, ScmError> {
    if message.trim().is_empty() {
        return Err(ScmError::Invalid("commit message cannot be empty".to_owned()));
    }
    run_git(cwd, &["commit", "-m", message]).await?;
    run_git_text(cwd, &["rev-parse", "HEAD"]).await
}

/// Pulls updates from upstream (`vcs.pull`).
pub async fn pull(cwd: &Path) -> Result<String, ScmError> {
    run_git_text(cwd, &["pull", "--ff-only"]).await
}

/// Pushes current branch to remote.
pub async fn push(cwd: &Path, remote: &str, set_upstream: bool) -> Result<String, ScmError> {
    let branch = run_git_text(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
    if set_upstream {
        run_git_text(cwd, &["push", "-u", remote, &branch]).await
    } else {
        run_git_text(cwd, &["push", remote, &branch]).await
    }
}

/// Stashes working tree changes.
pub async fn stash_push(cwd: &Path, message: Option<&str>) -> Result<String, ScmError> {
    if let Some(msg) = message {
        run_git_text(cwd, &["stash", "push", "-u", "-m", msg]).await
    } else {
        run_git_text(cwd, &["stash", "push", "-u"]).await
    }
}

/// Pops the top stash entry.
pub async fn stash_pop(cwd: &Path) -> Result<String, ScmError> {
    run_git_text(cwd, &["stash", "pop"]).await
}

/// Runs a stacked git action (`git.runStackedAction`: commit, commit+push, commit+push+PR metadata).
pub async fn run_stacked_action(
    cwd: &Path,
    action: StackedAction,
    message: &str,
    remote: &str,
) -> Result<String, ScmError> {
    stage(cwd, &[]).await?;
    let oid = commit(cwd, message).await?;
    match action {
        StackedAction::Commit => Ok(oid),
        StackedAction::CommitAndPush | StackedAction::CommitPushAndPr => {
            push(cwd, remote, true).await?;
            Ok(oid)
        }
    }
}

/// Builds a safe git branch name in the canonical `agent/<slug>/<id>` format.
#[must_use]
pub fn safe_agent_branch_name(slug: &str, id: &str) -> String {
    let clean_slug = sanitize_branch_segment(slug, "task");
    let clean_id = sanitize_branch_segment(id, "run");
    format!("agent/{clean_slug}/{clean_id}")
}

fn sanitize_branch_segment(raw: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed.chars().take(48).collect()
    }
}

/// Validates a git branch name against illegal characters / ref-traversal patterns.
pub fn validate_branch_name(name: &str) -> Result<(), ScmError> {
    if name.is_empty()
        || name.starts_with('-')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.ends_with('.')
        || name.contains("..")
        || name.contains("//")
        || name.contains(' ')
        || name.contains('\0')
        || name.contains('\\')
        || name.contains('~')
        || name.contains('^')
        || name.contains(':')
        || name.contains('?')
        || name.contains('*')
        || name.contains('[')
    {
        return Err(ScmError::Invalid(format!("invalid branch name: {name}")));
    }
    Ok(())
}

/// Creates a git worktree enforcing [`WorktreeIsolationPolicy::FailClosed`].
///
/// In `FailClosed` mode, any failure immediately returns `Err(ScmError::WorktreeIsolationFailed)`
/// and never falls back to mutating the base repository checkout.
pub async fn create_worktree(
    repo_cwd: &Path,
    worktree_path: &Path,
    branch: &str,
    base_ref: Option<&str>,
    sparse_cone: &[String],
    policy: WorktreeIsolationPolicy,
) -> Result<GitWorktreeInfo, ScmError> {
    if let Err(err) = validate_branch_name(branch) {
        return match policy {
            WorktreeIsolationPolicy::FailClosed => {
                Err(ScmError::WorktreeIsolationFailed(err.to_string()))
            }
            WorktreeIsolationPolicy::AllowSharedCheckout => Err(err),
        };
    }

    let wt_str = worktree_path.to_string_lossy();
    let mut args = vec!["worktree", "add", "-b", branch, wt_str.as_ref()];
    if let Some(br) = base_ref {
        args.push(br);
    }

    if let Err(err) = run_git(repo_cwd, &args).await {
        return match policy {
            WorktreeIsolationPolicy::FailClosed => Err(ScmError::WorktreeIsolationFailed(format!(
                "fail-closed worktree creation failed for branch '{branch}' at '{wt_str}': {err}"
            ))),
            WorktreeIsolationPolicy::AllowSharedCheckout => Err(err),
        };
    }

    if !sparse_cone.is_empty() {
        apply_sparse_checkout_cone(worktree_path, sparse_cone).await?;
    }

    let head_oid = run_git_text(worktree_path, &["rev-parse", "HEAD"]).await.ok();
    Ok(GitWorktreeInfo {
        path: wt_str.into_owned(),
        head_oid,
        branch: Some(branch.to_owned()),
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
    })
}

/// Applies a sparse-checkout cone (`git sparse-checkout set --cone ...`).
pub async fn apply_sparse_checkout_cone(
    worktree_path: &Path,
    cone_dirs: &[String],
) -> Result<(), ScmError> {
    if cone_dirs.is_empty() {
        return Ok(());
    }
    let mut args: Vec<&str> = vec!["sparse-checkout", "set", "--cone"];
    for dir in cone_dirs {
        args.push(dir.as_str());
    }
    run_git(worktree_path, &args).await?;
    Ok(())
}

/// Removes a registered git worktree (`vcs.removeWorktree`).
pub async fn remove_worktree(
    repo_cwd: &Path,
    worktree_path: &Path,
    force: bool,
) -> Result<(), ScmError> {
    let wt_str = worktree_path.to_string_lossy();
    if force {
        run_git(repo_cwd, &["worktree", "remove", "--force", wt_str.as_ref()]).await?;
    } else {
        run_git(repo_cwd, &["worktree", "remove", wt_str.as_ref()]).await?;
    }
    Ok(())
}

/// Prunes stale worktree administrative files (`git worktree prune`).
pub async fn prune_worktrees(repo_cwd: &Path) -> Result<String, ScmError> {
    run_git_text(repo_cwd, &["worktree", "prune", "-v"]).await
}

/// Lists all git worktrees parsed from `git worktree list --porcelain`.
pub async fn list_worktrees(repo_cwd: &Path) -> Result<Vec<GitWorktreeInfo>, ScmError> {
    let out = run_git_text(repo_cwd, &["worktree", "list", "--porcelain"]).await?;
    let mut items = Vec::new();
    let mut cur: Option<GitWorktreeInfo> = None;

    for line in out.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            if let Some(prev) = cur.take() {
                items.push(prev);
            }
            cur = Some(GitWorktreeInfo {
                path: p.to_owned(),
                head_oid: None,
                branch: None,
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
            });
        } else if let Some(ref mut wt) = cur {
            if let Some(h) = line.strip_prefix("HEAD ") {
                wt.head_oid = Some(h.to_owned());
            } else if let Some(b) = line.strip_prefix("branch ") {
                wt.branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_owned());
            } else if line == "detached" {
                wt.detached = true;
            } else if line == "bare" {
                wt.bare = true;
            } else if line.starts_with("locked") {
                wt.locked = true;
            } else if line.starts_with("prunable") {
                wt.prunable = true;
            }
        }
    }
    if let Some(last) = cur {
        items.push(last);
    }
    Ok(items)
}

/// Exports a binary dirty-tree diff (`git diff --binary`) suitable for replaying onto another worktree.
pub async fn capture_binary_diff(cwd: &Path) -> Result<Vec<u8>, ScmError> {
    run_git(cwd, &["diff", "--binary", "HEAD"]).await
}

/// Replays a binary diff (`git apply --binary`) onto `target_cwd`.
pub async fn apply_binary_diff(target_cwd: &Path, patch: &[u8]) -> Result<(), ScmError> {
    if patch.is_empty() {
        return Ok(());
    }
    let mut child = Command::new("git")
        .args(["apply", "--binary", "--whitespace=nowarn", "-"])
        .current_dir(target_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| ScmError::Git(format!("failed to spawn git apply: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        stdin
            .write_all(patch)
            .await
            .map_err(|e| ScmError::Git(format!("failed to write patch stdin: {e}")))?;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|e| ScmError::Git(format!("git apply wait failed: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(ScmError::Git(format!("git apply failed: {stderr}")));
    }
    Ok(())
}

/// Creates a handoff git bundle (`git bundle create <out_path> HEAD`).
pub async fn create_handoff_bundle(
    repo_cwd: &Path,
    bundle_path: &Path,
    rev_spec: &str,
) -> Result<(), ScmError> {
    let bp = bundle_path.to_string_lossy();
    run_git(repo_cwd, &["bundle", "create", bp.as_ref(), rev_spec]).await?;
    Ok(())
}

/// Verifies a handoff git bundle (`git bundle verify <bundle_path>`).
pub async fn verify_handoff_bundle(repo_cwd: &Path, bundle_path: &Path) -> Result<String, ScmError> {
    let bp = bundle_path.to_string_lossy();
    run_git_text(repo_cwd, &["bundle", "verify", bp.as_ref()]).await
}

/// Guards a shared checkout from switching refs while an active thread is running inside it.
pub fn assert_checkout_idle(
    operation: &str,
    checkout_path: &Path,
    active_threads: &[ActiveCheckoutThread],
) -> Result<(), ScmError> {
    let target = checkout_path
        .canonicalize()
        .unwrap_or_else(|_| checkout_path.to_path_buf());
    let busy: Vec<&str> = active_threads
        .iter()
        .filter(|t| {
            t.worktree_path
                .as_deref()
                .map(|wp| {
                    let wp_canon = Path::new(wp)
                        .canonicalize()
                        .unwrap_or_else(|_| PathBuf::from(wp));
                    wp_canon == target
                })
                .unwrap_or(false)
        })
        .map(|t| t.title.as_str())
        .collect();

    if !busy.is_empty() {
        return Err(ScmError::CheckoutBusy(format!(
            "cannot run {operation}: active thread(s) {:?} are working in {}",
            busy,
            target.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2_z_with_renames_and_conflicts() {
        let raw = b"# branch.oid abc123\x00# branch.head main\x00# branch.upstream origin/main\x00# branch.ab +2 -1\x001 M. N... 100644 100644 100644 aaa bbb src/lib.rs\x002 R. N... 100644 100644 100644 aaa bbb R100 src/new.rs\x00src/old.rs\x00? untracked.txt\x00";
        let snap = parse_porcelain_v2_z("/repo", raw);
        assert_eq!(snap.head_oid.as_deref(), Some("abc123"));
        assert_eq!(snap.branch.as_deref(), Some("main"));
        assert_eq!(snap.upstream.as_deref(), Some("origin/main"));
        assert_eq!(snap.ahead, 2);
        assert_eq!(snap.behind, 1);
        assert_eq!(snap.entries.len(), 3);
        assert!(snap.entries[0].staged);
        assert_eq!(snap.entries[1].path, "src/new.rs");
        assert_eq!(snap.entries[1].orig_path.as_deref(), Some("src/old.rs"));
        assert!(snap.entries[2].untracked);
    }

    #[test]
    fn safe_branch_naming_and_fail_closed_validation() {
        assert_eq!(
            safe_agent_branch_name("Fix Auth Bug!", "thr_01ABC"),
            "agent/fix-auth-bug/thr-01abc"
        );
        assert!(validate_branch_name("agent/foo/bar").is_ok());
        assert!(validate_branch_name("bad..ref").is_err());
        assert!(validate_branch_name("-flag").is_err());
    }

    #[tokio::test]
    async fn real_git_repo_worktree_binary_diff_and_bundle_round_trip() {
        let root = tempfile::tempdir().unwrap();
        let wt_parent = tempfile::tempdir().unwrap();

        git_init(root.path(), Some("main")).await.unwrap();
        run_git(root.path(), &["config", "user.email", "test@falq.dev"])
            .await
            .unwrap();
        run_git(root.path(), &["config", "user.name", "Falq Test"])
            .await
            .unwrap();

        std::fs::write(root.path().join("README.md"), "hello\n").unwrap();
        stage(root.path(), &[]).await.unwrap();
        let c1 = commit(root.path(), "initial").await.unwrap();
        assert!(!c1.is_empty());

        let st = status(root.path()).await.unwrap();
        assert!(st.is_clean());
        assert_eq!(st.branch.as_deref(), Some("main"));

        // Create worktree in FailClosed mode.
        let wt_dir = wt_parent.path().join("wt-1");
        let branch = safe_agent_branch_name("feature", "1");
        let wt = create_worktree(
            root.path(),
            &wt_dir,
            &branch,
            Some("HEAD"),
            &[],
            WorktreeIsolationPolicy::FailClosed,
        )
        .await
        .unwrap();
        assert_eq!(wt.branch.as_deref(), Some("agent/feature/1"));

        // Duplicate branch in FailClosed mode must fail closed.
        let err = create_worktree(
            root.path(),
            &wt_parent.path().join("wt-dup"),
            &branch,
            Some("HEAD"),
            &[],
            WorktreeIsolationPolicy::FailClosed,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ScmError::WorktreeIsolationFailed(_)));

        // Dirty-tree binary diff replay.
        std::fs::write(root.path().join("README.md"), "hello world\n").unwrap();
        let patch = capture_binary_diff(root.path()).await.unwrap();
        apply_binary_diff(&wt_dir, &patch).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(wt_dir.join("README.md")).unwrap(),
            "hello world\n"
        );

        // Handoff git bundle create + verify.
        let bundle = wt_parent.path().join("handoff.bundle");
        create_handoff_bundle(root.path(), &bundle, "HEAD")
            .await
            .unwrap();
        let verified = verify_handoff_bundle(root.path(), &bundle).await.unwrap();
        assert!(verified.contains("is okay") || verified.contains("complete"));

        // List & remove worktree.
        let list = list_worktrees(root.path()).await.unwrap();
        assert_eq!(list.len(), 2);
        remove_worktree(root.path(), &wt_dir, true).await.unwrap();
        let _ = prune_worktrees(root.path()).await.unwrap();

        // Shared checkout guard blocks active thread.
        let busy = vec![ActiveCheckoutThread {
            thread_id: "t1".into(),
            title: "Busy Task".into(),
            project_id: "p1".into(),
            worktree_path: Some(root.path().to_string_lossy().into_owned()),
        }];
        let err = switch_ref(root.path(), "main", &busy).await.unwrap_err();
        assert!(matches!(err, ScmError::CheckoutBusy(_)));
    }
}
