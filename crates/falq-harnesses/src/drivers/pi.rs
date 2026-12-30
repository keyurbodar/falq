//! Pi JSON-RPC stdio external harness driver.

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

/// Pi JSON-RPC stdio driver.
#[derive(Clone, Debug, Default)]
pub struct PiDriver;

impl PiDriver {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl ProviderDriver for PiDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::Pi,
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
        let mut args = vec!["--mode".to_owned(), "rpc".to_owned()];
        if let Some(ref model) = options.model {
            args.push("--model".to_owned());
            args.push(model.clone());
        }
        if let Some(ref sid) = options.resume_session_id {
            args.push("--session".to_owned());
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
            let msg = if request.dynamic_context.is_empty() {
                request.user_prompt.clone()
            } else {
                format!("{}\n\n{}", request.dynamic_context, request.user_prompt)
            };
            let rpc = json!({
                "id": request.turn_id,
                "type": "prompt",
                "systemPrompt": request.prompt_prefix,
                "message": msg,
                "model": request.options.model,
            });
            write_json_line(stream, &rpc).await?;
            pump_ndjson_events(self, stream, &events).await
        })
    }

    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError> {
        let approved = !matches!(decision, ApprovalDecision::Deny);
        Ok(serde_json::to_string(&json!({
            "type": "extension_ui_response",
            "id": request_id,
            "confirmed": approved,
        }))?)
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        Ok(serde_json::to_string(&json!({
            "type": "abort",
            "id": format!("abort_{session_or_turn_id}"),
        }))?)
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = serde_json::from_str(line)?;
        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let mut out = Vec::new();
        match kind {
            "session_ready" => {
                if let Some(sid) = val.get("sessionId").and_then(Value::as_str) {
                    out.push(DriverEvent::SessionStarted {
                        session_id: sid.to_owned(),
                        model: val.get("model").and_then(Value::as_str).map(str::to_owned),
                    });
                }
            }
            "message_update" => {
                let ev_type = val
                    .pointer("/assistantMessageEvent/type")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if ev_type == "text_delta"
                    && let Some(delta) = val
                        .pointer("/assistantMessageEvent/delta")
                        .and_then(Value::as_str)
                {
                    out.push(DriverEvent::TextDelta {
                        text: delta.to_owned(),
                    });
                } else if ev_type == "thinking_delta"
                    && let Some(delta) = val
                        .pointer("/assistantMessageEvent/delta")
                        .and_then(Value::as_str)
                {
                    out.push(DriverEvent::ThinkingDelta {
                        text: delta.to_owned(),
                    });
                }
            }
            "tool_execution_start" => {
                out.push(DriverEvent::ToolCallStarted {
                    call_id: val
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    name: val
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_owned(),
                    input_json: val
                        .get("args")
                        .map_or_else(|| "{}".to_owned(), Value::to_string),
                });
            }
            "tool_execution_end" => {
                out.push(DriverEvent::ToolCallCompleted {
                    call_id: val
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    name: val
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_owned(),
                    output_json: val
                        .get("result")
                        .map_or_else(|| "null".to_owned(), Value::to_string),
                    is_error: val.get("isError").and_then(Value::as_bool).unwrap_or(false),
                });
            }
            "agent_end" => {
                out.push(DriverEvent::TurnCompleted {
                    session_id: val.get("sessionId").and_then(Value::as_str).map(str::to_owned),
                    stop_reason: Some("completed".to_owned()),
                    usage: TokenUsage {
                        input_tokens: val
                            .pointer("/usage/input")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        output_tokens: val
                            .pointer("/usage/output")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_read_tokens: val
                            .pointer("/usage/cacheRead")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_write_tokens: val
                            .pointer("/usage/cacheWrite")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                    },
                });
            }
            "error" => {
                out.push(DriverEvent::TurnFailed {
                    message: val
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("pi agent error")
                        .to_owned(),
                    code: val.get("code").and_then(Value::as_str).map(str::to_owned),
                });
            }
            _ => {}
        }
        Ok(out)
    }
}
