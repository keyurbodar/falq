//! Agent Client Protocol (ACP) JSON-RPC 2.0 adapter for Gemini, Antigravity, and custom ACP harnesses.

use falq_types::RuntimeMode;
use falq_types::ports::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::driver::{HarnessStream, ProviderDriver, pump_ndjson_events, write_json_line};
use crate::error::HarnessError;
use crate::types::{
    ApprovalDecision, DriverEvent, HarnessOptions, ProviderCapabilities, ProviderDriverKind,
    TokenUsage, TurnRequest,
};

/// Generic ACP JSON-RPC 2.0 driver (supports Gemini, Antigravity, Kiro, and custom ACP registry agents).
#[derive(Clone, Debug)]
pub struct AcpDriver {
    agent_id: String,
}

impl Default for AcpDriver {
    fn default() -> Self {
        Self::new("acp")
    }
}

impl AcpDriver {
    #[must_use]
    pub fn new(agent_id: impl Into<String>) -> Self {
        Self {
            agent_id: agent_id.into(),
        }
    }

    #[must_use]
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }
}

impl ProviderDriver for AcpDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::Acp
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::Acp,
            supports_resume: true,
            supports_fork: true,
            supports_interrupt: true,
            supports_approvals: true,
            supports_effort: true,
            supports_thinking: true,
            supports_fast_mode: false,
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
        let mut args = vec!["--acp".to_owned()];
        if let Some(ref model) = options.model {
            args.push("--model".to_owned());
            args.push(model.clone());
        }
        if let Some(ref sid) = options.resume_session_id {
            args.push("--resume".to_owned());
            args.push(sid.clone());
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
            let init = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": true, "writeTextFile": true },
                        "terminal": true
                    }
                }
            });
            write_json_line(stream, &init).await?;

            let session_req = if let Some(ref sid) = request.options.resume_session_id {
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "session/load",
                    "params": {
                        "sessionId": sid,
                        "mcpServers": []
                    }
                })
            } else {
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "session/new",
                    "params": {
                        "mcpServers": []
                    }
                })
            };
            write_json_line(stream, &session_req).await?;

            let prompt_text = if request.dynamic_context.is_empty() {
                format!("{}\n\n{}", request.prompt_prefix, request.user_prompt)
            } else {
                format!(
                    "{}\n\n{}\n\n{}",
                    request.prompt_prefix, request.dynamic_context, request.user_prompt
                )
            };
            let prompt_req = json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "session/prompt",
                "params": {
                    "sessionId": request.options.resume_session_id,
                    "prompt": [{ "type": "text", "text": prompt_text }]
                }
            });
            write_json_line(stream, &prompt_req).await?;

            pump_ndjson_events(self, stream, &events).await
        })
    }

    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError> {
        let option_id = match decision {
            ApprovalDecision::AllowOnce => "allow_once",
            ApprovalDecision::AllowAlways => "allow_always",
            ApprovalDecision::Deny => "reject_once",
        };
        Ok(serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id
                }
            }
        }))?)
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        Ok(serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": session_or_turn_id }
        }))?)
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = serde_json::from_str(line)?;
        let mut out = Vec::new();

        // JSON-RPC notifications from ACP agents.
        if let Some(method) = val.get("method").and_then(Value::as_str) {
            match method {
                "session/update" => {
                    let update = val.pointer("/params/update");
                    let ukind = update
                        .and_then(|u| u.get("sessionUpdate"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match ukind {
                        "agent_message_chunk" => {
                            if let Some(text) = update
                                .and_then(|u| u.pointer("/content/text"))
                                .and_then(Value::as_str)
                            {
                                out.push(DriverEvent::TextDelta {
                                    text: text.to_owned(),
                                });
                            }
                        }
                        "agent_thought_chunk" => {
                            if let Some(text) = update
                                .and_then(|u| u.pointer("/content/text"))
                                .and_then(Value::as_str)
                            {
                                out.push(DriverEvent::ThinkingDelta {
                                    text: text.to_owned(),
                                });
                            }
                        }
                        "tool_call" => {
                            out.push(DriverEvent::ToolCallStarted {
                                call_id: update
                                    .and_then(|u| u.get("toolCallId"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_owned(),
                                name: update
                                    .and_then(|u| u.get("title"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_owned(),
                                input_json: update
                                    .and_then(|u| u.get("rawInput"))
                                    .map_or_else(|| "{}".to_owned(), Value::to_string),
                            });
                        }
                        "tool_call_update" => {
                            let status = update
                                .and_then(|u| u.get("status"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if status == "completed" || status == "failed" {
                                out.push(DriverEvent::ToolCallCompleted {
                                    call_id: update
                                        .and_then(|u| u.get("toolCallId"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_owned(),
                                    name: update
                                        .and_then(|u| u.get("title"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("tool")
                                        .to_owned(),
                                    output_json: update
                                        .and_then(|u| u.get("rawOutput"))
                                        .map_or_else(|| "null".to_owned(), Value::to_string),
                                    is_error: status == "failed",
                                });
                            }
                        }
                        "available_commands_update" => {
                            if let Some(arr) = update
                                .and_then(|u| u.get("availableCommands"))
                                .and_then(Value::as_array)
                            {
                                let commands = arr
                                    .iter()
                                    .filter_map(|c| {
                                        let name = c.get("name").and_then(Value::as_str)?;
                                        Some(crate::capabilities::SlashCommandSpec {
                                            name: name.to_owned(),
                                            description: c
                                                .get("description")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_owned(),
                                            argument_hint: c
                                                .pointer("/input/hint")
                                                .and_then(Value::as_str)
                                                .map(str::to_owned),
                                            source: "acp".to_owned(),
                                            file_path: None,
                                        })
                                    })
                                    .collect();
                                out.push(DriverEvent::AvailableCommands { commands });
                            }
                        }
                        "current_mode_update" => {
                            if let Some(mode) = update
                                .and_then(|u| u.get("currentModeId"))
                                .and_then(Value::as_str)
                            {
                                out.push(DriverEvent::ModeChanged {
                                    mode: mode.to_owned(),
                                });
                            }
                        }
                        "usage_update" => {
                            out.push(DriverEvent::UsageUpdated {
                                usage: TokenUsage {
                                    input_tokens: update
                                        .and_then(|u| u.get("inputTokens"))
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0),
                                    output_tokens: update
                                        .and_then(|u| u.get("outputTokens"))
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0),
                                    cache_read_tokens: update
                                        .and_then(|u| u.get("cachedReadTokens"))
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0),
                                    cache_write_tokens: 0,
                                },
                            });
                        }
                        _ => {}
                    }
                }
                "session/request_permission" => {
                    out.push(DriverEvent::ApprovalRequested {
                        request_id: val.get("id").map_or_else(String::new, |v| {
                            v.as_str().map_or_else(|| v.to_string(), str::to_owned)
                        }),
                        tool_name: val
                            .pointer("/params/toolCall/title")
                            .and_then(Value::as_str)
                            .unwrap_or("permission")
                            .to_owned(),
                        input_json: val
                            .pointer("/params/toolCall/rawInput")
                            .map_or_else(|| "{}".to_owned(), Value::to_string),
                        reason: None,
                    });
                }
                _ => {}
            }
            return Ok(out);
        }

        // JSON-RPC responses (e.g., session/new, session/prompt completion, errors).
        if let Some(err) = val.get("error") {
            out.push(DriverEvent::TurnFailed {
                message: err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("acp rpc error")
                    .to_owned(),
                code: err.get("code").map(Value::to_string),
            });
        } else if let Some(result) = val.get("result") {
            if let Some(sid) = result.get("sessionId").and_then(Value::as_str) {
                out.push(DriverEvent::SessionStarted {
                    session_id: sid.to_owned(),
                    model: None,
                });
            }
            if let Some(stop) = result.get("stopReason").and_then(Value::as_str) {
                out.push(DriverEvent::TurnCompleted {
                    session_id: result
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    stop_reason: Some(stop.to_owned()),
                    usage: TokenUsage {
                        input_tokens: result
                            .pointer("/usage/inputTokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        output_tokens: result
                            .pointer("/usage/outputTokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_read_tokens: result
                            .pointer("/usage/cachedReadTokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_write_tokens: 0,
                    },
                });
            }
        }
        Ok(out)
    }
}
