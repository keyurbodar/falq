# falq

`falq` is a single-binary Rust control plane for AI coding agents, paired with T3 Code's web client in `web/`. It connects browser clients over WebSockets (`yawc`) and HTTP (`axum`) to bring-your-own-subscription provider CLIs and ACP agents, backed by durable SQLite WAL execution and multiplexed session pooling.

Think of this document less as rigid rules and more as good defaults to help you navigate the repo and make sound engineering calls. The developer's instructions always take precedence over anything here.

## Principles

- **Fix the root cause first.** Trace symptoms to the source (wire schema mismatch, missing projection field, blocking I/O, lifecycle race) before adding workarounds or UI chrome.
- **Protect the core paths:** server startup, opening a thread, sending/steering a turn, streaming deltas, sidebar shell snapshots, and terminal keystrokes. Never add blocking disk I/O, synchronous waits, or redundant serialization to hot paths.
- **Zero idle overhead, strict isolation.** Never eagerly spawn harness processes at boot; keep idle RAM at 0 MB. Stopping or steering one thread must never interrupt sibling threads on a shared multiplexed process.
- **Never hardcode what can be discovered or derived.** Models, effort levels, capabilities, and slash commands come live from installed CLIs/ACP providers and `web/packages/contracts/src/` — never from static lists.
- **Don't destroy user state.** Never wipe `~/.falq/data` or kill unrelated running user sessions when restarting `falq`.
- **Don't bury tradeoffs.** When something changes behavior, adds latency, restarts a process, or goes untested on a live path, say so plainly.

## Where to Look First

| To work on | Start here |
|---|---|
| Wire DTOs, RPC methods, TypeScript bindings (`ts-rs`) | [crates/falq-wire/src/lib.rs](crates/falq-wire/src/lib.rs), [crates/falq-types/src/stream.rs](crates/falq-types/src/stream.rs) |
| T3 Code frontend contracts (source of truth for wire shapes) | [web/packages/contracts/src/orchestrationV2.ts](web/packages/contracts/src/orchestrationV2.ts), [web/packages/contracts/src/project.ts](web/packages/contracts/src/project.ts), [web/packages/contracts/src/rpc.ts](web/packages/contracts/src/rpc.ts) |
| Durable SQLite store, CAS blobs, post-commit reactivity | [crates/falq-store/src/lib.rs](crates/falq-store/src/lib.rs), [crates/falq-durable/src/lib.rs](crates/falq-durable/src/lib.rs) |
| WebSocket transport (`yawc`), `Hub`, replay cursors | [crates/falq-realtime/src/ws.rs](crates/falq-realtime/src/ws.rs), [crates/falq-realtime/src/lib.rs](crates/falq-realtime/src/lib.rs) |
| Harness drivers, ACP v1, multiplexed `SessionPool` | [crates/falq-harnesses/src/session_pool.rs](crates/falq-harnesses/src/session_pool.rs), [crates/falq-harnesses/src/driver.rs](crates/falq-harnesses/src/driver.rs), [crates/falq-harnesses/src/drivers/acp.rs](crates/falq-harnesses/src/drivers/acp.rs) |
| Turn execution, delta streaming, SQL CTE shell projections | [crates/falq-orchestration/src/turn_runner.rs](crates/falq-orchestration/src/turn_runner.rs) |
| HTTP/REST routes & RPC dispatch modules | [crates/falq-api/src/rpc/mod.rs](crates/falq-api/src/rpc/mod.rs), [crates/falq-api/src/rpc/orchestration.rs](crates/falq-api/src/rpc/orchestration.rs), [crates/falq-api/src/rest.rs](crates/falq-api/src/rest.rs) |
| PTY terminals, preview, devices, HTML render | [crates/falq-runtime-io/src/terminal.rs](crates/falq-runtime-io/src/terminal.rs) |
| Git, worktrees, forges, path/SSRF guards | [crates/falq-scm/src/git.rs](crates/falq-scm/src/git.rs), [crates/falq-guard/src/lib.rs](crates/falq-guard/src/lib.rs) |
| Structural architecture linter | [crates/falq-audit/src/main.rs](crates/falq-audit/src/main.rs) |

## Workspace Architecture

`falq` uses a 4-layer Rust 2024 Cargo workspace (compiler-enforced DAG, zero cycles):

- **Layer 0 (Pure Leaf Types & Guards):** `falq-types`, `falq-guard`, `falq-wire`
- **Layer 1 (Storage, Durability & Realtime):** `falq-store`, `falq-durable`, `falq-realtime`
- **Layer 2 (Domain Engines — no sibling cross-imports):** `falq-harnesses`, `falq-orchestration`, `falq-scm`, `falq-workflows`, `falq-runtime-io`, `falq-ext`, `falq-ops`
- **Layer 3 (API, Binaries & Audit):** `falq-api`, `falq`, `falq-node`, `falq-audit`

### Rust & Frontend Taste

- Keep `#![forbid(unsafe_code)]` across workspace crates. Avoid `unwrap`, `expect`, `panic!`, and `todo!` in production paths; return typed `DomainError` / crate errors.
- Use idiomatic ecosystem crates rather than hand-rolling protocol or OS plumbing: `process-wrap` (process-group supervision & `KillOnDrop`), `memchr` + `BytesMut` (NDJSON framing), `sonic-rs` (SIMD JSON), `agent-client-protocol` (ACP v1), `papaya` / `arc-swap` (lock-free maps & config snapshots), `yawc` (WebSockets), `ts-rs` (TS bindings).
- Keep `web/apps/web/src/components/**` aligned with upstream T3 Code unless a UI change is explicitly requested. When fixing a UI/backend mismatch, check `web/packages/contracts/src/` first and fix the backend contract projection.
- Every state mutation in `falq-api/src/rpc/orchestration.rs` must persist to SQLite and publish both `OrchestrationThread` and `OrchestrationShell` snapshots (or `OrchestrationShell` for project mutations) so the sidebar and active thread stay immediately reactive.

## Verification

Prove every fix against the real binary and contract shapes, not just compilation:

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo run -p falq-audit
```

For runtime, WebSocket, streaming, terminal, or harness changes, build and test against a live `falq serve` instance:

```bash
cargo build --release --bin falq
```

Verify the actual round-trip over `/api/rpc`, `/ws`, or `/api/attachments/*` (and clean up any temporary test threads/projects afterward).

## Skills & Research References

When working in this repository, load matching skills before diving into complex work:

- **Engineering style & verification:** `poteto-mode`, `principle-prove-it-works`, `principle-fix-root-causes`, `principle-build-the-lever`, `typescript-best-practices`
- **Deep reviews & architecture:** `architect`, `interrogate`, `thermos`, `deslop`, `unslop`
- **Reference architecture notes (kept outside the git worktree):**
  - Performance & orchestrator plan: `falq-hyper-perf-orchestrator-plan.md`
  - Multiplexed session pool & Rust crate stack: `falq-session-pool-multiplexing-architecture.md`
  - Eta / Orca orchestration research: `eta-orca-deep-research.md`
  - Sidebar & Orchestration V2 mutation matrix: `falq-sidebar-mutations-gap-matrix.md`

## Documentation & Git Hygiene

- Keep only `README.md`, `AGENTS.md`, and `CLAUDE.md` as root markdown files in git. Keep plans, audits, benchmarks, and scratch files outside the worktree.
- Always stage explicit paths (`git add -- <paths>`); never commit `.falq/` or local databases.
