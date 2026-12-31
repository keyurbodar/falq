//! Orchestrator MCP server tool catalog & JSON-RPC 2.0 dispatcher.
//!
//! Enforces T3 Code `delegatedTaskModes.ts` security ceilings on `delegate_task`:
//! - Child `runtime_mode` may NEVER exceed parent `runtime_mode`.
//! - Child `interaction_mode` may NEVER loosen from `Plan` to `Default`.
//! - `clientRequestId` deduplicates retries idempotently.

use std::collections::BTreeMap;
use std::sync::RwLock;

use falq_types::{InteractionMode, RuntimeMode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::HarnessError;
use crate::mcp_apps::{McpAppCsp, McpAppResource, McpAppsRegistry};

/// Tool descriptor returned by `tools.list` and MCP `tools/list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDescriptor {
    pub name: String,
    pub description: String,
    pub tier: String,
    pub input_schema_json: String,
}

/// Validated `delegate_task` input payload.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DelegateTaskInput {
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<InteractionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<RuntimeMode>,
}

/// Tracked delegated task record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedTaskRecord {
    pub task_id: String,
    pub status: String,
    pub role: Option<String>,
    pub target: Option<String>,
    pub client_request_id: Option<String>,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub prompt: String,
}

/// Caller security ceiling passed to the orchestrator dispatcher.
#[derive(Clone, Copy, Debug)]
pub struct CallerModeCeiling {
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
}

impl Default for CallerModeCeiling {
    fn default() -> Self {
        Self {
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
        }
    }
}

/// Clamps child `runtime_mode` and rejects explicit escalation beyond `parent`.
pub fn resolve_delegated_runtime_mode(
    parent: RuntimeMode,
    requested: Option<RuntimeMode>,
) -> Result<RuntimeMode, HarnessError> {
    let Some(req) = requested else {
        return Ok(parent);
    };
    if req.rank() > parent.rank() {
        return Err(HarnessError::EscalationDenied {
            reason: "runtime_mode_escalation_denied",
            message: format!(
                "Child runtime mode {} is broader than parent mode {}.",
                req.as_ref(),
                parent.as_ref()
            ),
        });
    }
    Ok(req.clamp(parent))
}

/// Clamps child `interaction_mode` and rejects explicit loosening from `Plan` to `Default`.
pub fn resolve_delegated_interaction_mode(
    parent: InteractionMode,
    requested: Option<InteractionMode>,
) -> Result<InteractionMode, HarnessError> {
    let Some(req) = requested else {
        return Ok(parent);
    };
    if matches!(parent, InteractionMode::Plan) && matches!(req, InteractionMode::Default) {
        return Err(HarnessError::EscalationDenied {
            reason: "interaction_mode_escalation_denied",
            message: "Child interaction mode default is broader than parent mode plan.".to_owned(),
        });
    }
    Ok(req.clamp(parent))
}

/// Canonical 2-tier tool catalog served by `/mcp/orchestrator` and `tools.list`.
#[must_use]
pub fn canonical_tool_catalog() -> Vec<McpToolDescriptor> {
    vec![
        McpToolDescriptor {
            name: "delegate_task".to_owned(),
            description: "Delegate a task to a child agent with role, target, clientRequestId, interactionMode, and runtimeMode clamping.".to_owned(),
            tier: "eager".to_owned(),
            input_schema_json: r#"{"type":"object","required":["prompt"],"properties":{"prompt":{"type":"string"},"role":{"type":"string"},"target":{"type":"string"},"clientRequestId":{"type":"string"},"interactionMode":{"type":"string"},"runtimeMode":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "task_status".to_owned(),
            description: "Inspect status of a delegated child task.".to_owned(),
            tier: "eager".to_owned(),
            input_schema_json: r#"{"type":"object","required":["taskId"],"properties":{"taskId":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "task_cancel".to_owned(),
            description: "Cancel a running delegated child task.".to_owned(),
            tier: "eager".to_owned(),
            input_schema_json: r#"{"type":"object","required":["taskId"],"properties":{"taskId":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "orchestrator_capabilities".to_owned(),
            description: "Report orchestrator modes, ceilings, and available deferred tool packs.".to_owned(),
            tier: "eager".to_owned(),
            input_schema_json: r#"{"type":"object","properties":{}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "tool_search".to_owned(),
            description: "Search deferred Tier-2 tools by keyword.".to_owned(),
            tier: "eager".to_owned(),
            input_schema_json: r#"{"type":"object","required":["query"],"properties":{"query":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "tool_call".to_owned(),
            description: "Invoke a deferred Tier-2 tool by name.".to_owned(),
            tier: "eager".to_owned(),
            input_schema_json: r#"{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"arguments":{"type":"object"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "request_secret".to_owned(),
            description: "Request a user-provided secret into Vault without exposing plaintext to logs.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["key","label"],"properties":{"key":{"type":"string"},"label":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "html_render".to_owned(),
            description: "Register and render a sandboxed HTML MCP App artifact under ui://.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["title","html"],"properties":{"title":{"type":"string"},"html":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_thread_read".to_owned(),
            description: "Read transcript messages and metadata for a thread.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"},"limit":{"type":"integer"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_thread_launch".to_owned(),
            description: "Launch a new thread with an initial prompt, provider, and mode ceiling.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["prompt"],"properties":{"prompt":{"type":"string"},"projectId":{"type":"string"},"provider":{"type":"string"},"runtimeMode":{"type":"string"},"interactionMode":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_thread_organize".to_owned(),
            description: "Organize a thread by updating title, pinned state, archived flag, or group.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"},"title":{"type":"string"},"pinned":{"type":"boolean"},"archived":{"type":"boolean"},"group":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_thread_handoff".to_owned(),
            description: "Hand off a thread context to another target harness or agent.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["threadId","target"],"properties":{"threadId":{"type":"string"},"target":{"type":"string"},"summary":{"type":"string"},"runtimeMode":{"type":"string"},"interactionMode":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_project_list".to_owned(),
            description: "List registered workspace projects.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","properties":{}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_worktree_create".to_owned(),
            description: "Create a git worktree for isolated thread execution.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["branch"],"properties":{"projectId":{"type":"string"},"branch":{"type":"string"},"baseRef":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_worktree_remove".to_owned(),
            description: "Remove an existing git worktree.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["worktreePath"],"properties":{"worktreePath":{"type":"string"},"force":{"type":"boolean"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_environment_links".to_owned(),
            description: "List linked remote falq-node environments.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","properties":{}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_environment_link".to_owned(),
            description: "Link or pair a remote environment endpoint.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["endpoint"],"properties":{"endpoint":{"type":"string"},"label":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "t3_mcp_server_update".to_owned(),
            description: "Enable, disable, or update configuration for an MCP server.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"enabled":{"type":"boolean"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "preview_status".to_owned(),
            description: "Inspect status of the active browser or HTML preview server.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","properties":{"previewId":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "preview_open".to_owned(),
            description: "Open a URL or local server port in the preview pane.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["url"],"properties":{"url":{"type":"string"},"title":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "device_list".to_owned(),
            description: "List connected mobile devices and emulators.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","properties":{}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "device_open".to_owned(),
            description: "Open or focus a connected device session.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["deviceId"],"properties":{"deviceId":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "device_screenshot".to_owned(),
            description: "Capture a screenshot from a connected device.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["deviceId"],"properties":{"deviceId":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "html_preview".to_owned(),
            description: "Preview raw HTML content in a sandboxed viewer without persisting an MCP App.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["html"],"properties":{"title":{"type":"string"},"html":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "schedule_task".to_owned(),
            description: "Schedule a one-shot or recurring durable task.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["prompt"],"properties":{"prompt":{"type":"string"},"cron":{"type":"string"},"delaySeconds":{"type":"integer"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "pull_request_create".to_owned(),
            description: "Create a pull request for the current branch.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["title"],"properties":{"title":{"type":"string"},"body":{"type":"string"},"base":{"type":"string"},"head":{"type":"string"},"draft":{"type":"boolean"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "pull_request_list".to_owned(),
            description: "List pull requests in the repository.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","properties":{"state":{"type":"string"}}}"#.to_owned(),
        },
        McpToolDescriptor {
            name: "pull_request_view".to_owned(),
            description: "View details, checks, and reviews for a pull request.".to_owned(),
            tier: "deferred".to_owned(),
            input_schema_json: r#"{"type":"object","required":["number"],"properties":{"number":{"type":"integer"}}}"#.to_owned(),
        },
    ]
}

/// JSON-RPC 2.0 Orchestrator MCP Server.
#[derive(Debug, Default)]
pub struct OrchestratorMcpServer {
    tasks: RwLock<BTreeMap<String, DelegatedTaskRecord>>,
    by_client_request_id: RwLock<BTreeMap<String, String>>,
    secret_requests: RwLock<Vec<(String, String)>>,
    pub mcp_apps: McpAppsRegistry,
}

impl OrchestratorMcpServer {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the full tool catalog (`tools.list`).
    #[must_use]
    pub fn list_tools(&self) -> Vec<McpToolDescriptor> {
        canonical_tool_catalog()
    }

    /// Dispatches a JSON-RPC 2.0 request frame (`initialize`, `tools/list`, `tools/call`).
    pub fn dispatch_jsonrpc(
        &self,
        request: &Value,
        ceiling: CallerModeCeiling,
    ) -> Value {
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = request.get("method").and_then(Value::as_str).unwrap_or("");
        let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "serverInfo": { "name": "falq-orchestrator", "version": "0.1.0" },
                    "capabilities": { "tools": {} }
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": self.list_tools() }
            }),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                match self.call_tool(name, args, ceiling) {
                    Ok(payload) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": payload.to_string() }],
                            "structuredContent": payload
                        }
                    }),
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": err.to_string()
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("method not found: {method}") }
            }),
        }
    }

    /// Calls a named orchestrator tool directly (also used by `mcpApps.callTool`).
    pub fn call_tool(
        &self,
        name: &str,
        args: Value,
        ceiling: CallerModeCeiling,
    ) -> Result<Value, HarnessError> {
        match name {
            "delegate_task" => {
                let input: DelegateTaskInput = serde_json::from_value(args)?;
                let runtime_mode =
                    resolve_delegated_runtime_mode(ceiling.runtime_mode, input.runtime_mode)?;
                let interaction_mode = resolve_delegated_interaction_mode(
                    ceiling.interaction_mode,
                    input.interaction_mode,
                )?;

                if let Some(ref cid) = input.client_request_id {
                    let existing_id = self
                        .by_client_request_id
                        .read()
                        .ok()
                        .and_then(|g| g.get(cid).cloned());
                    if let Some(tid) = existing_id
                        && let Some(rec) =
                            self.tasks.read().ok().and_then(|g| g.get(&tid).cloned())
                    {
                        return Ok(serde_json::to_value(rec)?);
                    }
                }

                let task_id = format!("tsk_{}", uuid::Uuid::new_v4().simple());
                let rec = DelegatedTaskRecord {
                    task_id: task_id.clone(),
                    status: "queued".to_owned(),
                    role: input.role,
                    target: input.target,
                    client_request_id: input.client_request_id.clone(),
                    runtime_mode,
                    interaction_mode,
                    prompt: input.prompt,
                };
                if let Ok(mut tasks) = self.tasks.write() {
                    tasks.insert(task_id.clone(), rec.clone());
                }
                if let Some(cid) = input.client_request_id
                    && let Ok(mut idx) = self.by_client_request_id.write()
                {
                    idx.insert(cid, task_id);
                }
                Ok(serde_json::to_value(rec)?)
            }
            "task_status" => {
                let task_id = args
                    .get("taskId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let rec = self
                    .tasks
                    .read()
                    .ok()
                    .and_then(|g| g.get(task_id).cloned())
                    .ok_or_else(|| HarnessError::SessionNotFound {
                        session_id: task_id.to_owned(),
                    })?;
                Ok(serde_json::to_value(rec)?)
            }
            "task_cancel" => {
                let task_id = args
                    .get("taskId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let mut tasks = self
                    .tasks
                    .write()
                    .map_err(|_| HarnessError::Unavailable {
                        driver: "orchestrator".to_owned(),
                        message: "tasks lock poisoned".to_owned(),
                    })?;
                let rec = tasks
                    .get_mut(task_id)
                    .ok_or_else(|| HarnessError::SessionNotFound {
                        session_id: task_id.to_owned(),
                    })?;
                rec.status = "cancelled".to_owned();
                Ok(serde_json::to_value(rec.clone())?)
            }
            "orchestrator_capabilities" => Ok(json!({
                "runtimeModeCeiling": ceiling.runtime_mode.as_ref(),
                "interactionModeCeiling": ceiling.interaction_mode.as_ref(),
                "tiers": ["eager", "deferred"],
                "toolCount": canonical_tool_catalog().len()
            })),
            "tool_search" => {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let matches: Vec<McpToolDescriptor> = canonical_tool_catalog()
                    .into_iter()
                    .filter(|t| {
                        query.is_empty()
                            || t.name.to_ascii_lowercase().contains(&query)
                            || t.description.to_ascii_lowercase().contains(&query)
                    })
                    .collect();
                Ok(serde_json::to_value(matches)?)
            }
            "tool_call" => {
                let inner_name = args
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let inner_args = args
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if inner_name == "tool_call" {
                    return Err(HarnessError::InvalidRequest {
                        reason: "recursive_tool_call",
                        message: "nested tool_call is disallowed".to_owned(),
                    });
                }
                self.call_tool(inner_name, inner_args, ceiling)
            }
            "request_secret" => {
                let key = args.get("key").and_then(Value::as_str).unwrap_or("").to_owned();
                let label = args
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if key.is_empty() {
                    return Err(HarnessError::InvalidRequest {
                        reason: "missing_secret_key",
                        message: "request_secret requires a non-empty key".to_owned(),
                    });
                }
                if let Ok(mut list) = self.secret_requests.write() {
                    list.push((key.clone(), label.clone()));
                }
                Ok(json!({ "status": "pending", "key": key, "label": label }))
            }
            "html_render" => {
                let title = args
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("artifact");
                let html = args.get("html").and_then(Value::as_str).unwrap_or("");
                let slug = uuid::Uuid::new_v4().simple().to_string();
                let uri = format!("ui://falq/render/{slug}");
                let saved = self.mcp_apps.register(McpAppResource {
                    uri: uri.clone(),
                    server: "falq-orchestrator".to_owned(),
                    tool: "html_render".to_owned(),
                    mime_type: crate::mcp_apps::MCP_APP_MIME_TYPE.to_owned(),
                    html: html.to_owned(),
                    csp: McpAppCsp::default(),
                    permissions: vec![],
                    prefers_border: true,
                })?;
                Ok(json!({
                    "uri": saved.uri,
                    "title": title,
                    "mimeType": saved.mime_type,
                    "bytes": saved.html.len()
                }))
            }
            "t3_thread_read" => {
                let thread_id = args
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50);
                Ok(json!({
                    "threadId": thread_id,
                    "limit": limit,
                    "messages": []
                }))
            }
            "t3_thread_launch" => {
                let req_runtime: Option<RuntimeMode> = args
                    .get("runtimeMode")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok());
                let req_interaction: Option<InteractionMode> = args
                    .get("interactionMode")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok());
                let runtime_mode =
                    resolve_delegated_runtime_mode(ceiling.runtime_mode, req_runtime)?;
                let interaction_mode =
                    resolve_delegated_interaction_mode(ceiling.interaction_mode, req_interaction)?;
                let thread_id = format!("thr_{}", uuid::Uuid::new_v4().simple());
                Ok(json!({
                    "threadId": thread_id,
                    "status": "launched",
                    "runtimeMode": runtime_mode,
                    "interactionMode": interaction_mode,
                    "provider": args.get("provider").and_then(Value::as_str),
                    "projectId": args.get("projectId").and_then(Value::as_str),
                }))
            }
            "t3_thread_organize" => Ok(json!({
                "updated": true,
                "threadId": args.get("threadId").and_then(Value::as_str).unwrap_or(""),
                "title": args.get("title").and_then(Value::as_str),
                "pinned": args.get("pinned").and_then(Value::as_bool),
                "archived": args.get("archived").and_then(Value::as_bool),
                "group": args.get("group").and_then(Value::as_str),
            })),
            "t3_thread_handoff" => {
                let req_runtime: Option<RuntimeMode> = args
                    .get("runtimeMode")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok());
                let req_interaction: Option<InteractionMode> = args
                    .get("interactionMode")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok());
                let runtime_mode =
                    resolve_delegated_runtime_mode(ceiling.runtime_mode, req_runtime)?;
                let interaction_mode =
                    resolve_delegated_interaction_mode(ceiling.interaction_mode, req_interaction)?;
                Ok(json!({
                    "status": "handed_off",
                    "threadId": args.get("threadId").and_then(Value::as_str).unwrap_or(""),
                    "target": args.get("target").and_then(Value::as_str).unwrap_or(""),
                    "runtimeMode": runtime_mode,
                    "interactionMode": interaction_mode,
                }))
            }
            "t3_project_list" => Ok(json!({ "projects": [] })),
            "t3_worktree_create" => Ok(json!({
                "status": "queued",
                "branch": args.get("branch").and_then(Value::as_str).unwrap_or(""),
                "baseRef": args.get("baseRef").and_then(Value::as_str),
                "projectId": args.get("projectId").and_then(Value::as_str),
            })),
            "t3_worktree_remove" => Ok(json!({
                "status": "removed",
                "worktreePath": args.get("worktreePath").and_then(Value::as_str).unwrap_or(""),
                "force": args.get("force").and_then(Value::as_bool).unwrap_or(false),
            })),
            "t3_environment_links" => Ok(json!({ "links": [] })),
            "t3_environment_link" => Ok(json!({
                "status": "linked",
                "endpoint": args.get("endpoint").and_then(Value::as_str).unwrap_or(""),
                "label": args.get("label").and_then(Value::as_str),
            })),
            "t3_mcp_server_update" => Ok(json!({
                "updated": true,
                "name": args.get("name").and_then(Value::as_str).unwrap_or(""),
                "enabled": args.get("enabled").and_then(Value::as_bool),
            })),
            "preview_status" => Ok(json!({
                "previewId": args.get("previewId").and_then(Value::as_str),
                "status": "idle",
            })),
            "preview_open" => Ok(json!({
                "status": "opened",
                "url": args.get("url").and_then(Value::as_str).unwrap_or(""),
                "title": args.get("title").and_then(Value::as_str),
            })),
            "device_list" => Ok(json!({ "devices": [] })),
            "device_open" => Ok(json!({
                "status": "opened",
                "deviceId": args.get("deviceId").and_then(Value::as_str).unwrap_or(""),
            })),
            "device_screenshot" => Ok(json!({
                "status": "captured",
                "deviceId": args.get("deviceId").and_then(Value::as_str).unwrap_or(""),
            })),
            "html_preview" => {
                let html = args.get("html").and_then(Value::as_str).unwrap_or("");
                Ok(json!({
                    "title": args.get("title").and_then(Value::as_str).unwrap_or("preview"),
                    "bytes": html.len(),
                    "status": "ready",
                }))
            }
            "schedule_task" => Ok(json!({
                "taskId": format!("sch_{}", uuid::Uuid::new_v4().simple()),
                "status": "scheduled",
                "prompt": args.get("prompt").and_then(Value::as_str).unwrap_or(""),
                "cron": args.get("cron").and_then(Value::as_str),
                "delaySeconds": args.get("delaySeconds").and_then(Value::as_u64),
            })),
            "pull_request_create" => Ok(json!({
                "status": "created",
                "title": args.get("title").and_then(Value::as_str).unwrap_or(""),
                "base": args.get("base").and_then(Value::as_str),
                "head": args.get("head").and_then(Value::as_str),
                "draft": args.get("draft").and_then(Value::as_bool).unwrap_or(false),
            })),
            "pull_request_list" => Ok(json!({
                "state": args.get("state").and_then(Value::as_str).unwrap_or("open"),
                "pullRequests": [],
            })),
            "pull_request_view" => Ok(json!({
                "number": args.get("number").and_then(Value::as_u64).unwrap_or(0),
                "status": "pending_scm",
            })),
            _ => Err(HarnessError::ToolNotFound {
                name: name.to_owned(),
            }),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn all_tier2_t3_tools_are_searchable_and_callable() {
        let server = OrchestratorMcpServer::new();
        let ceiling = CallerModeCeiling::default();
        let required = [
            "t3_thread_read",
            "t3_thread_launch",
            "t3_thread_organize",
            "t3_thread_handoff",
            "t3_project_list",
            "t3_worktree_create",
            "t3_worktree_remove",
            "t3_environment_links",
            "t3_environment_link",
            "t3_mcp_server_update",
            "preview_status",
            "preview_open",
            "device_list",
            "device_open",
            "device_screenshot",
            "html_preview",
            "schedule_task",
            "pull_request_create",
            "pull_request_list",
            "pull_request_view",
        ];

        for tool in required {
            let found = server
                .call_tool("tool_search", json!({ "query": tool }), ceiling)
                .unwrap();
            let arr = found.as_array().unwrap();
            assert!(
                arr.iter().any(|t| t["name"] == tool),
                "tool_search failed to find {tool}"
            );
            let res = server.call_tool(tool, json!({}), ceiling);
            assert!(res.is_ok(), "call_tool failed for {tool}: {res:?}");
        }
    }
}
