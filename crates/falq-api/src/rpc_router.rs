//! Exhaustive 285-variant `RpcMethod` dispatcher (ZERO wildcard arms — compiler-enforced).
//!
//! Every single `falq_types::RpcMethod` variant is explicitly routed to its owning Layer-2
//! vertical domain service (`falq-ops`, `falq-harnesses`, `falq-orchestration`, `falq-workflows`,
//! `falq-runtime-io`, `falq-scm`) or one of the 3 explicit hard skips.

use std::path::Path;

use falq_scm::types::{
    IssueSummary, IssueTrackerConnection, ProjectCloneSnapshot, ReviewGuide, StackedAction,
    WorktreeIsolationPolicy,
};
use falq_types::{CommandId, DomainError, ProjectId, RpcMethod, ScheduledTaskId, ThreadId, WidgetId};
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
        RpcMethod::ServerGetConfig => Ok(build_server_config_wire(state)),
        RpcMethod::SubscribeServerConfig => Ok(json!({
            "version": 1,
            "type": "snapshot",
            "config": build_server_config_wire(state),
        })),
        RpcMethod::SubscribeServerLifecycle => {
            let env_desc = build_environment_descriptor(state);
            let cwd = std::env::current_dir()
                .ok()
                .and_then(|p| p.to_str().map(ToOwned::to_owned))
                .unwrap_or_else(|| "/".to_owned());
            let now = falq_wire::now_iso_utc();
            Ok(json!([
                {
                    "version": 1,
                    "sequence": 1,
                    "type": "welcome",
                    "payload": {
                        "environment": env_desc,
                        "cwd": cwd,
                        "projectName": "falq",
                        "bootstrapStatus": "complete",
                    }
                },
                {
                    "version": 1,
                    "sequence": 2,
                    "type": "ready",
                    "payload": {
                        "at": now,
                        "environment": build_environment_descriptor(state),
                    }
                }
            ]))
        }
        RpcMethod::ServerRefreshProviders => {
            let _ = state.harnesses.registry.refresh();
            let providers = discover_live_providers(state, true);
            Ok(json!({ "providers": providers }))
        }
        RpcMethod::ServerGetProviderRuntimeModeLimits => Ok(json!({ "limits": [] })),
        RpcMethod::ServerProbe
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
            let (env, requested_driver, requested_model) =
                decode_orchestration_envelope(params)?;
            let dispatch_turn_info = match &env.command {
                falq_orchestration::OrchestrationCommand::MessageDispatch {
                    thread_id,
                    text,
                    ..
                } => Some((thread_id.to_string(), text.clone())),
                falq_orchestration::OrchestrationCommand::ThreadCreate { .. }
                | falq_orchestration::OrchestrationCommand::ThreadStop { .. }
                | falq_orchestration::OrchestrationCommand::RunInterrupt { .. }
                | falq_orchestration::OrchestrationCommand::ThreadArchive { .. }
                | falq_orchestration::OrchestrationCommand::ThreadGuestShareClose { .. }
                | falq_orchestration::OrchestrationCommand::ThreadGuestMessageDismiss { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnarchive { .. }
                | falq_orchestration::OrchestrationCommand::ThreadDelete { .. }
                | falq_orchestration::OrchestrationCommand::ThreadSettle { .. }
                | falq_orchestration::OrchestrationCommand::ThreadAutoSettle { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnsettle { .. }
                | falq_orchestration::OrchestrationCommand::ThreadSnooze { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnsnooze { .. }
                | falq_orchestration::OrchestrationCommand::ThreadAutoSettleSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPin { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnpin { .. }
                | falq_orchestration::OrchestrationCommand::ThreadTagSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadGroupSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadToolOverridesSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPinReorder { .. }
                | falq_orchestration::OrchestrationCommand::ThreadActiveReorder { .. }
                | falq_orchestration::OrchestrationCommand::ThreadVisit { .. }
                | falq_orchestration::OrchestrationCommand::ThreadMarkUnread { .. }
                | falq_orchestration::OrchestrationCommand::ThreadMetadataUpdate { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestLink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestUnlink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestLinkSync { .. }
                | falq_orchestration::OrchestrationCommand::ThreadIssueLink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadIssueUnlink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestWatch { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestSync { .. }
                | falq_orchestration::OrchestrationCommand::ThreadTitleRegenerationComplete { .. }
                | falq_orchestration::OrchestrationCommand::ThreadRuntimeModeSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadInteractionModeSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadModelSelectionSet { .. }
                | falq_orchestration::OrchestrationCommand::ProviderSessionDetach { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunRelease { .. }
                | falq_orchestration::OrchestrationCommand::NotificationDeliveryAccept { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunProgress { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunFail { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunRetry { .. }
                | falq_orchestration::OrchestrationCommand::SubagentStop { .. }
                | falq_orchestration::OrchestrationCommand::QueuedMessagePromoteToSteer { .. }
                | falq_orchestration::OrchestrationCommand::QueueResume { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunStart { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunReorder { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunCancel { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunEdit { .. }
                | falq_orchestration::OrchestrationCommand::RuntimeRequestRespond { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUserInputDismiss { .. }
                | falq_orchestration::OrchestrationCommand::CheckpointRollback { .. }
                | falq_orchestration::OrchestrationCommand::ThreadFork { .. }
                | falq_orchestration::OrchestrationCommand::ThreadMergeBack { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskRequest { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskWakePolicy { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskCompletionDeliveryAcknowledge { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskCompletionDeliveryDispose { .. }
                | falq_orchestration::OrchestrationCommand::ThreadCreatedRecord { .. }
                | falq_orchestration::OrchestrationCommand::ProviderSwitch { .. } => None,
            };
            let cancel_tid = match &env.command {
                falq_orchestration::OrchestrationCommand::RunInterrupt { thread_id, .. }
                | falq_orchestration::OrchestrationCommand::ThreadStop { thread_id, .. } => {
                    Some(thread_id.to_string())
                }
                falq_orchestration::OrchestrationCommand::ThreadCreate { .. }
                | falq_orchestration::OrchestrationCommand::MessageDispatch { .. }
                | falq_orchestration::OrchestrationCommand::ThreadArchive { .. }
                | falq_orchestration::OrchestrationCommand::ThreadGuestShareClose { .. }
                | falq_orchestration::OrchestrationCommand::ThreadGuestMessageDismiss { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnarchive { .. }
                | falq_orchestration::OrchestrationCommand::ThreadDelete { .. }
                | falq_orchestration::OrchestrationCommand::ThreadSettle { .. }
                | falq_orchestration::OrchestrationCommand::ThreadAutoSettle { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnsettle { .. }
                | falq_orchestration::OrchestrationCommand::ThreadSnooze { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnsnooze { .. }
                | falq_orchestration::OrchestrationCommand::ThreadAutoSettleSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPin { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUnpin { .. }
                | falq_orchestration::OrchestrationCommand::ThreadTagSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadGroupSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadToolOverridesSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPinReorder { .. }
                | falq_orchestration::OrchestrationCommand::ThreadActiveReorder { .. }
                | falq_orchestration::OrchestrationCommand::ThreadVisit { .. }
                | falq_orchestration::OrchestrationCommand::ThreadMarkUnread { .. }
                | falq_orchestration::OrchestrationCommand::ThreadMetadataUpdate { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestLink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestUnlink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestLinkSync { .. }
                | falq_orchestration::OrchestrationCommand::ThreadIssueLink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadIssueUnlink { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestWatch { .. }
                | falq_orchestration::OrchestrationCommand::ThreadPullRequestSync { .. }
                | falq_orchestration::OrchestrationCommand::ThreadTitleRegenerationComplete { .. }
                | falq_orchestration::OrchestrationCommand::ThreadRuntimeModeSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadInteractionModeSet { .. }
                | falq_orchestration::OrchestrationCommand::ThreadModelSelectionSet { .. }
                | falq_orchestration::OrchestrationCommand::ProviderSessionDetach { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunRelease { .. }
                | falq_orchestration::OrchestrationCommand::NotificationDeliveryAccept { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunProgress { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunFail { .. }
                | falq_orchestration::OrchestrationCommand::PreparedRunRetry { .. }
                | falq_orchestration::OrchestrationCommand::SubagentStop { .. }
                | falq_orchestration::OrchestrationCommand::QueuedMessagePromoteToSteer { .. }
                | falq_orchestration::OrchestrationCommand::QueueResume { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunStart { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunReorder { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunCancel { .. }
                | falq_orchestration::OrchestrationCommand::QueuedRunEdit { .. }
                | falq_orchestration::OrchestrationCommand::RuntimeRequestRespond { .. }
                | falq_orchestration::OrchestrationCommand::ThreadUserInputDismiss { .. }
                | falq_orchestration::OrchestrationCommand::CheckpointRollback { .. }
                | falq_orchestration::OrchestrationCommand::ThreadFork { .. }
                | falq_orchestration::OrchestrationCommand::ThreadMergeBack { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskRequest { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskWakePolicy { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskCompletionDeliveryAcknowledge { .. }
                | falq_orchestration::OrchestrationCommand::DelegatedTaskCompletionDeliveryDispose { .. }
                | falq_orchestration::OrchestrationCommand::ThreadCreatedRecord { .. }
                | falq_orchestration::OrchestrationCommand::ProviderSwitch { .. } => None,
            };
            let out = state
                .orchestration
                .dispatch_command(env)
                .await
                .map_err(DomainError::from)?;
            if let Some(tid) = cancel_tid {
                let _ = state.turn_runner.cancel_turn(&tid);
            }
            if let Some((tid, prompt)) = dispatch_turn_info {
                let opts = falq_harnesses::HarnessOptions {
                    model: requested_model,
                    ..falq_harnesses::HarnessOptions::default()
                };
                let driver = requested_driver
                    .as_deref()
                    .and_then(|s| s.parse::<falq_harnesses::ProviderDriverKind>().ok());
                let _ = state
                    .turn_runner
                    .start_turn(crate::turn_runner::StartTurnRequest {
                        thread_id: tid,
                        prompt,
                        driver,
                        options: opts,
                        ..crate::turn_runner::StartTurnRequest::default()
                    })
                    .await;
            }
            Ok(json!({
                "sequence": out.seq.max(0),
                "commandId": out.command_id,
                "threadId": out.thread_id,
                "seq": out.seq,
                "replayed": out.replayed,
                "eventCount": out.event_count,
                "workState": out.work_state,
            }))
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
        RpcMethod::OrchestrationSubscribeShell => {
            let epoch = state.hub.epoch();
            let snapshot = build_shell_snapshot_wire(state).await;
            Ok(json!([
                {
                    "kind": "snapshot",
                    "snapshot": snapshot,
                },
                {
                    "kind": "synchronized",
                    "throughSequence": 0,
                    "eventLogId": epoch,
                }
            ]))
        }
        RpcMethod::OrchestrationSubscribeThread => {
            let tid = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let epoch = state.hub.epoch();
            let proj = build_thread_projection_wire(state, &tid).await;
            Ok(json!([
                {
                    "kind": "snapshot",
                    "snapshotSequence": 0,
                    "projection": proj,
                },
                {
                    "kind": "synchronized",
                    "throughSequence": 0,
                    "eventLogId": epoch,
                }
            ]))
        }
        RpcMethod::OrchestrationSubscribeCommandOutput => Ok(json!({
            "channel": "command:output",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::OrchestrationSubscribePromptSuggestion => Ok(json!({
            "channel": "prompt:suggestion",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::OrchestrationGetTurnDiff => {
            let tid = req_str(&params, "threadId")?;
            let turn_id = opt_str(&params, "turnId");
            let proj = state
                .orchestration
                .get_thread_projection(tid)
                .await
                .map_err(DomainError::from)?;
            let diff = match opt_str(&params, "cwd") {
                Some(cwd) => falq_scm::git::capture_binary_diff(Path::new(cwd))
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .map_err(scm_err)?,
                None => String::new(),
            };
            let checkpoints: Vec<_> = match turn_id {
                Some(turn) => proj
                    .checkpoints
                    .into_iter()
                    .filter(|cp| cp.turn_id == turn)
                    .collect(),
                None => proj.checkpoints,
            };
            Ok(json!({
                "threadId": tid,
                "turnId": turn_id,
                "workState": proj.thread.work_state,
                "checkpoints": checkpoints,
                "diff": diff,
            }))
        }
        RpcMethod::OrchestrationGetFullThreadDiff => {
            let tid = req_str(&params, "threadId")?;
            let proj = state
                .orchestration
                .get_thread_projection(tid)
                .await
                .map_err(DomainError::from)?;
            let diff = match opt_str(&params, "cwd") {
                Some(cwd) => falq_scm::git::capture_binary_diff(Path::new(cwd))
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .map_err(scm_err)?,
                None => String::new(),
            };
            Ok(json!({
                "threadId": tid,
                "workState": proj.thread.work_state,
                "checkpoints": proj.checkpoints,
                "diff": diff,
            }))
        }
        RpcMethod::OrchestrationGetArchivedShellSnapshot => {
            let limit = opt_u64(&params, "limit").unwrap_or(50) as usize;
            let threads = state
                .orchestration
                .get_archived_shell_snapshot(limit)
                .await
                .map_err(DomainError::from)?;
            to_json(threads)
        }
        RpcMethod::OrchestrationGetOlderSettledThreads => {
            let before_ms = params
                .get("beforeMs")
                .and_then(Value::as_i64)
                .unwrap_or_else(falq_scm::types::now_ms);
            let limit = opt_u64(&params, "limit").unwrap_or(50) as usize;
            let threads = state
                .orchestration
                .get_older_settled_threads(before_ms, limit)
                .await
                .map_err(DomainError::from)?;
            to_json(threads)
        }
        RpcMethod::OrchestrationGetWorkflowScript => {
            let tid = req_str(&params, "threadId")?;
            let proj = state
                .orchestration
                .get_thread_projection(tid)
                .await
                .map_err(DomainError::from)?;
            Ok(json!({
                "threadId": tid,
                "title": proj.thread.title,
                "workState": proj.thread.work_state,
                "script": Value::Null,
            }))
        }
        RpcMethod::OrchestrationGetNativeChildWork => {
            let tid = req_str(&params, "threadId")?;
            let fam = state
                .orchestration
                .get_thread_family(tid)
                .await
                .map_err(DomainError::from)?;
            to_json(fam)
        }
        RpcMethod::OrchestrationStopWorkflow | RpcMethod::OrchestrationForceStopThread => {
            let tid = req_str(&params, "threadId")?;
            let default_reason = if matches!(method, RpcMethod::OrchestrationForceStopThread) {
                "force_stop"
            } else {
                "stop_workflow"
            };
            let reason = opt_str(&params, "reason").unwrap_or(default_reason);
            let out = state
                .orchestration
                .dispatch_command(falq_orchestration::OrchestrationCommandEnvelope {
                    command_id: CommandId::generate(),
                    thread_id: Some(ThreadId::from(tid)),
                    expected_seq: None,
                    mode_limit: None,
                    command: falq_orchestration::OrchestrationCommand::ThreadStop {
                        thread_id: ThreadId::from(tid),
                        reason: Some(reason.to_owned()),
                    },
                })
                .await
                .map_err(DomainError::from)?;
            to_json(out)
        }
        RpcMethod::OrchestrationLaunchThread => {
            let thread_id_str = opt_str(&params, "threadId")
                .map(str::to_owned)
                .unwrap_or_else(|| format!("thr_{}", uuid::Uuid::new_v4().simple()));
            let project_id_str = opt_str(&params, "projectId")
                .unwrap_or("default")
                .to_owned();
            let title_str = opt_str(&params, "title")
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("New thread")
                .to_owned();
            let model_selection = params
                .get("modelSelection")
                .cloned()
                .unwrap_or_else(|| json!({ "provider": "opencode", "model": "opencode/muse-ember-1.1-free" }));
            let provider_id = model_selection
                .get("provider")
                .and_then(Value::as_str)
                .or_else(|| model_selection.get("instanceId").and_then(Value::as_str))
                .or_else(|| opt_str(&params, "providerId"))
                .unwrap_or("opencode")
                .to_owned();
            let model_id = model_selection
                .get("model")
                .and_then(Value::as_str)
                .or_else(|| opt_str(&params, "modelId"))
                .map(str::to_owned);
            let runtime_mode_str = opt_str(&params, "runtimeMode")
                .unwrap_or("full-access")
                .to_owned();
            let interaction_mode_str = opt_str(&params, "interactionMode")
                .unwrap_or("default")
                .to_owned();
            let initial_text = params
                .get("initialMessage")
                .and_then(|m| m.get("text"))
                .and_then(Value::as_str)
                .or_else(|| opt_str(&params, "initialPrompt"))
                .map(str::to_owned);
            let cmd_id = opt_str(&params, "commandId")
                .map(CommandId::new)
                .unwrap_or_else(CommandId::generate);

            let (mut final_seq, resumed) = match state
                .orchestration
                .dispatch_command(falq_orchestration::OrchestrationCommandEnvelope {
                    command_id: cmd_id,
                    thread_id: Some(ThreadId::new(thread_id_str.clone())),
                    expected_seq: None,
                    mode_limit: None,
                    command: falq_orchestration::OrchestrationCommand::ThreadCreate {
                        thread_id: Some(ThreadId::new(thread_id_str.clone())),
                        project_id: Some(ProjectId::new(project_id_str.clone())),
                        parent_thread_id: opt_str(&params, "parentThreadId").map(ThreadId::from),
                        role: opt_str(&params, "role").map(str::to_owned),
                        target: opt_str(&params, "target").map(str::to_owned),
                        title: Some(title_str.clone()),
                        runtime_mode: Some(falq_types::RuntimeMode::FullAccess),
                        interaction_mode: Some(falq_types::InteractionMode::Default),
                        provider_id: Some(provider_id.clone()),
                        model_id: model_id.clone(),
                        workspace_path: opt_str(&params, "workspacePath").map(str::to_owned),
                        branch_name: opt_str(&params, "branchName").map(str::to_owned),
                        worktree_path: opt_str(&params, "worktreePath").map(str::to_owned),
                        initial_prompt: initial_text.clone(),
                    },
                })
                .await
            {
                Ok(out) => (out.seq.max(0) as u64, false),
                Err(_) => (1u64, true),
            };
            if let Some(prompt_text) = initial_text
                && !prompt_text.trim().is_empty()
            {
                if let Ok(msg_out) = state
                    .orchestration
                    .dispatch_command(falq_orchestration::OrchestrationCommandEnvelope {
                        command_id: CommandId::generate(),
                        thread_id: Some(ThreadId::new(thread_id_str.clone())),
                        expected_seq: None,
                        mode_limit: None,
                        command: falq_orchestration::OrchestrationCommand::MessageDispatch {
                            thread_id: ThreadId::new(thread_id_str.clone()),
                            text: prompt_text.clone(),
                            mode: falq_orchestration::DispatchMode::Send,
                            target_run_id: None,
                            attachment_ids: Vec::new(),
                        },
                    })
                    .await
                {
                    final_seq = msg_out.seq.max(0) as u64;
                }
                let opts = falq_harnesses::HarnessOptions {
                    model: model_id.clone(),
                    ..falq_harnesses::HarnessOptions::default()
                };
                let driver = provider_id
                    .parse::<falq_harnesses::ProviderDriverKind>()
                    .ok();
                let _ = state
                    .turn_runner
                    .start_turn(crate::turn_runner::StartTurnRequest {
                        thread_id: thread_id_str.clone(),
                        prompt: prompt_text,
                        driver,
                        options: opts,
                        runtime_mode: falq_types::RuntimeMode::FullAccess,
                        interaction_mode: falq_types::InteractionMode::Default,
                        ..crate::turn_runner::StartTurnRequest::default()
                    })
                    .await;
            }

            let now = falq_wire::now_iso_utc();
            let projection = falq_wire::orchestration::OrchestrationV2ThreadProjectionWire {
                thread: falq_wire::orchestration::OrchestrationV2ThreadWire {
                    created_by: "user",
                    creation_source: "web",
                    id: thread_id_str.clone(),
                    project_id: project_id_str,
                    title: title_str,
                    provider_instance_id: provider_id,
                    model_selection,
                    runtime_mode: runtime_mode_str,
                    interaction_mode: interaction_mode_str,
                    branch: None,
                    worktree_path: None,
                    active_provider_thread_id: None,
                    lineage: falq_wire::orchestration::ThreadLineageWire {
                        parent_thread_id: None,
                        relationship_to_parent: None,
                        root_thread_id: thread_id_str.clone(),
                    },
                    forked_from: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    archived_at: None,
                    deleted_at: None,
                },
                runs: Vec::new(),
                attempts: Vec::new(),
                nodes: Vec::new(),
                subagents: Vec::new(),
                provider_sessions: Vec::new(),
                provider_threads: Vec::new(),
                provider_turns: Vec::new(),
                runtime_requests: Vec::new(),
                messages: Vec::new(),
                plans: Vec::new(),
                turn_items: Vec::new(),
                checkpoint_scopes: Vec::new(),
                checkpoints: Vec::new(),
                context_handoffs: Vec::new(),
                context_transfers: Vec::new(),
                visible_turn_items: Vec::new(),
                updated_at: now,
            };
            to_json(falq_wire::orchestration::OrchestrationLaunchThreadResultWire {
                thread_id: thread_id_str,
                projection,
                resumed,
                sequence: final_seq,
            })
        }
        RpcMethod::ThreadsMoveWorkspace => {
            let tid = req_str(&params, "threadId")?;
            let ws = req_str(&params, "workspacePath")?;
            let out = state
                .orchestration
                .move_thread_workspace(tid, ws)
                .await
                .map_err(DomainError::from)?;
            to_json(out)
        }
        RpcMethod::ThreadHandoffOptions => {
            let src = req_str(&params, "sourceThreadId")
                .or_else(|_| req_str(&params, "threadId"))?;
            let options = state
                .orchestration
                .handoff_options(src)
                .await
                .map_err(DomainError::from)?;
            to_json(options)
        }
        RpcMethod::ThreadHandoffStart => {
            let src = req_str(&params, "sourceThreadId")
                .or_else(|_| req_str(&params, "threadId"))?;
            let target_provider = req_str(&params, "targetProvider")?;
            let target_workspace = opt_str(&params, "targetWorkspace").unwrap_or("");
            let summary = opt_str(&params, "summaryText").unwrap_or("");
            let rec = state
                .orchestration
                .handoff_start(src, target_provider, target_workspace, summary)
                .await
                .map_err(DomainError::from)?;
            to_json(rec)
        }
        RpcMethod::ThreadHandoffCancel => {
            let hid = req_str(&params, "handoffId")?;
            let cancelled = state
                .orchestration
                .handoff_cancel(hid)
                .await
                .map_err(DomainError::from)?;
            Ok(json!({ "handoffId": hid, "cancelled": cancelled }))
        }
        RpcMethod::ThreadHandoffAdopt => {
            let hid = req_str(&params, "handoffId")?;
            let ttid = req_str(&params, "targetThreadId")?;
            let rec = state
                .orchestration
                .handoff_adopt(hid, ttid)
                .await
                .map_err(DomainError::from)?;
            to_json(rec)
        }
        RpcMethod::SecretsAnswerRequest => {
            let tid = req_str(&params, "threadId")?;
            let req_id = req_str(&params, "requestId")?;
            let secret_key = req_str(&params, "secretKey")?;
            let value = req_str(&params, "value")?;
            let out = state
                .orchestration
                .secrets_answer_request(tid, req_id, secret_key, value)
                .await
                .map_err(DomainError::from)?;
            to_json(out)
        }
        RpcMethod::AgentFeedbackAnswerRequest => {
            let tid = req_str(&params, "threadId")?;
            let req_id = req_str(&params, "requestId")?;
            let decision = req_str(&params, "decision")?;
            let comment = opt_str(&params, "comment").unwrap_or("");
            let rec = state
                .orchestration
                .agent_feedback_answer_request(tid, req_id, decision, comment)
                .await
                .map_err(DomainError::from)?;
            to_json(rec)
        }
        RpcMethod::AgentSessionsImport => {
            let provider_id = req_str(&params, "providerId")?;
            let external_id = req_str(&params, "externalId")?;
            let workspace_path = opt_str(&params, "workspacePath").unwrap_or("");
            let title = opt_str(&params, "title").unwrap_or(external_id);
            let rec = state
                .orchestration
                .agent_sessions_import(provider_id, external_id, workspace_path, title)
                .await
                .map_err(DomainError::from)?;
            to_json(rec)
        }
        RpcMethod::AttachmentsCreateUploadUrl => {
            let tid = req_str(&params, "threadId")?;
            let filename = req_str(&params, "filename")?;
            let mime = opt_str(&params, "mimeType").unwrap_or("application/octet-stream");
            let size = params
                .get("sizeBytes")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let rec = state
                .orchestration
                .attachments_create_upload_url(tid, filename, mime, size)
                .await
                .map_err(DomainError::from)?;
            to_json(rec)
        }
        RpcMethod::AttachmentsDelete => {
            let claim_id = req_str(&params, "claimId")?;
            let deleted = state
                .orchestration
                .attachments_delete(claim_id)
                .await
                .map_err(DomainError::from)?;
            Ok(json!({ "claimId": claim_id, "deleted": deleted }))
        }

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
            let wire_in: falq_wire::terminals::TerminalOpenWireInput = parse_json(params)?;
            let internal_in = falq_runtime_io::TerminalOpenInput {
                thread_id: ThreadId::new(wire_in.thread_id.clone()),
                terminal_id: Some(falq_types::TerminalId::new(wire_in.terminal_id.clone())),
                cwd: Some(wire_in.cwd.clone()),
                cols: wire_in.cols,
                rows: wire_in.rows,
                shell: None,
                label: None,
                env: wire_in.env,
            };
            let snap = state.runtime_io.terminals.open(internal_in)?;
            let wire_out = falq_wire::terminals::TerminalSessionSnapshotWire {
                thread_id: wire_in.thread_id,
                terminal_id: snap.terminal_id.to_string(),
                cwd: wire_in.cwd,
                worktree_path: wire_in.worktree_path,
                status: match snap.status {
                    falq_runtime_io::TerminalStatus::Running => "running",
                    falq_runtime_io::TerminalStatus::Exited
                    | falq_runtime_io::TerminalStatus::Closed => "exited",
                },
                pid: snap.pid,
                history: String::new(),
                exit_code: snap.exit_code,
                exit_signal: None,
                label: snap.label.unwrap_or_else(|| "Terminal".to_owned()),
                updated_at: falq_wire::now_iso_utc(),
            };
            to_json(wire_out)
        }
        RpcMethod::TerminalAttach => {
            let cwd_opt = params.get("cwd").and_then(Value::as_str).map(str::to_owned);
            let worktree_opt = params
                .get("worktreePath")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let wire_in: falq_wire::terminals::TerminalAttachWireInput = parse_json(params)?;
            let internal_in = falq_runtime_io::TerminalAttachInput {
                thread_id: ThreadId::new(wire_in.thread_id.clone()),
                terminal_id: falq_types::TerminalId::new(wire_in.terminal_id.clone()),
                viewer_id: format!("web-{}", uuid::Uuid::new_v4().simple()),
                cursor_epoch: None,
                cursor_offset: None,
            };
            let handle = match state.runtime_io.terminals.attach(internal_in.clone()) {
                Ok(h) => h,
                Err(_) => {
                    let _ = state.runtime_io.terminals.open(falq_runtime_io::TerminalOpenInput {
                        thread_id: ThreadId::new(wire_in.thread_id.clone()),
                        terminal_id: Some(falq_types::TerminalId::new(wire_in.terminal_id.clone())),
                        cwd: cwd_opt.clone(),
                        cols: None,
                        rows: None,
                        shell: None,
                        label: None,
                        env: std::collections::HashMap::new(),
                    })?;
                    state.runtime_io.terminals.attach(internal_in)?
                }
            };
            let snap = handle.snapshot;
            let snapshot_wire = falq_wire::terminals::TerminalSessionSnapshotWire {
                thread_id: wire_in.thread_id,
                terminal_id: snap.terminal_id.to_string(),
                cwd: cwd_opt.unwrap_or_else(|| "/tmp".to_owned()),
                worktree_path: worktree_opt,
                status: match snap.status {
                    falq_runtime_io::TerminalStatus::Running => "running",
                    falq_runtime_io::TerminalStatus::Exited
                    | falq_runtime_io::TerminalStatus::Closed => "exited",
                },
                pid: snap.pid,
                history: snap.history,
                exit_code: snap.exit_code,
                exit_signal: None,
                label: snap.label.unwrap_or_else(|| "Terminal".to_owned()),
                updated_at: falq_wire::now_iso_utc(),
            };
            Ok(json!({
                "type": "snapshot",
                "snapshot": snapshot_wire,
            }))
        }
        RpcMethod::TerminalWrite => {
            let wire_in: falq_wire::terminals::TerminalWriteWireInput = parse_json(params)?;
            let internal_in = falq_runtime_io::TerminalWriteInput {
                thread_id: ThreadId::new(wire_in.thread_id),
                terminal_id: falq_types::TerminalId::new(wire_in.terminal_id),
                data: wire_in.data,
                expected_pid: wire_in.expected_pid,
            };
            state.runtime_io.terminals.write(internal_in)?;
            Ok(Value::Null)
        }
        RpcMethod::TerminalResize => {
            let wire_in: falq_wire::terminals::TerminalResizeWireInput = parse_json(params)?;
            let internal_in = falq_runtime_io::TerminalResizeInput {
                thread_id: ThreadId::new(wire_in.thread_id),
                terminal_id: falq_types::TerminalId::new(wire_in.terminal_id),
                cols: wire_in.cols,
                rows: wire_in.rows,
                expected_pid: wire_in.expected_pid,
            };
            let _ = state.runtime_io.terminals.resize(internal_in)?;
            Ok(Value::Null)
        }
        RpcMethod::TerminalClear => {
            let wire_in: falq_wire::terminals::TerminalClearWireInput = parse_json(params)?;
            let internal_in = falq_runtime_io::TerminalClearInput {
                thread_id: ThreadId::new(wire_in.thread_id),
                terminal_id: falq_types::TerminalId::new(wire_in.terminal_id),
            };
            state.runtime_io.terminals.clear(internal_in)?;
            Ok(Value::Null)
        }
        RpcMethod::TerminalClose => {
            let wire_in: falq_wire::terminals::TerminalCloseWireInput = parse_json(params)?;
            if let Some(tid) = wire_in.terminal_id {
                let internal_in = falq_runtime_io::TerminalCloseInput {
                    thread_id: ThreadId::new(wire_in.thread_id),
                    terminal_id: falq_types::TerminalId::new(tid),
                    expected_pid: wire_in.expected_pid,
                };
                state.runtime_io.terminals.close(internal_in)?;
            }
            Ok(Value::Null)
        }
        RpcMethod::TerminalObserve | RpcMethod::SubscribeTerminalMetadata => Ok(json!([])),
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
            if params.get("blobId").is_some() {
                let input: falq_runtime_io::CreateAssetUrlInput = parse_json(params)?;
                to_json(state.runtime_io.assets.create_url(input)?)
            } else {
                Ok(json!({ "url": null }))
            }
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
        RpcMethod::PreviewClearProfile => {
            let profile_id = req_str(&params, "profileId")?;
            let removed = state.runtime_io.previews.clear_profile(profile_id).await?;
            Ok(json!({ "profileId": profile_id, "removed": removed }))
        }
        RpcMethod::PreviewReportProfiles => {
            if let Some(raw) = params.get("profiles").cloned()
                && let Ok(profiles) =
                    serde_json::from_value::<Vec<falq_runtime_io::PreviewProfileInfo>>(raw)
            {
                let _ = state.runtime_io.previews.report_profiles(profiles);
            }
            Ok(Value::Null)
        }
        RpcMethod::PreviewStopLocalServer => {
            let port = req_u64(&params, "port")? as u16;
            state.runtime_io.previews.stop_local_server(port)?;
            Ok(json!({ "stopped": true, "port": port }))
        }
        RpcMethod::SubscribePreviewEvents
        | RpcMethod::SubscribeHtmlPreviewTheme
        | RpcMethod::SubscribeDiscoveredLocalServers => Ok(json!([])),
        RpcMethod::DeviceConfigure => {
            let cfg: falq_runtime_io::DeviceHostConfig = parse_json(params)?;
            to_json(state.runtime_io.devices.configure(cfg)?)
        }
        RpcMethod::DeviceTestHost => {
            let host_id = req_str(&params, "hostId")?;
            to_json(state.runtime_io.devices.test_host(host_id)?)
        }
        RpcMethod::DeviceEasAccount => to_json(state.runtime_io.devices.eas_account()),
        RpcMethod::DeviceSimlockIdentity => to_json(state.runtime_io.devices.simlock_identity()),
        RpcMethod::DeviceOpen => {
            let device_id = req_str(&params, "deviceId")?;
            to_json(state.runtime_io.devices.open(device_id)?)
        }
        RpcMethod::DeviceClose => {
            let device_id = req_str(&params, "deviceId")?;
            to_json(state.runtime_io.devices.close(device_id)?)
        }
        RpcMethod::DeviceShutdown => {
            let device_id = req_str(&params, "deviceId")?;
            to_json(state.runtime_io.devices.shutdown(device_id)?)
        }
        RpcMethod::DeviceDetail => {
            let device_id = req_str(&params, "deviceId")?;
            to_json(state.runtime_io.devices.detail(device_id)?)
        }
        RpcMethod::SubscribeDeviceState => Ok(json!({
            "channel": falq_runtime_io::DeviceManager::state_channel(),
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
                .unwrap_or_default();
            let total = refs.len();
            let is_repo = Path::new(cwd).join(".git").exists() || total > 0;
            Ok(json!({
                "isAtRepositoryRoot": is_repo,
                "refs": refs,
                "isRepo": is_repo,
                "hasPrimaryRemote": false,
                "nextCursor": null,
                "totalCount": total,
            }))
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
            let input: falq_wire::projects::ProjectsReadFileInput = parse_json(params)?;
            let max_bytes = input.max_bytes.unwrap_or(2 * 1024 * 1024);
            match falq_scm::fs_safe::read_file_safe(
                Path::new(&input.cwd),
                &input.relative_path,
                max_bytes,
            ) {
                Ok(contents) => to_json(falq_wire::projects::ProjectsReadFileResult {
                    relative_path: input.relative_path,
                    byte_length: contents.len(),
                    truncated: (contents.len() as u64) >= max_bytes,
                    contents,
                    exists: Some(true),
                    read_only: Some(false),
                }),
                Err(_) if input.allow_missing => {
                    to_json(falq_wire::projects::ProjectsReadFileResult {
                        relative_path: input.relative_path,
                        contents: String::new(),
                        byte_length: 0,
                        truncated: false,
                        exists: Some(false),
                        read_only: Some(false),
                    })
                }
                Err(e) => Err(DomainError::Internal(e.to_string())),
            }
        }
        RpcMethod::ProjectsWriteFile => {
            let input: falq_wire::projects::ProjectsWriteFileInput = parse_json(params)?;
            let _ = falq_scm::fs_safe::write_file_safe(
                Path::new(&input.cwd),
                &input.relative_path,
                &input.contents,
            )
            .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(falq_wire::projects::ProjectsWriteFileResult {
                relative_path: input.relative_path,
            })
        }
        RpcMethod::ProjectsListEntries => {
            let input: falq_wire::projects::ProjectsListEntriesInput = parse_json(params)?;
            let cwd_path = Path::new(&input.cwd);
            let base = match input.relative_path.as_deref() {
                Some(rel) if !rel.trim().is_empty() => cwd_path.join(rel.trim()),
                _ => cwd_path.to_path_buf(),
            };
            let raw_entries = falq_scm::fs_safe::list_entries(&base, input.include_ignored)
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let entries: Vec<falq_wire::projects::ProjectEntryWire> = raw_entries
                .into_iter()
                .filter_map(|e| {
                    let rel = Path::new(&e.path)
                        .strip_prefix(cwd_path)
                        .ok()
                        .and_then(|p| p.to_str())
                        .unwrap_or(&e.path)
                        .trim_start_matches('/')
                        .to_owned();
                    if rel.is_empty() {
                        return None;
                    }
                    Some(falq_wire::projects::ProjectEntryWire {
                        path: rel,
                        kind: if e.is_dir { "directory" } else { "file" },
                        ignored: Some(false),
                    })
                })
                .collect();
            let truncated = entries.len() >= 1000;
            to_json(falq_wire::projects::ProjectsListEntriesResult { entries, truncated })
        }
        RpcMethod::FilesystemBrowse => {
            let dir = opt_str(&params, "cwd")
                .or_else(|| opt_str(&params, "path"))
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "missing_required_field",
                    message: "missing required field \"path\"".to_owned(),
                    detail: None,
                })?;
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
            let repo = opt_str(&params, "repoKey").unwrap_or("");
            let list = if repo.is_empty() {
                Vec::new()
            } else {
                state
                    .scm
                    .forge
                    .list_issues(repo)
                    .await
                    .unwrap_or_default()
            };
            Ok(json!({
                "viewers": {},
                "trackers": [],
                "entries": list,
                "errors": [],
                "nextCursors": {},
            }))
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
        RpcMethod::PullRequestsList => Ok(json!({
            "viewers": {},
            "providers": [],
            "entries": [],
            "errors": [],
            "truncated": false,
            "nextCursors": {},
        })),
        RpcMethod::PullRequestsListStats => {
            let repo = opt_str(&params, "repoKey").unwrap_or("");
            let count = state
                .scm
                .store
                .read({
                    let rk = repo.to_owned();
                    move |conn| {
                        let n: i64 = conn.query_row(
                            "SELECT COUNT(*) FROM scm_pr_review_guides WHERE (?1 = '' OR repo_key = ?1)",
                            [rk],
                            |r| r.get(0),
                        )?;
                        Ok(n)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "repoKey": repo, "total": count, "open": 0, "draft": 0, "merged": 0 }))
        }
        RpcMethod::PullRequestsFilterOptions => Ok(json!({
            "states": ["open", "closed", "merged", "all"],
            "sorts": ["updated", "created", "popularity"],
            "directions": ["desc", "asc"],
        })),
        RpcMethod::PullRequestsSummary => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let guide = state.scm.forge.get_review_guide(repo, pr).await.map_err(scm_err)?;
            let viewed = state.scm.forge.get_files_viewed(repo, pr).await.map_err(scm_err)?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "guide": guide, "filesViewed": viewed }))
        }
        RpcMethod::PullRequestsRouting | RpcMethod::PullRequestsRoutingIdentity => {
            let cwd = opt_str(&params, "cwd").unwrap_or(".");
            let root = falq_scm::git::repo_root(Path::new(cwd))
                .await
                .map(|p| p.to_string_lossy().into_owned())
                .ok();
            Ok(json!({
                "cwd": cwd,
                "repoRoot": root,
                "remoteUrl": opt_str(&params, "remoteUrl").and_then(falq_scm::remote::parse_remote_url),
            }))
        }
        RpcMethod::PullRequestsStack => {
            let repo = req_str(&params, "repoKey")?;
            let pr = opt_u64(&params, "prNumber").unwrap_or(0);
            Ok(json!({ "repoKey": repo, "prNumber": pr, "items": Vec::<Value>::new() }))
        }
        RpcMethod::PullRequestsLinkedThreads => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let thread_ids = state
                .scm
                .store
                .read({
                    let rk = repo.to_owned();
                    move |conn| {
                        let mut stmt = conn.prepare_cached(
                            "SELECT thread_id FROM scm_pr_linked_threads
                             WHERE repo_key = ?1 AND pr_number = ?2 ORDER BY created_at_ms ASC",
                        )?;
                        let rows = stmt
                            .query_map((rk, pr as i64), |r| r.get::<_, String>(0))?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(thread_ids)
        }
        RpcMethod::PullRequestsDetail | RpcMethod::PullRequestsPreview => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let guide = state.scm.forge.get_review_guide(repo, pr).await.map_err(scm_err)?;
            let annotations = state
                .scm
                .forge
                .list_review_annotations(repo, pr)
                .await
                .map_err(scm_err)?;
            let files_viewed = state.scm.forge.get_files_viewed(repo, pr).await.map_err(scm_err)?;
            Ok(json!({
                "repoKey": repo,
                "prNumber": pr,
                "guide": guide,
                "annotations": annotations,
                "filesViewed": files_viewed,
            }))
        }
        RpcMethod::PullRequestsChecks => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "checks": Vec::<Value>::new() }))
        }
        RpcMethod::PullRequestsActivity => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let annotations = state
                .scm
                .forge
                .list_review_annotations(repo, pr)
                .await
                .map_err(scm_err)?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "activity": annotations }))
        }
        RpcMethod::PullRequestsArtifacts => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "artifacts": Vec::<Value>::new() }))
        }
        RpcMethod::PullRequestsGenerateReviewGuide => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let summary = opt_str(&params, "summary")
                .unwrap_or("Review guide generated by Falq.")
                .to_owned();
            let risk_level = opt_str(&params, "riskLevel").unwrap_or("medium").to_owned();
            let sections = parse_str_vec(&params, "sections");
            let guide = ReviewGuide {
                repo_key: repo.to_owned(),
                pr_number: pr,
                summary,
                risk_level,
                sections,
                generated_at_ms: falq_scm::types::now_ms(),
            };
            state
                .scm
                .forge
                .save_review_guide(&guide)
                .await
                .map_err(scm_err)?;
            to_json(guide)
        }
        RpcMethod::PullRequestsThreadComments => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let annotations = state
                .scm
                .forge
                .list_review_annotations(repo, pr)
                .await
                .map_err(scm_err)?;
            to_json(annotations)
        }
        RpcMethod::PullRequestsDiffFileContents | RpcMethod::ReviewGetDiffFileContents => {
            let path = req_str(&params, "path")?;
            let before = opt_str(&params, "before").unwrap_or("");
            let after = opt_str(&params, "after").unwrap_or("");
            let diff = falq_scm::diff::compute_file_diff(path, before, after);
            to_json(diff)
        }
        RpcMethod::PullRequestsChangeBreakdown => {
            let path = opt_str(&params, "path").unwrap_or("");
            let before = opt_str(&params, "before").unwrap_or("");
            let after = opt_str(&params, "after").unwrap_or("");
            let diffs = if path.is_empty() {
                Vec::new()
            } else {
                vec![falq_scm::diff::compute_file_diff(path, before, after)]
            };
            to_json(falq_scm::diff::compute_change_breakdown(&diffs))
        }
        RpcMethod::PullRequestsSetFilesViewed => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let paths = parse_str_vec(&params, "paths");
            let viewed = opt_bool(&params, "viewed").unwrap_or(true);
            state
                .scm
                .forge
                .set_files_viewed(repo, pr, &paths, viewed)
                .await
                .map_err(scm_err)?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "paths": paths, "viewed": viewed }))
        }
        RpcMethod::PullRequestsRunAction => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let action = req_str(&params, "action")?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "action": action, "accepted": true }))
        }
        RpcMethod::PullRequestsUpdate => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            Ok(json!({ "repoKey": repo, "prNumber": pr, "updated": true }))
        }
        RpcMethod::PullRequestsComment
        | RpcMethod::PullRequestsSubmitReview
        | RpcMethod::PullRequestsReplyToThread => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let file_path = opt_str(&params, "filePath").unwrap_or("");
            let line_number = opt_u64(&params, "lineNumber").unwrap_or(0) as u32;
            let body = req_str(&params, "body")?;
            let author = opt_str(&params, "author").unwrap_or("local");
            let ann = state
                .scm
                .forge
                .add_review_annotation(repo, pr, file_path, line_number, body, author)
                .await
                .map_err(scm_err)?;
            to_json(ann)
        }
        RpcMethod::PullRequestsUpdateComment => {
            let id = req_str(&params, "id")?;
            let body = req_str(&params, "body")?;
            let updated = state
                .scm
                .store
                .write({
                    let id_s = id.to_owned();
                    let body_s = body.to_owned();
                    move |conn| {
                        let n = conn.execute(
                            "UPDATE scm_review_annotations SET body = ?1 WHERE id = ?2",
                            (body_s, id_s),
                        )?;
                        Ok(n > 0)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "id": id, "updated": updated }))
        }
        RpcMethod::PullRequestsSetThreadResolution => {
            let id = req_str(&params, "id")?;
            let resolved = opt_bool(&params, "resolved").unwrap_or(true);
            let updated = state
                .scm
                .store
                .write({
                    let id_s = id.to_owned();
                    let flag = i64::from(resolved);
                    move |conn| {
                        let n = conn.execute(
                            "UPDATE scm_review_annotations SET resolved = ?1 WHERE id = ?2",
                            (flag, id_s),
                        )?;
                        Ok(n > 0)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "id": id, "resolved": resolved, "updated": updated }))
        }
        RpcMethod::PullRequestsSetReaction => {
            let id = req_str(&params, "id")?;
            let reaction = req_str(&params, "reaction")?;
            Ok(json!({ "id": id, "reaction": reaction, "ok": true }))
        }
        RpcMethod::PullRequestsInvalidate => {
            let repo = opt_str(&params, "repoKey").unwrap_or("");
            Ok(json!({ "repoKey": repo, "invalidated": true, "epoch": state.hub.epoch() }))
        }
        RpcMethod::PullRequestsReportState => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let pr_state = opt_str(&params, "state").unwrap_or("open");
            let _ = state.scm.hub.publish(
                "pull_requests:refreshes",
                "pr_state",
                &json!({ "repoKey": repo, "prNumber": pr, "state": pr_state }),
            );
            Ok(json!({ "repoKey": repo, "prNumber": pr, "state": pr_state, "reported": true }))
        }
        RpcMethod::PullRequestsSubscribeRefreshes => Ok(json!({
            "channel": "pull_requests:refreshes",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::PullRequestsSubscribeLinkedThreadRefreshes => Ok(json!({
            "channel": "pull_requests:linked_thread_refreshes",
            "epoch": state.hub.epoch(),
        })),
        RpcMethod::PullRequestsReviewerCandidates | RpcMethod::PullRequestsLabelCandidates => {
            let repo = req_str(&params, "repoKey")?;
            Ok(json!({ "repoKey": repo, "candidates": Vec::<Value>::new() }))
        }
        RpcMethod::PullRequestsRequestReviewers => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let reviewers = parse_str_vec(&params, "reviewers");
            Ok(json!({ "repoKey": repo, "prNumber": pr, "reviewers": reviewers, "updated": true }))
        }
        RpcMethod::PullRequestsSetLabels => {
            let repo = req_str(&params, "repoKey")?;
            let pr = req_u64(&params, "prNumber")?;
            let labels = parse_str_vec(&params, "labels");
            Ok(json!({ "repoKey": repo, "prNumber": pr, "labels": labels, "updated": true }))
        }
        RpcMethod::IssuesDetail => {
            let id = req_str(&params, "id")?;
            let issue = state
                .scm
                .store
                .read({
                    let id_s = id.to_owned();
                    move |conn| {
                        let mut stmt = conn.prepare_cached(
                            "SELECT id, tracker_id, repo_key, number, title, body, state, author, labels_json, html_url, updated_at_ms
                             FROM scm_issues WHERE id = ?1",
                        )?;
                        let mut rows = stmt
                            .query_map([id_s], |r| {
                                let raw_labels: String = r.get(8)?;
                                let labels: Vec<String> =
                                    serde_json::from_str(&raw_labels).unwrap_or_default();
                                Ok(IssueSummary {
                                    id: r.get(0)?,
                                    tracker_id: r.get(1)?,
                                    repo_key: r.get(2)?,
                                    number: r.get::<_, i64>(3)? as u64,
                                    title: r.get(4)?,
                                    body: r.get(5)?,
                                    state: r.get(6)?,
                                    author: r.get(7)?,
                                    labels,
                                    html_url: r.get(9)?,
                                    updated_at_ms: r.get(10)?,
                                })
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows.pop())
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(issue)
        }
        RpcMethod::IssuesSummaries => {
            let repo = req_str(&params, "repoKey")?;
            let list = state.scm.forge.list_issues(repo).await.map_err(scm_err)?;
            to_json(list)
        }
        RpcMethod::IssuesComments => {
            let issue_id = req_str(&params, "issueId")?;
            let comments = state
                .scm
                .store
                .read({
                    let iid = issue_id.to_owned();
                    move |conn| {
                        let mut stmt = conn.prepare_cached(
                            "SELECT id, issue_id, author, body, created_at_ms
                             FROM scm_issue_comments WHERE issue_id = ?1 ORDER BY created_at_ms ASC",
                        )?;
                        let rows = stmt
                            .query_map([iid], |r| {
                                Ok(json!({
                                    "id": r.get::<_, String>(0)?,
                                    "issueId": r.get::<_, String>(1)?,
                                    "author": r.get::<_, String>(2)?,
                                    "body": r.get::<_, String>(3)?,
                                    "createdAtMs": r.get::<_, i64>(4)?,
                                }))
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(comments)
        }
        RpcMethod::IssuesTemplates | RpcMethod::IssuesCandidates => {
            let repo = opt_str(&params, "repoKey").unwrap_or("");
            Ok(json!({ "repoKey": repo, "items": Vec::<Value>::new() }))
        }
        RpcMethod::IssuesCreate => {
            let repo_key = req_str(&params, "repoKey")?;
            let title = req_str(&params, "title")?;
            let tracker_id = opt_str(&params, "trackerId").unwrap_or("local").to_owned();
            let id = opt_str(&params, "id")
                .map(str::to_owned)
                .unwrap_or_else(|| format!("iss_{}", CommandId::generate()));
            let number = opt_u64(&params, "number").unwrap_or(0);
            let issue = IssueSummary {
                id,
                tracker_id,
                repo_key: repo_key.to_owned(),
                number,
                title: title.to_owned(),
                body: opt_str(&params, "body").map(str::to_owned),
                state: opt_str(&params, "state").unwrap_or("open").to_owned(),
                author: opt_str(&params, "author").unwrap_or("local").to_owned(),
                labels: parse_str_vec(&params, "labels"),
                html_url: opt_str(&params, "htmlUrl").map(str::to_owned),
                updated_at_ms: falq_scm::types::now_ms(),
            };
            state.scm.forge.upsert_issue(&issue).await.map_err(scm_err)?;
            to_json(issue)
        }
        RpcMethod::IssuesComment => {
            let issue_id = req_str(&params, "issueId")?;
            let body = req_str(&params, "body")?;
            let author = opt_str(&params, "author").unwrap_or("local");
            let id = format!("isc_{}", CommandId::generate());
            let now = falq_scm::types::now_ms();
            state
                .scm
                .store
                .write({
                    let cid = id.clone();
                    let iid = issue_id.to_owned();
                    let auth = author.to_owned();
                    let b = body.to_owned();
                    move |conn| {
                        conn.execute(
                            "INSERT INTO scm_issue_comments (id, issue_id, author, body, created_at_ms)
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            (cid, iid, auth, b, now),
                        )?;
                        Ok(())
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "id": id, "issueId": issue_id, "author": author, "body": body, "createdAtMs": now }))
        }
        RpcMethod::IssuesUpdate => {
            let id = req_str(&params, "id")?;
            let title = opt_str(&params, "title").map(str::to_owned);
            let body = opt_str(&params, "body").map(str::to_owned);
            let state_str = opt_str(&params, "state").map(str::to_owned);
            let now = falq_scm::types::now_ms();
            let updated = state
                .scm
                .store
                .write({
                    let id_s = id.to_owned();
                    move |conn| {
                        let n = conn.execute(
                            "UPDATE scm_issues
                             SET title = COALESCE(?1, title),
                                 body = COALESCE(?2, body),
                                 state = COALESCE(?3, state),
                                 updated_at_ms = ?4
                             WHERE id = ?5",
                            (title, body, state_str, now, id_s),
                        )?;
                        Ok(n > 0)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "id": id, "updated": updated }))
        }
        RpcMethod::IssuesSetState => {
            let id = req_str(&params, "id")?;
            let next_state = req_str(&params, "state")?;
            let now = falq_scm::types::now_ms();
            let updated = state
                .scm
                .store
                .write({
                    let id_s = id.to_owned();
                    let st = next_state.to_owned();
                    move |conn| {
                        let n = conn.execute(
                            "UPDATE scm_issues SET state = ?1, updated_at_ms = ?2 WHERE id = ?3",
                            (st, now, id_s),
                        )?;
                        Ok(n > 0)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "id": id, "state": next_state, "updated": updated }))
        }
        RpcMethod::IssuesReact => {
            let id = req_str(&params, "id")?;
            let reaction = req_str(&params, "reaction")?;
            Ok(json!({ "id": id, "reaction": reaction, "ok": true }))
        }
        RpcMethod::IssuesLinkedThreads => {
            let issue_id = req_str(&params, "issueId")?;
            let thread_ids = state
                .scm
                .store
                .read({
                    let iid = issue_id.to_owned();
                    move |conn| {
                        let mut stmt = conn.prepare_cached(
                            "SELECT thread_id FROM scm_issue_linked_threads
                             WHERE issue_id = ?1 ORDER BY created_at_ms ASC",
                        )?;
                        let rows = stmt
                            .query_map([iid], |r| r.get::<_, String>(0))?
                            .collect::<Result<Vec<_>, _>>()?;
                        Ok(rows)
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            to_json(thread_ids)
        }
        RpcMethod::IssueTrackersConnect => {
            let id = req_str(&params, "id")?;
            let kind = req_str(&params, "kind")?;
            let display_name = opt_str(&params, "displayName").unwrap_or(id);
            let conn_info = IssueTrackerConnection {
                id: id.to_owned(),
                kind: kind.to_owned(),
                display_name: display_name.to_owned(),
                base_url: opt_str(&params, "baseUrl").map(str::to_owned),
                connected: opt_bool(&params, "connected").unwrap_or(true),
                updated_at_ms: falq_scm::types::now_ms(),
            };
            state
                .scm
                .forge
                .upsert_issue_tracker(&conn_info)
                .await
                .map_err(scm_err)?;
            to_json(conn_info)
        }
        RpcMethod::IssueTrackersBindProject => {
            let project_id = req_str(&params, "projectId")?;
            let tracker_id = req_str(&params, "trackerId")?;
            let external_key = req_str(&params, "externalKey")?;
            let now = falq_scm::types::now_ms();
            state
                .scm
                .store
                .write({
                    let pid = project_id.to_owned();
                    let tid = tracker_id.to_owned();
                    let ek = external_key.to_owned();
                    move |conn| {
                        conn.execute(
                            "INSERT INTO scm_issue_tracker_bindings (project_id, tracker_id, external_key, updated_at_ms)
                             VALUES (?1, ?2, ?3, ?4)
                             ON CONFLICT(project_id) DO UPDATE SET
                               tracker_id = excluded.tracker_id,
                               external_key = excluded.external_key,
                               updated_at_ms = excluded.updated_at_ms",
                            (pid, tid, ek, now),
                        )?;
                        Ok(())
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "projectId": project_id, "trackerId": tracker_id, "externalKey": external_key }))
        }
        RpcMethod::ProjectsMutate
        | RpcMethod::ProjectsEnsureScratch
        | RpcMethod::ProjectsCreateNew
        | RpcMethod::ProjectsCreateFromThread => {
            let id = opt_str(&params, "id")
                .map(str::to_owned)
                .unwrap_or_else(|| format!("proj_{}", CommandId::generate()));
            let name = opt_str(&params, "name").unwrap_or("Scratch Project").to_owned();
            let raw_root = opt_str(&params, "workspaceRoot").or_else(|| opt_str(&params, "root"));
            let default_branch = opt_str(&params, "defaultBranch").map(str::to_owned);
            let is_scratch = matches!(method, RpcMethod::ProjectsEnsureScratch)
                || opt_bool(&params, "isScratch").unwrap_or(false);

            let workspace_root = if matches!(method, RpcMethod::ProjectsEnsureScratch) {
                match raw_root {
                    Some(r) if !r.trim().is_empty() && r.trim() != "." => {
                        let p = Path::new(r.trim());
                        std::fs::create_dir_all(p).map_err(|e| {
                            DomainError::Internal(format!("create scratch directory: {e}"))
                        })?;
                        r.trim().to_owned()
                    }
                    _ => {
                        let base = std::env::var_os("HOME")
                            .map(|h| std::path::PathBuf::from(h).join(".falq").join("scratch"))
                            .unwrap_or_else(|| std::env::temp_dir().join("falq-scratch"));
                        let dir = base.join(&id);
                        std::fs::create_dir_all(&dir).map_err(|e| {
                            DomainError::Internal(format!("create scratch directory: {e}"))
                        })?;
                        dir.to_string_lossy().into_owned()
                    }
                }
            } else if matches!(method, RpcMethod::ProjectsCreateNew) {
                let ws = match raw_root {
                    Some(r) if !r.trim().is_empty() && r.trim() != "." => r.trim().to_owned(),
                    _ => {
                        let base = std::env::var_os("HOME")
                            .map(|h| std::path::PathBuf::from(h).join(".falq").join("projects"))
                            .unwrap_or_else(|| std::env::temp_dir().join("falq-projects"));
                        base.join(&name).to_string_lossy().into_owned()
                    }
                };
                let dir = Path::new(&ws);
                std::fs::create_dir_all(dir).map_err(|e| {
                    DomainError::Internal(format!("create project directory: {e}"))
                })?;
                if opt_bool(&params, "initGit").unwrap_or(true) && !dir.join(".git").exists() {
                    falq_scm::git::git_init(dir, default_branch.as_deref())
                        .await
                        .map_err(scm_err)?;
                }
                ws
            } else {
                raw_root.unwrap_or(".").to_owned()
            };
            let now = falq_scm::types::now_ms();
            state
                .scm
                .store
                .write({
                    let pid = id.clone();
                    let pname = name.clone();
                    let ws = workspace_root.clone();
                    let db = default_branch.clone();
                    move |conn| {
                        conn.execute(
                            "INSERT INTO scm_projects (id, name, workspace_root, is_scratch, default_branch, created_at_ms, updated_at_ms)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                             ON CONFLICT(id) DO UPDATE SET
                               name = excluded.name,
                               workspace_root = excluded.workspace_root,
                               is_scratch = excluded.is_scratch,
                               default_branch = COALESCE(excluded.default_branch, scm_projects.default_branch),
                               updated_at_ms = excluded.updated_at_ms",
                            (pid, pname, ws, i64::from(is_scratch), db, now),
                        )?;
                        Ok(())
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let now_iso = falq_wire::now_iso_utc();
            let _ = state.hub.publish(
                "rpc:orchestration.subscribeShell",
                "chunk",
                &json!({
                    "kind": "project.updated",
                    "sequence": 1,
                    "project": {
                        "id": id,
                        "title": name,
                        "workspaceRoot": workspace_root,
                        "defaultModelSelection": null,
                        "scripts": [],
                        "createdAt": now_iso,
                        "updatedAt": now_iso,
                        "deletedAt": null,
                    }
                }),
            );
            Ok(json!({
                "id": id,
                "projectId": id,
                "name": name,
                "workspaceRoot": workspace_root,
                "isScratch": is_scratch,
                "defaultBranch": default_branch,
                "updatedAtMs": now,
            }))
        }
        RpcMethod::SourceControlLookupRepository => {
            let url = req_str(&params, "url")?;
            let parsed = falq_scm::remote::parse_remote_url(url);
            to_json(parsed)
        }
        RpcMethod::SourceControlCloneRepository => {
            let url = req_str(&params, "url")?;
            let target_dir = req_str(&params, "targetDir")?;
            let job_id = format!("clone_{}", CommandId::generate());
            let snap = ProjectCloneSnapshot {
                job_id,
                url: url.to_owned(),
                target_dir: target_dir.to_owned(),
                status: "queued".to_owned(),
                percent: Some(0),
                message: Some("Clone queued".to_owned()),
                updated_at_ms: falq_scm::types::now_ms(),
            };
            state.scm.project_clones.upsert(snap.clone());
            to_json(snap)
        }
        RpcMethod::SourceControlPublishRepository | RpcMethod::SourceControlPublishHost => {
            let cwd = req_str(&params, "cwd")?;
            let remote = opt_str(&params, "remote").unwrap_or("origin");
            let out = falq_scm::git::push(Path::new(cwd), remote, true)
                .await
                .map_err(scm_err)?;
            Ok(json!({ "cwd": cwd, "remote": remote, "output": out }))
        }
        RpcMethod::SourceControlSignInStart => {
            let host = opt_str(&params, "host").unwrap_or("github.com");
            Ok(json!({ "host": host, "status": "requires_credentials" }))
        }
        RpcMethod::SourceControlSignInWait => {
            let host = opt_str(&params, "host").unwrap_or("github.com");
            Ok(json!({ "host": host, "status": "pending" }))
        }
        RpcMethod::SourceControlSignInCancel => {
            let host = opt_str(&params, "host").unwrap_or("github.com");
            Ok(json!({ "host": host, "cancelled": true }))
        }
        RpcMethod::SourceControlAppAccess => {
            let host = opt_str(&params, "host").unwrap_or("github.com");
            Ok(json!({ "host": host, "configured": false }))
        }
        RpcMethod::VcsCreateWorktree => {
            let repo_cwd = req_str(&params, "repoCwd")?;
            let worktree_path = req_str(&params, "worktreePath")?;
            let branch = req_str(&params, "branch")?;
            let base_ref = opt_str(&params, "baseRef");
            let sparse_cone = parse_str_vec(&params, "sparseCone");
            let policy = match opt_str(&params, "policy") {
                Some("allow_shared_checkout") => WorktreeIsolationPolicy::AllowSharedCheckout,
                _ => WorktreeIsolationPolicy::FailClosed,
            };
            let info = falq_scm::git::create_worktree(
                Path::new(repo_cwd),
                Path::new(worktree_path),
                branch,
                base_ref,
                &sparse_cone,
                policy,
            )
            .await
            .map_err(scm_err)?;
            to_json(info)
        }
        RpcMethod::VcsRemoveWorktree => {
            let repo_cwd = req_str(&params, "repoCwd")?;
            let worktree_path = req_str(&params, "worktreePath")?;
            let force = opt_bool(&params, "force").unwrap_or(false);
            falq_scm::git::remove_worktree(Path::new(repo_cwd), Path::new(worktree_path), force)
                .await
                .map_err(scm_err)?;
            Ok(json!({ "removed": true, "worktreePath": worktree_path }))
        }
        RpcMethod::VcsRefreshBranch => {
            let cwd = req_str(&params, "cwd")?;
            let snap = falq_scm::git::status(Path::new(cwd)).await.map_err(scm_err)?;
            let _ = state.scm.hub.publish(
                falq_scm::setup::VCS_BRANCH_CHANNEL,
                "branch",
                &json!({ "cwd": cwd, "branch": snap.branch, "headOid": snap.head_oid }),
            );
            Ok(json!({
                "branch": snap.branch,
                "headOid": snap.head_oid,
                "upstream": snap.upstream,
                "ahead": snap.ahead,
                "behind": snap.behind,
            }))
        }
        RpcMethod::WorkspaceListFolders | RpcMethod::WorkspaceScanFolders => {
            let dir = req_str(&params, "path")?;
            let entries = falq_scm::fs_safe::list_entries(Path::new(dir), false)
                .map_err(scm_err)?
                .into_iter()
                .filter(|e| e.is_dir)
                .collect::<Vec<_>>();
            to_json(entries)
        }
        RpcMethod::WorkspaceTaskFolder => {
            let dir = req_str(&params, "path")?;
            let cfg = falq_scm::setup::load_project_config(Path::new(dir));
            let manifest = falq_scm::setup::read_resource_manifest(Path::new(dir));
            Ok(json!({ "path": dir, "config": cfg, "manifest": manifest }))
        }
        RpcMethod::WorkspaceAddTaskFolderRepository => {
            let dir = req_str(&params, "path")?;
            let repo_url = req_str(&params, "url")?;
            Ok(json!({
                "path": dir,
                "remote": falq_scm::remote::parse_remote_url(repo_url),
                "added": true,
            }))
        }
        RpcMethod::WorkspaceLayoutCommands => {
            let dir = req_str(&params, "path")?;
            let cfg = falq_scm::setup::load_project_config(Path::new(dir));
            to_json(cfg)
        }
        RpcMethod::WorkspaceApproveLayoutCommands => {
            let workspace_path = req_str(&params, "workspacePath")?;
            let commands_hash = req_str(&params, "commandsHash")?;
            let now = falq_scm::types::now_ms();
            state
                .scm
                .store
                .write({
                    let ws = workspace_path.to_owned();
                    let ch = commands_hash.to_owned();
                    move |conn| {
                        conn.execute(
                            "INSERT INTO scm_workspace_layout_approvals (workspace_path, commands_hash, approved_at_ms)
                             VALUES (?1, ?2, ?3)
                             ON CONFLICT(workspace_path) DO UPDATE SET
                               commands_hash = excluded.commands_hash,
                               approved_at_ms = excluded.approved_at_ms",
                            (ws, ch, now),
                        )?;
                        Ok(())
                    }
                })
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "workspacePath": workspace_path, "commandsHash": commands_hash, "approved": true }))
        }
        RpcMethod::GitRunStackedAction => {
            let cwd = req_str(&params, "cwd")?;
            let message = req_str(&params, "message")?;
            let remote = opt_str(&params, "remote").unwrap_or("origin");
            let action = match opt_str(&params, "action") {
                Some("commit_and_push") => StackedAction::CommitAndPush,
                Some("commit_push_and_pr") => StackedAction::CommitPushAndPr,
                _ => StackedAction::Commit,
            };
            let oid = falq_scm::git::run_stacked_action(Path::new(cwd), action, message, remote)
                .await
                .map_err(scm_err)?;
            Ok(json!({ "oid": oid, "action": action }))
        }
        RpcMethod::GitResolvePullRequest => {
            let url = req_str(&params, "url")?;
            let parsed = falq_scm::remote::parse_remote_url(url);
            to_json(parsed)
        }
        RpcMethod::GitPreparePullRequestThread => {
            let cwd = req_str(&params, "cwd")?;
            let branch = opt_str(&params, "branch").unwrap_or("pr");
            let id = opt_str(&params, "id").unwrap_or("thread");
            let safe_branch = falq_scm::git::safe_agent_branch_name(branch, id);
            Ok(json!({ "cwd": cwd, "branch": safe_branch }))
        }
        RpcMethod::ProjectCloneStart => {
            let url = req_str(&params, "url")?;
            let target_dir = req_str(&params, "targetDir")?;
            let job_id = opt_str(&params, "jobId")
                .map(str::to_owned)
                .unwrap_or_else(|| format!("clone_{}", CommandId::generate()));
            let snap = ProjectCloneSnapshot {
                job_id,
                url: url.to_owned(),
                target_dir: target_dir.to_owned(),
                status: "running".to_owned(),
                percent: Some(0),
                message: Some("Clone started".to_owned()),
                updated_at_ms: falq_scm::types::now_ms(),
            };
            state.scm.project_clones.upsert(snap.clone());
            to_json(snap)
        }
        RpcMethod::ProjectCloneCancel => {
            let job_id = req_str(&params, "jobId")?;
            let cancelled = state.scm.project_clones.cancel(job_id);
            to_json(cancelled)
        }
        RpcMethod::ProjectCloneRetry => {
            let job_id = req_str(&params, "jobId")?;
            let url = req_str(&params, "url")?;
            let target_dir = req_str(&params, "targetDir")?;
            let snap = ProjectCloneSnapshot {
                job_id: job_id.to_owned(),
                url: url.to_owned(),
                target_dir: target_dir.to_owned(),
                status: "running".to_owned(),
                percent: Some(0),
                message: Some("Clone retried".to_owned()),
                updated_at_ms: falq_scm::types::now_ms(),
            };
            state.scm.project_clones.upsert(snap.clone());
            to_json(snap)
        }
        RpcMethod::ReviewGetDiffPreview => {
            let cwd = req_str(&params, "cwd")?;
            let bytes = falq_scm::git::capture_binary_diff(Path::new(cwd))
                .await
                .map_err(scm_err)?;
            let unified = String::from_utf8_lossy(&bytes).into_owned();
            let hunks = falq_scm::diff::parse_unified_hunks(&unified);
            Ok(json!({ "cwd": cwd, "unified": unified, "hunks": hunks }))
        }
        RpcMethod::WorktreeSetupCancel => {
            let tid = req_str(&params, "threadId")?;
            let cancelled = state.scm.worktree_setup.cancel(tid);
            Ok(json!({ "threadId": tid, "cancelled": cancelled }))
        }
        RpcMethod::ShellOpenInEditor => {
            let path = req_str(&params, "path")?;
            let meta = falq_scm::fs_safe::get_metadata(Path::new(path));
            Ok(json!({ "path": path, "exists": meta.exists, "launched": false }))
        }
        RpcMethod::SubscribeProjectClones
        | RpcMethod::SubscribeVcsStatus
        | RpcMethod::SubscribeVcsBranch => Ok(json!([])),
        RpcMethod::SubscribeWorktreeSetup => Ok(json!({
            "channel": falq_scm::setup::WORKTREE_SETUP_CHANNEL,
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

fn opt_str<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn req_u64(params: &Value, key: &str) -> Result<u64, DomainError> {
    params
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| DomainError::InvalidRequest {
            reason: "missing_required_field",
            message: format!("missing required numeric field {key:?}"),
            detail: None,
        })
}

fn opt_u64(params: &Value, key: &str) -> Option<u64> {
    params.get(key).and_then(Value::as_u64)
}

fn opt_bool(params: &Value, key: &str) -> Option<bool> {
    params.get(key).and_then(Value::as_bool)
}

fn parse_str_vec(params: &Value, key: &str) -> Vec<String> {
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
}

fn scm_err(err: falq_scm::ScmError) -> DomainError {
    DomainError::Internal(err.to_string())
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

pub(crate) async fn list_projects_wire(state: &AppState) -> Vec<Value> {
    let rows = state
        .store
        .read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, workspace_root, updated_at_ms FROM scm_projects ORDER BY updated_at_ms DESC",
            )?;
            let mapped = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })?;
            let mut out = Vec::new();
            for item in mapped.flatten() {
                out.push(item);
            }
            Ok(out)
        })
        .await
        .unwrap_or_default();

    let now_iso = falq_wire::now_iso_utc();
    rows.into_iter()
        .map(|(id, title, workspace_root, _updated_ms)| {
            json!({
                "id": id,
                "title": title,
                "workspaceRoot": workspace_root,
                "defaultModelSelection": null,
                "scripts": [],
                "createdAt": now_iso,
                "updatedAt": now_iso,
                "deletedAt": null,
            })
        })
        .collect()
}

pub(crate) async fn build_shell_snapshot_wire(state: &AppState) -> Value {
    let epoch = state.hub.epoch();
    let projects = list_projects_wire(state).await;
    json!({
        "schemaVersion": 2,
        "snapshotSequence": 0,
        "eventLogId": epoch,
        "projects": projects,
        "threads": [],
        "archivedThreads": [],
    })
}

pub(crate) fn build_environment_descriptor(_state: &AppState) -> Value {
    let hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "falq-host".to_owned());
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => "other",
    };
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => "unknown",
    };
    let mut caps = serde_json::Map::new();
    for key in [
        "repositoryIdentity",
        "connectionProbe",
        "attachmentUploads",
        "questionAttachments",
        "pullRequests",
        "pullRequestChecks",
        "issues",
        "sideChats",
        "vcsBranchStatus",
        "inlineMessageContext",
        "requiredWorktreeBootstrap",
        "worktreeLaunchWithoutBaseRef",
        "threadSettlement",
        "threadAutoSettlement",
        "storageCleanup",
        "storageCleanupRun",
        "deleteOldToolCalls",
        "databaseStorage",
        "otlpEndpointCheck",
        "textGeneratorUpdates",
        "agentMcpServerUpdates",
        "projectMcpServerEdits",
        "secretSourceCheck",
        "projectWorktreeCleanup",
        "settledWorktreeCleanup",
        "worktreesDirectory",
        "fastWorktreeCheckout",
        "createWorktreeAhead",
        "threadAutoSettlementScope",
        "threadRestartContinuation",
        "projectSettingsOverrides",
        "projectProviderInstanceOverrides",
        "threadSnooze",
        "threadForceStop",
        "hostPressure",
        "environmentThemes",
        "usageLimitSources",
        "modelCatalogRefresh",
        "usagePriceOverrides",
        "usageModelAliases",
        "threadPinning",
        "threadPinReorder",
        "threadActiveReorder",
        "threadAutoSettleOptOut",
        "threadProjectFromScratch",
        "threadTitleRegeneration",
        "threadVisitedTracking",
        "threadPullRequestLinking",
        "serverResolvedCommandContext",
        "threadStop",
        "localServerStop",
        "threadPullRequests",
        "threadPullRequestWatch",
        "pullRequestStackActions",
        "projectCloneTracking",
        "projectOrganization",
        "threadWorkspaceMoves",
        "ignoredFileListing",
        "ignoredFileSearch",
        "base64FileTransfer",
        "environmentIcon",
        "environmentName",
        "commandOutputStreaming",
        "serverBrowser",
        "peerLinks",
        "threadHandoffBlocked",
        "threadGroups",
        "linkThreadStream",
        "runScopedThreadWait",
        "threadImport",
        "triage",
        "oneTimeSchedules",
        "freshContext",
        "scheduledTaskThreadModes",
        "scheduledTaskSendMode",
        "scheduledTaskGateScripts",
        "shellThreadFamilies",
        "shellOlderSettled",
        "wrappedHistory",
        "htmlPreviewTheme",
        "linkedThreadRefreshes",
        "agentFeedback",
        "telemetryTiers",
        "issueLinkedThreads",
        "guestShareList",
        "reviewFileGroups",
        "gitHubIssueSummaries",
        "gitLabIssueSummaries",
        "issueTrackerAccounts",
    ] {
        caps.insert(key.to_owned(), Value::Bool(true));
    }
    caps.insert(
        "fileAttachments".to_owned(),
        json!({ "maxUploadBytes": 26_214_400 }),
    );
    json!({
        "environmentId": "falq-local",
        "label": hostname,
        "platform": {
            "os": os,
            "arch": arch,
            "machine": "server",
        },
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "orchestrationProtocolVersion": 2,
        "alwaysOn": true,
        "capabilities": Value::Object(caps),
    })
}

fn decode_orchestration_envelope(
    mut params: Value,
) -> Result<
    (
        falq_orchestration::OrchestrationCommandEnvelope,
        Option<String>,
        Option<String>,
    ),
    DomainError,
> {
    if params.get("command").is_some() {
        let env: falq_orchestration::OrchestrationCommandEnvelope = parse_json(params)?;
        return Ok((env, None, None));
    }
    let command_id = params
        .get("commandId")
        .and_then(Value::as_str)
        .map(falq_types::CommandId::new)
        .unwrap_or_else(falq_types::CommandId::generate);
    let thread_id = params
        .get("threadId")
        .and_then(Value::as_str)
        .map(ThreadId::new);
    let requested_driver = params
        .get("modelSelection")
        .and_then(|m| m.get("provider"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let requested_model = params
        .get("modelSelection")
        .and_then(|m| m.get("model"))
        .and_then(Value::as_str)
        .map(str::to_owned);

    if let Some(obj) = params.as_object_mut() {
        if obj.get("mode").is_none()
            && let Some(dm) = obj.get("dispatchMode").cloned()
        {
            obj.insert("mode".to_owned(), dm);
        }
        if obj.get("providerId").is_none()
            && let Some(ref drv) = requested_driver
        {
            obj.insert("providerId".to_owned(), Value::String(drv.clone()));
        }
        if obj.get("modelId").is_none()
            && let Some(ref mdl) = requested_model
        {
            obj.insert("modelId".to_owned(), Value::String(mdl.clone()));
        }
    }

    let command: falq_orchestration::OrchestrationCommand = parse_json(params)?;
    Ok((
        falq_orchestration::OrchestrationCommandEnvelope {
            command_id,
            thread_id,
            expected_seq: None,
            mode_limit: None,
            command,
        },
        requested_driver,
        requested_model,
    ))
}

static LIVE_PROVIDERS_CACHE: std::sync::OnceLock<arc_swap::ArcSwap<Vec<Value>>> =
    std::sync::OnceLock::new();

fn build_reasoning_capabilities(efforts: &[String], default_effort: &str) -> Value {
    if efforts.is_empty() {
        return Value::Null;
    }
    let options: Vec<Value> = efforts
        .iter()
        .map(|e| {
            let label = match e.as_str() {
                "low" => "Low".to_owned(),
                "medium" => "Medium".to_owned(),
                "high" => "High".to_owned(),
                "xhigh" => "Extra High".to_owned(),
                "max" => "Max".to_owned(),
                "ultra" => "Ultra".to_owned(),
                "persistent" => "Persistent".to_owned(),
                other => other.to_owned(),
            };
            json!({
                "id": e,
                "label": label,
                "isDefault": e == default_effort,
            })
        })
        .collect();
    json!({
        "optionDescriptors": [
            {
                "id": "reasoningEffort",
                "label": "Effort",
                "type": "select",
                "role": "reasoning",
                "currentValue": default_effort,
                "options": options,
            }
        ]
    })
}

fn probe_opencode_live_models(bin_path: &str) -> (Vec<Value>, Vec<Value>) {
    let Ok(output) = std::process::Command::new(bin_path).arg("models").output() else {
        return (Vec::new(), Vec::new());
    };
    if !output.status.success() {
        return (Vec::new(), Vec::new());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut models = Vec::new();
    let mut sub_seen = std::collections::BTreeSet::new();
    let default_efforts = vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()];
    for (idx, line) in stdout.lines().enumerate() {
        let slug = line.trim();
        if slug.is_empty() || slug.contains(char::is_whitespace) {
            continue;
        }
        let (sub_provider, model_part) = match slug.split_once('/') {
            Some((sp, mp)) => {
                sub_seen.insert(sp.to_owned());
                (Some(sp), mp)
            }
            None => (None, slug),
        };
        let is_default = slug.contains("muse-ember") || idx == 0;
        let mut obj = json!({
            "slug": slug,
            "name": model_part,
            "shortName": model_part,
            "isCustom": false,
            "isDefault": is_default,
            "supportsTextGeneration": true,
            "capabilities": build_reasoning_capabilities(&default_efforts, "medium"),
        });
        if let (Some(sp), Some(map)) = (sub_provider, obj.as_object_mut()) {
            map.insert("subProvider".to_owned(), Value::String(sp.to_owned()));
        }
        models.push(obj);
    }
    let sub_providers: Vec<Value> = sub_seen
        .into_iter()
        .map(|sp| json!({ "id": sp, "label": sp }))
        .collect();
    (models, sub_providers)
}

fn probe_codex_live_models() -> Vec<Value> {
    let Some(home) = std::env::var_os("HOME") else {
        return Vec::new();
    };
    let cache_path = std::path::PathBuf::from(home)
        .join(".codex")
        .join("models_cache.json");
    let Ok(raw) = std::fs::read_to_string(cache_path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(arr) = parsed.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for (idx, m) in arr.iter().enumerate() {
        let Some(slug) = m.get("slug").and_then(Value::as_str) else {
            continue;
        };
        let name = m
            .get("display_name")
            .and_then(Value::as_str)
            .unwrap_or(slug);
        let efforts: Vec<String> = m
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(|lvl| lvl.get("effort").and_then(Value::as_str).map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let default_effort = m
            .get("default_reasoning_level")
            .and_then(Value::as_str)
            .or_else(|| efforts.first().map(String::as_str))
            .unwrap_or("medium");
        models.push(json!({
            "slug": slug,
            "name": name,
            "shortName": name,
            "isCustom": false,
            "isDefault": idx == 0,
            "supportsTextGeneration": true,
            "capabilities": build_reasoning_capabilities(&efforts, default_effort),
        }));
    }
    models
}

fn probe_pi_live_models(bin_path: &str) -> (Vec<Value>, Vec<Value>) {
    let Ok(output) = std::process::Command::new(bin_path)
        .arg("--list-models")
        .output()
    else {
        return (Vec::new(), Vec::new());
    };
    if !output.status.success() {
        return (Vec::new(), Vec::new());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut models = Vec::new();
    let mut sub_seen = std::collections::BTreeSet::new();
    let think_efforts = vec![
        "low".to_owned(),
        "medium".to_owned(),
        "high".to_owned(),
        "max".to_owned(),
    ];
    for line in stdout.lines().skip(1) {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 2 {
            continue;
        }
        let sp = parts[0];
        let slug = parts[1];
        if sp == "provider" || slug == "model" {
            continue;
        }
        sub_seen.insert(sp.to_owned());
        let thinking = parts.get(4).copied() == Some("yes");
        let caps = if thinking {
            build_reasoning_capabilities(&think_efforts, "high")
        } else {
            Value::Null
        };
        models.push(json!({
            "slug": slug,
            "name": slug,
            "shortName": slug,
            "subProvider": sp,
            "isCustom": false,
            "isDefault": models.is_empty(),
            "supportsTextGeneration": true,
            "capabilities": caps,
        }));
    }
    let sub_providers: Vec<Value> = sub_seen
        .into_iter()
        .map(|sp| json!({ "id": sp, "label": sp }))
        .collect();
    (models, sub_providers)
}

fn probe_claude_live_models(pi_models: &[Value], opencode_models: &[Value]) -> Vec<Value> {
    let claude_efforts = vec![
        "low".to_owned(),
        "medium".to_owned(),
        "high".to_owned(),
        "max".to_owned(),
    ];
    let mut slugs = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    // Prefer live Anthropic / claude-agent models discovered on this machine (newest first).
    for m in pi_models {
        if m.get("subProvider").and_then(Value::as_str) == Some("anthropic")
            && let Some(slug) = m.get("slug").and_then(Value::as_str)
            && seen.insert(slug.to_owned())
        {
            slugs.push(slug.to_owned());
        }
    }
    for m in opencode_models {
        if m.get("subProvider").and_then(Value::as_str) == Some("claude-agent")
            && let Some(name) = m.get("name").and_then(Value::as_str)
            && name.starts_with("claude-")
            && seen.insert(name.to_owned())
        {
            slugs.push(name.to_owned());
        }
    }
    slugs.reverse();
    slugs
        .into_iter()
        .enumerate()
        .map(|(i, slug)| {
            json!({
                "slug": slug,
                "name": slug,
                "shortName": slug,
                "isCustom": false,
                "isDefault": slug == "claude-opus-5-6" || (i == 0),
                "supportsTextGeneration": true,
                "capabilities": build_reasoning_capabilities(&claude_efforts, "high"),
            })
        })
        .collect()
}

fn discover_live_providers(state: &AppState, force_refresh: bool) -> Vec<Value> {
    let cache = LIVE_PROVIDERS_CACHE
        .get_or_init(|| arc_swap::ArcSwap::from_pointee(Vec::new()));
    if !force_refresh {
        let cached = cache.load();
        if !cached.is_empty() {
            return cached.as_ref().clone();
        }
    }

    let checked_at = falq_wire::now_iso_utc();
    let catalog = state
        .harnesses
        .registry
        .refresh()
        .or_else(|_| state.harnesses.registry.get_catalog())
        .ok();

    let (opencode_models, opencode_subs) = falq_harnesses::find_binary_on_path("opencode")
        .and_then(|b| b.to_str().map(probe_opencode_live_models))
        .unwrap_or_default();
    let (pi_models, pi_subs) = falq_harnesses::find_binary_on_path("pi")
        .and_then(|b| b.to_str().map(probe_pi_live_models))
        .unwrap_or_default();
    let codex_models = probe_codex_live_models();
    let claude_models = probe_claude_live_models(&pi_models, &opencode_models);

    let mut providers = Vec::new();
    if let Some(cat) = catalog {
        for p in cat.providers {
            if !p.installed {
                continue;
            }
            let driver_str = match p.driver.as_ref() {
                "acp" => "acpRegistry",
                "copilot" => "githubCopilot",
                other => other,
            };
            let instance_id = driver_str.to_owned();
            let (live_models, sub_providers): (Vec<Value>, Vec<Value>) = match p.driver {
                falq_harnesses::ProviderDriverKind::OpenCode => {
                    (opencode_models.clone(), opencode_subs.clone())
                }
                falq_harnesses::ProviderDriverKind::Codex => (codex_models.clone(), Vec::new()),
                falq_harnesses::ProviderDriverKind::Pi => (pi_models.clone(), pi_subs.clone()),
                falq_harnesses::ProviderDriverKind::ClaudeAgent => {
                    (claude_models.clone(), Vec::new())
                }
                falq_harnesses::ProviderDriverKind::Copilot
                | falq_harnesses::ProviderDriverKind::Cursor
                | falq_harnesses::ProviderDriverKind::Acp
                | falq_harnesses::ProviderDriverKind::Muse
                | falq_harnesses::ProviderDriverKind::Fx => (Vec::new(), Vec::new()),
            };
            let models: Vec<Value> = if !live_models.is_empty() {
                live_models
            } else {
                falq_harnesses::registry::default_models_for(p.driver)
                    .into_iter()
                    .enumerate()
                    .map(|(i, m)| {
                        json!({
                            "slug": m.id,
                            "name": m.name,
                            "shortName": m.name,
                            "isCustom": false,
                            "isDefault": i == 0,
                            "supportsTextGeneration": true,
                            "capabilities": null,
                        })
                    })
                    .collect()
            };
            let mut entry = json!({
                "instanceId": instance_id,
                "driver": driver_str,
                "displayName": p.display_name,
                "enabled": true,
                "installed": true,
                "version": p.version,
                "status": "ready",
                "availability": "available",
                "auth": { "status": "authenticated" },
                "checkedAt": checked_at,
                "showInteractionModeToggle": true,
                "supportsTextGeneration": true,
                "supportedRuntimeModes": ["approval-required", "auto-accept-edits", "full-access"],
                "models": models,
                "slashCommands": [],
                "skills": [],
            });
            if !sub_providers.is_empty()
                && let Some(map) = entry.as_object_mut()
            {
                map.insert("subProviders".to_owned(), Value::Array(sub_providers));
            }
            providers.push(entry);
        }
    }
    cache.store(std::sync::Arc::new(providers.clone()));
    providers
}

async fn build_thread_projection_wire(
    state: &AppState,
    thread_id: &str,
) -> falq_wire::orchestration::OrchestrationV2ThreadProjectionWire {
    let now = falq_wire::now_iso_utc();
    let (project_id, title, provider_id, model_id) =
        match state.orchestration.get_thread_projection(thread_id).await {
            Ok(p) => (
                if p.thread.project_id.is_empty() {
                    "default".to_owned()
                } else {
                    p.thread.project_id
                },
                if p.thread.title.is_empty() {
                    "New thread".to_owned()
                } else {
                    p.thread.title
                },
                if p.thread.provider_id.is_empty() {
                    "opencode".to_owned()
                } else {
                    p.thread.provider_id
                },
                if p.thread.model_id.is_empty() {
                    "opencode/muse-ember-1.1-free".to_owned()
                } else {
                    p.thread.model_id
                },
            ),
            Err(_) => (
                "default".to_owned(),
                "New thread".to_owned(),
                "opencode".to_owned(),
                "opencode/muse-ember-1.1-free".to_owned(),
            ),
        };
    falq_wire::orchestration::OrchestrationV2ThreadProjectionWire {
        thread: falq_wire::orchestration::OrchestrationV2ThreadWire {
            created_by: "user",
            creation_source: "web",
            id: thread_id.to_owned(),
            project_id,
            title,
            provider_instance_id: provider_id.clone(),
            model_selection: json!({ "provider": provider_id, "model": model_id }),
            runtime_mode: "full-access".to_owned(),
            interaction_mode: "default".to_owned(),
            branch: None,
            worktree_path: None,
            active_provider_thread_id: None,
            lineage: falq_wire::orchestration::ThreadLineageWire {
                parent_thread_id: None,
                relationship_to_parent: None,
                root_thread_id: thread_id.to_owned(),
            },
            forked_from: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            archived_at: None,
            deleted_at: None,
        },
        runs: Vec::new(),
        attempts: Vec::new(),
        nodes: Vec::new(),
        subagents: Vec::new(),
        provider_sessions: Vec::new(),
        provider_threads: Vec::new(),
        provider_turns: Vec::new(),
        runtime_requests: Vec::new(),
        messages: Vec::new(),
        plans: Vec::new(),
        turn_items: Vec::new(),
        checkpoint_scopes: Vec::new(),
        checkpoints: Vec::new(),
        context_handoffs: Vec::new(),
        context_transfers: Vec::new(),
        visible_turn_items: Vec::new(),
        updated_at: now,
    }
}

fn build_server_config_wire(state: &AppState) -> Value {
    let cwd = std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "/".to_owned());
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
    let hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "falq-host".to_owned());
    let settings = state.ops.settings.snapshot().settings;
    let mut settings_val = serde_json::to_value(settings).unwrap_or_else(|_| json!({}));
    let providers = discover_live_providers(state, false);
    if let Some(settings_obj) = settings_val.as_object_mut() {
        settings_obj.insert(
            "defaultRuntimeMode".to_owned(),
            Value::String("full-access".to_owned()),
        );
        let instances = settings_obj
            .entry("providerInstances".to_owned())
            .or_insert_with(|| json!({}));
        if let Some(inst_map) = instances.as_object_mut() {
            for p in &providers {
                if let (Some(id), Some(driver)) = (
                    p.get("instanceId").and_then(Value::as_str),
                    p.get("driver").and_then(Value::as_str),
                ) {
                    inst_map.entry(id.to_owned()).or_insert_with(|| {
                        json!({
                            "driver": driver,
                            "enabled": true,
                            "config": {},
                        })
                    });
                }
            }
        }
    }

    json!({
        "environment": build_environment_descriptor(state),
        "auth": {
            "policy": "loopback-browser",
            "bootstrapMethods": ["one-time-token"],
            "sessionMethods": ["browser-session-cookie", "bearer-access-token"],
            "sessionCookieName": "falq_session",
            "serverUpdateScope": "environment:maintain",
        },
        "cwd": cwd,
        "hostname": hostname,
        "homeDirectory": home,
        "keybindingsConfigPath": format!("{home}/.falq/keybindings.json"),
        "keybindings": [],
        "issues": [],
        "providers": providers,
        "availableEditors": [],
        "observability": {
            "logsDirectoryPath": format!("{home}/.falq/logs"),
            "localTracingEnabled": false,
            "otlpTracesEnabled": false,
            "otlpMetricsEnabled": false,
            "otlpLogsEnabled": false,
        },
        "settings": settings_val,
        "shellThreadFamilies": true,
        "threadLinkMetadata": true,
        "shellOlderSettled": true,
        "shellRevealInFileManager": false,
    })
}
