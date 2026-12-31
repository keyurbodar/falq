//! All 9 external agent harness drivers (zero built-in LLM harness).

pub mod acp;
pub mod claude;
pub mod codex;
pub mod copilot;
pub mod cursor;
pub mod fx;
pub mod muse;
pub mod opencode;
pub mod pi;

use std::sync::Arc;

pub use acp::AcpDriver;
pub use claude::ClaudeDriver;
pub use codex::CodexDriver;
pub use copilot::CopilotDriver;
pub use cursor::CursorDriver;
pub use fx::FxDriver;
pub use muse::MuseDriver;
pub use opencode::OpenCodeDriver;
pub use pi::PiDriver;

use crate::driver::ProviderDriver;
use crate::types::ProviderDriverKind;

/// Instantiates the canonical [`ProviderDriver`] implementation for a [`ProviderDriverKind`].
#[must_use]
pub fn create_driver(kind: ProviderDriverKind) -> Arc<dyn ProviderDriver> {
    match kind {
        ProviderDriverKind::ClaudeAgent => Arc::new(ClaudeDriver::new()),
        ProviderDriverKind::Codex => Arc::new(CodexDriver::new()),
        ProviderDriverKind::Copilot => Arc::new(CopilotDriver::new()),
        ProviderDriverKind::OpenCode => Arc::new(OpenCodeDriver::default()),
        ProviderDriverKind::Pi => Arc::new(PiDriver::new()),
        ProviderDriverKind::Cursor => Arc::new(CursorDriver::new()),
        ProviderDriverKind::Acp => Arc::new(AcpDriver::default()),
        ProviderDriverKind::Muse => Arc::new(MuseDriver::new()),
        ProviderDriverKind::Fx => Arc::new(FxDriver::new()),
    }
}
