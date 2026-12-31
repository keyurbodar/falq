//! Exact Effect v4 tagged error envelopes (`#[serde(tag = "_tag")]`) matching `@falq/contracts`.

use falq_types::{DomainError, RpcMethod};
use serde::Serialize;

/// Tagged Effect v4 RPC error payload serialized inside `Exit.Failure.cause[0].error`.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "_tag")]
pub enum RpcWireError {
    ProjectListEntriesError { message: String },
    ProjectReadFileError { message: String },
    ProjectWriteFileError { message: String },
    ProjectSearchEntriesError { message: String },
    ProjectMutationError { command_id: String, message: String },
    TerminalSessionError { message: String },
    GitCommandError { message: String },
    EnvironmentAuthorizationError { reason: String, message: String },
    OrchestrationCommandError { message: String },
    ServerRpcError { code: String, message: String },
}

impl RpcWireError {
    /// Maps a [`DomainError`] to the exact Effect v4 tagged error expected by `method`.
    #[must_use]
    pub fn from_domain(method: RpcMethod, err: &DomainError) -> Self {
        let message = err.to_string();
        if matches!(err, DomainError::Forbidden { .. }) {
            return Self::EnvironmentAuthorizationError {
                reason: "forbidden".to_owned(),
                message,
            };
        }
        if matches!(
            method,
            RpcMethod::ProjectsListEntries | RpcMethod::FilesystemBrowse
        ) {
            return Self::ProjectListEntriesError { message };
        }
        if matches!(method, RpcMethod::ProjectsReadFile) {
            return Self::ProjectReadFileError { message };
        }
        if matches!(method, RpcMethod::ProjectsWriteFile) {
            return Self::ProjectWriteFileError { message };
        }
        if matches!(method, RpcMethod::ProjectsSearchEntries) {
            return Self::ProjectSearchEntriesError { message };
        }
        if matches!(method, RpcMethod::ProjectsMutate) {
            return Self::ProjectMutationError {
                command_id: String::new(),
                message,
            };
        }
        if matches!(
            method,
            RpcMethod::TerminalOpen
                | RpcMethod::TerminalAttach
                | RpcMethod::TerminalWrite
                | RpcMethod::TerminalResize
                | RpcMethod::TerminalClear
                | RpcMethod::TerminalClose
        ) {
            return Self::TerminalSessionError { message };
        }
        if matches!(method, RpcMethod::OrchestrationDispatchCommand) {
            return Self::OrchestrationCommandError { message };
        }
        Self::ServerRpcError {
            code: err.to_wire_body(None).code,
            message,
        }
    }
}
