//! Stage 2A SCM Engine (`falq-scm`): 100% T3 Code Parity++ with zero plugins.
//!
//! Covers all 103 SCM RPCs across:
//! - `pullRequests.*` (36)
//! - `issues.*` (12)
//! - `issueTrackers.*` (3)
//! - `projects.*` (10)
//! - `sourceControl.*` (10)
//! - `vcs.*` (9)
//! - `workspace.*` (6)
//! - `git.*` (3)
//! - `projectClone.*` (3)
//! - `review.*` (3)
//! - `worktreeSetup.*` (1)
//! - `filesystem.*` (2)
//! - `shell.*` (1)
//! - `subscribe{ProjectClones,VcsStatus,VcsBranch,WorktreeSetup}` (4)

pub mod cleanup;
pub mod diff;
pub mod forge;
pub mod fs_safe;
pub mod git;
pub mod issue_trackers;
pub mod remote;
pub mod schema;
pub mod search;
pub mod setup;
pub mod types;

use std::sync::Arc;

use falq_realtime::Hub;
use falq_store::Store;
use falq_types::RpcMethod;
use thiserror::Error;

pub use cleanup::{WorktreeCleanupPolicy, WorktreeCleanupReport, run_worktree_cleanup};
pub use forge::ForgeClient;
pub use issue_trackers::{
    GitHubIssuesClient, JiraAuth, JiraClient, LinearClient, LinearWorkflowState,
};
pub use schema::init_schema;
pub use setup::{ProjectCloneTracker, WorktreeSetupTracker};
pub use types::*;

/// Sealed error type for `falq-scm` operations.
#[derive(Debug, Error)]
pub enum ScmError {
    #[error("git error: {0}")]
    Git(String),
    #[error("worktree isolation failed (fail-closed): {0}")]
    WorktreeIsolationFailed(String),
    #[error("checkout busy: {0}")]
    CheckoutBusy(String),
    #[error("path escape blocked: {0}")]
    PathEscape(String),
    #[error("setup failed: {0}")]
    SetupFailed(String),
    #[error("forge error: {0}")]
    Forge(String),
    #[error("store error: {0}")]
    Store(String),
    #[error("io error: {0}")]
    Io(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid argument: {0}")]
    Invalid(String),
}

/// Complete registry of all 103 `RpcMethod` variants owned by `falq-scm`.
pub const OWNED_SCM_RPCS: [RpcMethod; 103] = [
    // pullRequests.* (36)
    RpcMethod::PullRequestsList,
    RpcMethod::PullRequestsListStats,
    RpcMethod::PullRequestsFilterOptions,
    RpcMethod::PullRequestsSummary,
    RpcMethod::PullRequestsRouting,
    RpcMethod::PullRequestsRoutingIdentity,
    RpcMethod::PullRequestsStack,
    RpcMethod::PullRequestsLinkedThreads,
    RpcMethod::PullRequestsDetail,
    RpcMethod::PullRequestsPreview,
    RpcMethod::PullRequestsChecks,
    RpcMethod::PullRequestsActivity,
    RpcMethod::PullRequestsArtifacts,
    RpcMethod::PullRequestsReviewGuide,
    RpcMethod::PullRequestsGenerateReviewGuide,
    RpcMethod::PullRequestsThreadComments,
    RpcMethod::PullRequestsDiffFileContents,
    RpcMethod::PullRequestsFilesViewed,
    RpcMethod::PullRequestsChangeBreakdown,
    RpcMethod::PullRequestsSetFilesViewed,
    RpcMethod::PullRequestsRunAction,
    RpcMethod::PullRequestsUpdate,
    RpcMethod::PullRequestsComment,
    RpcMethod::PullRequestsUpdateComment,
    RpcMethod::PullRequestsSubmitReview,
    RpcMethod::PullRequestsReplyToThread,
    RpcMethod::PullRequestsSetThreadResolution,
    RpcMethod::PullRequestsSetReaction,
    RpcMethod::PullRequestsInvalidate,
    RpcMethod::PullRequestsReportState,
    RpcMethod::PullRequestsSubscribeRefreshes,
    RpcMethod::PullRequestsSubscribeLinkedThreadRefreshes,
    RpcMethod::PullRequestsReviewerCandidates,
    RpcMethod::PullRequestsRequestReviewers,
    RpcMethod::PullRequestsLabelCandidates,
    RpcMethod::PullRequestsSetLabels,
    // issues.* (12)
    RpcMethod::IssuesList,
    RpcMethod::IssuesDetail,
    RpcMethod::IssuesSummaries,
    RpcMethod::IssuesComments,
    RpcMethod::IssuesTemplates,
    RpcMethod::IssuesCandidates,
    RpcMethod::IssuesCreate,
    RpcMethod::IssuesComment,
    RpcMethod::IssuesUpdate,
    RpcMethod::IssuesSetState,
    RpcMethod::IssuesReact,
    RpcMethod::IssuesLinkedThreads,
    // issueTrackers.* (3)
    RpcMethod::IssueTrackersList,
    RpcMethod::IssueTrackersConnect,
    RpcMethod::IssueTrackersBindProject,
    // projects.* (10)
    RpcMethod::ProjectsListEntries,
    RpcMethod::ProjectsListIgnoredFiles,
    RpcMethod::ProjectsReadFile,
    RpcMethod::ProjectsSearchContents,
    RpcMethod::ProjectsSearchEntries,
    RpcMethod::ProjectsWriteFile,
    RpcMethod::ProjectsMutate,
    RpcMethod::ProjectsEnsureScratch,
    RpcMethod::ProjectsCreateNew,
    RpcMethod::ProjectsCreateFromThread,
    // sourceControl.* (10)
    RpcMethod::SourceControlLookupRepository,
    RpcMethod::SourceControlCloneRepository,
    RpcMethod::SourceControlPublishRepository,
    RpcMethod::SourceControlPublishHost,
    RpcMethod::SourceControlSignInStart,
    RpcMethod::SourceControlSignInWait,
    RpcMethod::SourceControlSignInCancel,
    RpcMethod::SourceControlAppAccess,
    RpcMethod::SourceControlStarred,
    RpcMethod::SourceControlStar,
    // vcs.* (9)
    RpcMethod::VcsPull,
    RpcMethod::VcsRefreshStatus,
    RpcMethod::VcsListRefs,
    RpcMethod::VcsCreateWorktree,
    RpcMethod::VcsRemoveWorktree,
    RpcMethod::VcsCreateRef,
    RpcMethod::VcsSwitchRef,
    RpcMethod::VcsInit,
    RpcMethod::VcsRefreshBranch,
    // workspace.* (6)
    RpcMethod::WorkspaceListFolders,
    RpcMethod::WorkspaceScanFolders,
    RpcMethod::WorkspaceTaskFolder,
    RpcMethod::WorkspaceAddTaskFolderRepository,
    RpcMethod::WorkspaceLayoutCommands,
    RpcMethod::WorkspaceApproveLayoutCommands,
    // git.* (3)
    RpcMethod::GitRunStackedAction,
    RpcMethod::GitResolvePullRequest,
    RpcMethod::GitPreparePullRequestThread,
    // projectClone.* (3)
    RpcMethod::ProjectCloneStart,
    RpcMethod::ProjectCloneCancel,
    RpcMethod::ProjectCloneRetry,
    // review.* (3)
    RpcMethod::ReviewGetBranchCommits,
    RpcMethod::ReviewGetDiffPreview,
    RpcMethod::ReviewGetDiffFileContents,
    // worktreeSetup.* (1)
    RpcMethod::WorktreeSetupCancel,
    // filesystem.* (2)
    RpcMethod::FilesystemBrowse,
    RpcMethod::FilesystemGetMetadata,
    // shell.* (1)
    RpcMethod::ShellOpenInEditor,
    // subscribe* (4)
    RpcMethod::SubscribeProjectClones,
    RpcMethod::SubscribeVcsStatus,
    RpcMethod::SubscribeVcsBranch,
    RpcMethod::SubscribeWorktreeSetup,
];

/// Primary runtime handle for Stage 2A SCM services.
pub struct ScmService {
    pub store: Arc<Store>,
    pub hub: Arc<Hub>,
    pub forge: ForgeClient,
    pub worktree_setup: Arc<WorktreeSetupTracker>,
    pub project_clones: Arc<ProjectCloneTracker>,
}

impl std::fmt::Debug for ScmService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScmService").finish()
    }
}

impl ScmService {
    /// Initializes SQLite schema and constructs [`ScmService`].
    pub async fn open(store: Arc<Store>, hub: Arc<Hub>) -> Result<Self, ScmError> {
        init_schema(&store).await?;
        let forge = ForgeClient::new(Arc::clone(&store))?;
        let worktree_setup = Arc::new(WorktreeSetupTracker::new(Arc::clone(&hub)));
        let project_clones = Arc::new(ProjectCloneTracker::new(Arc::clone(&hub)));
        Ok(Self {
            store,
            hub,
            forge,
            worktree_setup,
            project_clones,
        })
    }

    /// Returns `true` if `method` is owned by `falq-scm`.
    #[must_use]
    pub fn owns_rpc(method: RpcMethod) -> bool {
        OWNED_SCM_RPCS.contains(&method)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::collections::HashSet;

    use falq_store::StoreOptions;

    use super::*;

    #[tokio::test]
    async fn owns_all_103_unique_scm_rpcs_and_opens_service() {
        assert_eq!(OWNED_SCM_RPCS.len(), 103);
        let unique: HashSet<RpcMethod> = OWNED_SCM_RPCS.into_iter().collect();
        assert_eq!(unique.len(), 103);
        assert!(ScmService::owns_rpc(RpcMethod::PullRequestsList));
        assert!(ScmService::owns_rpc(RpcMethod::SubscribeWorktreeSetup));
        assert!(!ScmService::owns_rpc(RpcMethod::ServerGetConfig));

        let store = Store::open(StoreOptions::default()).unwrap();
        let hub = Hub::new();
        let _svc = ScmService::open(store, hub).await.unwrap();
    }
}
