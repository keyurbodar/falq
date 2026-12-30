//! Exhaustive 285-variant `RpcMethod` enum extracted verbatim from `web/packages/contracts/src/`.
//!
//! Because workspace lints enforce `clippy::wildcard_enum_match_arm = "deny"`,
//! forgetting to wire even a single RPC in `falq-api` is a hard compile error.

use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumCount, EnumIter, EnumString};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display, EnumString, EnumIter, EnumCount)]
pub enum RpcMethod {
    #[serde(rename = "orchestration.dispatchCommand")]
    #[strum(serialize = "orchestration.dispatchCommand")]
    OrchestrationDispatchCommand,
    #[serde(rename = "orchestration.getTurnDiff")]
    #[strum(serialize = "orchestration.getTurnDiff")]
    OrchestrationGetTurnDiff,
    #[serde(rename = "orchestration.getFullThreadDiff")]
    #[strum(serialize = "orchestration.getFullThreadDiff")]
    OrchestrationGetFullThreadDiff,
    #[serde(rename = "orchestration.searchThreads")]
    #[strum(serialize = "orchestration.searchThreads")]
    OrchestrationSearchThreads,
    #[serde(rename = "orchestration.searchThread")]
    #[strum(serialize = "orchestration.searchThread")]
    OrchestrationSearchThread,
    #[serde(rename = "orchestration.searchThreadStream")]
    #[strum(serialize = "orchestration.searchThreadStream")]
    OrchestrationSearchThreadStream,
    #[serde(rename = "orchestration.getArchivedShellSnapshot")]
    #[strum(serialize = "orchestration.getArchivedShellSnapshot")]
    OrchestrationGetArchivedShellSnapshot,
    #[serde(rename = "orchestration.getThreadFamily")]
    #[strum(serialize = "orchestration.getThreadFamily")]
    OrchestrationGetThreadFamily,
    #[serde(rename = "orchestration.getThreadTitles")]
    #[strum(serialize = "orchestration.getThreadTitles")]
    OrchestrationGetThreadTitles,
    #[serde(rename = "orchestration.getThreadLinkMetadata")]
    #[strum(serialize = "orchestration.getThreadLinkMetadata")]
    OrchestrationGetThreadLinkMetadata,
    #[serde(rename = "orchestration.getWorktreeThreadIds")]
    #[strum(serialize = "orchestration.getWorktreeThreadIds")]
    OrchestrationGetWorktreeThreadIds,
    #[serde(rename = "orchestration.getOlderSettledThreads")]
    #[strum(serialize = "orchestration.getOlderSettledThreads")]
    OrchestrationGetOlderSettledThreads,
    #[serde(rename = "orchestration.getThreadProjection")]
    #[strum(serialize = "orchestration.getThreadProjection")]
    OrchestrationGetThreadProjection,
    #[serde(rename = "orchestration.getWorkflowScript")]
    #[strum(serialize = "orchestration.getWorkflowScript")]
    OrchestrationGetWorkflowScript,
    #[serde(rename = "orchestration.getNativeChildWork")]
    #[strum(serialize = "orchestration.getNativeChildWork")]
    OrchestrationGetNativeChildWork,
    #[serde(rename = "orchestration.stopWorkflow")]
    #[strum(serialize = "orchestration.stopWorkflow")]
    OrchestrationStopWorkflow,
    #[serde(rename = "orchestration.forceStopThread")]
    #[strum(serialize = "orchestration.forceStopThread")]
    OrchestrationForceStopThread,
    #[serde(rename = "orchestration.getTurnItem")]
    #[strum(serialize = "orchestration.getTurnItem")]
    OrchestrationGetTurnItem,
    #[serde(rename = "orchestration.launchThread")]
    #[strum(serialize = "orchestration.launchThread")]
    OrchestrationLaunchThread,
    #[serde(rename = "orchestration.subscribeShell")]
    #[strum(serialize = "orchestration.subscribeShell")]
    OrchestrationSubscribeShell,
    #[serde(rename = "orchestration.subscribeThread")]
    #[strum(serialize = "orchestration.subscribeThread")]
    OrchestrationSubscribeThread,
    #[serde(rename = "orchestration.subscribeCommandOutput")]
    #[strum(serialize = "orchestration.subscribeCommandOutput")]
    OrchestrationSubscribeCommandOutput,
    #[serde(rename = "orchestration.subscribePromptSuggestion")]
    #[strum(serialize = "orchestration.subscribePromptSuggestion")]
    OrchestrationSubscribePromptSuggestion,
    #[serde(rename = "projects.listEntries")]
    #[strum(serialize = "projects.listEntries")]
    ProjectsListEntries,
    #[serde(rename = "projects.listIgnoredFiles")]
    #[strum(serialize = "projects.listIgnoredFiles")]
    ProjectsListIgnoredFiles,
    #[serde(rename = "projects.readFile")]
    #[strum(serialize = "projects.readFile")]
    ProjectsReadFile,
    #[serde(rename = "projects.searchContents")]
    #[strum(serialize = "projects.searchContents")]
    ProjectsSearchContents,
    #[serde(rename = "projects.searchEntries")]
    #[strum(serialize = "projects.searchEntries")]
    ProjectsSearchEntries,
    #[serde(rename = "projects.writeFile")]
    #[strum(serialize = "projects.writeFile")]
    ProjectsWriteFile,
    #[serde(rename = "projects.mutate")]
    #[strum(serialize = "projects.mutate")]
    ProjectsMutate,
    #[serde(rename = "projects.ensureScratch")]
    #[strum(serialize = "projects.ensureScratch")]
    ProjectsEnsureScratch,
    #[serde(rename = "projects.createNew")]
    #[strum(serialize = "projects.createNew")]
    ProjectsCreateNew,
    #[serde(rename = "projects.createFromThread")]
    #[strum(serialize = "projects.createFromThread")]
    ProjectsCreateFromThread,
    #[serde(rename = "threads.moveWorkspace")]
    #[strum(serialize = "threads.moveWorkspace")]
    ThreadsMoveWorkspace,
    #[serde(rename = "shell.openInEditor")]
    #[strum(serialize = "shell.openInEditor")]
    ShellOpenInEditor,
    #[serde(rename = "filesystem.browse")]
    #[strum(serialize = "filesystem.browse")]
    FilesystemBrowse,
    #[serde(rename = "workspace.listFolders")]
    #[strum(serialize = "workspace.listFolders")]
    WorkspaceListFolders,
    #[serde(rename = "workspace.scanFolders")]
    #[strum(serialize = "workspace.scanFolders")]
    WorkspaceScanFolders,
    #[serde(rename = "workspace.taskFolder")]
    #[strum(serialize = "workspace.taskFolder")]
    WorkspaceTaskFolder,
    #[serde(rename = "workspace.addTaskFolderRepository")]
    #[strum(serialize = "workspace.addTaskFolderRepository")]
    WorkspaceAddTaskFolderRepository,
    #[serde(rename = "workspace.layoutCommands")]
    #[strum(serialize = "workspace.layoutCommands")]
    WorkspaceLayoutCommands,
    #[serde(rename = "workspace.approveLayoutCommands")]
    #[strum(serialize = "workspace.approveLayoutCommands")]
    WorkspaceApproveLayoutCommands,
    #[serde(rename = "filesystem.getMetadata")]
    #[strum(serialize = "filesystem.getMetadata")]
    FilesystemGetMetadata,
    #[serde(rename = "agentSessions.scan")]
    #[strum(serialize = "agentSessions.scan")]
    AgentSessionsScan,
    #[serde(rename = "agentSessions.import")]
    #[strum(serialize = "agentSessions.import")]
    AgentSessionsImport,
    #[serde(rename = "assets.createUrl")]
    #[strum(serialize = "assets.createUrl")]
    AssetsCreateUrl,
    #[serde(rename = "assets.persistChatAttachments")]
    #[strum(serialize = "assets.persistChatAttachments")]
    AssetsPersistChatAttachments,
    #[serde(rename = "attachments.createUploadUrl")]
    #[strum(serialize = "attachments.createUploadUrl")]
    AttachmentsCreateUploadUrl,
    #[serde(rename = "attachments.delete")]
    #[strum(serialize = "attachments.delete")]
    AttachmentsDelete,
    #[serde(rename = "mcpApps.callTool")]
    #[strum(serialize = "mcpApps.callTool")]
    McpAppsCallTool,
    #[serde(rename = "mcpApps.toolInfo")]
    #[strum(serialize = "mcpApps.toolInfo")]
    McpAppsToolInfo,
    #[serde(rename = "mcpApps.readResource")]
    #[strum(serialize = "mcpApps.readResource")]
    McpAppsReadResource,
    #[serde(rename = "mcpApps.updateModelContext")]
    #[strum(serialize = "mcpApps.updateModelContext")]
    McpAppsUpdateModelContext,
    #[serde(rename = "provider.uploadFeedback")]
    #[strum(serialize = "provider.uploadFeedback")]
    ProviderUploadFeedback,
    #[serde(rename = "provider.mcpSignIn.start")]
    #[strum(serialize = "provider.mcpSignIn.start")]
    ProviderMcpSignInStart,
    #[serde(rename = "mcpGateway.servers")]
    #[strum(serialize = "mcpGateway.servers")]
    McpGatewayServers,
    #[serde(rename = "mcpGateway.serverIcons")]
    #[strum(serialize = "mcpGateway.serverIcons")]
    McpGatewayServerIcons,
    #[serde(rename = "mcpGateway.signIn.start")]
    #[strum(serialize = "mcpGateway.signIn.start")]
    McpGatewaySignInStart,
    #[serde(rename = "mcpGateway.signIn.complete")]
    #[strum(serialize = "mcpGateway.signIn.complete")]
    McpGatewaySignInComplete,
    #[serde(rename = "mcpGateway.signOut")]
    #[strum(serialize = "mcpGateway.signOut")]
    McpGatewaySignOut,
    #[serde(rename = "provider.mcpSignIn.complete")]
    #[strum(serialize = "provider.mcpSignIn.complete")]
    ProviderMcpSignInComplete,
    #[serde(rename = "provider.auth.start")]
    #[strum(serialize = "provider.auth.start")]
    ProviderAuthStart,
    #[serde(rename = "provider.consumeResetCredit")]
    #[strum(serialize = "provider.consumeResetCredit")]
    ProviderConsumeResetCredit,
    #[serde(rename = "provider.auth.complete")]
    #[strum(serialize = "provider.auth.complete")]
    ProviderAuthComplete,
    #[serde(rename = "provider.chatgpt.reconnect-profile")]
    #[strum(serialize = "provider.chatgpt.reconnect-profile")]
    ProviderChatgptReconnectProfile,
    #[serde(rename = "provider.chatgpt.import-profile")]
    #[strum(serialize = "provider.chatgpt.import-profile")]
    ProviderChatgptImportProfile,
    #[serde(rename = "provider.chatgpt.handoff.subscribe")]
    #[strum(serialize = "provider.chatgpt.handoff.subscribe")]
    ProviderChatgptHandoffSubscribe,
    #[serde(rename = "provider.auth.respond")]
    #[strum(serialize = "provider.auth.respond")]
    ProviderAuthRespond,
    #[serde(rename = "provider.auth.cancel")]
    #[strum(serialize = "provider.auth.cancel")]
    ProviderAuthCancel,
    #[serde(rename = "provider.auth.removeMethod")]
    #[strum(serialize = "provider.auth.removeMethod")]
    ProviderAuthRemoveMethod,
    #[serde(rename = "provider.auth.logout")]
    #[strum(serialize = "provider.auth.logout")]
    ProviderAuthLogout,
    #[serde(rename = "provider.auth.subscribe")]
    #[strum(serialize = "provider.auth.subscribe")]
    ProviderAuthSubscribe,
    #[serde(rename = "provider.install.start")]
    #[strum(serialize = "provider.install.start")]
    ProviderInstallStart,
    #[serde(rename = "provider.install.cancel")]
    #[strum(serialize = "provider.install.cancel")]
    ProviderInstallCancel,
    #[serde(rename = "provider.install.subscribe")]
    #[strum(serialize = "provider.install.subscribe")]
    ProviderInstallSubscribe,
    #[serde(rename = "provider.install.remove")]
    #[strum(serialize = "provider.install.remove")]
    ProviderInstallRemove,
    #[serde(rename = "vcs.pull")]
    #[strum(serialize = "vcs.pull")]
    VcsPull,
    #[serde(rename = "vcs.refreshStatus")]
    #[strum(serialize = "vcs.refreshStatus")]
    VcsRefreshStatus,
    #[serde(rename = "vcs.listRefs")]
    #[strum(serialize = "vcs.listRefs")]
    VcsListRefs,
    #[serde(rename = "vcs.createWorktree")]
    #[strum(serialize = "vcs.createWorktree")]
    VcsCreateWorktree,
    #[serde(rename = "vcs.removeWorktree")]
    #[strum(serialize = "vcs.removeWorktree")]
    VcsRemoveWorktree,
    #[serde(rename = "vcs.createRef")]
    #[strum(serialize = "vcs.createRef")]
    VcsCreateRef,
    #[serde(rename = "vcs.switchRef")]
    #[strum(serialize = "vcs.switchRef")]
    VcsSwitchRef,
    #[serde(rename = "vcs.init")]
    #[strum(serialize = "vcs.init")]
    VcsInit,
    #[serde(rename = "git.runStackedAction")]
    #[strum(serialize = "git.runStackedAction")]
    GitRunStackedAction,
    #[serde(rename = "git.resolvePullRequest")]
    #[strum(serialize = "git.resolvePullRequest")]
    GitResolvePullRequest,
    #[serde(rename = "git.preparePullRequestThread")]
    #[strum(serialize = "git.preparePullRequestThread")]
    GitPreparePullRequestThread,
    #[serde(rename = "review.getBranchCommits")]
    #[strum(serialize = "review.getBranchCommits")]
    ReviewGetBranchCommits,
    #[serde(rename = "review.getDiffPreview")]
    #[strum(serialize = "review.getDiffPreview")]
    ReviewGetDiffPreview,
    #[serde(rename = "review.getDiffFileContents")]
    #[strum(serialize = "review.getDiffFileContents")]
    ReviewGetDiffFileContents,
    #[serde(rename = "terminal.open")]
    #[strum(serialize = "terminal.open")]
    TerminalOpen,
    #[serde(rename = "terminal.attach")]
    #[strum(serialize = "terminal.attach")]
    TerminalAttach,
    #[serde(rename = "terminal.observe")]
    #[strum(serialize = "terminal.observe")]
    TerminalObserve,
    #[serde(rename = "terminal.write")]
    #[strum(serialize = "terminal.write")]
    TerminalWrite,
    #[serde(rename = "terminal.resize")]
    #[strum(serialize = "terminal.resize")]
    TerminalResize,
    #[serde(rename = "terminal.clear")]
    #[strum(serialize = "terminal.clear")]
    TerminalClear,
    #[serde(rename = "terminal.close")]
    #[strum(serialize = "terminal.close")]
    TerminalClose,
    #[serde(rename = "preview.open")]
    #[strum(serialize = "preview.open")]
    PreviewOpen,
    #[serde(rename = "preview.resize")]
    #[strum(serialize = "preview.resize")]
    PreviewResize,
    #[serde(rename = "preview.adjust")]
    #[strum(serialize = "preview.adjust")]
    PreviewAdjust,
    #[serde(rename = "preview.close")]
    #[strum(serialize = "preview.close")]
    PreviewClose,
    #[serde(rename = "preview.list")]
    #[strum(serialize = "preview.list")]
    PreviewList,
    #[serde(rename = "preview.clearProfile")]
    #[strum(serialize = "preview.clearProfile")]
    PreviewClearProfile,
    #[serde(rename = "preview.reportProfiles")]
    #[strum(serialize = "preview.reportProfiles")]
    PreviewReportProfiles,
    #[serde(rename = "preview.reportStatus")]
    #[strum(serialize = "preview.reportStatus")]
    PreviewReportStatus,
    #[serde(rename = "preview.stopLocalServer")]
    #[strum(serialize = "preview.stopLocalServer")]
    PreviewStopLocalServer,
    #[serde(rename = "device.configure")]
    #[strum(serialize = "device.configure")]
    DeviceConfigure,
    #[serde(rename = "device.list")]
    #[strum(serialize = "device.list")]
    DeviceList,
    #[serde(rename = "device.testHost")]
    #[strum(serialize = "device.testHost")]
    DeviceTestHost,
    #[serde(rename = "device.easAccount")]
    #[strum(serialize = "device.easAccount")]
    DeviceEasAccount,
    #[serde(rename = "device.simlockIdentity")]
    #[strum(serialize = "device.simlockIdentity")]
    DeviceSimlockIdentity,
    #[serde(rename = "device.open")]
    #[strum(serialize = "device.open")]
    DeviceOpen,
    #[serde(rename = "device.close")]
    #[strum(serialize = "device.close")]
    DeviceClose,
    #[serde(rename = "device.shutdown")]
    #[strum(serialize = "device.shutdown")]
    DeviceShutdown,
    #[serde(rename = "device.detail")]
    #[strum(serialize = "device.detail")]
    DeviceDetail,
    #[serde(rename = "device.action")]
    #[strum(serialize = "device.action")]
    DeviceAction,
    #[serde(rename = "server.probe")]
    #[strum(serialize = "server.probe")]
    ServerProbe,
    #[serde(rename = "server.getConfig")]
    #[strum(serialize = "server.getConfig")]
    ServerGetConfig,
    #[serde(rename = "server.getNpmRelease")]
    #[strum(serialize = "server.getNpmRelease")]
    ServerGetNpmRelease,
    #[serde(rename = "server.refreshProviders")]
    #[strum(serialize = "server.refreshProviders")]
    ServerRefreshProviders,
    #[serde(rename = "tools.list")]
    #[strum(serialize = "tools.list")]
    ToolsList,
    #[serde(rename = "tools.agentMcpServers")]
    #[strum(serialize = "tools.agentMcpServers")]
    ToolsAgentMcpServers,
    #[serde(rename = "server.getProviderRuntimeModeLimits")]
    #[strum(serialize = "server.getProviderRuntimeModeLimits")]
    ServerGetProviderRuntimeModeLimits,
    #[serde(rename = "server.updateProvider")]
    #[strum(serialize = "server.updateProvider")]
    ServerUpdateProvider,
    #[serde(rename = "server.updateServer")]
    #[strum(serialize = "server.updateServer")]
    ServerUpdateServer,
    #[serde(rename = "server.updateServerWithProgress")]
    #[strum(serialize = "server.updateServerWithProgress")]
    ServerUpdateServerWithProgress,
    #[serde(rename = "server.commitDesktopUpdate")]
    #[strum(serialize = "server.commitDesktopUpdate")]
    ServerCommitDesktopUpdate,
    #[serde(rename = "server.upsertKeybinding")]
    #[strum(serialize = "server.upsertKeybinding")]
    ServerUpsertKeybinding,
    #[serde(rename = "server.removeKeybinding")]
    #[strum(serialize = "server.removeKeybinding")]
    ServerRemoveKeybinding,
    #[serde(rename = "server.runStorageCleanup")]
    #[strum(serialize = "server.runStorageCleanup")]
    ServerRunStorageCleanup,
    #[serde(rename = "server.getStorageCleanupReport")]
    #[strum(serialize = "server.getStorageCleanupReport")]
    ServerGetStorageCleanupReport,
    #[serde(rename = "server.getDatabaseStorage")]
    #[strum(serialize = "server.getDatabaseStorage")]
    ServerGetDatabaseStorage,
    #[serde(rename = "server.reclaimDatabaseSpace")]
    #[strum(serialize = "server.reclaimDatabaseSpace")]
    ServerReclaimDatabaseSpace,
    #[serde(rename = "peerLinks.list")]
    #[strum(serialize = "peerLinks.list")]
    PeerLinksList,
    #[serde(rename = "peerLinks.names")]
    #[strum(serialize = "peerLinks.names")]
    PeerLinksNames,
    #[serde(rename = "threadHandoff.options")]
    #[strum(serialize = "threadHandoff.options")]
    ThreadHandoffOptions,
    #[serde(rename = "threadHandoff.start")]
    #[strum(serialize = "threadHandoff.start")]
    ThreadHandoffStart,
    #[serde(rename = "threadHandoff.cancel")]
    #[strum(serialize = "threadHandoff.cancel")]
    ThreadHandoffCancel,
    #[serde(rename = "threadHandoff.adopt")]
    #[strum(serialize = "threadHandoff.adopt")]
    ThreadHandoffAdopt,
    #[serde(rename = "peerLinks.link")]
    #[strum(serialize = "peerLinks.link")]
    PeerLinksLink,
    #[serde(rename = "peerLinks.unlink")]
    #[strum(serialize = "peerLinks.unlink")]
    PeerLinksUnlink,
    #[serde(rename = "peerLinks.answerRequest")]
    #[strum(serialize = "peerLinks.answerRequest")]
    PeerLinksAnswerRequest,
    #[serde(rename = "peerLinks.subscribeThread")]
    #[strum(serialize = "peerLinks.subscribeThread")]
    PeerLinksSubscribeThread,
    #[serde(rename = "peerLinks.threadHistoryPage")]
    #[strum(serialize = "peerLinks.threadHistoryPage")]
    PeerLinksThreadHistoryPage,
    #[serde(rename = "peerLinks.threadItem")]
    #[strum(serialize = "peerLinks.threadItem")]
    PeerLinksThreadItem,
    #[serde(rename = "peerLinks.pairClient")]
    #[strum(serialize = "peerLinks.pairClient")]
    PeerLinksPairClient,
    #[serde(rename = "peerLinks.pairLink")]
    #[strum(serialize = "peerLinks.pairLink")]
    PeerLinksPairLink,
    #[serde(rename = "server.getSettings")]
    #[strum(serialize = "server.getSettings")]
    ServerGetSettings,
    #[serde(rename = "server.updateSettings")]
    #[strum(serialize = "server.updateSettings")]
    ServerUpdateSettings,
    #[serde(rename = "server.discoverSourceControl")]
    #[strum(serialize = "server.discoverSourceControl")]
    ServerDiscoverSourceControl,
    #[serde(rename = "server.checkSecretSource")]
    #[strum(serialize = "server.checkSecretSource")]
    ServerCheckSecretSource,
    #[serde(rename = "server.searchAcpRegistry")]
    #[strum(serialize = "server.searchAcpRegistry")]
    ServerSearchAcpRegistry,
    #[serde(rename = "server.prepareAcpRegistryAgent")]
    #[strum(serialize = "server.prepareAcpRegistryAgent")]
    ServerPrepareAcpRegistryAgent,
    #[serde(rename = "server.uninstallAcpRegistryManagedBinary")]
    #[strum(serialize = "server.uninstallAcpRegistryManagedBinary")]
    ServerUninstallAcpRegistryManagedBinary,
    #[serde(rename = "server.acceptAcpRegistryUrlAuth")]
    #[strum(serialize = "server.acceptAcpRegistryUrlAuth")]
    ServerAcceptAcpRegistryUrlAuth,
    #[serde(rename = "server.listAcpRegistrySessions")]
    #[strum(serialize = "server.listAcpRegistrySessions")]
    ServerListAcpRegistrySessions,
    #[serde(rename = "server.importAcpRegistrySession")]
    #[strum(serialize = "server.importAcpRegistrySession")]
    ServerImportAcpRegistrySession,
    #[serde(rename = "server.deleteAcpRegistrySession")]
    #[strum(serialize = "server.deleteAcpRegistrySession")]
    ServerDeleteAcpRegistrySession,
    #[serde(rename = "server.listAcpRegistryProviders")]
    #[strum(serialize = "server.listAcpRegistryProviders")]
    ServerListAcpRegistryProviders,
    #[serde(rename = "server.setAcpRegistryProvider")]
    #[strum(serialize = "server.setAcpRegistryProvider")]
    ServerSetAcpRegistryProvider,
    #[serde(rename = "server.disableAcpRegistryProvider")]
    #[strum(serialize = "server.disableAcpRegistryProvider")]
    ServerDisableAcpRegistryProvider,
    #[serde(rename = "server.logoutAcpRegistry")]
    #[strum(serialize = "server.logoutAcpRegistry")]
    ServerLogoutAcpRegistry,
    #[serde(rename = "server.getTraceDiagnostics")]
    #[strum(serialize = "server.getTraceDiagnostics")]
    ServerGetTraceDiagnostics,
    #[serde(rename = "server.getProcessDiagnostics")]
    #[strum(serialize = "server.getProcessDiagnostics")]
    ServerGetProcessDiagnostics,
    #[serde(rename = "server.getHostResources")]
    #[strum(serialize = "server.getHostResources")]
    ServerGetHostResources,
    #[serde(rename = "server.getProcessResourceHistory")]
    #[strum(serialize = "server.getProcessResourceHistory")]
    ServerGetProcessResourceHistory,
    #[serde(rename = "server.getResourceTelemetryHistory")]
    #[strum(serialize = "server.getResourceTelemetryHistory")]
    ServerGetResourceTelemetryHistory,
    #[serde(rename = "server.retryResourceTelemetry")]
    #[strum(serialize = "server.retryResourceTelemetry")]
    ServerRetryResourceTelemetry,
    #[serde(rename = "server.checkOtlpEndpoint")]
    #[strum(serialize = "server.checkOtlpEndpoint")]
    ServerCheckOtlpEndpoint,
    #[serde(rename = "server.setTelemetryTier")]
    #[strum(serialize = "server.setTelemetryTier")]
    ServerSetTelemetryTier,
    #[serde(rename = "server.reportClientError")]
    #[strum(serialize = "server.reportClientError")]
    ServerReportClientError,
    #[serde(rename = "server.listTextGeneratorModels")]
    #[strum(serialize = "server.listTextGeneratorModels")]
    ServerListTextGeneratorModels,
    #[serde(rename = "server.prepareTriage")]
    #[strum(serialize = "server.prepareTriage")]
    ServerPrepareTriage,
    #[serde(rename = "server.signalProcess")]
    #[strum(serialize = "server.signalProcess")]
    ServerSignalProcess,
    #[serde(rename = "server.reportClientActivity")]
    #[strum(serialize = "server.reportClientActivity")]
    ServerReportClientActivity,
    #[serde(rename = "server.getUsageSummary")]
    #[strum(serialize = "server.getUsageSummary")]
    ServerGetUsageSummary,
    #[serde(rename = "server.refreshUsageRates")]
    #[strum(serialize = "server.refreshUsageRates")]
    ServerRefreshUsageRates,
    #[serde(rename = "server.getWrappedHistory")]
    #[strum(serialize = "server.getWrappedHistory")]
    ServerGetWrappedHistory,
    #[serde(rename = "workflows.subscribe")]
    #[strum(serialize = "workflows.subscribe")]
    WorkflowsSubscribe,
    #[serde(rename = "workflows.counts")]
    #[strum(serialize = "workflows.counts")]
    WorkflowsCounts,
    #[serde(rename = "workflows.get")]
    #[strum(serialize = "workflows.get")]
    WorkflowsGet,
    #[serde(rename = "workflows.about")]
    #[strum(serialize = "workflows.about")]
    WorkflowsAbout,
    #[serde(rename = "workflows.answer")]
    #[strum(serialize = "workflows.answer")]
    WorkflowsAnswer,
    #[serde(rename = "workflows.resume")]
    #[strum(serialize = "workflows.resume")]
    WorkflowsResume,
    #[serde(rename = "workflows.cancel")]
    #[strum(serialize = "workflows.cancel")]
    WorkflowsCancel,
    #[serde(rename = "workflows.getDefinition")]
    #[strum(serialize = "workflows.getDefinition")]
    WorkflowsGetDefinition,
    #[serde(rename = "workflows.saveDefinition")]
    #[strum(serialize = "workflows.saveDefinition")]
    WorkflowsSaveDefinition,
    #[serde(rename = "workflows.deleteDefinition")]
    #[strum(serialize = "workflows.deleteDefinition")]
    WorkflowsDeleteDefinition,
    #[serde(rename = "scheduledTasks.subscribe")]
    #[strum(serialize = "scheduledTasks.subscribe")]
    ScheduledTasksSubscribe,
    #[serde(rename = "homeWidgets.subscribe")]
    #[strum(serialize = "homeWidgets.subscribe")]
    HomeWidgetsSubscribe,
    #[serde(rename = "homeWidgets.delete")]
    #[strum(serialize = "homeWidgets.delete")]
    HomeWidgetsDelete,
    #[serde(rename = "homeWidgets.applyEdits")]
    #[strum(serialize = "homeWidgets.applyEdits")]
    HomeWidgetsApplyEdits,
    #[serde(rename = "scheduledTasks.upsert")]
    #[strum(serialize = "scheduledTasks.upsert")]
    ScheduledTasksUpsert,
    #[serde(rename = "scheduledTasks.setEnabled")]
    #[strum(serialize = "scheduledTasks.setEnabled")]
    ScheduledTasksSetEnabled,
    #[serde(rename = "scheduledTasks.delete")]
    #[strum(serialize = "scheduledTasks.delete")]
    ScheduledTasksDelete,
    #[serde(rename = "scheduledTasks.runNow")]
    #[strum(serialize = "scheduledTasks.runNow")]
    ScheduledTasksRunNow,
    #[serde(rename = "scheduledTasks.rotateWebhookToken")]
    #[strum(serialize = "scheduledTasks.rotateWebhookToken")]
    ScheduledTasksRotateWebhookToken,
    #[serde(rename = "secrets.answerRequest")]
    #[strum(serialize = "secrets.answerRequest")]
    SecretsAnswerRequest,
    #[serde(rename = "secrets.storePasted")]
    #[strum(serialize = "secrets.storePasted")]
    SecretsStorePasted,
    #[serde(rename = "agentFeedback.answerRequest")]
    #[strum(serialize = "agentFeedback.answerRequest")]
    AgentFeedbackAnswerRequest,
    #[serde(rename = "guestShare.create")]
    #[strum(serialize = "guestShare.create")]
    GuestShareCreate,
    #[serde(rename = "guestShare.list")]
    #[strum(serialize = "guestShare.list")]
    GuestShareList,
    #[serde(rename = "scheduledTasks.listWebhookDeliveries")]
    #[strum(serialize = "scheduledTasks.listWebhookDeliveries")]
    ScheduledTasksListWebhookDeliveries,
    #[serde(rename = "scheduledTasks.getWebhookDelivery")]
    #[strum(serialize = "scheduledTasks.getWebhookDelivery")]
    ScheduledTasksGetWebhookDelivery,
    #[serde(rename = "cloud.getRelayClientStatus")]
    #[strum(serialize = "cloud.getRelayClientStatus")]
    CloudGetRelayClientStatus,
    #[serde(rename = "cloud.installRelayClient")]
    #[strum(serialize = "cloud.installRelayClient")]
    CloudInstallRelayClient,
    #[serde(rename = "pullRequests.list")]
    #[strum(serialize = "pullRequests.list")]
    PullRequestsList,
    #[serde(rename = "pullRequests.listStats")]
    #[strum(serialize = "pullRequests.listStats")]
    PullRequestsListStats,
    #[serde(rename = "pullRequests.filterOptions")]
    #[strum(serialize = "pullRequests.filterOptions")]
    PullRequestsFilterOptions,
    #[serde(rename = "pullRequests.summary")]
    #[strum(serialize = "pullRequests.summary")]
    PullRequestsSummary,
    #[serde(rename = "pullRequests.routing")]
    #[strum(serialize = "pullRequests.routing")]
    PullRequestsRouting,
    #[serde(rename = "pullRequests.routingIdentity")]
    #[strum(serialize = "pullRequests.routingIdentity")]
    PullRequestsRoutingIdentity,
    #[serde(rename = "pullRequests.stack")]
    #[strum(serialize = "pullRequests.stack")]
    PullRequestsStack,
    #[serde(rename = "pullRequests.linkedThreads")]
    #[strum(serialize = "pullRequests.linkedThreads")]
    PullRequestsLinkedThreads,
    #[serde(rename = "pullRequests.detail")]
    #[strum(serialize = "pullRequests.detail")]
    PullRequestsDetail,
    #[serde(rename = "pullRequests.preview")]
    #[strum(serialize = "pullRequests.preview")]
    PullRequestsPreview,
    #[serde(rename = "pullRequests.checks")]
    #[strum(serialize = "pullRequests.checks")]
    PullRequestsChecks,
    #[serde(rename = "pullRequests.activity")]
    #[strum(serialize = "pullRequests.activity")]
    PullRequestsActivity,
    #[serde(rename = "pullRequests.artifacts")]
    #[strum(serialize = "pullRequests.artifacts")]
    PullRequestsArtifacts,
    #[serde(rename = "pullRequests.reviewGuide")]
    #[strum(serialize = "pullRequests.reviewGuide")]
    PullRequestsReviewGuide,
    #[serde(rename = "pullRequests.generateReviewGuide")]
    #[strum(serialize = "pullRequests.generateReviewGuide")]
    PullRequestsGenerateReviewGuide,
    #[serde(rename = "pullRequests.threadComments")]
    #[strum(serialize = "pullRequests.threadComments")]
    PullRequestsThreadComments,
    #[serde(rename = "pullRequests.diffFileContents")]
    #[strum(serialize = "pullRequests.diffFileContents")]
    PullRequestsDiffFileContents,
    #[serde(rename = "pullRequests.filesViewed")]
    #[strum(serialize = "pullRequests.filesViewed")]
    PullRequestsFilesViewed,
    #[serde(rename = "pullRequests.changeBreakdown")]
    #[strum(serialize = "pullRequests.changeBreakdown")]
    PullRequestsChangeBreakdown,
    #[serde(rename = "pullRequests.setFilesViewed")]
    #[strum(serialize = "pullRequests.setFilesViewed")]
    PullRequestsSetFilesViewed,
    #[serde(rename = "pullRequests.runAction")]
    #[strum(serialize = "pullRequests.runAction")]
    PullRequestsRunAction,
    #[serde(rename = "pullRequests.update")]
    #[strum(serialize = "pullRequests.update")]
    PullRequestsUpdate,
    #[serde(rename = "pullRequests.comment")]
    #[strum(serialize = "pullRequests.comment")]
    PullRequestsComment,
    #[serde(rename = "pullRequests.updateComment")]
    #[strum(serialize = "pullRequests.updateComment")]
    PullRequestsUpdateComment,
    #[serde(rename = "pullRequests.submitReview")]
    #[strum(serialize = "pullRequests.submitReview")]
    PullRequestsSubmitReview,
    #[serde(rename = "pullRequests.replyToThread")]
    #[strum(serialize = "pullRequests.replyToThread")]
    PullRequestsReplyToThread,
    #[serde(rename = "pullRequests.setThreadResolution")]
    #[strum(serialize = "pullRequests.setThreadResolution")]
    PullRequestsSetThreadResolution,
    #[serde(rename = "pullRequests.setReaction")]
    #[strum(serialize = "pullRequests.setReaction")]
    PullRequestsSetReaction,
    #[serde(rename = "pullRequests.invalidate")]
    #[strum(serialize = "pullRequests.invalidate")]
    PullRequestsInvalidate,
    #[serde(rename = "pullRequests.reportState")]
    #[strum(serialize = "pullRequests.reportState")]
    PullRequestsReportState,
    #[serde(rename = "pullRequests.subscribeRefreshes")]
    #[strum(serialize = "pullRequests.subscribeRefreshes")]
    PullRequestsSubscribeRefreshes,
    #[serde(rename = "pullRequests.subscribeLinkedThreadRefreshes")]
    #[strum(serialize = "pullRequests.subscribeLinkedThreadRefreshes")]
    PullRequestsSubscribeLinkedThreadRefreshes,
    #[serde(rename = "pullRequests.reviewerCandidates")]
    #[strum(serialize = "pullRequests.reviewerCandidates")]
    PullRequestsReviewerCandidates,
    #[serde(rename = "pullRequests.requestReviewers")]
    #[strum(serialize = "pullRequests.requestReviewers")]
    PullRequestsRequestReviewers,
    #[serde(rename = "pullRequests.labelCandidates")]
    #[strum(serialize = "pullRequests.labelCandidates")]
    PullRequestsLabelCandidates,
    #[serde(rename = "pullRequests.setLabels")]
    #[strum(serialize = "pullRequests.setLabels")]
    PullRequestsSetLabels,
    #[serde(rename = "issues.list")]
    #[strum(serialize = "issues.list")]
    IssuesList,
    #[serde(rename = "issues.detail")]
    #[strum(serialize = "issues.detail")]
    IssuesDetail,
    #[serde(rename = "issues.summaries")]
    #[strum(serialize = "issues.summaries")]
    IssuesSummaries,
    #[serde(rename = "issues.comments")]
    #[strum(serialize = "issues.comments")]
    IssuesComments,
    #[serde(rename = "issues.templates")]
    #[strum(serialize = "issues.templates")]
    IssuesTemplates,
    #[serde(rename = "issues.candidates")]
    #[strum(serialize = "issues.candidates")]
    IssuesCandidates,
    #[serde(rename = "issues.create")]
    #[strum(serialize = "issues.create")]
    IssuesCreate,
    #[serde(rename = "issues.comment")]
    #[strum(serialize = "issues.comment")]
    IssuesComment,
    #[serde(rename = "issues.update")]
    #[strum(serialize = "issues.update")]
    IssuesUpdate,
    #[serde(rename = "issues.setState")]
    #[strum(serialize = "issues.setState")]
    IssuesSetState,
    #[serde(rename = "issues.react")]
    #[strum(serialize = "issues.react")]
    IssuesReact,
    #[serde(rename = "issues.linkedThreads")]
    #[strum(serialize = "issues.linkedThreads")]
    IssuesLinkedThreads,
    #[serde(rename = "issueTrackers.list")]
    #[strum(serialize = "issueTrackers.list")]
    IssueTrackersList,
    #[serde(rename = "issueTrackers.connect")]
    #[strum(serialize = "issueTrackers.connect")]
    IssueTrackersConnect,
    #[serde(rename = "issueTrackers.bindProject")]
    #[strum(serialize = "issueTrackers.bindProject")]
    IssueTrackersBindProject,
    #[serde(rename = "sourceControl.lookupRepository")]
    #[strum(serialize = "sourceControl.lookupRepository")]
    SourceControlLookupRepository,
    #[serde(rename = "sourceControl.cloneRepository")]
    #[strum(serialize = "sourceControl.cloneRepository")]
    SourceControlCloneRepository,
    #[serde(rename = "sourceControl.publishRepository")]
    #[strum(serialize = "sourceControl.publishRepository")]
    SourceControlPublishRepository,
    #[serde(rename = "sourceControl.publishHost")]
    #[strum(serialize = "sourceControl.publishHost")]
    SourceControlPublishHost,
    #[serde(rename = "sourceControl.signInStart")]
    #[strum(serialize = "sourceControl.signInStart")]
    SourceControlSignInStart,
    #[serde(rename = "sourceControl.signInWait")]
    #[strum(serialize = "sourceControl.signInWait")]
    SourceControlSignInWait,
    #[serde(rename = "sourceControl.signInCancel")]
    #[strum(serialize = "sourceControl.signInCancel")]
    SourceControlSignInCancel,
    #[serde(rename = "sourceControl.appAccess")]
    #[strum(serialize = "sourceControl.appAccess")]
    SourceControlAppAccess,
    #[serde(rename = "sourceControl.starred")]
    #[strum(serialize = "sourceControl.starred")]
    SourceControlStarred,
    #[serde(rename = "sourceControl.star")]
    #[strum(serialize = "sourceControl.star")]
    SourceControlStar,
    #[serde(rename = "projectClone.start")]
    #[strum(serialize = "projectClone.start")]
    ProjectCloneStart,
    #[serde(rename = "projectClone.cancel")]
    #[strum(serialize = "projectClone.cancel")]
    ProjectCloneCancel,
    #[serde(rename = "projectClone.retry")]
    #[strum(serialize = "projectClone.retry")]
    ProjectCloneRetry,
    #[serde(rename = "subscribeProjectClones")]
    #[strum(serialize = "subscribeProjectClones")]
    SubscribeProjectClones,
    #[serde(rename = "subscribeVcsStatus")]
    #[strum(serialize = "subscribeVcsStatus")]
    SubscribeVcsStatus,
    #[serde(rename = "subscribeVcsBranch")]
    #[strum(serialize = "subscribeVcsBranch")]
    SubscribeVcsBranch,
    #[serde(rename = "vcs.refreshBranch")]
    #[strum(serialize = "vcs.refreshBranch")]
    VcsRefreshBranch,
    #[serde(rename = "subscribeWorktreeSetup")]
    #[strum(serialize = "subscribeWorktreeSetup")]
    SubscribeWorktreeSetup,
    #[serde(rename = "worktreeSetup.cancel")]
    #[strum(serialize = "worktreeSetup.cancel")]
    WorktreeSetupCancel,
    #[serde(rename = "subscribeTerminalMetadata")]
    #[strum(serialize = "subscribeTerminalMetadata")]
    SubscribeTerminalMetadata,
    #[serde(rename = "subscribePreviewEvents")]
    #[strum(serialize = "subscribePreviewEvents")]
    SubscribePreviewEvents,
    #[serde(rename = "subscribeHtmlPreviewTheme")]
    #[strum(serialize = "subscribeHtmlPreviewTheme")]
    SubscribeHtmlPreviewTheme,
    #[serde(rename = "subscribeDiscoveredLocalServers")]
    #[strum(serialize = "subscribeDiscoveredLocalServers")]
    SubscribeDiscoveredLocalServers,
    #[serde(rename = "subscribeDeviceState")]
    #[strum(serialize = "subscribeDeviceState")]
    SubscribeDeviceState,
    #[serde(rename = "subscribeServerConfig")]
    #[strum(serialize = "subscribeServerConfig")]
    SubscribeServerConfig,
    #[serde(rename = "subscribeServerLifecycle")]
    #[strum(serialize = "subscribeServerLifecycle")]
    SubscribeServerLifecycle,
    #[serde(rename = "subscribeAuthAccess")]
    #[strum(serialize = "subscribeAuthAccess")]
    SubscribeAuthAccess,
    #[serde(rename = "subscribeResourceTelemetry")]
    #[strum(serialize = "subscribeResourceTelemetry")]
    SubscribeResourceTelemetry,
}

impl RpcMethod {
    /// Returns `true` if this RPC is one of the 35 streaming subscriptions.
    #[must_use]
    pub const fn is_stream(self) -> bool {
        match self {
            Self::OrchestrationDispatchCommand => false,
            Self::OrchestrationGetTurnDiff => false,
            Self::OrchestrationGetFullThreadDiff => false,
            Self::OrchestrationSearchThreads => false,
            Self::OrchestrationSearchThread => false,
            Self::OrchestrationSearchThreadStream => true,
            Self::OrchestrationGetArchivedShellSnapshot => false,
            Self::OrchestrationGetThreadFamily => false,
            Self::OrchestrationGetThreadTitles => false,
            Self::OrchestrationGetThreadLinkMetadata => false,
            Self::OrchestrationGetWorktreeThreadIds => false,
            Self::OrchestrationGetOlderSettledThreads => false,
            Self::OrchestrationGetThreadProjection => false,
            Self::OrchestrationGetWorkflowScript => false,
            Self::OrchestrationGetNativeChildWork => false,
            Self::OrchestrationStopWorkflow => false,
            Self::OrchestrationForceStopThread => false,
            Self::OrchestrationGetTurnItem => false,
            Self::OrchestrationLaunchThread => false,
            Self::OrchestrationSubscribeShell => true,
            Self::OrchestrationSubscribeThread => true,
            Self::OrchestrationSubscribeCommandOutput => true,
            Self::OrchestrationSubscribePromptSuggestion => true,
            Self::ProjectsListEntries => false,
            Self::ProjectsListIgnoredFiles => false,
            Self::ProjectsReadFile => false,
            Self::ProjectsSearchContents => false,
            Self::ProjectsSearchEntries => false,
            Self::ProjectsWriteFile => false,
            Self::ProjectsMutate => false,
            Self::ProjectsEnsureScratch => false,
            Self::ProjectsCreateNew => false,
            Self::ProjectsCreateFromThread => false,
            Self::ThreadsMoveWorkspace => false,
            Self::ShellOpenInEditor => false,
            Self::FilesystemBrowse => false,
            Self::WorkspaceListFolders => false,
            Self::WorkspaceScanFolders => false,
            Self::WorkspaceTaskFolder => false,
            Self::WorkspaceAddTaskFolderRepository => false,
            Self::WorkspaceLayoutCommands => false,
            Self::WorkspaceApproveLayoutCommands => false,
            Self::FilesystemGetMetadata => false,
            Self::AgentSessionsScan => false,
            Self::AgentSessionsImport => false,
            Self::AssetsCreateUrl => false,
            Self::AssetsPersistChatAttachments => false,
            Self::AttachmentsCreateUploadUrl => false,
            Self::AttachmentsDelete => false,
            Self::McpAppsCallTool => false,
            Self::McpAppsToolInfo => false,
            Self::McpAppsReadResource => false,
            Self::McpAppsUpdateModelContext => false,
            Self::ProviderUploadFeedback => false,
            Self::ProviderMcpSignInStart => false,
            Self::McpGatewayServers => false,
            Self::McpGatewayServerIcons => false,
            Self::McpGatewaySignInStart => false,
            Self::McpGatewaySignInComplete => false,
            Self::McpGatewaySignOut => false,
            Self::ProviderMcpSignInComplete => false,
            Self::ProviderAuthStart => false,
            Self::ProviderConsumeResetCredit => false,
            Self::ProviderAuthComplete => false,
            Self::ProviderChatgptReconnectProfile => false,
            Self::ProviderChatgptImportProfile => false,
            Self::ProviderChatgptHandoffSubscribe => true,
            Self::ProviderAuthRespond => false,
            Self::ProviderAuthCancel => false,
            Self::ProviderAuthRemoveMethod => false,
            Self::ProviderAuthLogout => false,
            Self::ProviderAuthSubscribe => true,
            Self::ProviderInstallStart => false,
            Self::ProviderInstallCancel => false,
            Self::ProviderInstallSubscribe => true,
            Self::ProviderInstallRemove => false,
            Self::VcsPull => false,
            Self::VcsRefreshStatus => false,
            Self::VcsListRefs => false,
            Self::VcsCreateWorktree => false,
            Self::VcsRemoveWorktree => false,
            Self::VcsCreateRef => false,
            Self::VcsSwitchRef => false,
            Self::VcsInit => false,
            Self::GitRunStackedAction => true,
            Self::GitResolvePullRequest => false,
            Self::GitPreparePullRequestThread => false,
            Self::ReviewGetBranchCommits => false,
            Self::ReviewGetDiffPreview => false,
            Self::ReviewGetDiffFileContents => false,
            Self::TerminalOpen => false,
            Self::TerminalAttach => true,
            Self::TerminalObserve => true,
            Self::TerminalWrite => false,
            Self::TerminalResize => false,
            Self::TerminalClear => false,
            Self::TerminalClose => false,
            Self::PreviewOpen => false,
            Self::PreviewResize => false,
            Self::PreviewAdjust => false,
            Self::PreviewClose => false,
            Self::PreviewList => false,
            Self::PreviewClearProfile => false,
            Self::PreviewReportProfiles => false,
            Self::PreviewReportStatus => false,
            Self::PreviewStopLocalServer => false,
            Self::DeviceConfigure => false,
            Self::DeviceList => false,
            Self::DeviceTestHost => false,
            Self::DeviceEasAccount => false,
            Self::DeviceSimlockIdentity => false,
            Self::DeviceOpen => false,
            Self::DeviceClose => false,
            Self::DeviceShutdown => false,
            Self::DeviceDetail => false,
            Self::DeviceAction => false,
            Self::ServerProbe => false,
            Self::ServerGetConfig => false,
            Self::ServerGetNpmRelease => false,
            Self::ServerRefreshProviders => false,
            Self::ToolsList => false,
            Self::ToolsAgentMcpServers => false,
            Self::ServerGetProviderRuntimeModeLimits => false,
            Self::ServerUpdateProvider => false,
            Self::ServerUpdateServer => false,
            Self::ServerUpdateServerWithProgress => true,
            Self::ServerCommitDesktopUpdate => false,
            Self::ServerUpsertKeybinding => false,
            Self::ServerRemoveKeybinding => false,
            Self::ServerRunStorageCleanup => false,
            Self::ServerGetStorageCleanupReport => true,
            Self::ServerGetDatabaseStorage => true,
            Self::ServerReclaimDatabaseSpace => false,
            Self::PeerLinksList => false,
            Self::PeerLinksNames => false,
            Self::ThreadHandoffOptions => false,
            Self::ThreadHandoffStart => false,
            Self::ThreadHandoffCancel => false,
            Self::ThreadHandoffAdopt => false,
            Self::PeerLinksLink => false,
            Self::PeerLinksUnlink => false,
            Self::PeerLinksAnswerRequest => false,
            Self::PeerLinksSubscribeThread => true,
            Self::PeerLinksThreadHistoryPage => false,
            Self::PeerLinksThreadItem => false,
            Self::PeerLinksPairClient => false,
            Self::PeerLinksPairLink => false,
            Self::ServerGetSettings => false,
            Self::ServerUpdateSettings => false,
            Self::ServerDiscoverSourceControl => false,
            Self::ServerCheckSecretSource => false,
            Self::ServerSearchAcpRegistry => false,
            Self::ServerPrepareAcpRegistryAgent => false,
            Self::ServerUninstallAcpRegistryManagedBinary => false,
            Self::ServerAcceptAcpRegistryUrlAuth => false,
            Self::ServerListAcpRegistrySessions => false,
            Self::ServerImportAcpRegistrySession => false,
            Self::ServerDeleteAcpRegistrySession => false,
            Self::ServerListAcpRegistryProviders => false,
            Self::ServerSetAcpRegistryProvider => false,
            Self::ServerDisableAcpRegistryProvider => false,
            Self::ServerLogoutAcpRegistry => false,
            Self::ServerGetTraceDiagnostics => false,
            Self::ServerGetProcessDiagnostics => false,
            Self::ServerGetHostResources => false,
            Self::ServerGetProcessResourceHistory => false,
            Self::ServerGetResourceTelemetryHistory => false,
            Self::ServerRetryResourceTelemetry => false,
            Self::ServerCheckOtlpEndpoint => false,
            Self::ServerSetTelemetryTier => false,
            Self::ServerReportClientError => false,
            Self::ServerListTextGeneratorModels => false,
            Self::ServerPrepareTriage => false,
            Self::ServerSignalProcess => false,
            Self::ServerReportClientActivity => false,
            Self::ServerGetUsageSummary => false,
            Self::ServerRefreshUsageRates => false,
            Self::ServerGetWrappedHistory => false,
            Self::WorkflowsSubscribe => true,
            Self::WorkflowsCounts => true,
            Self::WorkflowsGet => false,
            Self::WorkflowsAbout => false,
            Self::WorkflowsAnswer => false,
            Self::WorkflowsResume => false,
            Self::WorkflowsCancel => false,
            Self::WorkflowsGetDefinition => false,
            Self::WorkflowsSaveDefinition => false,
            Self::WorkflowsDeleteDefinition => false,
            Self::ScheduledTasksSubscribe => true,
            Self::HomeWidgetsSubscribe => true,
            Self::HomeWidgetsDelete => false,
            Self::HomeWidgetsApplyEdits => false,
            Self::ScheduledTasksUpsert => false,
            Self::ScheduledTasksSetEnabled => false,
            Self::ScheduledTasksDelete => false,
            Self::ScheduledTasksRunNow => false,
            Self::ScheduledTasksRotateWebhookToken => false,
            Self::SecretsAnswerRequest => false,
            Self::SecretsStorePasted => false,
            Self::AgentFeedbackAnswerRequest => false,
            Self::GuestShareCreate => false,
            Self::GuestShareList => false,
            Self::ScheduledTasksListWebhookDeliveries => false,
            Self::ScheduledTasksGetWebhookDelivery => false,
            Self::CloudGetRelayClientStatus => false,
            Self::CloudInstallRelayClient => true,
            Self::PullRequestsList => false,
            Self::PullRequestsListStats => false,
            Self::PullRequestsFilterOptions => false,
            Self::PullRequestsSummary => false,
            Self::PullRequestsRouting => false,
            Self::PullRequestsRoutingIdentity => false,
            Self::PullRequestsStack => false,
            Self::PullRequestsLinkedThreads => false,
            Self::PullRequestsDetail => false,
            Self::PullRequestsPreview => false,
            Self::PullRequestsChecks => false,
            Self::PullRequestsActivity => false,
            Self::PullRequestsArtifacts => false,
            Self::PullRequestsReviewGuide => false,
            Self::PullRequestsGenerateReviewGuide => false,
            Self::PullRequestsThreadComments => false,
            Self::PullRequestsDiffFileContents => false,
            Self::PullRequestsFilesViewed => false,
            Self::PullRequestsChangeBreakdown => false,
            Self::PullRequestsSetFilesViewed => false,
            Self::PullRequestsRunAction => false,
            Self::PullRequestsUpdate => false,
            Self::PullRequestsComment => false,
            Self::PullRequestsUpdateComment => false,
            Self::PullRequestsSubmitReview => false,
            Self::PullRequestsReplyToThread => false,
            Self::PullRequestsSetThreadResolution => false,
            Self::PullRequestsSetReaction => false,
            Self::PullRequestsInvalidate => false,
            Self::PullRequestsReportState => false,
            Self::PullRequestsSubscribeRefreshes => true,
            Self::PullRequestsSubscribeLinkedThreadRefreshes => true,
            Self::PullRequestsReviewerCandidates => false,
            Self::PullRequestsRequestReviewers => false,
            Self::PullRequestsLabelCandidates => false,
            Self::PullRequestsSetLabels => false,
            Self::IssuesList => false,
            Self::IssuesDetail => false,
            Self::IssuesSummaries => false,
            Self::IssuesComments => false,
            Self::IssuesTemplates => false,
            Self::IssuesCandidates => false,
            Self::IssuesCreate => false,
            Self::IssuesComment => false,
            Self::IssuesUpdate => false,
            Self::IssuesSetState => false,
            Self::IssuesReact => false,
            Self::IssuesLinkedThreads => false,
            Self::IssueTrackersList => false,
            Self::IssueTrackersConnect => false,
            Self::IssueTrackersBindProject => false,
            Self::SourceControlLookupRepository => false,
            Self::SourceControlCloneRepository => false,
            Self::SourceControlPublishRepository => false,
            Self::SourceControlPublishHost => false,
            Self::SourceControlSignInStart => false,
            Self::SourceControlSignInWait => false,
            Self::SourceControlSignInCancel => false,
            Self::SourceControlAppAccess => false,
            Self::SourceControlStarred => false,
            Self::SourceControlStar => false,
            Self::ProjectCloneStart => false,
            Self::ProjectCloneCancel => false,
            Self::ProjectCloneRetry => false,
            Self::SubscribeProjectClones => true,
            Self::SubscribeVcsStatus => true,
            Self::SubscribeVcsBranch => true,
            Self::VcsRefreshBranch => false,
            Self::SubscribeWorktreeSetup => true,
            Self::WorktreeSetupCancel => false,
            Self::SubscribeTerminalMetadata => true,
            Self::SubscribePreviewEvents => true,
            Self::SubscribeHtmlPreviewTheme => true,
            Self::SubscribeDiscoveredLocalServers => true,
            Self::SubscribeDeviceState => true,
            Self::SubscribeServerConfig => true,
            Self::SubscribeServerLifecycle => true,
            Self::SubscribeAuthAccess => true,
            Self::SubscribeResourceTelemetry => true,
        }
    }

    /// Returns `true` for the proprietary T3 Cloud / Electron RPCs explicitly skipped.
    #[must_use]
    pub const fn is_hard_skip(self) -> bool {
        matches!(self, Self::ServerCommitDesktopUpdate | Self::CloudGetRelayClientStatus | Self::CloudInstallRelayClient)
    }
}
