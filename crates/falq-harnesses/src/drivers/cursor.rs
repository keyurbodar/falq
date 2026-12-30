//! Cursor Agent CLI external harness driver (`--print --output-format stream-json`).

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

/// Cursor CLI agent driver.
#[derive(Clone, Debug, Default)]
pub struct CursorDriver;

impl CursorDriver {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl ProviderDriver for CursorDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::Cursor
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::Cursor,
            supports_resume: true,
            supports_fork: false,
            supports_interrupt: true,
            supports_approvals: true,
            supports_effort: false,
            supports_thinking: true,
            supports_fast_mode: false,
            supports_mcp_servers: true,
            supports_streaming_deltas: true,
            supported_runtime_modes: vec![
                RuntimeMode::ApprovalRequired,
                RuntimeMode::Auto,
                RuntimeMode::FullAccess,
            ],
        }
    }

    fn build_launch_args(&self, options: &HarnessOptions) -> Vec<String> {
        let mut args = vec![
            "--print".to_owned(),
            "--output-format".to_owned(),
            "stream-json".to_owned(),
        ];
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
            let prompt = if request.dynamic_context.is_empty() {
                format!("{}\n\n{}", request.prompt_prefix, request.user_prompt)
            } else {
                format!(
                    "{}\n\n{}\n\n{}",
                    request.prompt_prefix, request.dynamic_context, request.user_prompt
                )
            };
            let msg = json!({
                "type": "user_prompt",
                "session_id": request.options.resume_session_id,
                "prompt": prompt,
                "model": request.options.model,
            });
            write_json_line(stream, &msg).await?;
            pump_ndjson_events(self, stream, &events).await
        })
    }

    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError> {
        let allow = !matches!(decision, ApprovalDecision::Deny);
        Ok(serde_json::to_string(&json!({
            "type": "approval_response",
            "request_id": request_id,
            "approved": allow,
        }))?)
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        Ok(serde_json::to_string(&json!({
            "type": "interrupt",
            "session_id": session_or_turn_id,
        }))?)
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = serde_json::from_str(line)?;
        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let mut out = Vec::new();
        match kind {
            "system" => {
                if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                    out.push(DriverEvent::SessionStarted {
                        session_id: sid.to_owned(),
                        model: val.get("model").and_then(Value::as_str).map(str::to_owned),
                    });
                }
            }
            "assistant" => {
                if let Some(text) = val
                    .pointer("/message/content/0/text")
                    .or_else(|| val.get("text"))
                    .and_then(Value::as_str)
                {
                    out.push(DriverEvent::TextDelta {
                        text: text.to_owned(),
                    });
                }
            }
            "tool_call" => {
                let subtype = val.get("subtype").and_then(Value::as_str).unwrap_or("");
                let call_id = val
                    .get("call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let name = val
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_owned();
                if subtype == "completed" {
                    out.push(DriverEvent::ToolCallCompleted {
                        call_id,
                        name,
                        output_json: val
                            .get("result")
                            .map_or_else(|| "null".to_owned(), Value::to_string),
                        is_error: val.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                    });
                } else {
                    out.push(DriverEvent::ToolCallStarted {
                        call_id,
                        name,
                        input_json: val
                            .get("args")
                            .map_or_else(|| "{}".to_owned(), Value::to_string),
                    });
                }
            }
            "result" => {
                if val.get("is_error").and_then(Value::as_bool).unwrap_or(false) {
                    out.push(DriverEvent::TurnFailed {
                        message: val
                            .get("result")
                            .and_then(Value::as_str)
                            .unwrap_or("cursor turn failed")
                            .to_owned(),
                        code: None,
                    });
                } else {
                    out.push(DriverEvent::TurnCompleted {
                        session_id: val
                            .get("session_id")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        stop_reason: Some("completed".to_owned()),
                        usage: TokenUsage::default(),
                    });
                }
            }
            _ => {}
        }
        Ok(out)
    }
}
