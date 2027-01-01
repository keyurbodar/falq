//! Agent Client Protocol (ACP) JSON-RPC 2.0 adapter for Gemini, Antigravity, and custom ACP harnesses.
//!
//! Uses `agent-client-protocol` typed schemas and handles bidirectional agent→client reverse
//! JSON-RPC requests (`fs/read_text_file`, `fs/write_text_file`, `terminal/create`,
//! `terminal/output`, `terminal/kill`) enforced by a canonical workspace root jail.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    CancelNotification, ClientCapabilities, ContentBlock, CreateTerminalRequest,
    CreateTerminalResponse, FileSystemCapabilities, InitializeRequest, KillTerminalRequest,
    KillTerminalResponse, LoadSessionRequest, NewSessionRequest, PromptRequest,
    ReadTextFileRequest, ReadTextFileResponse, RequestPermissionOutcome,
    RequestPermissionResponse, SelectedPermissionOutcome, TerminalExitStatus,
    TerminalOutputRequest, TerminalOutputResponse, WriteTextFileRequest, WriteTextFileResponse,
};
use falq_types::RuntimeMode;
use falq_types::ports::BoxFuture;
use process_wrap::tokio::ChildWrapper;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, mpsc};

use crate::driver::{
    HarnessStream, NdjsonFramer, ProviderDriver, spawn_managed_command, write_json_line,
};
use crate::error::HarnessError;
use crate::types::{
    ApprovalDecision, DriverEvent, HarnessOptions, ProviderCapabilities, ProviderDriverKind,
    TokenUsage, TurnRequest,
};

/// Generic ACP JSON-RPC 2.0 driver (supports Gemini, Antigravity, Kiro, Muse, Fx, and custom ACP registry agents).
#[derive(Clone, Debug)]
pub struct AcpDriver {
    agent_id: String,
    workspace_root: Option<PathBuf>,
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
            workspace_root: None,
        }
    }

    /// Configures the canonical workspace root directory used to jail reverse `fs/*` and `terminal/*` requests.
    #[must_use]
    pub fn with_workspace_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.workspace_root = Some(root.into());
        self
    }

    #[must_use]
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    #[must_use]
    pub fn workspace_root(&self) -> Option<&Path> {
        self.workspace_root.as_deref()
    }
}

struct ManagedTerminal {
    child: Box<dyn ChildWrapper>,
    output: Arc<Mutex<Vec<u8>>>,
    output_byte_limit: usize,
    truncated: Arc<Mutex<bool>>,
    exit_code: Option<u32>,
}

impl ManagedTerminal {
    async fn capture_output(&mut self) -> (String, bool, Option<TerminalExitStatus>) {
        if self.exit_code.is_none()
            && let Ok(Some(status)) = self.child.try_wait()
        {
            self.exit_code = status.code().and_then(|c| u32::try_from(c).ok());
        }
        let bytes = self.output.lock().await;
        let truncated = *self.truncated.lock().await;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let exit_status = self
            .exit_code
            .map(|code| TerminalExitStatus::new().exit_code(code));
        let _ = self.output_byte_limit;
        (text, truncated, exit_status)
    }
}

fn resolve_workspace_root(configured: Option<&Path>) -> Result<PathBuf, String> {
    let base = match configured {
        Some(p) => p.to_path_buf(),
        None => std::env::current_dir().map_err(|e| format!("failed to resolve cwd: {e}"))?,
    };
    base.canonicalize()
        .map_err(|e| format!("failed to canonicalize workspace root: {e}"))
}

fn resolve_existing_jailed_path(root: &Path, requested: &Path) -> Result<PathBuf, String> {
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("path error: {e}"))?;
    if !canonical.starts_with(root) {
        return Err("path escapes workspace root".to_owned());
    }
    Ok(canonical)
}

fn resolve_write_jailed_path(root: &Path, requested: &Path) -> Result<PathBuf, String> {
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    // Reject parent-dir traversal segments up front for non-existent paths.
    for comp in candidate.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("path escapes workspace root".to_owned());
        }
    }
    // Canonicalize nearest existing ancestor to prevent symlink escapes.
    let mut ancestor = candidate.as_path();
    let mut suffix_parts = Vec::new();
    while !ancestor.exists() {
        let Some(name) = ancestor.file_name() else {
            return Err("invalid write path".to_owned());
        };
        suffix_parts.push(name.to_owned());
        let Some(parent) = ancestor.parent() else {
            return Err("invalid write path".to_owned());
        };
        ancestor = parent;
    }
    let mut resolved = ancestor
        .canonicalize()
        .map_err(|e| format!("path error: {e}"))?;
    if !resolved.starts_with(root) {
        return Err("path escapes workspace root".to_owned());
    }
    for part in suffix_parts.into_iter().rev() {
        resolved.push(part);
    }
    if !resolved.starts_with(root) {
        return Err("path escapes workspace root".to_owned());
    }
    Ok(resolved)
}

fn jsonrpc_ok(id: &Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: &Value, code: i32, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

fn slice_text_lines(content: &str, line: Option<u32>, limit: Option<u32>) -> String {
    if line.is_none() && limit.is_none() {
        return content.to_owned();
    }
    let start = line.unwrap_or(1).saturating_sub(1) as usize;
    let lines: Vec<&str> = content.lines().collect();
    if start >= lines.len() {
        return String::new();
    }
    let end = match limit {
        Some(n) => start.saturating_add(n as usize).min(lines.len()),
        None => lines.len(),
    };
    lines[start..end].join("\n")
}

async fn handle_reverse_request(
    method: &str,
    id: &Value,
    params: Value,
    workspace_root: Option<&Path>,
    terminals: &mut BTreeMap<String, ManagedTerminal>,
) -> Option<Value> {
    match method {
        "fs/read_text_file" => {
            let req: ReadTextFileRequest = match serde_json::from_value(params) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32602, format!("invalid params: {e}"))),
            };
            let root = match resolve_workspace_root(workspace_root) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32603, e)),
            };
            let target = match resolve_existing_jailed_path(&root, &req.path) {
                Ok(p) => p,
                Err(e) => return Some(jsonrpc_err(id, -32602, e)),
            };
            let raw = match tokio::fs::read_to_string(&target).await {
                Ok(c) => c,
                Err(e) => return Some(jsonrpc_err(id, -32603, format!("read failed: {e}"))),
            };
            let content = slice_text_lines(&raw, req.line, req.limit);
            let resp = ReadTextFileResponse::new(content);
            match serde_json::to_value(resp) {
                Ok(v) => Some(jsonrpc_ok(id, v)),
                Err(e) => Some(jsonrpc_err(id, -32603, format!("serialize failed: {e}"))),
            }
        }
        "fs/write_text_file" => {
            let req: WriteTextFileRequest = match serde_json::from_value(params) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32602, format!("invalid params: {e}"))),
            };
            let root = match resolve_workspace_root(workspace_root) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32603, e)),
            };
            let target = match resolve_write_jailed_path(&root, &req.path) {
                Ok(p) => p,
                Err(e) => return Some(jsonrpc_err(id, -32602, e)),
            };
            if let Some(parent) = target.parent()
                && let Err(e) = tokio::fs::create_dir_all(parent).await
            {
                return Some(jsonrpc_err(id, -32603, format!("mkdir failed: {e}")));
            }
            if let Err(e) = tokio::fs::write(&target, req.content.as_bytes()).await {
                return Some(jsonrpc_err(id, -32603, format!("write failed: {e}")));
            }
            match serde_json::to_value(WriteTextFileResponse::new()) {
                Ok(v) => Some(jsonrpc_ok(id, v)),
                Err(e) => Some(jsonrpc_err(id, -32603, format!("serialize failed: {e}"))),
            }
        }
        "terminal/create" => {
            let req: CreateTerminalRequest = match serde_json::from_value(params) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32602, format!("invalid params: {e}"))),
            };
            let root = match resolve_workspace_root(workspace_root) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32603, e)),
            };
            let cwd = match req.cwd {
                Some(ref p) => match resolve_existing_jailed_path(&root, p) {
                    Ok(c) => c,
                    Err(e) => return Some(jsonrpc_err(id, -32602, e)),
                },
                None => root,
            };
            let mut child = match spawn_managed_command(&req.command, |cmd| {
                cmd.args(&req.args)
                    .current_dir(&cwd)
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                for env_var in &req.env {
                    cmd.env(&env_var.name, &env_var.value);
                }
            }) {
                Ok(c) => c,
                Err(e) => return Some(jsonrpc_err(id, -32603, format!("spawn failed: {e}"))),
            };
            let limit = req
                .output_byte_limit
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(1024 * 1024);
            let output = Arc::new(Mutex::new(Vec::<u8>::new()));
            let truncated = Arc::new(Mutex::new(false));
            if let Some(mut stdout) = child.stdout().take() {
                let buf = Arc::clone(&output);
                let trunc = Arc::clone(&truncated);
                tokio::spawn(async move {
                    let mut tmp = [0u8; 4096];
                    loop {
                        match stdout.read(&mut tmp).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let mut guard = buf.lock().await;
                                guard.extend_from_slice(&tmp[..n]);
                                if guard.len() > limit {
                                    let drop_len = guard.len() - limit;
                                    guard.drain(0..drop_len);
                                    *trunc.lock().await = true;
                                }
                            }
                        }
                    }
                });
            }
            let terminal_id = format!("term_{}", uuid::Uuid::new_v4().simple());
            terminals.insert(
                terminal_id.clone(),
                ManagedTerminal {
                    child,
                    output,
                    output_byte_limit: limit,
                    truncated,
                    exit_code: None,
                },
            );
            let resp = CreateTerminalResponse::new(terminal_id);
            match serde_json::to_value(resp) {
                Ok(v) => Some(jsonrpc_ok(id, v)),
                Err(e) => Some(jsonrpc_err(id, -32603, format!("serialize failed: {e}"))),
            }
        }
        "terminal/output" => {
            let req: TerminalOutputRequest = match serde_json::from_value(params) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32602, format!("invalid params: {e}"))),
            };
            let Some(term) = terminals.get_mut(&*req.terminal_id.0) else {
                return Some(jsonrpc_err(id, -32602, "terminal not found"));
            };
            let (out, trunc, exit_status) = term.capture_output().await;
            let resp = TerminalOutputResponse::new(out, trunc).exit_status(exit_status);
            match serde_json::to_value(resp) {
                Ok(v) => Some(jsonrpc_ok(id, v)),
                Err(e) => Some(jsonrpc_err(id, -32603, format!("serialize failed: {e}"))),
            }
        }
        "terminal/kill" => {
            let req: KillTerminalRequest = match serde_json::from_value(params) {
                Ok(r) => r,
                Err(e) => return Some(jsonrpc_err(id, -32602, format!("invalid params: {e}"))),
            };
            let Some(term) = terminals.get_mut(&*req.terminal_id.0) else {
                return Some(jsonrpc_err(id, -32602, "terminal not found"));
            };
            let _ = Box::into_pin(term.child.kill()).await;
            match serde_json::to_value(KillTerminalResponse::new()) {
                Ok(v) => Some(jsonrpc_ok(id, v)),
                Err(e) => Some(jsonrpc_err(id, -32603, format!("serialize failed: {e}"))),
            }
        }
        _ => None,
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
            let init_params = InitializeRequest::new(ProtocolVersion::LATEST).client_capabilities(
                ClientCapabilities::new()
                    .fs(FileSystemCapabilities::new()
                        .read_text_file(true)
                        .write_text_file(true))
                    .terminal(true),
            );
            let init = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": serde_json::to_value(init_params)?
            });
            write_json_line(stream, &init).await?;

            let cwd = self
                .workspace_root
                .clone()
                .or_else(|| std::env::current_dir().ok())
                .unwrap_or_else(|| PathBuf::from("."));
            let session_req = if let Some(ref sid) = request.options.resume_session_id {
                let load_params = LoadSessionRequest::new(sid.clone(), cwd);
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "session/load",
                    "params": serde_json::to_value(load_params)?
                })
            } else {
                let new_params = NewSessionRequest::new(cwd);
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "session/new",
                    "params": serde_json::to_value(new_params)?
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
            let prompt_params = PromptRequest::new(
                request
                    .options
                    .resume_session_id
                    .clone()
                    .unwrap_or_default(),
                vec![ContentBlock::from(prompt_text)],
            );
            let prompt_req = json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "session/prompt",
                "params": serde_json::to_value(prompt_params)?
            });
            write_json_line(stream, &prompt_req).await?;

            let mut framer = NdjsonFramer::default();
            let mut terminals: BTreeMap<String, ManagedTerminal> = BTreeMap::new();

            while let Some(frame) = framer.next_line(stream).await? {
                let Ok(trimmed) = std::str::from_utf8(&frame) else {
                    continue;
                };

                // Intercept bidirectional agent→client reverse JSON-RPC requests.
                if let Ok(val) = sonic_rs::from_slice::<Value>(&frame)
                    && let Some(method) = val.get("method").and_then(Value::as_str)
                    && let Some(id) = val.get("id")
                    && let Some(response) = handle_reverse_request(
                        method,
                        id,
                        val.get("params").cloned().unwrap_or_else(|| json!({})),
                        self.workspace_root.as_deref(),
                        &mut terminals,
                    )
                    .await
                {
                    write_json_line(stream, &response).await?;
                    continue;
                }

                let parsed = self.parse_line(trimmed)?;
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
        let option_id = match decision {
            ApprovalDecision::AllowOnce => "allow_once",
            ApprovalDecision::AllowAlways => "allow_always",
            ApprovalDecision::Deny => "reject_once",
        };
        let resp = RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
            SelectedPermissionOutcome::new(option_id),
        ));
        sonic_rs::to_string(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": serde_json::to_value(resp)?
        }))
        .map_err(|e| HarnessError::Protocol {
            driver: self.agent_id.clone(),
            message: format!("sonic-rs encode error: {e}"),
        })
    }

    fn encode_interrupt(&self, session_or_turn_id: &str) -> Result<String, HarnessError> {
        let cancel = CancelNotification::new(session_or_turn_id.to_owned());
        sonic_rs::to_string(&json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": serde_json::to_value(cancel)?
        }))
        .map_err(|e| HarnessError::Protocol {
            driver: self.agent_id.clone(),
            message: format!("sonic-rs encode error: {e}"),
        })
    }

    fn parse_line(&self, line: &str) -> Result<Vec<DriverEvent>, HarnessError> {
        let val: Value = sonic_rs::from_str(line).map_err(|e| HarnessError::Protocol {
            driver: self.agent_id.clone(),
            message: format!("acp json parse error: {e}"),
        })?;
        let mut out = Vec::new();

        // JSON-RPC notifications and agent-initiated permission requests from ACP agents.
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use falq_types::{InteractionMode, ThreadId};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn acp_bidirectional_fs_read_update_and_permission_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("hello.txt");
        tokio::fs::write(&file_path, "line1\nline2\nline3").await.unwrap();

        let driver = AcpDriver::new("gemini").with_workspace_root(dir.path());
        let req = TurnRequest {
            thread_id: ThreadId::new("thr_acp"),
            turn_id: "trn_acp".to_owned(),
            prompt_prefix: "prefix".to_owned(),
            dynamic_context: String::new(),
            user_prompt: "read hello".to_owned(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            options: HarnessOptions::default(),
        };

        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let file_path_str = file_path.to_string_lossy().into_owned();
        let peer = tokio::spawn(async move {
            let (r, mut w) = tokio::io::split(server);
            let mut br = BufReader::new(r);
            for expected in ["initialize", "session/new", "session/prompt"] {
                let mut line = String::new();
                br.read_line(&mut line).await.unwrap();
                assert!(line.contains(expected), "missing {expected} in {line}");
            }

            // 1. Agent asks client to read file inside workspace root.
            let read_req = json!({
                "jsonrpc": "2.0",
                "id": "fs_1",
                "method": "fs/read_text_file",
                "params": {
                    "sessionId": "s_1",
                    "path": file_path_str,
                    "line": 2,
                    "limit": 1
                }
            });
            w.write_all(read_req.to_string().as_bytes()).await.unwrap();
            w.write_all(b"\n").await.unwrap();
            w.flush().await.unwrap();

            let mut fs_resp_line = String::new();
            br.read_line(&mut fs_resp_line).await.unwrap();
            let fs_resp: Value = serde_json::from_str(&fs_resp_line).unwrap();
            assert_eq!(fs_resp["id"], "fs_1");
            assert_eq!(fs_resp["result"]["content"], "line2");

            // 2. Agent attempts path traversal outside workspace root -> must be rejected.
            let traversal_req = json!({
                "jsonrpc": "2.0",
                "id": "fs_2",
                "method": "fs/read_text_file",
                "params": {
                    "sessionId": "s_1",
                    "path": "/etc/passwd"
                }
            });
            w.write_all(traversal_req.to_string().as_bytes())
                .await
                .unwrap();
            w.write_all(b"\n").await.unwrap();
            w.flush().await.unwrap();

            let mut err_resp_line = String::new();
            br.read_line(&mut err_resp_line).await.unwrap();
            let err_resp: Value = serde_json::from_str(&err_resp_line).unwrap();
            assert_eq!(err_resp["id"], "fs_2");
            assert!(err_resp.get("error").is_some(), "expected traversal error");

            // 3. Agent emits session/update, session/request_permission, and completion.
            let frames = [
                r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"read ok"}}}}"#,
                r#"{"jsonrpc":"2.0","id":"perm_7","method":"session/request_permission","params":{"toolCall":{"title":"write_file","rawInput":{"path":"a.rs"}}}}"#,
                r#"{"jsonrpc":"2.0","id":3,"result":{"sessionId":"s_1","stopReason":"end_turn","usage":{"inputTokens":5,"outputTokens":2}}}"#,
            ];
            for frame in frames {
                w.write_all(frame.as_bytes()).await.unwrap();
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
        assert!(matches!(events[0], DriverEvent::TextDelta { ref text } if text == "read ok"));
        assert!(matches!(
            events[1],
            DriverEvent::ApprovalRequested { ref request_id, ref tool_name, .. }
                if request_id == "perm_7" && tool_name == "write_file"
        ));
        assert!(matches!(events[2], DriverEvent::SessionStarted { .. }));
        assert!(matches!(events[3], DriverEvent::TurnCompleted { .. }));
    }
}
