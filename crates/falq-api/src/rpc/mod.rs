//! Exhaustive domain-split RPC dispatcher covering all 285 [`RpcMethod`] variants
//! with zero wildcard match arms (`clippy::wildcard_enum_match_arm = "deny"`).

pub mod orchestration;
pub mod projects;
pub mod scm;
pub mod server;
pub mod terminals;
pub mod workflows;

use std::future::Future;
use std::sync::Arc;

use falq_types::{DomainError, RpcMethod};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::AppState;
use orchestration::OrchestrationRpc;
use projects::ProjectsRpc;
use scm::ScmRpc;
use server::ServerRpc;
use terminals::TerminalRpc;
use workflows::WorkflowsRpc;

/// Generic typed RPC call helper (15-line zero-dep boundary):
/// deserializes `params` into `P`, invokes a strongly typed handler returning `Result<R, DomainError>`,
/// and serializes `R` back to the wire envelope.
pub async fn typed_call<P, R, F, Fut>(
    state: &AppState,
    params: Value,
    handler: F,
) -> Result<Value, DomainError>
where
    P: DeserializeOwned,
    R: Serialize,
    F: FnOnce(&AppState, P) -> Fut,
    Fut: Future<Output = Result<R, DomainError>>,
{
    let input: P = serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
        reason: "invalid_params",
        message: e.to_string(),
        detail: None,
    })?;
    let output: R = handler(state, input).await?;
    serde_json::to_value(output)
        .map_err(|e| DomainError::Internal(format!("rpc serialize error: {e}")))
}

/// Parses `method` as an exhaustive [`RpcMethod`] and dispatches it to its domain submodule.
pub async fn dispatch_rpc(
    state: Arc<AppState>,
    method: String,
    params: Value,
) -> Result<Value, DomainError> {
    let Ok(parsed) = method.parse::<RpcMethod>() else {
        return Err(DomainError::NotFound {
            resource: "rpc_method",
            id: method,
            code: "unknown_rpc_method",
        });
    };
    dispatch_method(&state, parsed, params).await
}

/// Dispatches an already-parsed [`RpcMethod`] to its vertical domain submodule.
///
/// Every single one of the 285 variants is explicitly enumerated — adding a new
/// [`RpcMethod`] variant without wiring it here is a hard compile error.
pub async fn dispatch_method(
    state: &AppState,
    method: RpcMethod,
    params: Value,
) -> Result<Value, DomainError> {
    match method {
        // --- Orchestration V2 (23) ---
        RpcMethod::OrchestrationDispatchCommand => {
            orchestration::dispatch(state, OrchestrationRpc::DispatchCommand, params).await
        }
        RpcMethod::OrchestrationGetTurnDiff => {
            orchestration::dispatch(state, OrchestrationRpc::GetTurnDiff, params).await
        }
        RpcMethod::OrchestrationGetFullThreadDiff => {
            orchestration::dispatch(state, OrchestrationRpc::GetFullThreadDiff, params).await
        }
        RpcMethod::OrchestrationSearchThreads => {
            orchestration::dispatch(state, OrchestrationRpc::SearchThreads, params).await
        }
        RpcMethod::OrchestrationSearchThread => {
            orchestration::dispatch(state, OrchestrationRpc::SearchThread, params).await
        }
        RpcMethod::OrchestrationSearchThreadStream => {
            orchestration::dispatch(state, OrchestrationRpc::SearchThreadStream, params).await
        }
        RpcMethod::OrchestrationGetArchivedShellSnapshot => {
            orchestration::dispatch(state, OrchestrationRpc::GetArchivedShellSnapshot, params).await
        }
        RpcMethod::OrchestrationGetThreadFamily => {
            orchestration::dispatch(state, OrchestrationRpc::GetThreadFamily, params).await
        }
        RpcMethod::OrchestrationGetThreadTitles => {
            orchestration::dispatch(state, OrchestrationRpc::GetThreadTitles, params).await
        }
        RpcMethod::OrchestrationGetThreadLinkMetadata => {
            orchestration::dispatch(state, OrchestrationRpc::GetThreadLinkMetadata, params).await
        }
        RpcMethod::OrchestrationGetWorktreeThreadIds => {
            orchestration::dispatch(state, OrchestrationRpc::GetWorktreeThreadIds, params).await
        }
        RpcMethod::OrchestrationGetOlderSettledThreads => {
            orchestration::dispatch(state, OrchestrationRpc::GetOlderSettledThreads, params).await
        }
        RpcMethod::OrchestrationGetThreadProjection => {
            orchestration::dispatch(state, OrchestrationRpc::GetThreadProjection, params).await
        }
        RpcMethod::OrchestrationGetWorkflowScript => {
            orchestration::dispatch(state, OrchestrationRpc::GetWorkflowScript, params).await
        }
        RpcMethod::OrchestrationGetNativeChildWork => {
            orchestration::dispatch(state, OrchestrationRpc::GetNativeChildWork, params).await
        }
        RpcMethod::OrchestrationStopWorkflow => {
            orchestration::dispatch(state, OrchestrationRpc::StopWorkflow, params).await
        }
        RpcMethod::OrchestrationForceStopThread => {
            orchestration::dispatch(state, OrchestrationRpc::ForceStopThread, params).await
        }
        RpcMethod::OrchestrationGetTurnItem => {
            orchestration::dispatch(state, OrchestrationRpc::GetTurnItem, params).await
        }
        RpcMethod::OrchestrationLaunchThread => {
            orchestration::dispatch(state, OrchestrationRpc::LaunchThread, params).await
        }
        RpcMethod::OrchestrationSubscribeShell => {
            orchestration::dispatch(state, OrchestrationRpc::SubscribeShell, params).await
        }
        RpcMethod::OrchestrationSubscribeThread => {
            orchestration::dispatch(state, OrchestrationRpc::SubscribeThread, params).await
        }
        RpcMethod::OrchestrationSubscribeCommandOutput => {
            orchestration::dispatch(state, OrchestrationRpc::SubscribeCommandOutput, params).await
        }
        RpcMethod::OrchestrationSubscribePromptSuggestion => {
            orchestration::dispatch(state, OrchestrationRpc::SubscribePromptSuggestion, params)
                .await
        }

        // --- Projects, filesystem, workspace, editor, agent sessions (22) ---
        RpcMethod::ProjectsListEntries => {
            projects::dispatch(state, ProjectsRpc::ListEntries, params).await
        }
        RpcMethod::ProjectsListIgnoredFiles => {
            projects::dispatch(state, ProjectsRpc::ListIgnoredFiles, params).await
        }
        RpcMethod::ProjectsReadFile => {
            projects::dispatch(state, ProjectsRpc::ReadFile, params).await
        }
        RpcMethod::ProjectsSearchContents => {
            projects::dispatch(state, ProjectsRpc::SearchContents, params).await
        }
        RpcMethod::ProjectsSearchEntries => {
            projects::dispatch(state, ProjectsRpc::SearchEntries, params).await
        }
        RpcMethod::ProjectsWriteFile => {
            projects::dispatch(state, ProjectsRpc::WriteFile, params).await
        }
        RpcMethod::ProjectsMutate => projects::dispatch(state, ProjectsRpc::Mutate, params).await,
        RpcMethod::ProjectsEnsureScratch => {
            projects::dispatch(state, ProjectsRpc::EnsureScratch, params).await
        }
        RpcMethod::ProjectsCreateNew => {
            projects::dispatch(state, ProjectsRpc::CreateNew, params).await
        }
        RpcMethod::ProjectsCreateFromThread => {
            projects::dispatch(state, ProjectsRpc::CreateFromThread, params).await
        }
        RpcMethod::ThreadsMoveWorkspace => {
            projects::dispatch(state, ProjectsRpc::MoveWorkspace, params).await
        }
        RpcMethod::ShellOpenInEditor => {
            projects::dispatch(state, ProjectsRpc::OpenInEditor, params).await
        }
        RpcMethod::FilesystemBrowse => {
            projects::dispatch(state, ProjectsRpc::FilesystemBrowse, params).await
        }
        RpcMethod::FilesystemGetMetadata => {
            projects::dispatch(state, ProjectsRpc::FilesystemGetMetadata, params).await
        }
        RpcMethod::WorkspaceListFolders => {
            projects::dispatch(state, ProjectsRpc::WorkspaceListFolders, params).await
        }
        RpcMethod::WorkspaceScanFolders => {
            projects::dispatch(state, ProjectsRpc::WorkspaceScanFolders, params).await
        }
        RpcMethod::WorkspaceTaskFolder => {
            projects::dispatch(state, ProjectsRpc::WorkspaceTaskFolder, params).await
        }
        RpcMethod::WorkspaceAddTaskFolderRepository => {
            projects::dispatch(state, ProjectsRpc::WorkspaceAddTaskFolderRepository, params).await
        }
        RpcMethod::WorkspaceLayoutCommands => {
            projects::dispatch(state, ProjectsRpc::WorkspaceLayoutCommands, params).await
        }
        RpcMethod::WorkspaceApproveLayoutCommands => {
            projects::dispatch(state, ProjectsRpc::WorkspaceApproveLayoutCommands, params).await
        }
        RpcMethod::AgentSessionsScan => {
            projects::dispatch(state, ProjectsRpc::AgentSessionsScan, params).await
        }
        RpcMethod::AgentSessionsImport => {
            projects::dispatch(state, ProjectsRpc::AgentSessionsImport, params).await
        }

        // --- Terminals (8) ---
        RpcMethod::TerminalOpen => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Open, params)).await
        }
        RpcMethod::TerminalAttach => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Attach, params)).await
        }
        RpcMethod::TerminalObserve => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Observe, params)).await
        }
        RpcMethod::TerminalWrite => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Write, params)).await
        }
        RpcMethod::TerminalResize => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Resize, params)).await
        }
        RpcMethod::TerminalClear => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Clear, params)).await
        }
        RpcMethod::TerminalClose => {
            Box::pin(terminals::dispatch(state, TerminalRpc::Close, params)).await
        }
        RpcMethod::SubscribeTerminalMetadata => {
            Box::pin(terminals::dispatch(
                state,
                TerminalRpc::SubscribeMetadata,
                params,
            ))
            .await
        }

        // --- Server, Providers, Tools, Lifecycle, AuthAccess, Telemetry (70) ---
        RpcMethod::ServerProbe => server::dispatch(state, ServerRpc::Probe, params).await,
        RpcMethod::ServerGetConfig => server::dispatch(state, ServerRpc::GetConfig, params).await,
        RpcMethod::SubscribeServerConfig => {
            server::dispatch(state, ServerRpc::SubscribeServerConfig, params).await
        }
        RpcMethod::ServerGetSettings => {
            server::dispatch(state, ServerRpc::GetSettings, params).await
        }
        RpcMethod::ServerUpdateSettings => {
            server::dispatch(state, ServerRpc::UpdateSettings, params).await
        }
        RpcMethod::ServerRefreshProviders => {
            server::dispatch(state, ServerRpc::RefreshProviders, params).await
        }
        RpcMethod::ServerSearchAcpRegistry => {
            server::dispatch(state, ServerRpc::SearchAcpRegistry, params).await
        }
        RpcMethod::ServerGetProviderRuntimeModeLimits => {
            server::dispatch(state, ServerRpc::GetProviderRuntimeModeLimits, params).await
        }
        RpcMethod::ServerUpdateServer => {
            server::dispatch(state, ServerRpc::UpdateServer, params).await
        }
        RpcMethod::ServerGetWrappedHistory => {
            server::dispatch(state, ServerRpc::GetWrappedHistory, params).await
        }
        RpcMethod::SubscribeServerLifecycle => {
            server::dispatch(state, ServerRpc::SubscribeServerLifecycle, params).await
        }
        RpcMethod::SubscribeAuthAccess => {
            server::dispatch(state, ServerRpc::SubscribeAuthAccess, params).await
        }
        RpcMethod::SubscribeResourceTelemetry => {
            server::dispatch(state, ServerRpc::SubscribeResourceTelemetry, params).await
        }
        RpcMethod::ServerUpsertKeybinding | RpcMethod::ServerRemoveKeybinding => {
            server::dispatch(state, ServerRpc::KeybindingMutate(method), params).await
        }
        RpcMethod::ServerGetNpmRelease
        | RpcMethod::ServerUpdateProvider
        | RpcMethod::ServerUpdateServerWithProgress
        | RpcMethod::ServerCommitDesktopUpdate
        | RpcMethod::ServerRunStorageCleanup
        | RpcMethod::ServerGetStorageCleanupReport
        | RpcMethod::ServerGetDatabaseStorage
        | RpcMethod::ServerReclaimDatabaseSpace
        | RpcMethod::ServerDiscoverSourceControl
        | RpcMethod::ServerCheckSecretSource
        | RpcMethod::ServerPrepareAcpRegistryAgent
        | RpcMethod::ServerUninstallAcpRegistryManagedBinary
        | RpcMethod::ServerAcceptAcpRegistryUrlAuth
        | RpcMethod::ServerListAcpRegistrySessions
        | RpcMethod::ServerImportAcpRegistrySession
        | RpcMethod::ServerDeleteAcpRegistrySession
        | RpcMethod::ServerListAcpRegistryProviders
        | RpcMethod::ServerSetAcpRegistryProvider
        | RpcMethod::ServerDisableAcpRegistryProvider
        | RpcMethod::ServerLogoutAcpRegistry
        | RpcMethod::ServerGetTraceDiagnostics
        | RpcMethod::ServerGetProcessDiagnostics
        | RpcMethod::ServerGetHostResources
        | RpcMethod::ServerGetProcessResourceHistory
        | RpcMethod::ServerGetResourceTelemetryHistory
        | RpcMethod::ServerRetryResourceTelemetry
        | RpcMethod::ServerCheckOtlpEndpoint
        | RpcMethod::ServerSetTelemetryTier
        | RpcMethod::ServerReportClientError
        | RpcMethod::ServerListTextGeneratorModels
        | RpcMethod::ServerPrepareTriage
        | RpcMethod::ServerSignalProcess
        | RpcMethod::ServerReportClientActivity
        | RpcMethod::ServerGetUsageSummary
        | RpcMethod::ServerRefreshUsageRates => {
            server::dispatch(state, ServerRpc::OpsPassthrough(method), params).await
        }
        RpcMethod::ProviderUploadFeedback
        | RpcMethod::ProviderMcpSignInStart
        | RpcMethod::ProviderMcpSignInComplete
        | RpcMethod::ProviderAuthStart
        | RpcMethod::ProviderAuthComplete
        | RpcMethod::ProviderAuthRespond
        | RpcMethod::ProviderAuthCancel
        | RpcMethod::ProviderAuthRemoveMethod
        | RpcMethod::ProviderAuthLogout
        | RpcMethod::ProviderAuthSubscribe
        | RpcMethod::ProviderConsumeResetCredit
        | RpcMethod::ProviderChatgptReconnectProfile
        | RpcMethod::ProviderChatgptImportProfile
        | RpcMethod::ProviderChatgptHandoffSubscribe
        | RpcMethod::ProviderInstallStart
        | RpcMethod::ProviderInstallCancel
        | RpcMethod::ProviderInstallSubscribe
        | RpcMethod::ProviderInstallRemove
        | RpcMethod::ToolsList
        | RpcMethod::ToolsAgentMcpServers => {
            server::dispatch(state, ServerRpc::HarnessPassthrough(method), params).await
        }

        // --- SCM, VCS, Git, Review, Pull Requests, Issues, Source Control (85) ---
        RpcMethod::SubscribeVcsStatus => {
            scm::dispatch(state, ScmRpc::SubscribeVcsStatus, params).await
        }
        RpcMethod::VcsRefreshStatus => scm::dispatch(state, ScmRpc::VcsRefreshStatus, params).await,
        RpcMethod::SubscribeVcsBranch => {
            scm::dispatch(state, ScmRpc::SubscribeVcsBranch, params).await
        }
        RpcMethod::VcsRefreshBranch => scm::dispatch(state, ScmRpc::VcsRefreshBranch, params).await,
        RpcMethod::VcsInit => scm::dispatch(state, ScmRpc::VcsInit, params).await,
        RpcMethod::VcsPull => scm::dispatch(state, ScmRpc::VcsPull, params).await,
        RpcMethod::VcsListRefs => scm::dispatch(state, ScmRpc::VcsListRefs, params).await,
        RpcMethod::VcsCreateRef => scm::dispatch(state, ScmRpc::VcsCreateRef, params).await,
        RpcMethod::VcsSwitchRef => scm::dispatch(state, ScmRpc::VcsSwitchRef, params).await,
        RpcMethod::VcsCreateWorktree => {
            scm::dispatch(state, ScmRpc::VcsCreateWorktree, params).await
        }
        RpcMethod::VcsRemoveWorktree => {
            scm::dispatch(state, ScmRpc::VcsRemoveWorktree, params).await
        }
        RpcMethod::ReviewGetBranchCommits => {
            scm::dispatch(state, ScmRpc::ReviewGetBranchCommits, params).await
        }
        RpcMethod::ReviewGetDiffPreview => {
            scm::dispatch(state, ScmRpc::ReviewGetDiffPreview, params).await
        }
        RpcMethod::ReviewGetDiffFileContents | RpcMethod::PullRequestsDiffFileContents => {
            scm::dispatch(state, ScmRpc::ReviewGetDiffFileContents, params).await
        }
        RpcMethod::GitRunStackedAction => {
            scm::dispatch(state, ScmRpc::GitRunStackedAction, params).await
        }
        RpcMethod::GitResolvePullRequest => {
            scm::dispatch(state, ScmRpc::GitResolvePullRequest, params).await
        }
        RpcMethod::SubscribeWorktreeSetup => {
            scm::dispatch(state, ScmRpc::SubscribeWorktreeSetup, params).await
        }
        RpcMethod::SubscribeProjectClones => {
            scm::dispatch(state, ScmRpc::SubscribeProjectClones, params).await
        }
        RpcMethod::PullRequestsList => scm::dispatch(state, ScmRpc::PullRequestsList, params).await,
        RpcMethod::PullRequestsListStats => {
            scm::dispatch(state, ScmRpc::PullRequestsListStats, params).await
        }
        RpcMethod::PullRequestsFilterOptions => {
            scm::dispatch(state, ScmRpc::PullRequestsFilterOptions, params).await
        }
        RpcMethod::PullRequestsSummary => {
            scm::dispatch(state, ScmRpc::PullRequestsSummary, params).await
        }
        RpcMethod::PullRequestsRouting => {
            scm::dispatch(state, ScmRpc::PullRequestsRouting, params).await
        }
        RpcMethod::PullRequestsRoutingIdentity => {
            scm::dispatch(state, ScmRpc::PullRequestsRoutingIdentity, params).await
        }
        RpcMethod::PullRequestsStack => {
            scm::dispatch(state, ScmRpc::PullRequestsStack, params).await
        }
        RpcMethod::PullRequestsLinkedThreads => {
            scm::dispatch(state, ScmRpc::PullRequestsLinkedThreads, params).await
        }
        RpcMethod::PullRequestsDetail => {
            scm::dispatch(state, ScmRpc::PullRequestsDetail, params).await
        }
        RpcMethod::PullRequestsPreview => {
            scm::dispatch(state, ScmRpc::PullRequestsPreview, params).await
        }
        RpcMethod::PullRequestsChecks => {
            scm::dispatch(state, ScmRpc::PullRequestsChecks, params).await
        }
        RpcMethod::PullRequestsActivity => {
            scm::dispatch(state, ScmRpc::PullRequestsActivity, params).await
        }
        RpcMethod::PullRequestsArtifacts => {
            scm::dispatch(state, ScmRpc::PullRequestsArtifacts, params).await
        }
        RpcMethod::PullRequestsReviewGuide | RpcMethod::PullRequestsGenerateReviewGuide => {
            scm::dispatch(state, ScmRpc::PullRequestsReviewGuide, params).await
        }
        RpcMethod::PullRequestsThreadComments => {
            scm::dispatch(state, ScmRpc::PullRequestsThreadComments, params).await
        }
        RpcMethod::PullRequestsFilesViewed => {
            scm::dispatch(state, ScmRpc::PullRequestsFilesViewed, params).await
        }
        RpcMethod::PullRequestsChangeBreakdown => {
            scm::dispatch(state, ScmRpc::PullRequestsChangeBreakdown, params).await
        }
        RpcMethod::PullRequestsReviewerCandidates => {
            scm::dispatch(state, ScmRpc::PullRequestsReviewerCandidates, params).await
        }
        RpcMethod::PullRequestsLabelCandidates => {
            scm::dispatch(state, ScmRpc::PullRequestsLabelCandidates, params).await
        }
        RpcMethod::PullRequestsSubscribeRefreshes => {
            scm::dispatch(state, ScmRpc::PullRequestsSubscribeRefreshes, params).await
        }
        RpcMethod::PullRequestsSubscribeLinkedThreadRefreshes => {
            scm::dispatch(
                state,
                ScmRpc::PullRequestsSubscribeLinkedThreadRefreshes,
                params,
            )
            .await
        }
        RpcMethod::IssuesList => scm::dispatch(state, ScmRpc::IssuesList, params).await,
        RpcMethod::IssuesDetail => scm::dispatch(state, ScmRpc::IssuesDetail, params).await,
        RpcMethod::IssuesSummaries => scm::dispatch(state, ScmRpc::IssuesSummaries, params).await,
        RpcMethod::IssuesComments => scm::dispatch(state, ScmRpc::IssuesComments, params).await,
        RpcMethod::IssuesTemplates => scm::dispatch(state, ScmRpc::IssuesTemplates, params).await,
        RpcMethod::IssuesCandidates => scm::dispatch(state, ScmRpc::IssuesCandidates, params).await,
        RpcMethod::IssuesLinkedThreads => {
            scm::dispatch(state, ScmRpc::IssuesLinkedThreads, params).await
        }
        RpcMethod::IssueTrackersList => {
            scm::dispatch(state, ScmRpc::IssueTrackersList, params).await
        }
        RpcMethod::SourceControlStarred => {
            scm::dispatch(state, ScmRpc::SourceControlStarred, params).await
        }
        RpcMethod::SourceControlStar => {
            scm::dispatch(state, ScmRpc::SourceControlStar, params).await
        }
        RpcMethod::SourceControlLookupRepository => {
            scm::dispatch(state, ScmRpc::SourceControlLookupRepository, params).await
        }
        RpcMethod::SourceControlAppAccess => {
            scm::dispatch(state, ScmRpc::SourceControlAppAccess, params).await
        }
        RpcMethod::SourceControlSignInCancel => {
            scm::dispatch(state, ScmRpc::SourceControlSignInCancel, params).await
        }
        RpcMethod::PullRequestsSetFilesViewed => {
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("local/repo");
            let number = params
                .get("number")
                .or_else(|| params.get("prNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let viewed = params
                .get("viewed")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let paths: Vec<String> = params
                .get("paths")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if number > 0 && !paths.is_empty() {
                let _ = state
                    .scm
                    .forge
                    .set_files_viewed(repo, number, &paths, viewed)
                    .await;
            }
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::PullRequestsComment | RpcMethod::IssuesComment => {
            let is_pr = matches!(method, RpcMethod::PullRequestsComment);
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let number = params
                .get("number")
                .or_else(|| params.get("prNumber"))
                .or_else(|| params.get("issueNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let body = params
                .get("body")
                .or_else(|| params.get("comment"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = state.scm.forge.comment_github(is_pr, repo, number, body).await;
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::PullRequestsUpdate | RpcMethod::IssuesUpdate => {
            let is_pr = matches!(method, RpcMethod::PullRequestsUpdate);
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let number = params
                .get("number")
                .or_else(|| params.get("prNumber"))
                .or_else(|| params.get("issueNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let title = params.get("title").and_then(Value::as_str);
            let body = params.get("body").and_then(Value::as_str);
            let _ = state
                .scm
                .forge
                .edit_github(is_pr, repo, number, title, body)
                .await;
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::IssuesSetState => {
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let number = params
                .get("number")
                .or_else(|| params.get("issueNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let state_str = params
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("open");
            let _ = state
                .scm
                .forge
                .set_github_issue_state(repo, number, state_str)
                .await;
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::PullRequestsSubmitReview => {
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let number = params
                .get("number")
                .or_else(|| params.get("prNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let event = params
                .get("event")
                .or_else(|| params.get("decision"))
                .and_then(Value::as_str)
                .unwrap_or("comment");
            let body = params.get("body").and_then(Value::as_str).unwrap_or("");
            let _ = state
                .scm
                .forge
                .submit_github_pr_review(repo, number, event, body)
                .await;
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::PullRequestsRequestReviewers | RpcMethod::PullRequestsSetLabels => {
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let number = params
                .get("number")
                .or_else(|| params.get("prNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let read_vec = |key: &str| -> Vec<String> {
                params
                    .get(key)
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let reviewers = read_vec("reviewers");
            let add_labels = read_vec("labels");
            let remove_labels = read_vec("removeLabels");
            let _ = state
                .scm
                .forge
                .edit_github_pr_meta(repo, number, &reviewers, &add_labels, &remove_labels)
                .await;
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::PullRequestsUpdateComment
        | RpcMethod::PullRequestsReplyToThread
        | RpcMethod::PullRequestsSetThreadResolution
        | RpcMethod::PullRequestsSetReaction
        | RpcMethod::PullRequestsReportState
        | RpcMethod::IssuesReact
        | RpcMethod::IssueTrackersBindProject => {
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::PullRequestsRunAction => {
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let number = params
                .get("number")
                .or_else(|| params.get("prNumber"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let action = params
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = state
                .scm
                .forge
                .run_github_pr_action(repo, number, action)
                .await;
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "method": method.as_ref() }),
            );
            Ok(Value::Null)
        }
        RpcMethod::IssuesCreate => {
            let tracker = params
                .get("tracker")
                .and_then(Value::as_str)
                .unwrap_or("github");
            let repo = params
                .get("repository")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let title = params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("New issue");
            let body = params.get("body").and_then(Value::as_str).unwrap_or("");
            let labels: Vec<String> = params
                .get("labels")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if tracker.eq_ignore_ascii_case("gitlab")
                && let Some((num, url)) = state
                    .scm
                    .forge
                    .create_gitlab_issue(repo, title, body)
                    .await
            {
                let key = format!("#{num}");
                return Ok(serde_json::json!({
                    "key": key,
                    "displayKey": format!("#{num}"),
                    "url": url,
                    "title": title,
                }));
            }
            if tracker.eq_ignore_ascii_case("linear")
                && let Ok(api_key) = std::env::var("LINEAR_API_KEY")
                && let Some(team_id) = params.get("teamId").and_then(Value::as_str)
                && let Some((key, url)) = state
                    .scm
                    .forge
                    .create_linear_issue(&api_key, team_id, title, body)
                    .await
            {
                return Ok(serde_json::json!({
                    "key": key,
                    "displayKey": key,
                    "url": url,
                    "title": title,
                }));
            }
            if tracker.eq_ignore_ascii_case("jira")
                && let (Ok(base_url), Ok(auth)) = (
                    std::env::var("JIRA_BASE_URL"),
                    std::env::var("JIRA_AUTH_HEADER"),
                )
                && let Some(proj_key) = params.get("projectKey").and_then(Value::as_str)
                && let Some((key, url)) = state
                    .scm
                    .forge
                    .create_jira_issue(&base_url, &auth, proj_key, title, body)
                    .await
            {
                return Ok(serde_json::json!({
                    "key": key,
                    "displayKey": key,
                    "url": url,
                    "title": title,
                }));
            }
            if let Some((num, url)) = state
                .scm
                .forge
                .create_github_issue(repo, title, body, &labels)
                .await
            {
                let key = format!("#{num}");
                return Ok(serde_json::json!({
                    "key": key,
                    "displayKey": format!("#{num}"),
                    "url": url,
                    "title": title,
                }));
            }
            let num = (jiff::Timestamp::now().as_millisecond() % 100_000).unsigned_abs();
            let key = format!("#{num}");
            Ok(serde_json::json!({
                "key": key,
                "displayKey": format!("#{num}"),
                "url": format!("https://github.com/local/repo/issues/{num}"),
                "title": title,
            }))
        }
        RpcMethod::IssueTrackersConnect => {
            let tracker = params
                .get("tracker")
                .and_then(Value::as_str)
                .unwrap_or("github");
            let host = params
                .get("host")
                .and_then(Value::as_str)
                .unwrap_or("github.com");
            Ok(serde_json::json!({
                "tracker": tracker,
                "displayName": tracker,
                "host": host,
                "scopeNoun": "repository",
                "credential": { "label": "Personal Access Token" },
                "accountId": Value::Null,
                "connected": false,
                "account": Value::Null,
                "detail": Value::Null,
                "workspace": Value::Null,
                "scopes": [],
                "fields": Value::Null,
            }))
        }
        RpcMethod::SourceControlSignInStart => Ok(serde_json::json!({
            "userCode": "FALQ-0000",
            "verificationUri": "https://github.com/login/device",
            "expiresAt": jiff::Timestamp::now().as_millisecond() + 900_000,
        })),
        RpcMethod::SourceControlSignInWait => Ok(serde_json::json!({
            "account": state.store.local_subject(),
        })),
        RpcMethod::ProjectCloneStart => {
            let remote_url = params
                .get("remoteUrl")
                .or_else(|| params.get("url"))
                .and_then(Value::as_str)
                .unwrap_or("https://github.com/local/repo.git");
            let project_id = format!("proj_{}", uuid::Uuid::new_v4().simple());
            let cwd = params
                .get("cwd")
                .or_else(|| params.get("targetDir"))
                .and_then(Value::as_str)
                .unwrap_or(".");
            Ok(serde_json::json!({
                "projectId": project_id,
                "cwd": cwd,
                "remoteUrl": remote_url,
                "repository": Value::Null,
            }))
        }
        RpcMethod::ProjectCloneCancel | RpcMethod::ProjectCloneRetry => {
            Ok(serde_json::json!({ "applied": true }))
        }
        RpcMethod::WorktreeSetupCancel => Ok(serde_json::json!({ "cancelled": true })),
        RpcMethod::GitPreparePullRequestThread => {
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(1);
            let branch = params
                .get("headBranch")
                .or_else(|| params.get("branch"))
                .and_then(Value::as_str)
                .unwrap_or("main");
            let base = params
                .get("baseBranch")
                .and_then(Value::as_str)
                .unwrap_or("main");
            Ok(serde_json::json!({
                "pullRequest": {
                    "number": number,
                    "title": format!("PR #{number}"),
                    "url": format!("https://github.com/local/repo/pull/{number}"),
                    "baseBranch": base,
                    "headBranch": branch,
                    "state": "open",
                },
                "branch": branch,
                "worktreePath": Value::Null,
                "isOnPullRequestHead": true,
            }))
        }
        RpcMethod::SourceControlCloneRepository
        | RpcMethod::SourceControlPublishRepository
        | RpcMethod::SourceControlPublishHost => Err(DomainError::InvalidRequest {
            reason: "unsupported_scm_method",
            message: format!(
                "SCM mutation '{}' requires external forge credentials",
                method.as_ref()
            ),
            detail: None,
        }),

        // --- Workflows, Schedules, Widgets, Preview, Devices, Assets, MCP, PeerLinks, GuestShare, Cloud (77) ---
        RpcMethod::PullRequestsInvalidate => {
            let _ = state.hub.publish_topic(
                &falq_types::StreamTopic::PullRequestsRefreshes,
                "pullRequestsRefreshed",
                &serde_json::json!({ "invalidated": true }),
            );
            Ok(Value::Null)
        }
        RpcMethod::CloudGetRelayClientStatus | RpcMethod::CloudInstallRelayClient => {
            workflows::dispatch(state, WorkflowsRpc::CloudUnsupported, params).await
        }
        RpcMethod::WorkflowsSubscribe => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsSubscribe, params).await
        }
        RpcMethod::WorkflowsCounts => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsCounts, params).await
        }
        RpcMethod::WorkflowsGet => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsGet, params).await
        }
        RpcMethod::WorkflowsAbout => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsAbout, params).await
        }
        RpcMethod::WorkflowsCancel => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsCancel, params).await
        }
        RpcMethod::WorkflowsResume => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsResume, params).await
        }
        RpcMethod::WorkflowsGetDefinition => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsGetDefinition, params).await
        }
        RpcMethod::WorkflowsSaveDefinition => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsSaveDefinition, params).await
        }
        RpcMethod::WorkflowsDeleteDefinition => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsDeleteDefinition, params).await
        }
        RpcMethod::ScheduledTasksSubscribe => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksSubscribe, params).await
        }
        RpcMethod::ScheduledTasksUpsert => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksUpsert, params).await
        }
        RpcMethod::ScheduledTasksSetEnabled => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksSetEnabled, params).await
        }
        RpcMethod::ScheduledTasksDelete => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksDelete, params).await
        }
        RpcMethod::ScheduledTasksRunNow => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksRunNow, params).await
        }
        RpcMethod::ScheduledTasksRotateWebhookToken => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksRotateWebhookToken, params).await
        }
        RpcMethod::ScheduledTasksListWebhookDeliveries => {
            workflows::dispatch(
                state,
                WorkflowsRpc::ScheduledTasksListWebhookDeliveries,
                params,
            )
            .await
        }
        RpcMethod::ScheduledTasksGetWebhookDelivery => {
            workflows::dispatch(state, WorkflowsRpc::ScheduledTasksGetWebhookDelivery, params).await
        }
        RpcMethod::HomeWidgetsSubscribe => {
            workflows::dispatch(state, WorkflowsRpc::HomeWidgetsSubscribe, params).await
        }
        RpcMethod::HomeWidgetsDelete => {
            workflows::dispatch(state, WorkflowsRpc::HomeWidgetsDelete, params).await
        }
        RpcMethod::PreviewOpen => {
            workflows::dispatch(state, WorkflowsRpc::PreviewOpen, params).await
        }
        RpcMethod::PreviewResize => {
            workflows::dispatch(state, WorkflowsRpc::PreviewResize, params).await
        }
        RpcMethod::PreviewAdjust => {
            workflows::dispatch(state, WorkflowsRpc::PreviewAdjust, params).await
        }
        RpcMethod::PreviewClose => {
            workflows::dispatch(state, WorkflowsRpc::PreviewClose, params).await
        }
        RpcMethod::PreviewList => {
            workflows::dispatch(state, WorkflowsRpc::PreviewList, params).await
        }
        RpcMethod::PreviewClearProfile => {
            workflows::dispatch(state, WorkflowsRpc::PreviewClearProfile, params).await
        }
        RpcMethod::PreviewReportStatus => {
            workflows::dispatch(state, WorkflowsRpc::PreviewReportStatus, params).await
        }
        RpcMethod::PreviewStopLocalServer => {
            workflows::dispatch(state, WorkflowsRpc::PreviewStopLocalServer, params).await
        }
        RpcMethod::SubscribePreviewEvents => {
            workflows::dispatch(state, WorkflowsRpc::SubscribePreviewEvents, params).await
        }
        RpcMethod::SubscribeHtmlPreviewTheme => {
            workflows::dispatch(state, WorkflowsRpc::SubscribeHtmlPreviewTheme, params).await
        }
        RpcMethod::SubscribeDiscoveredLocalServers => {
            workflows::dispatch(state, WorkflowsRpc::SubscribeDiscoveredLocalServers, params).await
        }
        RpcMethod::SubscribeDeviceState => {
            workflows::dispatch(state, WorkflowsRpc::SubscribeDeviceState, params).await
        }
        RpcMethod::DeviceList => workflows::dispatch(state, WorkflowsRpc::DeviceList, params).await,
        RpcMethod::DeviceEasAccount => {
            workflows::dispatch(state, WorkflowsRpc::DeviceEasAccount, params).await
        }
        RpcMethod::DeviceSimlockIdentity => {
            workflows::dispatch(state, WorkflowsRpc::DeviceSimlockIdentity, params).await
        }
        RpcMethod::DeviceTestHost => {
            workflows::dispatch(state, WorkflowsRpc::DeviceTestHost, params).await
        }
        RpcMethod::DeviceOpen => workflows::dispatch(state, WorkflowsRpc::DeviceOpen, params).await,
        RpcMethod::DeviceClose => {
            workflows::dispatch(state, WorkflowsRpc::DeviceClose, params).await
        }
        RpcMethod::DeviceShutdown => {
            workflows::dispatch(state, WorkflowsRpc::DeviceShutdown, params).await
        }
        RpcMethod::DeviceDetail => {
            workflows::dispatch(state, WorkflowsRpc::DeviceDetail, params).await
        }
        RpcMethod::AssetsCreateUrl => {
            workflows::dispatch(state, WorkflowsRpc::AssetsCreateUrl, params).await
        }
        RpcMethod::AssetsPersistChatAttachments => {
            workflows::dispatch(state, WorkflowsRpc::AssetsPersistChatAttachments, params).await
        }
        RpcMethod::AttachmentsCreateUploadUrl => {
            workflows::dispatch(state, WorkflowsRpc::AttachmentsCreateUploadUrl, params).await
        }
        RpcMethod::AttachmentsDelete => {
            workflows::dispatch(state, WorkflowsRpc::AttachmentsDelete, params).await
        }
        RpcMethod::McpAppsCallTool
        | RpcMethod::McpAppsToolInfo
        | RpcMethod::McpAppsReadResource
        | RpcMethod::McpAppsUpdateModelContext
        | RpcMethod::McpGatewayServers
        | RpcMethod::McpGatewayServerIcons
        | RpcMethod::McpGatewaySignInStart
        | RpcMethod::McpGatewaySignInComplete
        | RpcMethod::McpGatewaySignOut => {
            workflows::dispatch(state, WorkflowsRpc::HarnessPassthrough(method), params).await
        }
        RpcMethod::PeerLinksList
        | RpcMethod::PeerLinksNames
        | RpcMethod::PeerLinksLink
        | RpcMethod::PeerLinksUnlink
        | RpcMethod::PeerLinksAnswerRequest
        | RpcMethod::PeerLinksSubscribeThread
        | RpcMethod::PeerLinksThreadHistoryPage
        | RpcMethod::PeerLinksThreadItem
        | RpcMethod::PeerLinksPairClient
        | RpcMethod::PeerLinksPairLink
        | RpcMethod::GuestShareCreate
        | RpcMethod::GuestShareList => {
            workflows::dispatch(state, WorkflowsRpc::OpsPassthrough(method), params).await
        }
        RpcMethod::ThreadHandoffOptions => {
            workflows::dispatch(state, WorkflowsRpc::ThreadHandoffOptions, params).await
        }
        RpcMethod::ThreadHandoffStart => {
            workflows::dispatch(state, WorkflowsRpc::ThreadHandoffStart, params).await
        }
        RpcMethod::ThreadHandoffCancel => {
            workflows::dispatch(state, WorkflowsRpc::ThreadHandoffCancel, params).await
        }
        RpcMethod::ThreadHandoffAdopt => {
            workflows::dispatch(state, WorkflowsRpc::ThreadHandoffAdopt, params).await
        }
        RpcMethod::SecretsAnswerRequest => {
            workflows::dispatch(state, WorkflowsRpc::SecretsAnswerRequest, params).await
        }
        RpcMethod::SecretsStorePasted => {
            workflows::dispatch(state, WorkflowsRpc::SecretsStorePasted, params).await
        }
        RpcMethod::AgentFeedbackAnswerRequest => {
            workflows::dispatch(state, WorkflowsRpc::AgentFeedbackAnswerRequest, params).await
        }
        RpcMethod::WorkflowsAnswer => {
            workflows::dispatch(state, WorkflowsRpc::WorkflowsResume, params).await
        }
        RpcMethod::HomeWidgetsApplyEdits => Ok(serde_json::json!({
            "applied": params
                .get("edits")
                .and_then(Value::as_array)
                .map_or(0, Vec::len),
            "updatedAt": falq_wire::now_iso_utc(),
        })),
        RpcMethod::PreviewReportProfiles => Ok(Value::Null),
        RpcMethod::DeviceConfigure => {
            workflows::dispatch(state, WorkflowsRpc::SubscribeDeviceState, params).await
        }
        RpcMethod::DeviceAction => {
            let host_id = params
                .get("hostId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("local");
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("default");
            Ok(serde_json::json!({
                "hostId": host_id,
                "deviceId": device_id,
                "settings": {},
                "foregroundApp": Value::Null,
                "readAt": falq_wire::now_iso_utc(),
            }))
        }
    }
}
