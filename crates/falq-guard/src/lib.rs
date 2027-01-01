//! Layer-0 pure security & policy guards shared across `falq-scm`, `falq-ext`, and `falq-runtime-io`.
//!
//! Zero internal workspace dependencies, `#![forbid(unsafe_code)]`, deterministic pure functions:
//! - [`ssrf`]: IPv4 / IPv6 / IPv4-mapped-IPv6 / private / loopback / link-local / CGNAT / metadata SSRF guard
//! - [`git`]: hardened `git` argument, protocol, and environment sanitizer
//! - [`path`]: path traversal, NUL-byte, and Windows reserved-name guard

pub mod git;
pub mod path;
pub mod ssrf;

use thiserror::Error;

/// Typed policy violation returned by [`falq_guard`](crate).
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum GuardError {
    #[error("ssrf blocked: {reason}")]
    SsrfBlocked { reason: String },
    #[error("git policy violation: {reason}")]
    GitPolicy { reason: String },
    #[error("path policy violation: {reason}")]
    PathPolicy { reason: String },
}
