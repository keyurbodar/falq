# Falq Zero-Blind-Spot 4-Layer Parity Audit Report

> Generated from **13 parallel adversarial auditors** (10 Gemini Helium Medium domain auditors `H1`–`H10` + 3 Gemini Neon Medium cross-cutting hunters `N1`–`N3`) and mechanically verified against live code by `scripts/audit_parity.mjs` and `scripts/audit_tool_surface.mjs`.
>
> **Benchmarks:** T3 Code · Orca · Pi Roam *(plugins & headless UI tokens only)* · Multica · Blood `0.0.25`
> **Hard Rules:** Zero self-reporting. Every `FULL` row requires ≥1 passing mechanical probe and valid `file:line` citations. `0` citation/inflation violations.

## 1. Executive Scorecard

| Metric | Value |
| --- | ---: |
| Atomic Capabilities Audited (`docs/parity/matrix.json`) | **180** |
| `FULL` (Proven across all applicable layers + mechanical probe) | **32** (17%) |
| `PARTIAL` (Implemented in part, missing parameters/wiring/tests) | **97** (53%) |
| `DEAD` (Exists in code, broken wire contract or 0 production callers) | **23** (12%) |
| `MISSING` (Not implemented) | **28** (15%) |
| Open Gaps by Priority | **P0: 33** · **P1: 94** · **P2: 21** |
| Structural Codebase Invariants Passing | **0 / 11** |
| Mechanical Matrix Probes (`audit_parity.mjs`) | **173 passed**, 2 failed (on non-FULL rows), **0 violations** |
| Blood Tool Surface (`audit_tool_surface.mjs`) | **105 tools** |
| HTTP Route Coverage (`bin/falq openapi` vs Blood source) | **260 / 458** (**198 undocumented**) |
| Live App WS Events Emitted (`APP_EVENTS_TOPIC`) | **40 events** (unhandled: `client-runtime`=0, `mobile-nitro`=19) |

### Status Breakdown by Benchmark

| Benchmark | FULL | PARTIAL | DEAD | MISSING | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| T3 Code | 12 | 17 | 4 | 5 | 38 |
| Orca + T3 Code | 1 | 4 | 0 | 1 | 6 |
| T3 Code + Orca + Multica | 1 | 10 | 1 | 0 | 12 |
| Multica | 0 | 2 | 0 | 4 | 6 |
| Orca | 0 | 1 | 1 | 0 | 2 |
| T3 Code + Orca | 8 | 19 | 3 | 5 | 35 |
| Pi Roam | 1 | 5 | 0 | 2 | 8 |
| Pi Roam + T3 Code | 7 | 20 | 0 | 7 | 34 |
| T3 Code + Pi Roam | 2 | 16 | 12 | 4 | 34 |
| Blood 0.0.25 | 0 | 3 | 2 | 0 | 5 |

### Structural Codebase Invariants (`node scripts/audit_parity.mjs`)

| Invariant | Severity | Result | Live Finding |
| --- | :---: | :---: | --- |
| `sql_schema_collisions` | `P0` | **FAIL** | 1 collision(s): durable_v2_tasks (pkg/store/group_commit.blood vs pkg/store/sql_durable.blood) |
| `quic_shared_hub` | `P0` | **FAIL** | apps/falq/main.blood:97 allocates isolated qreg/qterms/qhub for serve_quic_tunnels |
| `mobile_zero_clerk_t3cloud` | `P0` | **FAIL** | 8 file(s): web/apps/mobile-nitro/src/cloud/config.ts, web/apps/mobile-nitro/src/connection/platform.ts, web/apps/mobile-nitro/src/features/notifications/liveActivityPreferences.ts, web/apps/mobile-nitro/src/features/notifications/pushRegistration.ts, web/apps/mobile-nitro/src/features/settings/T3ConnectProfilePage.tsx, web/apps/mobile-nitro/src/features/settings/licenses.ts |
| `mobile_local_mirror_abs_path` | `P0` | **FAIL** | bare relative 'falq_local_mirror.db' used without Android filesDir |
| `web_declarative_panel_schema` | `P0` | **FAIL** | panelTabs.tsx:39 checks value.root/value.nodes while DeclarativePanelRenderer expects body/children |
| `openapi_route_coverage` | `P1` | **FAIL** | 260/458 routes in OpenAPI (198 undocumented) |
| `blood_double_json_encode` | `P1` | **FAIL** | 3 wire_rev(std.json.encode(...)) site(s) |
| `blood_unseeded_map_new` | `P1` | **FAIL** | Map.new=168 vs SecureMap=52 |
| `blood_manual_store_decoders` | `P1` | **FAIL** | 28 manual fn decode_* helpers in pkg/store/ (target: @derive(sql.Row)) |
| `blood_apps_falq_monolith_loc` | `P1` | **FAIL** | 106 non-test files, 76246 LOC (Wave E target: <= 5,000 LOC) |
| `client_runtime_unsupported_throws` | `P1` | **FAIL** | 9 unsupported-method stub/error site(s) in client-runtime/src/falq |

### Mechanical Scripts & Verification Commands

- **Machine-readable matrix:** `docs/parity/matrix.json` (180 atomic rows with `layers` citations and executable `probes`).
- **Parity & invariant gate:** `node scripts/audit_parity.mjs` (use `--strict` to fail if any P0 row or P0 invariant fails; `--json` for CI).
- **Live surface scanner:** `node scripts/audit_tool_surface.mjs` (scans Blood tools, declared routes vs `/openapi.json`, emitted `APP_EVENTS_TOPIC` events vs Web/Mobile listeners, and `FalqUnsupportedError` sites).

## 2. Ranked P0 Kill List (Fix Immediately — Broken Contracts, Security, Data Loss & Core Missing Primitives)

Total **P0** open items: **33** (plus **5 P0 structural invariants** above).

| # | ID | Auditor | Status | Capability | Exact Evidence & What Is Broken / Missing |
| ---: | --- | :---: | :---: | --- | --- |
| 1 | `h1-t3-thread-read-read-thread` | `H1` | **PARTIAL** | `t3_thread_read` / `read_thread` | backend: `apps/falq/orchestrator_core.blood:1621-1672` (`run_read_thread`) — queries `session_events` only (`author`, `text`, `created_at`). No `seq`/position, no `itemId`, no live tool calls, no `side_chats`. ; api: `p… (`apps/falq/orchestrator_core.blood:1621`) |
| 2 | `h2-peerlinks-pairing-codes` | `H2` | **PARTIAL** | `peerLinks.*` & pairing codes | backend: `peer_links_devices_api.blood:1906-1914` implements `/api/v1/peer-links`, `/link`, `/unlink`, `/pair-client`, `/pair-link`, `/history`, `/items/{id}`. `pair-link` (`peer_links_devices_api.blood:625-669`) **requ… |
| 3 | `h3-2-manage-task-parity-list-status-log-tail-send-i` | `H3` | **MISSING** | 2. `manage_task` parity (`list`, `status` + log tail, `send_input`, `kill`) | backend: **MISSING.** No `manage_task` / `bash_read` / `bash_kill` / `bash_write` implementation. `ProcessRegistry` only exposes kill-on-turn-cancel (`pkg/agent/process_registry.blood:219-231`). `bash_write` is a dangli… (`pkg/agent/process_registry.blood:219, pkg/agent/agent.blood:270, pkg/agent/tool_specs.blood:217`) |
| 4 | `h3-3-in-turn-reactive-timers-schedule-tool-duration` | `H3` | **MISSING** | 3. In-turn reactive timers (`schedule` tool) (`DurationSeconds`, `TimerCondition`: `"never"\|"any"\|<senderId>`, `CronExpression`, `MaxIterations`, `ExactTiming`, `IsDaemon`) | backend: **MISSING.** Zero backend timer engine, zero `TimerCondition` cancellation logic. (`durationSeconds` only exists for `readAloud` TTS and Android `FalqContextSensors`.) ; api: **MISSING.** Not in `pkg/agent/tool… (`pkg/agent/tool_specs.blood, apps/falq/orchestrator_catalog.blood`) |
| 5 | `h3-4a-standing-scheduled-tasks-core-engine-http-cro` | `H3` | **PARTIAL** | 4a. Standing scheduled tasks — Core engine & HTTP (cron, `interval`/`every:`, `fixed_time`+`weekdays`, `once:`, `missed_policy`, `session_mode`, `guard_command`/`watch_cmd`, circuit breaker `max_failures`/`consecutive_failures`/`breaker_open`, `notify_policy`) | backend: **PARTIAL.** Full engine wired into `serve.blood:89,163-194` & `turn_exec.blood:1240-1245`: `compute_next_routine_run_ms`, `is_ext_routine_due`, `disable_once_routine_before_dispatch`, `evaluate_routine_guard`,… (`apps/falq/routine_engine.blood:180, pkg/store/store_rows.blood:226, pkg/agent/routine_runner.blood:47, pkg/store/routines_stateful.blood:12`) |
| 6 | `h4-step-memoization-deterministic-replay-wf-runs-wf` | `H4` | **PARTIAL** | Step Memoization & Deterministic Replay (`wf_runs`/`wf_steps`/`wf_clocks`/`wf_pools`/`wf_compensations`) | backend: Schema + CRUD complete (`pkg/store/workflow_store.blood:269-490`). Pure SM memoizes & returns `.Replay` (`pkg/durable/workflow_engine.blood:411-455`). Executor skips `status == "completed"` steps (`apps/falq/wo… (`pkg/store/workflow_store.blood:269, pkg/durable/workflow_engine.blood:411, apps/falq/workflow_executor.blood:1132, apps/falq/serve.blood:914`) |
| 7 | `h4-awakeables-durable-promises-signals-clock-sweeps` | `H4` | **PARTIAL** | Awakeables / Durable Promises, Signals & Clock Sweeps (`wf_deferreds`, `PhasedTask`, `Ask`, `wf_clocks`) | backend: Pure SM supports early-signal buffering (`WorkflowMachine.resolve_deferred` inserts missing row, `pkg/durable/workflow_engine.blood:590-614`) and `PhasedTask.wait_signal`/`deliver_signal` (`pkg/durable/durable_… (`pkg/durable/workflow_engine.blood:590, pkg/durable/durable_v2.blood:124, pkg/store/workflow_store.blood:535, apps/falq/serve.blood:135`) |
| 8 | `h4-snapshot-compaction-hibernation-hang-watchdog-pr` | `H4` | **PARTIAL** | Snapshot Compaction, Hibernation, Hang Watchdog & Process/Worktree Leak Protection | backend: **Process hygiene: FULL** — `ChildJournal` records pid + `/proc` `start_ticks` + `boot_id` on disk (`apps/falq/child_processes.blood:18-62`), `reap_stale()` runs on boot before spawning (`serve.blood:914`), `en… (`apps/falq/child_processes.blood:18, pkg/store/store_maintenance.blood:64`) |
| 9 | `h5-multica-dirty-tree-replay-into-isolated-worktree` | `H5` | **MISSING** | Multica: dirty-tree replay into isolated worktree | backend: No dirty-tree replay (uncommitted + untracked copied without stash/touching source tree) found ; api: None ; ui: None ; tests: None |
| 10 | `h5-multica-fail-closed-isolation-no-silent-in-place` | `H5` | **PARTIAL** | Multica: fail-closed isolation (no silent `in_place` fallback) | backend: `worktree_manager.blood` fails closed on invalid/locked/dirty; no explicit `in_place` fallback found in `worktrees.blood` ; api: N/A ; ui: N/A ; tests: `pkg/agent/worktree_manager_tests.blood` (`pkg/agent/worktree_manager_tests.blood`) |
| 11 | `h5-pr-http-api-list-summary-detail-preview-checks-a` | `H5` | **PARTIAL** | PR HTTP API (`list`, `summary`, `detail`, `preview`, `checks`, `activity`, `diff`, `update`, `comment`, `submit-review`, `reply`, `resolve`, `reaction`, `request-reviewers`, `set-labels`, `set-files-viewed`, `action`, `stack`, `guide`, `artifacts`, `list-stats`, `filter-options`, `report-state`) | backend: `apps/falq/github_pr.blood`, `github_ops.blood:27-30,550-655`, `github_write.blood`, `github_issues.blood:52-55` ; api: `POST /api/v1/pull-requests/{op}`, `POST /api/pull-requests/diff`, `POST /api/v1/threads/{… (`apps/falq/github_pr.blood`) |
| 12 | `h5-github-issues-link-issue-list-candidates-summari` | `H5` | **PARTIAL** | GitHub Issues (`link_issue`, list, candidates, summaries, comments, state patch, linked threads) | backend: `apps/falq/github_issues.blood:41-81,757-760` + `thread_ext_api.blood:631-703` use indexed SQLite `thread_issue_links`. **SPLIT-BRAIN BUG:** MCP `run_deferred_link_issue` (`orchestrator_catalog.blood:1490-1515`… (`apps/falq/github_issues.blood:41`) |
| 13 | `h5-review-annotations-attribution` | `H5` | **PARTIAL** | Review Annotations & Attribution | backend: `apps/falq/review_annotations.blood:1-1239`: SQLite `review_annotations` + `review_line_attributions`, git-diff hunk reanchoring (`:973-1043`), `send-batch` dispatches via `submit_turn` only when `dispatch \|\|… (`apps/falq/review_annotations.blood:1`) |
| 14 | `h6-preview-screenshot-png-capture` | `H6` | **PARTIAL** | `preview_screenshot` (PNG capture) | backend: `orchestrator_catalog.blood:1789-1823` spawns one-shot `chromium --headless=new --window-size=W,H --screenshot=PATH <url>` (no session reuse, writes arbitrary abs `output_path`) ; api: Deferred MCP tool `orches… |
| 15 | `h6-preview-click-preview-type-preview-console-previ` | `H6` | **MISSING** | `preview_click`, `preview_type`, `preview_console`, `preview_network`, `preview_eval` | backend: **NOT IMPLEMENTED** (no CDP/Playwright driver anywhere in `apps/` or `pkg/`) ; api: **MISSING** from `orchestrator_catalog.blood` and HTTP routes ; ui: Only presentation strings in `web/packages/shared/src/t3Mc… (`web/packages/shared/src/t3McpToolPresentation.ts:300`) |
| 16 | `h6-html-preview-snippet-or-local-file-path-html-ren` | `H6` | **PARTIAL** | `html_preview` (snippet or local file path → `html_render`) | backend: `orchestrator_catalog.blood:1594-1627` reads arbitrary absolute `path` via `std.sys.Fs.read_text(path)` (**no project-root or size check!**) and delegates to `run_html_render` ; api: Deferred MCP tool `orchestr… |
| 17 | `h6-device-control-http-android-adb` | `H6` | **PARTIAL** | Device Control HTTP — Android (`adb`) | backend: `apps/falq/peer_links_devices_api.blood:1426-1895`: pure `adb` with strict input validation (`w4_is_valid_device_id`, `w4_is_valid_package_name`, `w4_is_valid_keycode`, `w4_sanitize_adb_text`), binary-safe scre… (`apps/falq/peer_links_devices_api.blood:1426`) |
| 18 | `h6-desktop-computer-use-cli-computer-blood` | `H6` | **PARTIAL** | Desktop Computer Use (`cli_computer.blood`) | backend: `apps/falq/cli_computer.blood:1-698`: CLI-only (`falq computer ...`). Blocks dangerous system shortcuts (`:85-156`). **Shallow impl:** `cc_snapshot_app_lines` (`:462-477`) runs `wmctrl -lp` (window list only, N… (`apps/falq/cli_computer.blood:1`) |
| 19 | `h7-request-secret-ask-secret-vault-delivery-multi-f` | `H7` | **PARTIAL** | `request_secret` / `ask_secret` (`vault` delivery, multi-field `fields`, `url`, `placeholder`, `description`) | backend: `apps/falq/card_tools.blood:141-179`; `apps/falq/turn_exec.blood:911-971` ; api: `pkg/agent/tool_specs.blood:300,429`; **SCHEMA DRIFT** in `apps/falq/orchestrator_catalog.blood:523` (enum `["env","file","value"… (`apps/falq/card_tools.blood:141, apps/falq/turn_exec.blood:911`) |
| 20 | `h7-request-secret-env-file-delivery-modes` | `H7` | **DEAD** | `request_secret` `env` & `file` delivery modes | backend: Validated & persisted in card payload (`card_tools.blood:146-158`), **NEVER acted on**: `answer_secret_thread` (`turn_exec.blood:936-971`) ALWAYS seals to AES-256-GCM vault ; api: `tool_specs.blood:300,429` adv… |
| 21 | `h7-secret-source-check-ui-secretsourcecheck` | `H7` | **PARTIAL** | Secret source check UI (`secretSourceCheck`) | backend: `apps/falq/projections_api.blood:115-122` (`handle_secrets_check`) **ignores `provider` & `reference` query params** (doesn't even accept `req: http.Request`!) — only probes `op --version` & `op whoami` and ret… (`apps/falq/projections_api.blood:115`) |
| 22 | `h7-context-compaction-compaction-override` | `H7` | **PARTIAL** | Context compaction & compaction override | backend: `compaction_started`/`compaction_completed` (`api.blood:840,845`); override calls `fx.turns.cancel_thread(thread_id)` & publishes `compaction_completed` with `overridden: true, status: "interrupted"` (`limit_re… |
| 23 | `h8-unified-defineplugin-api-tables-queries-actions-` | `H8` | **PARTIAL** | Unified `definePlugin` API (`tables`, `queries`, `actions`, `tools`, `workflows`, `preferences`, `commands`, `themes`, `slots` in one canonical API) | backend: `pkg/ext/plugin_schema.blood:8-44` declares `tables` (`name`, `sort_col`, `columns` — no types/indexes), `preferences`, `actions`, `docs_paths`. No `queries`, `commands`, `themes`, `slots`. `apps/falq/live_ext_… (`pkg/ext/plugin_schema.blood:8, apps/falq/live_ext_api.blood:791, apps/falq/live_ext_api.blood:924`) |
| 24 | `h9-declarativepanelrenderer-ui-components-25-types-` | `H9` | **PARTIAL** | `DeclarativePanelRenderer` (`ui: "components"`, 25 types, `$token`, form/action dispatch) | All 25 component types (`stack`, `grid`, `split`, `card`, `tabs`, `divider`, `spacer`, `text`, `stat`, `badge`, `progress`, `list`, `table`, `kv`, `code`, `markdown`, `diff`, `chart`, `empty`, `button`, `actions`, `inpu… (`apps/falq/ext_api.blood:2287, apps/falq/sync_api.blood:356`) |
| 25 | `h9-context-compaction-row-compaction-started-compac` | `H9` | **PARTIAL** | Context compaction row (`compaction_started`/`compaction_completed` + Override button) | Displays compacted token counts (`before -> after`) and failure state, plus "Skip compaction and send" on queued runs. No dedicated inline **Override** button on `ContextCompactionTimelineRow` itself. |
| 26 | `h10-falq-mirror-apply-commit-jni-6-7` | `H10` | **PARTIAL** | `falq_mirror_apply_commit` (JNI 6/7) | Called at runtime on `live_splice`, **BUT** passes relative `DEFAULT_LOCAL_MIRROR_DB = "falq_local_mirror.db"` instead of Android `filesDir`. |
| 27 | `h10-falq-mirror-list-rows-jni-7-7` | `H10` | **PARTIAL** | `falq_mirror_list_rows` (JNI 7/7) | Called at runtime on WS open, **BUT** passes relative `"falq_local_mirror.db"` instead of Android `filesDir`. |
| 28 | `h10-blood-thread-enter-blood-thread-leave-c-abi-runt` | `H10` | **MISSING** | `blood_thread_enter` / `blood_thread_leave` (C-ABI runtime) | Never called on foreign JNI threads; trap codes (`blood_last_trap_code`, `blood_last_trap_msg`, `blood_cdylib_last_trap`) never inspected on `-1/-2` failures. |
| 29 | `h10-zero-clerk-t3-cloud-electron-leftovers` | `H10` | **DEAD** | Zero Clerk / T3-Cloud / Electron leftovers | **Live Clerk publishable key** (`pk_live_Y2xlcmsudDMuY29kZXMk`) and `RELAY_URL = "https://relay.t3.codes"` remain actively imported by `runtime.ts`, `relay.ts`, `AccessSettings.tsx`, `liveActivityPreferences.ts`, `index… |
| 30 | `n1-orca-parity-json-field-drift` | `N1` | **DEAD** | Wave A-D Orca Parity JSON Wire Contracts (13 field mismatches in orcaParity.ts & MobileWorkspaceExtras.tsx) | 13 live field-name mismatches: review.attribution.get returns ranges:[], create/reanchor/sendBatch use wrong keys, worktrees.cleanup has 0% field overlap, plugins.catalogs.add/install and extensions.panel.check always 4… (`apps/falq/review_annotations.blood:35, apps/falq/worktree_ops_api.blood:22, apps/falq/plugin_catalog_api.blood:45, apps/falq/reliability_api.blood:38`) |
| 31 | `n2-compaction-override-real-cancel` | `N2` | **PARTIAL** | Compaction Override Real Cancellation & Limit-Recovery Reload Hydration | maybe_compact_thread runs synchronously outside fx.turns so /compaction/override cancel_thread is a no-op; thread_snapshot.blood omits limit_recovery and client.getLimitRecovery has 0 callers. (`apps/falq/api.blood:833, apps/falq/limit_recovery.blood:578, apps/falq/thread_snapshot.blood:1`) |
| 32 | `n3-durable-v2-tasks-schema-collision` | `N3` | **DEAD** | Single Canonical SQLite Schema for durable_v2_tasks (Schema Collision Bug) | sql_durable.blood creates durable_v2_tasks(task_json) while group_commit.blood creates durable_v2_tasks(phase_index, payload_json) on the same DB — silent no-such-column failure depending on init order. (`pkg/store/sql_durable.blood:30, pkg/store/group_commit.blood:161`) |
| 33 | `n3-quic-tunnel-hub-disconnected` | `N3` | **DEAD** | Shared TunnelRegistry / TerminalHub / EventHub Between HTTP/WS and QUIC Server | apps/falq/main.blood:91-118 allocates isolated qreg, qterms, qhub for serve_quic_tunnels instead of sharing serve_falq's live registries — QUIC falq-node workers are invisible to HTTP/WS/agent runtime. (`apps/falq/main.blood:91, apps/falq/serve.blood:1`) |

## 3. Full 4-Layer Parity Matrix by Domain (All 180 Atomic Capabilities)

### H1 — Threads, Side Chats, `thread_read`, Fork/Branch, Scratch & Organization

Summary: **16** items — `FULL=5`, `PARTIAL=9`, `DEAD=2`, `MISSING=0`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P0` | `t3_thread_read` / `read_thread` | T3 Code | apps/falq/orchestrator_core.blood:1621 | pkg/agent/tool_specs.blood:232 | — | apps/falq/orchestrator_core_tests.blood:424 | backend: `apps/falq/orchestrator_core.blood:1621-1672` (`run_read_thread`) — queries `session_events` only (`author`, `text`, `created_at`). No `seq`/position,… |
| **FULL** | `P2` | `list_threads` | T3 Code | apps/falq/orchestrator_core.blood:1575 | pkg/agent/tool_specs.blood:227, apps/falq/api.blood:37 | web/packages/client-runtime/src/falq/client.ts | apps/falq/api_orch_tests.blood:328 | — |
| **PARTIAL** | `P1` | `thread_search` (FTS5) | T3 Code | apps/falq/orchestrator_catalog.blood:1005 | — | — | — | backend: `apps/falq/orchestrator_catalog.blood:1005-1012` (`run_deferred_thread_search`), `store.search_threads_rich`. ; api: Deferred MCP `thread_search` (`or… |
| **FULL** | `P2` | `thread_launch` / create | T3 Code | apps/falq/orchestrator_catalog.blood:939 | — | — | apps/falq/orchestrator_catalog_tests.blood:56 | — |
| **PARTIAL** | `P1` | `send_to_thread` / HTTP `/send` | T3 Code | apps/falq/orchestrator_core.blood:1674, apps/falq/types.blo… | pkg/agent/tool_specs.blood:242 | — | — | backend: `apps/falq/orchestrator_core.blood:1674-1723` (`run_send_to_thread`, `steer_other_thread`). HTTP `SendRequest` (`apps/falq/types.blood:81-96`). ; api:… |
| **PARTIAL** | `P1` | `thread_interrupt` | T3 Code | apps/falq/orchestrator_core.blood:1725 | pkg/agent/tool_specs.blood:247 | — | — | backend: `apps/falq/orchestrator_core.blood:1725-1738` (`run_thread_interrupt`). ; api: MCP `thread_interrupt` (`pkg/agent/tool_specs.blood:247-250`): `thread_… |
| **PARTIAL** | `P1` | `thread_fork` / branch from turn | T3 Code | apps/falq/orchestrator_catalog.blood:980, apps/falq/api.blo… | — | — | — | backend: `apps/falq/orchestrator_catalog.blood:980-1003` (`run_deferred_thread_fork`), `apps/falq/api.blood:586-625` (`fork_thread` with `last_event_of_turn`).… |
| **PARTIAL** | `P1` | Side Chat `/btw` (ephemeral Q&A) | T3 Code | apps/falq/side_chat.blood:1, pkg/agent/btw_engine.blood | — | — | — | backend: `apps/falq/side_chat.blood:1-398` (`ask_side_question`, `list_side_topics`, `delete_side_topic`, `btw_delta`/`btw_done` SSE). `pkg/agent/btw_engine.bl… |
| **PARTIAL** | `P1` | Side Chat "Add to chat" (`inject_text` projection) | T3 Code | pkg/agent/btw_engine.blood:189 | — | — | pkg/agent/btw_engine_tests.blood:231 | backend: `pkg/agent/btw_engine.blood:189-202,323-324` parses `<inject>...</inject>` when `allow_inject: true`; returned in `BtwDoneEvent.inject_text`. ; api: `… |
| **DEAD** | `P1` | Promote side chat to standalone thread | T3 Code | apps/falq/side_chat.blood:401 | apps/falq/ext_api.blood:2305 | — | — | backend: `apps/falq/side_chat.blood:401-493` (`promote_side_chat_to_thread`). **Semantic mismatch**: promotes a **`/btw` topic** (`list_btw_topics` / `list_btw… |
| **PARTIAL** | `P1` | Reading side chats from another thread | T3 Code | apps/falq/api_web.blood:2435 | — | — | — | backend: `apps/falq/api_web.blood:2435-2440` (`list_side_chats` for forked `is_side_chat` threads). `run_read_thread` does **not** return side chats or `/btw` … |
| **FULL** | `P2` | Archive / unarchive, Pin, Settle, Snooze / unsnooze, Tags | T3 Code | pkg/store/store_rows.blood:63, apps/falq/api_web.blood:111 | — | — | pkg/store/store_tests.blood:1451 | — |
| **FULL** | `P2` | Rename & Auto-title | T3 Code | pkg/title/falq_title.blood:380, apps/falq/turn_exec.blood:1… | — | — | pkg/title/falq_title_tests.blood | — |
| **PARTIAL** | `P1` | Unread / `last_read_seq` sync across devices | T3 Code | pkg/store/store.blood:63, apps/falq/sync_api.blood:67 | — | — | — | backend: `pkg/store/store.blood:63` (`last_read_seq`), `apps/falq/sync_api.blood:67-98` (`mark_thread_read`). ; api: HTTP `POST /api/v1/threads/{id}/read` (`ex… |
| **FULL** | `P2` | Scratch / no-project threads | T3 Code | apps/falq/project_ops.blood:236 | — | — | — | — |
| **DEAD** | `P1` | Deleted-folder recovery UX | T3 Code | apps/falq/api_web.blood:981 | apps/falq/ext_api.blood:2303 | — | — | backend: `apps/falq/api_web.blood:981-1193` (`MissingDirectoryErrorBody`, `directory_status_for`, `recover_directory_for`: `recreate`, `rebind`, `move_to_scrat… |

### H2 — Delegation, Subagents, Cohorts, Cross-Machine Handoff & Peer Links

Summary: **15** items — `FULL=7`, `PARTIAL=5`, `DEAD=1`, `MISSING=2`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **FULL** | `P2` | `delegate_task` — core args (`task`/`prompt`, `title`, `isolation`: `shared`\|`worktree`, `mode`: `async`\|`wait`, `timeout_ms`, `resume_task_id`, `cohort_id`, `completion_wake`: `settled_only`\|`always`, `merge_back`: `keep`\|`patch`\|`branch`, `model`, `harness`, `machine_id`, `reasoning_effort`, `max_steps`, `allowed_tools`, `response_schema_json`) | T3 Code | apps/falq/orchestrator_core.blood:615, pkg/agent/orchestrat… | pkg/agent/tool_specs.blood:209 | web/packages/client-runtime/src/falq/wire.ts:4765 | apps/falq/orchestrator_core_tests.blood:28, apps/… | — |
| **MISSING** | `P1` | `delegate_task` — T3 parity params (`role`, `target: {providerInstanceId, model, options, environmentId, projectId}`, `clientRequestId`, camelCase `interactionMode`/`runtimeMode`) | T3 Code | apps/falq/orchestrator_core.blood:1326 | pkg/agent/tool_specs.blood:209 | web/packages/shared/src/composerContextReferences.ts:528 | — | backend: Not parsed in `parse_task` (`apps/falq/orchestrator_core.blood:1326-1402`). Only flat `model`, `harness`, `machine_id`, `reasoning_effort`, snake_case… |
| **PARTIAL** | `P1` | `delegate_batch` (`context`, `completion_wake`, `tasks[]`) | T3 Code | apps/falq/orchestrator_core.blood:1451 | pkg/agent/tool_specs.blood:220 | — | apps/falq/orchestrator_core_tests.blood:64 | backend: `apps/falq/orchestrator_core.blood:1451-1499`. Validates all tasks before starting first; sentinel slot `task_id: ""` prevents premature `settled_only… |
| **PARTIAL** | `P1` | `orchestrator_capabilities` (`environmentId`, `refresh`, `search`) | T3 Code | apps/falq/orchestrator_core.blood:1671 | pkg/agent/tool_specs.blood:259 | — | apps/falq/orchestrator_core_tests.blood | backend: `apps/falq/orchestrator_core.blood:1671-1688`. Returns `harnesses`, `models` (hard-capped at `CAPABILITY_MODELS = 100`), `machines`, `depth`, `max_dep… |
| **FULL** | `P2` | `task_status` & `task_cancel` | T3 Code | apps/falq/orchestrator_core.blood:1501 | pkg/agent/tool_specs.blood:225 | — | apps/falq/orchestrator_core_tests.blood:101 | — |
| **DEAD** | `P1` | Live child work state (`working`, `waiting_for_children`, `result_available`) | T3 Code | — | web/packages/contracts/src/orchestratorMcp.ts:313 | — | — | backend: **Zero occurrences** in `apps/falq/` or `pkg/`. Backend only emits `subagent_started`, `subagent_progress`, `subagent_finished` (`orchestrator_core.bl… |
| **FULL** | `P2` | Cohorts, delivery marking & reactive completion wakeups | T3 Code | pkg/store/store_orch.blood:16 | — | — | apps/falq/orchestrator_core_tests.blood:64 | — |
| **FULL** | `P2` | Cross-Machine Handoff — `request_thread_handoff` card | T3 Code | apps/falq/card_tools.blood:239 | pkg/agent/tool_specs.blood:313 | — | apps/falq/card_tools_tests.blood:331 | — |
| **PARTIAL** | `P1` | Cross-Machine Handoff — `POST /api/v1/threads/{id}/handoff/start` & `handoff/adopt` | T3 Code | — | — | — | — | backend: `peer_links_devices_api.blood:914-1109` (`handoff/start`), `thread_ext_api.blood:453-552` (`handoff/adopt`). Marks source thread `status="departed"`, … |
| **PARTIAL** | `P1` | Cross-Machine Handoff — dirty git patch + unpushed commit transfer | T3 Code | — | — | — | — | backend: `w4_capture_git_handoff_context` (`peer_links_devices_api.blood:843-899`): only runs `git rev-parse --abbrev-ref HEAD`, `git rev-parse --short HEAD`, … |
| **FULL** | `P2` | Remote peer history proxy | T3 Code | — | — | — | apps/falq/peer_links_devices_api_tests.blood:122 | — |
| **FULL** | `P2` | Environment Linking — `request_machine_link` card | T3 Code | apps/falq/card_tools.blood:214 | pkg/agent/tool_specs.blood:308 | — | apps/falq/card_tools_tests.blood:331 | — |
| **MISSING** | `P1` | Environment Linking — `t3_environment_link` / `t3_environment_links` / `t3_environment_unlink` & `t3_thread_handoff` MCP tools | T3 Code | — | web/packages/contracts/src/orchestratorMcp.ts:1272 | — | — | backend: **Zero** backend implementation in `apps/falq/` or `pkg/`. ; api: Contracts/UI strings only (`web/packages/contracts/src/orchestratorMcp.ts:1272-1294`… |
| **PARTIAL** | `P0` | `peerLinks.*` & pairing codes | T3 Code | — | — | — | — | backend: `peer_links_devices_api.blood:1906-1914` implements `/api/v1/peer-links`, `/link`, `/unlink`, `/pair-client`, `/pair-link`, `/history`, `/items/{id}`.… |
| **FULL** | `P2` | QUIC `falq-node` tunnel execution, remote PTY, remote tool forwarding & offline refusal | T3 Code | pkg/agent/remote_tools.blood:190, apps/falq/tunnel_hub.bloo… | — | — | apps/falq/tunnel_hub_tests.blood:155, apps/falq-n… | — |

### H3 — Background Tasks (`task-N`), In-Turn Timers (`schedule`), Routines & Webhooks

Summary: **5** items — `FULL=0`, `PARTIAL=2`, `DEAD=0`, `MISSING=3`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **MISSING** | `P1` | 1. Auto-backgrounding shell tasks (`task-N`) (`WaitMsBeforeAsync`, `NotificationTimeoutSeconds`, `IsDaemon`, disk log streaming, reactive completion wakeup) | T3 Code | pkg/agent/tools.blood:353 | pkg/agent/tool_specs.blood:171 | web/packages/client-runtime/src/falq/falqWave13.test.ts:255 | pkg/agent/plugins_tests.blood:382 | backend: **MISSING.** `bash` is synchronous only with `command`, `cwd`, `timeout_ms`, wall/idle/bytes abort, >50 KiB temp spill, `ToolOutputDelta` streaming, a… |
| **MISSING** | `P0` | 2. `manage_task` parity (`list`, `status` + log tail, `send_input`, `kill`) | T3 Code | pkg/agent/process_registry.blood:219, pkg/agent/agent.blood… | pkg/agent/tool_specs.blood, apps/falq/orchestrator_catalog.… | web/packages/shared/src/turnFoldReplies.ts:59, web/packages… | — | backend: **MISSING.** No `manage_task` / `bash_read` / `bash_kill` / `bash_write` implementation. `ProcessRegistry` only exposes kill-on-turn-cancel (`pkg/agen… |
| **MISSING** | `P0` | 3. In-turn reactive timers (`schedule` tool) (`DurationSeconds`, `TimerCondition`: `"never"\|"any"\|<senderId>`, `CronExpression`, `MaxIterations`, `ExactTiming`, `IsDaemon`) | T3 Code | — | pkg/agent/tool_specs.blood, apps/falq/orchestrator_catalog.… | — | — | backend: **MISSING.** Zero backend timer engine, zero `TimerCondition` cancellation logic. (`durationSeconds` only exists for `readAloud` TTS and Android `Falq… |
| **PARTIAL** | `P0` | 4a. Standing scheduled tasks — Core engine & HTTP (cron, `interval`/`every:`, `fixed_time`+`weekdays`, `once:`, `missed_policy`, `session_mode`, `guard_command`/`watch_cmd`, circuit breaker `max_failures`/`consecutive_failures`/`breaker_open`, `notify_policy`) | T3 Code | apps/falq/routine_engine.blood:180, pkg/store/store_rows.bl… | apps/falq/api.blood:115, apps/falq/cli_json.blood:1002, pkg… | web/packages/client-runtime/src/falq/routines.ts:1 | apps/falq/routine_engine_tests.blood:18, pkg/dura… | backend: **PARTIAL.** Full engine wired into `serve.blood:89,163-194` & `turn_exec.blood:1240-1245`: `compute_next_routine_run_ms`, `is_ext_routine_due`, `disa… |
| **PARTIAL** | `P1` | 4b. Webhook triggers (HMAC, path filter rules, dedupe/coalesce, replay window, templates, delivery history, secret rotation) | T3 Code | apps/falq/api_control.blood:773, apps/falq/routine_engine.b… | — | — | apps/falq/routine_engine_tests.blood:240, apps/fa… | backend: **FULL.** `delivery_is_authentic` (`apps/falq/api_control.blood:773-798`) verifies `Stripe-Signature`, `X-Falq-Signature`, `X-Hub-Signature-256`, `Lin… |

### H4 — Orca-Grade Durability, Workflows, Crash Recovery, Replay & Hygiene

Summary: **6** items — `FULL=1`, `PARTIAL=4`, `DEAD=0`, `MISSING=1`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P0` | Step Memoization & Deterministic Replay (`wf_runs`/`wf_steps`/`wf_clocks`/`wf_pools`/`wf_compensations`) | Orca + T3 Code | pkg/store/workflow_store.blood:269, pkg/durable/workflow_en… | apps/falq/workflows_api.blood:427, apps/falq/ws.blood, apps… | web/packages/contracts/src/rpcMethods.ts:170 | pkg/store/workflow_store_tests.blood, apps/falq/w… | backend: Schema + CRUD complete (`pkg/store/workflow_store.blood:269-490`). Pure SM memoizes & returns `.Replay` (`pkg/durable/workflow_engine.blood:411-455`).… |
| **PARTIAL** | `P0` | Awakeables / Durable Promises, Signals & Clock Sweeps (`wf_deferreds`, `PhasedTask`, `Ask`, `wf_clocks`) | Orca + T3 Code | pkg/durable/workflow_engine.blood:590, pkg/durable/durable_… | apps/falq/workflows_api.blood:806, apps/falq/ws.blood | — | pkg/durable/durable_v2_verify_tests.blood, pkg/st… | backend: Pure SM supports early-signal buffering (`WorkflowMachine.resolve_deferred` inserts missing row, `pkg/durable/workflow_engine.blood:590-614`) and `Pha… |
| **PARTIAL** | `P1` | LIFO Saga Compensations & Retry/SuspendOnFailure Policies | Orca + T3 Code | pkg/durable/workflow_engine.blood:192, pkg/store/workflow_s… | apps/falq/workflows_api.blood:986 | — | apps/falq/workflow_executor_tests.blood:318, pkg/… | backend: Pure SM handles deterministic seeded jitter retry (`pkg/durable/workflow_engine.blood:192-227`), `suspend_on_failure` pause (`workflow_engine.blood:52… |
| **MISSING** | `P1` | Idempotent vs AtMostOnce Tool Replay Contracts | Orca + T3 Code | — | — | — | — | backend: **MISSING.** Zero occurrences of `AtMostOnce`, `ReplayClass`, or `replay_contract` across `pkg/` and `apps/`. Side-effecting tools (bash, `git push`, … |
| **FULL** | `P2` | Single-Writer Per-Entity Serialization & Lock-Free Reads | Orca + T3 Code | pkg/agent/turn_runtime.blood:77, apps/falq/turn_exec.blood:… | — | — | pkg/agent/turn_claim_verify_tests.blood, pkg/agen… | — |
| **PARTIAL** | `P0` | Snapshot Compaction, Hibernation, Hang Watchdog & Process/Worktree Leak Protection | Orca + T3 Code | apps/falq/child_processes.blood:18, pkg/store/store_mainten… | apps/falq/reliability_api.blood | — | apps/falq/live_wire_tests.blood:256, pkg/agent/ag… | backend: **Process hygiene: FULL** — `ChildJournal` records pid + `/proc` `start_ticks` + `boot_id` on disk (`apps/falq/child_processes.blood:18-62`), `reap_st… |

### H5 — Git, Worktrees, PRs, CI, Review Annotations & Multica Gems

Summary: **19** items — `FULL=1`, `PARTIAL=13`, `DEAD=1`, `MISSING=4`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P1` | Worktree create/reuse/restore/remove/prune | T3 Code + Orca + Multica | pkg/agent/worktree_manager.blood:186, pkg/store/cow_worktre… | apps/falq/worktrees.blood:83, apps/falq/orchestrator_catalo… | — | pkg/agent/worktree_manager_tests.blood, pkg/store… | backend: `pkg/agent/worktree_manager.blood:186-229,639-676` (locked create, rollback, hardened git, leftover cleanup, submodules); `pkg/store/cow_worktree.bloo… |
| **PARTIAL** | `P1` | `falq.yaml` setup/archive scripts & `.worktreeinclude` & port discovery | T3 Code + Orca + Multica | apps/falq/falq_yaml.blood:30, apps/falq/worktrees.blood:200… | — | — | apps/falq/falq_yaml_tests.blood:5, apps/falq/work… | backend: `apps/falq/falq_yaml.blood:30-37,450,982` (bounded YAML, duplicate-key/alias guard, glob materializer); `apps/falq/worktrees.blood:200-228` (runs `set… |
| **PARTIAL** | `P1` | Multi-repo workspaces & task-folder | T3 Code + Orca + Multica | apps/falq/worktree_ops_api.blood:803 | — | — | apps/falq/worktree_ops_tests.blood:269 | backend: `apps/falq/worktree_ops_api.blood:803-990` (nested repo scan + aligned branch task-folder + shared file symlinks; uses raw `run_git_capture` instead o… |
| **PARTIAL** | `P1` | Worktree cleanup preview/run & preserved unmerged branches | T3 Code + Orca + Multica | apps/falq/worktree_ops_api.blood:427 | — | — | apps/falq/worktree_ops_tests.blood:183, apps/falq… | backend: `apps/falq/worktree_ops_api.blood:427-776` (dry-run preview, dirty/age/merged filters, saves unmerged branches in `falq_meta` `preserved_branches_json… |
| **MISSING** | `P1` | Multica: issue-scoped branch (`agent/<slug>/<issue-id>`) | Multica | — | — | — | — | backend: No generator or naming scheme found in `pkg/` or `apps/falq/` ; api: None ; ui: None ; tests: None |
| **MISSING** | `P0` | Multica: dirty-tree replay into isolated worktree | Multica | — | — | — | — | backend: No dirty-tree replay (uncommitted + untracked copied without stash/touching source tree) found ; api: None ; ui: None ; tests: None |
| **PARTIAL** | `P0` | Multica: fail-closed isolation (no silent `in_place` fallback) | Multica | — | — | — | pkg/agent/worktree_manager_tests.blood | backend: `worktree_manager.blood` fails closed on invalid/locked/dirty; no explicit `in_place` fallback found in `worktrees.blood` ; api: N/A ; ui: N/A ; tests… |
| **PARTIAL** | `P1` | Multica: symlink-aware realpath serialization | Multica | — | — | — | pkg/agent/worktree_manager_tests.blood | backend: `real_path` (`worktree_manager.blood:72`), `real_target` (`worktrees.blood:59`), `canonical_repo` + `durable.WorkspaceLeaseState` (`turn_checkpoints.b… |
| **MISSING** | `P1` | Multica: monorepo cone-mode sparse checkout | Multica | — | — | — | — | backend: Zero matches for `sparse` / `cone-mode` in `pkg/` or `apps/falq/` ; api: None ; ui: None ; tests: None |
| **MISSING** | `P1` | Multica: `.falq/resources.json` run manifest | Multica | — | — | — | — | backend: Zero matches for `resources.json` in `pkg/` or `apps/falq/` ; api: None ; ui: None ; tests: None |
| **PARTIAL** | `P1` | Turn checkpoints (pre/post-turn git ref snapshots) | T3 Code + Orca + Multica | pkg/store/checkpoint_vcs.blood:9, apps/falq/turn_checkpoint… | — | — | pkg/store/checkpoint_vcs_tests.blood, pkg/durable… | backend: `pkg/store/checkpoint_vcs.blood:9-135` (`refs/falq/checkpoints/<sha256>/ordinal/{2n-1,2n}`, private index/quarantine objdir, clean fast path, LFS conf… |
| **PARTIAL** | `P1` | Diff between checkpoints & undo/rewind + race safety | T3 Code + Orca + Multica | pkg/durable/checkpoint_sm.blood:11 | — | — | pkg/store/checkpoint_vcs_tests.blood:193, pkg/dur… | backend: `checkpoint_vcs.blood:316-430` (native + git diff, restore with index backup + `MAX_CLEAN_PASSES=4`, `user_index_preserved`); `pkg/durable/checkpoint_… |
| **PARTIAL** | `P0` | PR HTTP API (`list`, `summary`, `detail`, `preview`, `checks`, `activity`, `diff`, `update`, `comment`, `submit-review`, `reply`, `resolve`, `reaction`, `request-reviewers`, `set-labels`, `set-files-viewed`, `action`, `stack`, `guide`, `artifacts`, `list-stats`, `filter-options`, `report-state`) | T3 Code + Orca + Multica | apps/falq/github_pr.blood | — | web/packages/client-runtime/src/falq/pullRequests.ts | apps/falq/github_tests.blood | backend: `apps/falq/github_pr.blood`, `github_ops.blood:27-30,550-655`, `github_write.blood`, `github_issues.blood:52-55` ; api: `POST /api/v1/pull-requests/{o… |
| **PARTIAL** | `P1` | PR MCP tools (`pull_request_*`, `pr_review_guide`, `link_pull_request`) | T3 Code + Orca + Multica | — | apps/falq/orchestrator_catalog.blood:301 | — | apps/falq/orchestrator_catalog_tests.blood:363 | backend: Backend exists for most ops ; api: **Only 4 PR tools registered** in `apps/falq/orchestrator_catalog.blood:301-350,684-688`: `pull_request_list`, `pul… |
| **DEAD** | `P1` | PR CI Watch & reactive wakeup (`watch_pull_request`, `unwatch_pull_request`) | T3 Code + Orca + Multica | pkg/store/store_pr.blood:154 | — | — | apps/falq/github_tests.blood:262, apps/falq/wave2… | backend: `github_view.blood:128-199` (`watch_checks`, `poll_checks`, `note_checks`) only polls in-memory `st.watched` (`PR_WATCH_IDLE_MS` eviction) and broadca… |
| **PARTIAL** | `P1` | CI logs & CI rerun (`ci_logs`, `ci_rerun`) | T3 Code + Orca + Multica | — | — | — | apps/falq/orchestrator_catalog_tests.blood:363 | backend: `ci_logs` calls `gh run view <id> --log-failed/--log` (`orchestrator_catalog.blood:1460-1488`). **`ci_rerun` does not exist anywhere** (0 matches for … |
| **FULL** | `P2` | REST ETag 304 + GraphQL batching | T3 Code + Orca + Multica | — | — | — | apps/falq/github_issues_tests.blood:514 | — |
| **PARTIAL** | `P0` | GitHub Issues (`link_issue`, list, candidates, summaries, comments, state patch, linked threads) | T3 Code + Orca + Multica | apps/falq/github_issues.blood:41 | — | — | apps/falq/github_issues_tests.blood, apps/falq/th… | backend: `apps/falq/github_issues.blood:41-81,757-760` + `thread_ext_api.blood:631-703` use indexed SQLite `thread_issue_links`. **SPLIT-BRAIN BUG:** MCP `run_… |
| **PARTIAL** | `P0` | Review Annotations & Attribution | Orca | apps/falq/review_annotations.blood:1 | — | — | apps/falq/review_annotations_tests.blood, web/pac… | backend: `apps/falq/review_annotations.blood:1-1239`: SQLite `review_annotations` + `review_line_attributions`, git-diff hunk reanchoring (`:973-1043`), `send-… |

### H6 — Preview Browser, HTML Render, Devices/ADB/iOS & Media

Summary: **17** items — `FULL=2`, `PARTIAL=9`, `DEAD=2`, `MISSING=4`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P1` | `preview_status` (headless browser probe) | T3 Code + Orca | apps/falq/orchestrator_catalog.blood:1741 | — | — | — | backend: `apps/falq/orchestrator_catalog.blood:1741-1761` (finds chromium/chrome on PATH) ; api: Deferred MCP tool `orchestrator_catalog.blood:470-478`; HTTP `… |
| **PARTIAL** | `P1` | `preview_open`, `preview_navigate`, `preview_close` (live browser session) | T3 Code + Orca | — | — | — | — | backend: **METADATA ONLY**: `provider_preview_api.blood:1249-1427` stores `Wave3PreviewSession` JSON in `meta[preview_sessions_json]`; NO Chromium/CDP process … |
| **PARTIAL** | `P1` | `preview_snapshot` (DOM / a11y tree) | T3 Code + Orca | — | — | — | — | backend: `orchestrator_catalog.blood:1763-1787` spawns one-shot `chromium --headless=new --dump-dom <url>` (raw HTML DOM, NOT a11y tree, no session/tab reuse) … |
| **PARTIAL** | `P0` | `preview_screenshot` (PNG capture) | T3 Code + Orca | — | — | — | — | backend: `orchestrator_catalog.blood:1789-1823` spawns one-shot `chromium --headless=new --window-size=W,H --screenshot=PATH <url>` (no session reuse, writes a… |
| **MISSING** | `P0` | `preview_click`, `preview_type`, `preview_console`, `preview_network`, `preview_eval` | T3 Code + Orca | — | — | web/packages/shared/src/t3McpToolPresentation.ts:300 | — | backend: **NOT IMPLEMENTED** (no CDP/Playwright driver anywhere in `apps/` or `pkg/`) ; api: **MISSING** from `orchestrator_catalog.blood` and HTTP routes ; ui… |
| **MISSING** | `P1` | Design Mode (Visual Pointer-to-Code: click element → CSS selector + React component + computed styles → prompt) | T3 Code + Orca | — | — | — | — | backend: **NONE** (only diff/file line review annotations exist, NOT browser DOM pointer-to-code) ; api: **NONE** ; ui: **NONE** in Web or Android (only `Mobil… |
| **DEAD** | `P1` | `html_render` (inline sandboxed HTML iframe, CSP, height/theme sync) | T3 Code + Orca | apps/falq/html_render.blood:5 | — | — | — | backend: `apps/falq/html_render.blood:5-342` stores blob with `text/html; falq-html-render=1`, strict CSP `sandbox allow-scripts allow-forms; default-src 'none… |
| **PARTIAL** | `P0` | `html_preview` (snippet or local file path → `html_render`) | T3 Code + Orca | — | — | — | — | backend: `orchestrator_catalog.blood:1594-1627` reads arbitrary absolute `path` via `std.sys.Fs.read_text(path)` (**no project-root or size check!**) and deleg… |
| **PARTIAL** | `P0` | Device Control HTTP — Android (`adb`) | T3 Code + Orca | apps/falq/peer_links_devices_api.blood:1426 | — | — | — | backend: `apps/falq/peer_links_devices_api.blood:1426-1895`: pure `adb` with strict input validation (`w4_is_valid_device_id`, `w4_is_valid_package_name`, `w4_… |
| **MISSING** | `P1` | Device Control — iOS Simulator (`xcrun simctl`) | T3 Code + Orca | — | — | — | — | backend: **NOT IMPLEMENTED** (zero `simctl`/`xcrun` in `apps/` or `pkg/`) ; api: **MISSING** ; ui: Hardcoded `{ platform: "ios", available: false }` fallback i… |
| **MISSING** | `P1` | Device Control MCP / Agent Tools (`device_list`, `device_screenshot`, `device_tap`, `device_type`, `device_key`, `device_swipe`, `device_shell`, `device_logs`) | T3 Code + Orca | — | — | — | — | backend: Only `phone_bridge` reverse-RPC queue exists (`orchestrator_catalog.blood:530-535,1836-2155`) for connected mobile *client* apps, NOT host `adb`/`simc… |
| **FULL** | `P2` | Content-Addressed FS Blob Store (`Cache-Control: immutable`) | T3 Code + Orca | pkg/store/store.blood:940, apps/falq/preview_api.blood:710 | — | — | — | — |
| **FULL** | `P2` | Image Attachment Upload & Vision Delivery (ADK / ACP / Claude / Codex / LLM) | T3 Code + Orca | apps/falq/turn_exec.blood:1947, pkg/agent/llm_providers.blo… | — | — | — | — |
| **PARTIAL** | `P2` | Workspace Rich File Previews (Archive, CSV, Image Thumbnail, PDF, Office/EPUB, Parquet, Binary ELF/Mach-O/PE/ar, Symbols, Syntax) | T3 Code + Orca | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P1` | Attachments Drag-and-Drop / Paste (Web) + Camera / Picker (Android) | T3 Code + Orca | — | — | — | — | backend: Backed by `POST /api/v1/blobs` & `/api/v1/blobs/raw` ; api: Same ; ui: Android: `composerAttachments.ts:1101-1147` (`media` ; tests: `camera` |
| **PARTIAL** | `P0` | Desktop Computer Use (`cli_computer.blood`) | T3 Code + Orca | apps/falq/cli_computer.blood:1 | — | — | — | backend: `apps/falq/cli_computer.blood:1-698`: CLI-only (`falq computer ...`). Blocks dangerous system shortcuts (`:85-156`). **Shallow impl:** `cc_snapshot_ap… |
| **DEAD** | `P1` | Headless Component Fixtures (`web/packages/component-fixtures`) | T3 Code + Orca | — | — | — | web/packages/component-fixtures/src/fixtures.test… | backend: Standalone JS/TS package (`builtin-fixtures.ts`, `fixtures-cli.mjs`, `fixtures-mcp-server.mjs`) ; api: Own standalone MCP script; **ZERO references** … |

### H7 — Secrets, MCP Server/Client, Slash Commands & Live `/usage`

Summary: **18** items — `FULL=6`, `PARTIAL=10`, `DEAD=1`, `MISSING=1`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P0` | `request_secret` / `ask_secret` (`vault` delivery, multi-field `fields`, `url`, `placeholder`, `description`) | T3 Code + Orca | apps/falq/card_tools.blood:141, apps/falq/turn_exec.blood:9… | pkg/agent/tool_specs.blood:300, apps/falq/orchestrator_cata… | — | apps/falq/card_tools_tests.blood:127 | backend: `apps/falq/card_tools.blood:141-179`; `apps/falq/turn_exec.blood:911-971` ; api: `pkg/agent/tool_specs.blood:300,429`; **SCHEMA DRIFT** in `apps/falq/… |
| **DEAD** | `P0` | `request_secret` `env` & `file` delivery modes | T3 Code + Orca | — | — | — | — | backend: Validated & persisted in card payload (`card_tools.blood:146-158`), **NEVER acted on**: `answer_secret_thread` (`turn_exec.blood:936-971`) ALWAYS seal… |
| **FULL** | `P2` | Secret scrubbing (transcript/logs/tool outputs) | T3 Code + Orca | — | — | — | apps/falq/mcp_tools_tests.blood:381 | — |
| **FULL** | `P2` | 1Password `op://` resolution | T3 Code + Orca | pkg/store/onepassword.blood:13 | — | — | pkg/store/wave4_store_tests.blood:3 | — |
| **PARTIAL** | `P0` | Secret source check UI (`secretSourceCheck`) | T3 Code + Orca | apps/falq/projections_api.blood:115 | — | — | — | backend: `apps/falq/projections_api.blood:115-122` (`handle_secrets_check`) **ignores `provider` & `reference` query params** (doesn't even accept `req: http.R… |
| **MISSING** | `P1` | MCP server management (`mcp_server_update` / add / remove / toggle / restart) | T3 Code + Orca | — | — | — | — | backend: **MISSING** — no server CRUD or restart handler in `apps/falq/` ; api: **MISSING** — no `DELETE`/`PATCH /api/v1/mcp/...`, no `POST .../restart`, no `m… |
| **PARTIAL** | `P1` | MCP discovery (`.claude.json`, `.codex/config.toml`, `.gemini/settings.json`, `.cursor/mcp.json`, `opencode.json`) | T3 Code + Orca | apps/falq/thread_ext_api.blood:990 | — | — | — | backend: `apps/falq/thread_ext_api.blood:990-999` scans `.claude.json`, `.codex/config.toml`, `.gemini/settings.json`, `.config/opencode/opencode.json`. **`.cu… |
| **FULL** | `P2` | MCP OAuth flow | T3 Code + Orca | apps/falq/mcp_oauth_api.blood | — | — | — | — |
| **PARTIAL** | `P1` | MCP resources & prompts (`mcp_resource_read`, `/mcp/prompts`) | T3 Code + Orca | pkg/agent/mcp_client.blood:1381 | — | — | — | backend: Resources: `pkg/agent/mcp_client.blood:1381,1475`, `tools_layer.blood:1918`. Prompts: routes registered `api.blood:186,189` ; api: `GET /api/v1/mcp/re… |
| **PARTIAL** | `P1` | MCP Apps context (`thread_mcp_app_ctx`) | T3 Code + Orca | apps/falq/thread_ext_api.blood:554 | — | — | — | backend: `apps/falq/thread_ext_api.blood:554-576`; injected in `turn_exec.blood:1706-1709` ; api: `POST /api/v1/threads/{id}/mcp-app-context` (`thread_ext_api.… |
| **FULL** | `P2` | 2-tier lazy gateway (`mcp_tool_search` / `mcp_tool_call`) | T3 Code + Orca | pkg/agent/mcp_gateway.blood:1, apps/falq/tools_layer.blood:… | — | — | — | — |
| **PARTIAL** | `P1` | Harness slash command discovery + 30s empty-probe retry | T3 Code + Orca | apps/falq/harness_commands.blood:1 | — | — | — | backend: `apps/falq/harness_commands.blood:1-277` (ACP, Claude `parse_claude_init_commands:75`, Pi `parse_pi_commands_response:85`, live `learn_harness_command… |
| **PARTIAL** | `P1` | Custom built-in slash commands (Web & Android) | T3 Code + Orca | — | — | — | — | backend: N/A (client-local + server endpoints) ; api: — ; ui: **Web** (`ComposerSlashCommand`, `T3CardsParity.test.ts:11-28`): only `model`, `secret`, `side`, … |
| **PARTIAL** | `P1` | Real-time `/usage` probes across 6 providers | T3 Code + Orca | — | — | — | apps/falq/usage_limits_tests.blood, web/apps/mobi… | backend: Live probes for **4/6**: Antigravity (`usage_limits.blood:1228`), Claude (`:1302,1309`), OpenCode (`:1389,1396`), Copilot (`:1443,1450`). **Codex** (`… |
| **FULL** | `P2` | Limit Recovery: "Resume at reset" one-shot auto-resume + "Snooze until reset" | T3 Code + Orca | apps/falq/limit_recovery.blood:20 | — | — | apps/falq/limit_recovery_tests.blood | — |
| **PARTIAL** | `P0` | Context compaction & compaction override | T3 Code + Orca | — | — | — | — | backend: `compaction_started`/`compaction_completed` (`api.blood:840,845`); override calls `fx.turns.cancel_thread(thread_id)` & publishes `compaction_complete… |
| **FULL** | `P2` | 1-Call App Control (`falq_set_theme`, `falq_settings_patch`, `falq_open_mode`, `falq_app_state`) + Theme activation | T3 Code + Orca | apps/falq/orchestrator_catalog.blood:659 | pkg/agent/tool_specs.blood:24 | — | — | — |
| **PARTIAL** | `P2` | Falq Context Header injected into every harness turn | T3 Code + Orca | — | — | — | — | [auto-downgraded: no mechanical probe match] |

### H8 — Pi Roam-Grade Plugin Runtime, SDK & Extensibility (Plugins Only)

Summary: **6** items — `FULL=0`, `PARTIAL=5`, `DEAD=0`, `MISSING=1`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P0` | Unified `definePlugin` API (`tables`, `queries`, `actions`, `tools`, `workflows`, `preferences`, `commands`, `themes`, `slots` in one canonical API) | Pi Roam | pkg/ext/plugin_schema.blood:8, apps/falq/live_ext_api.blood… | web/packages/sdk/src/sdk.ts:297, web/packages/sdk/src/defin… | web/apps/web/src/plugins/loader.ts:155, web/apps/mobile-nit… | web/packages/sdk/test/sdk.test.ts:187, apps/falq/… | backend: `pkg/ext/plugin_schema.blood:8-44` declares `tables` (`name`, `sort_col`, `columns` — no types/indexes), `preferences`, `actions`, `docs_paths`. No `q… |
| **PARTIAL** | `P1` | LiveGrid Reactive Hooks (`useLiveQuery`, `useLiveRow`, `usePreHold`, `usePreference` over `/ws` `live_splice`) | Pi Roam | apps/falq/live_ext_api.blood:100 | web/packages/sdk/src/liveHooks.ts:50, web/packages/client-r… | web/apps/web/src/plugins/sdkFactory.ts:67, web/apps/mobile-… | web/packages/client-runtime/src/falq/liveExtClien… | backend: `apps/falq/live_ext_api.blood:100-110` emits `live_splice` via `fx.live_hub` + `agent.publish_live`. `live_views_post` (`:427-494`) enforces `MAX_LIVE… |
| **PARTIAL** | `P1` | Persistent Bun TS Plugin Host (64-way `BunHostMux`, atomic commit + `live_splice`, `<50ms` hot reload, zero orphans, owner vs 3P confinement) | Pi Roam | pkg/ext/bun_host.blood:6, apps/falq/live_ext_api.blood:219 | scripts/falq_plugin_host.ts:1 | — | pkg/ext/ext_tests.blood:32 | backend: `pkg/ext/bun_host.blood:6` `DEFAULT_BUN_CREDITS=64`. `apps/falq/live_ext_api.blood:219-400` implements pipelined `call_bun_plugin_host` over `agent.St… |
| **PARTIAL** | `P1` | Plugin Sources & Lifecycle (`git:`/`npm:`/folder, pinned SHA, SHA diff, SemVer `^1`, live docs, Magpie module `503` gate) | Pi Roam | pkg/ext/sources.blood:11, pkg/ext/plugin_schema.blood:52, p… | — | — | pkg/ext/ext_tests.blood:57, pkg/ext/ext_tests.blo… | backend: `pkg/ext/sources.blood:11-234` implements `git` (`clone --depth 1`, `pull --ff-only`, `--` arg separator, sanitized `child_env`), `npm` (`bun add/upda… |
| **PARTIAL** | `P1` | Lua Code Mode (`pkg/lua`, `falq.call`/`tools`/`kv`/`docs`/`threads`/`publish`, sub-ms, host-call caps & breaker) | Pi Roam | pkg/ext/bun_host.blood:152, apps/falq/live_ext_api.blood:12… | — | — | pkg/ext/ext_tests.blood:43 | backend: **No `pkg/lua` in this repo** — lives in `pkg/ext/bun_host.blood:152-222` (calls external `lua.*`). `FalqCodeModeDispatch` (`apps/falq/live_ext_api.bl… |
| **MISSING** | `P1` | Observability & Guards (`ext_errors` attribution, quarantine & reset breaker, render-budget / counted-work guards) | Pi Roam | apps/falq/tools_layer.blood:2282, pkg/agent/tool_specs.bloo… | web/packages/client-runtime/src/plugins/crashGuard.ts:5 | — | pkg/durable/plugin_lifecycle_verify_tests.blood:3… | backend: `apps/falq/tools_layer.blood:2282` and `pkg/agent/tool_specs.blood:106,564` expose `ext_errors`. `apps/falq/openapi.blood:14` exposes `POST /api/v1/ex… |

### H9 — Pi Roam UI Tokens, All T3 Chat Cards, OS Warnings & Web Completeness

Summary: **35** items — `FULL=8`, `PARTIAL=20`, `DEAD=0`, `MISSING=7`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **FULL** | `P2` | `namedContext` (plugin singleton React Context) | Pi Roam | — | — | web/packages/sdk/src/roamTokens.ts:23, web/packages/sdk/src… | — | — |
| **MISSING** | `P1` | `RailView` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:28 | — | Not present in `TokenCatalog` (`Tokens` has `Sidebar` instead, not `RailView`). |
| **MISSING** | `P1` | `TitleBarView` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:28 | — | Not present in `TokenCatalog` (`Tokens` has `Header` instead, not `TitleBarView`). |
| **MISSING** | `P1` | `RunHead` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:28 | — | Not present in `TokenCatalog`. |
| **MISSING** | `P1` | `RunLine` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:28 | — | Not present in `TokenCatalog`. |
| **PARTIAL** | `P1` | `MessageFoot` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:39 | — | Implemented under Falq name `Tokens.ChatMessageFooter` (`chat.messageFooter`) and mounted via `ChatMessageFooterOutlet`. |
| **MISSING** | `P1` | `AnswerFoot` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:28 | — | Not present in `TokenCatalog`. |
| **FULL** | `P2` | `ComposerFooter` token & slot | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:42, web/packages/sdk/src/slo… | — | — |
| **FULL** | `P2` | `StatusBar` token & slots | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:35, web/packages/sdk/src/slo… | — | — |
| **FULL** | `P2` | `SidebarRow` token | Pi Roam + T3 Code | — | — | web/packages/sdk/src/tokens.ts:32 | — | — |
| **FULL** | `P2` | `HeaderAction` slot | Pi Roam + T3 Code | — | — | web/packages/sdk/src/slots.ts:116 | — | — |
| **MISSING** | `P1` | Place Registries & `Things` | Pi Roam + T3 Code | — | — | — | — | No `Things`, `registerThing`, `PlaceRegistry`, or `places.register` exist anywhere in the repo. |
| **PARTIAL** | `P0` | `DeclarativePanelRenderer` (`ui: "components"`, 25 types, `$token`, form/action dispatch) | Pi Roam + T3 Code | apps/falq/ext_api.blood:2287, apps/falq/sync_api.blood:356 | — | — | — | All 25 component types (`stack`, `grid`, `split`, `card`, `tabs`, `divider`, `spacer`, `text`, `stat`, `badge`, `progress`, `list`, `table`, `kv`, `code`, `mar… |
| **PARTIAL** | `P2` | Thinking / reasoning block + effort pill (`Extra High -> Low`) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Tool call / result / diff / bash output / truncated output card | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Subagent delegation card (`delegate_task` live progress + child thread link) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Approval card (allow/deny/always + dangerous command details) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Question wizard card (`ask_user` single + multi-question + multi-select) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Secret request card (`request_secret` inline vault/env/file, multi-field, zero `window.prompt`) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P1` | Plan proposal card (`propose_plan` approve/reject/edit) | Pi Roam + T3 Code | — | — | — | — | Only has **Copy**, **Download as markdown**, and **Save to workspace** actions (`ProposedPlanCard.tsx:206-216`). Missing direct **Approve / Reject / Edit** act… |
| **PARTIAL** | `P2` | HTML render card (`html_render`) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Machine link card (`request_machine_link`) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Thread handoff card (`request_thread_handoff`) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P0` | Context compaction row (`compaction_started`/`compaction_completed` + Override button) | Pi Roam + T3 Code | — | — | — | — | Displays compacted token counts (`before -> after`) and failure state, plus "Skip compaction and send" on queued runs. No dedicated inline **Override** button … |
| **PARTIAL** | `P1` | Run interrupted row (`Run interrupted before provider start`) + sidebar `!` badge | Pi Roam + T3 Code | — | — | — | — | Renders `Run interrupted` + reason + optional `Retry` button for workspace prep retries. Does not hardcode/special-case `"before provider start"` copy or dedic… |
| **PARTIAL** | `P2` | Usage limit reached banner (`Resume at reset` + `Snooze until reset`) + `/usage` limits popover | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Context handoff / model switch divider | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **MISSING** | `P1` | Goal pursuit card | Pi Roam + T3 Code | — | — | — | — | Not implemented in web frontend. |
| **PARTIAL** | `P1` | `send_to_user` inline progress card | Pi Roam + T3 Code | — | — | — | — | `SentMessageTimelineRow` renders `send_to_user` as plain assistant markdown under heading "Falq" (no distinct inline progress card chrome/status). |
| **FULL** | `P2` | Low-disk-space warning banner (warn/critical from `hostPressure`) | Pi Roam + T3 Code | — | — | web/apps/web/src/state/presentation.ts:25 | — | — |
| **PARTIAL** | `P1` | Deleted/missing project folder recovery modal/banner | Pi Roam + T3 Code | — | — | — | — | No dedicated missing/deleted project folder recovery modal/banner component found in `web/apps/web/src/components/`. |
| **PARTIAL** | `P1` | Offline / reconnecting banner | Pi Roam + T3 Code | — | — | — | — | Per-row status label shows `Reconnecting` / offline; no global offline/reconnecting top banner verified. |
| **FULL** | `P2` | Session auth / pairing UI | Pi Roam + T3 Code | — | — | web/apps/web/src/plugins/extensionSync.ts:216, web/apps/web… | web/apps/web/src/authBootstrap.test.ts | — |
| **FULL** | `P2` | Keybindings customization | Pi Roam + T3 Code | — | — | web/apps/web/src/plugins/keybindingEngine.ts:157, web/apps/… | — | — |
| **PARTIAL** | `P2` | Right panel (Diff / Terminal / Preview / Files / PRs / Review Annotations) | Pi Roam + T3 Code | — | — | — | — | [auto-downgraded: no mechanical probe match] |

### H10 — Android Nitro App (`mobile-nitro`, `FalqOS`, `FalqCore`, C-ABI)

Summary: **35** items — `FULL=2`, `PARTIAL=16`, `DEAD=12`, `MISSING=5`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P1` | `falq_core_abi_version` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:160 | — | — | — | Exposed on plugin SDK only; 0 core app runtime callers. |
| **FULL** | `P2` | `falq_parse_pair_uri` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:164 | — | — | — | — |
| **PARTIAL** | `P1` | `falq_validate_lua_ui` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:177 | — | — | — | Exposed on plugin SDK only; 0 core app runtime callers. |
| **FULL** | `P2` | `falq_validate_theme` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:190 | — | — | — | — |
| **DEAD** | `P1` | `falq_ws_resume_url` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:204 | — | — | — | Wrapped through JNI/Kotlin/Nitro; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_vt_render_plain` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:216 | — | — | — | Wrapped as `renderVtWithBlood`; 0 runtime callers. Terminal uses `T3TerminalView` (`src/features/terminal/TerminalSurface.tsx:2,31`). |
| **DEAD** | `P1` | `falq_vt_render_html` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:227 | — | — | — | Wrapped as `renderVtWithBlood`; 0 runtime callers. |
| **MISSING** | `P1` | `falq_vt_render_cells` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:240 | — | — | — | Exported in C-ABI header, completely absent from `FalqCoreJni.cpp`, `FalqCoreBridge.kt`, `HybridFalqCore.kt`, `FalqCore.nitro.ts`. |
| **PARTIAL** | `P1` | `falq_highlight_json` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:323 | — | — | — | Exposed on plugin SDK only; 0 core app callers (`highlightWithBlood` unused). |
| **PARTIAL** | `P1` | `falq_diff_unified` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:349 | — | — | — | Exposed on plugin SDK only; 0 core app callers (`diffWithBlood` unused). |
| **DEAD** | `P1` | `falq_md_render_html` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:357 | — | — | — | Wrapped through JNI/Kotlin/Nitro; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_mermaid_render_svg` | T3 Code + Pi Roam | pkg/falq-core-cabi/abi.blood:368 | — | — | — | Wrapped through JNI/Kotlin/Nitro; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_live_hash_scope` (JNI 1/7) | T3 Code + Pi Roam | — | — | — | — | Re-exported in `falqBridge.ts`; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_live_plugin_table_id` (JNI 2/7) | T3 Code + Pi Roam | — | — | — | — | Re-exported in `falqBridge.ts`; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_live_replica_apply` (JNI 3/7) | T3 Code + Pi Roam | — | — | — | — | Re-exported in `falqBridge.ts`; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_live_pack_splice` (JNI 4/7) | T3 Code + Pi Roam | — | — | — | — | Re-exported in `falqBridge.ts`; 0 runtime callers in `src/`. |
| **DEAD** | `P1` | `falq_live_unpack_splice` (JNI 5/7) | T3 Code + Pi Roam | — | — | — | — | Re-exported in `falqBridge.ts`; 0 runtime callers in `src/`. |
| **PARTIAL** | `P0` | `falq_mirror_apply_commit` (JNI 6/7) | T3 Code + Pi Roam | — | — | — | — | Called at runtime on `live_splice`, **BUT** passes relative `DEFAULT_LOCAL_MIRROR_DB = "falq_local_mirror.db"` instead of Android `filesDir`. |
| **PARTIAL** | `P0` | `falq_mirror_list_rows` (JNI 7/7) | T3 Code + Pi Roam | — | — | — | — | Called at runtime on WS open, **BUT** passes relative `"falq_local_mirror.db"` instead of Android `filesDir`. |
| **MISSING** | `P0` | `blood_thread_enter` / `blood_thread_leave` (C-ABI runtime) | T3 Code + Pi Roam | — | — | — | — | Never called on foreign JNI threads; trap codes (`blood_last_trap_code`, `blood_last_trap_msg`, `blood_cdylib_last_trap`) never inspected on `-1/-2` failures. |
| **PARTIAL** | `P1` | `FalqOS` Nitro JSI async bridge | T3 Code + Pi Roam | — | — | — | — | Async I/O & SQLite properly offloaded to `Dispatchers.IO` / single-thread `sqliteDispatcher` (good). Duplicate APIs: `getClipboard`/`setClipboard` vs `readClip… |
| **PARTIAL** | `P2` | WS Events: `theme_updated`, `settings_updated`, `config_reloaded`, `system_pressure_updated`, `routine_alert`, `extensions_build_error`, `mode_open`, `review_annotations_updated`, `review_attribution_updated`, `worktree_checkpoint_updated`, `live_splice`, `phone_rpc_request` | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P1` | WS Events: `pull_request_refreshed`, `todo_updated`, `context_handoff`, `subagent_progress`, `preview_event`, `workspace_changed`, `worktree_setup` | T3 Code + Pi Roam | — | — | — | — | Explicit no-op `break;` switch arm delegating to `@falq/client-runtime` `session.ts`. |
| **DEAD** | `P1` | WS Events: `mcp_tools_changed`, `mcp_reloaded`, `thread_issue_linked` | T3 Code + Pi Roam | — | — | — | — | Present in `rawData.includes(...)` prefilter AND `findServerEventEnvelope`, **zero `case` branches** in `switch (envelope.name)`. |
| **MISSING** | `P1` | WS Events: `thread_limit_recovery_updated`, `request_resolved`, `card_resolved` | T3 Code + Pi Roam | apps/falq/limit_recovery.blood:17, apps/falq/turn_events.bl… | — | — | — | Emitted by backend; **0 references** anywhere in `web/apps/mobile-nitro/src/`. |
| **MISSING** | `P1` | WS Event: `workflow_runs_changed` | T3 Code + Pi Roam | — | — | — | — | Neither emitted by Blood backend nor listened to in `mobile-nitro`. |
| **PARTIAL** | `P2` | Live theme overlay (`gruvbox`/`rose-pine`/`material-you`) | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | `MobileSlot` & `ModeHost` | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **MISSING** | `P1` | Pi Roam tokens (`RunHead`, `RunLine`, `AnswerFoot`, `MessageFoot`, `ComposerFooter`) | Pi Roam | — | — | — | — | **0 occurrences** of any of the 5 token names across the entire `mobile-nitro/src/` tree. |
| **PARTIAL** | `P2` | `DeclarativePanelView` (all 25 component types) | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Chat Cards (`UsageLimitRecoveryCard`, `RequestCards`, `AgentRequestCards`, `ComposerSecretSheet`, `HtmlRender`, `ComposerUsageLimits`, `CompactBeforeSend`, `ThreadWorkflowGroup`, `ThreadSideChatsRow`, `ThreadHostPressureIcon`) | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P2` | Diff Review + Annotations + Attribution | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **PARTIAL** | `P1` | Terminal View (PTY + VT100) | T3 Code + Pi Roam | — | — | — | — | Uses `T3TerminalView` (`app-t3terminal`), NOT `FalqCore` (`falq_vt_render_*`). |
| **PARTIAL** | `P2` | OS Disk/Missing-Dir Banners, Catalogs, Theme Studio, Worktree Strip, Self-Update, UnifiedPush | T3 Code + Pi Roam | — | — | — | — | [auto-downgraded: no mechanical probe match] |
| **DEAD** | `P0` | Zero Clerk / T3-Cloud / Electron leftovers | T3 Code + Pi Roam | — | — | — | — | **Live Clerk publishable key** (`pk_live_Y2xlcmsudDMuY29kZXMk`) and `RELAY_URL = "https://relay.t3.codes"` remain actively imported by `runtime.ts`, `relay.ts`… |

### N1 — Contract, Schema, Route & RPC Drift

Summary: **2** items — `FULL=0`, `PARTIAL=1`, `DEAD=1`, `MISSING=0`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **DEAD** | `P0` | Wave A-D Orca Parity JSON Wire Contracts (13 field mismatches in orcaParity.ts & MobileWorkspaceExtras.tsx) | Orca | apps/falq/review_annotations.blood:35, apps/falq/worktree_o… | web/packages/client-runtime/src/falq/orcaParity.ts:68, web/… | web/apps/web/src/components/diffs/DiffAnnotationBar.tsx:194… | — | 13 live field-name mismatches: review.attribution.get returns ranges:[], create/reanchor/sendBatch use wrong keys, worktrees.cleanup has 0% field overlap, plug… |
| **PARTIAL** | `P1` | OpenAPI 3.1 Route Coverage (458 declared Blood routes vs 260 in /openapi.json) | Blood 0.0.25 | apps/falq/openapi.blood:1, pkg/protocol/openapi_schema.bloo… | web/packages/client-runtime/src/falq/client.ts:1 | — | scripts/audit_tool_surface.mjs:1 | 198 of 458 declared Blood HTTP routes (including all Wave A-D, Wave 1-4, usage-limits, limit-recovery, review-annotations, workflows) are absent from /openapi.… |

### N2 — Fake-Done, Dead-Code & Multi-Step User Journeys

Summary: **2** items — `FULL=0`, `PARTIAL=1`, `DEAD=1`, `MISSING=0`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **PARTIAL** | `P0` | Compaction Override Real Cancellation & Limit-Recovery Reload Hydration | T3 Code | apps/falq/api.blood:833, apps/falq/limit_recovery.blood:578… | web/packages/client-runtime/src/falq/client.ts:1400 | web/apps/web/src/components/ChatView.tsx:1 | apps/falq/limit_recovery_tests.blood:1 | maybe_compact_thread runs synchronously outside fx.turns so /compaction/override cancel_thread is a no-op; thread_snapshot.blood omits limit_recovery and clien… |
| **DEAD** | `P1` | Production Reachability of NamespaceRouter, SideChat Promote, Dir Recovery, WorkflowInbox & component-fixtures | T3 Code | apps/falq/namespace_router.blood:1, apps/falq/api.blood:1 | — | web/apps/web/src/components/workflows/WorkflowInbox.tsx:1, … | apps/falq/namespace_router_tests.blood:1 | namespace_router.blood result is discarded (theater wiring); side-chats/promote & projects/directory-status & recover-directory have 0 client callers; Workflow… |

### N3 — Blood `0.0.25` Batteries, Performance, Storage & Formal Verification

Summary: **4** items — `FULL=0`, `PARTIAL=2`, `DEAD=2`, `MISSING=0`.

| Status | Pri | Capability | Benchmark | Backend | API / MCP / WS | Web / Android UI | Tests | Missing / Broken Details |
| :---: | :---: | --- | --- | --- | --- | --- | --- | --- |
| **DEAD** | `P0` | Single Canonical SQLite Schema for durable_v2_tasks (Schema Collision Bug) | Blood 0.0.25 | pkg/store/sql_durable.blood:30, pkg/store/group_commit.bloo… | — | — | — | sql_durable.blood creates durable_v2_tasks(task_json) while group_commit.blood creates durable_v2_tasks(phase_index, payload_json) on the same DB — silent no-s… |
| **DEAD** | `P0` | Shared TunnelRegistry / TerminalHub / EventHub Between HTTP/WS and QUIC Server | Blood 0.0.25 | apps/falq/main.blood:91, apps/falq/serve.blood:1 | — | — | — | apps/falq/main.blood:91-118 allocates isolated qreg, qterms, qhub for serve_quic_tunnels instead of sharing serve_falq's live registries — QUIC falq-node worke… |
| **PARTIAL** | `P1` | Blood 0.0.25 Native Batteries (@derive(sql.Row), @derive(http.Api), std.SecureMap, std.cli, pkg/jwt, pkg/color, pkg/semver) & apps/falq Slimming | Blood 0.0.25 | apps/falq/main.blood:1, pkg/store/store.blood:1 | — | — | scripts/audit_zero_legacy.mjs:1 | apps/falq still 105 files / 76k LOC / 43 deps; 245 manual ROUTE_* consts, 90 manual JsonWriter blocks, 233 unseeded Map.new vs 62 SecureMap, 120 blood lint adv… |
| **PARTIAL** | `P1` | Real 1,000-Seed SimHost (SQLite + pkg/kv + SimFsFaults), SimNetStore Partition Tests & FalqDb verify.Spec.linearizable | Blood 0.0.25 | pkg/store/falq_db.blood:1, pkg/durable/workflow_engine.bloo… | — | — | pkg/store/sim_crash_tests.blood:1, pkg/durable/wo… | sim_crash_tests.blood uses fake JSON files instead of real sql.sqlite.Open + kv.KvDb; 0 verify.Spec.linearizable proofs on FalqDb; 0 SimNetStore partition test… |

## 4. Cross-Cutting Adversarial Audits (Neon Medium `N1`, `N2`, `N3`)

### 4.1 `N1` — Contract, Schema, Route & RPC Drift Highlights

- **13 Live JSON Field-Name Breakages in Wave A–D (`orcaParity.ts` & `MobileWorkspaceExtras.tsx` vs Blood):**
  1. `review.attribution.get` (`orcaParity.ts:294-296` vs `review_annotations.blood:152-174`): always returns `ranges: []` (`file_path` is outer, not per-range).
  2. `review.attribution.record` (`orcaParity.ts:444-450` vs `review_annotations.blood:177-186`): sends `{ranges:[...]}` while Blood expects a flat record.
  3. `review.annotations.create` / `reanchor` / `sendBatch` (`orcaParity.ts:68-97,392-417` + `DiffAnnotationBar.tsx:194-202` vs `review_annotations.blood:35-141`): `anchor_snippet` vs `line_snippet`, `created_at` vs `created_at_ms`, `diff_patch`/`reanchored` vs `hunks`/`updated_count`, `sendBatch` omits `dispatch: true` and reads `sent_count`/`message_id` instead of `count`/`turn_id`.
  4. `worktrees.checkpoints` (`summary`/`updated_at` vs `comment`/`updated_at_ms`), `worktrees.cleanup` (0% field overlap), `worktrees.preservedBranches` (`cwd`/`commit_sha` vs `repo_path`/`head_sha`), `projects.multiRepo.createTaskFolder` (divergent schema), `worktrees.ports.list` (`process`/`cwd` vs `command`/`worktree_path`).
  5. `plugins.catalogs.add` / `install` & `extensions.panel.check` ALWAYS HTTP 400 (`url`/`entry_id`/`document` vs Blood `git_url`/`plugin_id`/`raw_json`).
  6. `search.sessions` ALWAYS returns `hits: []` on BOTH Web (`orcaParity.ts:680`) and Android (`MobileWorkspaceExtras.tsx:322-345`) because Blood returns `matches` + `machine_id` + `updated_at_ms`.
  7. `hibernation.sweep`, `diagnostics.hangReport`, `hosts.boundary.check` send ignored payload keys.
- **Deferred MCP `request_secret` Broken:** `orchestrator_catalog.blood:523` drifts (`enum: ["env","file","value"]`, drops `fields`/`description`/`url`/`placeholder`) and fails via `falq_tool_call`; `env`/`file` delivery modes are dead (always seals to vault).
- **Undocumented OpenAPI Routes:** **198 / 458** declared Blood HTTP routes are missing from `/openapi.json` (and therefore invisible to generated TS SDKs).
- **Tool Schema vs Handler Drift:** `schedule_tool_specs()` and `send_to_user` omitted from `builtin_tool_specs()`; `bash` `cache_key` undocumented in `tool_specs.blood`; `t3_thread_read` ignores `environmentId`/`itemId`/`textOffset`/`maxCharsPerItem`/`view: "activity"`; 6 `pull_request_*` + `watch_pull_request`/`unwatch_pull_request`/`ci_rerun` + `device_*` + `manage_task` + in-turn `schedule` tools missing.

### 4.2 `N2` — Fake-Done, Dead-Code & 8 Multi-Step User Journeys

| # | Multi-Step User Journey | Verdict | Exact Breakpoint (`file:line`) |
| ---: | --- | :---: | --- |
| 1 | Create thread → `/btw` side-chat → add to chat → read via `t3_thread_read` | **PARTIAL** | `orchestrator_core.blood:1621-1672` omits `side_chats`/live tool activity; `side-chats/promote` has 0 callers |
| 2 | Spawn subagent → background bash (`task-N`) → reactive wakeup → `manage_task` | **MISSING** | `pkg/agent/tools.blood:353-520` `bash` is purely synchronous; no `task-N`, `manage_task`, or `TimerCondition` |
| 3 | Move thread from Machine A → Machine B (with dirty git worktree + active turn) | **BROKEN** | `peerLinks.pairLink` always 400 (`serverAndPeers.ts:718`); handoff only appends 24 KiB text diff (`methods.ts:3291`), never cancels Machine A turn or starts continuation on Machine B |
| 4 | Workflow with `agent` + `ask` + `sleep` + crash-restart + replay | **BROKEN** | `serve.blood:914` has no `wf_runs` boot sweep; `agent:<step>` deferred hangs forever (`workflow_executor.blood:1563`); `wf_resolve_deferred` drops early signals (`workflow_store.blood:535`); `wf_claim_due_clocks` gated by `routines` (`serve.blood:207`); `WorkflowInbox.tsx` unmounted |
| 5 | PR create → `watch_pull_request` → CI fails → `ci_logs` → fix → `ci_rerun` | **PARTIAL** | `thread_pull_requests.watch_json` is dead (`store_pr.blood:154`); `watch_pull_request`, `ci_rerun`, and 6 `pull_request_*` MCP tools missing; `link_issue` MCP writes `falq_meta` instead of `thread_issue_links` |
| 6 | Live preview browser (`preview_click`/`type`/`console`/`network`) + Design Mode | **MISSING** | `preview/sessions` is metadata-only CRUD (`wave3_routes.blood`); zero CDP/Playwright driver; `html_preview` has arbitrary path-read vulnerability (`orchestrator_catalog.blood:1600`) |
| 7 | Hit usage limit → auto-resume at reset / snooze → compaction override → reload | **BROKEN** | `maybe_compact_thread` runs sync outside `fx.turns` so `/compaction/override` is a fake cancel (`api.blood:833`, `limit_recovery.blood:578`); `thread_snapshot.blood` omits `limit_recovery` and `client.getLimitRecovery` has 0 callers |
| 8 | Install plugin → live declarative panel + reactive `usePreference` + `gruvbox` theme (Web + Android) | **BROKEN** | `defineFalqPlugin` throws in Web `loader.ts:155` & Android `mobileExtensions.ts:665`; `panelTabs.tsx:39` checks `root`/`nodes` instead of `body`/`children`; `sources/install` skips Bun hot-reload; `gruvbox` returns `ok:true` with no bundled palette; Android `LocalMirror` uses relative `"falq_local_mirror.db"` |

**Dead / Unwired Modules Caught by `N2`:**
- `apps/falq/namespace_router.blood` (result discarded — theater wiring)
- `POST /api/v1/threads/{id}/side-chats/{side_id}/promote` (0 callers, 0 tests)
- `GET /api/v1/projects/directory-status` & `POST /api/v1/projects/recover-directory` (0 callers, 0 tests)
- `web/apps/web/src/components/workflows/WorkflowInbox.tsx` & `WorkflowDefinitionEditor.tsx` (test-only, unmounted in live app)
- `web/packages/component-fixtures` (0 live callers)
- `web/apps/mobile-nitro/src/cloud/config.ts` & 7 other files still shipping live Clerk key + `https://relay.t3.codes`

### 4.3 `N3` — Blood `0.0.25` Maximalism, Performance, Storage & Formal Verification

| Area | Current Measured Reality | Target Fix (Zero-Legacy + Blood `0.0.25`) |
| --- | --- | --- |
| SQLite Schema Integrity | **P0 Collision:** `durable_v2_tasks` defined with incompatible columns in `pkg/store/sql_durable.blood:30` vs `pkg/store/group_commit.blood:161` | Unify onto one canonical schema + keep `sql_schema_collisions` invariant in `audit_parity.mjs` |
| QUIC Tunnel Hub | **P0 Bug:** `apps/falq/main.blood:91-118` creates isolated `qreg`/`qterms`/`qhub` + `LiveFanout.None` | Share `serve_falq`'s live `TunnelRegistry`, `TerminalHubState`, `EventHubState` |
| `apps/falq/` Monolith | **106 non-test files · 76,246 LOC · 43 deps** | Extract Ring-2 packages (`pkg/workflows`, `pkg/scm`, `pkg/devices`, `pkg/ext`, `pkg/protocol`, `pkg/mcp`) → `<= 14` files / `<= 5,000` LOC / `<= 12` deps |
| Manual HTTP/JSON/SQL Boilerplate | `245` manual `ROUTE_*` consts, `90` `std.json.Writer.new()` blocks, `28` `fn decode_*` in `pkg/store/` | Replace with `@derive(http.Api)`, `@derive(std.Json, std.JsonSchema)`, `@derive(sql.Row)`, `std.cli` |
| HashDoS & Lint Hygiene | `168` unseeded `Map.new` vs `52` `SecureMap`; `120` `blood lint` advice items (`102` `unused_needs`, `10` `lex_stutter_type`, `6` `banned_knob_name`, `2` `needless_clone`) | Migrate untrusted-key maps to `std.SecureMap`; burn lint advice to `0` |
| Latency & Disk Traps | `3` `wire_rev(std.json.encode(...))` double-encodes; `thread_snapshot.blood` full-table `list_incomplete_turns` + 10 sequential diffs; `project_ops.blood:401` 600s sync `/bin/cp -a`; no background `Sqlite.wal_checkpoint_mode(.Truncate)` | Eliminate double-encode, index incomplete turns, async/COW copy, periodic WAL truncate |
| Native Blood `0.0.25` Batteries | Underutilized: `pkg/mcp`, `pkg/jwt`, `pkg/color`, `pkg/semver`, `pkg/time`, `pkg/schedule`, `pkg/git`, `pkg/cache`, `std.cli`, `http.tls`, `http.h3`, `msgpack` | Adopt across Waves D–E (user approved full Blood `0.0.25` stdlib/pkg adoption) |
| Formal Verification & Simulation | `sim_crash_tests.blood` mocks JSON files instead of real `sql.sqlite.Open` + `kv.KvDb`; `0` `verify.Spec.linearizable` on `FalqDb`; `0` `SimNetStore` partition tests; `0` `BunHostMux` proofs | Wave H: real 1,000-seed `SimHost` (`sql.sqlite.Open` + `kv.KvDb` + `SimFsFaults`), `SimNetStore` partitions, `FalqDb` linearizability, `BunHostMux` DPOR |

## 5. Vertical-Slice Execution Plan (Closing Every P0/P1 Gap)

1. **Active Parallel Waves D1 / D2 / F / G (In-Flight Worktrees):**
   - `WT-D1`: Extract `pkg/workflows`, `pkg/scm`, `pkg/devices` (`0` `.Env` caps, `pkg/schedule`, `pkg/time`, `pkg/cache`, `pkg/git`, `pkg/semver`).
   - `WT-D2`: Unify `pkg/ext` (`pkg/color` WCAG, `pkg/semver`) + official Blood `pkg/mcp` server + `pkg/falq-core-cabi` (`--emit-header`).
   - `WT-F`: OpenAPI 3.1 → TS SDK codegen (`scripts/gen_ts_sdk.mjs`), `?encoding=pack`, slim `client-runtime/src/falq/**` (`<= 7,500` LOC).
   - `WT-G`: Unified `@falq/client-runtime/plugins` kernel (`<= 6,500` LOC), unified `definePlugin` + Roam tokens, 4 mobile WS listeners, Stage 6 Playwright E2E.
2. **P0 Vertical-Slice Hardening Wave (Immediately After D/F/G Merge):**
   - **Slice 1 (Kernel & Transport):** Unify `durable_v2_tasks` schema; share live `TunnelRegistry`/`TerminalHub`/`EventHub` with `serve_quic_tunnels`; fix `maybe_compact_thread` real `CancelFlag` cancellation + `thread_snapshot` `limit_recovery` hydration.
   - **Slice 2 (Wire Contracts & Web/Android Parity):** Fix all 13 `orcaParity.ts` / `MobileWorkspaceExtras.tsx` / `DiffAnnotationBar.tsx` / `peerLinks.pairLink` / `device.*` mismatches; align `panelTabs.tsx` to `body`/`children`; mount `WorkflowInbox` & `WorkflowDefinitionEditor`; fix Android `LocalMirror` `filesDir` path + `blood_thread_enter`/`leave` + strip all 8 Clerk/T3-cloud files.
   - **Slice 3 (Workflow Durability & Replay):** Boot recovery sweep for `running`/`compensating` `wf_runs`; resolve `agent:<step>` deferred on `settle_turn`; upsert early signals in `wf_resolve_deferred`; ungate `wf_claim_due_clocks` from `routines`; fix `subworkflow` & `Idempotent`/`AtMostOnce` replay guards.
   - **Slice 4 (Agent Core, Background Tasks, Git/PR, Secrets, Preview & Plugins):** Full `t3_thread_read` (`environmentId`, `view: "activity"`, `side_chats`, `itemId`/`textOffset`/`maxCharsPerItem`); auto-backgrounding `bash` (`task-N`, `WaitMsBeforeAsync`, `IsDaemon`) + `manage_task` + in-turn `schedule` (`TimerCondition`); fix `link_issue` SQLite split-brain + live `watch_pull_request`/`ci_rerun`/PR MCP tools + real git-patch cross-machine handoff; confine `html_preview` path + real `GET /api/v1/secrets/check` + `request_secret` `env`/`file` delivery; persist `fx.plugin_schemas`, hot-reload on `sources/install`, bundle `gruvbox` palette; wire live CDP preview browser controller.
3. **Wave E (Monolith Elimination & 100% OpenAPI Coverage):**
   - Wire `pkg/protocol/openapi_schema.blood` covering all 458 routes (`0` undocumented), replace manual `ROUTE_*`/JSON/`decode_*` with Blood derives, migrate untrusted `Map.new` to `SecureMap`, burn `blood lint` advice to `0`, shrink `apps/falq` to `<= 5,000` LOC.
4. **Wave H (Real Simulation, Formal Verification & Final Council):**
   - Real 1,000-seed `SimHost` (`sql.sqlite.Open` + `kv.KvDb` + `SimFsFaults`), `SimNetStore` partitions, `FalqDb` `verify.Spec.linearizable`, `blood bench -O3`, ThinLTO `./bin/falq`, restart `:4243`, pass `audit_parity.mjs --strict` + `audit_zero_legacy.mjs --final` + 6-stage `verify_all.sh` + 3-reviewer Council Round 5 (`>= 9.0/10`).

