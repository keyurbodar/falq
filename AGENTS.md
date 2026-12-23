# AGENTS.md — kiko-blood

`kiko-blood` is a first-principles, 100% Blood-native AI agent OS (`workspace.blood` pinned to Blood `0.0.19`).

## Architecture & Conventions
- Read `docs/architecture.md` for the full package graph, Mermaid flows, and phased roadmap.
- Follow Blood's own monorepo layout: reusable capability-scoped libraries under `pkg/*`, thin binaries under `apps/*`.

## Hard Rules
1. **100% Pure Blood First:** Zero `unsafe` in `.blood`. Use Blood's built-in `std` and `pkg/*` batteries (`bsqlite`, `sql`, `cache`, `http`, `quic`, `git`, `pty`, `vt`, `ansi`, `jsonrpc`, `grammar`, `md`, `mermaid`, `diff`, `syntax`, `tree_sitter`, `fuzzy`, `schedule`, `watch`, `walk`, `kv`, `decimal`, `otel`, `verify`, `std.hot`, `ui`).
2. **Explicit Visibility & Capabilities:** Always write `pub` on exported items/fields and `priv` on hidden helpers/fields. Scope `caps` tightly in every `package.blood` (`caps: []` for pure logic packages).
3. **Effects Over Interfaces:** Model external dependencies with `needs { ... }` / `provide { ... }` so core logic tests deterministically in microseconds (`Tasks.Deterministic`, `MemFs`, `sql.sqlite.Memory`).
4. **Formal Verification for State Machines:** Model-check durable queues, turn lifecycles, and concurrency invariants with `pkg/verify` (`Spec.explore`, `Spec.liveness`, `explore_dpor`).
5. **Audited Crypto Boundary:** Do not expose Blood's pre-alpha unaudited `pkg/tls` / `std.crypto` to untrusted internet traffic; use `pkg/quic` (OpenSSL 3.5+ / `libngtcp2`) for node tunnels and terminate public HTTPS via OpenSSL or a reverse proxy.
6. **Zero Slop / One Canonical Thing:** No compat layers, no dead code, no ad-hoc shell scripts.

## Workflow & Verification Gate
Ensure `PATH="$HOME/.blood/bin:$PATH"` and `BLOOD_CC=clang-20` (if system `clang` < 19):
- `blood load .` — bind/refresh the workspace store (`.blood/store`)
- `blood test` — inner loop (auto-syncs edits, skips unchanged tests)
- `blood check && blood lint` — finish gate across all `pkg/*` and `apps/*`
- `blood build kiko.main -o bin/kiko` — build release native binary
