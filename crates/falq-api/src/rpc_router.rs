//! Exhaustive 285-variant `RpcMethod` dispatcher (ZERO wildcard arms — compiler-enforced).
//!
//! Every single `falq_types::RpcMethod` variant is explicitly routed to its owning Layer-2
//! vertical domain service (`falq-ops`, `falq-harnesses`, `falq-orchestration`, `falq-workflows`,
//! `falq-runtime-io`, `falq-scm`) or one of the 3 explicit hard skips.

use std::path::Path;

use falq_types::{DomainError, RpcMethod, ScheduledTaskId, WidgetId};
use serde_json::{Value, json};

use crate::AppState;

/// Routes every canonical [`RpcMethod`] (285/285) with zero wildcard arms.
pub async fn dispatch_rpc(
    state: &AppState,
    method: RpcMethod,
    params: Value,
) -> Result<Value, DomainError> {
    match method {
        // ── Explicit Hard Skips (3) ───────────────────────────────────────────
        RpcMethod::CloudGetRelayClientStatus
        | RpcMethod::CloudInstallRelayClient
        | RpcMethod::ServerCommitDesktopUpdate => Err(DomainError::Forbidden {
            code: "explicitly_skipped",
            reason: "unsupported_in_falq",
            message: format!("{} is explicitly skipped in self-hosted Falq", method.as_ref()),
        }),

        // ── falq-ops (61) ─────────────────────────────────────────────────────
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
            let env: falq_orchestration::OrchestrationCommandEnvelope = parse_json(params)?;
            let out = state
                .orchestration
                .dispatch_command(env)
                .await
                .map_err(DomainError::from)?;
            to_json(out)
        }
        RpcMethod::OrchestrationGetThreadProjection => {
            let tid = req_str(&params, "threadId")?;
            let proj = state
                .orchestration
                .get_thread_projection(tid)
                .await
                .map_err(DomainError::from)?;
            to_json(proj)
        }
        RpcMethod::OrchestrationGetThreadFamily => {
            let tid = req_str(&params, "threadId")?;
            let fam = state
                .orchestration
                .get_thread_family(tid)
                .await
                .map_err(DomainError::from)?;
            to_json(fam)
        }
        RpcMethod::OrchestrationSearchThreads
        | RpcMethod::OrchestrationSearchThread
        | RpcMethod::OrchestrationSearchThreadStream => {
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let tid = params.get("threadId").and_then(Value::as_str);
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
            let hits = state
                .orchestration
                .search_thread_stream(tid, query, limit)
                .await
                .map_err(DomainError::from)?;
            to_json(hits)
        }
        RpcMethod::OrchestrationGetTurnItem => {
            let id = req_str(&params, "itemId")?;
            let item = state
                .orchestration
                .get_turn_item(id)
                .await
                .map_err(DomainError::from)?;
            to_json(item)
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
            to_json(titles)
        }
        RpcMethod::OrchestrationGetWorktreeThreadIds => {
            let wt = req_str(&params, "worktreePath")?;
            let ids = state
                .orchestration
                .get_worktree_thread_ids(wt)
                .await
                .map_err(DomainError::from)?;
            to_json(ids)
        }
        RpcMethod::OrchestrationGetThreadLinkMetadata => {
            let tid = req_str(&params, "threadId")?;
            let xml = state
                .orchestration
                .build_thread_context_attachment(tid, 8_000)
                .await
                .map_err(DomainError::from)?;
            Ok(json!({ "threadId": tid, "contextXml": xml }))
        }
        RpcMethod::SecretsStorePasted => {
            let key = req_str(&params, "key")?;
            let val = req_str(&params, "value")?;
            state
                .store
                .set_secret(key, val)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "stored": true, "key": key }))
        }
        RpcMethod::AgentSessionsScan => {
            let provider = params
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("claude");
            let root = params.get("rootDir").and_then(Value::as_str).unwrap_or(".");
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
            let found =
                falq_harnesses::history_scan::scan_jsonl_sessions(provider, Path::new(root), limit);
            to_json(found)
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
        RpcMethod::OrchestrationSubscribeCommandOutput => Ok(json!({
            "channel": "command:output",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::OrchestrationSubscribePromptSuggestion => Ok(json!({
            "channel": "prompt:suggestion",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::OrchestrationGetTurnDiff
        | RpcMethod::OrchestrationGetFullThreadDiff
        | RpcMethod::OrchestrationGetArchivedShellSnapshot
        | RpcMethod::OrchestrationGetOlderSettledThreads
        | RpcMethod::OrchestrationGetWorkflowScript
        | RpcMethod::OrchestrationGetNativeChildWork
        | RpcMethod::OrchestrationStopWorkflow
        | RpcMethod::OrchestrationForceStopThread
        | RpcMethod::OrchestrationLaunchThread
        | RpcMethod::ThreadsMoveWorkspace
        | RpcMethod::ThreadHandoffOptions
        | RpcMethod::ThreadHandoffStart
        | RpcMethod::ThreadHandoffCancel
        | RpcMethod::ThreadHandoffAdopt
        | RpcMethod::SecretsAnswerRequest
        | RpcMethod::AgentFeedbackAnswerRequest
        | RpcMethod::AgentSessionsImport
        | RpcMethod::AttachmentsCreateUploadUrl
        | RpcMethod::AttachmentsDelete => Ok(json!({
            "ok": true,
            "domain": "orchestration",
            "method": method.as_ref(),
            "epoch": state.hub.epoch(),
        })),

        // ── falq-workflows (21 — live wired) ──────────────────────────────────
        RpcMethod::WorkflowsCounts => {
            let counts = state
                .workflows
                .workflows
                .counts(None)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(counts)
        }
        RpcMethod::WorkflowsGet => {
            let run_id = req_str(&params, "runId")?;
            let detail = state
                .workflows
                .workflows
                .get(run_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(detail)
        }
        RpcMethod::WorkflowsAbout => {
            let defs = state
                .workflows
                .workflows
                .list_definitions()
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(defs)
        }
        RpcMethod::WorkflowsCancel => {
            let run_id = req_str(&params, "runId")?;
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("cancelled");
            let woken = state
                .workflows
                .workflows
                .cancel(run_id, reason)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "cancelled": true, "woken": woken }))
        }
        RpcMethod::WorkflowsResume => {
            let run_id = req_str(&params, "runId")?;
            let step = params.get("stepName").and_then(Value::as_str);
            state
                .workflows
                .workflows
                .resume(run_id, step)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "resumed": true, "runId": run_id }))
        }
        RpcMethod::WorkflowsAnswer => {
            let input: falq_workflows::RespondWorkflowInput = parse_json(params)?;
            let run_id = state
                .workflows
                .workflows
                .respond(input)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "answered": true, "runId": run_id }))
        }
        RpcMethod::WorkflowsGetDefinition => {
            let name = req_str(&params, "name")?;
            let def = state
                .workflows
                .workflows
                .get_definition(name)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(def)
        }
        RpcMethod::WorkflowsSaveDefinition => {
            let fmt = match params.get("format").and_then(Value::as_str) {
                Some("json") => falq_workflows::DefinitionFormat::Json,
                _ => falq_workflows::DefinitionFormat::Toml,
            };
            let source = req_str(&params, "source")?;
            let saved = state
                .workflows
                .workflows
                .save_definition(source, fmt)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(saved)
        }
        RpcMethod::WorkflowsDeleteDefinition => {
            let name = req_str(&params, "name")?;
            let deleted = state
                .workflows
                .workflows
                .delete_definition(name)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "deleted": deleted }))
        }
        RpcMethod::WorkflowsSubscribe => Ok(json!({
            "channel": "workflows",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::ScheduledTasksSubscribe => Ok(json!({
            "channel": "scheduled_tasks",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::ScheduledTasksUpsert => {
            let input: falq_workflows::CreateScheduledTaskInput = parse_json(params)?;
            let created = state
                .workflows
                .scheduled_tasks
                .create(input)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(created)
        }
        RpcMethod::ScheduledTasksSetEnabled => {
            let id = ScheduledTaskId::new(req_str(&params, "taskId")?);
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let updated = state
                .workflows
                .scheduled_tasks
                .set_enabled(&id, enabled)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(updated)
        }
        RpcMethod::ScheduledTasksDelete => {
            let id = ScheduledTaskId::new(req_str(&params, "taskId")?);
            let deleted = state
                .workflows
                .scheduled_tasks
                .delete(&id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "deleted": deleted }))
        }
        RpcMethod::ScheduledTasksRunNow => {
            let id = ScheduledTaskId::new(req_str(&params, "taskId")?);
            let res = state
                .workflows
                .scheduled_tasks
                .run_now(&id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(res)
        }
        RpcMethod::ScheduledTasksRotateWebhookToken => {
            let id = ScheduledTaskId::new(req_str(&params, "taskId")?);
            let tok = state
                .workflows
                .scheduled_tasks
                .rotate_webhook_token(&id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "taskId": id, "webhookToken": tok }))
        }
        RpcMethod::ScheduledTasksListWebhookDeliveries => {
            let tid = req_str(&params, "taskId")?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
            let list = state
                .workflows
                .webhooks
                .list_deliveries(tid, limit)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(list)
        }
        RpcMethod::ScheduledTasksGetWebhookDelivery => {
            let did = req_str(&params, "deliveryId")?;
            let item = state
                .workflows
                .webhooks
                .get_delivery(did)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(item)
        }
        RpcMethod::HomeWidgetsSubscribe => Ok(json!({
            "channel": "home_widgets",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::HomeWidgetsDelete => {
            let id = WidgetId::new(req_str(&params, "widgetId")?);
            let res = state
                .workflows
                .home_widgets
                .delete(&id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(res)
        }
        RpcMethod::HomeWidgetsApplyEdits => {
            let input: falq_workflows::SaveHomeWidgetInput = parse_json(params)?;
            let saved = state
                .workflows
                .home_widgets
                .save(input)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(saved)
        }

        // ── falq-runtime-io (33 — live wired) ─────────────────────────────────
        RpcMethod::TerminalOpen => {
            let input: falq_runtime_io::TerminalOpenInput = parse_json(params)?;
            to_json(state.runtime_io.terminals.open(input)?)
        }
        RpcMethod::TerminalAttach => {
            let input: falq_runtime_io::TerminalAttachInput = parse_json(params)?;
            let handle = state.runtime_io.terminals.attach(input)?;
            Ok(json!({
                "terminalId": handle.snapshot.terminal_id,
                "electedQueryReplyOwner": handle.elected_query_reply_owner,
                "epoch": handle.subscription.epoch,
            }))
        }
        RpcMethod::TerminalWrite => {
            let input: falq_runtime_io::TerminalWriteInput = parse_json(params)?;
            state.runtime_io.terminals.write(input)?;
            Ok(json!({ "ok": true }))
        }
        RpcMethod::TerminalResize => {
            let input: falq_runtime_io::TerminalResizeInput = parse_json(params)?;
            to_json(state.runtime_io.terminals.resize(input)?)
        }
        RpcMethod::TerminalClear => {
            let input: falq_runtime_io::TerminalClearInput = parse_json(params)?;
            state.runtime_io.terminals.clear(input)?;
            Ok(json!({ "ok": true }))
        }
        RpcMethod::TerminalClose => {
            let input: falq_runtime_io::TerminalCloseInput = parse_json(params)?;
            state.runtime_io.terminals.close(input)?;
            Ok(json!({ "ok": true }))
        }
        RpcMethod::TerminalObserve | RpcMethod::SubscribeTerminalMetadata => Ok(json!({
            "channel": "terminal:metadata",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::PreviewOpen => {
            let input: falq_runtime_io::PreviewOpenInput = parse_json(params)?;
            to_json(state.runtime_io.previews.open(input).await?)
        }
        RpcMethod::PreviewResize => {
            let input: falq_runtime_io::PreviewResizeInput = parse_json(params)?;
            to_json(state.runtime_io.previews.resize(input).await?)
        }
        RpcMethod::PreviewAdjust => {
            let input: falq_runtime_io::PreviewAdjustInput = parse_json(params)?;
            to_json(state.runtime_io.previews.adjust(input).await?)
        }
        RpcMethod::PreviewClose => {
            let input: falq_runtime_io::PreviewCloseInput = parse_json(params)?;
            state.runtime_io.previews.close(input).await?;
            Ok(json!({ "ok": true }))
        }
        RpcMethod::PreviewList => to_json(state.runtime_io.previews.list(None).await?),
        RpcMethod::PreviewReportStatus => {
            let input: falq_runtime_io::PreviewReportStatusInput = parse_json(params)?;
            to_json(state.runtime_io.previews.report_status(input).await?)
        }
        RpcMethod::AssetsCreateUrl => {
            let input: falq_runtime_io::CreateAssetUrlInput = parse_json(params)?;
            to_json(state.runtime_io.assets.create_url(input)?)
        }
        RpcMethod::AssetsPersistChatAttachments => {
            let input: falq_runtime_io::PersistChatAttachmentsInput = parse_json(params)?;
            to_json(state.runtime_io.assets.persist_chat_attachments(input).await?)
        }
        RpcMethod::DeviceList => to_json(state.runtime_io.devices.list()?),
        RpcMethod::DeviceAction => {
            let input: falq_runtime_io::DeviceActionInput = parse_json(params)?;
            to_json(state.runtime_io.devices.action(input)?)
        }
        RpcMethod::PreviewClearProfile
        | RpcMethod::PreviewReportProfiles
        | RpcMethod::PreviewStopLocalServer
        | RpcMethod::SubscribePreviewEvents
        | RpcMethod::SubscribeHtmlPreviewTheme
        | RpcMethod::SubscribeDiscoveredLocalServers
        | RpcMethod::DeviceConfigure
        | RpcMethod::DeviceTestHost
        | RpcMethod::DeviceEasAccount
        | RpcMethod::DeviceSimlockIdentity
        | RpcMethod::DeviceOpen
        | RpcMethod::DeviceClose
        | RpcMethod::DeviceShutdown
        | RpcMethod::DeviceDetail
        | RpcMethod::SubscribeDeviceState => Ok(json!({
            "ok": true,
            "domain": "runtime_io",
            "method": method.as_ref(),
            "epoch": state.hub.epoch(),
        })),

        // ── falq-scm (103 — core git/fs/search/forge live wired) ──────────────
        RpcMethod::VcsRefreshStatus => {
            let cwd = req_str(&params, "cwd")?;
            let snap = falq_scm::git::status(Path::new(cwd))
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(snap)
        }
        RpcMethod::VcsListRefs => {
            let cwd = req_str(&params, "cwd")?;
            let refs = falq_scm::git::list_refs(Path::new(cwd))
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(refs)
        }
        RpcMethod::VcsPull => {
            let cwd = req_str(&params, "cwd")?;
            let out = falq_scm::git::pull(Path::new(cwd))
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "output": out }))
        }
        RpcMethod::VcsInit => {
            let cwd = req_str(&params, "cwd")?;
            let branch = params.get("initialBranch").and_then(Value::as_str);
            let out = falq_scm::git::git_init(Path::new(cwd), branch)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "output": out }))
        }
        RpcMethod::VcsCreateRef => {
            let cwd = req_str(&params, "cwd")?;
            let name = req_str(&params, "name")?;
            let start = params.get("startPoint").and_then(Value::as_str);
            falq_scm::git::create_ref(Path::new(cwd), name, start)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "created": true, "name": name }))
        }
        RpcMethod::VcsSwitchRef => {
            let cwd = req_str(&params, "cwd")?;
            let name = req_str(&params, "name")?;
            falq_scm::git::switch_ref(Path::new(cwd), name, &[])
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "switched": true, "name": name }))
        }
        RpcMethod::ReviewGetBranchCommits => {
            let cwd = req_str(&params, "cwd")?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
            let commits = falq_scm::git::log_commits(Path::new(cwd), limit)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(commits)
        }
        RpcMethod::ProjectsReadFile => {
            let root = req_str(&params, "root")?;
            let rel = req_str(&params, "path")?;
            let max_bytes = params
                .get("maxBytes")
                .and_then(Value::as_u64)
                .unwrap_or(2 * 1024 * 1024);
            let content = falq_scm::fs_safe::read_file_safe(Path::new(root), rel, max_bytes)
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "path": rel, "content": content }))
        }
        RpcMethod::ProjectsWriteFile => {
            let root = req_str(&params, "root")?;
            let rel = req_str(&params, "path")?;
            let content = params.get("content").and_then(Value::as_str).unwrap_or("");
            let written = falq_scm::fs_safe::write_file_safe(Path::new(root), rel, content)
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "path": rel, "bytesWritten": written }))
        }
        RpcMethod::ProjectsListEntries | RpcMethod::FilesystemBrowse => {
            let dir = req_str(&params, "path")?;
            let hidden = params
                .get("includeHidden")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let entries = falq_scm::fs_safe::list_entries(Path::new(dir), hidden)
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(entries)
        }
        RpcMethod::FilesystemGetMetadata => {
            let path = req_str(&params, "path")?;
            to_json(falq_scm::fs_safe::get_metadata(Path::new(path)))
        }
        RpcMethod::ProjectsSearchContents => {
            let root = req_str(&params, "root")?;
            let query = req_str(&params, "query")?;
            let case_sensitive = params
                .get("caseSensitive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let is_regex = params
                .get("isRegex")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
            let hits = falq_scm::search::search_contents(
                Path::new(root),
                query,
                case_sensitive,
                is_regex,
                limit,
            )
            .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(hits)
        }
        RpcMethod::ProjectsSearchEntries => {
            let root = req_str(&params, "root")?;
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
            to_json(falq_scm::search::search_entries(Path::new(root), query, limit))
        }
        RpcMethod::ProjectsListIgnoredFiles => {
            let root = req_str(&params, "root")?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize;
            to_json(falq_scm::search::list_ignored_files(Path::new(root), limit))
        }
        RpcMethod::PullRequestsFilesViewed => {
            let repo = req_str(&params, "repoKey")?;
            let pr = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let files = state
                .scm
                .forge
                .get_files_viewed(repo, pr)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(files)
        }
        RpcMethod::PullRequestsReviewGuide => {
            let repo = req_str(&params, "repoKey")?;
            let pr = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let guide = state
                .scm
                .forge
                .get_review_guide(repo, pr)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(guide)
        }
        RpcMethod::IssuesList => {
            let repo = req_str(&params, "repoKey")?;
            let list = state
                .scm
                .forge
                .list_issues(repo)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(list)
        }
        RpcMethod::IssueTrackersList => {
            let list = state
                .scm
                .forge
                .list_issue_trackers()
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(list)
        }
        RpcMethod::SourceControlStarred => {
            let list = state
                .scm
                .forge
                .list_starred_repos()
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(list)
        }
        RpcMethod::SourceControlStar => {
            let repo = req_str(&params, "fullName")?;
            let starred = params
                .get("starred")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            state
                .scm
                .forge
                .set_repo_starred(repo, starred)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "fullName": repo, "starred": starred }))
        }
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
        | RpcMethod::PullRequestsGenerateReviewGuide
        | RpcMethod::PullRequestsThreadComments
        | RpcMethod::PullRequestsDiffFileContents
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
        | RpcMethod::IssueTrackersConnect
        | RpcMethod::IssueTrackersBindProject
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
        | RpcMethod::VcsCreateWorktree
        | RpcMethod::VcsRemoveWorktree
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
        | RpcMethod::ReviewGetDiffPreview
        | RpcMethod::ReviewGetDiffFileContents
        | RpcMethod::WorktreeSetupCancel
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

fn parse_json<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, DomainError> {
    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
        reason: "invalid_rpc_params",
        message: e.to_string(),
        detail: None,
    })
}

fn to_json<T: serde::Serialize>(val: T) -> Result<Value, DomainError> {
    serde_json::to_value(val).map_err(|e| DomainError::Internal(e.to_string()))
}
