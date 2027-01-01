# falq

`falq` is a single-binary Rust control plane for AI coding agents, paired with T3 Code's web client in `web/`. It connects browser and remote clients over WebSockets and HTTP to bring-your-own-subscription provider CLIs and ACP agents, backed by durable SQLite WAL execution and multiplexed session pooling.

Think of this document as a map and a set of good defaults — not rigid rules. The developer's intent always takes precedence.

## What makes falq special

### 1. Performance without compromise

`falq` exists to feel instantaneous. Startup, opening a thread, dispatching or steering a turn, streaming deltas, sidebar updates, and terminal keystrokes are core paths. Keep idle overhead at zero, avoid blocking I/O on hot paths, and measure before and after whenever a change touches a core path.

### 2. Durable and isolated by construction

Execution state lives in SQLite WAL with crash recovery and idempotent command handling. Multiplexed provider processes share warm connections without leaking state across projects or interrupting sibling threads when one thread stops or steers.

### 3. Open and bring-your-own-subscription

Models, capabilities, effort levels, and commands are discovered live from installed CLIs and ACP agents rather than static lists. Complexity belongs at the adapter boundary; orchestration stays pure and the UI stays dumb.

### 4. Simple systems, idiomatic Rust

Do not preserve complexity because it already exists, and do not add abstractions before a second caller needs them. Prefer battle-tested Rust ecosystem crates over hand-rolled protocol or OS plumbing.

## Tiered Routing Guide

Read the matching layer before modifying code in that tier:

| Tier | Domain | Entry Points |
|---|---|---|
| **Tier 0 — Contracts & Leaf Types** | Wire DTOs, typed stream topics, security guards, frontend contracts | [crates/falq-wire/src/lib.rs](crates/falq-wire/src/lib.rs), [crates/falq-types/src/stream.rs](crates/falq-types/src/stream.rs), [crates/falq-guard/src/lib.rs](crates/falq-guard/src/lib.rs), [web/packages/contracts/src/](web/packages/contracts/src/) |
| **Tier 1 — Kernel & Realtime** | SQLite WAL store, CAS blobs, durable execution, WebSocket hub & replay cursors | [crates/falq-store/src/lib.rs](crates/falq-store/src/lib.rs), [crates/falq-durable/src/lib.rs](crates/falq-durable/src/lib.rs), [crates/falq-realtime/src/lib.rs](crates/falq-realtime/src/lib.rs) |
| **Tier 2 — Domain Engines** | Harnesses & session pool, turn runner & projections, git/forges, PTY/preview/devices, workflows, extensions, ops | [crates/falq-harnesses/src/lib.rs](crates/falq-harnesses/src/lib.rs), [crates/falq-orchestration/src/lib.rs](crates/falq-orchestration/src/lib.rs), [crates/falq-scm/src/lib.rs](crates/falq-scm/src/lib.rs), [crates/falq-runtime-io/src/lib.rs](crates/falq-runtime-io/src/lib.rs), [crates/falq-workflows/src/lib.rs](crates/falq-workflows/src/lib.rs), [crates/falq-ext/src/lib.rs](crates/falq-ext/src/lib.rs), [crates/falq-ops/src/lib.rs](crates/falq-ops/src/lib.rs) |
| **Tier 3 — API, Binaries & Audit** | HTTP/REST routes, RPC dispatch, CLI binary, structural linter | [crates/falq-api/src/rpc/mod.rs](crates/falq-api/src/rpc/mod.rs), [crates/falq-api/src/rest.rs](crates/falq-api/src/rest.rs), [crates/falq/src/main.rs](crates/falq/src/main.rs), [crates/falq-audit/src/main.rs](crates/falq-audit/src/main.rs) |

The workspace is a compiler-enforced 4-layer DAG: lower tiers never depend on higher tiers, and Tier 2 crates do not cross-import siblings.

## Taste

- **Fix the cause before adding UI.** Prefer a better default, automatic discovery, or fixing the backend projection over adding settings, badges, or frontend workarounds.
- **Keep `web/` clean.** Treat `web/apps/web/src/components/**` as upstream T3 Code unless a UI change is explicitly requested.
- **Protect user state.** Never wipe `~/.falq/data` or terminate unrelated user sessions when restarting `falq`.
- **Be honest about tradeoffs.** Right after a change, state plainly if anything gets slower, restarts a process, changes defaults, or was not exercised on a live path.

## Rust Idioms, Crates & Generation

Write idiomatic Rust — not TypeScript translated into Rust.

- **Generate and derive; never hand-roll parallel layers.** Derive serialization, errors, and TypeScript bindings (`serde`, `thiserror`, `ts-rs` from `falq-wire`) instead of maintaining hand-written DTO mirrors or untyped `serde_json::Value` bags at RPC boundaries. Let the compiler and `falq-audit` catch drift at build time.
- **Use battle-tested crates over custom plumbing.** Reach for the workspace's ecosystem crates rather than hand-rolling OS, protocol, or concurrency machinery:
  - Transport & serialization: `axum`, `yawc` (WebSockets), `sonic-rs` (SIMD JSON), `quinn` + `rkyv` (node mesh), `ts-rs` (TS bindings).
  - Process, streaming & concurrency: `process-wrap` (process-group supervision & `KillOnDrop`), `bytes` + `memchr` (zero-copy NDJSON framing), `agent-client-protocol` (ACP v1), `papaya` (lock-free maps), `arc-swap` (lock-free config/snapshot reads), `tokio-util` (`CancellationToken` / `TaskTracker`).
  - Storage & watching: `rusqlite` (SQLite WAL), `notify` + `notify-debouncer-full`.
- **Make illegal states unrepresentable.** Model domain states and wire topics with exhaustive enums and typed IDs (`falq-types`), keep `#![forbid(unsafe_code)]`, and return typed errors instead of `unwrap`, `expect`, or `panic!` in production paths.
- **Prefer zero-copy and flat modules.** Borrow (`&str`, `&[u8]`, `Bytes`) on hot paths instead of cloning; avoid single-caller wrappers, Java-style trait hierarchies, or premature micro-crates until a second consumer genuinely needs one.

## Verification

Prove behavior against the real binary and contract shapes, not just compilation:

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo run -p falq-audit
```

For runtime, WebSocket, streaming, terminal, or harness work, build and verify against a live `falq serve` instance (`cargo build --release --bin falq`), then clean up any temporary test threads or projects.

## Worktrees, Skills & Git Hygiene

- **Worktrees:** Whenever you need to create or manage git worktrees, use `gitea` or `sap` rather than ad-hoc manual setups.
- **Skills:** Load matching engineering and verification skills (e.g., `poteto-mode`, `architect`, `interrogate`, `typescript-best-practices`) when tackling non-trivial design, review, or verification work.
- **Git & Docs:** Keep only `README.md`, `AGENTS.md`, and `CLAUDE.md` as root markdown files in git. Keep plans, research notes, and scratch scripts outside the repository. Always stage explicit paths (`git add -- <paths>`) and never commit `.falq/` or local databases.
