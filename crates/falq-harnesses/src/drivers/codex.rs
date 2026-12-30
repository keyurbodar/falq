//! Codex external harness driver (`app-server` JSON-RPC 2.0 over stdio / QUIC stream).
//!
//! Speaks `initialize`, `thread/start`, `turn/start`, `turn/interrupt`, `item/*` streaming,
//! and approval request/response frames.

use falq_types::RuntimeMode;
use falq_types::ports::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::driver::{HarnessStream, ProviderDriver, pump_ndjson_events, write_json_line};
use crate::error::HarnessError;
use crate::types::{
    ApprovalDecision, DriverEvent, EffortLevel, HarnessOptions, ProviderCapabilities,
    ProviderDriverKind, TokenUsage, TurnRequest,
};

/// Codex `app-server` JSON-RPC 2.0 driver.
#[derive(Clone, Debug, Default)]
pub struct CodexDriver;

impl CodexDriver {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }

    fn approval_policy(mode: RuntimeMode) -> &'static str {
        match mode {
            RuntimeMode::ApprovalRequired => "on-request",
            RuntimeMode::AutoAcceptEdits => "on-failure",
            RuntimeMode::Auto => "on-failure",
            RuntimeMode::FullAccess => "never",
        }
    }

    fn effort_str(effort: EffortLevel) -> &'static str {
        match effort {
            EffortLevel::Low => "low",
            EffortLevel::Medium => "medium",
            EffortLevel::High => "high",
            EffortLevel::Xhigh => "xhigh",
        }
    }
}

impl ProviderDriver for CodexDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::Codex
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::Codex,
            supports_resume: true,
            supports_fork: true,
            supports_interrupt: true,
            supports_approvals: true,
            supports_effort: true,
            supports_thinking: true,
            supports_fast_mode: true,
            supports_mcp_servers: true,
            supports_streaming_deltas: true,
            supported_runtime_modes: vec![
                RuntimeMode::ApprovalRequired,
                RuntimeMode::AutoAcceptEdits,
                RuntimeMode::Auto,
                RuntimeMode::FullAccess,
            ],
        }
    }

    fn build_launch_args(&self, options: &HarnessOptions) -> Vec<String> {
        let mut args = vec!["app-server".to_owned()];
        if let Some(ref model) = options.model {
            args.push("-m".to_owned());
            args.push(model.clone());
        }
        if let Some(effort) = options.effort {
            args.push("-c".to_owned());
            args.push(format!("model_reasoning_effort={}", Self::effort_str(effort)));
        }
        args
    }

    fn run_turn<'a>(
        &'a self,
        stream: &'a mut dyn HarnessStream,
        request: &'a TurnRequest,
        events: mpsc::Sender<DriverEvent>,
    ) -> BoxFuture<'a, Result<(), HarnessError>> {
        Box::pin(async move {
            let init_rpc = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": { "name": "falq", "version": "0.1.0" }
                }
            });
            write_json_line(stream, &init_rpc).await?;

            let thread_start = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": if request.options.resume_session_id.is_some() { "thread/resume" } else { "thread/start" },
                "params": {
                    "threadId": request.options.resume_session_id,
                    "model": request.options.model,
                    "approvalPolicy": Self::approval_policy(request.runtime_mode),
                    "developerInstructions": request.prompt_prefix,
                }
            });
            write_json_line(stream, &thread_start).await?;

            let input_text = if request.dynamic_context.is_empty() {
                request.user_prompt.clone()
            } else {
                format!("{}\n\n{}", request.dynamic_context, request.user_prompt)
            };
            let turn_start = json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "turn/start",
                "params": {
                    "turnId": request.turn_id,
                    "input": [{ "type": "text", "text": input_text }],
                    "effort": request.options.effort.map(Self::effort_str),
                    "fastMode": request.options.fast_mode,
                }
            });
            write_json_line(stream, &turn_start).await?;

            pump_ndjson_events(self, stream, &events).await
        })
    }

    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError> {
        let dec = match decision {
            ApprovalDecision::AllowOnce => "accept",
            ApprovalDecision::AllowAlways => "acceptForSession",
            ApprovalDecision::Deny => "decline",
        };
        Ok(serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": { "decision": dec }
        }))?)
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        Ok(serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": format!("int_{session_or_turn_id}"),
            "method": "turn/interrupt",
            "params": { "turnId": session_or_turn_id }
        }))?)
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = serde_json::from_str(line)?;
        let method = val.get("method").and_then(Value::as_str).unwrap_or("");
        let params = val.get("params");
        let mut out = Vec::new();
        match method {
            "thread/started" => {
                if let Some(tid) = params.and_then(|p| p.pointer("/thread/id")).and_then(Value::as_str) {
                    out.push(DriverEvent::SessionStarted {
                        session_id: tid.to_owned(),
                        model: params
                            .and_then(|p| p.pointer("/thread/model"))
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    });
                }
            }
            "item/agentMessage/delta" => {
                if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str) {
                    out.push(DriverEvent::TextDelta {
                        text: delta.to_owned(),
                    });
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str) {
                    out.push(DriverEvent::ThinkingDelta {
                        text: delta.to_owned(),
                    });
                }
            }
            "item/started" => {
                if let Some(item) = params.and_then(|p| p.get("item")) {
                    let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                    if matches!(itype, "commandExecution" | "fileChange" | "mcpToolCall") {
                        out.push(DriverEvent::ToolCallStarted {
                            call_id: item.get("id").and_then(Value::as_str).unwrap_or("").to_owned(),
                            name: item
                                .get("tool")
                                .or_else(|| item.get("type"))
                                .and_then(Value::as_str)
                                .unwrap_or(itype)
                                .to_owned(),
                            input_json: item.to_string(),
                        });
                    }
                }
            }
            "item/completed" => {
                if let Some(item) = params.and_then(|p| p.get("item")) {
                    let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                    if matches!(itype, "commandExecution" | "fileChange" | "mcpToolCall") {
                        let status = item.get("status").and_then(Value::as_str).unwrap_or("");
                        out.push(DriverEvent::ToolCallCompleted {
                            call_id: item.get("id").and_then(Value::as_str).unwrap_or("").to_owned(),
                            name: item
                                .get("tool")
                                .or_else(|| item.get("type"))
                                .and_then(Value::as_str)
                                .unwrap_or(itype)
                                .to_owned(),
                            output_json: item.to_string(),
                            is_error: status == "failed" || status == "declined",
                        });
                    }
                }
            }
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                out.push(DriverEvent::ApprovalRequested {
                    request_id: val
                        .get("id")
                        .map_or_else(String::new, |v| {
                            v.as_str().map_or_else(|| v.to_string(), str::to_owned)
                        }),
                    tool_name: method.to_owned(),
                    input_json: params.map_or_else(|| "{}".to_owned(), Value::to_string),
                    reason: params
                        .and_then(|p| p.get("reason"))
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                });
            }
            "turn/completed" => {
                let status = params
                    .and_then(|p| p.pointer("/turn/status"))
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                if status == "failed" {
                    out.push(DriverEvent::TurnFailed {
                        message: params
                            .and_then(|p| p.pointer("/turn/error/message"))
                            .and_then(Value::as_str)
                            .unwrap_or("codex turn failed")
                            .to_owned(),
                        code: Some("failed".to_owned()),
                    });
                } else {
                    let usage_val = params.and_then(|p| p.pointer("/usage"));
                    out.push(DriverEvent::TurnCompleted {
                        session_id: params
                            .and_then(|p| p.get("threadId"))
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        stop_reason: Some(status.to_owned()),
                        usage: TokenUsage {
                            input_tokens: usage_val
                                .and_then(|u| u.get("inputTokens"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            output_tokens: usage_val
                                .and_then(|u| u.get("outputTokens"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            cache_read_tokens: usage_val
                                .and_then(|u| u.get("cachedInputTokens"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            cache_write_tokens: 0,
                        },
                    });
                }
            }
            _ => {}
        }
        Ok(out)
    }
}
