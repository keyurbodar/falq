# `kiko-blood` — First-Principles Blood Architecture Blueprint

> [!IMPORTANT]
> **Mission:** Build the next-generation Falq/Kiko AI Agent OS **100% natively in Blood (`v0.0.19+`)** — following Blood's own monorepo conventions (`workspace.blood`, reusable `pkg/*` libraries with explicit `caps`, thin `apps/*` binaries, zero `unsafe`, compile-time `needs { ... }` effects, `linear struct` resource safety, and `pkg/verify` formal model checking).

---

## 1. Blood-First Engineering Principles (Not a Go Port!)

1. **Effects Over Interfaces (`needs { ... }` / `provide { ... }`):** Every subsystem declares its exact capabilities (`needs { Llm, Store, Clock, Fs }`). Zero vtable/interface overhead in production; instant deterministic microsecond tests via `provide { std.tasks.Tasks.Deterministic, std.sys.MemFs, sql.sqlite.Memory }`.
2. **Formal Verification Built In (`pkg/verify`):** Core state machines (`pkg/durable` turn lifecycle, approval pause/resume, subagent cancellation) are **exhaustively model-checked** (`Spec.explore`, `Spec.liveness`, `explore_dpor`) — proving zero deadlocks and zero orphaned states before runtime.
3. **Zero-GC Arenas & Linear Types:** Per-turn scratch memory lives in `std.mem.Arena` (1-instruction bulk free, 0 GC pauses). PTY handles, DB transactions, and QUIC streams use `linear struct` so leaks are compile errors.
4. **Reuse Blood's Batteries (`pkg/`):** Zero duplicate ecosystems — build directly on `bsqlite`, `sql`, `cache` (W-TinyLFU), `http` (`io_uring` + WS + SIMD SSE), `quic` (OpenSSL 3.5+ / `libngtcp2`), `git` (SIMD index/status/diff), `pty` + `vt` + `ansi`, `jsonrpc`, `grammar`, `md`, `mermaid`, `diff`, `syntax`, `tree_sitter`, `fuzzy`, `schedule`, `watch`, `walk`, `kv`, `decimal`, `otel`, `metrics`, `sketch`, `std.hot`, and `ui` / `ui.kit` / `ui.terminal` / `ui.web`.
5. **Least-Privilege Capabilities (`caps`) & Zero `unsafe`:** Pure logic packages declare `caps: []`. Every external capability (`.Fs`, `.Net`, `.Process`, `.Clock`, `.Scheduler`, `.Tty`) is explicitly scoped in `package.blood` and `workspace.blood`.
6. **Audited Crypto Boundary:** Never expose Blood's unaudited `pkg/tls` / `std.crypto` directly to untrusted internet traffic — use **`pkg/quic` (backed by OpenSSL 3.5+ & `libngtcp2`)** for multi-VPS tunnels and terminate public HTTPS via OpenSSL / reverse proxy.

---

## 2. Repository & Workspace Layout (Blood Monorepo Style)

```text
kiko-blood/
├── AGENTS.md                  # Blood-native rules, workflow, invariants
├── workspace.blood            # toolchain: "0.0.19", members: ["pkg/*", "apps/*"], grants
├── docs/
│   └── architecture.md        # Normative system blueprint
├── pkg/                       # Reusable, capability-scoped Blood libraries
│   ├── durable/               # Durable turn/step journal, partitioned queues, pkg/verify model
│   ├── store/                 # bsqlite WAL + declarative schema + pkg/kv vault + pkg/cache TinyLFU
│   ├── agent/                 # adk-blood: effectful LLM loop, SSE, pkg/grammar, prompt cache, compaction
│   ├── harness/               # Unified Harness trait (adk + pkg/jsonrpc ACP + Claude stream-json)
│   ├── realtime/              # pkg/http io_uring WS/SSE + epoch ring-buffer recovery + 16ms coalescer
│   ├── machines/              # Multi-VPS hub & node over pkg/quic (OpenSSL TLS 1.3, 0 open ports)
│   ├── workspace/             # pkg/git SIMD read-only SCM + checkpoints + worktrees + pkg/watch
│   ├── terminal/              # pkg/pty + pkg/vt + pkg/ansi persistent multi-VPS PTY manager
│   ├── automation/            # Composable routines on pkg/durable + pkg/schedule + webhooks
│   └── plugins/               # 3-tier plugins (std.hot --dylib, WASM, MCP/ACP) + CommandBus/HookBus
└── apps/                      # Thin executable entrypoints
    ├── kiko/                  # Full server binary (@derive(http.Api) + all pkg/*)
    ├── kiko-node/             # ~5 MB remote VPS worker daemon
    └── kiko-ui/               # Phase 2: Native GPU desktop + pkg/ui/web WASM + TUI from 1 codebase
```

---

## 3. System Architecture & Package Dependency Graph

```mermaid
flowchart TD
    UI["apps/kiko-ui (pkg/ui Native GPU + pkg/ui/web WASM + TUI)"] -->|"HTTP/WS/SSE + @derive(http.Api)"| App["apps/kiko (io_uring HTTP Server)"]
    App --> RT["pkg/realtime (WS/SSE + Epoch Recovery)"]
    App --> Dur["pkg/durable (bsqlite Step Journal + Partitioned Queues + pkg/verify)"]
    App --> Plug["pkg/plugins (std.hot dylib + WASM + CommandBus + HookBus + Lazy MCP)"]

    Dur --> Ag["pkg/agent (adk-blood: needs { Llm, Store, Tools, Clock })"]
    Dur --> Har["pkg/harness (adk | ACP pkg/jsonrpc | Claude stream-json)"]
    Dur --> Auto["pkg/automation (pkg/schedule + pkg/watch + Webhooks)"]

    Ag --> Store["pkg/store (pkg/bsqlite WAL + pkg/kv + pkg/cache TinyLFU)"]
    Ag --> WS["pkg/workspace (pkg/git SIMD + pkg/diff + Worktrees)"]
    Ag --> Mach["pkg/machines (pkg/quic OpenSSL Bidi Streams)"]
    Har --> Mach
    Auto --> Mach

    Mach -->|"QUIC v1 (0 Open Ports)"| Node["apps/kiko-node (~5 MB VPS Worker)"]
    Node --> Term["pkg/terminal (pkg/pty + pkg/vt + pkg/ansi)"]
    Node --> WS
```

---

## 4. Durable Turn & Formal Verification Lifecycle (`pkg/durable` + `pkg/agent`)

```mermaid
sequenceDiagram
    participant C as Client (ui / ui.web)
    participant S as apps/kiko (@derive(http.Api))
    participant D as pkg/durable (bsqlite Journal)
    participant H as pkg/harness (adk-blood / ACP / Claude)
    participant Q as pkg/machines (QUIC v1 -> kiko-node)

    C->>S: Send(thread_id, text, harness, machine_id, client_op_id)
    S->>D: EnqueueTurn (idempotent by client_op_id, 1 active per thread)
    par Pre-Turn Git Checkpoint
        D->>Q: git.checkpoint (local or QUIC stream)
    and Execute Durable Step (Arena-Allocated)
        D->>H: run_turn(ctx, req) needs { Llm, Store, Tools, Clock }
        loop Token & Tool Streaming
            H-->>S: Delta / ToolCall / PermissionRequest
            S-->>C: 16ms coalesced WS/SSE frame (seq + epoch)
        end
    end
    alt Approval Required
        D->>D: Journal PendingConfirmation + Pause
        C->>S: AnswerConfirmation(call_id, approved)
        S->>D: Resume Turn Deterministically
    else Clean Exit
        D->>D: Commit Step + Exact pkg/decimal Usage + Mark Idle
        S-->>C: EventTurnDone
    else Crash / Restart
        D->>D: Replay incomplete turns from bsqlite journal (bounded attempts)
    end
```

---

## 5. Streaming UI & 3-Tier Plugin Architecture (Phase 2)

```mermaid
flowchart LR
    Srv["apps/kiko (io_uring WS/SSE)"] -->|"Raw UTF-8 Deltas"| Host["Browser js/host.js + IndexedDB/OPFS  OR  Native ui.inbox"]
    Host -->|"0-copy linear memory"| Surf["pkg/ui Surface.step (State + draw + on)"]
    Surf -->|"pkg/md + pkg/syntax + pkg/mermaid + pkg/ui/terminal"| Planes["128B FrameHeader + 12-Plane Flat Buffers"]
    Planes -->|"Wakeup.Now (120fps) / Wakeup.Idle (0% CPU)"| GPU["Metal / Vulkan / D3D12 / WebGL Canvas + #access A11y Mirror"]

    P0["Tier 0: std.hot Native --dylib (~2 ns, Hot Reload)"] --> Surf
    P1["Tier 1: Sandboxed .wasm Plugins (~1-5 us)"] --> Surf
    P2["Tier 2: External MCP / ACP over pkg/jsonrpc"] --> Srv
```

---

## 6. Phased Backend-First Execution Plan

| Phase | Deliverables | Verification Gate |
| --- | --- | --- |
| **Phase 1 (Now)** | Repo init, `workspace.blood` (`0.0.19`), `AGENTS.md`, **`pkg/durable`** core turn/queue state machine + idempotency + crash-attempt cap + unit tests, `apps/kiko` skeleton. | `blood load . && blood check && blood test && blood lint` |
| **Phase 2** | **`pkg/store`** (`bsqlite` WAL + schema convergence + `pkg/cache` TinyLFU + `pkg/kv` vault) + **`pkg/workspace`** (`pkg/git` SIMD status/branches/log/diff + checkpoints + worktrees). | `blood test` + `pkg/verify` stateful model checks |
| **Phase 3** | **`pkg/agent`** (`adk-blood` effectful loop, Anthropic/OpenAI/Gemini SSE via `pkg/http/sse`, `pkg/grammar`, exact `pkg/decimal` cost, compaction) + **`pkg/harness`** (ACP `pkg/jsonrpc` + Claude `stream-json` + `classify_error`). | Deterministic `Tasks.Deterministic` + mock SSE/ACP tests |
| **Phase 4** | **`pkg/realtime`** (`io_uring` WS/SSE + recovery) + **`pkg/machines`** (`pkg/quic` OpenSSL tunnel + `apps/kiko-node`) + **`pkg/terminal`** (`pkg/pty` + `pkg/vt`) + **`pkg/automation`** + **`pkg/plugins`** (`std.hot` + Lazy MCP). | Live multi-node QUIC + PTY + HTTP API verification |
| **Phase 5** | **`apps/kiko-ui`** (`pkg/ui` + `pkg/ui/kit` + `pkg/ui/terminal` + `pkg/ui/web` WASM + OPFS/`bsqlite` offline cache) — Native GPU Desktop + Browser WASM + TUI. | 120fps headless render + browser verification |
