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
            _ => Err(HarnessError::ToolNotFound {
                name: name.to_owned(),
            }),
        }
    }
}
