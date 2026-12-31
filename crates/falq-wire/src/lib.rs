//! Compiler-checked wire contracts matching `@falq/contracts` (Effect v4 `WsRpcGroup` + `EnvironmentHttpApi`).
//!
//! Zero `serde_json::Value` hand-rolling, zero hardcoded timestamps (real UTC via `jiff`),
//! and exact `#[serde(tag = "_tag")]` Effect error serialization so Rust and TypeScript cannot drift.

#![forbid(unsafe_code)]

pub mod errors;
pub mod generated;
pub mod orchestration;
pub mod projects;
pub mod server;
pub mod terminals;

/// Returns the current wall-clock time formatted as canonical RFC 3339 / ISO-8601 UTC (`...Z`).
#[must_use]
pub fn now_iso_utc() -> String {
    jiff::Timestamp::now().to_string()
}

/// Returns a future RFC 3339 / ISO-8601 UTC timestamp offset by `seconds` from now.
#[must_use]
pub fn future_iso_utc(seconds: i64) -> String {
    let ts = jiff::Timestamp::now()
        .checked_add(jiff::SignedDuration::from_secs(seconds))
        .unwrap_or_else(|_| jiff::Timestamp::now());
    ts.to_string()
}
