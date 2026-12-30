//! Tiny cross-domain port traits so Layer-2 crates communicate without circular imports.

use std::future::Future;
use std::pin::Pin;

use crate::error::DomainError;
use crate::ids::{RunId, ThreadId};

/// Boxed `Send` future alias for object-safe async ports.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Dispatches a prompt/turn into a thread (implemented by `falq-orchestration`,
/// consumed by `falq-workflows`, `falq-scm`, `falq-ext`).
pub trait TurnDispatcher: Send + Sync {
    fn dispatch_prompt<'a>(
        &'a self,
        thread_id: &'a ThreadId,
        prompt: String,
        sender_note: Option<String>,
    ) -> BoxFuture<'a, Result<RunId, DomainError>>;
}

/// Invokes a named plugin/extension hook bitmask (implemented by `falq-ext`).
pub trait HookRunner: Send + Sync {
    fn hook_mask(&self) -> u64;
    fn run_async_hook<'a>(
        &'a self,
        flag: u64,
        payload_json: String,
    ) -> BoxFuture<'a, Result<Option<String>, DomainError>>;
}
