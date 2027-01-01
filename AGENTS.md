# AGENTS.md — falq (Rust 2024 / `rustc 1.101.0`)

`falq` is a clean-slate, idiomatic **Rust 2024 (`rustc 1.101.0`)** AI Agent OS & Control Plane with 100% BYOS external harnesses, achieving 100% deep parity++ with T3 Code, Pi Roam, `get-bb`, Orca, and Multica.

## Architecture
- Strict 4-Layer Cargo Workspace Topology (compiler-enforced DAG, zero cycles):
  - **Layer 0 (Pure Contracts):** `crates/falq-types` (branded `Arc<str>` IDs, sealed `thiserror` `DomainError`, exhaustive 285-variant `RpcMethod`, 18 `AuthEnvironmentScope`, cross-domain `ports` traits).
  - **Layer 1 (Kernel):** `crates/falq-store` (`rusqlite` bundled+FTS5 Group Commit writer + 4 WAL readers, `cache.db` + `rkyv`, `moka`, `cap-std` `zstd` blobs, AES-256-GCM Vault), `crates/falq-durable` (unified DBOS+Restate Keyed Virtual Objects, Awakeables, early signals, zero-RAM timers, FIFO pools, LIFO sagas), `crates/falq-realtime` (`yawc` WS + `(epoch, offset)` ring + `eyeball-im` `RowSplice` + `quinn` QUIC).
  - **Layer 2 (Vertical Domains — ZERO sibling imports):** `falq-harnesses`, `falq-orchestration`, `falq-scm`, `falq-workflows`, `falq-runtime-io`, `falq-ext`, `falq-ops`.
  - **Layer 3 (Edge & Binaries):** `falq-api`, `falq`, `falq-node`.

## Hard Rules
1. **Strict Rust 2024 Safety & Hygiene:** `#![forbid(unsafe_code)]`, `clippy::wildcard_enum_match_arm = "deny"`, `clippy::unwrap_used = "deny"`, `clippy::expect_used = "deny"`, `clippy::panic = "deny"`, `clippy::todo = "deny"` in production code.
2. **One Canonical Mechanism Per Concern:** One durability kernel (`falq-durable`), one realtime engine (`yawc` + `eyeball-im`), one contract source (`utoipa-axum` + `ts-rs` → `@effect/tsgo`, zero `Proxy`), zero built-in LLM harness.
3. **Never Touch Protected Paths:** NEVER touch, stage, or commit `apps/mobile-android/android/**`. NEVER run `git add -A`.
4. **Verification Gate:**
   - `cargo clippy --workspace --all-targets -- -D warnings`
   - `cargo test --workspace`
   - `(cd web && bun run typecheck)` (once Stage 4 frontend cutover runs)
