# falq

A native, single-binary AI agent backend written in **Blood** (`v0.0.19`) — zero `unsafe`, zero external runtime daemons, and formally verified core state machines (`pkg/verify`).

## Architecture

- **`pkg/durable`** — DBOS-grade step-level durable execution (`Workflow`, `check_step`/`record_step`, determinism mismatch detection, `Send`/`Recv` mailbox, `SetEvent`/`GetEvent`, bounded crash recovery), 5-field UTC cron evaluator, routine quiet-gate state machine, and bounded subagent pool (**4 exhaustive `pkg/verify` proofs**).
- **`pkg/realtime`** — Centrifuge-grade broker (`StreamPosition { offset, epoch }`, DoS-proof `std.SecureMap` channels, NUL-keyed W-TinyLFU `cache.Cache` idempotency, stale-epoch detection) and flow-controlled `TunnelMux` (**2 exhaustive `pkg/verify` proofs**).
- **`pkg/store`** — Embedded `bsqlite` (WAL) persistence for threads, events, durable turns & memoized steps, 3-tier memory (Core / Archival / Daily Logs), AES-256-GCM Vault with CSPRNG nonces, HS256 JWTs, GCRA rate limiting, native `pkg/git` + `pkg/diff` 1-click checkpoints, Linux `/proc` stats, and `pkg/lz4` compression.
- **`pkg/agent`** — Compile-time effectful Agent SDK (`adk-blood`), live streaming OpenAI / Anthropic / Gemini providers with ordered failover (`[models] fallbacks`) and exact `pkg/decimal` costing, self-healing `classify_harness_error`, `ContextPipeline` (`AGENTS.md` auto-discovery + history compaction), lazy MCP `tool_search` gateway, ACP/MCP `pkg/jsonrpc` drivers, bash safety guard, persistent live OS `pkg/pty` + `pkg/vt.Terminal` hub, `RemoteNodeTools`, and `TurnRuntime` (per-thread turn queue, live abort, mid-turn steering, crash-safe approvals).
- **`apps/falq`** — Primary server (`bin/falq`, ~12 MB `--release --lto thin`): HTTP API, global JWT/access-key + GCRA middleware, live SSE streams (`/api/v1/threads/{id}/stream`, `/api/v1/events/stream`) with `X-Falq-Epoch` + `Last-Event-ID` recovery, JSON-RPC over WebSocket at `/ws`, `GET /api/v1/metrics` (`pkg/metrics`), structured `pkg/log` JSONL, `pkg/watch` Linux `inotify`, and `std.tasks` structured concurrency.
- **`apps/falq-node`** — Lightweight remote worker daemon (`bin/falq-node`, ~3.1 MB `--release --lto thin`) with HS256 JWT auth and root path-traversal confinement.

## Turns

Turns run on a background worker pool and survive restarts.

- `POST /api/v1/threads/{id}/send` returns `turn_id` and `phase: "queued"` at once. `sync: true` waits for the result, but blocks the server's event loop, so use it for scripts and tests only.
- `POST /api/v1/threads/{id}/steer` adds a message to the running turn, or starts a turn when the thread is idle.
- `POST /api/v1/threads/{id}/abort` cancels the running turn and any queued ones.
- `POST /api/v1/threads/{id}/confirm` answers a tool call that waits for approval (`interaction_mode: "approval-required"`).
- `GET /api/v1/threads/{id}/stream` reports progress; `turn_settled` carries the final result.

## Build & Verify

```bash
export PATH="$HOME/.blood/bin:$HOME/.local/bin:$PATH"
export BLOOD_CC=clang-20

# Typecheck, run all tests (including 7 exhaustive pkg/verify proofs), and lint
blood check
blood test
blood lint pkg/ apps/

# Build release LTO binaries
blood build falq.main --release --lto thin -o bin/falq
blood build falq_node.main --release --lto thin -o bin/falq-node

# Run primary server
./bin/falq serve 4243
```
