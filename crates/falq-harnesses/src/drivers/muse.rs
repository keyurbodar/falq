//! Muse CLI external harness driver (`muse` NDJSON / JSON-RPC stream).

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

/// Muse external harness driver.
#[derive(Clone, Debug, Default)]
pub struct MuseDriver;

impl MuseDriver {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl ProviderDriver for MuseDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::Muse
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::Muse,
            supports_resume: true,
            supports_fork: false,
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
            let prompt = if request.dynamic_context.is_empty() {
                format!("{}\n\n{}", request.prompt_prefix, request.user_prompt)
            } else {
                format!(
                    "{}\n\n{}\n\n{}",
                    request.prompt_prefix, request.dynamic_context, request.user_prompt
                )
            };
            let rpc = json!({
                "jsonrpc": "2.0",
                "id": request.turn_id,
                "method": "session/prompt",
                "params": {
                    "sessionId": request.options.resume_session_id,
                    "model": request.options.model,
                    "prompt": [{ "type": "text", "text": prompt }],
                    "runtimeMode": request.runtime_mode.as_ref(),
                }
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
        let option = match decision {
            ApprovalDecision::AllowOnce => "allow_once",
            ApprovalDecision::AllowAlways => "allow_always",
            ApprovalDecision::Deny => "reject_once",
        };
        Ok(serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": { "outcome": { "outcome": "selected", "optionId": option } }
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
        let method = val.get("method").and_then(Value::as_str).unwrap_or("");
        let mut out = Vec::new();
        match method {
            "session/started" => {
                if let Some(sid) = val.pointer("/params/sessionId").and_then(Value::as_str) {
                    out.push(DriverEvent::SessionStarted {
                        session_id: sid.to_owned(),
                        model: val
                            .pointer("/params/model")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    });
                }
            }
            "session/update" => {
                let update = val.pointer("/params/update");
                let ukind = update
                    .and_then(|u| u.get("sessionUpdate"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if ukind == "agent_message_chunk"
                    && let Some(text) = update
                        .and_then(|u| u.pointer("/content/text"))
                        .and_then(Value::as_str)
                {
                    out.push(DriverEvent::TextDelta {
                        text: text.to_owned(),
                    });
                } else if ukind == "agent_thought_chunk"
                    && let Some(text) = update
                        .and_then(|u| u.pointer("/content/text"))
                        .and_then(Value::as_str)
                {
                    out.push(DriverEvent::ThinkingDelta {
                        text: text.to_owned(),
                    });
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
            "session/completed" => {
                out.push(DriverEvent::TurnCompleted {
                    session_id: val
                        .pointer("/params/sessionId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    stop_reason: val
                        .pointer("/params/stopReason")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    usage: TokenUsage {
                        input_tokens: val
                            .pointer("/params/usage/inputTokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        output_tokens: val
                            .pointer("/params/usage/outputTokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        cache_read_tokens: 0,
                        cache_write_tokens: 0,
                    },
                });
            }
            _ => {
                if let Some(err) = val.get("error") {
                    out.push(DriverEvent::TurnFailed {
                        message: err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("muse rpc error")
                            .to_owned(),
                        code: err.get("code").map(Value::to_string),
                    });
                } else if let Some(stop) = val.pointer("/result/stopReason").and_then(Value::as_str)
                {
                    out.push(DriverEvent::TurnCompleted {
                        session_id: val
                            .pointer("/result/sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        stop_reason: Some(stop.to_owned()),
                        usage: TokenUsage::default(),
                    });
                }
            }
        }
        Ok(out)
    }
}
