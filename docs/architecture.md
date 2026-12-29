# Falq Architecture

Falq is a native, single-binary AI agent OS written in **Blood** (`zero unsafe`, zero external runtime daemons) with equal-parity **Web** (`web/apps/web`) and **Native Android** (`web/apps/mobile-nitro`) clients sharing a common TypeScript runtime (`@falq/client-runtime`, `@falq/contracts`).

---

## 1. Four-Ring Architecture

Falq separates privileged kernel invariants, agent execution, sandboxed extensions/modes, and multi-platform clients into four concentric rings with strict dependency direction (outer rings depend inward; inner rings never depend outward).

```mermaid
flowchart TB
    subgraph R3["Ring 3 — Multi-Platform Clients & Edge Nodes"]
        Web["Web SPA (React + Vite+ + Ghostty)"]
        Android["Android App (mobile-nitro + FalqOS JSI)"]
        CLI["Scriptable JSON CLI (falq ... --json)"]
        Node["Remote Worker Daemon (apps/falq-node)"]
    end

    subgraph R2["Ring 2 — Extensions, Modes & 2-Tier MCP Surface"]
        Ext["Folder Extensions & Modes (extension.toml v2)"]
        DeclUI["Declarative ui: 'components' (25 primitives)"]
        Lua["Sandboxed Lua Runtime + Hooks"]
        MCP["2-Tier MCP (/mcp/orchestrator + Lazy Gateway)"]
    end

    subgraph R1["Ring 1 — Agent Runtime & Server Control Plane"]
        Server["Primary Server (apps/falq — HTTP/SSE/WS)"]
        Agent["Agent SDK & TurnRuntime (pkg/agent)"]
        Theme["WCAG 4.5:1 Theme Engine"]
        Harness["External Harness & ACP Drivers"]
    end

    subgraph R0["Ring 0 — Formally Verified Kernel & Storage"]
        Durable["Durable Execution & Cron (pkg/durable)"]
        Realtime["Epoch Stream Broker & TunnelMux (pkg/realtime)"]
        Store["SQLite WAL + FS Blob Store + Vault (pkg/store)"]
        Proto["Wire Protocol & C ABI (pkg/protocol, pkg/falq-core-cabi)"]
    end

    R3 --> R2
    R3 --> R1
    R2 --> R1
    R1 --> R0
```

| Ring | Packages / Directories | Responsibility |
| --- | --- | --- |
| **Ring 0 (Kernel)** | `pkg/durable`, `pkg/realtime`, `pkg/store`, `pkg/protocol`, `pkg/falq-core-cabi`, `pkg/title` | Step-level durable workflows (`pkg/verify` proofs), epoch-versioned pub/sub streams, SQLite WAL persistence, AES-256-GCM vault, content-addressed blob store, and native C ABI for mobile/embedders. |
| **Ring 1 (Runtime)** | `pkg/agent`, `apps/falq` | Streaming LLM providers with ordered failover and exact decimal costing, per-thread `TurnRuntime`, ACP/MCP clients, `ContextPipeline`, WCAG 4.5:1 theme engine, HTTP/SSE/WebSocket gateway, auth/GCRA middleware, and observability. |
| **Ring 2 (Extensibility)** | `extensions/`, `apps/falq/ext_*.blood`, `apps/falq/orchestrator_catalog.blood`, `pkg/agent/declarative_ui.blood`, `pkg/agent/ext_v2.blood` | Live-reloaded folder extensions & full-window modes, sandboxed Lua hooks, build-less declarative `ui: "components"` panels, and 2-tier deferred MCP catalog. |
| **Ring 3 (Clients)** | `web/apps/web`, `web/apps/mobile-nitro`, `web/packages/*`, `apps/falq/cli_json.blood`, `apps/falq-node` | Equal-parity Web and native Android UIs, scriptable `--json` CLI, and remote worker nodes. |

---

## 2. Control Plane vs. Data Plane

Falq isolates **control-plane mutations** (config reloads, extension installs/enables, theme updates, capability grants, mode switches) from **data-plane hot paths** (SSE/WS event fanout, tool authorization, turn streaming, blob/DB reads).

- **`AtomicU64` Epoch Snapshots**:
  - Every control-plane mutation increments a monotonic `u64` epoch (`ExtHostState.epoch` for extensions/themes/config, and `StreamPosition { offset, epoch }` in `pkg/realtime` for live streams).
  - Data-plane readers check the atomic epoch without blocking on control-plane rebuilds; failed extension builds never bump the epoch and leave the last known-good snapshot live.
  - Clients resume SSE (`/api/v1/threads/{id}/stream`, `/api/v1/events/stream`) and WebSocket (`/ws`) subscriptions using `X-Falq-Epoch` + `Last-Event-ID` (`(channel, epoch, offset)`). Stale epochs trigger an explicit `epoch_reset` instead of silent missed events.
- **`u64` Capability Masks**:
  - Extension and mode manifests (`extension.toml` v2 `[caps]`) declare fine-grained capabilities (`kv`, `hooks`, `commands`, `vault`, `http`, `ui_slots`, `ui_replace`, `sqlite`, `core_vault`, `core_models`, etc.).
  - Capabilities are compiled into compact `u64` bitmasks so every data-plane dispatch (Lua host calls, SQLite queries, UI slot mounts, MCP tool invocations) validates permissions in O(1) with zero heap allocation.
  - Plan mode (`interaction_mode: "plan"`) masks out mutating control-plane tools while keeping read-only introspection (`falq_app_state`) available.

```mermaid
sequenceDiagram
    participant CP as Control Plane (Mutations)
    participant Epoch as AtomicU64 Epoch + u64 Cap Mask
    participant DP as Data Plane (SSE/WS/Tools)
    participant Client as Web / Android Client

    CP->>CP: Validate manifest, build UI, check WCAG/SQL
    CP->>Epoch: Publish immutable snapshot & increment epoch (N -> N+1)
    CP->>DP: Broadcast extensions_reloaded / theme_updated (epoch=N+1)
    DP->>Client: Push event (channel, epoch=N+1, offset)
    Client->>DP: Hot-swap UI / Theme (zero page reload)
    Note over DP,Epoch: Hot-path tool/DB/slot calls check u64 cap mask in O(1)
```

---

## 3. Content-Addressed Filesystem Blob Store

Large binary payloads (attachments, screenshots, rendered HTML artifacts, media) are stored outside SQLite to keep database pages compact and WAL checkpoints fast.

- **Layout**: File-backed stores persist blobs at:
  ```text
  <db_parent>/blobs/<id[0..2]>/<id[2..4]>/<id>
  ```
  where `<id>` is the content-addressed digest, with path-traversal guards rejecting `/`, `\`, `..`, and short IDs.
- **Metadata & Reference Tracking**: SQLite stores compact blob metadata (`mime`, `size`, timestamps, ownership) while raw bytes stream directly from disk via `POST /api/v1/blobs/raw` and `GET /api/v1/blobs/{id}/raw` (up to 25 MiB per upload on worker threads).
- **On-Demand Image Resizing & Caching**: `GET /api/v1/blobs/{id}/raw?max_edge=<px>` downscales images on the fly and emits variant-specific `ETag` headers with `304 Not Modified` fast paths.
- **Strict Sandboxing**: Untrusted HTML/SVG blobs served from `/api/v1/blobs/{id}/raw` are strictly sandboxed by default so user/agent artifacts cannot execute scripts in the Falq origin.

---

## 4. Storage Architecture: Main DB, `telemetry.db`, and `modes/<id>.db`

Falq splits persistence by workload profile so high-frequency telemetry writes and extension data never contend with core conversation and workflow durability.

```mermaid
flowchart LR
    Server["apps/falq"] --> MainDB["falq.db (SQLite WAL + Reader Pool)"]
    Server --> TeleDB["telemetry.db + In-Memory Rings"]
    Server --> BlobFS["<data_dir>/blobs/aa/bb/<hash>"]
    Server --> ModeDB["<data_dir>/modes/<sanitized_id>.db"]

    MainDB --- MainNote["Threads, turns, durable steps,\nmemory, vault, schedules, ext KV"]
    TeleDB --- TeleNote["Trace spans, OTLP log/span queues,\nring buffers (LOG=1024, SPAN=512)"]
    ModeDB --- ModeNote["Isolated per-mode SQLite WAL\n+ PRAGMA incremental_vacuum(256)"]
```

- **Main Store (`pkg/store`)**: Embedded `bsqlite` in WAL mode with a concurrent reader pool (`reader_pool.blood`) for threads, timeline items, durable workflow state, 3-tier memory, AES-256-GCM vault secrets, and PR/SCM caches.
- **Dedicated Telemetry (`telemetry.db` + `observability.blood`)**: High-volume trace spans, structured JSONL logs (`LOG_RING_CAP = 1024`), span ring buffers (`SPAN_RING_CAP = 512`), stall-watchdog diagnostics, and background OTLP export queues are decoupled from core turn commits.
- **Smart Extension Storage (`pkg/agent/ext_v2.blood`, `storage = "auto"`)**:
  - `kv`: Lightweight key/value storage (`<= 256 B` key, `<= 64 KiB` value) for simple plugins.
  - `shared`: Shared SQLite tables strictly validated to use the `ext_<sanitized_id>_` prefix.
  - `isolated`: Automatically selected when `kind = "app"` and `caps.sqlite = true` — opens a dedicated database at `<data_dir>/modes/<sanitized_id>.db` in WAL mode with `PRAGMA incremental_vacuum(256)` and single-statement SQL validation (blocking `ATTACH`, `DETACH`, and `LOAD_EXTENSION`).

---

## 5. T3-Grade 2-Tier MCP & Scriptable `--json` CLI

### Two-Tier Deferred MCP Catalog
To prevent tool-definition bloat in model prompts while keeping full OS power reachable, `/mcp/orchestrator` (`apps/falq/orchestrator_catalog.blood`) and the external MCP gateway (`pkg/agent/mcp_gateway.blood`) use a 2-tier architecture:

1. **Tier 1 — Lean Eager Core**: Always exposed in the model's initial tool list:
   - Orchestration: `delegate_task`, `task_status`, `orchestrator_capabilities`, `schedule_task`
   - Discovery & Dispatch: `falq_tool_search`, `falq_tool_call` (plus `mcp_tool_search` / `mcp_tool_call` when external MCP servers exceed the lazy threshold of 10 tools)
   - Live Neovim-Style App Control Plane: `falq_set_theme`, `falq_settings_patch`, `falq_open_mode`, `falq_app_state`
   - Mobile Bridge: `phone_*` tools when an Android client is connected
2. **Tier 2 — Deferred Capability Packs**: Loaded on demand via `falq_tool_search` and invoked via `falq_tool_call` (or direct name):
   - Threads, queues, and projects
   - Git worktrees and 1-click checkpoints
   - GitHub PRs & CI (`pull_request_create`, `link_pull_request`, `link_issue`, `pr_review_guide`, `ci_logs`)
   - Review annotations, headless preview browser, `html_preview` / `html_render`, docs/memory, and `request_secret`

### Scriptable JSON CLI (`apps/falq/cli_json.blood`)
Every operational surface is also exposed as a deterministic, scriptable CLI using `--json` (talking to `FALQ_URL`, default `http://127.0.0.1:4243`, with optional `FALQ_ACCESS_KEY`):
- `falq worktree|thread|review|plugin|theme|schedule|search|hibernation|computer ... --json`
- **100% Offline Local Validators**: `falq plugin check` (validates manifests, `ui: "components"` trees, and SQL/theme constraints) and `falq theme derive --surface <hex> --accent <hex> --json` (runs the WCAG 4.5:1 engine locally without a running daemon).

---

## 6. Cross-Platform `ui: "components"`, `chrome = "full"` Modes & WCAG 4.5:1 Themes

### Declarative `ui: "components"` (`pkg/agent/declarative_ui.blood`)
Extensions and agents can emit a single build-less JSON UI document that renders natively on both **Web (React)** and **Android (NitroUI `DeclarativePanelView.tsx`)** with zero bundler step:
- **25 Built-In Primitives**:
  - Layout: `stack`, `grid`, `split`, `card`, `tabs`, `divider`, `spacer`
  - Display: `text`, `stat`, `badge`, `progress`, `list`, `table`, `kv`, `code`, `markdown`, `diff`, `chart`, `empty`
  - Interactive: `button`, `actions`, `input`, `select`, `toggle`, `form`
- **Static Guardrails (`panel.check`)**: Enforces bounded trees (`<= 512` nodes, `<= 16` nesting depth), valid primitive kinds, and semantic `$token` styling before render.

### Full-Window Modes (`chrome = "full"`)
Extensions with `kind = "app"` and `chrome = "full"` take over the entire application viewport at `/?mode=<id>&chrome=full` (rendered via `ModeHost` on both Web and Android), pairing with isolated `<data_dir>/modes/<id>.db` storage and optional PWA/Android Home Screen pinned shortcuts.

### Pure-Blood WCAG 4.5:1 Theme Engine (`pkg/agent/theme_engine.blood`)
From just two seed tokens (`surface` + `accent`), Falq deterministically derives complete **Web CSS variables**, **Android NitroUI tokens**, and **ANSI terminal palettes**, shifting foreground/muted/accent/status colors toward light or dark ink until every text/surface pair achieves `>= 4.5:1` WCAG AA contrast (`aa_passed: true`). Live theme changes broadcast over `app:events` (`theme_updated`) and apply instantaneously across connected Web and Android clients.

---

## 7. Web + Native Android Equal Parity (`mobile-nitro` + Async `FalqOS` JSI)

Web (`web/apps/web`) and Native Android (`web/apps/mobile-nitro`) share the same contracts, state runtime, RPC bridge semantics, declarative UI renderer, theme tokens, and mode host.

```mermaid
flowchart TB
    subgraph Shared["Shared TypeScript Layer (web/packages/)"]
        Contracts["@falq/contracts"]
        SharedPkg["@falq/shared"]
        Runtime["@falq/client-runtime"]
    end

    subgraph WebApp["Web Client (web/apps/web)"]
        WebUI["React 19 + Vite+ SPA"]
        Ghostty["@falq/terminal-ghostty"]
    end

    subgraph AndroidApp["Native Android (web/apps/mobile-nitro)"]
        NitroUI["NitroUI React Native Surface\n(DeclarativePanelView, ModeHost,\nMobileDiffReview, MobileCatalogAndTheme)"]
        Bridge["phoneRpcBridge + routeRacing + deviceSync"]
        JSI["Async FalqOS Kotlin HybridObject (JSI)"]
    end

    Shared --> WebApp
    Shared --> AndroidApp
    JSI --> AndroidOS["Android OS APIs:\nAccessibility Tree, Overlay Capsule,\nPinned Mode Shortcuts, Quick Settings Tile,\nDigital Assistant, Biometrics, Local Mode SQLite WAL"]
```

### Async `FalqOS` JSI (`web/apps/mobile-nitro/Modules/FalqOS/`)
`FalqOS` is a Kotlin Nitro `HybridObject` exposing native Android OS capabilities directly over JSI without blocking the JS render thread (long-running I/O and OS queries return `Promise<T>`):
- **Mode & Surface Integration**: Home screen pinned mode shortcuts (`pinModeShortcut`), floating edge-docked overlay capsule (`showOverlay`, `setOverlayExpanded`), Quick Settings tile (`requestAddQuickSettingsTile`), and Default Digital Assistant context (`getLastAssistContextJson`).
- **Accessibility & Computer-Use**: Async UI hierarchy inspection (`getAccessibilityTreeJson`), screen capture (`captureScreen`), and node actions (`tapNode`, `inputText`, `scroll`, `globalAction`).
- **Permission-Guarded OS Sensors & Security**: Runtime-checked async readers for notifications, SMS, call logs, calendar events, location, recent photos, Health Connect, clipboard, and biometric prompts (`authenticateBiometric`).
- **On-Device Isolated Mode SQLite**: Async WAL-backed `queryModeDb` / `execModeDb` / `closeModeDb` mirroring the server's `modes/<id>.db` model for offline-first Android modes.

---

## 8. Web Monorepo Package Map (`web/packages/`)

All 11 packages under `web/packages/` are active workspace members:

| Package | Workspace Name | Purpose |
| --- | --- | --- |
| `client-runtime` | `@falq/client-runtime` | Core client state, RPC/WS/SSE transport, plugin/slot runtime, usage limits, and parity hooks shared by Web and Android. |
| `component-fixtures` | `@falq/component-fixtures` | Component fixture catalog, CLI (`falq-fixtures`), and MCP server (`falq-fixtures-mcp`) for visual/declarative testing. |
| `contracts` | `@falq/contracts` | Authoritative Effect schemas and wire contracts for threads, PRs, issues, orchestration, settings, and source control. |
| `issue-tracker-linear` | `@falq/issue-tracker-linear` | Linear issue URL parsing and tracker integration. |
| `mobile-preview-shim` | `@falq/mobile-preview-shim` | Lightweight NitroUI primitive shim for headless fixture rendering and mobile-safety audits. |
| `sdk` | `@falq/sdk` | Authoring SDK and TypeScript definitions (`@falq/sdk`) used by extensions and `ExtBuilder.check_extension_ui`. |
| `secret-provider-definitions` | `@falq/secret-provider-definitions` | Built-in secret provider registry consumed by `@falq/client-runtime`. |
| `shared` | `@falq/shared` | Cross-cutting utilities (git patch paths, diff cut lines, terminal labels, source-control helpers). |
| `source-control-core` | `@falq/source-control-core` | Source-control provider abstractions, rate-limit handling, and thread PR link helpers. |
| `source-control-definitions` | `@falq/source-control-definitions` | Built-in source-control provider definitions and URL canonicalizers. |
| `terminal-ghostty` | `@falq/terminal-ghostty` | Ghostty WASM/VT terminal surface, runtime loader, and clickable terminal link extraction for Web. |
