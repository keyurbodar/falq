import * as Rpc from "effect/rpc/Rpc";
import { WS_METHODS } from "./rpcMethods.ts";
import {
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerConfig,
  ServerProviderUpdatedPayload,
  ProviderRuntimeModeLimitsInput,
  ProviderRuntimeModeLimitsResult,
  ServerProviderUpdateInput,
  ServerProviderUpdateError,
  ServerNpmReleaseInput,
  ServerNpmRelease,
  ServerNpmReleaseError,
  ServerSelfUpdateInput,
  ServerSelfUpdateResult,
  ServerSelfUpdateError,
  ServerSelfUpdateProgressEvent,
  DesktopUpdateCommitInput,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  OtlpEndpointCheckInput,
  OtlpEndpointCheckResult,
  ServerSetTelemetryTierInput,
  ServerTelemetryStatus,
  TelemetryLockedError,
  ServerReportClientErrorInput,
  ServerPrepareTriageInput,
  ServerPrepareTriageResult,
  ServerPrepareTriageError,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerConfigStreamEvent,
  ServerLifecycleStreamEvent,
} from "./server.ts";
import * as Schema from "effect/Schema";
import { KeybindingsConfigError } from "./keybindings.ts";
import {
  EnvironmentAuthorizationError,
  AuthAccessStreamEvent,
  AuthAccessStreamError,
} from "./auth.ts";
import {
  IsoDateTime,
  TrimmedNonEmptyString,
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  NonNegativeInt,
} from "./baseSchemas.ts";
import {
  ServerSettingsError,
  StorageCleanupReport,
  DatabaseStorageStatus,
  DatabaseReclaimError,
  ServerSettings,
  ClientServerSettingsPatch,
  ServerSettingsUpdateResult,
  ListTextGeneratorModelsInput,
  ListTextGeneratorModelsResult,
  TextGeneratorError,
} from "./settings.ts";
import { ProviderInstanceId, ProviderInstanceMutation } from "./providerInstance.ts";
import {
  ProviderSetupError,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderAuthRespondInput,
  ProviderAuthCompleteInput,
  ChatGptReconnectProfileInput,
  ChatGptReconnectProfile,
  ChatGptImportProfileInput,
  ChatGptHandoffInput,
  ChatGptHandoffState,
  ProviderAuthCancelInput,
  ProviderAuthRemoveMethodInput,
  ProviderSetupInput,
  ProviderInstallState,
  ProviderInstallCancelInput,
} from "./providerSetup.ts";
import {
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
  UsageLimitSourceError,
} from "./providerUsageLimits.ts";
import {
  AgentToolsListInput,
  AgentToolsList,
  AgentToolsListError,
  AgentMcpServers,
} from "./agentTools.ts";
import {
  Project,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectSearchEntriesError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchContentsError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListEntriesError,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectReadFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
  ProjectWriteFileError,
  ProjectMutation,
  ProjectMutationError,
  ProjectEnsureScratchResult,
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectCreateFromThreadInput,
  ProjectCreateFromThreadResult,
} from "./project.ts";
import {
  ThreadHandoffError,
  PeerLinkSummary,
  PeerLinkError,
  PeerLinkName,
  PeerLinkCreateInput,
  PeerLink,
  PeerLinkRemoveInput,
  PeerLinkRemoveResult,
  PeerLinkSubscribeThreadInput,
  PeerLinkThreadReadError,
  PeerLinkThreadHistoryInput,
  PeerLinkThreadItemInput,
  PeerLinkClientPairingInput,
  PeerLinkClientPairingResult,
  PeerLinkLinkPairingInput,
  PeerLinkRequestAnswerInput,
  PeerLinkRequestError,
} from "./peerLink.ts";
import {
  OrchestrationV2ThreadHandoff,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadHistoryPage,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2SearchThreadError,
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2StopWorkflowError,
  OrchestrationV2ForceStopThreadError,
  OrchestrationGetWorkflowScriptError,
  OrchestrationV2GetNativeChildWorkError,
  OrchestrationV2ThreadLaunchError,
  OrchestrationV2CommandOutputError,
} from "./orchestrationV2.ts";
import {
  SourceControlDiscoveryResult,
  SourceControlRepositoryLookupInput,
  SourceControlRepositoryInfo,
  SourceControlRepositoryError,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlSignInInput,
  SourceControlSignInPrompt,
  SourceControlSignInError,
  SourceControlSignInResult,
  SourceControlAppAccessInput,
  SourceControlAppAccess,
  SourceControlStarredInput,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlPublishHostInput,
  SourceControlPublishHostResult,
} from "./sourceControl.ts";
import { SecretReference } from "./secretReference.ts";
import { SecretSourceCheckResult } from "./settingsSecretValue.ts";
import {
  AcpRegistrySearchInput,
  AcpRegistrySearchResult,
  AcpRegistryOperationError,
  AcpRegistryPrepareInput,
  AcpRegistryPrepareResult,
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  AcpRegistryAcceptUrlAuthInput,
  AcpRegistryAcceptUrlAuthResult,
  AcpRegistryListSessionsInput,
  AcpRegistryListSessionsResult,
  AcpRegistryImportSessionInput,
  AcpRegistryImportSessionResult,
  AcpRegistryDeleteSessionInput,
  AcpRegistryDeleteSessionResult,
  AcpRegistryListProvidersInput,
  AcpRegistryListProvidersResult,
  AcpRegistrySetProviderInput,
  AcpRegistrySetProviderResult,
  AcpRegistryDisableProviderInput,
  AcpRegistryDisableProviderResult,
  AcpRegistryLogoutInput,
  AcpRegistryLogoutResult,
} from "./acpRegistry.ts";
import {
  HostResourcesSnapshot,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryHistory,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "./resourceTelemetry.ts";
import { UsageSummaryInput, UsageSummary, UsageReadError, UsagePricing } from "./usage.ts";
import {
  RelayClientStatusSchema,
  RelayClientInstallProgressEventSchema,
  RelayClientInstallFailedError,
} from "./relayClient.ts";
import { ClientActivityReportInput } from "./background.ts";
import {
  PullRequestUnavailableError,
  PullRequestOperationError,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListStatsInput,
  PullRequestListStatsResult,
  PullRequestFilterOptionsInput,
  PullRequestFilterOptions,
  PullRequestRef,
  PullRequestRoutingResult,
  PullRequestRoutingIdentityInput,
  PullRequestRoutingIdentityResult,
  PullRequestSummary,
  PullRequestStack,
  PullRequestLinkedThreadsResult,
  PullRequestDetail,
  PullRequestPreview,
  PullRequestChecks,
  PullRequestActivity,
  PullRequestArtifactsInput,
  PullRequestArtifacts,
  PullRequestThreadCommentsInput,
  PullRequestThreadCommentsResult,
  PullRequestDiffFileContentsInput,
  PullRequestDiffFileContentsResult,
  PullRequestFilesViewedResult,
  PullRequestChangeBreakdown,
  PullRequestSetFilesViewedInput,
  PullRequestActionInput,
  PullRequestUpdateInput,
  PullRequestCommentInput,
  PullRequestCommentUpdateInput,
  PullRequestSubmitReviewInput,
  PullRequestThreadReplyInput,
  PullRequestThreadResolutionInput,
  PullRequestReactionInput,
  PullRequestInvalidateInput,
  PullRequestReportStateInput,
  PullRequestSubscribeRefreshesInput,
  PullRequestRefreshSignal,
  PullRequestReviewerCandidatesInput,
  PullRequestReviewerCandidateList,
  PullRequestReviewerRequestInput,
  PullRequestLabelCandidateList,
  PullRequestLabelChangeInput,
} from "./pullRequest.ts";
import { PullRequestReviewGuideResult } from "./pullRequestReviewGuide.ts";
import {
  IssueUnavailableError,
  IssueOperationError,
  IssueListInput,
  IssueListResult,
  IssueSummariesInput,
  IssueSummary,
  IssueDetailInput,
  IssueDetail,
  ThreadIssueKey,
  IssueLinkedThreadsResult,
  IssueCommentsPageInput,
  IssueCommentsPage,
  IssueScopeRef,
  IssueTemplateList,
  IssueCandidatesInput,
  IssueCandidates,
  IssueCreateInput,
  IssueCreateResult,
  IssueCommentInput,
  IssueUpdateInput,
  IssueSetStateInput,
  IssueReactionInput,
  IssueTrackerConnectionError,
  IssueTrackerConnectionList,
  IssueTrackerConnectInput,
  IssueTrackerConnection,
  IssueTrackerBindProjectInput,
} from "./issue.ts";
import {
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneSubscribeInput,
  ProjectCloneListEvent,
} from "./projectClone.ts";
import { OrchestrationDispatchCommandError } from "./orchestrationDispatch.ts";
import { LaunchEditorInput, ExternalLauncherError } from "./editor.ts";
import {
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import {
  WorkspaceListFoldersInput,
  WorkspaceListFoldersResult,
  WorkspaceFoldersError,
  WorkspaceScanFoldersInput,
  WorkspaceScanFoldersResult,
  WorkspaceTaskFolderInput,
  WorkspaceTaskFolderResult,
  TaskFolderError,
  WorkspaceAddTaskFolderRepositoryInput,
  TaskFolder,
  WorkspaceLayoutCommandsInput,
  WorkspaceLayoutCommandsResult,
  WorkspaceApproveLayoutCommandsInput,
} from "./workspaceFolders.ts";
import {
  AgentSessionScanInput,
  AgentSessionScanResult,
  AgentSessionScanError,
  AgentSessionImportInput,
  AgentSessionImportResult,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
} from "./agentSessions.ts";
import {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AssetAccessError,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentUploadSigningKeyError,
  AttachmentDeleteInput,
} from "./assets.ts";
import {
  PersistChatAttachmentsInput,
  PersistChatAttachmentsResult,
  PersistChatAttachmentsError,
} from "./chatAttachment.ts";
import {
  McpAppCallToolInput,
  McpAppCallToolResult,
  McpAppRequestError,
  McpAppToolInfoInput,
  McpAppToolInfo,
  McpAppUpdateModelContextInput,
  McpAppReadResourceInput,
  McpAppReadResourceResult,
} from "./mcpApps.ts";
import {
  ProviderUploadFeedbackInput,
  ProviderUploadFeedbackResult,
  ProviderUploadFeedbackError,
  ProviderMcpSignInStartInput,
  ProviderMcpSignInStartResult,
  ProviderMcpSignInError,
  ProviderMcpSignInCompleteInput,
  ProviderMcpSignInCompleteResult,
  McpGatewayServersInput,
  McpGatewayServers,
  McpServerIcons,
  McpGatewayServerInput,
  McpGatewaySignInStartResult,
  McpGatewaySignInCompleteInput,
  McpGatewaySignOutInput,
} from "./provider.ts";
import {
  VcsStatusInput,
  VcsBranchStatus,
  GitManagerServiceError,
  VcsStatusSubscriptionInput,
  VcsStatusStreamEvent,
  VcsPullInput,
  VcsPullResult,
  GitCommandError,
  VcsRefreshStatusResponse,
  GitRunStackedActionInput,
  GitActionProgressEvent,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsRemoveWorktreeInput,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  VcsInitInput,
} from "./git.ts";
import {
  WorktreeSetupSubscribeInput,
  WorktreeSetupStreamEvent,
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
} from "./worktreeSetup.ts";
import { VcsError } from "./vcs.ts";
import {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
} from "./review.ts";
import {
  TerminalOpenInput,
  TerminalSessionSnapshot,
  TerminalError,
  TerminalAttachInput,
  TerminalAttachStreamEvent,
  TerminalObserveInput,
  TerminalWriteInput,
  TerminalResizeInput,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalMetadataStreamEvent,
} from "./terminal.ts";
import {
  PreviewOpenInput,
  PreviewSessionSnapshot,
  PreviewError,
  PreviewResizeInput,
  PreviewAdjustInput,
  PreviewCloseInput,
  PreviewListInput,
  PreviewListResult,
  PreviewClearProfileInput,
  PreviewClearProfileError,
  PreviewReportProfilesInput,
  PreviewReportStatusInput,
  PreviewEvent,
  HtmlPreviewTheme,
  PreviewStopLocalServerInput,
  PreviewStopLocalServerError,
  ConfiguredLocalServerUrls,
  DiscoveredLocalServerList,
} from "./preview.ts";
import {
  SshDeviceHostConfig,
  DeviceHostSummary,
  DeviceError,
  DeviceEasAccountInput,
  DeviceEasAccount,
  DeviceEasAccountError,
  DeviceSimlockIdentityInput,
  DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  DeviceListInput,
  DeviceServiceState,
  DeviceConfigureInput,
  DeviceOpenInput,
  DeviceSession,
  DeviceCloseInput,
  DeviceShutdownInput,
  DeviceDetailInput,
  DeviceDetail,
  DeviceActionInput,
} from "./device.ts";
import {
  OrchestrationGetTurnDiffError,
  OrchestrationGetFullThreadDiffError,
} from "./checkpointDiff.ts";
import { OrchestrationSearchThreadsError } from "./threadSearch.ts";
import {
  WorkflowRunsSubscribeInput,
  WorkflowRunsUpdate,
  WorkflowCounts,
  WorkflowRunGetInput,
  WorkflowRunDetail,
  WorkflowRequestError,
  WorkflowRunsAboutInput,
  WorkflowRunsAbout,
  WorkflowAnswerInput,
  WorkflowRunResumeInput,
  WorkflowRunCancelInput,
  WorkflowDefinitionGetInput,
  WorkflowDefinitionFiles,
  WorkflowDefinitionSaveInput,
  WorkflowDefinitionChangeResult,
  WorkflowDefinitionDeleteInput,
} from "./workflow.ts";
import {
  ScheduledTaskListInput,
  ScheduledTaskListResult,
  ScheduledTaskError,
  ScheduledTaskUpsertInput,
  ScheduledTaskMutationResult,
  ScheduledTaskSetEnabledInput,
  ScheduledTaskDeleteInput,
  ScheduledTaskDeleteResult,
  ScheduledTaskRunNowInput,
  ScheduledTaskRunNowResult,
  ScheduledTaskRotateWebhookTokenInput,
  ScheduledTaskListWebhookDeliveriesInput,
  ScheduledTaskListWebhookDeliveriesResult,
  ScheduledTaskGetWebhookDeliveryInput,
  ScheduledTaskGetWebhookDeliveryResult,
} from "./scheduledTask.ts";
import {
  HomeWidgetListInput,
  HomeWidgetListResult,
  HomeWidgetError,
  HomeWidgetDeleteInput,
  HomeWidgetDeleteResult,
  HomeWidgetApplyEditsInput,
  HomeWidgetApplyEditsResult,
} from "./homeWidget.ts";
import {
  GuestShareCreateInput,
  GuestShareCreateResult,
  GuestShareCreateError,
} from "./guestShare.ts";
import {
  SecretRequestAnswerInput,
  SecretRequestError,
  SecretStorePastedInput,
  SecretStorePastedResult,
} from "./secretRequest.ts";
import { AgentFeedbackAnswerInput, AgentFeedbackRequestError } from "./agentFeedback.ts";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as RpcGroup from "effect/rpc/RpcGroup";

const WsServerUpsertKeybindingRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverUpsertKeybinding, {
    payload: ServerUpsertKeybindingInput,
    success: ServerUpsertKeybindingResult,
    error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
  }))();

const WsServerRemoveKeybindingRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverRemoveKeybinding, {
    payload: ServerRemoveKeybindingInput,
    success: ServerRemoveKeybindingResult,
    error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
  }))();

const WsServerProbeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverProbe, {
    payload: Schema.Struct({}),
    success: Schema.Struct({
      serverTime: Schema.optionalKey(IsoDateTime),
    }),
    error: EnvironmentAuthorizationError,
  }))();

const WsServerGetConfigRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetConfig, {
    payload: Schema.Struct({}),
    success: ServerConfig,
    error: Schema.Union([
      KeybindingsConfigError,
      ServerSettingsError,
      EnvironmentAuthorizationError,
    ]),
  }))();

export const WsServerRefreshProvidersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverRefreshProviders, {
    payload: Schema.Struct({
      instanceId: Schema.optional(ProviderInstanceId),
      cwd: Schema.optional(TrimmedNonEmptyString),
      fresh: Schema.optional(Schema.Boolean),
      /** Bypass model caches; explicit rediscovery may open sessions, background refreshes must not. */
      refreshModels: Schema.optional(Schema.Boolean),
      /**
       * A model picker opened: refetch a model manifest older than a few minutes and probe providers
       * only when it changed. The other fields are ignored and the config stream carries the result.
       */
      modelCatalogOnly: Schema.optional(Schema.Boolean),
      /**
       * Usage limits view refreshed: refresh usage limit sources and provider usage limits in
       * parallel without full provider health checks, PATH/maintenance lookups, or model discovery.
       * The config stream carries the result. Set `fresh` only for a user's refresh, so providers
       * that read limits at most once per interval, such as Antigravity, read again now.
       */
      limitsOnly: Schema.optional(Schema.Boolean),
      /** Read secret references again; unlocking a vault can prompt on the host, so only explicit user refreshes ask. */
      reloadSecrets: Schema.optional(Schema.Boolean),
      /**
       * Reply without snapshots, or with only the requested instance's cwd snapshot. Snapshots then
       * reach the client only through these replies, so another client's scan shows on its next
       * refresh, at most one TTL later.
       */
      workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
      /** As on `subscribeServerConfig`: add /usage-limits to the replied snapshot. */
      usageLimitsCommand: Schema.optional(Schema.Boolean),
      /** As on `subscribeServerConfig`: a failed cwd scan replies with the machine catalog as a pending snapshot. */
      providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
      /**
       * Reply with no providers; the config stream carries the result. For callers that only wait
       * for the refresh. Ignored with `instanceId` and `cwd`, whose reply is the snapshot.
       */
      omitProviders: Schema.optional(Schema.Boolean),
      /**
       * With `providerCatalogsOnDemand`, a cwd reply also carries the machine slash command names
       * and skills with their `catalogDigest`. Sent by a client whose held lists are not current.
       */
      machineCatalog: Schema.optional(Schema.Boolean),
    }),
    success: ServerProviderUpdatedPayload,
    error: Schema.Union([EnvironmentAuthorizationError, ProviderSetupError]),
  }))();

const WsServerGetProviderRuntimeModeLimitsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetProviderRuntimeModeLimits, {
    payload: ProviderRuntimeModeLimitsInput,
    success: ProviderRuntimeModeLimitsResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerUpdateProviderRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverUpdateProvider, {
    payload: ServerProviderUpdateInput,
    success: ServerProviderUpdatedPayload,
    error: Schema.Union([ServerProviderUpdateError, EnvironmentAuthorizationError]),
  }))();

const ProviderSetupRpcError = /* @__PURE__ */ Schema.Union([
  ProviderSetupError,
  EnvironmentAuthorizationError,
]);

const WsProviderConsumeResetCreditRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerConsumeResetCredit, {
    payload: ProviderConsumeResetCreditInput,
    success: ProviderConsumeResetCreditResult,
    error: Schema.Union([ProviderSetupError, UsageLimitSourceError, EnvironmentAuthorizationError]),
  }))();

const WsProviderAuthStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthStart, {
    payload: ProviderAuthStartInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderAuthRespondRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthRespond, {
    payload: ProviderAuthRespondInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderAuthCompleteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthComplete, {
    payload: ProviderAuthCompleteInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();

const WsChatGptReconnectProfileRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.chatGptReconnectProfile, {
    payload: ChatGptReconnectProfileInput,
    success: Schema.NullOr(ChatGptReconnectProfile),
    error: ProviderSetupRpcError,
  }))();
const WsChatGptImportProfileRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.chatGptImportProfile, {
    payload: ChatGptImportProfileInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();
const WsChatGptHandoffSubscribeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.chatGptHandoffSubscribe, {
    payload: ChatGptHandoffInput,
    success: ChatGptHandoffState,
    error: ProviderSetupRpcError,
    stream: true,
  }))();

const WsProviderAuthCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthCancel, {
    payload: ProviderAuthCancelInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderAuthRemoveMethodRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthRemoveMethod, {
    payload: ProviderAuthRemoveMethodInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderAuthLogoutRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthLogout, {
    payload: ProviderSetupInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderAuthSubscribeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerAuthSubscribe, {
    payload: ProviderSetupInput,
    success: ProviderAuthState,
    error: ProviderSetupRpcError,
    stream: true,
  }))();

const WsProviderInstallStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerInstallStart, {
    payload: ProviderSetupInput,
    success: ProviderInstallState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderInstallCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerInstallCancel, {
    payload: ProviderInstallCancelInput,
    success: ProviderInstallState,
    error: ProviderSetupRpcError,
  }))();

const WsProviderInstallSubscribeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerInstallSubscribe, {
    payload: ProviderSetupInput,
    success: ProviderInstallState,
    error: ProviderSetupRpcError,
    stream: true,
  }))();

const WsProviderInstallRemoveRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerInstallRemove, {
    payload: ProviderSetupInput,
    success: ProviderInstallState,
    error: ProviderSetupRpcError,
  }))();

const WsServerGetNpmReleaseRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetNpmRelease, {
    payload: ServerNpmReleaseInput,
    success: Schema.NullOr(ServerNpmRelease),
    error: Schema.Union([ServerNpmReleaseError, EnvironmentAuthorizationError]),
  }))();

const WsServerUpdateServerRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverUpdateServer, {
    payload: ServerSelfUpdateInput,
    success: ServerSelfUpdateResult,
    error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
  }))();

const WsServerUpdateServerWithProgressRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverUpdateServerWithProgress, {
    payload: ServerSelfUpdateInput,
    success: ServerSelfUpdateProgressEvent,
    error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsServerCommitDesktopUpdateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverCommitDesktopUpdate, {
    payload: DesktopUpdateCommitInput,
    success: ServerSelfUpdateResult,
    error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
  }))();

const WsToolsListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.toolsList, {
    payload: AgentToolsListInput,
    success: AgentToolsList,
    error: Schema.Union([AgentToolsListError, ServerSettingsError, EnvironmentAuthorizationError]),
  }))();

/** Servers the environment's agents load from their own configs, ready to add to T3's list. */
const WsToolsAgentMcpServersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.toolsAgentMcpServers, {
    payload: Schema.Struct({}),
    success: AgentMcpServers,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerRunStorageCleanupRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverRunStorageCleanup, {
    payload: Schema.Struct({}),
    success: StorageCleanupReport,
    error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
  }))();
const WsServerGetStorageCleanupReportRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetStorageCleanupReport, {
    payload: Schema.Struct({}),
    success: Schema.NullOr(StorageCleanupReport),
    stream: true,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerGetDatabaseStorageRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetDatabaseStorage, {
    payload: Schema.Struct({}),
    success: Schema.NullOr(DatabaseStorageStatus),
    stream: true,
    error: EnvironmentAuthorizationError,
  }))();

const ThreadHandoffProjectChoice = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: Project.fields.id,
    title: Project.fields.title,
    workspaceRoot: Project.fields.workspaceRoot,
  }))();
export type ThreadHandoffProjectChoice = typeof ThreadHandoffProjectChoice.Type;

const ThreadHandoffOption = /* @__PURE__ */ (() =>
  Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String,
    projectId: Schema.NullOr(ProjectId),
    reason: Schema.NullOr(Schema.String),
    projectSelectionRequired: Schema.optionalKey(Schema.Boolean),
    projectChoices: Schema.optionalKey(Schema.Array(ThreadHandoffProjectChoice)),
  }))();
export type ThreadHandoffOption = typeof ThreadHandoffOption.Type;

const WsThreadHandoffOptionsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.threadHandoffOptions, {
    payload: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Struct({
      options: Schema.Array(ThreadHandoffOption),
      scratch: Schema.optionalKey(Schema.Boolean),
    }),
    error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
  }))();

const WsThreadHandoffStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.threadHandoffStart, {
    payload: Schema.Struct({
      threadId: ThreadId,
      environmentId: EnvironmentId,
      projectId: Schema.optional(ProjectId),
      /** The agent's request this accepts, when the move answers one. */
      turnItemId: Schema.optional(TurnItemId),
    }),
    success: OrchestrationV2ThreadHandoff,
    error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
  }))();

const WsThreadHandoffCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.threadHandoffCancel, {
    /**
     * With `turnItemId` it declines that request; without, it cancels a move waiting on its turn
     * or clears a failed one. `handoffId` limits it to that move, so a stale dismiss can't end a
     * newer one.
     */
    payload: Schema.Struct({
      threadId: ThreadId,
      turnItemId: Schema.optional(TurnItemId),
      handoffId: Schema.optional(TrimmedNonEmptyString),
    }),
    success: Schema.Struct({}),
    error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
  }))();

/** Makes a thread that was moved here over a limited link an ordinary thread of this environment. */
const WsThreadHandoffAdoptRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.threadHandoffAdopt, {
    payload: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Struct({}),
    error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
  }))();

const WsServerReclaimDatabaseSpaceRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverReclaimDatabaseSpace, {
    payload: Schema.Struct({}),
    error: Schema.Union([DatabaseReclaimError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksList, {
    payload: Schema.Struct({}),
    success: Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
    error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
  }))();

/** The unexpired links' names, readable with thread read access. */
const WsPeerLinksNamesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksNames, {
    payload: Schema.Struct({}),
    success: Schema.Struct({ links: Schema.Array(PeerLinkName) }),
    error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksLinkRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksLink, {
    payload: PeerLinkCreateInput,
    success: PeerLink,
    error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksUnlinkRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksUnlink, {
    payload: PeerLinkRemoveInput,
    success: PeerLinkRemoveResult,
    error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
  }))();

/** A linked environment's thread, as its own thread subscription streams it. */
const WsPeerLinksSubscribeThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksSubscribeThread, {
    payload: PeerLinkSubscribeThreadInput,
    success: OrchestrationV2RpcSchemas.subscribeThread.output,
    error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsPeerLinksThreadHistoryPageRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksThreadHistoryPage, {
    payload: PeerLinkThreadHistoryInput,
    success: OrchestrationV2ThreadHistoryPage,
    error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksThreadItemRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksThreadItem, {
    payload: PeerLinkThreadItemInput,
    success: OrchestrationV2RpcSchemas.getTurnItem.output,
    error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksPairClientRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksPairClient, {
    payload: PeerLinkClientPairingInput,
    success: PeerLinkClientPairingResult,
    error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksPairLinkRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksPairLink, {
    payload: PeerLinkLinkPairingInput,
    success: PeerLinkClientPairingResult,
    error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
  }))();

const WsPeerLinksAnswerRequestRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.peerLinksAnswerRequest, {
    payload: PeerLinkRequestAnswerInput,
    error: Schema.Union([PeerLinkRequestError, EnvironmentAuthorizationError]),
  }))();

// No in-tree caller; installed Swift TestFlight builds still request it.
const WsServerGetSettingsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetSettings, {
    payload: Schema.Struct({}),
    success: ServerSettings,
    error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
  }))();

const WsServerUpdateSettingsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverUpdateSettings, {
    payload: Schema.Struct({
      patch: ClientServerSettingsPatch,
      providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
      /** Opt-in: encode the reply as default-stripped sparse settings when `settingsDefaultsDigest` matches. */
      sparseResult: Schema.optionalKey(Schema.Boolean),
      /** Compiled digest of client default `ServerSettings`; mismatches fall back to full settings. */
      settingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
    }),
    success: ServerSettingsUpdateResult,
    error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
  }))();

const WsServerDiscoverSourceControlRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
    payload: Schema.Struct({}),
    success: SourceControlDiscoveryResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerCheckSecretSourceRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverCheckSecretSource, {
    payload: Schema.Struct({ source: SecretReference }),
    success: SecretSourceCheckResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerSearchAcpRegistryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverSearchAcpRegistry, {
    payload: AcpRegistrySearchInput,
    success: AcpRegistrySearchResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerPrepareAcpRegistryAgentRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverPrepareAcpRegistryAgent, {
    payload: AcpRegistryPrepareInput,
    success: AcpRegistryPrepareResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerUninstallAcpRegistryManagedBinaryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverUninstallAcpRegistryManagedBinary, {
    payload: AcpRegistryManagedBinaryUninstallInput,
    success: AcpRegistryManagedBinaryUninstallResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerAcceptAcpRegistryUrlAuthRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverAcceptAcpRegistryUrlAuth, {
    payload: AcpRegistryAcceptUrlAuthInput,
    success: AcpRegistryAcceptUrlAuthResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerListAcpRegistrySessionsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverListAcpRegistrySessions, {
    payload: AcpRegistryListSessionsInput,
    success: AcpRegistryListSessionsResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerImportAcpRegistrySessionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverImportAcpRegistrySession, {
    payload: AcpRegistryImportSessionInput,
    success: AcpRegistryImportSessionResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerDeleteAcpRegistrySessionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverDeleteAcpRegistrySession, {
    payload: AcpRegistryDeleteSessionInput,
    success: AcpRegistryDeleteSessionResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerListAcpRegistryProvidersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverListAcpRegistryProviders, {
    payload: AcpRegistryListProvidersInput,
    success: AcpRegistryListProvidersResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerSetAcpRegistryProviderRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverSetAcpRegistryProvider, {
    payload: AcpRegistrySetProviderInput,
    success: AcpRegistrySetProviderResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerDisableAcpRegistryProviderRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverDisableAcpRegistryProvider, {
    payload: AcpRegistryDisableProviderInput,
    success: AcpRegistryDisableProviderResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerLogoutAcpRegistryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverLogoutAcpRegistry, {
    payload: AcpRegistryLogoutInput,
    success: AcpRegistryLogoutResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  }))();

const WsServerGetTraceDiagnosticsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
    payload: Schema.Struct({}),
    success: ServerTraceDiagnosticsResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerGetProcessDiagnosticsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
    payload: Schema.Struct({}),
    success: ServerProcessDiagnosticsResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerGetHostResourcesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetHostResources, {
    payload: Schema.Struct({}),
    success: HostResourcesSnapshot,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerGetProcessResourceHistoryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetProcessResourceHistory, {
    payload: ServerProcessResourceHistoryInput,
    success: ServerProcessResourceHistoryResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerGetResourceTelemetryHistoryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetResourceTelemetryHistory, {
    payload: ResourceTelemetryHistoryInput,
    success: ResourceTelemetryHistory,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerRetryResourceTelemetryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverRetryResourceTelemetry, {
    payload: Schema.Struct({}),
    success: ResourceTelemetryRetryResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerCheckOtlpEndpointRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverCheckOtlpEndpoint, {
    payload: OtlpEndpointCheckInput,
    success: OtlpEndpointCheckResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerSetTelemetryTierRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverSetTelemetryTier, {
    payload: ServerSetTelemetryTierInput,
    success: ServerTelemetryStatus,
    error: Schema.Union([TelemetryLockedError, ServerSettingsError, EnvironmentAuthorizationError]),
  }))();

/** Answers whether the report was queued; false below Full or when throttled. */
const WsServerReportClientErrorRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverReportClientError, {
    payload: ServerReportClientErrorInput,
    success: Schema.Boolean,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerListTextGeneratorModelsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverListTextGeneratorModels, {
    payload: ListTextGeneratorModelsInput,
    success: ListTextGeneratorModelsResult,
    error: Schema.Union([TextGeneratorError, EnvironmentAuthorizationError]),
  }))();

const WsServerPrepareTriageRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverPrepareTriage, {
    payload: ServerPrepareTriageInput,
    success: ServerPrepareTriageResult,
    error: Schema.Union([ServerPrepareTriageError, EnvironmentAuthorizationError]),
  }))();

const WsServerGetUsageSummaryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverGetUsageSummary, {
    payload: UsageSummaryInput,
    success: UsageSummary,
    error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
  }))();

const WsServerRefreshUsageRatesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverRefreshUsageRates, {
    payload: Schema.Struct({}),
    success: UsagePricing,
    error: EnvironmentAuthorizationError,
  }))();

const WsServerSignalProcessRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverSignalProcess, {
    payload: ServerSignalProcessInput,
    success: ServerSignalProcessResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsCloudGetRelayClientStatusRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.cloudGetRelayClientStatus, {
    payload: Schema.Struct({}),
    success: RelayClientStatusSchema,
    error: EnvironmentAuthorizationError,
  }))();

const WsCloudInstallRelayClientRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.cloudInstallRelayClient, {
    payload: Schema.Struct({}),
    success: RelayClientInstallProgressEventSchema,
    error: Schema.Union([RelayClientInstallFailedError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsServerReportClientActivityRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.serverReportClientActivity, {
    payload: ClientActivityReportInput,
    error: EnvironmentAuthorizationError,
  }))();

const PullRequestRpcError = /* @__PURE__ */ Schema.Union([
  PullRequestUnavailableError,
  PullRequestOperationError,
  EnvironmentAuthorizationError,
]);

const WsPullRequestsListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsList, {
    payload: PullRequestListInput,
    success: PullRequestListResult,
    error: PullRequestRpcError,
  }))();

// GitHub line counts cost 40-60% of the listing read; fetch separately so rows arrive first.
const WsPullRequestsListStatsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsListStats, {
    payload: PullRequestListStatsInput,
    success: PullRequestListStatsResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsFilterOptionsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsFilterOptions, {
    payload: PullRequestFilterOptionsInput,
    success: PullRequestFilterOptions,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsRoutingRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsRouting, {
    payload: PullRequestRef,
    success: PullRequestRoutingResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsRoutingIdentityRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsRoutingIdentity, {
    payload: PullRequestRoutingIdentityInput,
    success: PullRequestRoutingIdentityResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSummaryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSummary, {
    payload: PullRequestRef,
    success: PullRequestSummary,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsStackRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsStack, {
    payload: PullRequestRef,
    success: Schema.NullOr(PullRequestStack),
    error: PullRequestRpcError,
  }))();

const WsPullRequestsLinkedThreadsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsLinkedThreads, {
    payload: PullRequestRef,
    success: PullRequestLinkedThreadsResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsDetailRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsDetail, {
    payload: PullRequestRef,
    success: PullRequestDetail,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsPreviewRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsPreview, {
    payload: PullRequestRef,
    success: PullRequestPreview,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsChecksRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsChecks, {
    payload: PullRequestRef,
    success: Schema.NullOr(PullRequestChecks),
    error: PullRequestRpcError,
  }))();

const WsPullRequestsActivityRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsActivity, {
    payload: PullRequestRef,
    success: PullRequestActivity,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsArtifactsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsArtifacts, {
    payload: PullRequestArtifactsInput,
    success: PullRequestArtifacts,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsReviewGuideRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsReviewGuide, {
    payload: PullRequestRef,
    success: PullRequestReviewGuideResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsGenerateReviewGuideRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsGenerateReviewGuide, {
    payload: PullRequestRef,
    success: PullRequestReviewGuideResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsThreadCommentsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsThreadComments, {
    payload: PullRequestThreadCommentsInput,
    success: PullRequestThreadCommentsResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsDiffFileContentsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsDiffFileContents, {
    payload: PullRequestDiffFileContentsInput,
    success: PullRequestDiffFileContentsResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsFilesViewedRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsFilesViewed, {
    payload: PullRequestRef,
    success: PullRequestFilesViewedResult,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsChangeBreakdownRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsChangeBreakdown, {
    payload: PullRequestRef,
    success: PullRequestChangeBreakdown,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSetFilesViewedRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSetFilesViewed, {
    payload: PullRequestSetFilesViewedInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsRunActionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsRunAction, {
    payload: PullRequestActionInput,
    // Undefined unless asked for with replyWithSummary, or when the host's reply lacked it.
    success: Schema.UndefinedOr(PullRequestSummary),
    error: PullRequestRpcError,
  }))();

const WsPullRequestsUpdateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsUpdate, {
    payload: PullRequestUpdateInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsCommentRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsComment, {
    payload: PullRequestCommentInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsUpdateCommentRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsUpdateComment, {
    payload: PullRequestCommentUpdateInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSubmitReviewRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSubmitReview, {
    payload: PullRequestSubmitReviewInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsReplyToThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsReplyToThread, {
    payload: PullRequestThreadReplyInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSetThreadResolutionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSetThreadResolution, {
    payload: PullRequestThreadResolutionInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSetReactionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSetReaction, {
    payload: PullRequestReactionInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsInvalidateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsInvalidate, {
    payload: PullRequestInvalidateInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsReportStateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsReportState, {
    payload: PullRequestReportStateInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSubscribeRefreshesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSubscribeRefreshes, {
    payload: PullRequestSubscribeRefreshesInput,
    success: PullRequestRefreshSignal,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

// Separate from the refreshes above so linked-thread changes don't refetch forge-backed reads.
const WsPullRequestsSubscribeLinkedThreadRefreshesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes, {
    payload: Schema.Struct({}),
    success: NonNegativeInt,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

// Fetch reviewer candidates only when the menu opens to avoid unused host requests.
const WsPullRequestsReviewerCandidatesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsReviewerCandidates, {
    payload: PullRequestReviewerCandidatesInput,
    success: PullRequestReviewerCandidateList,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsRequestReviewersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsRequestReviewers, {
    payload: PullRequestReviewerRequestInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsLabelCandidatesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsLabelCandidates, {
    payload: PullRequestRef,
    success: PullRequestLabelCandidateList,
    error: PullRequestRpcError,
  }))();

const WsPullRequestsSetLabelsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.pullRequestsSetLabels, {
    payload: PullRequestLabelChangeInput,
    success: Schema.Void,
    error: PullRequestRpcError,
  }))();

const IssueRpcError = /* @__PURE__ */ Schema.Union([
  IssueUnavailableError,
  IssueOperationError,
  EnvironmentAuthorizationError,
]);

const WsIssuesListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesList, {
    payload: IssueListInput,
    success: IssueListResult,
    error: IssueRpcError,
  }))();

const WsIssuesSummariesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesSummaries, {
    payload: IssueSummariesInput,
    success: Schema.Array(IssueSummary),
    error: IssueRpcError,
  }))();

const WsIssuesDetailRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesDetail, {
    payload: IssueDetailInput,
    success: IssueDetail,
    error: IssueRpcError,
  }))();

/** Older comments, one page at a time, past the cursor the detail handed over. */
const WsIssuesLinkedThreadsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesLinkedThreads, {
    payload: ThreadIssueKey,
    success: IssueLinkedThreadsResult,
    error: IssueRpcError,
  }))();

const WsIssuesCommentsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesComments, {
    payload: IssueCommentsPageInput,
    success: IssueCommentsPage,
    error: IssueRpcError,
  }))();

const WsIssuesTemplatesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesTemplates, {
    payload: IssueScopeRef,
    success: IssueTemplateList,
    error: IssueRpcError,
  }))();

/** Read when a label or assignee picker opens, not with every issue. */
const WsIssuesCandidatesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesCandidates, {
    payload: IssueCandidatesInput,
    success: IssueCandidates,
    error: IssueRpcError,
  }))();

const WsIssuesCreateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesCreate, {
    payload: IssueCreateInput,
    success: IssueCreateResult,
    error: IssueRpcError,
  }))();

const WsIssuesCommentRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesComment, {
    payload: IssueCommentInput,
    success: Schema.Void,
    error: IssueRpcError,
  }))();

const WsIssuesUpdateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesUpdate, {
    payload: IssueUpdateInput,
    success: Schema.Void,
    error: IssueRpcError,
  }))();

const WsIssuesSetStateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesSetState, {
    payload: IssueSetStateInput,
    success: Schema.Void,
    error: IssueRpcError,
  }))();

const WsIssuesReactRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issuesReact, {
    payload: IssueReactionInput,
    success: Schema.Void,
    error: IssueRpcError,
  }))();

const IssueTrackerRpcError = /* @__PURE__ */ Schema.Union([
  IssueTrackerConnectionError,
  EnvironmentAuthorizationError,
]);

/** Every standalone tracker this server ships, each with its connection probed afresh. */
const WsIssueTrackersListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issueTrackersList, {
    payload: Schema.Struct({}),
    success: IssueTrackerConnectionList,
    error: IssueTrackerRpcError,
  }))();

/**
 * Verifies the credential against the tracker before storing it; the result is the new status.
 * A null token disconnects, which also unbinds every project that pointed at the tracker.
 */
const WsIssueTrackersConnectRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issueTrackersConnect, {
    payload: IssueTrackerConnectInput,
    success: IssueTrackerConnection,
    error: IssueTrackerRpcError,
  }))();

const WsIssueTrackersBindProjectRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.issueTrackersBindProject, {
    payload: IssueTrackerBindProjectInput,
    success: Schema.Void,
    error: IssueTrackerRpcError,
  }))();

const WsSourceControlLookupRepositoryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlLookupRepository, {
    payload: SourceControlRepositoryLookupInput,
    success: SourceControlRepositoryInfo,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  }))();

const WsSourceControlCloneRepositoryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlCloneRepository, {
    payload: SourceControlCloneRepositoryInput,
    success: SourceControlCloneRepositoryResult,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  }))();

// Starts a device-flow sign-in the server finishes on its own, so a client can leave meanwhile.
const WsSourceControlSignInStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlSignInStart, {
    payload: SourceControlSignInInput,
    success: SourceControlSignInPrompt,
    error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
  }))();

// Resolves when the sign-in `signInStart` began ends, however long the user takes.
const WsSourceControlSignInWaitRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlSignInWait, {
    payload: SourceControlSignInInput,
    success: SourceControlSignInResult,
    error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
  }))();

// Ends the sign-in `signInStart` began, so approving the code afterwards signs nothing in.
const WsSourceControlSignInCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlSignInCancel, {
    payload: SourceControlSignInInput,
    success: Schema.Void,
    error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
  }))();

const WsSourceControlAppAccessRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlAppAccess, {
    payload: SourceControlAppAccessInput,
    success: SourceControlAppAccess,
    error: EnvironmentAuthorizationError,
  }))();

// False when the server's forge account has not starred the repository or the forge cannot say.
const WsSourceControlStarredRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlStarred, {
    payload: SourceControlStarredInput,
    success: Schema.Boolean,
    error: EnvironmentAuthorizationError,
  }))();

// Stars the repository as the server's forge account. False when the forge refused or cannot star.
const WsSourceControlStarRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlStar, {
    payload: SourceControlStarredInput,
    success: Schema.Boolean,
    error: EnvironmentAuthorizationError,
  }))();

// Returns when the project exists and cloning starts; progress uses the subscription.
const WsProjectCloneStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectCloneStart, {
    payload: ProjectCloneStartInput,
    success: ProjectCloneStartResult,
    error: Schema.Union([
      SourceControlRepositoryError,
      OrchestrationDispatchCommandError,
      EnvironmentAuthorizationError,
    ]),
  }))();

const WsProjectCloneCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectCloneCancel, {
    payload: ProjectCloneActionInput,
    success: ProjectCloneActionResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsProjectCloneRetryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectCloneRetry, {
    payload: ProjectCloneActionInput,
    success: ProjectCloneActionResult,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeProjectClonesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeProjectClones, {
    payload: ProjectCloneSubscribeInput,
    success: ProjectCloneListEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsSourceControlPublishRepositoryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlPublishRepository, {
    payload: SourceControlPublishRepositoryInput,
    success: SourceControlPublishRepositoryResult,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  }))();

const WsSourceControlPublishHostRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.sourceControlPublishHost, {
    payload: SourceControlPublishHostInput,
    success: SourceControlPublishHostResult,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsSearchEntriesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsSearchEntries, {
    payload: ProjectSearchEntriesInput,
    success: ProjectSearchEntriesResult,
    error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsSearchContentsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsSearchContents, {
    payload: ProjectSearchContentsInput,
    success: ProjectSearchContentsResult,
    error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsListEntriesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsListEntries, {
    payload: ProjectListEntriesInput,
    success: ProjectListEntriesResult,
    error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsListIgnoredFilesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsListIgnoredFiles, {
    payload: ProjectListIgnoredFilesInput,
    success: ProjectListIgnoredFilesResult,
    error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsReadFileRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsReadFile, {
    payload: ProjectReadFileInput,
    success: ProjectReadFileResult,
    error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsWriteFileRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsWriteFile, {
    payload: ProjectWriteFileInput,
    success: ProjectWriteFileResult,
    error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsMutateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsMutate, {
    payload: ProjectMutation,
    success: Project,
    error: Schema.Union([ProjectMutationError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsEnsureScratchRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsEnsureScratch, {
    payload: Schema.Struct({}),
    success: ProjectEnsureScratchResult,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsCreateNewRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsCreateNew, {
    payload: ProjectCreateNewInput,
    success: ProjectCreateNewResult,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  }))();

const WsProjectsCreateFromThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.projectsCreateFromThread, {
    payload: ProjectCreateFromThreadInput,
    success: ProjectCreateFromThreadResult,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  }))();

export const ThreadWorkspaceDestination = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
    Schema.Struct({ type: Schema.Literal("scratch") }),
    Schema.Struct({ type: Schema.Literal("directory"), path: TrimmedNonEmptyString }),
    Schema.Struct({ type: Schema.Literal("project-directory"), path: TrimmedNonEmptyString }),
  ]))();
export type ThreadWorkspaceDestination = typeof ThreadWorkspaceDestination.Type;

const WsThreadsMoveWorkspaceRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.threadsMoveWorkspace, {
    payload: Schema.Struct({
      threadId: ThreadId,
      target: ThreadWorkspaceDestination,
    }),
    success: Schema.Struct({ projectId: ProjectId, cwd: TrimmedNonEmptyString }),
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  }))();

const WsShellOpenInEditorRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.shellOpenInEditor, {
    payload: LaunchEditorInput,
    error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
  }))();

const WsFilesystemGetMetadataRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.filesystemGetMetadata, {
    payload: FilesystemGetMetadataInput,
    success: FilesystemGetMetadataResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsFilesystemBrowseRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.filesystemBrowse, {
    payload: FilesystemBrowseInput,
    success: FilesystemBrowseResult,
    error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
  }))();

const WsWorkspaceListFoldersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workspaceListFolders, {
    payload: WorkspaceListFoldersInput,
    success: WorkspaceListFoldersResult,
    error: Schema.Union([WorkspaceFoldersError, EnvironmentAuthorizationError]),
  }))();

const WsWorkspaceScanFoldersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workspaceScanFolders, {
    payload: WorkspaceScanFoldersInput,
    success: WorkspaceScanFoldersResult,
    error: Schema.Union([WorkspaceFoldersError, EnvironmentAuthorizationError]),
  }))();

const WsWorkspaceTaskFolderRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workspaceTaskFolder, {
    payload: WorkspaceTaskFolderInput,
    success: WorkspaceTaskFolderResult,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  }))();

const WsWorkspaceAddTaskFolderRepositoryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workspaceAddTaskFolderRepository, {
    payload: WorkspaceAddTaskFolderRepositoryInput,
    success: TaskFolder,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  }))();

const WsWorkspaceLayoutCommandsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workspaceLayoutCommands, {
    payload: WorkspaceLayoutCommandsInput,
    success: WorkspaceLayoutCommandsResult,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  }))();

const WsWorkspaceApproveLayoutCommandsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workspaceApproveLayoutCommands, {
    payload: WorkspaceApproveLayoutCommandsInput,
    success: WorkspaceLayoutCommandsResult,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  }))();

const WsAgentSessionsScanRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.agentSessionsScan, {
    payload: AgentSessionScanInput,
    success: AgentSessionScanResult,
    error: Schema.Union([AgentSessionScanError, EnvironmentAuthorizationError]),
  }))();

const WsAgentSessionsImportRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.agentSessionsImport, {
    payload: AgentSessionImportInput,
    success: AgentSessionImportResult,
    error: Schema.Union([
      AgentSessionImportProjectChangedError,
      AgentSessionImportProjectNotFoundError,
      AgentSessionScanError,
      EnvironmentAuthorizationError,
    ]),
  }))();

const WsAssetsCreateUrlRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.assetsCreateUrl, {
    payload: AssetCreateUrlInput,
    success: AssetCreateUrlResult,
    error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
  }))();

const WsAssetsPersistChatAttachmentsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.assetsPersistChatAttachments, {
    payload: PersistChatAttachmentsInput,
    success: PersistChatAttachmentsResult,
    error: Schema.Union([PersistChatAttachmentsError, EnvironmentAuthorizationError]),
  }))();

const WsAttachmentsCreateUploadUrlRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.attachmentsCreateUploadUrl, {
    payload: AttachmentCreateUploadUrlInput,
    success: AttachmentCreateUploadUrlResult,
    error: Schema.Union([AttachmentUploadSigningKeyError, EnvironmentAuthorizationError]),
  }))();

const WsAttachmentsDeleteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.attachmentsDelete, {
    payload: AttachmentDeleteInput,
    error: EnvironmentAuthorizationError,
  }))();

const WsMcpAppsCallToolRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpAppsCallTool, {
    payload: McpAppCallToolInput,
    success: McpAppCallToolResult,
    error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
  }))();

const WsMcpAppsToolInfoRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpAppsToolInfo, {
    payload: McpAppToolInfoInput,
    success: McpAppToolInfo,
    error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
  }))();

const WsMcpAppsUpdateModelContextRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpAppsUpdateModelContext, {
    payload: McpAppUpdateModelContextInput,
    error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
  }))();

const WsMcpAppsReadResourceRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpAppsReadResource, {
    payload: McpAppReadResourceInput,
    success: McpAppReadResourceResult,
    error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
  }))();

const WsProviderUploadFeedbackRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerUploadFeedback, {
    payload: ProviderUploadFeedbackInput,
    success: ProviderUploadFeedbackResult,
    error: Schema.Union([ProviderUploadFeedbackError, EnvironmentAuthorizationError]),
  }))();

const WsProviderMcpSignInStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerMcpSignInStart, {
    payload: ProviderMcpSignInStartInput,
    success: ProviderMcpSignInStartResult,
    error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
  }))();

const WsProviderMcpSignInCompleteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.providerMcpSignInComplete, {
    payload: ProviderMcpSignInCompleteInput,
    success: ProviderMcpSignInCompleteResult,
    error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
  }))();

const WsMcpGatewayServersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpGatewayServers, {
    payload: McpGatewayServersInput,
    success: McpGatewayServers,
    error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
  }))();

const WsMcpServerIconsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpServerIcons, {
    payload: Schema.Struct({}),
    success: McpServerIcons,
    error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
  }))();

const WsMcpGatewaySignInStartRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpGatewaySignInStart, {
    payload: McpGatewayServerInput,
    success: McpGatewaySignInStartResult,
    error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
  }))();

const WsMcpGatewaySignInCompleteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpGatewaySignInComplete, {
    payload: McpGatewaySignInCompleteInput,
    success: ProviderMcpSignInCompleteResult,
    error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
  }))();

const WsMcpGatewaySignOutRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.mcpGatewaySignOut, {
    payload: McpGatewaySignOutInput,
    success: Schema.Void,
    error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeVcsBranchRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeVcsBranch, {
    payload: VcsStatusInput,
    success: VcsBranchStatus,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsVcsRefreshBranchRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsRefreshBranch, {
    payload: VcsStatusInput,
    success: Schema.Void,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeVcsStatusRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeVcsStatus, {
    payload: VcsStatusSubscriptionInput,
    success: VcsStatusStreamEvent,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsVcsPullRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsPull, {
    payload: VcsPullInput,
    success: VcsPullResult,
    error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
  }))();

const WsVcsRefreshStatusRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsRefreshStatus, {
    payload: Schema.Struct({
      ...VcsStatusInput.fields,
      localOnly: Schema.optional(Schema.Boolean),
      /** Omit the full status body when updates already arrive over `subscribeVcsStatus`. */
      omitResult: Schema.optional(Schema.Boolean),
    }),
    success: VcsRefreshStatusResponse,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeWorktreeSetupRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeWorktreeSetup, {
    payload: WorktreeSetupSubscribeInput,
    success: WorktreeSetupStreamEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsWorktreeSetupCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.worktreeSetupCancel, {
    payload: WorktreeSetupCancelInput,
    success: WorktreeSetupCancelResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsGitRunStackedActionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.gitRunStackedAction, {
    payload: GitRunStackedActionInput,
    success: GitActionProgressEvent,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsGitResolvePullRequestRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.gitResolvePullRequest, {
    payload: GitPullRequestRefInput,
    success: GitResolvePullRequestResult,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  }))();

const WsGitPreparePullRequestThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.gitPreparePullRequestThread, {
    payload: GitPreparePullRequestThreadInput,
    success: GitPreparePullRequestThreadResult,
    error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  }))();

const WsVcsListRefsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsListRefs, {
    payload: VcsListRefsInput,
    success: VcsListRefsResult,
    error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
  }))();

const WsVcsCreateWorktreeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsCreateWorktree, {
    // Worktrees use the managed folder; required null path preserves compatibility with older servers.
    payload: Schema.Struct({ ...VcsCreateWorktreeInput.fields, path: Schema.Null }),
    success: VcsCreateWorktreeResult,
    error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
  }))();

const WsVcsRemoveWorktreeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsRemoveWorktree, {
    payload: VcsRemoveWorktreeInput,
    error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
  }))();

const WsVcsCreateRefRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsCreateRef, {
    payload: VcsCreateRefInput,
    success: VcsCreateRefResult,
    error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
  }))();

const WsVcsSwitchRefRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsSwitchRef, {
    payload: VcsSwitchRefInput,
    success: VcsSwitchRefResult,
    error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
  }))();

const WsVcsInitRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.vcsInit, {
    payload: VcsInitInput,
    error: Schema.Union([VcsError, EnvironmentAuthorizationError]),
  }))();

const WsReviewGetBranchCommitsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.reviewGetBranchCommits, {
    payload: ReviewBranchCommitsInput,
    success: ReviewBranchCommitsResult,
    error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
  }))();

const WsReviewGetDiffPreviewRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.reviewGetDiffPreview, {
    payload: ReviewDiffPreviewInput,
    success: ReviewDiffPreviewResult,
    error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
  }))();

const WsReviewGetDiffFileContentsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.reviewGetDiffFileContents, {
    payload: ReviewDiffFileContentsInput,
    success: ReviewDiffFileContentsResult,
    error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
  }))();

const WsTerminalOpenRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalOpen, {
    payload: TerminalOpenInput,
    success: TerminalSessionSnapshot,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  }))();

const WsTerminalAttachRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalAttach, {
    payload: TerminalAttachInput,
    success: TerminalAttachStreamEvent,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsTerminalObserveRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalObserve, {
    payload: TerminalObserveInput,
    success: TerminalAttachStreamEvent,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsTerminalWriteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalWrite, {
    payload: TerminalWriteInput,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  }))();

const WsTerminalResizeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalResize, {
    payload: TerminalResizeInput,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  }))();

const WsTerminalClearRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalClear, {
    payload: TerminalClearInput,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  }))();

const WsTerminalCloseRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.terminalClose, {
    payload: TerminalCloseInput,
    error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  }))();

const WsPreviewOpenRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewOpen, {
    payload: PreviewOpenInput,
    success: PreviewSessionSnapshot,
    error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
  }))();

const WsPreviewResizeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewResize, {
    payload: PreviewResizeInput,
    success: PreviewSessionSnapshot,
    error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
  }))();

const WsPreviewAdjustRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewAdjust, {
    payload: PreviewAdjustInput,
    success: PreviewSessionSnapshot,
    error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
  }))();

const WsPreviewCloseRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewClose, {
    payload: PreviewCloseInput,
    error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
  }))();

const WsPreviewListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewList, {
    payload: PreviewListInput,
    success: PreviewListResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsPreviewClearProfileRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewClearProfile, {
    payload: PreviewClearProfileInput,
    error: Schema.Union([PreviewClearProfileError, EnvironmentAuthorizationError]),
  }))();

const WsPreviewReportProfilesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewReportProfiles, {
    payload: PreviewReportProfilesInput,
    error: EnvironmentAuthorizationError,
  }))();

const WsPreviewReportStatusRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewReportStatus, {
    payload: PreviewReportStatusInput,
    error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribePreviewEventsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribePreviewEvents, {
    payload: Schema.Struct({}),
    success: PreviewEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsSubscribeHtmlPreviewThemeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeHtmlPreviewTheme, {
    payload: Schema.Struct({ threadId: ThreadId, theme: HtmlPreviewTheme }),
    success: Schema.Literal(true),
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsPreviewStopLocalServerRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.previewStopLocalServer, {
    payload: PreviewStopLocalServerInput,
    error: Schema.Union([PreviewStopLocalServerError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeDiscoveredLocalServersRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeDiscoveredLocalServers, {
    payload: Schema.Struct({
      configuredUrls: Schema.optional(ConfiguredLocalServerUrls),
    }),
    success: DiscoveredLocalServerList,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsDeviceTestHostRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceTestHost, {
    payload: SshDeviceHostConfig,
    success: DeviceHostSummary,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceEasAccountRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceEasAccount, {
    payload: DeviceEasAccountInput,
    success: DeviceEasAccount,
    error: Schema.Union([DeviceEasAccountError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceSimlockIdentityRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceSimlockIdentity, {
    payload: DeviceSimlockIdentityInput,
    success: DeviceSimlockIdentity,
    error: Schema.Union([DeviceSimlockIdentityError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceListRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceList, {
    payload: DeviceListInput,
    success: DeviceServiceState,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceConfigureRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceConfigure, {
    payload: DeviceConfigureInput,
    success: DeviceServiceState,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceOpenRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceOpen, {
    payload: DeviceOpenInput,
    success: DeviceSession,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceCloseRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceClose, {
    payload: DeviceCloseInput,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceShutdownRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceShutdown, {
    payload: DeviceShutdownInput,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceDetailRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceDetail, {
    payload: DeviceDetailInput,
    success: DeviceDetail,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsDeviceActionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.deviceAction, {
    payload: DeviceActionInput,
    success: DeviceDetail,
    error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeDeviceStateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeDeviceState, {
    payload: Schema.Struct({}),
    success: DeviceServiceState,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsOrchestrationV2DispatchCommandRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
    payload: OrchestrationV2RpcSchemas.dispatchCommand.input,
    success: OrchestrationV2RpcSchemas.dispatchCommand.output,
    error: Schema.Union([OrchestrationV2DispatchCommandError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetTurnDiffRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnDiff, {
    payload: OrchestrationV2RpcSchemas.getTurnDiff.input,
    success: OrchestrationV2RpcSchemas.getTurnDiff.output,
    error: Schema.Union([OrchestrationGetTurnDiffError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetFullThreadDiffRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff, {
    payload: OrchestrationV2RpcSchemas.getFullThreadDiff.input,
    success: OrchestrationV2RpcSchemas.getFullThreadDiff.output,
    error: Schema.Union([OrchestrationGetFullThreadDiffError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2SearchThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThread, {
    payload: OrchestrationV2SearchThreadInput,
    success: OrchestrationV2SearchThreadResult,
    error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2SearchThreadStreamRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreadStream, {
    payload: OrchestrationV2SearchThreadInput,
    success: OrchestrationV2SearchThreadResult,
    error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsOrchestrationV2SearchThreadsRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreads, {
    payload: OrchestrationV2SearchThreadsInput,
    success: OrchestrationV2SearchThreadsResult,
    error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetArchivedShellSnapshotRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {
    payload: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetThreadFamilyRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
    payload: OrchestrationV2RpcSchemas.getThreadFamily.input,
    success: OrchestrationV2RpcSchemas.getThreadFamily.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetThreadTitlesRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, {
    payload: OrchestrationV2RpcSchemas.getThreadTitles.input,
    success: OrchestrationV2RpcSchemas.getThreadTitles.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetThreadLinkMetadataRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, {
    payload: OrchestrationV2RpcSchemas.getThreadLinkMetadata.input,
    success: OrchestrationV2RpcSchemas.getThreadLinkMetadata.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetWorktreeThreadIdsRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds, {
    payload: OrchestrationV2RpcSchemas.getWorktreeThreadIds.input,
    success: OrchestrationV2RpcSchemas.getWorktreeThreadIds.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetOlderSettledThreadsRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, {
    payload: OrchestrationV2RpcSchemas.getOlderSettledThreads.input,
    success: OrchestrationV2RpcSchemas.getOlderSettledThreads.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetThreadProjectionRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
    payload: OrchestrationV2RpcSchemas.getThreadProjection.input,
    success: OrchestrationV2RpcSchemas.getThreadProjection.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2StopWorkflowRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.stopWorkflow, {
    payload: OrchestrationV2RpcSchemas.stopWorkflow.input,
    success: OrchestrationV2RpcSchemas.stopWorkflow.output,
    error: Schema.Union([OrchestrationV2StopWorkflowError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2ForceStopThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.forceStopThread, {
    payload: OrchestrationV2RpcSchemas.forceStopThread.input,
    success: OrchestrationV2RpcSchemas.forceStopThread.output,
    error: Schema.Union([OrchestrationV2ForceStopThreadError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetWorkflowScriptRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getWorkflowScript, {
    payload: OrchestrationV2RpcSchemas.getWorkflowScript.input,
    success: OrchestrationV2RpcSchemas.getWorkflowScript.output,
    error: Schema.Union([OrchestrationGetWorkflowScriptError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetNativeChildWorkRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getNativeChildWork, {
    payload: OrchestrationV2RpcSchemas.getNativeChildWork.input,
    success: OrchestrationV2RpcSchemas.getNativeChildWork.output,
    error: Schema.Union([OrchestrationV2GetNativeChildWorkError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2GetTurnItemRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
    payload: OrchestrationV2RpcSchemas.getTurnItem.input,
    success: OrchestrationV2RpcSchemas.getTurnItem.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  }))();

const WsOrchestrationV2LaunchThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.launchThread, {
    payload: OrchestrationV2RpcSchemas.launchThread.input,
    success: OrchestrationV2RpcSchemas.launchThread.output,
    error: Schema.Union([OrchestrationV2ThreadLaunchError, EnvironmentAuthorizationError]),
  }))();

export const WsOrchestrationV2SubscribeShellRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
    payload: OrchestrationV2RpcSchemas.subscribeShell.input,
    success: OrchestrationV2RpcSchemas.subscribeShell.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsOrchestrationV2SubscribeThreadRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    payload: OrchestrationV2RpcSchemas.subscribeThread.input,
    success: OrchestrationV2RpcSchemas.subscribeThread.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsOrchestrationV2SubscribeCommandOutputRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput, {
    payload: OrchestrationV2RpcSchemas.subscribeCommandOutput.input,
    success: OrchestrationV2RpcSchemas.subscribeCommandOutput.output,
    error: Schema.Union([OrchestrationV2CommandOutputError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsOrchestrationV2SubscribePromptSuggestionRpc = /* @__PURE__ */ (() =>
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, {
    payload: OrchestrationV2RpcSchemas.subscribePromptSuggestion.input,
    success: OrchestrationV2RpcSchemas.subscribePromptSuggestion.output,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsSubscribeTerminalMetadataRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeTerminalMetadata, {
    payload: Schema.Struct({}),
    success: TerminalMetadataStreamEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

export const WsSubscribeServerConfigRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeServerConfig, {
    payload: Schema.Struct({
      /** Skip keybinding rules and updates for clients without a keybinding UI. */
      omitKeybindings: Schema.optional(Schema.Boolean),
      /** Send only keybinding rules that differ from defaults when `keybindingsDefaultsDigest` matches. */
      keybindingsOverridesOnly: Schema.optional(Schema.Boolean),
      /** Compiled digest of client default keybindings; mismatches fall back to full keybindings. */
      keybindingsDefaultsDigest: Schema.optional(TrimmedNonEmptyString),
      /** Strip default `ServerSettings` fields (`compactSnapshot` / `settingsPatched`) when `settingsDefaultsDigest` matches. */
      sparseSettings: Schema.optional(Schema.Boolean),
      /** Compiled digest of client default `ServerSettings`; mismatches fall back to full settings. */
      settingsDefaultsDigest: Schema.optional(TrimmedNonEmptyString),
      /** Opt-in protects older clients that reject unknown theme event types. */
      environmentThemes: Schema.optional(Schema.Boolean),
      usageLimitSources: Schema.optional(Schema.Boolean),
      hostPressure: Schema.optional(Schema.Boolean),
      /** Advertise client handling before the server offers /usage-limits, or older clients send it as a prompt. */
      usageLimitsCommand: Schema.optional(Schema.Boolean),
      /** Omit per-cwd provider snapshots; the client fetches its cwd through `server.refreshProviders`. */
      workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
      /** With on-demand snapshots, also omit machine slash commands and skills a cwd snapshot replaces. */
      providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
      /**
       * With on-demand catalogs, send a `catalogDigest` in place of the machine slash command names
       * and skills. The client keeps the lists it holds and loads new ones with a cwd snapshot.
       */
      providerCatalogDigests: Schema.optional(Schema.Boolean),
      /** Send provider changes as `providerStatusDeltas`; older clients reject the event type. */
      providerStatusDeltas: Schema.optional(Schema.Boolean),
      /**
       * Send model option descriptors that repeat once, in `modelCapabilityProfiles`, with the models
       * pointing at them by `optionProfileId`. A snapshot that uses it arrives as `compactSnapshot`.
       */
      modelCapabilityProfiles: Schema.optional(Schema.Boolean),
      /** Send late open/endpoint discovery as `discoveryUpdated`; older clients reject the event type. */
      discoveryDeltas: Schema.optional(Schema.Boolean),
      /** Send checkedAt-only provider and usage-limit polls as `checkStampsUpdated`; older clients reject the event type. */
      checkStampDeltas: Schema.optional(Schema.Boolean),
      /**
       * Digest from `serverConfigSnapshotDigest` of the `ServerConfig` this client already holds.
       * When it matches, the server replies with `snapshotUnchanged` instead of resending the
       * snapshot; older servers ignore it and send the full snapshot.
       */
      knownConfigDigest: Schema.optional(TrimmedNonEmptyString),
    }),
    success: ServerConfigStreamEvent,
    error: Schema.Union([
      KeybindingsConfigError,
      ServerSettingsError,
      EnvironmentAuthorizationError,
    ]),
    stream: true,
  }))();

const WsSubscribeServerLifecycleRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeServerLifecycle, {
    payload: Schema.Struct({}),
    success: ServerLifecycleStreamEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsWorkflowsSubscribeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsSubscribe, {
    payload: WorkflowRunsSubscribeInput,
    success: WorkflowRunsUpdate,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsWorkflowsCountsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsCounts, {
    payload: WorkflowRunsSubscribeInput,
    success: WorkflowCounts,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

const WsWorkflowsGetRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsGet, {
    payload: WorkflowRunGetInput,
    success: WorkflowRunDetail,
    error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
  }))();

const WsWorkflowsAboutRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsAbout, {
    payload: WorkflowRunsAboutInput,
    success: WorkflowRunsAbout,
    error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
  }))();

const WsWorkflowsAnswerRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsAnswer, {
    payload: WorkflowAnswerInput,
    error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
  }))();

const WsWorkflowsResumeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsResume, {
    payload: WorkflowRunResumeInput,
    error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
  }))();

const WsWorkflowsCancelRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsCancel, {
    payload: WorkflowRunCancelInput,
    error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
  }))();

const WsWorkflowsGetDefinitionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsGetDefinition, {
    payload: WorkflowDefinitionGetInput,
    success: WorkflowDefinitionFiles,
    error: EnvironmentAuthorizationError,
  }))();

const WsWorkflowsSaveDefinitionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsSaveDefinition, {
    payload: WorkflowDefinitionSaveInput,
    success: WorkflowDefinitionChangeResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsWorkflowsDeleteDefinitionRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.workflowsDeleteDefinition, {
    payload: WorkflowDefinitionDeleteInput,
    success: WorkflowDefinitionChangeResult,
    error: EnvironmentAuthorizationError,
  }))();

const WsScheduledTasksSubscribeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksSubscribe, {
    payload: ScheduledTaskListInput,
    success: ScheduledTaskListResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsScheduledTasksUpsertRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksUpsert, {
    payload: ScheduledTaskUpsertInput,
    success: ScheduledTaskMutationResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsScheduledTasksSetEnabledRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksSetEnabled, {
    payload: ScheduledTaskSetEnabledInput,
    success: ScheduledTaskMutationResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsScheduledTasksDeleteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksDelete, {
    payload: ScheduledTaskDeleteInput,
    success: ScheduledTaskDeleteResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsScheduledTasksRunNowRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksRunNow, {
    payload: ScheduledTaskRunNowInput,
    success: ScheduledTaskRunNowResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsScheduledTasksRotateWebhookTokenRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksRotateWebhookToken, {
    payload: ScheduledTaskRotateWebhookTokenInput,
    success: ScheduledTaskMutationResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsHomeWidgetsSubscribeRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.homeWidgetsSubscribe, {
    payload: HomeWidgetListInput,
    success: HomeWidgetListResult,
    error: Schema.Union([HomeWidgetError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsHomeWidgetsDeleteRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.homeWidgetsDelete, {
    payload: HomeWidgetDeleteInput,
    success: HomeWidgetDeleteResult,
    error: Schema.Union([HomeWidgetError, EnvironmentAuthorizationError]),
  }))();

const WsHomeWidgetsApplyEditsRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.homeWidgetsApplyEdits, {
    payload: HomeWidgetApplyEditsInput,
    success: HomeWidgetApplyEditsResult,
    error: Schema.Union([HomeWidgetError, EnvironmentAuthorizationError]),
  }))();

const WsGuestShareCreateRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.guestShareCreate, {
    payload: GuestShareCreateInput,
    success: GuestShareCreateResult,
    error: Schema.Union([GuestShareCreateError, EnvironmentAuthorizationError]),
  }))();

const WsSecretsAnswerRequestRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.secretsAnswerRequest, {
    payload: SecretRequestAnswerInput,
    error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
  }))();

const WsSecretsStorePastedRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.secretsStorePasted, {
    payload: SecretStorePastedInput,
    success: SecretStorePastedResult,
    error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
  }))();

const WsAgentFeedbackAnswerRequestRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.agentFeedbackAnswerRequest, {
    payload: AgentFeedbackAnswerInput,
    error: Schema.Union([AgentFeedbackRequestError, EnvironmentAuthorizationError]),
  }))();

const WsScheduledTasksListWebhookDeliveriesRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksListWebhookDeliveries, {
    payload: ScheduledTaskListWebhookDeliveriesInput,
    success: ScheduledTaskListWebhookDeliveriesResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsScheduledTasksGetWebhookDeliveryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.scheduledTasksGetWebhookDelivery, {
    payload: ScheduledTaskGetWebhookDeliveryInput,
    success: ScheduledTaskGetWebhookDeliveryResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  }))();

const WsSubscribeAuthAccessRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeAuthAccess, {
    payload: Schema.Struct({}),
    success: AuthAccessStreamEvent,
    error: Schema.Union([AuthAccessStreamError, EnvironmentAuthorizationError]),
    stream: true,
  }))();

const WsSubscribeResourceTelemetryRpc = /* @__PURE__ */ (() =>
  Rpc.make(WS_METHODS.subscribeResourceTelemetry, {
    payload: Schema.Struct({}),
    success: ResourceTelemetrySnapshot,
    error: EnvironmentAuthorizationError,
    stream: true,
  }))();

export class RpcScopeAuthorization
  extends /* @__PURE__ */ (() =>
    RpcMiddleware.Service<RpcScopeAuthorization>()("t3/contracts/RpcScopeAuthorization", {
      error: EnvironmentAuthorizationError,
    }))() {}

export const WsRpcGroup = /* @__PURE__ */ (() =>
  RpcGroup.make(
    WsIssuesListRpc,
    WsIssuesSummariesRpc,
    WsIssuesDetailRpc,
    WsIssuesCommentsRpc,
    WsIssuesTemplatesRpc,
    WsIssuesCandidatesRpc,
    WsIssuesLinkedThreadsRpc,
    WsIssuesCreateRpc,
    WsIssuesCommentRpc,
    WsIssuesUpdateRpc,
    WsIssuesSetStateRpc,
    WsIssuesReactRpc,
    WsIssueTrackersListRpc,
    WsIssueTrackersConnectRpc,
    WsIssueTrackersBindProjectRpc,
    WsGuestShareCreateRpc,
    WsServerProbeRpc,
    WsServerGetConfigRpc,
    WsServerRefreshProvidersRpc,
    WsToolsListRpc,
    WsToolsAgentMcpServersRpc,
    WsServerUpdateProviderRpc,
    WsProviderConsumeResetCreditRpc,
    WsProviderAuthStartRpc,
    WsProviderAuthCompleteRpc,
    WsChatGptReconnectProfileRpc,
    WsChatGptImportProfileRpc,
    WsChatGptHandoffSubscribeRpc,
    WsProviderAuthRespondRpc,
    WsProviderAuthCancelRpc,
    WsProviderAuthRemoveMethodRpc,
    WsProviderAuthLogoutRpc,
    WsProviderAuthSubscribeRpc,
    WsProviderInstallStartRpc,
    WsProviderInstallCancelRpc,
    WsProviderInstallSubscribeRpc,
    WsProviderInstallRemoveRpc,
    WsServerUpdateServerRpc,
    WsServerGetNpmReleaseRpc,
    WsServerUpdateServerWithProgressRpc,
    WsServerCommitDesktopUpdateRpc,
    WsServerUpsertKeybindingRpc,
    WsServerRemoveKeybindingRpc,
    WsServerRunStorageCleanupRpc,
    WsServerGetStorageCleanupReportRpc,
    WsServerGetDatabaseStorageRpc,
    WsServerGetSettingsRpc,
    WsServerReclaimDatabaseSpaceRpc,
    WsServerUpdateSettingsRpc,
    WsPeerLinksListRpc,
    WsPeerLinksNamesRpc,
    WsThreadHandoffOptionsRpc,
    WsThreadHandoffStartRpc,
    WsThreadHandoffCancelRpc,
    WsThreadHandoffAdoptRpc,
    WsPeerLinksLinkRpc,
    WsPeerLinksUnlinkRpc,
    WsPeerLinksAnswerRequestRpc,
    WsPeerLinksSubscribeThreadRpc,
    WsPeerLinksThreadHistoryPageRpc,
    WsPeerLinksThreadItemRpc,
    WsPeerLinksPairClientRpc,
    WsPeerLinksPairLinkRpc,
    WsServerDiscoverSourceControlRpc,
    WsServerCheckSecretSourceRpc,
    WsServerSearchAcpRegistryRpc,
    WsServerPrepareAcpRegistryAgentRpc,
    WsServerUninstallAcpRegistryManagedBinaryRpc,
    WsServerAcceptAcpRegistryUrlAuthRpc,
    WsServerListAcpRegistrySessionsRpc,
    WsServerImportAcpRegistrySessionRpc,
    WsServerDeleteAcpRegistrySessionRpc,
    WsServerListAcpRegistryProvidersRpc,
    WsServerGetProviderRuntimeModeLimitsRpc,
    WsServerSetAcpRegistryProviderRpc,
    WsServerDisableAcpRegistryProviderRpc,
    WsServerLogoutAcpRegistryRpc,
    WsServerGetTraceDiagnosticsRpc,
    WsServerGetProcessDiagnosticsRpc,
    WsServerGetHostResourcesRpc,
    WsServerGetProcessResourceHistoryRpc,
    WsServerGetResourceTelemetryHistoryRpc,
    WsServerRetryResourceTelemetryRpc,
    WsServerCheckOtlpEndpointRpc,
    WsServerSetTelemetryTierRpc,
    WsServerReportClientErrorRpc,
    WsServerListTextGeneratorModelsRpc,
    WsServerPrepareTriageRpc,
    WsServerGetUsageSummaryRpc,
    WsServerRefreshUsageRatesRpc,
    WsServerSignalProcessRpc,
    WsWorkflowsSubscribeRpc,
    WsWorkflowsCountsRpc,
    WsWorkflowsGetRpc,
    WsWorkflowsAboutRpc,
    WsWorkflowsAnswerRpc,
    WsWorkflowsResumeRpc,
    WsWorkflowsCancelRpc,
    WsWorkflowsGetDefinitionRpc,
    WsWorkflowsSaveDefinitionRpc,
    WsWorkflowsDeleteDefinitionRpc,
    WsScheduledTasksSubscribeRpc,
    WsHomeWidgetsSubscribeRpc,
    WsHomeWidgetsDeleteRpc,
    WsHomeWidgetsApplyEditsRpc,
    WsScheduledTasksUpsertRpc,
    WsScheduledTasksSetEnabledRpc,
    WsScheduledTasksDeleteRpc,
    WsScheduledTasksRunNowRpc,
    WsScheduledTasksRotateWebhookTokenRpc,
    WsSecretsAnswerRequestRpc,
    WsSecretsStorePastedRpc,
    WsAgentFeedbackAnswerRequestRpc,
    WsScheduledTasksListWebhookDeliveriesRpc,
    WsScheduledTasksGetWebhookDeliveryRpc,
    WsServerReportClientActivityRpc,
    WsCloudGetRelayClientStatusRpc,
    WsCloudInstallRelayClientRpc,
    WsPullRequestsListRpc,
    WsPullRequestsListStatsRpc,
    WsPullRequestsFilterOptionsRpc,
    WsPullRequestsSummaryRpc,
    WsPullRequestsRoutingRpc,
    WsPullRequestsRoutingIdentityRpc,
    WsPullRequestsStackRpc,
    WsPullRequestsLinkedThreadsRpc,
    WsPullRequestsDetailRpc,
    WsPullRequestsPreviewRpc,
    WsPullRequestsChecksRpc,
    WsPullRequestsActivityRpc,
    WsPullRequestsArtifactsRpc,
    WsPullRequestsReviewGuideRpc,
    WsPullRequestsGenerateReviewGuideRpc,
    WsPullRequestsThreadCommentsRpc,
    WsPullRequestsDiffFileContentsRpc,
    WsPullRequestsFilesViewedRpc,
    WsPullRequestsChangeBreakdownRpc,
    WsPullRequestsSetFilesViewedRpc,
    WsPullRequestsRunActionRpc,
    WsPullRequestsUpdateRpc,
    WsPullRequestsCommentRpc,
    WsPullRequestsUpdateCommentRpc,
    WsPullRequestsSubmitReviewRpc,
    WsPullRequestsReplyToThreadRpc,
    WsPullRequestsSetThreadResolutionRpc,
    WsPullRequestsSetReactionRpc,
    WsPullRequestsInvalidateRpc,
    WsPullRequestsReportStateRpc,
    WsPullRequestsSubscribeRefreshesRpc,
    WsPullRequestsSubscribeLinkedThreadRefreshesRpc,
    WsPullRequestsReviewerCandidatesRpc,
    WsPullRequestsRequestReviewersRpc,
    WsPullRequestsLabelCandidatesRpc,
    WsPullRequestsSetLabelsRpc,
    WsSourceControlLookupRepositoryRpc,
    WsSourceControlCloneRepositoryRpc,
    WsSourceControlPublishRepositoryRpc,
    WsSourceControlPublishHostRpc,
    WsSourceControlSignInStartRpc,
    WsSourceControlSignInWaitRpc,
    WsSourceControlSignInCancelRpc,
    WsSourceControlAppAccessRpc,
    WsSourceControlStarredRpc,
    WsSourceControlStarRpc,
    WsProjectCloneStartRpc,
    WsProjectCloneCancelRpc,
    WsProjectCloneRetryRpc,
    WsSubscribeProjectClonesRpc,
    WsProjectsListEntriesRpc,
    WsProjectsListIgnoredFilesRpc,
    WsProjectsReadFileRpc,
    WsProjectsSearchContentsRpc,
    WsProjectsSearchEntriesRpc,
    WsProjectsEnsureScratchRpc,
    WsProjectsCreateNewRpc,
    WsProjectsCreateFromThreadRpc,
    WsThreadsMoveWorkspaceRpc,
    WsProjectsWriteFileRpc,
    WsProjectsMutateRpc,
    WsShellOpenInEditorRpc,
    WsFilesystemBrowseRpc,
    WsWorkspaceListFoldersRpc,
    WsWorkspaceScanFoldersRpc,
    WsWorkspaceTaskFolderRpc,
    WsWorkspaceAddTaskFolderRepositoryRpc,
    WsWorkspaceLayoutCommandsRpc,
    WsWorkspaceApproveLayoutCommandsRpc,
    WsFilesystemGetMetadataRpc,
    WsAgentSessionsScanRpc,
    WsAgentSessionsImportRpc,
    WsAssetsCreateUrlRpc,
    WsAssetsPersistChatAttachmentsRpc,
    WsAttachmentsCreateUploadUrlRpc,
    WsAttachmentsDeleteRpc,
    WsMcpAppsCallToolRpc,
    WsMcpAppsToolInfoRpc,
    WsMcpAppsReadResourceRpc,
    WsMcpAppsUpdateModelContextRpc,
    WsProviderUploadFeedbackRpc,
    WsProviderMcpSignInStartRpc,
    WsProviderMcpSignInCompleteRpc,
    WsMcpGatewayServersRpc,
    WsMcpServerIconsRpc,
    WsMcpGatewaySignInStartRpc,
    WsMcpGatewaySignInCompleteRpc,
    WsMcpGatewaySignOutRpc,
    WsSubscribeVcsStatusRpc,
    WsSubscribeVcsBranchRpc,
    WsVcsRefreshBranchRpc,
    WsSubscribeWorktreeSetupRpc,
    WsWorktreeSetupCancelRpc,
    WsVcsPullRpc,
    WsVcsRefreshStatusRpc,
    WsGitRunStackedActionRpc,
    WsGitResolvePullRequestRpc,
    WsGitPreparePullRequestThreadRpc,
    WsVcsListRefsRpc,
    WsVcsCreateWorktreeRpc,
    WsVcsRemoveWorktreeRpc,
    WsVcsCreateRefRpc,
    WsVcsSwitchRefRpc,
    WsVcsInitRpc,
    WsReviewGetBranchCommitsRpc,
    WsReviewGetDiffPreviewRpc,
    WsReviewGetDiffFileContentsRpc,
    WsTerminalOpenRpc,
    WsTerminalAttachRpc,
    WsTerminalObserveRpc,
    WsTerminalWriteRpc,
    WsTerminalResizeRpc,
    WsTerminalClearRpc,
    WsTerminalCloseRpc,
    WsSubscribeTerminalMetadataRpc,
    WsPreviewOpenRpc,
    WsPreviewResizeRpc,
    WsPreviewAdjustRpc,
    WsPreviewCloseRpc,
    WsPreviewListRpc,
    WsPreviewClearProfileRpc,
    WsPreviewReportProfilesRpc,
    WsPreviewReportStatusRpc,
    WsSubscribePreviewEventsRpc,
    WsSubscribeHtmlPreviewThemeRpc,
    WsPreviewStopLocalServerRpc,
    WsSubscribeDiscoveredLocalServersRpc,
    WsDeviceConfigureRpc,
    WsDeviceListRpc,
    WsDeviceTestHostRpc,
    WsDeviceEasAccountRpc,
    WsDeviceSimlockIdentityRpc,
    WsDeviceOpenRpc,
    WsDeviceCloseRpc,
    WsDeviceShutdownRpc,
    WsDeviceDetailRpc,
    WsDeviceActionRpc,
    WsSubscribeDeviceStateRpc,
    WsSubscribeServerConfigRpc,
    WsSubscribeServerLifecycleRpc,
    WsSubscribeAuthAccessRpc,
    WsSubscribeResourceTelemetryRpc,
    WsOrchestrationV2DispatchCommandRpc,
    WsOrchestrationV2GetWorkflowScriptRpc,
    WsOrchestrationV2GetNativeChildWorkRpc,
    WsOrchestrationV2StopWorkflowRpc,
    WsOrchestrationV2ForceStopThreadRpc,
    WsOrchestrationV2GetTurnItemRpc,
    WsOrchestrationV2GetTurnDiffRpc,
    WsOrchestrationV2GetFullThreadDiffRpc,
    WsOrchestrationV2SearchThreadsRpc,
    WsOrchestrationV2SearchThreadRpc,
    WsOrchestrationV2SearchThreadStreamRpc,
    WsOrchestrationV2GetArchivedShellSnapshotRpc,
    WsOrchestrationV2GetThreadFamilyRpc,
    WsOrchestrationV2GetThreadTitlesRpc,
    WsOrchestrationV2GetThreadLinkMetadataRpc,
    WsOrchestrationV2GetWorktreeThreadIdsRpc,
    WsOrchestrationV2GetOlderSettledThreadsRpc,
    WsOrchestrationV2GetThreadProjectionRpc,
    WsOrchestrationV2LaunchThreadRpc,
    WsOrchestrationV2SubscribeShellRpc,
    WsOrchestrationV2SubscribeThreadRpc,
    WsOrchestrationV2SubscribeCommandOutputRpc,
    WsOrchestrationV2SubscribePromptSuggestionRpc,
  ).middleware(RpcScopeAuthorization))();
