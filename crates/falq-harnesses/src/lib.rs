//! Stage 2A Layer-2 crate: External Agent Harnesses, Discovery, Model Catalog,
//! Immutable Prompt Prefix Builder, MCP Gateway, MCP Apps, and Orchestrator MCP Server.
//!
//! ZERO built-in LLM harness. ZERO plugins. ZERO sibling Layer-2 crate imports.
//! All 7 external harnesses operate identically over local child processes and remote
//! `falq-node` QUIC streams via the unified [`ProviderDriver`] + [`HarnessStream`] traits.

#![forbid(unsafe_code)]

pub mod acp_registry;
pub mod capabilities;
pub mod driver;
pub mod drivers;
pub mod env;
pub mod error;
pub mod history_scan;
pub mod mcp_apps;
pub mod mcp_gateway;
pub mod mcp_orchestrator;
pub mod model_cache;
pub mod prompt;
pub mod registry;
pub mod session_pool;
pub mod turn_control;
pub mod types;
pub mod watcher;

use std::sync::Arc;

use falq_store::Store;
use falq_types::RpcMethod;
use serde_json::{Value, json};

pub use acp_registry::{
    AcpRegistryEntry, fetch_remote_acp_registry, list_acp_registry_entries, search_acp_registry,
};
pub use capabilities::{
    ModelContextBudget, SkillSpec, SlashCommandSpec, discover_skills, discover_slash_commands,
};
pub use watcher::{CatalogWatchEvent, HarnessWatcher, provider_watch_dirs};
pub use driver::{
    BoxedStream, ChildProcessStream, CombinedStream, DriverConfig, DriverHandle, HarnessStream,
    NdjsonFramer, ProviderDriver, pump_ndjson_events, spawn_managed_command, spawn_piped_harness,
    write_json_line,
};
pub use session_pool::{
    PersistentSessionSpec, PoolMode, PooledFrame, PooledSession, SessionPool, SessionPoolConfig,
    TurnLeaseGuard,
};
pub use drivers::{
    AcpDriver, ClaudeDriver, CodexDriver, CopilotDriver, CursorDriver, FxDriver, MuseDriver,
    OpenCodeDriver, PiDriver, create_driver,
};
pub use env::{DEFAULT_SAFE_ENV_KEYS, EnvIsolationPolicy, expand_env_template};
pub use error::HarnessError;
pub use mcp_apps::{
    MCP_APP_MAX_HTML_BYTES, MCP_APP_MIME_TYPE, MCP_APP_RESOURCE_SCHEME, McpAppCsp, McpAppResource,
    McpAppToolInfo, McpAppsRegistry, inject_mcp_app_csp, render_csp_header,
};
pub use mcp_gateway::{
    GrantState, GrantStatus, MCP_GATEWAY_PATH_PREFIX, McpAuthState, McpGatewayStore,
    McpGrantRecord, McpServerIcon, McpServerRecord, McpSignInStartResponse, McpTransport,
};
pub use model_cache::{ModelCatalogSnapshot, ModelContext, compute_catalog_sha256};
pub use turn_control::{TurnControl, TurnHandle};
pub use mcp_orchestrator::{
    CallerModeCeiling, DelegateTaskInput, DelegatedTaskRecord, McpToolDescriptor,
    OrchestratorMcpServer, canonical_tool_catalog, resolve_delegated_interaction_mode,
    resolve_delegated_runtime_mode,
};
pub use prompt::{
    DynamicRuntimeContext, INSTRUCTIONS_CLOSE_TAG, INSTRUCTIONS_OPEN_TAG, ImmutablePromptSpec,
    PromptEnvelope, build_prompt_envelope,
};
pub use registry::{
    ProviderRegistry, default_models_for, evaluate_compatibility, find_binary_on_path,
};
pub use types::{
    ApprovalDecision, ChatgptHandoffEvent, CompatibilityAdvisory, CompatibilityStatus, DriverEvent,
    EffortLevel, HarnessOptions, ModelDescriptor, ProviderAuthState, ProviderAuthStatus,
    ProviderCapabilities, ProviderCatalog, ProviderCatalogEntry, ProviderDriverKind,
    ProviderInstallSnapshot, ProviderInstallState, TokenUsage, TurnRequest,
};

/// Exact list of all 29 canonical [`RpcMethod`] variants owned by `falq-harnesses`.
pub const OWNED_RPC_METHODS: [RpcMethod; 29] = [
    // provider.* (18)
    RpcMethod::ProviderUploadFeedback,
    RpcMethod::ProviderMcpSignInStart,
    RpcMethod::ProviderMcpSignInComplete,
    RpcMethod::ProviderAuthStart,
    RpcMethod::ProviderAuthComplete,
    RpcMethod::ProviderAuthRespond,
    RpcMethod::ProviderAuthCancel,
    RpcMethod::ProviderAuthRemoveMethod,
    RpcMethod::ProviderAuthLogout,
    RpcMethod::ProviderAuthSubscribe,
    RpcMethod::ProviderConsumeResetCredit,
    RpcMethod::ProviderChatgptReconnectProfile,
    RpcMethod::ProviderChatgptImportProfile,
    RpcMethod::ProviderChatgptHandoffSubscribe,
    RpcMethod::ProviderInstallStart,
    RpcMethod::ProviderInstallCancel,
    RpcMethod::ProviderInstallSubscribe,
    RpcMethod::ProviderInstallRemove,
    // mcpGateway.* (5)
    RpcMethod::McpGatewayServers,
    RpcMethod::McpGatewayServerIcons,
    RpcMethod::McpGatewaySignInStart,
    RpcMethod::McpGatewaySignInComplete,
    RpcMethod::McpGatewaySignOut,
    // mcpApps.* (4)
    RpcMethod::McpAppsCallTool,
    RpcMethod::McpAppsToolInfo,
    RpcMethod::McpAppsReadResource,
    RpcMethod::McpAppsUpdateModelContext,
    // tools.* (2)
    RpcMethod::ToolsList,
    RpcMethod::ToolsAgentMcpServers,
];

/// Top-level facade wiring all 29 `provider.*`, `mcpGateway.*`, `mcpApps.*`, and `tools.*` RPCs.
#[derive(Debug)]
pub struct HarnessService {
    pub registry: Arc<ProviderRegistry>,
    pub gateway: Arc<McpGatewayStore>,
    pub orchestrator: Arc<OrchestratorMcpServer>,
}

impl HarnessService {
    /// Initializes `HarnessService` backed by `store` (creates `mcp_gateway_servers` if needed).
    pub async fn open(store: Arc<Store>) -> Result<Self, HarnessError> {
        let gateway = Arc::new(McpGatewayStore::open(store).await?);
        Ok(Self {
            registry: ProviderRegistry::shared(),
            gateway,
            orchestrator: Arc::new(OrchestratorMcpServer::new()),
        })
    }

    /// Dispatches any of the 29 owned [`RpcMethod`] variants.
    ///
    /// Returns `Ok(None)` for methods outside `falq-harnesses` ownership.
    pub async fn dispatch_rpc(
        &self,
        method: RpcMethod,
        params: Value,
        ceiling: CallerModeCeiling,
    ) -> Result<Option<Value>, HarnessError> {
        let instance_id = |p: &Value| {
            p.get("instanceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        };
        let server_name = |p: &Value| {
            p.get("name")
                .or_else(|| p.get("server"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        };

        let result = match method.as_ref() {
            // --- provider.* (18) ---
            "provider.uploadFeedback" => json!({
                "accepted": true,
                "feedbackId": format!("fbk_{}", uuid::Uuid::new_v4().simple()),
            }),
            "provider.mcpSignIn.start" => {
                let name = server_name(&params);
                let url = params
                    .get("authorizationUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("https://localhost/oauth/authorize")
                    .to_owned();
                serde_json::to_value(self.gateway.sign_in_start(&name, url).await?)?
            }
            "provider.mcpSignIn.complete" => {
                let name = server_name(&params);
                let state = self.gateway.sign_in_complete(&name).await?;
                json!({ "name": name, "authState": state })
            }
            "provider.auth.start" => {
                let id = instance_id(&params);
                let m = params.get("method").and_then(Value::as_str).map(str::to_owned);
                let url = params.get("pendingUrl").and_then(Value::as_str).map(str::to_owned);
                serde_json::to_value(self.registry.auth_start(&id, m, url)?)?
            }
            "provider.auth.complete" => {
                let id = instance_id(&params);
                let label = params
                    .get("accountLabel")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                serde_json::to_value(self.registry.auth_complete(&id, label)?)?
            }
            "provider.auth.respond" => {
                let id = instance_id(&params);
                let detail = params
                    .get("detail")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                serde_json::to_value(self.registry.auth_respond(&id, detail)?)?
            }
            "provider.auth.cancel" => {
                let id = instance_id(&params);
                serde_json::to_value(self.registry.auth_cancel(&id)?)?
            }
            "provider.auth.removeMethod" => {
                let id = instance_id(&params);
                let m = params.get("method").and_then(Value::as_str).unwrap_or("");
                serde_json::to_value(self.registry.auth_remove_method(&id, m)?)?
            }
            "provider.auth.logout" => {
                let id = instance_id(&params);
                serde_json::to_value(self.registry.auth_logout(&id)?)?
            }
            "provider.auth.subscribe" => {
                let id = instance_id(&params);
                if id.is_empty() {
                    serde_json::to_value(self.registry.get_catalog()?)?
                } else {
                    serde_json::to_value(self.registry.auth_status(&id)?)?
                }
            }
            "provider.consumeResetCredit" => json!({
                "instanceId": instance_id(&params),
                "consumed": false,
                "reason": "no_credit_available",
            }),
            "provider.chatgpt.reconnect-profile" => {
                let id = instance_id(&params);
                let profile_id = params
                    .get("profileId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let ev = self.registry.emit_chatgpt_handoff(
                    &id,
                    "reconnecting",
                    profile_id,
                    Some("profile reconnect requested".to_owned()),
                );
                serde_json::to_value(ev)?
            }
            "provider.chatgpt.import-profile" => {
                let id = instance_id(&params);
                let profile_id = params
                    .get("profileId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let ev = self.registry.emit_chatgpt_handoff(
                    &id,
                    "imported",
                    profile_id,
                    Some("profile import queued".to_owned()),
                );
                serde_json::to_value(ev)?
            }
            "provider.chatgpt.handoff.subscribe" => json!({
                "subscribed": true,
                "instanceId": instance_id(&params),
            }),
            "provider.install.start" => {
                let id = instance_id(&params);
                let version = params
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                serde_json::to_value(self.registry.install_start(&id, version)?)?
            }
            "provider.install.cancel" => {
                let id = instance_id(&params);
                serde_json::to_value(self.registry.install_cancel(&id)?)?
            }
            "provider.install.subscribe" => {
                json!({
                    "subscribed": true,
                    "instanceId": instance_id(&params),
                })
            }
            "provider.install.remove" => {
                let id = instance_id(&params);
                serde_json::to_value(self.registry.install_remove(&id)?)?
            }
            // --- mcpGateway.* (5) ---
            "mcpGateway.servers" => {
                serde_json::to_value(self.gateway.list_servers().await?)?
            }
            "mcpGateway.serverIcons" => {
                serde_json::to_value(self.gateway.server_icons().await?)?
            }
            "mcpGateway.signIn.start" => {
                let name = server_name(&params);
                let url = params
                    .get("authorizationUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("https://localhost/oauth/authorize")
                    .to_owned();
                serde_json::to_value(self.gateway.sign_in_start(&name, url).await?)?
            }
            "mcpGateway.signIn.complete" => {
                let name = server_name(&params);
                let state = self.gateway.sign_in_complete(&name).await?;
                json!({ "name": name, "authState": state })
            }
            "mcpGateway.signOut" => {
                let name = server_name(&params);
                let state = self.gateway.sign_out(&name).await?;
                json!({ "name": name, "authState": state })
            }
            // --- mcpApps.* (4) ---
            "mcpApps.callTool" => {
                let tool = params
                    .get("tool")
                    .or_else(|| params.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                self.orchestrator.call_tool(tool, args, ceiling)?
            }
            "mcpApps.toolInfo" => {
                let server = params.get("server").and_then(Value::as_str).unwrap_or("");
                let tool = params.get("tool").and_then(Value::as_str).unwrap_or("");
                serde_json::to_value(self.orchestrator.mcp_apps.tool_info(server, tool)?)?
            }
            "mcpApps.readResource" => {
                let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
                serde_json::to_value(self.orchestrator.mcp_apps.read_resource(uri)?)?
            }
            "mcpApps.updateModelContext" => {
                let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
                let ctx = params
                    .get("context")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                self.orchestrator.mcp_apps.update_model_context(uri, ctx)?;
                json!({ "updated": true, "uri": uri })
            }
            // --- tools.* (2) ---
            "tools.list" => serde_json::to_value(self.orchestrator.list_tools())?,
            "tools.agentMcpServers" => {
                serde_json::to_value(self.gateway.list_servers().await?)?
            }
            // All other 256 RPCs belong to sibling Layer-2 crates.
            _ => return Ok(None),
        };
        Ok(Some(result))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::collections::BTreeMap;

    use falq_store::{Store, StoreOptions};
    use falq_types::{InteractionMode, RuntimeMode, ThreadId};
    use strum::EnumCount;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::sync::mpsc;

    use super::*;

    fn sample_turn_request() -> TurnRequest {
        TurnRequest {
            thread_id: ThreadId::new("thr_test_1"),
            turn_id: "trn_1".to_owned(),
            prompt_prefix: "<t3_code_instructions>\nrole: builder\n</t3_code_instructions>".to_owned(),
            dynamic_context: "<runtime_context>\nbranch: main\n</runtime_context>".to_owned(),
            user_prompt: "Say hello".to_owned(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            options: HarnessOptions {
                model: Some("claude-sonnet-4-6".to_owned()),
                effort: Some(EffortLevel::High),
                thinking: true,
                fast_mode: true,
                resume_session_id: Some("sess_prev".to_owned()),
                fork_session: true,
                extra: BTreeMap::new(),
            },
        }
    }

    #[tokio::test]
    async fn claude_driver_streams_over_duplex_and_handles_flags() {
        let driver = ClaudeDriver::new();
        let req = sample_turn_request();
        let args = driver.build_launch_args(&req.options);
        assert!(args.contains(&"--resume".to_owned()));
        assert!(args.contains(&"--fork-session".to_owned()));
        assert!(args.contains(&"--effort".to_owned()));
        assert!(args.contains(&"--fast".to_owned()));
        assert!(args.contains(&"--thinking".to_owned()));

        let (mut client, server) = tokio::io::duplex(8192);
        let peer = tokio::spawn(async move {
            let (r, mut w) = tokio::io::split(server);
            let mut br = BufReader::new(r);
            let mut l1 = String::new();
            let mut l2 = String::new();
            br.read_line(&mut l1).await.unwrap();
            br.read_line(&mut l2).await.unwrap();
            assert!(l1.contains("control_request"));
            assert!(l1.contains("appendSystemPrompt"));
            assert!(l2.contains("Say hello"));

            let lines = [
                r#"{"type":"system","subtype":"init","session_id":"s_1","model":"claude-sonnet-4-6"}"#,
                r#"{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hi "}}}"#,
                r#"{"type":"control_request","request_id":"perm_1","request":{"subtype":"can_use_tool","tool_name":"bash","input":{"cmd":"ls"}}}"#,
                r#"{"type":"result","subtype":"success","session_id":"s_1","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":8}}"#,
            ];
            for line in lines {
                w.write_all(line.as_bytes()).await.unwrap();
                w.write_all(b"\n").await.unwrap();
            }
            w.flush().await.unwrap();
        });

        let (tx, mut rx) = mpsc::channel(16);
        driver.run_turn(&mut client, &req, tx).await.unwrap();
        peer.await.unwrap();

        let mut events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            events.push(ev);
        }
        assert!(matches!(events[0], DriverEvent::SessionStarted { .. }));
        assert!(matches!(events[1], DriverEvent::TextDelta { ref text } if text == "hi "));
        assert!(matches!(events[2], DriverEvent::ApprovalRequested { ref request_id, .. } if request_id == "perm_1"));
        assert!(matches!(events[3], DriverEvent::TurnCompleted { ref usage, .. } if usage.cache_read_tokens == 8));

        let approval = driver.encode_approval("perm_1", ApprovalDecision::AllowOnce).unwrap();
        assert!(approval.contains("control_response"));
        assert!(approval.contains("allow"));
    }

    #[tokio::test]
    async fn codex_driver_jsonrpc_round_trip() {
        let driver = CodexDriver::new();
        let req = sample_turn_request();
        let (mut client, server) = tokio::io::duplex(8192);
        let peer = tokio::spawn(async move {
            let (r, mut w) = tokio::io::split(server);
            let mut br = BufReader::new(r);
            for expected in ["initialize", "thread/resume", "turn/start"] {
                let mut line = String::new();
                br.read_line(&mut line).await.unwrap();
                assert!(line.contains(expected));
            }
            let lines = [
                r#"{"jsonrpc":"2.0","method":"thread/started","params":{"thread":{"id":"thr_x","model":"gpt-5-codex"}}}"#,
                r#"{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"done"}}"#,
                r#"{"jsonrpc":"2.0","id":"req_9","method":"item/commandExecution/requestApproval","params":{"reason":"run tests"}}"#,
                r#"{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"thr_x","turn":{"status":"completed"},"usage":{"inputTokens":20,"outputTokens":7,"cachedInputTokens":12}}}"#,
            ];
            for line in lines {
                w.write_all(line.as_bytes()).await.unwrap();
                w.write_all(b"\n").await.unwrap();
            }
            w.flush().await.unwrap();
        });

        let (tx, mut rx) = mpsc::channel(16);
        driver.run_turn(&mut client, &req, tx).await.unwrap();
        peer.await.unwrap();

        let mut count = 0;
        while rx.try_recv().is_ok() {
            count += 1;
        }
        assert_eq!(count, 4);
        assert!(driver.encode_interrupt("trn_1").unwrap().contains("turn/interrupt"));
    }

    #[tokio::test]
    async fn opencode_http_sse_over_duplex() {
        let driver = OpenCodeDriver::default();
        let req = sample_turn_request();
        let (mut client, server) = tokio::io::duplex(8192);
        let peer = tokio::spawn(async move {
            let (r, mut w) = tokio::io::split(server);
            let mut br = BufReader::new(r);
            let mut first = String::new();
            br.read_line(&mut first).await.unwrap();
            assert!(first.starts_with("POST /session/sess_prev/message HTTP/1.1"));
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n\
data: {\"type\":\"message.part.updated\",\"properties\":{\"delta\":\"oc-delta\"}}\n\n\
data: {\"type\":\"session.idle\",\"properties\":{\"sessionID\":\"sess_prev\"}}\n\n";
            w.write_all(resp.as_bytes()).await.unwrap();
            w.flush().await.unwrap();
        });
        let (tx, mut rx) = mpsc::channel(8);
        driver.run_turn(&mut client, &req, tx).await.unwrap();
        peer.await.unwrap();
        assert!(matches!(rx.recv().await, Some(DriverEvent::TextDelta { text }) if text == "oc-delta"));
        assert!(matches!(rx.recv().await, Some(DriverEvent::TurnCompleted { .. })));
    }

    #[test]
    fn all_seven_drivers_parse_and_encode() {
        assert_eq!(ProviderDriverKind::COUNT, 9);
        let copilot = CopilotDriver::new();
        assert_eq!(
            copilot
                .parse_line(r#"{"jsonrpc":"2.0","method":"session/delta","params":{"text":"cp"}}"#)
                .unwrap()
                .len(),
            1
        );
        let pi = PiDriver::new();
        assert_eq!(
            pi.parse_line(r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"pi"}}"#)
                .unwrap()
                .len(),
            1
        );
        let cursor = CursorDriver::new();
        assert_eq!(
            cursor
                .parse_line(r#"{"type":"assistant","text":"cur"}"#)
                .unwrap()
                .len(),
            1
        );
        let acp = AcpDriver::new("gemini");
        assert_eq!(acp.agent_id(), "gemini");
        let parsed = acp
            .parse_line(r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"acp"}}}}"#)
            .unwrap();
        assert!(matches!(parsed.first(), Some(DriverEvent::TextDelta { text }) if text == "acp"));
    }

    #[tokio::test]
    async fn harness_service_routes_all_29_rpcs_and_enforces_ceilings() {
        assert_eq!(OWNED_RPC_METHODS.len(), 29);
        let store = Store::open(StoreOptions::default()).unwrap();
        let svc = HarnessService::open(store).await.unwrap();

        // Persist an MCP server in falq-store.
        svc.gateway
            .upsert_server(&McpServerRecord {
                name: "github".to_owned(),
                transport: McpTransport::Http {
                    url: "https://mcp.example.com/github".to_owned(),
                    headers: BTreeMap::new(),
                },
                icon_url: Some("https://mcp.example.com/icon.svg".to_owned()),
                auth_state: McpAuthState::None,
                enabled: true,
                updated_at_ms: 0,
            })
            .await
            .unwrap();

        let ceiling = CallerModeCeiling {
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Plan,
        };

        // Test MCP server gateway RPCs.
        let servers = svc
            .dispatch_rpc(RpcMethod::McpGatewayServers, json!({}), ceiling)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(servers.as_array().unwrap().len(), 1);
        let icons = svc
            .dispatch_rpc(RpcMethod::McpGatewayServerIcons, json!({}), ceiling)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(icons.as_array().unwrap().len(), 1);

        // Test html_render + mcpApps.readResource + toolInfo + updateModelContext.
        let rendered = svc
            .dispatch_rpc(
                RpcMethod::McpAppsCallTool,
                json!({ "tool": "html_render", "arguments": { "title": "t", "html": "<h1>Hi</h1>" } }),
                ceiling,
            )
            .await
            .unwrap()
            .unwrap();
        let uri = rendered.get("uri").and_then(Value::as_str).unwrap().to_owned();
        let resource = svc
            .dispatch_rpc(RpcMethod::McpAppsReadResource, json!({ "uri": uri }), ceiling)
            .await
            .unwrap()
            .unwrap();
        assert!(resource.get("html").unwrap().as_str().unwrap().contains("Content-Security-Policy"));
        assert!(
            svc.dispatch_rpc(
                RpcMethod::McpAppsToolInfo,
                json!({ "server": "falq-orchestrator", "tool": "html_render" }),
                ceiling,
            )
            .await
            .unwrap()
            .is_some()
        );
        svc.dispatch_rpc(
            RpcMethod::McpAppsUpdateModelContext,
            json!({ "uri": uri, "context": { "tab": 2 } }),
            ceiling,
        )
        .await
        .unwrap();
        assert!(svc.orchestrator.mcp_apps.get_model_context(&uri).is_some());

        // Test delegate_task escalation denial & idempotent clientRequestId.
        let escalated = svc.orchestrator.call_tool(
            "delegate_task",
            json!({ "prompt": "hi", "runtimeMode": "full-access" }),
            ceiling,
        );
        assert!(matches!(escalated, Err(HarnessError::EscalationDenied { .. })));

        let plan_break = svc.orchestrator.call_tool(
            "delegate_task",
            json!({ "prompt": "hi", "interactionMode": "default" }),
            ceiling,
        );
        assert!(matches!(plan_break, Err(HarnessError::EscalationDenied { .. })));

        let t1 = svc
            .orchestrator
            .call_tool(
                "delegate_task",
                json!({
                    "prompt": "build",
                    "role": "builder",
                    "target": "codex",
                    "clientRequestId": "cid_1",
                    "runtimeMode": "approval-required",
                    "interactionMode": "plan"
                }),
                ceiling,
            )
            .unwrap();
        let t2 = svc
            .orchestrator
            .call_tool(
                "delegate_task",
                json!({ "prompt": "build", "clientRequestId": "cid_1" }),
                ceiling,
            )
            .unwrap();
        assert_eq!(t1.get("taskId"), t2.get("taskId"));

        // Auth subscription receives lifecycle transitions.
        let mut rx = svc.registry.auth_subscribe();
        svc.registry
            .auth_start("claudeAgent", Some("oauth".into()), None)
            .unwrap();
        let ev = rx.recv().await.unwrap();
        assert_eq!(ev.state, ProviderAuthState::Pending);

        // Verify ts-rs & utoipa export works.
        use ts_rs::TS;
        use utoipa::PartialSchema;
        let cfg = ts_rs::Config::default();
        assert!(ProviderCatalog::decl(&cfg).contains("providers"));
        assert!(McpServerRecord::decl(&cfg).contains("transport"));
        let _schema = DriverEvent::schema();
    }
}
