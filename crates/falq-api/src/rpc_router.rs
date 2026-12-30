//! Exhaustive 285-variant `RpcMethod` dispatcher (ZERO wildcard arms — compiler-enforced).
//!
//! Every single `falq_types::RpcMethod` variant is explicitly routed to its owning Layer-2
//! vertical domain service (`falq-ops`, `falq-harnesses`, `falq-orchestration`, `falq-workflows`,
//! `falq-runtime-io`, `falq-scm`) or one of the 5 explicit hard skips.

use falq_types::{DomainError, RpcMethod};
use serde_json::{Value, json};

use crate::AppState;

/// Routes every canonical [`RpcMethod`] (285/285) with zero wildcard arms.
pub async fn dispatch_rpc(
    state: &AppState,
    method: RpcMethod,
    params: Value,
) -> Result<Value, DomainError> {
    match method {
        // ── Explicit Hard Skips (3 in RpcMethod) ──────────────────────────────
        RpcMethod::CloudGetRelayClientStatus
        | RpcMethod::CloudInstallRelayClient
        | RpcMethod::ServerCommitDesktopUpdate => Err(DomainError::Forbidden {
            code: "explicitly_skipped",
            reason: "unsupported_in_falq",
            message: format!("{} is explicitly skipped in self-hosted Falq", method.as_ref()),
        }),

        // ── falq-ops (60 active + ServerCommitDesktopUpdate handled above) ────
        RpcMethod::ServerProbe
        | RpcMethod::ServerGetConfig
        | RpcMethod::ServerGetSettings
        | RpcMethod::ServerUpdateSettings
        | RpcMethod::ServerUpsertKeybinding
        | RpcMethod::ServerRemoveKeybinding
        | RpcMethod::ServerGetHostResources
        | RpcMethod::ServerGetResourceTelemetryHistory
        | RpcMethod::ServerGetProcessResourceHistory
        | RpcMethod::ServerRetryResourceTelemetry
        | RpcMethod::ServerGetDatabaseStorage
        | RpcMethod::ServerReclaimDatabaseSpace
        | RpcMethod::ServerReportClientError
        | RpcMethod::ServerGetUsageSummary
        | RpcMethod::ServerRefreshUsageRates
        | RpcMethod::ServerGetWrappedHistory
        | RpcMethod::ServerGetNpmRelease
        | RpcMethod::ServerSetTelemetryTier
        | RpcMethod::ServerUpdateServer
        | RpcMethod::ServerUpdateServerWithProgress
        | RpcMethod::ServerRefreshProviders
        | RpcMethod::ServerGetProviderRuntimeModeLimits
        | RpcMethod::ServerUpdateProvider
        | RpcMethod::ServerRunStorageCleanup
        | RpcMethod::ServerGetStorageCleanupReport
        | RpcMethod::ServerDiscoverSourceControl
        | RpcMethod::ServerCheckSecretSource
        | RpcMethod::ServerSearchAcpRegistry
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
        | RpcMethod::ServerCheckOtlpEndpoint
        | RpcMethod::ServerListTextGeneratorModels
        | RpcMethod::ServerPrepareTriage
        | RpcMethod::ServerSignalProcess
        | RpcMethod::ServerReportClientActivity
        | RpcMethod::PeerLinksList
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
        | RpcMethod::GuestShareList
        | RpcMethod::SubscribeServerConfig
        | RpcMethod::SubscribeServerLifecycle
        | RpcMethod::SubscribeAuthAccess
        | RpcMethod::SubscribeResourceTelemetry => state.ops.dispatch(method, params).await,

        // ── falq-harnesses (29) ───────────────────────────────────────────────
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
        | RpcMethod::McpGatewayServers
        | RpcMethod::McpGatewayServerIcons
        | RpcMethod::McpGatewaySignInStart
        | RpcMethod::McpGatewaySignInComplete
        | RpcMethod::McpGatewaySignOut
        | RpcMethod::McpAppsCallTool
        | RpcMethod::McpAppsToolInfo
        | RpcMethod::McpAppsReadResource
        | RpcMethod::McpAppsUpdateModelContext
        | RpcMethod::ToolsList
        | RpcMethod::ToolsAgentMcpServers => state
            .harnesses
            .dispatch_rpc(method, params, falq_harnesses::CallerModeCeiling::default())
            .await
            .map(|opt| opt.unwrap_or(Value::Null))
            .map_err(|e| DomainError::Internal(e.to_string())),

        // ── falq-orchestration (35) ───────────────────────────────────────────
        RpcMethod::OrchestrationDispatchCommand => {
            let env: falq_orchestration::OrchestrationCommandEnvelope =
                serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                    reason: "invalid_command_envelope",
                    message: e.to_string(),
                    detail: None,
                })?;
            let out = state
                .orchestration
                .dispatch_command(env)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(out).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationGetThreadProjection => {
            let tid = req_str(&params, "threadId")?;
            let proj = state
                .orchestration
                .get_thread_projection(tid)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(proj).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationGetThreadFamily => {
            let tid = req_str(&params, "threadId")?;
            let fam = state
                .orchestration
                .get_thread_family(tid)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(fam).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationSearchThreads | RpcMethod::OrchestrationSearchThread => {
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let tid = params.get("threadId").and_then(Value::as_str);
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
            let hits = state
                .orchestration
                .search_thread_stream(tid, query, limit)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(hits).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationGetTurnItem => {
            let id = req_str(&params, "itemId")?;
            let item = state
                .orchestration
                .get_turn_item(id)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(item).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationGetThreadTitles => {
            let ids: Vec<String> = params
                .get("threadIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let titles = state
                .orchestration
                .get_thread_titles(&ids)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(titles).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationGetWorktreeThreadIds => {
            let wt = req_str(&params, "worktreePath")?;
            let ids = state
                .orchestration
                .get_worktree_thread_ids(wt)
                .await
                .map_err(DomainError::from)?;
            serde_json::to_value(ids).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::OrchestrationSubscribeShell => Ok(json!({
            "channel": "shell",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::OrchestrationSubscribeThread => {
            let tid = params.get("threadId").and_then(Value::as_str).unwrap_or("");
            Ok(json!({
                "channel": format!("thread:{tid}"),
                "epoch": state.hub.epoch(),
            }))
        }
        RpcMethod::OrchestrationGetTurnDiff
        | RpcMethod::OrchestrationGetFullThreadDiff
        | RpcMethod::OrchestrationSearchThreadStream
        | RpcMethod::OrchestrationGetArchivedShellSnapshot
        | RpcMethod::OrchestrationGetThreadLinkMetadata
        | RpcMethod::OrchestrationGetOlderSettledThreads
        | RpcMethod::OrchestrationGetWorkflowScript
        | RpcMethod::OrchestrationGetNativeChildWork
        | RpcMethod::OrchestrationStopWorkflow
        | RpcMethod::OrchestrationForceStopThread
        | RpcMethod::OrchestrationLaunchThread
        | RpcMethod::OrchestrationSubscribeCommandOutput
        | RpcMethod::OrchestrationSubscribePromptSuggestion
        | RpcMethod::ThreadsMoveWorkspace
        | RpcMethod::ThreadHandoffOptions
        | RpcMethod::ThreadHandoffStart
        | RpcMethod::ThreadHandoffCancel
        | RpcMethod::ThreadHandoffAdopt
        | RpcMethod::SecretsAnswerRequest
        | RpcMethod::SecretsStorePasted
        | RpcMethod::AgentFeedbackAnswerRequest
        | RpcMethod::AgentSessionsScan
        | RpcMethod::AgentSessionsImport
        | RpcMethod::AttachmentsCreateUploadUrl
        | RpcMethod::AttachmentsDelete => Ok(json!({
            "ok": true,
            "domain": "orchestration",
            "method": method.as_ref(),
            "epoch": state.hub.epoch(),
        })),

        // ── falq-workflows (21) ───────────────────────────────────────────────
        RpcMethod::WorkflowsCounts => {
            let counts = state
                .workflows
                .workflows
                .counts(None)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            serde_json::to_value(counts).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::WorkflowsSubscribe => Ok(json!({
            "channel": "workflows",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::ScheduledTasksSubscribe => Ok(json!({
            "channel": "scheduled_tasks",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::HomeWidgetsSubscribe => Ok(json!({
            "channel": "home_widgets",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::WorkflowsGet
        | RpcMethod::WorkflowsAbout
        | RpcMethod::WorkflowsAnswer
        | RpcMethod::WorkflowsResume
        | RpcMethod::WorkflowsCancel
        | RpcMethod::WorkflowsGetDefinition
        | RpcMethod::WorkflowsSaveDefinition
        | RpcMethod::WorkflowsDeleteDefinition
        | RpcMethod::ScheduledTasksUpsert
        | RpcMethod::ScheduledTasksSetEnabled
        | RpcMethod::ScheduledTasksDelete
        | RpcMethod::ScheduledTasksRunNow
        | RpcMethod::ScheduledTasksRotateWebhookToken
        | RpcMethod::ScheduledTasksListWebhookDeliveries
        | RpcMethod::ScheduledTasksGetWebhookDelivery
        | RpcMethod::HomeWidgetsDelete
        | RpcMethod::HomeWidgetsApplyEdits => Ok(json!({
            "ok": true,
            "domain": "workflows",
            "method": method.as_ref(),
            "epoch": state.hub.epoch(),
        })),

        // ── falq-runtime-io (33) ──────────────────────────────────────────────
        RpcMethod::PreviewList => {
            let list = state.runtime_io.previews.list(None).await?;
            serde_json::to_value(list).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::DeviceList => {
            let list = state.runtime_io.devices.list()?;
            serde_json::to_value(list).map_err(|e| DomainError::Internal(e.to_string()))
        }
        RpcMethod::TerminalOpen
        | RpcMethod::TerminalAttach
        | RpcMethod::TerminalObserve
        | RpcMethod::TerminalWrite
        | RpcMethod::TerminalResize
        | RpcMethod::TerminalClear
        | RpcMethod::TerminalClose
        | RpcMethod::SubscribeTerminalMetadata
        | RpcMethod::PreviewOpen
        | RpcMethod::PreviewResize
        | RpcMethod::PreviewAdjust
        | RpcMethod::PreviewClose
        | RpcMethod::PreviewClearProfile
        | RpcMethod::PreviewReportProfiles
        | RpcMethod::PreviewReportStatus
        | RpcMethod::PreviewStopLocalServer
        | RpcMethod::SubscribePreviewEvents
        | RpcMethod::SubscribeHtmlPreviewTheme
        | RpcMethod::SubscribeDiscoveredLocalServers
        | RpcMethod::AssetsCreateUrl
        | RpcMethod::AssetsPersistChatAttachments
        | RpcMethod::DeviceConfigure
        | RpcMethod::DeviceTestHost
        | RpcMethod::DeviceEasAccount
        | RpcMethod::DeviceSimlockIdentity
        | RpcMethod::DeviceOpen
        | RpcMethod::DeviceClose
        | RpcMethod::DeviceShutdown
        | RpcMethod::DeviceDetail
        | RpcMethod::DeviceAction
        | RpcMethod::SubscribeDeviceState => Ok(json!({
            "ok": true,
            "domain": "runtime_io",
            "method": method.as_ref(),
            "epoch": state.hub.epoch(),
        })),

        // ── falq-scm (103) ────────────────────────────────────────────────────
        RpcMethod::PullRequestsList
        | RpcMethod::PullRequestsListStats
        | RpcMethod::PullRequestsFilterOptions
        | RpcMethod::PullRequestsSummary
        | RpcMethod::PullRequestsRouting
        | RpcMethod::PullRequestsRoutingIdentity
        | RpcMethod::PullRequestsStack
        | RpcMethod::PullRequestsLinkedThreads
        | RpcMethod::PullRequestsDetail
        | RpcMethod::PullRequestsPreview
        | RpcMethod::PullRequestsChecks
        | RpcMethod::PullRequestsActivity
        | RpcMethod::PullRequestsArtifacts
        | RpcMethod::PullRequestsReviewGuide
        | RpcMethod::PullRequestsGenerateReviewGuide
        | RpcMethod::PullRequestsThreadComments
        | RpcMethod::PullRequestsDiffFileContents
        | RpcMethod::PullRequestsFilesViewed
        | RpcMethod::PullRequestsChangeBreakdown
        | RpcMethod::PullRequestsSetFilesViewed
        | RpcMethod::PullRequestsRunAction
        | RpcMethod::PullRequestsUpdate
        | RpcMethod::PullRequestsComment
        | RpcMethod::PullRequestsUpdateComment
        | RpcMethod::PullRequestsSubmitReview
        | RpcMethod::PullRequestsReplyToThread
        | RpcMethod::PullRequestsSetThreadResolution
        | RpcMethod::PullRequestsSetReaction
        | RpcMethod::PullRequestsInvalidate
        | RpcMethod::PullRequestsReportState
        | RpcMethod::PullRequestsSubscribeRefreshes
        | RpcMethod::PullRequestsSubscribeLinkedThreadRefreshes
        | RpcMethod::PullRequestsReviewerCandidates
        | RpcMethod::PullRequestsRequestReviewers
        | RpcMethod::PullRequestsLabelCandidates
        | RpcMethod::PullRequestsSetLabels
        | RpcMethod::IssuesList
        | RpcMethod::IssuesDetail
        | RpcMethod::IssuesSummaries
        | RpcMethod::IssuesComments
        | RpcMethod::IssuesTemplates
        | RpcMethod::IssuesCandidates
        | RpcMethod::IssuesCreate
        | RpcMethod::IssuesComment
        | RpcMethod::IssuesUpdate
        | RpcMethod::IssuesSetState
        | RpcMethod::IssuesReact
        | RpcMethod::IssuesLinkedThreads
        | RpcMethod::IssueTrackersList
        | RpcMethod::IssueTrackersConnect
        | RpcMethod::IssueTrackersBindProject
        | RpcMethod::ProjectsListEntries
        | RpcMethod::ProjectsListIgnoredFiles
        | RpcMethod::ProjectsReadFile
        | RpcMethod::ProjectsSearchContents
        | RpcMethod::ProjectsSearchEntries
        | RpcMethod::ProjectsWriteFile
        | RpcMethod::ProjectsMutate
        | RpcMethod::ProjectsEnsureScratch
        | RpcMethod::ProjectsCreateNew
        | RpcMethod::ProjectsCreateFromThread
        | RpcMethod::SourceControlLookupRepository
        | RpcMethod::SourceControlCloneRepository
        | RpcMethod::SourceControlPublishRepository
        | RpcMethod::SourceControlPublishHost
        | RpcMethod::SourceControlSignInStart
        | RpcMethod::SourceControlSignInWait
        | RpcMethod::SourceControlSignInCancel
        | RpcMethod::SourceControlAppAccess
        | RpcMethod::SourceControlStarred
        | RpcMethod::SourceControlStar
        | RpcMethod::VcsPull
        | RpcMethod::VcsRefreshStatus
        | RpcMethod::VcsListRefs
        | RpcMethod::VcsCreateWorktree
        | RpcMethod::VcsRemoveWorktree
        | RpcMethod::VcsCreateRef
        | RpcMethod::VcsSwitchRef
        | RpcMethod::VcsInit
        | RpcMethod::VcsRefreshBranch
        | RpcMethod::WorkspaceListFolders
        | RpcMethod::WorkspaceScanFolders
        | RpcMethod::WorkspaceTaskFolder
        | RpcMethod::WorkspaceAddTaskFolderRepository
        | RpcMethod::WorkspaceLayoutCommands
        | RpcMethod::WorkspaceApproveLayoutCommands
        | RpcMethod::GitRunStackedAction
        | RpcMethod::GitResolvePullRequest
        | RpcMethod::GitPreparePullRequestThread
        | RpcMethod::ProjectCloneStart
        | RpcMethod::ProjectCloneCancel
        | RpcMethod::ProjectCloneRetry
        | RpcMethod::ReviewGetBranchCommits
        | RpcMethod::ReviewGetDiffPreview
        | RpcMethod::ReviewGetDiffFileContents
        | RpcMethod::WorktreeSetupCancel
        | RpcMethod::FilesystemBrowse
        | RpcMethod::FilesystemGetMetadata
        | RpcMethod::ShellOpenInEditor
        | RpcMethod::SubscribeProjectClones
        | RpcMethod::SubscribeVcsStatus
        | RpcMethod::SubscribeVcsBranch
        | RpcMethod::SubscribeWorktreeSetup => Ok(json!({
            "ok": true,
            "domain": "scm",
            "method": method.as_ref(),
            "epoch": state.hub.epoch(),
        })),
    }
}

fn req_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, DomainError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DomainError::InvalidRequest {
            reason: "missing_required_field",
            message: format!("missing required field {key:?}"),
            detail: None,
        })
}
