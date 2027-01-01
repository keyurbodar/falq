# falq

**falq** is a clean-slate, idiomatic **Rust 2024** AI Agent OS & Control Plane with 100% BYOS external coding harnesses (`claude`, `codex`, `opencode`, `pi`, `muse`, + any ACP agent), built to pair natively with the pristine `pingdotgg/t3code` Web UI and `mobile-nitro` clients.

## Architecture (4-Layer Compiler-Enforced DAG)

- **Layer 0 — Pure Contracts (`crates/falq-types`, `crates/falq-wire`):** Branded `Arc<str>` IDs, sealed `DomainError`, exhaustive 285-variant `RpcMethod`, 18 `AuthScope`s, exhaustive 28-variant `StreamTopic`, and Oxide `typify`-generated wire types from `contracts-ir.json`.
- **Layer 1 — Kernel (`crates/falq-store`, `crates/falq-durable`, `crates/falq-realtime`):** `rusqlite` WAL Group Commit + FTS5 + `rkyv`/`moka` + `zstd` blobs + AES-256-GCM Vault, unified durable Keyed Virtual Objects / timers / sagas, and `yawc` WebSocket + `eyeball-im` + `quinn` QUIC realtime hub.
- **Layer 2 — Vertical Domains (zero sibling imports):** `falq-harnesses`, `falq-orchestration`, `falq-scm`, `falq-workflows`, `falq-runtime-io`, `falq-ext`, `falq-ops`.
- **Layer 3 — Edge & Binaries (`crates/falq-api`, `crates/falq`, `crates/falq-node`):** Thin `axum 0.8` + `yawc` + `utoipa-axum` API edge and `mimalloc`-backed native binaries.

## Verification

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release -p falq -p falq-node
```
