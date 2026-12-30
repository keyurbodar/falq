//! OpenCode HTTP/1.1 + SSE client adapter operating over any [`HarnessStream`].
//!
//! Works identically over local TCP loopback (`opencode serve`), remote `falq-node` QUIC streams,
//! and in-memory `tokio::io::duplex` streams without pulling in extra HTTP client dependencies.

use falq_types::RuntimeMode;
use falq_types::ports::BoxFuture;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use crate::driver::{HarnessStream, ProviderDriver};
use crate::error::HarnessError;
use crate::types::{
    ApprovalDecision, DriverEvent, HarnessOptions, ProviderCapabilities, ProviderDriverKind,
    TokenUsage, TurnRequest,
};

/// OpenCode HTTP/1.1 + SSE harness driver.
#[derive(Clone, Debug)]
pub struct OpenCodeDriver {
    host_header: String,
}

impl Default for OpenCodeDriver {
    fn default() -> Self {
        Self::new("127.0.0.1:4096")
    }
}

impl OpenCodeDriver {
    #[must_use]
    pub fn new(host_header: impl Into<String>) -> Self {
        Self {
            host_header: host_header.into(),
        }
    }

    fn format_http_post(&self, path: &str, body: &Value) -> Result<Vec<u8>, HarnessError> {
        let json_bytes = serde_json::to_vec(body)?;
        let header = format!(
            "POST {path} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.host_header,
            json_bytes.len()
        );
        let mut req = Vec::with_capacity(header.len() + json_bytes.len());
        req.extend_from_slice(header.as_bytes());
        req.extend_from_slice(&json_bytes);
        Ok(req)
    }
}

impl ProviderDriver for OpenCodeDriver {
    fn kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::OpenCode
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            driver: ProviderDriverKind::OpenCode,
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
        let mut args = vec!["serve".to_owned(), "--port".to_owned(), "4096".to_owned()];
        if let Some(ref model) = options.model {
            args.push("--model".to_owned());
            args.push(model.clone());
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
            let sid = request
                .options
                .resume_session_id
                .as_deref()
                .unwrap_or("new");
            let path = format!("/session/{sid}/message");
            let body = json!({
                "model": request.options.model,
                "system": request.prompt_prefix,
                "parts": [{
                    "type": "text",
                    "text": if request.dynamic_context.is_empty() {
                        request.user_prompt.clone()
                    } else {
                        format!("{}\n\n{}", request.dynamic_context, request.user_prompt)
                    }
                }]
            });
            let raw_req = self.format_http_post(&path, &body)?;
            stream.write_all(&raw_req).await?;
            stream.flush().await?;

            // Skip HTTP status line & headers until empty CRLF line, then parse SSE `data:` frames.
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            let mut in_body = false;
            loop {
                line.clear();
                let n = reader.read_line(&mut line).await?;
                if n == 0 {
                    break;
                }
                if !in_body {
                    if line == "\r\n" || line == "\n" {
                        in_body = true;
                    }
                    continue;
                }
                let trimmed = line.trim();
                let payload = if let Some(rest) = trimmed.strip_prefix("data:") {
                    rest.trim()
                } else {
                    continue;
                };
                if payload.is_empty() || payload == "[DONE]" {
                    continue;
                }
                let parsed = self.parse_line(payload)?;
                let mut done = false;
                for ev in parsed {
                    if matches!(
                        ev,
                        DriverEvent::TurnCompleted { .. } | DriverEvent::TurnFailed { .. }
                    ) {
                        done = true;
                    }
                    if events.send(ev).await.is_err() {
                        return Ok(());
                    }
                }
                if done {
                    break;
                }
            }
            Ok(())
        })
    }

    fn encode_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<String, HarnessError> {
        let response = match decision {
            ApprovalDecision::AllowOnce => "once",
            ApprovalDecision::AllowAlways => "always",
            ApprovalDecision::Deny => "reject",
        };
        Ok(serde_json::to_string(&json!({
            "permissionId": request_id,
            "response": response,
        }))?)
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        Ok(serde_json::to_string(&json!({
            "action": "abort",
            "sessionId": session_or_turn_id,
        }))?)
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = serde_json::from_str(line)?;
        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let mut out = Vec::new();
        match kind {
            "session.created" | "session.updated" => {
                if let Some(id) = val.pointer("/properties/info/id").and_then(Value::as_str) {
                    out.push(DriverEvent::SessionStarted {
                        session_id: id.to_owned(),
                        model: None,
                    });
                }
            }
            "message.part.updated" => {
                if let Some(delta) = val.pointer("/properties/delta").and_then(Value::as_str) {
                    out.push(DriverEvent::TextDelta {
                        text: delta.to_owned(),
                    });
                } else if let Some(text) = val.pointer("/properties/part/text").and_then(Value::as_str)
                {
                    out.push(DriverEvent::TextDelta {
                        text: text.to_owned(),
                    });
                }
            }
            "permission.updated" => {
                out.push(DriverEvent::ApprovalRequested {
                    request_id: val
                        .pointer("/properties/id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    tool_name: val
                        .pointer("/properties/title")
                        .and_then(Value::as_str)
                        .unwrap_or("permission")
                        .to_owned(),
                    input_json: val
                        .pointer("/properties/metadata")
                        .map_or_else(|| "{}".to_owned(), Value::to_string),
                    reason: None,
                });
            }
            "session.idle" => {
                out.push(DriverEvent::TurnCompleted {
                    session_id: val
                        .pointer("/properties/sessionID")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    stop_reason: Some("idle".to_owned()),
                    usage: TokenUsage::default(),
                });
            }
            "session.error" => {
                out.push(DriverEvent::TurnFailed {
                    message: val
                        .pointer("/properties/error/data/message")
                        .and_then(Value::as_str)
                        .unwrap_or("opencode session error")
                        .to_owned(),
                    code: val
                        .pointer("/properties/error/name")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                });
            }
            _ => {}
        }
        Ok(out)
    }
}
