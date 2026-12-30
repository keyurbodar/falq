//! Typed DTOs and core contracts for `falq-scm` (with `ts-rs` & `utoipa` derivations).

use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumIter, EnumString};
use ts_rs::TS;
use utoipa::ToSchema;

/// Policy governing agent workspace isolation.
///
/// `FailClosed` never silently falls back to mutating the user's shared checkout.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeIsolationPolicy {
    /// Fail immediately with an explicit error if worktree creation or isolation fails.
    #[default]
    FailClosed,
    /// Explicitly opted-in shared checkout mode (still guarded by `assert_checkout_idle`).
    AllowSharedCheckout,
}

/// Canonical 6-stage worktree setup lifecycle (`prepare`, `fetch`, `checkout`, `submodules`,
/// `setup-script`, `agent`).
#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Hash,
    Serialize,
    Deserialize,
    AsRefStr,
    Display,
    EnumIter,
    EnumString,
    TS,
    ToSchema,
)]
pub enum WorktreeSetupStageId {
    #[serde(rename = "prepare")]
    #[strum(serialize = "prepare")]
    Prepare,
    #[serde(rename = "fetch")]
    #[strum(serialize = "fetch")]
    Fetch,
    #[serde(rename = "checkout")]
    #[strum(serialize = "checkout")]
    Checkout,
    #[serde(rename = "submodules")]
    #[strum(serialize = "submodules")]
    Submodules,
    #[serde(rename = "setup-script")]
    #[strum(serialize = "setup-script")]
    SetupScript,
    #[serde(rename = "agent")]
    #[strum(serialize = "agent")]
    Agent,
}

/// Canonical ordering of the 6 worktree setup stages.
pub const WORKTREE_SETUP_STAGE_ORDER: [WorktreeSetupStageId; 6] = [
    WorktreeSetupStageId::Prepare,
    WorktreeSetupStageId::Fetch,
    WorktreeSetupStageId::Checkout,
    WorktreeSetupStageId::Submodules,
    WorktreeSetupStageId::SetupScript,
    WorktreeSetupStageId::Agent,
];

/// Status of a single worktree setup stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeSetupStageStatus {
    Pending,
    Running,
    Done,
    Skipped,
    Failed,
    Cancelled,
}

/// Overall phase of a worktree setup workflow.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeSetupPhase {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// State of a single stage within [`WorktreeSetupSnapshot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct WorktreeSetupStage {
    pub id: WorktreeSetupStageId,
    pub status: WorktreeSetupStageStatus,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    pub percent: Option<u8>,
    pub detail: Option<String>,
    pub tail_lines: Vec<String>,
}

impl WorktreeSetupStage {
    /// Creates a pending stage with no timestamps or output.
    #[must_use]
    pub fn pending(id: WorktreeSetupStageId) -> Self {
        Self {
            id,
            status: WorktreeSetupStageStatus::Pending,
            started_at_ms: None,
            ended_at_ms: None,
            percent: None,
            detail: None,
            tail_lines: Vec::new(),
        }
    }
}

/// Snapshot published over `subscribeWorktreeSetup` via `falq-realtime::Hub`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct WorktreeSetupSnapshot {
    pub thread_id: String,
    pub sequence: u64,
    pub phase: WorktreeSetupPhase,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub worktree_path: Option<String>,
    pub cancellable: bool,
    pub error: Option<String>,
    pub stages: Vec<WorktreeSetupStage>,
    pub updated_at_ms: i64,
}

/// Single file change entry parsed from `git status --porcelain=v2 -z`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct GitStatusEntry {
    pub path: String,
    pub orig_path: Option<String>,
    pub index_status: char,
    pub worktree_status: char,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
}

/// Structured repository status returned by `vcs.refreshStatus` and `subscribeVcsStatus`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct GitStatusSnapshot {
    pub repo_root: String,
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub detached: bool,
    pub entries: Vec<GitStatusEntry>,
}

impl GitStatusSnapshot {
    /// Returns `true` when there are no staged, unstaged, untracked, or conflicted files.
    #[must_use]
    pub fn is_clean(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Reference descriptor (`branch`, `tag`, `remote`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct GitRefInfo {
    pub name: String,
    pub short_name: String,
    pub oid: String,
    pub is_remote: bool,
    pub is_current: bool,
}

/// Commit summary returned by `git log` / `review.getBranchCommits`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct GitCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub author_name: String,
    pub author_email: String,
    pub timestamp_ms: i64,
    pub subject: String,
}

/// Registered git worktree entry from `git worktree list --porcelain`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct GitWorktreeInfo {
    pub path: String,
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    pub locked: bool,
    pub prunable: bool,
}

/// Active thread occupancy descriptor used by the shared-checkout guard.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ActiveCheckoutThread {
    pub thread_id: String,
    pub title: String,
    pub project_id: String,
    pub worktree_path: Option<String>,
}

/// Kind of line inside a structured [`DiffHunk`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Add,
    Delete,
}

/// Single line inside a structured unified diff hunk.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

/// Single hunk emitted by `imara-diff`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct DiffHunk {
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub header: String,
    pub lines: Vec<DiffLine>,
}

/// Structured file diff emitted by `imara-diff`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct FileDiff {
    pub path: String,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<DiffHunk>,
    pub unified: String,
}

/// In-process ripgrep content search hit (`projects.searchContents`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ContentSearchMatch {
    pub path: String,
    pub line_number: u64,
    pub line_text: String,
}

/// Fuzzy file finder hit (`projects.searchEntries`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct FuzzyEntryMatch {
    pub path: String,
    pub score: u32,
}

/// Directory listing entry (`projects.listEntries` / `filesystem.browse`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_symlink: bool,
    pub size_bytes: u64,
    pub modified_ms: Option<i64>,
}

/// Metadata summary returned by `filesystem.getMetadata`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct FsMetadata {
    pub path: String,
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_symlink: bool,
    pub size_bytes: u64,
    pub readonly: bool,
    pub modified_ms: Option<i64>,
}

/// Supported SCM forge providers.
#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Hash,
    Serialize,
    Deserialize,
    AsRefStr,
    Display,
    EnumString,
    TS,
    ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ForgeKind {
    #[strum(serialize = "github")]
    GitHub,
    #[strum(serialize = "gitlab")]
    GitLab,
    #[strum(serialize = "bitbucket")]
    Bitbucket,
    #[strum(serialize = "gitea")]
    Gitea,
    #[strum(serialize = "forgejo")]
    Forgejo,
    #[strum(serialize = "codeberg")]
    Codeberg,
    #[strum(serialize = "azure_devops")]
    AzureDevOps,
    #[strum(serialize = "sourcehut")]
    SourceHut,
    #[strum(serialize = "unknown")]
    Unknown,
}

/// Parsed git remote repository coordinates.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ParsedRemoteUrl {
    pub forge: ForgeKind,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub full_name: String,
    pub web_url: String,
    pub raw_url: String,
}

/// `.falq/resources.json` manifest entry for worktree resource metadata.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ResourceManifest {
    pub version: u32,
    pub project_id: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub sparse_cone: Vec<String>,
    pub created_at_ms: i64,
}

/// Parsed `t3.json` / `falq.yaml` project configuration.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ProjectConfigFile {
    pub source_file: String,
    pub setup_script: Option<String>,
    pub teardown_script: Option<String>,
    pub sparse_cone: Vec<String>,
    pub submodules: bool,
    pub copy_files: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// Stacked git action mode (`git.runStackedAction`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StackedAction {
    Commit,
    CommitAndPush,
    CommitPushAndPr,
}

/// Pull request summary / detail DTO.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct PullRequestSummary {
    pub id: String,
    pub forge: ForgeKind,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub body: Option<String>,
    pub state: String,
    pub draft: bool,
    pub head_ref: String,
    pub base_ref: String,
    pub author: String,
    pub html_url: String,
    pub labels: Vec<String>,
    pub updated_at: String,
}

/// File change category for PR change breakdown (`pullRequests.changeBreakdown`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct PrChangeBreakdown {
    pub total_files: usize,
    pub additions: u32,
    pub deletions: u32,
    pub source_files: usize,
    pub test_files: usize,
    pub docs_files: usize,
    pub config_files: usize,
}

/// Review guide persisted in SQLite (`pullRequests.reviewGuide` / `generateReviewGuide`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ReviewGuide {
    pub repo_key: String,
    pub pr_number: u64,
    pub summary: String,
    pub risk_level: String,
    pub sections: Vec<String>,
    pub generated_at_ms: i64,
}

/// Inline review annotation persisted in SQLite.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ReviewAnnotation {
    pub id: String,
    pub repo_key: String,
    pub pr_number: u64,
    pub file_path: String,
    pub line_number: u32,
    pub body: String,
    pub author: String,
    pub resolved: bool,
    pub created_at_ms: i64,
}

/// Issue summary DTO (`issues.*`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct IssueSummary {
    pub id: String,
    pub tracker_id: String,
    pub repo_key: String,
    pub number: u64,
    pub title: String,
    pub body: Option<String>,
    pub state: String,
    pub author: String,
    pub labels: Vec<String>,
    pub html_url: Option<String>,
    pub updated_at_ms: i64,
}

/// Connected issue tracker descriptor (`issueTrackers.*`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct IssueTrackerConnection {
    pub id: String,
    pub kind: String,
    pub display_name: String,
    pub base_url: Option<String>,
    pub connected: bool,
    pub updated_at_ms: i64,
}

/// Clone job progress snapshot (`projectClone.*` / `subscribeProjectClones`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct ProjectCloneSnapshot {
    pub job_id: String,
    pub url: String,
    pub target_dir: String,
    pub status: String,
    pub percent: Option<u8>,
    pub message: Option<String>,
    pub updated_at_ms: i64,
}

/// Returns current UNIX epoch time in milliseconds.
#[must_use]
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
