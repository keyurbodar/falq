//! SQLite schema initialization (`init_schema(&Store)`) for `falq-scm`.

use falq_store::Store;

use crate::ScmError;

const SCM_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS scm_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    is_scratch INTEGER NOT NULL DEFAULT 0,
    default_branch TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scm_pr_files_viewed (
    repo_key TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    viewed INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (repo_key, pr_number, file_path)
);

CREATE TABLE IF NOT EXISTS scm_pr_review_guides (
    repo_key TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    summary TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    sections_json TEXT NOT NULL,
    generated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (repo_key, pr_number)
);

CREATE TABLE IF NOT EXISTS scm_review_annotations (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    line_number INTEGER NOT NULL,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scm_review_annotations_pr
    ON scm_review_annotations (repo_key, pr_number);

CREATE TABLE IF NOT EXISTS scm_pr_linked_threads (
    repo_key TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (repo_key, pr_number, thread_id)
);

CREATE TABLE IF NOT EXISTS scm_issues (
    id TEXT PRIMARY KEY,
    tracker_id TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    state TEXT NOT NULL,
    author TEXT NOT NULL,
    labels_json TEXT NOT NULL DEFAULT '[]',
    html_url TEXT,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scm_issues_repo
    ON scm_issues (repo_key, number);

CREATE TABLE IF NOT EXISTS scm_issue_comments (
    id TEXT PRIMARY KEY,
    issue_id TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scm_issue_trackers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    display_name TEXT NOT NULL,
    base_url TEXT,
    connected INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scm_issue_tracker_bindings (
    project_id TEXT PRIMARY KEY,
    tracker_id TEXT NOT NULL,
    external_key TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scm_issue_linked_threads (
    issue_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (issue_id, thread_id)
);

CREATE TABLE IF NOT EXISTS scm_starred_repos (
    repo_full_name TEXT PRIMARY KEY,
    starred INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scm_workspace_layout_approvals (
    workspace_path TEXT PRIMARY KEY,
    commands_hash TEXT NOT NULL,
    approved_at_ms INTEGER NOT NULL
);
"#;

/// Initializes all `falq-scm` tables in the shared Layer-1 SQLite [`Store`].
pub async fn init_schema(store: &Store) -> Result<(), ScmError> {
    store
        .write(|conn| {
            conn.execute_batch(SCM_SCHEMA_SQL)?;
            Ok(())
        })
        .await
        .map_err(|e| ScmError::Store(e.to_string()))
}
