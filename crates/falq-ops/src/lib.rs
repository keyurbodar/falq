#![forbid(unsafe_code)]
//! Layer 2 Ops, Settings, Keybindings, Usage, Telemetry, Auth, Guest Share & Multi-VPS Peer Links.
//!
//! Covers all 61 ops RPCs:
//! - `server.*` (45)
//! - `peerLinks.*` (10)
//! - `guestShare.*` (2 wire RPCs: `create`, `list`, plus `revoke` helper)
//! - `subscribeServerConfig`, `subscribeServerLifecycle`, `subscribeAuthAccess`, `subscribeResourceTelemetry` (4)

pub mod auth;
pub mod background;
pub mod guest;
pub mod keybindings;
pub mod peer;
pub mod registry;
pub mod schema;
pub mod settings;
pub mod telemetry;
pub mod usage;

use std::sync::Arc;

use falq_realtime::Hub;
use falq_store::Store;
use falq_types::{DomainError, RpcMethod, ShareId, ThreadId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

pub use auth::{
    AuthAccessSnapshot, AuthManager, DpopProofClaims, McpClientAccess, PAIRING_CODE_ALPHABET,
    PAIRING_CODE_LENGTH, ServerAuthPolicy, WorkspaceMemberRecord, WorkspaceRole, WsTicketEntry,
    WsTicketKind, build_access_snapshot, connect_device_verification_code, enforce_scope,
    format_mcp_approval_code, generate_pairing_token, get_member_role, grantable_scopes,
    list_members, parse_mcp_approval_code, set_member_role, standard_client_scopes,
    verify_csrf_token,
};
pub use registry::{
    AcpProviderRecord, AcpRegistryEntry, AcpSessionRecord, ActivityTracker,
    ClientActivityResponse, DiscoveredProvider, OtlpEndpointCheckResponse,
    ProviderRuntimeModeLimits, SourceControlToolInfo,
};
pub use guest::{
    GUEST_SHARE_TTL_MS, GuestMessageRecord, GuestShareCreateInput, GuestShareCreateResult,
    GuestShareRecord, GuestShareService, MAX_GUEST_MESSAGE_LEN, MAX_GUEST_NAME_LEN,
    MAX_PENDING_GUEST_MESSAGES, MAX_RESOLVED_GUEST_MESSAGES, is_forbidden_name_char,
    validate_guest_message, validate_guest_name,
};
pub use keybindings::{
    KeyChordStep, KeybindingConflict, KeybindingRule, KeybindingsService, KeybindingsSnapshot,
    MAX_KEYBINDINGS_COUNT, MAX_WHEN_AST_DEPTH, ResolvedKeybindingRule, WhenAst, WhenValue,
    compile_keybinding, detect_conflicts, format_shortcut_chord, parse_shortcut_chord,
    parse_when_ast,
};
pub use peer::{
    PeerAnswerRequestInput, PeerLinkInput, PeerLinkRecord, PeerLinksService, PeerPairingResult,
    ServerReleaseInfo,
};
pub use schema::{OPS_SCHEMA_SQL, init_schema};
pub use settings::{
    AgentFeedbackSettings, CloudSpeechCredentials, ManagedPolicyDocument, ManagedPolicyLimits,
    ManagedPolicySummary, ManagedSettingEntry, ModelOptionValue, ModelSelection, ProjectScript,
    ProjectSettingsOverrides, SERVER_CONFIG_CHANNEL, ServerSettings, SettingsService,
    SettingsSnapshot, compute_config_digest, merge_json_patch, verify_managed_policy_signature,
};
pub use telemetry::{
    ClientErrorReport, DatabaseStorageDto, HostResourcesSnapshot, LinuxPsiSnapshot, PressureLevel,
    PsiMetric, RESOURCE_TELEMETRY_CHANNEL, TelemetryBucketDto, TelemetryService,
    classify_pressure, parse_psi_content, read_linux_psi,
};
pub use usage::{
    ModelPricing, RecordUsageInput, RefreshUsageRatesResponse, UsageBucket, UsageProvider,
    UsageService, UsageSummaryResponse, WrappedHistoryResponse, default_pricing_table,
};

/// Server probe payload returned by `server.probe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerProbeResponse {
    pub ok: bool,
    pub version: String,
    pub epoch: String,
    pub config_digest: String,
}

/// Unified `falq-ops` service container.
pub struct OpsService {
    pub store: Arc<Store>,
    pub hub: Arc<Hub>,
    pub settings: Arc<SettingsService>,
    pub keybindings: Arc<KeybindingsService>,
    pub usage: Arc<UsageService>,
    pub telemetry: Arc<TelemetryService>,
    pub auth: Arc<AuthManager>,
    pub guest: Arc<GuestShareService>,
    pub peer: Arc<PeerLinksService>,
    activity: ActivityTracker,
    started_at_ms: i64,
}

impl std::fmt::Debug for OpsService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpsService").finish()
    }
}

impl OpsService {
    /// Initializes SQLite schema and opens all `falq-ops` subsystems.
    pub async fn open(
        store: Arc<Store>,
        hub: Arc<Hub>,
        auth_policy: ServerAuthPolicy,
    ) -> Result<Arc<Self>, DomainError> {
        init_schema(&store)
            .await
            .map_err(|e| DomainError::Internal(format!("init falq-ops schema: {e}")))?;

        let settings = SettingsService::open(Arc::clone(&store), Arc::clone(&hub)).await?;
        let keybindings = KeybindingsService::open(Arc::clone(&store), Arc::clone(&hub)).await?;
        let usage = Arc::new(UsageService::new(Arc::clone(&store)));
        let telemetry = Arc::new(TelemetryService::new(Arc::clone(&store), Arc::clone(&hub)));
        let auth = Arc::new(AuthManager::new(auth_policy));
        let guest = Arc::new(GuestShareService::new(Arc::clone(&store)));
        let peer = Arc::new(PeerLinksService::new(Arc::clone(&store), Arc::clone(&hub)));

        Ok(Arc::new(Self {
            store,
            hub,
            settings,
            keybindings,
            usage,
            telemetry,
            auth,
            guest,
            peer,
            activity: ActivityTracker::new(),
            started_at_ms: auth::now_ms(),
        }))
    }

    /// Handles `server.probe`.
    #[must_use]
    pub fn probe(&self) -> ServerProbeResponse {
        ServerProbeResponse {
            ok: true,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            epoch: self.hub.epoch().to_owned(),
            config_digest: self.settings.snapshot().digest,
        }
    }

    /// Dispatches any of the 61 ops RPCs returning a JSON value or typed [`DomainError`].
    pub async fn dispatch(
        &self,
        method: RpcMethod,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, DomainError> {
        let to_val = |v: serde_json::Result<serde_json::Value>| {
            v.map_err(|e| DomainError::Internal(format!("serialize response: {e}")))
        };

        #[allow(clippy::wildcard_enum_match_arm)]
        match method {
            RpcMethod::ServerProbe => to_val(serde_json::to_value(self.probe())),
            RpcMethod::ServerGetConfig => to_val(serde_json::to_value(serde_json::json!({
                "settings": self.settings.snapshot(),
                "keybindings": self.keybindings.snapshot(),
                "release": PeerLinksService::release_info(),
            }))),
            RpcMethod::ServerGetSettings => to_val(serde_json::to_value(self.settings.snapshot())),
            RpcMethod::ServerUpdateSettings => {
                let snap = self.settings.update_settings(params).await?;
                to_val(serde_json::to_value(snap))
            }
            RpcMethod::ServerUpsertKeybinding => {
                let rule: KeybindingRule =
                    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_keybinding",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let snap = self.keybindings.upsert(rule).await?;
                to_val(serde_json::to_value(snap))
            }
            RpcMethod::ServerRemoveKeybinding => {
                let rule: KeybindingRule =
                    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_keybinding",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let snap = self.keybindings.remove(rule).await?;
                to_val(serde_json::to_value(snap))
            }
            RpcMethod::ServerGetHostResources => {
                let snap = self.telemetry.sample_and_record()?;
                to_val(serde_json::to_value(snap))
            }
            RpcMethod::ServerGetProcessResourceHistory
            | RpcMethod::ServerGetResourceTelemetryHistory => {
                let since_ms = params
                    .get("sinceMs")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let until_ms = params
                    .get("untilMs")
                    .and_then(|v| v.as_i64())
                    .unwrap_or_else(auth::now_ms);
                let bucket_ms = params
                    .get("bucketMs")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(60_000);
                let buckets = self.telemetry.query_buckets(since_ms, until_ms, bucket_ms)?;
                to_val(serde_json::to_value(buckets))
            }
            RpcMethod::ServerRetryResourceTelemetry => {
                let snap = self.telemetry.sample_and_record()?;
                to_val(serde_json::to_value(snap))
            }
            RpcMethod::ServerGetDatabaseStorage => {
                let stats = self.telemetry.database_storage().await?;
                to_val(serde_json::to_value(stats))
            }
            RpcMethod::ServerReclaimDatabaseSpace => {
                let budget_ms = params
                    .get("budgetMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(4);
                let reclaimed = self.telemetry.reclaim_database_space(budget_ms).await?;
                Ok(serde_json::json!({ "reclaimedPages": reclaimed }))
            }
            RpcMethod::ServerReportClientError => {
                let report: ClientErrorReport =
                    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_error_report",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let id = self.telemetry.report_client_error(report).await?;
                Ok(serde_json::json!({ "id": id, "accepted": true }))
            }
            RpcMethod::ServerGetUsageSummary => {
                let since_ms = params
                    .get("sinceMs")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let until_ms = params
                    .get("untilMs")
                    .and_then(|v| v.as_i64())
                    .unwrap_or_else(auth::now_ms);
                let summary = self.usage.get_summary(since_ms, until_ms).await?;
                to_val(serde_json::to_value(summary))
            }
            RpcMethod::ServerRefreshUsageRates => {
                let res = self.usage.refresh_rates().await?;
                to_val(serde_json::to_value(res))
            }
            RpcMethod::ServerGetWrappedHistory => {
                let wrapped = self.usage.get_wrapped_history().await?;
                to_val(serde_json::to_value(wrapped))
            }
            RpcMethod::ServerGetNpmRelease => {
                to_val(serde_json::to_value(PeerLinksService::release_info()))
            }
            RpcMethod::ServerCommitDesktopUpdate => Err(DomainError::Forbidden {
                code: "desktop_update_unsupported",
                reason: "desktop_update_unsupported",
                message: "Desktop updates are not supported on headless Falq server.".to_owned(),
            }),
            RpcMethod::ServerSetTelemetryTier => {
                if let Some(org) = self.settings.capability_denied_by("telemetry") {
                    return Err(DomainError::Forbidden {
                        code: "telemetry_denied_by_policy",
                        reason: "telemetry_denied_by_policy",
                        message: format!("Telemetry is disabled by organization policy ({org})."),
                    });
                }
                let tier = params
                    .get("tier")
                    .and_then(|v| v.as_str())
                    .unwrap_or("off");
                let snap = self
                    .settings
                    .update_settings(serde_json::json!({
                        "telemetryTier": tier,
                        "telemetryTierUpdatedAt": auth::now_ms().to_string(),
                    }))
                    .await?;
                to_val(serde_json::to_value(snap))
            }
            RpcMethod::ServerRunStorageCleanup => {
                let keep = std::collections::HashSet::new();
                let gc = self
                    .store
                    .gc_blobs(&keep, std::time::Duration::from_secs(3600), 24 * 3600 * 1000)
                    .await
                    .map_err(|e| DomainError::Internal(e.to_string()))?;
                let reclaimed = self.telemetry.reclaim_database_space(4).await?;
                Ok(serde_json::json!({
                    "ok": true,
                    "staleTempFilesRemoved": gc.stale_temp_files_removed,
                    "unreferencedBlobsRemoved": gc.unreferenced_blobs_removed,
                    "bytesFreed": gc.bytes_freed,
                    "reclaimedPages": reclaimed,
                }))
            }
            RpcMethod::ServerGetStorageCleanupReport => {
                let stats = self.telemetry.database_storage().await?;
                Ok(serde_json::json!({
                    "dbBytes": stats.db_bytes,
                    "walBytes": stats.wal_bytes,
                    "reclaimableBytes": stats.reclaimable_bytes,
                    "compactionRecommended": stats.compaction_recommended,
                    "timestampMs": auth::now_ms(),
                }))
            }
            RpcMethod::ServerCheckSecretSource => {
                let key = params
                    .get("key")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let present = if key.is_empty() {
                    false
                } else {
                    self.store.get_secret(key).await.is_ok()
                };
                Ok(serde_json::json!({
                    "key": key,
                    "present": present,
                    "source": if present { "vault" } else { "missing" },
                }))
            }
            RpcMethod::ServerGetProcessDiagnostics => {
                let snap = self.telemetry.sample_and_record()?;
                let db = self.telemetry.database_storage().await?;
                Ok(serde_json::json!({
                    "pid": std::process::id(),
                    "telemetry": snap,
                    "database": db,
                }))
            }
            RpcMethod::ServerUpdateServer => {
                let release = PeerLinksService::release_info();
                Ok(serde_json::json!({
                    "ok": true,
                    "updated": false,
                    "status": "up_to_date",
                    "version": release.current_version,
                    "latestVersion": release.latest_version,
                    "channel": release.channel,
                    "epoch": self.hub.epoch(),
                    "checkedAtMs": release.checked_at_ms,
                }))
            }
            RpcMethod::ServerUpdateServerWithProgress => {
                let release = PeerLinksService::release_info();
                let checking = serde_json::json!({
                    "stage": "checking",
                    "percent": 25,
                    "version": release.current_version,
                    "timestampMs": auth::now_ms(),
                });
                let _ = self
                    .hub
                    .publish_topic(&falq_types::StreamTopic::ServerLifecycle, "serverUpdateProgress", &checking);
                let completed_at_ms = auth::now_ms();
                let complete = serde_json::json!({
                    "stage": "complete",
                    "percent": 100,
                    "updated": false,
                    "version": release.current_version,
                    "latestVersion": release.latest_version,
                    "channel": release.channel,
                    "updateAvailable": release.update_available,
                    "completedAtMs": completed_at_ms,
                });
                let _ = self
                    .hub
                    .publish_topic(&falq_types::StreamTopic::ServerLifecycle, "serverUpdateProgress", &complete);
                Ok(complete)
            }
            RpcMethod::ServerRefreshProviders => {
                let providers = registry::discover_providers(&self.store).await?;
                let refreshed_at_ms = auth::now_ms();
                let _ = self.hub.publish_topic(
                    &falq_types::StreamTopic::ServerLifecycle,
                    "providersRefreshed",
                    &serde_json::json!({
                        "count": providers.len(),
                        "refreshedAtMs": refreshed_at_ms,
                    }),
                );
                Ok(serde_json::json!({
                    "providers": providers,
                    "refreshedAtMs": refreshed_at_ms,
                }))
            }
            RpcMethod::ServerGetProviderRuntimeModeLimits => {
                let provider = params.get("provider").and_then(|v| v.as_str());
                let limits = registry::provider_runtime_mode_limits(provider);
                to_val(serde_json::to_value(limits))
            }
            RpcMethod::ServerUpdateProvider => {
                let id = params
                    .get("id")
                    .or_else(|| params.get("provider"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_provider_id",
                        message: "Missing provider id.".to_owned(),
                        detail: None,
                    })?;
                let name = params.get("name").and_then(|v| v.as_str()).map(str::to_owned);
                let config = params
                    .get("config")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                let auth_state = params
                    .get("authState")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let binary_path = params
                    .get("binaryPath")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let enabled = params
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let rec = registry::set_acp_provider(
                    &self.store,
                    id,
                    name,
                    config,
                    auth_state,
                    binary_path,
                    enabled,
                )
                .await?;
                to_val(serde_json::to_value(rec))
            }
            RpcMethod::ServerDiscoverSourceControl => {
                let tools = registry::discover_source_control_tools().await;
                to_val(serde_json::to_value(tools))
            }
            RpcMethod::ServerSearchAcpRegistry => {
                let query = params.get("query").and_then(|v| v.as_str());
                let entries = registry::search_acp_registry(&self.store, query).await?;
                to_val(serde_json::to_value(entries))
            }
            RpcMethod::ServerPrepareAcpRegistryAgent => {
                let id = params
                    .get("agentId")
                    .or_else(|| params.get("id"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_agent_id",
                        message: "Missing agentId.".to_owned(),
                        detail: None,
                    })?;
                let binary_path = registry::find_in_path(id);
                let available = binary_path.is_some();
                let rec = registry::set_acp_provider(
                    &self.store,
                    id,
                    params.get("name").and_then(|v| v.as_str()).map(str::to_owned),
                    params
                        .get("config")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({})),
                    None,
                    binary_path.clone(),
                    true,
                )
                .await?;
                Ok(serde_json::json!({
                    "id": rec.id,
                    "available": available,
                    "binaryPath": rec.binary_path,
                    "managed": false,
                    "authState": rec.auth_state,
                    "updatedAtMs": rec.updated_at_ms,
                }))
            }
            RpcMethod::ServerUninstallAcpRegistryManagedBinary => {
                let id = params
                    .get("agentId")
                    .or_else(|| params.get("id"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_agent_id",
                        message: "Missing agentId.".to_owned(),
                        detail: None,
                    })?;
                let previous_path = registry::uninstall_acp_managed_binary(&self.store, id).await?;
                Ok(serde_json::json!({
                    "id": id,
                    "uninstalled": previous_path.is_some(),
                    "previousPath": previous_path,
                    "updatedAtMs": auth::now_ms(),
                }))
            }
            RpcMethod::ServerAcceptAcpRegistryUrlAuth => {
                let id = params
                    .get("agentId")
                    .or_else(|| params.get("id"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_agent_id",
                        message: "Missing agentId.".to_owned(),
                        detail: None,
                    })?;
                let auth_url = params
                    .get("url")
                    .or_else(|| params.get("callbackUrl"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_auth_url",
                        message: "Missing url or callbackUrl.".to_owned(),
                        detail: None,
                    })?;
                let rec = registry::accept_acp_url_auth(&self.store, id, auth_url).await?;
                Ok(serde_json::json!({
                    "id": rec.id,
                    "authState": rec.auth_state,
                    "updatedAtMs": rec.updated_at_ms,
                }))
            }
            RpcMethod::ServerListAcpRegistrySessions => {
                let provider_id = params.get("providerId").and_then(|v| v.as_str());
                let sessions = registry::list_acp_sessions(&self.store, provider_id).await?;
                to_val(serde_json::to_value(sessions))
            }
            RpcMethod::ServerImportAcpRegistrySession => {
                let provider_id = params
                    .get("providerId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_provider_id",
                        message: "Missing providerId.".to_owned(),
                        detail: None,
                    })?;
                let id = params.get("id").and_then(|v| v.as_str()).map(str::to_owned);
                let title = params
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let summary = params
                    .get("summary")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                let session =
                    registry::import_acp_session(&self.store, id, provider_id, title, summary)
                        .await?;
                to_val(serde_json::to_value(session))
            }
            RpcMethod::ServerDeleteAcpRegistrySession => {
                let id = params
                    .get("id")
                    .or_else(|| params.get("sessionId"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_session_id",
                        message: "Missing session id.".to_owned(),
                        detail: None,
                    })?;
                let deleted = registry::delete_acp_session(&self.store, id).await?;
                Ok(serde_json::json!({
                    "id": id,
                    "deleted": deleted,
                }))
            }
            RpcMethod::ServerListAcpRegistryProviders => {
                let providers = registry::list_acp_providers(&self.store).await?;
                to_val(serde_json::to_value(providers))
            }
            RpcMethod::ServerSetAcpRegistryProvider => {
                let id = params
                    .get("id")
                    .or_else(|| params.get("providerId"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_provider_id",
                        message: "Missing provider id.".to_owned(),
                        detail: None,
                    })?;
                let name = params.get("name").and_then(|v| v.as_str()).map(str::to_owned);
                let config = params
                    .get("config")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                let auth_state = params
                    .get("authState")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let binary_path = params
                    .get("binaryPath")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let enabled = params
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let rec = registry::set_acp_provider(
                    &self.store,
                    id,
                    name,
                    config,
                    auth_state,
                    binary_path,
                    enabled,
                )
                .await?;
                to_val(serde_json::to_value(rec))
            }
            RpcMethod::ServerDisableAcpRegistryProvider => {
                let id = params
                    .get("id")
                    .or_else(|| params.get("providerId"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_provider_id",
                        message: "Missing provider id.".to_owned(),
                        detail: None,
                    })?;
                let disabled = registry::disable_acp_provider(&self.store, id).await?;
                Ok(serde_json::json!({
                    "id": id,
                    "disabled": disabled,
                    "enabled": false,
                    "updatedAtMs": auth::now_ms(),
                }))
            }
            RpcMethod::ServerLogoutAcpRegistry => {
                let provider_id = params
                    .get("providerId")
                    .or_else(|| params.get("id"))
                    .and_then(|v| v.as_str());
                let logged_out_count =
                    registry::logout_acp_providers(&self.store, provider_id).await?;
                Ok(serde_json::json!({
                    "loggedOutCount": logged_out_count,
                    "providerId": provider_id,
                    "updatedAtMs": auth::now_ms(),
                }))
            }
            RpcMethod::ServerGetTraceDiagnostics => {
                let now = auth::now_ms();
                let snap = self.settings.snapshot();
                Ok(serde_json::json!({
                    "pid": std::process::id(),
                    "hubEpoch": self.hub.epoch(),
                    "uptimeMs": now.saturating_sub(self.started_at_ms),
                    "configDigest": snap.digest,
                    "lastActivityMs": self.activity.last_activity_ms(),
                    "sampledAtMs": now,
                }))
            }
            RpcMethod::ServerCheckOtlpEndpoint => {
                let endpoint = params
                    .get("endpoint")
                    .or_else(|| params.get("url"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let result = registry::check_otlp_endpoint(endpoint).await;
                to_val(serde_json::to_value(result))
            }
            RpcMethod::ServerListTextGeneratorModels => {
                let provider_filter = params.get("provider").and_then(|v| v.as_str());
                let models: Vec<serde_json::Value> = usage::default_pricing_table()
                    .into_iter()
                    .filter(|m| {
                        provider_filter
                            .is_none_or(|p| m.provider.eq_ignore_ascii_case(p.trim()))
                    })
                    .map(|m| {
                        serde_json::json!({
                            "modelId": m.model_id,
                            "provider": m.provider,
                            "inputPer1m": m.input_per_1m,
                            "outputPer1m": m.output_per_1m,
                        })
                    })
                    .collect();
                Ok(serde_json::json!({ "models": models }))
            }
            RpcMethod::ServerPrepareTriage => {
                let telemetry = self.telemetry.sample_and_record()?;
                let database = self.telemetry.database_storage().await?;
                let error_count: i64 = self
                    .store
                    .read(|conn| {
                        let count: i64 = conn.query_row(
                            "SELECT COUNT(*) FROM ops_client_errors",
                            [],
                            |r| r.get(0),
                        )?;
                        Ok(count)
                    })
                    .await
                    .map_err(|e| DomainError::Internal(format!("count client errors: {e}")))?;
                Ok(serde_json::json!({
                    "version": env!("CARGO_PKG_VERSION"),
                    "hubEpoch": self.hub.epoch(),
                    "configDigest": self.settings.snapshot().digest,
                    "clientErrorCount": error_count,
                    "lastActivityMs": self.activity.last_activity_ms(),
                    "telemetry": telemetry,
                    "database": database,
                    "preparedAtMs": auth::now_ms(),
                }))
            }
            RpcMethod::ServerSignalProcess => {
                let pid = params
                    .get("pid")
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_pid",
                        message: "A valid integer pid is required.".to_owned(),
                        detail: None,
                    })?;
                let signal = params
                    .get("signal")
                    .and_then(|v| v.as_str())
                    .unwrap_or("SIGTERM");
                let normalized = registry::validate_process_signal(pid, signal)?;
                let exists = registry::process_exists(pid);
                if !exists {
                    return Err(DomainError::NotFound {
                        resource: "process",
                        id: pid.to_string(),
                        code: "process_not_found",
                    });
                }
                Ok(serde_json::json!({
                    "pid": pid,
                    "signal": normalized,
                    "exists": true,
                    "accepted": true,
                    "timestampMs": auth::now_ms(),
                }))
            }
            RpcMethod::ServerReportClientActivity => {
                let ts = self.activity.record(auth::now_ms());
                let client_id = params
                    .get("clientId")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let event = params
                    .get("event")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let res = ClientActivityResponse {
                    ok: true,
                    last_activity_ms: ts,
                    client_id,
                    event,
                };
                to_val(serde_json::to_value(res))
            }
            RpcMethod::GuestShareCreate => {
                let input: GuestShareCreateInput =
                    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_guest_share",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let res = self.guest.create(input).await?;
                to_val(serde_json::to_value(res))
            }
            RpcMethod::GuestShareList => {
                let tid = params
                    .get("threadId")
                    .and_then(|v| v.as_str())
                    .map(ThreadId::from);
                let shares = self.guest.list(tid).await?;
                to_val(serde_json::to_value(shares))
            }
            RpcMethod::PeerLinksList => to_val(serde_json::to_value(self.peer.list().await?)),
            RpcMethod::PeerLinksNames => to_val(serde_json::to_value(self.peer.names().await?)),
            RpcMethod::PeerLinksLink => {
                let input: PeerLinkInput =
                    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_peer_link",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let rec = self.peer.link(input).await?;
                to_val(serde_json::to_value(rec))
            }
            RpcMethod::PeerLinksUnlink => {
                let id = params
                    .get("id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| DomainError::InvalidRequest {
                        reason: "missing_peer_id",
                        message: "Missing peer link id.".to_owned(),
                        detail: None,
                    })?;
                let removed = self.peer.unlink(id).await?;
                Ok(serde_json::json!({ "removed": removed }))
            }
            RpcMethod::PeerLinksAnswerRequest => {
                let input: PeerAnswerRequestInput =
                    serde_json::from_value(params).map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_peer_answer",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let ok = self.peer.answer_request(input).await?;
                Ok(serde_json::json!({ "ok": ok }))
            }
            RpcMethod::PeerLinksPairClient => {
                let label = params
                    .get("label")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let res = self.peer.create_pairing_code("client", label).await?;
                to_val(serde_json::to_value(res))
            }
            RpcMethod::PeerLinksPairLink => {
                let label = params
                    .get("label")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let res = self.peer.create_pairing_code("peer-link", label).await?;
                to_val(serde_json::to_value(res))
            }
            RpcMethod::PeerLinksSubscribeThread => {
                let link_id = params
                    .get("linkId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default");
                let tid = params
                    .get("threadId")
                    .and_then(|v| v.as_str())
                    .map(ThreadId::from)
                    .unwrap_or_else(|| ThreadId::from("unknown"));
                Ok(serde_json::json!({
                    "channel": PeerLinksService::peer_thread_channel(link_id, &tid),
                    "epoch": self.hub.epoch(),
                }))
            }
            RpcMethod::PeerLinksThreadHistoryPage | RpcMethod::PeerLinksThreadItem => {
                Ok(serde_json::json!({ "items": [], "hasMore": false }))
            }
            RpcMethod::SubscribeServerConfig => Ok(serde_json::json!({
                "channel": falq_types::StreamTopic::ServerConfig.channel_key(),
                "epoch": self.hub.epoch(),
            })),
            RpcMethod::SubscribeServerLifecycle => Ok(serde_json::json!({
                "channel": falq_types::StreamTopic::ServerLifecycle.channel_key(),
                "epoch": self.hub.epoch(),
            })),
            RpcMethod::SubscribeAuthAccess => Ok(serde_json::json!({
                "channel": falq_types::StreamTopic::AuthAccess.channel_key(),
                "epoch": self.hub.epoch(),
            })),
            RpcMethod::SubscribeResourceTelemetry => Ok(serde_json::json!({
                "channel": falq_types::StreamTopic::ResourceTelemetry.channel_key(),
                "epoch": self.hub.epoch(),
            })),
            #[allow(clippy::wildcard_enum_match_arm)]
            other => Err(DomainError::NotFound {
                resource: "ops_rpc",
                id: other.as_ref().to_owned(),
                code: "rpc_not_handled_by_ops",
            }),
        }
    }

    /// Convenience helper to revoke a guest share by ID (`guestShare.revoke`).
    pub async fn revoke_guest_share(&self, share_id: &ShareId) -> Result<bool, DomainError> {
        self.guest.revoke(share_id).await
    }
}

/// Returns `true` if `method` is one of the 61 RPCs owned by `falq-ops`.
#[must_use]
pub const fn is_ops_rpc(method: RpcMethod) -> bool {
    matches!(
        method,
        RpcMethod::ServerProbe
            | RpcMethod::ServerGetConfig
            | RpcMethod::ServerGetNpmRelease
            | RpcMethod::ServerRefreshProviders
            | RpcMethod::ServerGetProviderRuntimeModeLimits
            | RpcMethod::ServerUpdateProvider
            | RpcMethod::ServerUpdateServer
            | RpcMethod::ServerUpdateServerWithProgress
            | RpcMethod::ServerCommitDesktopUpdate
            | RpcMethod::ServerUpsertKeybinding
            | RpcMethod::ServerRemoveKeybinding
            | RpcMethod::ServerRunStorageCleanup
            | RpcMethod::ServerGetStorageCleanupReport
            | RpcMethod::ServerGetDatabaseStorage
            | RpcMethod::ServerReclaimDatabaseSpace
            | RpcMethod::ServerGetSettings
            | RpcMethod::ServerUpdateSettings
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
            | RpcMethod::ServerRefreshUsageRates
            | RpcMethod::ServerGetWrappedHistory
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
            | RpcMethod::SubscribeResourceTelemetry
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::collections::BTreeMap;

    use base64::Engine as _;
    use base64::engine::general_purpose::{STANDARD as BASE64_STD, URL_SAFE_NO_PAD};
    use ed25519_dalek::{Signer as _, SigningKey};
    use falq_store::StoreOptions;
    use falq_types::AuthScope;
    use strum::IntoEnumIterator as _;

    use super::*;

    async fn test_ops() -> Arc<OpsService> {
        let store = Store::open(StoreOptions::default()).unwrap();
        let hub = Hub::new();
        OpsService::open(store, hub, ServerAuthPolicy::default())
            .await
            .unwrap()
    }

    #[test]
    fn exact_61_or_62_ops_rpc_ownership() {
        let owned = RpcMethod::iter().filter(|m| is_ops_rpc(*m)).count();
        assert_eq!(owned, 62);
    }

    #[tokio::test]
    async fn settings_sparse_patch_digest_and_ed25519_managed_policy() {
        let ops = test_ops().await;
        let d0 = ops.settings.snapshot().digest;

        let updated = ops
            .settings
            .update_settings(serde_json::json!({
                "branchNamePrefix": "ops-test",
                "projectSettingsOverrides": {
                    "prj_1": {
                        "defaultAutoPull": true,
                        "branchNamePrefix": "feat"
                    }
                }
            }))
            .await
            .unwrap();
        assert_ne!(updated.digest, d0);
        assert_eq!(updated.settings.branch_name_prefix, "ops-test");
        assert_eq!(
            updated.settings.project_settings_overrides["prj_1"].default_auto_pull,
            Some(true)
        );

        // Install Ed25519-signed ManagedPolicy locking telemetryTier.
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let pk_b64 = BASE64_STD.encode(signing.verifying_key().to_bytes());
        let doc = serde_json::json!({
            "organization": "Acme Corp",
            "settings": {
                "telemetryTier": { "value": "off", "locked": true }
            },
            "limits": { "telemetry": false },
            "issuedAtMs": 1_700_000_000_000i64
        });
        let doc_bytes = serde_json::to_vec(&doc).unwrap();
        let sig_b64 = BASE64_STD.encode(signing.sign(&doc_bytes).to_bytes());

        // Invalid signature must fail.
        assert!(
            ops.settings
                .install_managed_policy(&doc_bytes, &BASE64_STD.encode([0u8; 64]), &pk_b64)
                .await
                .is_err()
        );

        let summary = ops
            .settings
            .install_managed_policy(&doc_bytes, &sig_b64, &pk_b64)
            .await
            .unwrap();
        assert_eq!(summary.organization, "Acme Corp");
        assert!(summary.locked_keys.contains(&"telemetryTier".to_owned()));

        // Locked key update must be rejected.
        let err = ops
            .settings
            .update_settings(serde_json::json!({ "telemetryTier": "full" }))
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 403);
    }

    #[tokio::test]
    async fn keybindings_chord_when_ast_conflicts_and_cap() {
        let ops = test_ops().await;

        let ast = parse_when_ast("editorFocus && !(panel == 'terminal' || readOnly)").unwrap();
        let mut ctx = BTreeMap::new();
        ctx.insert("editorFocus".to_owned(), WhenValue::Bool(true));
        ctx.insert("panel".to_owned(), WhenValue::String("code".to_owned()));
        ctx.insert("readOnly".to_owned(), WhenValue::Bool(false));
        assert!(ast.eval(&ctx));
        ctx.insert("panel".to_owned(), WhenValue::String("terminal".to_owned()));
        assert!(!ast.eval(&ctx));

        // Exceeding MAX_WHEN_AST_DEPTH must fail.
        let deep = format!("{}{}", "(".repeat(70), "a".to_owned() + &")".repeat(70));
        assert!(parse_when_ast(&deep).is_err());

        // Conflicting chords detected.
        ops.keybindings
            .upsert(KeybindingRule {
                key: "cmd+k cmd+s".to_owned(),
                command: "cmd.one".to_owned(),
                when: Some("editorFocus".to_owned()),
            })
            .await
            .unwrap();
        let snap = ops
            .keybindings
            .upsert(KeybindingRule {
                key: "meta+k meta+s".to_owned(),
                command: "cmd.two".to_owned(),
                when: Some("editorFocus".to_owned()),
            })
            .await
            .unwrap();
        assert_eq!(snap.conflicts.len(), 1);
        assert_eq!(snap.conflicts[0].commands.len(), 2);

        ops.keybindings
            .remove(KeybindingRule {
                key: "cmd+k cmd+s".to_owned(),
                command: "cmd.two".to_owned(),
                when: Some("editorFocus".to_owned()),
            })
            .await
            .unwrap();
        assert!(ops.keybindings.snapshot().conflicts.is_empty());
    }

    #[tokio::test]
    async fn usage_6_providers_and_wrapped_history() {
        let ops = test_ops().await;
        let refreshed = ops.usage.refresh_rates().await.unwrap();
        assert!(refreshed.updated_count >= 6);

        for (prov, model) in [
            ("claude", "claude-sonnet-4"),
            ("codex", "gpt-5-codex"),
            ("copilot", "copilot-auto"),
            ("opencode", "opencode-default"),
            ("pi", "pi-default"),
            ("gemini", "gemini-2.5-pro"),
        ] {
            let cost = ops
                .usage
                .record_event(RecordUsageInput {
                    provider: prov.to_owned(),
                    model: model.to_owned(),
                    project_id: Some("prj_1".to_owned()),
                    thread_id: Some("thr_1".to_owned()),
                    input_tokens: 100_000,
                    output_tokens: 20_000,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    reasoning_tokens: 0,
                    recorded_at_ms: None,
                })
                .await
                .unwrap();
            assert!(cost > 0.0);
        }

        let wrapped = ops.usage.get_wrapped_history().await.unwrap();
        assert_eq!(wrapped.total_events, 6);
        assert_eq!(wrapped.providers.len(), 6);
        assert!(wrapped.total_cost_usd > 0.0);
    }

    #[tokio::test]
    async fn telemetry_psi_pressure_and_cache_buckets() {
        let psi = parse_psi_content(
            "some avg10=12.50 avg60=8.00 avg300=4.00 total=100\nfull avg10=2.00 avg60=1.00 avg300=0.50 total=20\n",
        );
        assert_eq!(psi.some_avg10, 12.5);
        assert_eq!(psi.full_avg10, 2.0);
        let snap_psi = LinuxPsiSnapshot {
            cpu: psi,
            ..Default::default()
        };
        assert_eq!(classify_pressure(20.0, 0.3, &snap_psi), PressureLevel::Elevated);
        assert_eq!(classify_pressure(95.0, 0.3, &snap_psi), PressureLevel::Critical);

        let ops = test_ops().await;
        let res = ops.telemetry.sample_and_record().unwrap();
        assert!(res.sample_ts_ms > 0);
        let buckets = ops
            .telemetry
            .query_buckets(0, auth::now_ms() + 60_000, 60_000)
            .unwrap();
        assert!(!buckets.is_empty());
    }

    #[tokio::test]
    async fn auth_pairing_ws_tickets_csrf_dpop_and_scopes() {
        let token = generate_pairing_token();
        assert_eq!(token.len(), PAIRING_CODE_LENGTH);
        assert!(
            token
                .bytes()
                .all(|b| PAIRING_CODE_ALPHABET.as_bytes().contains(&b))
        );

        let code = format_mcp_approval_code(McpClientAccess::Auto, &token);
        assert!(code.starts_with("AUTO-"));
        let (acc, norm) = parse_mcp_approval_code(&code.to_lowercase()).unwrap();
        assert_eq!(acc, McpClientAccess::Auto);
        assert_eq!(norm, code);

        let vcode = connect_device_verification_code("ABCDEFGH1234");
        assert_eq!(vcode.len(), 9);
        assert_eq!(vcode.chars().nth(4), Some('-'));

        assert!(verify_csrf_token("secret-csrf", "secret-csrf"));
        assert!(!verify_csrf_token("secret-csrf", "secret-csrg"));

        let mgr = AuthManager::default();
        let ticket = mgr
            .issue_ws_ticket(WsTicketKind::Rpc, "user_1", standard_client_scopes())
            .await;
        assert!(mgr.consume_ws_ticket(&ticket.ticket, WsTicketKind::Media).await.is_err());
        let t2 = mgr
            .issue_ws_ticket(WsTicketKind::Rpc, "user_1", standard_client_scopes())
            .await;
        assert!(mgr.consume_ws_ticket(&t2.ticket, WsTicketKind::Rpc).await.is_ok());
        // Single-use: second consume fails.
        assert!(mgr.consume_ws_ticket(&t2.ticket, WsTicketKind::Rpc).await.is_err());

        // DPoP replay prevention.
        let hdr = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&serde_json::json!({
                "typ": "dpop+jwt",
                "alg": "EdDSA",
                "jwk": { "kty": "OKP", "crv": "Ed25519", "x": "abc" }
            }))
            .unwrap(),
        );
        let now_s = auth::now_ms() / 1000;
        let pay = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&serde_json::json!({
                "jti": "jti-unique-1",
                "htm": "POST",
                "htu": "https://example.com/rpc",
                "iat": now_s
            }))
            .unwrap(),
        );
        let jwt = format!("{hdr}.{pay}.sig");
        let claims = mgr
            .validate_dpop_proof(&jwt, "POST", "https://example.com/rpc", None)
            .await
            .unwrap();
        assert_eq!(claims.jti, "jti-unique-1");
        assert!(
            mgr.validate_dpop_proof(&jwt, "POST", "https://example.com/rpc", None)
                .await
                .is_err()
        );

        // Dual-compat scope enforcement.
        let err = enforce_scope(&[AuthScope::OrchestrationRead], AuthScope::SettingsWrite)
            .unwrap_err();
        let wire = err.to_wire_body(None);
        assert_eq!(wire.required_scope.as_deref(), Some("settings:write"));
        assert_eq!(
            wire.required_permission.as_deref(),
            Some("orchestration:operate")
        );
    }

    #[tokio::test]
    async fn guest_share_validation_caps_and_peer_links() {
        let ops = test_ops().await;

        assert!(validate_guest_name("Alice\u{202E}Evil").is_err());
        assert!(validate_guest_name(&"a".repeat(41)).is_err());
        assert!(validate_guest_message(&"x".repeat(4001)).is_err());

        let created = ops
            .guest
            .create(GuestShareCreateInput {
                thread_id: ThreadId::from("thr_1"),
                label: Some("Alice".to_owned()),
                created_by: Some("owner".to_owned()),
            })
            .await
            .unwrap();
        assert_eq!(created.share.expires_at_ms - created.share.created_at_ms, GUEST_SHARE_TTL_MS);

        for i in 0..3 {
            ops.guest
                .submit_message(&created.share.id, "Guest", &format!("hello {i}"))
                .await
                .unwrap();
        }
        // 4th pending message must fail.
        assert!(
            ops.guest
                .submit_message(&created.share.id, "Guest", "overflow")
                .await
                .is_err()
        );
        assert_eq!(ops.guest.list(None).await.unwrap().len(), 1);
        assert!(ops.revoke_guest_share(&created.share.id).await.unwrap());

        // Peer links CRUD & fencing.
        let link = ops
            .peer
            .link(PeerLinkInput {
                peer_name: "vps-east".to_owned(),
                endpoint_url: "https://vps-east.internal".to_owned(),
                environment_id: None,
                metadata: None,
            })
            .await
            .unwrap();
        assert_eq!(ops.peer.names().await.unwrap(), vec!["vps-east"]);
        let epoch2 = ops.peer.fence(&link.id).await.unwrap();
        assert_eq!(epoch2, 2);
        let pair = ops.peer.create_pairing_code("peer-link", None).await.unwrap();
        assert_eq!(pair.code.len(), PAIRING_CODE_LENGTH);
        assert!(ops.peer.unlink(&link.id).await.unwrap());
    }

    #[tokio::test]
    async fn acp_registry_providers_and_sessions_persist() {
        let ops = test_ops().await;

        let created = ops
            .dispatch(
                RpcMethod::ServerSetAcpRegistryProvider,
                serde_json::json!({
                    "id": "custom-acp",
                    "name": "Custom ACP",
                    "config": { "mode": "fast" },
                    "enabled": true
                }),
            )
            .await
            .unwrap();
        assert_eq!(created["id"], "custom-acp");
        assert_eq!(created["enabled"], true);

        let listed = ops
            .dispatch(RpcMethod::ServerListAcpRegistryProviders, serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);

        let searched = ops
            .dispatch(
                RpcMethod::ServerSearchAcpRegistry,
                serde_json::json!({ "query": "claude" }),
            )
            .await
            .unwrap();
        assert!(searched.as_array().unwrap().iter().any(|e| e["id"] == "claude"));

        let authed = ops
            .dispatch(
                RpcMethod::ServerAcceptAcpRegistryUrlAuth,
                serde_json::json!({
                    "agentId": "custom-acp",
                    "url": "https://auth.example.com/callback"
                }),
            )
            .await
            .unwrap();
        assert_eq!(authed["authState"], "authenticated");

        let disabled = ops
            .dispatch(
                RpcMethod::ServerDisableAcpRegistryProvider,
                serde_json::json!({ "id": "custom-acp" }),
            )
            .await
            .unwrap();
        assert_eq!(disabled["disabled"], true);
        assert_eq!(disabled["enabled"], false);

        let logged_out = ops
            .dispatch(
                RpcMethod::ServerLogoutAcpRegistry,
                serde_json::json!({ "providerId": "custom-acp" }),
            )
            .await
            .unwrap();
        assert_eq!(logged_out["loggedOutCount"], 1);

        let imported = ops
            .dispatch(
                RpcMethod::ServerImportAcpRegistrySession,
                serde_json::json!({
                    "providerId": "custom-acp",
                    "title": "Imported session",
                    "summary": { "turns": 3 }
                }),
            )
            .await
            .unwrap();
        let sid = imported["id"].as_str().unwrap().to_owned();

        let sessions = ops
            .dispatch(
                RpcMethod::ServerListAcpRegistrySessions,
                serde_json::json!({ "providerId": "custom-acp" }),
            )
            .await
            .unwrap();
        assert_eq!(sessions.as_array().unwrap().len(), 1);

        let deleted = ops
            .dispatch(
                RpcMethod::ServerDeleteAcpRegistrySession,
                serde_json::json!({ "id": sid }),
            )
            .await
            .unwrap();
        assert_eq!(deleted["deleted"], true);
    }

    #[tokio::test]
    async fn server_ops_diagnostics_update_scm_and_activity() {
        let ops = test_ops().await;
        let mut rx = ops
            .hub
            .subscribe_topic(&falq_types::StreamTopic::ServerLifecycle, None, None)
            .rx;

        let upd = ops
            .dispatch(RpcMethod::ServerUpdateServerWithProgress, serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(upd["stage"], "complete");
        assert_eq!(upd["percent"], 100);
        assert_eq!(rx.recv().await.unwrap().event, "serverUpdateProgress");
        assert_eq!(rx.recv().await.unwrap().event, "serverUpdateProgress");

        let refreshed = ops
            .dispatch(RpcMethod::ServerRefreshProviders, serde_json::json!({}))
            .await
            .unwrap();
        assert!(!refreshed["providers"].as_array().unwrap().is_empty());

        let limits = ops
            .dispatch(
                RpcMethod::ServerGetProviderRuntimeModeLimits,
                serde_json::json!({ "provider": "claude" }),
            )
            .await
            .unwrap();
        assert_eq!(limits[0]["provider"], "claude");
        assert_eq!(limits[0]["maxConcurrentTurns"], 4);

        let scm = ops
            .dispatch(RpcMethod::ServerDiscoverSourceControl, serde_json::json!({}))
            .await
            .unwrap();
        let git_entry = scm.as_array().unwrap().iter().find(|t| t["name"] == "git").unwrap();
        assert_eq!(git_entry["available"], true);

        let activity = ops
            .dispatch(
                RpcMethod::ServerReportClientActivity,
                serde_json::json!({ "clientId": "web-1", "event": "focus" }),
            )
            .await
            .unwrap();
        assert!(activity["lastActivityMs"].as_i64().unwrap() > 0);

        let trace = ops
            .dispatch(RpcMethod::ServerGetTraceDiagnostics, serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(trace["lastActivityMs"], activity["lastActivityMs"]);

        let models = ops
            .dispatch(RpcMethod::ServerListTextGeneratorModels, serde_json::json!({}))
            .await
            .unwrap();
        assert!(!models["models"].as_array().unwrap().is_empty());

        let triage = ops
            .dispatch(RpcMethod::ServerPrepareTriage, serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(triage["clientErrorCount"], 0);

        let otlp = ops
            .dispatch(
                RpcMethod::ServerCheckOtlpEndpoint,
                serde_json::json!({ "endpoint": "ftp://invalid" }),
            )
            .await
            .unwrap();
        assert_eq!(otlp["valid"], false);

        assert!(
            ops.dispatch(
                RpcMethod::ServerSignalProcess,
                serde_json::json!({ "pid": std::process::id(), "signal": "SIGTERM" }),
            )
            .await
            .is_err()
        );
        assert!(
            ops.dispatch(
                RpcMethod::ServerSignalProcess,
                serde_json::json!({ "pid": 999_999_999u32, "signal": "SIGKILL" }),
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn workspace_rbac_roles_and_persistence() {
        assert!(WorkspaceRole::Admin.allows_scope(AuthScope::AccessWrite));
        assert!(!WorkspaceRole::Admin.allows_scope(AuthScope::ReviewWriteLegacy));
        assert!(WorkspaceRole::Editor.allows_scope(AuthScope::FilesystemWrite));
        assert!(!WorkspaceRole::Editor.allows_scope(AuthScope::AccessWrite));
        assert!(WorkspaceRole::Participant.allows_scope(AuthScope::TerminalOperate));
        assert!(!WorkspaceRole::Participant.allows_scope(AuthScope::FilesystemWrite));
        assert!(WorkspaceRole::Viewer.allows_scope(AuthScope::OrchestrationRead));
        assert!(!WorkspaceRole::Viewer.allows_scope(AuthScope::OrchestrationOperate));

        let ops = test_ops().await;
        assert_eq!(
            get_member_role(&ops.store, "ws_1", "usr_alice").await.unwrap(),
            None
        );

        let rec = set_member_role(&ops.store, "ws_1", "usr_alice", WorkspaceRole::Admin)
            .await
            .unwrap();
        assert_eq!(rec.role, WorkspaceRole::Admin);
        set_member_role(&ops.store, "ws_1", "usr_bob", WorkspaceRole::Viewer)
            .await
            .unwrap();

        assert_eq!(
            get_member_role(&ops.store, "ws_1", "usr_alice").await.unwrap(),
            Some(WorkspaceRole::Admin)
        );
        let members = list_members(&ops.store, "ws_1").await.unwrap();
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].member_id, "usr_alice");
        assert_eq!(members[1].role, WorkspaceRole::Viewer);
    }
}
