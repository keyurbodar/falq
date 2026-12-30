//! Claude Code external harness driver (`stream-json` + `control_request`/`control_response`).
//!
//! Supports `--resume`, `--fork-session`, effort/thinking/fast-mode options, and tool approvals.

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

/// Claude Code `stream-json` driver.
#[derive(Clone, Debug, Default)]
pub struct ClaudeDriver;

impl ClaudeDriver {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }

    fn permission_mode(mode: RuntimeMode) -> &'static str {
        match mode {
            RuntimeMode::ApprovalRequired => "default",
            RuntimeMode::AutoAcceptEdits => "acceptEdits",
            RuntimeMode::Auto => "auto",
            RuntimeMode::FullAccess => "bypassPermissions",
        }
    }

    fn effort_str(effort: EffortLevel) -> &'static str {
        match effort {
            EffortLevel::Low => "low",
            EffortLevel::Medium => "medium",
            EffortLevel::High => "high",
            EffortLevel::Xhigh => "max",
        }
    }

    fn parse_usage(value: Option<&Value>) -> TokenUsage {
        let Some(u) = value else {
            return TokenUsage::default();
        };
        TokenUsage {
            input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
            output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
            cache_read_tokens: u
                .get("cache_read_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            cache_write_tokens: u
                .get("cache_creation_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        }
    }
}

impl ProviderDriver for ClaudeDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::ClaudeAgent
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::ClaudeAgent,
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
        let mut args = vec![
            "--print".to_owned(),
            "--input-format".to_owned(),
            "stream-json".to_owned(),
            "--output-format".to_owned(),
            "stream-json".to_owned(),
            "--verbose".to_owned(),
            "--include-partial-messages".to_owned(),
        ];
        if let Some(ref model) = options.model {
            args.push("--model".to_owned());
            args.push(model.clone());
        }
        if let Some(ref sid) = options.resume_session_id {
            args.push("--resume".to_owned());
            args.push(sid.clone());
            if options.fork_session {
                args.push("--fork-session".to_owned());
            }
        }
        if let Some(effort) = options.effort {
            args.push("--effort".to_owned());
            args.push(Self::effort_str(effort).to_owned());
        }
        if options.fast_mode {
            args.push("--fast".to_owned());
        }
        if options.thinking {
            args.push("--thinking".to_owned());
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
            let init_req = json!({
                "type": "control_request",
                "request_id": format!("init_{}", request.turn_id),
                "request": {
                    "subtype": "initialize",
                    "permissionMode": Self::permission_mode(request.runtime_mode),
                    "effort": request.options.effort.map(Self::effort_str),
                    "thinking": request.options.thinking,
                    "fastMode": request.options.fast_mode,
                    "appendSystemPrompt": request.prompt_prefix,
                }
            });
            write_json_line(stream, &init_req).await?;

            let content = if request.dynamic_context.is_empty() {
                request.user_prompt.clone()
            } else {
                format!("{}\n\n{}", request.dynamic_context, request.user_prompt)
            };
            let user_msg = json!({
                "type": "user",
                "session_id": request.options.resume_session_id,
                "message": {
                    "role": "user",
                    "content": [{ "type": "text", "text": content }]
                }
            });
            write_json_line(stream, &user_msg).await?;

            pump_ndjson_events(self, stream, &events).await
        })
    }

    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError> {
        let behavior = match decision {
            ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways => "allow",
            ApprovalDecision::Deny => "deny",
        };
        let always = matches!(decision, ApprovalDecision::AllowAlways);
        Ok(serde_json::to_string(&json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request_id,
                "response": {
                    "behavior": behavior,
                    "updatedPermissions": if always { json!([{ "type": "allow_always" }]) } else { json!([]) }
                }
            }
        }))?)
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        Ok(serde_json::to_string(&json!({
            "type": "control_request",
            "request_id": format!("int_{session_or_turn_id}"),
            "request": {
                "subtype": "interrupt"
            }
        }))?)
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = serde_json::from_str(line)?;
        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let mut out = Vec::new();
        match kind {
            "system" => {
                if val.get("subtype").and_then(Value::as_str) == Some("init")
                    && let Some(sid) = val.get("session_id").and_then(Value::as_str)
                {
                    out.push(DriverEvent::SessionStarted {
                        session_id: sid.to_owned(),
                        model: val.get("model").and_then(Value::as_str).map(str::to_owned),
                    });
                }
            }
            "stream_event" => {
                if let Some(delta) = val.pointer("/event/delta") {
                    let dtype = delta.get("type").and_then(Value::as_str).unwrap_or("");
                    if dtype == "text_delta"
                        && let Some(text) = delta.get("text").and_then(Value::as_str)
                    {
                        out.push(DriverEvent::TextDelta {
                            text: text.to_owned(),
                        });
                    } else if dtype == "thinking_delta"
                        && let Some(text) = delta.get("thinking").and_then(Value::as_str)
                    {
                        out.push(DriverEvent::ThinkingDelta {
                            text: text.to_owned(),
                        });
                    }
                }
            }
            "assistant" => {
                if let Some(blocks) = val.pointer("/message/content").and_then(Value::as_array) {
                    for b in blocks {
                        let btype = b.get("type").and_then(Value::as_str).unwrap_or("");
                        match btype {
                            "text" => {
                                if let Some(t) = b.get("text").and_then(Value::as_str) {
                                    out.push(DriverEvent::TextDelta { text: t.to_owned() });
                                }
                            }
                            "thinking" => {
                                if let Some(t) = b.get("thinking").and_then(Value::as_str) {
                                    out.push(DriverEvent::ThinkingDelta { text: t.to_owned() });
                                }
                            }
                            "tool_use" => {
                                out.push(DriverEvent::ToolCallStarted {
                                    call_id: b
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("call")
                                        .to_owned(),
                                    name: b
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .unwrap_or("unknown")
                                        .to_owned(),
                                    input_json: b
                                        .get("input")
                                        .map_or_else(|| "{}".to_owned(), Value::to_string),
                                });
                            }
                            _ => {}
                        }
                    }
                }
            }
            "user" => {
                if let Some(blocks) = val.pointer("/message/content").and_then(Value::as_array) {
                    for b in blocks {
                        if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                            out.push(DriverEvent::ToolCallCompleted {
                                call_id: b
                                    .get("tool_use_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_owned(),
                                name: b
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_owned(),
                                output_json: b
                                    .get("content")
                                    .map_or_else(|| "null".to_owned(), Value::to_string),
                                is_error: b
                                    .get("is_error")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                            });
                        }
                    }
                }
            }
            "control_request" => {
                if val.pointer("/request/subtype").and_then(Value::as_str) == Some("can_use_tool") {
                    out.push(DriverEvent::ApprovalRequested {
                        request_id: val
                            .get("request_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                        tool_name: val
                            .pointer("/request/tool_name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                        input_json: val
                            .pointer("/request/input")
                            .map_or_else(|| "{}".to_owned(), Value::to_string),
                        reason: val
                            .pointer("/request/decision_reason")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    });
                }
            }
            "result" => {
                let is_err = val.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                if is_err {
                    out.push(DriverEvent::TurnFailed {
                        message: val
                            .get("result")
                            .and_then(Value::as_str)
                            .unwrap_or("claude turn failed")
                            .to_owned(),
                        code: val
                            .get("subtype")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    });
                } else {
                    out.push(DriverEvent::TurnCompleted {
                        session_id: val
                            .get("session_id")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        stop_reason: val
                            .get("stop_reason")
                            .or_else(|| val.get("subtype"))
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        usage: Self::parse_usage(val.get("usage")),
                    });
                }
            }
            _ => {}
        }
        Ok(out)
    }
}
