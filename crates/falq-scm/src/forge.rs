//! Multi-forge HTTP client with `falq-store::CacheStore` ETag 304 conditional caching
//! (`If-None-Match`), plus SQLite-persisted PR files-viewed state, review guides,
//! inline review annotations, issues, issue trackers, and starred repositories.

use std::sync::Arc;

use bytes::Bytes;
use falq_store::{ETagEntry, Store};
use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, IF_NONE_MATCH, USER_AGENT};
use reqwest::StatusCode;
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

use crate::types::{
    IssueSummary, IssueTrackerConnection, ReviewAnnotation, ReviewGuide, now_ms,
};
use crate::ScmError;

/// Forge HTTP client backed by `falq-store::CacheStore` ETag 304 conditional caching.
#[derive(Clone)]
pub struct ForgeClient {
    http: reqwest::Client,
    store: Arc<Store>,
}

impl std::fmt::Debug for ForgeClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForgeClient").finish()
    }
}

impl ForgeClient {
    /// Creates a new [`ForgeClient`] wired to the shared Layer-1 [`Store`].
    pub fn new(store: Arc<Store>) -> Result<Self, ScmError> {
        let http = reqwest::Client::builder()
            .user_agent("falq-scm/0.1")
            .build()
            .map_err(|e| ScmError::Forge(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { http, store })
    }

    /// Performs a conditional HTTP GET using `If-None-Match` and `falq-store::CacheStore`.
    /// On `304 Not Modified`, serves the cached body from `cache.db` with zero re-download.
    pub async fn get_json_etag_cached(
        &self,
        cache_key: &str,
        url: &str,
        bearer_token: Option<&str>,
    ) -> Result<(serde_json::Value, bool), ScmError> {
        let cached = self
            .store
            .cache
            .get_etag(cache_key)
            .map_err(|e| ScmError::Store(e.to_string()))?;

        let mut req = self
            .http
            .get(url)
            .header(ACCEPT, "application/vnd.github+json")
            .header(USER_AGENT, "falq-scm/0.1");
        if let Some(tok) = bearer_token {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
        }
        if let Some(ref entry) = cached {
            req = req.header(IF_NONE_MATCH, entry.etag.as_str());
        }

        let resp = req
            .send()
            .await
            .map_err(|e| ScmError::Forge(format!("HTTP GET {url} failed: {e}")))?;

        if resp.status() == StatusCode::NOT_MODIFIED
            && let Some(entry) = cached
        {
            let val: serde_json::Value = serde_json::from_slice(&entry.body)
                .map_err(|e| ScmError::Forge(format!("cached JSON decode failed: {e}")))?;
            return Ok((val, true));
        }

        let status = resp.status();
        let etag = resp
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        let body = resp
            .bytes()
            .await
            .map_err(|e| ScmError::Forge(format!("HTTP body read {url} failed: {e}")))?;

        if !status.is_success() {
            return Err(ScmError::Forge(format!(
                "forge request {url} returned HTTP {status}"
            )));
        }

        if let Some(etag_val) = etag {
            let _ = self.store.cache.put_etag(ETagEntry {
                key: cache_key.to_owned(),
                etag: etag_val,
                content_type: "application/json".to_owned(),
                body: Bytes::copy_from_slice(&body),
                stored_at_ms: 0,
                expires_at_ms: 0,
            });
        }

        let val: serde_json::Value = serde_json::from_slice(&body)
            .map_err(|e| ScmError::Forge(format!("JSON decode {url} failed: {e}")))?;
        Ok((val, false))
    }

    /// Persists PR file viewed state (`pullRequests.setFilesViewed`).
    pub async fn set_files_viewed(
        &self,
        repo_key: &str,
        pr_number: u64,
        paths: &[String],
        viewed: bool,
    ) -> Result<(), ScmError> {
        let rk = repo_key.to_owned();
        let ps = paths.to_vec();
        let v_int = i64::from(viewed);
        let ts = now_ms();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO scm_pr_files_viewed (repo_key, pr_number, file_path, viewed, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(repo_key, pr_number, file_path) DO UPDATE SET
                       viewed = excluded.viewed,
                       updated_at_ms = excluded.updated_at_ms",
                )?;
                for p in &ps {
                    stmt.execute(params![rk, pr_number as i64, p, v_int, ts])?;
                }
                Ok(())
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Lists viewed file paths for a PR (`pullRequests.filesViewed`).
    pub async fn get_files_viewed(
        &self,
        repo_key: &str,
        pr_number: u64,
    ) -> Result<Vec<String>, ScmError> {
        let rk = repo_key.to_owned();
        self.store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT file_path FROM scm_pr_files_viewed
                     WHERE repo_key = ?1 AND pr_number = ?2 AND viewed = 1
                     ORDER BY file_path ASC",
                )?;
                let rows = stmt
                    .query_map(params![rk, pr_number as i64], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Persists a PR review guide (`pullRequests.generateReviewGuide`).
    pub async fn save_review_guide(&self, guide: &ReviewGuide) -> Result<(), ScmError> {
        let g = guide.clone();
        let sections_json = serde_json::to_string(&g.sections)
            .map_err(|e| ScmError::Invalid(format!("serialize sections: {e}")))?;
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scm_pr_review_guides
                     (repo_key, pr_number, summary, risk_level, sections_json, generated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(repo_key, pr_number) DO UPDATE SET
                       summary = excluded.summary,
                       risk_level = excluded.risk_level,
                       sections_json = excluded.sections_json,
                       generated_at_ms = excluded.generated_at_ms",
                    params![
                        g.repo_key,
                        g.pr_number as i64,
                        g.summary,
                        g.risk_level,
                        sections_json,
                        g.generated_at_ms
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Loads a persisted PR review guide (`pullRequests.reviewGuide`).
    pub async fn get_review_guide(
        &self,
        repo_key: &str,
        pr_number: u64,
    ) -> Result<Option<ReviewGuide>, ScmError> {
        let rk = repo_key.to_owned();
        self.store
            .read(move |conn| {
                let row = conn
                    .query_row(
                        "SELECT summary, risk_level, sections_json, generated_at_ms
                         FROM scm_pr_review_guides
                         WHERE repo_key = ?1 AND pr_number = ?2",
                        params![rk, pr_number as i64],
                        |r| {
                            let sections_raw: String = r.get(2)?;
                            let sections: Vec<String> =
                                serde_json::from_str(&sections_raw).unwrap_or_default();
                            Ok(ReviewGuide {
                                repo_key: rk.clone(),
                                pr_number,
                                summary: r.get(0)?,
                                risk_level: r.get(1)?,
                                sections,
                                generated_at_ms: r.get(3)?,
                            })
                        },
                    )
                    .optional()?;
                Ok(row)
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Adds an inline review annotation on a PR file/line.
    pub async fn add_review_annotation(
        &self,
        repo_key: &str,
        pr_number: u64,
        file_path: &str,
        line_number: u32,
        body: &str,
        author: &str,
    ) -> Result<ReviewAnnotation, ScmError> {
        let ann = ReviewAnnotation {
            id: Uuid::new_v4().to_string(),
            repo_key: repo_key.to_owned(),
            pr_number,
            file_path: file_path.to_owned(),
            line_number,
            body: body.to_owned(),
            author: author.to_owned(),
            resolved: false,
            created_at_ms: now_ms(),
        };
        let a = ann.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scm_review_annotations
                     (id, repo_key, pr_number, file_path, line_number, body, author, resolved, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)",
                    params![
                        a.id,
                        a.repo_key,
                        a.pr_number as i64,
                        a.file_path,
                        a.line_number as i64,
                        a.body,
                        a.author,
                        a.created_at_ms
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))?;
        Ok(ann)
    }

    /// Lists inline review annotations for a PR.
    pub async fn list_review_annotations(
        &self,
        repo_key: &str,
        pr_number: u64,
    ) -> Result<Vec<ReviewAnnotation>, ScmError> {
        let rk = repo_key.to_owned();
        self.store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, file_path, line_number, body, author, resolved, created_at_ms
                     FROM scm_review_annotations
                     WHERE repo_key = ?1 AND pr_number = ?2
                     ORDER BY created_at_ms ASC",
                )?;
                let rows = stmt
                    .query_map(params![rk, pr_number as i64], |r| {
                        Ok(ReviewAnnotation {
                            id: r.get(0)?,
                            repo_key: rk.clone(),
                            pr_number,
                            file_path: r.get(1)?,
                            line_number: r.get::<_, i64>(2)? as u32,
                            body: r.get(3)?,
                            author: r.get(4)?,
                            resolved: r.get::<_, i64>(5)? != 0,
                            created_at_ms: r.get(6)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Upserts an issue tracker connection (`issueTrackers.connect`).
    pub async fn upsert_issue_tracker(
        &self,
        conn_info: &IssueTrackerConnection,
    ) -> Result<(), ScmError> {
        let c = conn_info.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scm_issue_trackers (id, kind, display_name, base_url, connected, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(id) DO UPDATE SET
                       kind = excluded.kind,
                       display_name = excluded.display_name,
                       base_url = excluded.base_url,
                       connected = excluded.connected,
                       updated_at_ms = excluded.updated_at_ms",
                    params![
                        c.id,
                        c.kind,
                        c.display_name,
                        c.base_url,
                        i64::from(c.connected),
                        c.updated_at_ms
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Lists connected issue trackers (`issueTrackers.list`).
    pub async fn list_issue_trackers(&self) -> Result<Vec<IssueTrackerConnection>, ScmError> {
        self.store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, kind, display_name, base_url, connected, updated_at_ms
                     FROM scm_issue_trackers ORDER BY display_name ASC",
                )?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok(IssueTrackerConnection {
                            id: r.get(0)?,
                            kind: r.get(1)?,
                            display_name: r.get(2)?,
                            base_url: r.get(3)?,
                            connected: r.get::<_, i64>(4)? != 0,
                            updated_at_ms: r.get(5)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Persists an issue (`issues.create` / `issues.update`).
    pub async fn upsert_issue(&self, issue: &IssueSummary) -> Result<(), ScmError> {
        let i = issue.clone();
        let labels_json = serde_json::to_string(&i.labels).unwrap_or_else(|_| "[]".to_owned());
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scm_issues
                     (id, tracker_id, repo_key, number, title, body, state, author, labels_json, html_url, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                     ON CONFLICT(id) DO UPDATE SET
                       title = excluded.title,
                       body = excluded.body,
                       state = excluded.state,
                       labels_json = excluded.labels_json,
                       updated_at_ms = excluded.updated_at_ms",
                    params![
                        i.id,
                        i.tracker_id,
                        i.repo_key,
                        i.number as i64,
                        i.title,
                        i.body,
                        i.state,
                        i.author,
                        labels_json,
                        i.html_url,
                        i.updated_at_ms
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Lists issues for a repo (`issues.list`).
    pub async fn list_issues(&self, repo_key: &str) -> Result<Vec<IssueSummary>, ScmError> {
        let rk = repo_key.to_owned();
        self.store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, tracker_id, number, title, body, state, author, labels_json, html_url, updated_at_ms
                     FROM scm_issues WHERE repo_key = ?1 ORDER BY number DESC",
                )?;
                let rows = stmt
                    .query_map([&rk], |r| {
                        let raw_labels: String = r.get(7)?;
                        let labels: Vec<String> =
                            serde_json::from_str(&raw_labels).unwrap_or_default();
                        Ok(IssueSummary {
                            id: r.get(0)?,
                            tracker_id: r.get(1)?,
                            repo_key: rk.clone(),
                            number: r.get::<_, i64>(2)? as u64,
                            title: r.get(3)?,
                            body: r.get(4)?,
                            state: r.get(5)?,
                            author: r.get(6)?,
                            labels,
                            html_url: r.get(8)?,
                            updated_at_ms: r.get(9)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Toggles starred state for a repository (`sourceControl.star`).
    pub async fn set_repo_starred(&self, full_name: &str, starred: bool) -> Result<(), ScmError> {
        let name = full_name.to_owned();
        let ts = now_ms();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO scm_starred_repos (repo_full_name, starred, updated_at_ms)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(repo_full_name) DO UPDATE SET
                       starred = excluded.starred,
                       updated_at_ms = excluded.updated_at_ms",
                    params![name, i64::from(starred), ts],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }

    /// Lists starred repositories (`sourceControl.starred`).
    pub async fn list_starred_repos(&self) -> Result<Vec<String>, ScmError> {
        self.store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT repo_full_name FROM scm_starred_repos WHERE starred = 1 ORDER BY repo_full_name ASC",
                )?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .map_err(|e| ScmError::Store(e.to_string()))
    }
    /// Runs a non-interactive `gh` CLI write command with a 10-second timeout.
    ///
    /// Returns `Some(stdout)` when `repo` looks like a real `owner/repo` and `gh` succeeds,
    /// `None` when `repo` is empty/synthetic (e.g. local-only or test repo) or `gh` is
    /// unavailable/unauthenticated so callers can fall back to local SQLite persistence cleanly.
    async fn run_gh_write(&self, repo: &str, args: &[String]) -> Option<String> {
        let trimmed = repo.trim();
        if !trimmed.contains('/')
            || trimmed.starts_with("local/")
            || trimmed.contains("example")
            || trimmed.contains(' ')
        {
            return None;
        }
        let mut cmd = tokio::process::Command::new("gh");
        cmd.args(args)
            .env("GH_PROMPT_DISABLED", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let output = tokio::time::timeout(std::time::Duration::from_secs(10), cmd.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&output.stdout).trim().to_owned())
    }

    /// Creates a real GitHub issue via `gh issue create`, returning `(number, url)` on success.
    pub async fn create_github_issue(
        &self,
        repo: &str,
        title: &str,
        body: &str,
        labels: &[String],
    ) -> Option<(u64, String)> {
        let mut args = vec![
            "issue".to_owned(),
            "create".to_owned(),
            "--repo".to_owned(),
            repo.trim().to_owned(),
            "--title".to_owned(),
            title.to_owned(),
            "--body".to_owned(),
            body.to_owned(),
        ];
        for label in labels {
            if !label.trim().is_empty() {
                args.push("--label".to_owned());
                args.push(label.trim().to_owned());
            }
        }
        let out = self.run_gh_write(repo, &args).await?;
        let url = out
            .lines()
            .rev()
            .find(|l| l.starts_with("http"))
            .unwrap_or(&out)
            .trim()
            .to_owned();
        let num = url
            .rsplit('/')
            .next()
            .and_then(|s| s.parse::<u64>().ok())?;
        Some((num, url))
    }

    /// Posts a comment on a GitHub PR or issue via `gh pr/issue comment`.
    pub async fn comment_github(&self, is_pr: bool, repo: &str, number: u64, body: &str) -> bool {
        if body.trim().is_empty() || number == 0 {
            return false;
        }
        let kind = if is_pr { "pr" } else { "issue" };
        let args = vec![
            kind.to_owned(),
            "comment".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            repo.trim().to_owned(),
            "--body".to_owned(),
            body.to_owned(),
        ];
        self.run_gh_write(repo, &args).await.is_some()
    }

    /// Updates a GitHub PR or issue title/body via `gh pr/issue edit`.
    pub async fn edit_github(
        &self,
        is_pr: bool,
        repo: &str,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
    ) -> bool {
        if number == 0 || (title.is_none() && body.is_none()) {
            return false;
        }
        let kind = if is_pr { "pr" } else { "issue" };
        let mut args = vec![
            kind.to_owned(),
            "edit".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            repo.trim().to_owned(),
        ];
        if let Some(t) = title {
            args.push("--title".to_owned());
            args.push(t.to_owned());
        }
        if let Some(b) = body {
            args.push("--body".to_owned());
            args.push(b.to_owned());
        }
        self.run_gh_write(repo, &args).await.is_some()
    }

    /// Closes or reopens a GitHub issue via `gh issue close/reopen`.
    pub async fn set_github_issue_state(&self, repo: &str, number: u64, state: &str) -> bool {
        if number == 0 {
            return false;
        }
        let sub = match state.to_ascii_lowercase().as_str() {
            "closed" | "close" | "done" | "completed" => "close",
            "open" | "reopen" => "reopen",
            _ => return false,
        };
        let args = vec![
            "issue".to_owned(),
            sub.to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            repo.trim().to_owned(),
        ];
        self.run_gh_write(repo, &args).await.is_some()
    }

    /// Submits a PR review via `gh pr review`.
    pub async fn submit_github_pr_review(
        &self,
        repo: &str,
        number: u64,
        event: &str,
        body: &str,
    ) -> bool {
        if number == 0 {
            return false;
        }
        let flag = match event.to_ascii_lowercase().as_str() {
            "approve" | "approved" => "--approve",
            "request_changes" | "request-changes" | "changes_requested" => "--request-changes",
            _ => "--comment",
        };
        let mut args = vec![
            "pr".to_owned(),
            "review".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            repo.trim().to_owned(),
            flag.to_owned(),
        ];
        if !body.trim().is_empty() {
            args.push("--body".to_owned());
            args.push(body.to_owned());
        }
        self.run_gh_write(repo, &args).await.is_some()
    }

    /// Requests PR reviewers or updates PR labels via `gh pr edit`.
    pub async fn edit_github_pr_meta(
        &self,
        repo: &str,
        number: u64,
        add_reviewers: &[String],
        add_labels: &[String],
        remove_labels: &[String],
    ) -> bool {
        if number == 0
            || (add_reviewers.is_empty() && add_labels.is_empty() && remove_labels.is_empty())
        {
            return false;
        }
        let mut args = vec![
            "pr".to_owned(),
            "edit".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            repo.trim().to_owned(),
        ];
        for r in add_reviewers {
            if !r.trim().is_empty() {
                args.push("--add-reviewer".to_owned());
                args.push(r.trim().to_owned());
            }
        }
        for l in add_labels {
            if !l.trim().is_empty() {
                args.push("--add-label".to_owned());
                args.push(l.trim().to_owned());
            }
        }
        for l in remove_labels {
            if !l.trim().is_empty() {
                args.push("--remove-label".to_owned());
                args.push(l.trim().to_owned());
            }
        }
        self.run_gh_write(repo, &args).await.is_some()
    }

    /// Runs a PR lifecycle action (`merge`, `squash`, `rebase`, `close`, `reopen`, `ready`).
    pub async fn run_github_pr_action(&self, repo: &str, number: u64, action: &str) -> bool {
        if number == 0 {
            return false;
        }
        let mut args = vec!["pr".to_owned()];
        match action.to_ascii_lowercase().as_str() {
            "merge" => {
                args.push("merge".to_owned());
                args.push(number.to_string());
                args.push("--merge".to_owned());
            }
            "squash" | "squash_merge" => {
                args.push("merge".to_owned());
                args.push(number.to_string());
                args.push("--squash".to_owned());
            }
            "rebase" | "rebase_merge" => {
                args.push("merge".to_owned());
                args.push(number.to_string());
                args.push("--rebase".to_owned());
            }
            "close" => {
                args.push("close".to_owned());
                args.push(number.to_string());
            }
            "reopen" => {
                args.push("reopen".to_owned());
                args.push(number.to_string());
            }
            "ready" | "mark_ready" => {
                args.push("ready".to_owned());
                args.push(number.to_string());
            }
            _ => return false,
        }
        args.push("--repo".to_owned());
        args.push(repo.trim().to_owned());
        self.run_gh_write(repo, &args).await.is_some()
    }

    /// Creates a real GitLab issue via `glab issue create` when `glab` is installed & authenticated.
    pub async fn create_gitlab_issue(
        &self,
        repo: &str,
        title: &str,
        body: &str,
    ) -> Option<(u64, String)> {
        let trimmed = repo.trim();
        if !trimmed.contains('/') || trimmed.starts_with("local/") {
            return None;
        }
        let mut cmd = tokio::process::Command::new("glab");
        cmd.args([
            "issue", "create", "--repo", trimmed, "--title", title, "--description", body,
            "--no-editor",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
        let out = tokio::time::timeout(std::time::Duration::from_secs(10), cmd.output())
            .await
            .ok()?
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let url = stdout
            .lines()
            .rev()
            .find(|l| l.starts_with("http"))?
            .trim()
            .to_owned();
        let num = url.rsplit('/').next()?.parse::<u64>().ok()?;
        Some((num, url))
    }

    /// Creates a real Linear issue via GraphQL when `api_key` and `team_id` are provided.
    pub async fn create_linear_issue(
        &self,
        api_key: &str,
        team_id: &str,
        title: &str,
        description: &str,
    ) -> Option<(String, String)> {
        if api_key.trim().is_empty() || team_id.trim().is_empty() {
            return None;
        }
        let query = serde_json::json!({
            "query": "mutation IssueCreate($teamId: String!, $title: String!, $description: String) { issueCreate(input: { teamId: $teamId, title: $title, description: $description }) { success issue { identifier url } } }",
            "variables": {
                "teamId": team_id,
                "title": title,
                "description": description,
            }
        });
        let resp = self
            .http
            .post("https://api.linear.app/graphql")
            .header(AUTHORIZATION, api_key.trim())
            .json(&query)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let val: serde_json::Value = resp.json().await.ok()?;
        let ident = val
            .pointer("/data/issueCreate/issue/identifier")
            .and_then(serde_json::Value::as_str)?
            .to_owned();
        let url = val
            .pointer("/data/issueCreate/issue/url")
            .and_then(serde_json::Value::as_str)?
            .to_owned();
        Some((ident, url))
    }

    /// Creates a real Jira issue via REST API v3 when `base_url`, `auth_header`, and `project_key` are set.
    pub async fn create_jira_issue(
        &self,
        base_url: &str,
        auth_header: &str,
        project_key: &str,
        title: &str,
        description: &str,
    ) -> Option<(String, String)> {
        let base = base_url.trim().trim_end_matches('/');
        if base.is_empty() || auth_header.trim().is_empty() || project_key.trim().is_empty() {
            return None;
        }
        let payload = serde_json::json!({
            "fields": {
                "project": { "key": project_key },
                "summary": title,
                "description": {
                    "type": "doc",
                    "version": 1,
                    "content": [{
                        "type": "paragraph",
                        "content": [{ "type": "text", "text": description }]
                    }]
                },
                "issuetype": { "name": "Task" }
            }
        });
        let resp = self
            .http
            .post(format!("{base}/rest/api/3/issue"))
            .header(AUTHORIZATION, auth_header.trim())
            .json(&payload)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let val: serde_json::Value = resp.json().await.ok()?;
        let key = val.get("key").and_then(serde_json::Value::as_str)?.to_owned();
        let url = format!("{base}/browse/{key}");
        Some((key, url))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use falq_store::StoreOptions;

    use super::*;
    use crate::schema::init_schema;

    #[tokio::test]
    async fn sqlite_pr_viewed_review_guide_annotations_issues_and_starred() {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let client = ForgeClient::new(Arc::clone(&store)).unwrap();

        // Files viewed.
        client
            .set_files_viewed("acme/falq", 7, &["src/lib.rs".into(), "Cargo.toml".into()], true)
            .await
            .unwrap();
        let viewed = client.get_files_viewed("acme/falq", 7).await.unwrap();
        assert_eq!(viewed, vec!["Cargo.toml", "src/lib.rs"]);

        // Review guide.
        let guide = ReviewGuide {
            repo_key: "acme/falq".into(),
            pr_number: 7,
            summary: "Adds native Rust SCM engine".into(),
            risk_level: "low".into(),
            sections: vec!["Git Engine".into(), "Diff Engine".into()],
            generated_at_ms: now_ms(),
        };
        client.save_review_guide(&guide).await.unwrap();
        assert_eq!(
            client.get_review_guide("acme/falq", 7).await.unwrap().unwrap(),
            guide
        );

        // Inline review annotation.
        let ann = client
            .add_review_annotation("acme/falq", 7, "src/git.rs", 42, "Nice NUL parser!", "reviewer")
            .await
            .unwrap();
        let anns = client.list_review_annotations("acme/falq", 7).await.unwrap();
        assert_eq!(anns.len(), 1);
        assert_eq!(anns[0].id, ann.id);

        // Issue tracker + issues.
        client
            .upsert_issue_tracker(&IssueTrackerConnection {
                id: "gh-default".into(),
                kind: "github".into(),
                display_name: "GitHub".into(),
                base_url: Some("https://github.com".into()),
                connected: true,
                updated_at_ms: now_ms(),
            })
            .await
            .unwrap();
        assert_eq!(client.list_issue_trackers().await.unwrap().len(), 1);

        client
            .upsert_issue(&IssueSummary {
                id: "iss-1".into(),
                tracker_id: "gh-default".into(),
                repo_key: "acme/falq".into(),
                number: 101,
                title: "Add sparse checkout cone".into(),
                body: Some("Support monorepo cones".into()),
                state: "open".into(),
                author: "alice".into(),
                labels: vec!["enhancement".into()],
                html_url: None,
                updated_at_ms: now_ms(),
            })
            .await
            .unwrap();
        assert_eq!(client.list_issues("acme/falq").await.unwrap().len(), 1);

        // Starred repos.
        client.set_repo_starred("acme/falq", true).await.unwrap();
        assert_eq!(client.list_starred_repos().await.unwrap(), vec!["acme/falq"]);
    }
}
