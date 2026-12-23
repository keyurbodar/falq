# falq

![Language: Blood 100%](https://img.shields.io/badge/language-Blood%20100%25-8B0000?style=flat-square)
![Unsafe: Zero](https://img.shields.io/badge/unsafe-0-2ea44f?style=flat-square)
![Proofs: 6 pkg/verify](https://img.shields.io/badge/pkg%2Fverify-6%20proofs-blue?style=flat-square)

A native, single-binary AI agent backend written in **Blood** (`v0.0.19`) — zero `unsafe`, zero external runtime daemons, and formally verified core state machines (`pkg/verify`).

## Architecture

- **`pkg/durable`** — DBOS-grade step-level durable execution (`Workflow`, `check_step`/`record_step`, determinism mismatch detection, `Send`/`Recv` mailbox, `SetEvent`/`GetEvent`, bounded crash recovery), 5-field UTC cron evaluator, routine quiet-gate state machine, and bounded subagent pool (**4 exhaustive `pkg/verify` proofs**).
- **`pkg/realtime`** — Centrifuge-grade broker (`StreamPosition { offset, epoch }`, DoS-proof `std.SecureMap` channels, NUL-keyed W-TinyLFU `cache.Cache` idempotency, stale-epoch detection) and flow-controlled `TunnelMux` (**2 exhaustive `pkg/verify` proofs**).
- **`pkg/store`** — Embedded `bsqlite` (WAL) persistence for threads, events, durable turns & memoized steps, 3-tier memory (Core / Archival / Daily Logs), AES-256-GCM Vault with CSPRNG nonces, HS256 JWTs, GCRA rate limiting, native `pkg/git` + `pkg/diff` 1-click checkpoints, Linux `/proc` stats, and `pkg/lz4` compression.
- **`pkg/agent`** — Compile-time effectful Agent SDK (`adk-blood`), self-healing `classify_harness_error`, `ContextPipeline` (`AGENTS.md` auto-discovery + history compaction), lazy MCP `tool_search` gateway, ACP/MCP `pkg/jsonrpc` drivers, bash safety guard, persistent live OS `pkg/pty` + `pkg/vt.Terminal` hub, and `RemoteNodeTools`.
- **`apps/falq`** — Primary server (`bin/falq`, ~12 MB `--release --lto thin`): HTTP API, global JWT/access-key + GCRA middleware, `X-Falq-Epoch` + `Last-Event-ID` SSE stream, `GET /api/v1/metrics` (`pkg/metrics`), structured `pkg/log` JSONL, `pkg/watch` Linux `inotify`, and `std.tasks` structured concurrency.
- **`apps/falq-node`** — Lightweight remote worker daemon (`bin/falq-node`, ~3.1 MB `--release --lto thin`) with HS256 JWT auth and root path-traversal confinement.

## Build & Verify

```bash
export PATH="$HOME/.blood/bin:$HOME/.local/bin:$PATH"
export BLOOD_CC=clang-20

# Typecheck, run all 34 tests (including 6 exhaustive pkg/verify proofs), and lint
blood check
blood test
blood lint pkg/ apps/

# Build release LTO binaries
blood build falq.main --release --lto thin -o bin/falq
blood build falq_node.main --release --lto thin -o bin/falq-node

# Run primary server
./bin/falq serve 4243
```
