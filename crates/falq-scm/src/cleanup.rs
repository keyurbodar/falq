//! Real git worktree cleanup engine implementing T3 Code's `worktreeCleanup` policy.
//!
//! Safety invariants:
//! - Never removes the main repository worktree.
//! - Never removes worktrees listed in `active_worktrees`.
//! - Never removes dirty worktrees (`git status --porcelain` non-empty).
//! - Always respects `dry_run`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::ScmError;
use crate::git::{list_worktrees, prune_worktrees, remove_worktree, repo_root, run_git_text};

/// Policy governing stale git worktree cleanup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct WorktreeCleanupPolicy {
    /// Minimum age in seconds before a clean, inactive worktree is eligible for pruning.
    pub max_age_secs: u64,
    /// When `true`, clean inactive worktrees whose HEAD is already merged into the base branch
    /// are eligible for pruning even before `max_age_secs` elapses.
    pub prune_merged: bool,
    /// Maximum number of non-main worktrees to retain (oldest clean inactive ones pruned first).
    pub max_count: Option<usize>,
    /// When `true`, report candidates in `pruned` without deleting them.
    pub dry_run: bool,
}

impl Default for WorktreeCleanupPolicy {
    fn default() -> Self {
        Self {
            max_age_secs: 7 * 24 * 60 * 60,
            prune_merged: true,
            max_count: None,
            dry_run: false,
        }
    }
}

impl WorktreeCleanupPolicy {
    /// Parses a [`WorktreeCleanupPolicy`] from T3 Code's `worktreeCleanup` settings JSON shape.
    ///
    /// Supports both camelCase (`maxAgeSecs`, `maxAgeHours`, `maxAgeDays`, `pruneMerged`,
    /// `maxCount`, `dryRun`) and snake_case keys, falling back to [`Self::default`] for omitted fields.
    #[must_use]
    pub fn from_settings_json(val: &serde_json::Value) -> Self {
        let mut policy = Self::default();
        let Some(obj) = val.as_object() else {
            return policy;
        };

        if let Some(secs) = obj
            .get("maxAgeSecs")
            .or_else(|| obj.get("max_age_secs"))
            .and_then(serde_json::Value::as_u64)
        {
            policy.max_age_secs = secs;
        } else if let Some(hours) = obj
            .get("maxAgeHours")
            .or_else(|| obj.get("max_age_hours"))
            .and_then(serde_json::Value::as_u64)
        {
            policy.max_age_secs = hours.saturating_mul(3600);
        } else if let Some(days) = obj
            .get("maxAgeDays")
            .or_else(|| obj.get("max_age_days"))
            .and_then(serde_json::Value::as_u64)
        {
            policy.max_age_secs = days.saturating_mul(86_400);
        }

        if let Some(pm) = obj
            .get("pruneMerged")
            .or_else(|| obj.get("prune_merged"))
            .and_then(serde_json::Value::as_bool)
        {
            policy.prune_merged = pm;
        }

        if let Some(mc) = obj.get("maxCount").or_else(|| obj.get("max_count")) {
            policy.max_count = mc.as_u64().map(|n| n as usize);
        }

        if let Some(dr) = obj
            .get("dryRun")
            .or_else(|| obj.get("dry_run"))
            .and_then(serde_json::Value::as_bool)
        {
            policy.dry_run = dr;
        }

        policy
    }
}

/// Summary report emitted by [`run_worktree_cleanup`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct WorktreeCleanupReport {
    pub scanned: usize,
    pub pruned: Vec<String>,
    pub skipped_dirty: Vec<String>,
    pub skipped_active: Vec<String>,
}

/// Scans linked git worktrees for `repo_cwd` and removes stale, clean, inactive ones according to
/// `policy`.
pub async fn run_worktree_cleanup(
    repo_cwd: &Path,
    active_worktrees: &[String],
    policy: &WorktreeCleanupPolicy,
) -> Result<WorktreeCleanupReport, ScmError> {
    let root = repo_root(repo_cwd).await?;
    let canonical_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let active_set: HashSet<PathBuf> = active_worktrees
        .iter()
        .map(|p| normalize_path(Path::new(p)))
        .collect();

    let worktrees = list_worktrees(&root).await?;
    let mut report = WorktreeCleanupReport::default();

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // Track clean, inactive, non-main worktrees for age/merged/max_count evaluation.
    struct Candidate {
        path_str: String,
        path: PathBuf,
        age_secs: u64,
        merged: bool,
    }
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut non_main_total = 0usize;

    for (idx, wt) in worktrees.into_iter().enumerate() {
        let wt_path = PathBuf::from(&wt.path);
        let canonical_wt = normalize_path(&wt_path);

        // Skip main worktree (first entry in `git worktree list --porcelain` or root match).
        if idx == 0 || canonical_wt == canonical_root {
            continue;
        }

        report.scanned += 1;
        non_main_total += 1;

        if active_set.contains(&canonical_wt) {
            report.skipped_active.push(wt.path);
            continue;
        }

        if !wt_path.exists() {
            // Directory already gone; `git worktree prune` will clean metadata.
            report.pruned.push(wt.path);
            continue;
        }

        let dirty = run_git_text(&wt_path, &["status", "--porcelain"]).await?;
        if !dirty.is_empty() {
            report.skipped_dirty.push(wt.path);
            continue;
        }

        let age_secs = worktree_age_secs(&wt_path, now_secs).await;
        let merged = if policy.prune_merged {
            is_merged_into_head(&root, wt.head_oid.as_deref()).await
        } else {
            false
        };

        candidates.push(Candidate {
            path_str: wt.path,
            path: wt_path,
            age_secs,
            merged,
        });
    }

    // Oldest first so `max_count` evicts the oldest clean inactive worktrees.
    candidates.sort_by_key(|a| std::cmp::Reverse(a.age_secs));

    let mut remaining_non_main = non_main_total;
    for cand in candidates {
        let over_count = policy.max_count.is_some_and(|max| remaining_non_main > max);
        let too_old = cand.age_secs >= policy.max_age_secs;
        let should_prune = too_old || (policy.prune_merged && cand.merged) || over_count;

        if !should_prune {
            continue;
        }

        if !policy.dry_run {
            remove_worktree(&root, &cand.path, false).await?;
        }
        report.pruned.push(cand.path_str);
        remaining_non_main = remaining_non_main.saturating_sub(1);
    }

    if !policy.dry_run {
        let _ = prune_worktrees(&root).await?;
    }

    Ok(report)
}

fn normalize_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

async fn worktree_age_secs(wt_path: &Path, now_secs: u64) -> u64 {
    let mtime_secs = std::fs::metadata(wt_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs());

    if let Some(secs) = mtime_secs {
        return now_secs.saturating_sub(secs);
    }

    run_git_text(wt_path, &["log", "-1", "--format=%ct", "HEAD"])
        .await
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .map(|commit_ts| now_secs.saturating_sub(commit_ts))
        .unwrap_or(0)
}

async fn is_merged_into_head(repo_root: &Path, head_oid: Option<&str>) -> bool {
    let Some(oid) = head_oid else {
        return false;
    };
    tokio::process::Command::new("git")
        .args(["merge-base", "--is-ancestor", oid, "HEAD"])
        .current_dir(repo_root)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .status()
        .await
        .is_ok_and(|s| s.success())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::git::{create_worktree, git_init, run_git};
    use crate::types::WorktreeIsolationPolicy;

    #[test]
    fn parses_t3_settings_json_shape() {
        let val = serde_json::json!({
            "maxAgeHours": 48,
            "pruneMerged": false,
            "maxCount": 5,
            "dryRun": true
        });
        let policy = WorktreeCleanupPolicy::from_settings_json(&val);
        assert_eq!(policy.max_age_secs, 48 * 3600);
        assert!(!policy.prune_merged);
        assert_eq!(policy.max_count, Some(5));
        assert!(policy.dry_run);
    }

    #[tokio::test]
    async fn prunes_stale_clean_worktree_and_skips_dirty_and_active() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();

        git_init(&repo, Some("main")).await.unwrap();
        run_git(&repo, &["config", "user.email", "test@falq.local"])
            .await
            .unwrap();
        run_git(&repo, &["config", "user.name", "Falq Test"])
            .await
            .unwrap();

        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git(&repo, &["add", "."]).await.unwrap();
        run_git(&repo, &["commit", "-m", "initial"]).await.unwrap();

        let wt_clean = tmp.path().join("wt-clean");
        let wt_dirty = tmp.path().join("wt-dirty");
        let wt_active = tmp.path().join("wt-active");

        create_worktree(
            &repo,
            &wt_clean,
            "feat/clean",
            Some("HEAD"),
            &[],
            WorktreeIsolationPolicy::FailClosed,
        )
        .await
        .unwrap();
        create_worktree(
            &repo,
            &wt_dirty,
            "feat/dirty",
            Some("HEAD"),
            &[],
            WorktreeIsolationPolicy::FailClosed,
        )
        .await
        .unwrap();
        create_worktree(
            &repo,
            &wt_active,
            "feat/active",
            Some("HEAD"),
            &[],
            WorktreeIsolationPolicy::FailClosed,
        )
        .await
        .unwrap();

        // Dirty one worktree.
        std::fs::write(wt_dirty.join("WIP.txt"), "uncommitted\n").unwrap();

        let active = vec![wt_active.to_string_lossy().into_owned()];
        let policy = WorktreeCleanupPolicy {
            max_age_secs: 0,
            prune_merged: true,
            max_count: None,
            dry_run: false,
        };

        let report = run_worktree_cleanup(&repo, &active, &policy).await.unwrap();
        assert_eq!(report.scanned, 3);
        assert_eq!(report.pruned.len(), 1);
        assert!(report.pruned[0].ends_with("wt-clean"));
        assert_eq!(report.skipped_dirty.len(), 1);
        assert!(report.skipped_dirty[0].ends_with("wt-dirty"));
        assert_eq!(report.skipped_active.len(), 1);
        assert!(report.skipped_active[0].ends_with("wt-active"));

        assert!(!wt_clean.exists());
        assert!(wt_dirty.exists());
        assert!(wt_active.exists());
    }
}
