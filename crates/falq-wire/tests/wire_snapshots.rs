//! Deterministic `sonic-rs` round-trip tests and inline `insta` JSON snapshots for `falq-wire`.

use std::fmt::Debug;

use falq_wire::{
    AcpAgentDto, AcpSearchResultDto, AuthAccessSnapshotDto, AuthAccessStreamEventDto, ClientMsg,
    DiffSourceDto, IssueListResultDto, LaunchThreadResultDto, OkResult, ProjectFileReadResultDto,
    ProjectsListEntriesResultDto, PullRequestListResultDto, ReviewDiffPreviewResult,
    ServerConfigSnapshotDto, ServerConfigStreamEventDto, ServerLifecycleEventDto, ServerMsg,
    ServerProviderDto, ServerProviderModelDto, ServerSettingsDto, TerminalClearInput,
    TerminalCloseInput, TerminalMetadataDto, TerminalOpenInput, TerminalOpenResultDto,
    TerminalResizeInput, TerminalWriteInput, ThreadDispatchResult, ThreadLaunchInput,
    ThreadModelSelectionDto, ThreadProjectionDto, ThreadShellDto, UsageSnapshotDto, VcsBranchDto,
    VcsStatusDto, WireRpcError, WorkflowListResult,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

fn assert_sonic_roundtrip<T>(value: &T) -> Result<(), Box<dyn std::error::Error>>
where
    T: Serialize + DeserializeOwned + PartialEq + Debug,
{
    let encoded = sonic_rs::to_string(value)?;
    let decoded: T = sonic_rs::from_str(&encoded)?;
    assert_eq!(&decoded, value);
    Ok(())
}

fn sample_acp_agent() -> AcpAgentDto {
    AcpAgentDto {
        id: "codex".to_owned(),
        name: "Codex".to_owned(),
        version: "1.0.0".to_owned(),
        description: "Coding agent".to_owned(),
        authors: vec!["OpenAI".to_owned()],
        license: Some("MIT".to_owned()),
        website: Some("https://example.com".to_owned()),
        repository: None,
        icon: None,
        distribution: "npx".to_owned(),
        integrity: "registry".to_owned(),
    }
}

fn sample_provider_model() -> ServerProviderModelDto {
    ServerProviderModelDto {
        slug: "codex/default".to_owned(),
        name: "Codex Default".to_owned(),
        short_name: Some("Default".to_owned()),
        sub_provider: Some("openai".to_owned()),
        is_custom: false,
        is_default: Some(true),
        is_legacy: None,
        capabilities: Some(serde_json::json!({ "tools": true })),
    }
}

fn sample_provider() -> ServerProviderDto {
    ServerProviderDto {
        instance_id: "codex".to_owned(),
        driver: "codex".to_owned(),
        display_name: Some("Codex".to_owned()),
        enabled: true,
        installed: true,
        version: Some("1.2.3".to_owned()),
        status: "ready".to_owned(),
        auth: serde_json::json!({ "state": "authenticated" }),
        checked_at: "2026-01-01T00:00:00Z".to_owned(),
        message: None,
        models: vec![sample_provider_model()],
        slash_commands: vec![],
        skills: vec![],
    }
}

fn sample_server_config() -> ServerConfigSnapshotDto {
    ServerConfigSnapshotDto {
        environment: serde_json::json!({ "environmentId": "env-1" }),
        auth: serde_json::json!({ "mode": "local" }),
        cwd: "/repo".to_owned(),
        hostname: Some("localhost".to_owned()),
        home_directory: Some("/home/user".to_owned()),
        keybindings_config_path: "/home/user/.config/falq/keybindings.json".to_owned(),
        keybindings: vec![],
        issues: vec![],
        providers: vec![sample_provider()],
        available_editors: vec!["vscode".to_owned()],
        observability: serde_json::json!({ "tier": "standard" }),
        settings: serde_json::json!({ "defaultRuntimeMode": "full-access" }),
    }
}

fn sample_model_selection() -> ThreadModelSelectionDto {
    ThreadModelSelectionDto {
        model: "opencode/big-pickle".to_owned(),
        provider_instance_id: Some("opencode".to_owned()),
        effort: Some("medium".to_owned()),
    }
}

fn sample_thread_shell() -> ThreadShellDto {
    ThreadShellDto {
        id: "thr-1".to_owned(),
        project_id: "default".to_owned(),
        title: "Wire snapshot".to_owned(),
        provider_instance_id: "opencode".to_owned(),
        model_selection: sample_model_selection(),
        runtime_mode: "full-access".to_owned(),
        interaction_mode: "default".to_owned(),
        branch: Some("main".to_owned()),
        worktree_path: None,
        created_at: "2026-01-01T00:00:00Z".to_owned(),
        updated_at: "2026-01-01T00:00:01Z".to_owned(),
        archived_at: None,
        deleted_at: None,
    }
}

#[test]
fn sonic_roundtrip_all_wire_dtos() -> Result<(), Box<dyn std::error::Error>> {
    // Protocol envelopes
    assert_sonic_roundtrip(&ClientMsg::Call {
        id: "req-1".to_owned(),
        method: "server.getConfig".to_owned(),
        params: serde_json::json!({ "compact": true }),
    })?;
    assert_sonic_roundtrip(&ClientMsg::Subscribe {
        id: "sub-1".to_owned(),
        method: "subscribeServerConfig".to_owned(),
        params: serde_json::json!({}),
        epoch: Some("ep-1".to_owned()),
        offset: Some(7),
    })?;
    assert_sonic_roundtrip(&ClientMsg::Unsubscribe {
        id: "sub-1".to_owned(),
    })?;
    assert_sonic_roundtrip(&ClientMsg::Ping)?;

    let wire_err = WireRpcError::server("invalid_request", "bad input");
    assert_sonic_roundtrip(&wire_err)?;
    assert_sonic_roundtrip(&ServerMsg::Reply {
        id: "req-1".to_owned(),
        value: serde_json::json!({ "ok": true }),
    })?;
    assert_sonic_roundtrip(&ServerMsg::Event {
        id: "sub-1".to_owned(),
        value: serde_json::json!({ "seq": 1 }),
        epoch: Some("ep-1".to_owned()),
        offset: Some(1),
    })?;
    assert_sonic_roundtrip(&ServerMsg::End {
        id: "sub-1".to_owned(),
    })?;
    assert_sonic_roundtrip(&ServerMsg::Error {
        id: "req-1".to_owned(),
        error: wire_err,
    })?;
    assert_sonic_roundtrip(&ServerMsg::Pong)?;

    // Existing DTOs
    let agent = sample_acp_agent();
    assert_sonic_roundtrip(&agent)?;
    assert_sonic_roundtrip(&AcpSearchResultDto {
        agents: vec![agent],
    })?;

    let auth_snapshot = AuthAccessSnapshotDto {
        pairing_links: vec![],
        client_sessions: vec![serde_json::json!({ "id": "sess-1" })],
        connect_devices: Some(vec![]),
    };
    assert_sonic_roundtrip(&auth_snapshot)?;
    assert_sonic_roundtrip(&AuthAccessStreamEventDto {
        version: 1,
        revision: 4,
        r#type: "snapshot".to_owned(),
        payload: auth_snapshot,
    })?;

    let model = sample_provider_model();
    assert_sonic_roundtrip(&model)?;
    let provider = sample_provider();
    assert_sonic_roundtrip(&provider)?;
    let server_cfg = sample_server_config();
    assert_sonic_roundtrip(&server_cfg)?;
    assert_sonic_roundtrip(&ServerConfigStreamEventDto {
        version: 1,
        r#type: "snapshot".to_owned(),
        payload: None,
        config: Some(server_cfg),
    })?;
    assert_sonic_roundtrip(&ServerLifecycleEventDto {
        version: 1,
        sequence: 9,
        r#type: "welcome".to_owned(),
        payload: serde_json::json!({ "environmentId": "env-1" }),
    })?;

    assert_sonic_roundtrip(&sample_model_selection())?;
    let shell = sample_thread_shell();
    assert_sonic_roundtrip(&shell)?;
    assert_sonic_roundtrip(&ThreadProjectionDto {
        thread: shell,
        runs: vec![],
        attempts: vec![],
        nodes: vec![],
        subagents: vec![],
        provider_sessions: vec![],
        provider_threads: vec![],
        provider_turns: vec![],
        runtime_requests: vec![],
        messages: vec![],
        plans: vec![],
        turn_items: vec![],
        checkpoint_scopes: vec![],
        checkpoints: vec![],
        context_handoffs: vec![],
        context_transfers: vec![],
        visible_turn_items: vec![],
        updated_at: "2026-01-01T00:00:01Z".to_owned(),
    })?;
    assert_sonic_roundtrip(&LaunchThreadResultDto {
        thread_id: "thr-1".to_owned(),
        projection: serde_json::json!({ "id": "thr-1" }),
    })?;
    assert_sonic_roundtrip(&PullRequestListResultDto {
        pull_requests: vec![],
        viewers: serde_json::json!({}),
        accounts: vec![],
        warnings: vec![],
    })?;
    assert_sonic_roundtrip(&IssueListResultDto {
        issues: vec![],
        viewers: serde_json::json!({}),
        accounts: vec![],
        warnings: vec![],
    })?;
    assert_sonic_roundtrip(&UsageSnapshotDto {
        contract_version: 1,
        read_at: "2026-01-01T00:00:00Z".to_owned(),
        time_zone: "UTC".to_owned(),
        since_day: "2026-01-01".to_owned(),
        until_day: "2026-01-01".to_owned(),
        buckets: vec![],
        sources: vec![],
        pricing: serde_json::json!({}),
        scan_duration_ms: 12,
        revision: Some("rev-1".to_owned()),
        not_modified: Some(false),
    })?;
    assert_sonic_roundtrip(&TerminalOpenResultDto {
        thread_id: "thr-1".to_owned(),
        terminal_id: "term-1".to_owned(),
        cwd: "/repo".to_owned(),
        worktree_path: None,
        status: "running".to_owned(),
        pid: Some(1234),
        history: String::new(),
        exit_code: None,
        exit_signal: None,
        label: "Terminal 1".to_owned(),
        updated_at: "2026-01-01T00:00:00Z".to_owned(),
        sequence: Some(1),
        cols: Some(80),
        rows: Some(24),
    })?;
    assert_sonic_roundtrip(&TerminalMetadataDto {
        thread_id: "thr-1".to_owned(),
        terminal_id: "term-1".to_owned(),
        cwd: "/repo".to_owned(),
        worktree_path: None,
        status: "running".to_owned(),
        pid: Some(1234),
        exit_code: None,
        exit_signal: None,
        has_running_subprocess: true,
        label: "Terminal 1".to_owned(),
        updated_at: "2026-01-01T00:00:00Z".to_owned(),
    })?;
    assert_sonic_roundtrip(&VcsStatusDto {
        is_repo: true,
        has_primary_remote: true,
        is_default_ref: true,
        ref_name: Some("main".to_owned()),
        head_sha: Some("abc123".to_owned()),
        has_working_tree_changes: false,
        working_tree: serde_json::json!({ "clean": true }),
        has_upstream: true,
        ahead_count: 0,
        behind_count: 0,
        pr: None,
    })?;
    assert_sonic_roundtrip(&VcsBranchDto {
        ref_name: Some("main".to_owned()),
        is_repo: Some(true),
    })?;
    assert_sonic_roundtrip(&ProjectsListEntriesResultDto {
        entries: vec![serde_json::json!({ "path": "Cargo.toml", "kind": "file" })],
        truncated: false,
    })?;
    assert_sonic_roundtrip(&ProjectFileReadResultDto {
        relative_path: "Cargo.toml".to_owned(),
        contents: "[workspace]\n".to_owned(),
        byte_length: 12,
        truncated: false,
        exists: Some(true),
        read_only: Some(false),
    })?;

    // Wave 1 & Wave 4 typed DTOs
    assert_sonic_roundtrip(&OkResult { ok: true })?;
    assert_sonic_roundtrip(&ServerSettingsDto {
        default_runtime_mode: "full-access".to_owned(),
        background_activity_profile: "balanced".to_owned(),
        sidebar_auto_settle_after_days: 14,
        snooze_presets: vec![serde_json::json!({ "id": "1h", "minutes": 60 })],
        storage_cleanup: serde_json::json!({ "worktreeKeepWhen": "uncommitted-changes" }),
        default_editor: Some("vscode".to_owned()),
        telemetry_tier: Some("standard".to_owned()),
    })?;
    assert_sonic_roundtrip(&TerminalOpenInput {
        thread_id: "thr-1".to_owned(),
        cwd: "/repo".to_owned(),
        terminal_id: Some("term-1".to_owned()),
        worktree_path: None,
        label: Some("Shell".to_owned()),
        cols: Some(80),
        rows: Some(24),
    })?;
    assert_sonic_roundtrip(&TerminalWriteInput {
        thread_id: "thr-1".to_owned(),
        terminal_id: "term-1".to_owned(),
        data: "echo ok\n".to_owned(),
    })?;
    assert_sonic_roundtrip(&TerminalResizeInput {
        thread_id: "thr-1".to_owned(),
        terminal_id: "term-1".to_owned(),
        cols: 120,
        rows: 40,
    })?;
    assert_sonic_roundtrip(&TerminalCloseInput {
        thread_id: "thr-1".to_owned(),
        terminal_id: "term-1".to_owned(),
        delete_history: Some(false),
    })?;
    assert_sonic_roundtrip(&TerminalClearInput {
        thread_id: "thr-1".to_owned(),
        terminal_id: "term-1".to_owned(),
    })?;
    let diff_source = DiffSourceDto {
        kind: "workingTree".to_owned(),
        base_ref: Some("main".to_owned()),
        head_ref: None,
        commit_sha: None,
    };
    assert_sonic_roundtrip(&diff_source)?;
    assert_sonic_roundtrip(&ReviewDiffPreviewResult {
        cwd: "/repo".to_owned(),
        source: diff_source,
        files: vec![],
        truncated: false,
        summary: Some(serde_json::json!({ "additions": 0, "deletions": 0 })),
    })?;
    assert_sonic_roundtrip(&ThreadLaunchInput {
        command_id: Some("cmd-1".to_owned()),
        project_id: Some("default".to_owned()),
        title: "New thread".to_owned(),
        cwd: "/repo".to_owned(),
        model_selection: Some(sample_model_selection()),
        runtime_mode: Some("full-access".to_owned()),
        interaction_mode: Some("default".to_owned()),
        branch: Some("main".to_owned()),
    })?;
    assert_sonic_roundtrip(&ThreadDispatchResult {
        thread_id: "thr-1".to_owned(),
        sequence: 42,
        command_id: Some("cmd-1".to_owned()),
        accepted: Some(true),
    })?;
    assert_sonic_roundtrip(&WorkflowListResult {
        workflows: vec![],
        total: 0,
        next_cursor: None,
    })?;

    Ok(())
}

#[test]
fn wire_inline_json_snapshots() {
    insta::assert_json_snapshot!(
        OkResult { ok: true },
        @r#"
        {
          "ok": true
        }
        "#
    );

    insta::assert_json_snapshot!(
        ServerSettingsDto {
            default_runtime_mode: "full-access".to_owned(),
            background_activity_profile: "balanced".to_owned(),
            sidebar_auto_settle_after_days: 14,
            snooze_presets: vec![serde_json::json!({ "id": "1h", "minutes": 60 })],
            storage_cleanup: serde_json::json!({ "worktreeKeepWhen": "uncommitted-changes" }),
            default_editor: Some("vscode".to_owned()),
            telemetry_tier: None,
        },
        @r#"
        {
          "defaultRuntimeMode": "full-access",
          "backgroundActivityProfile": "balanced",
          "sidebarAutoSettleAfterDays": 14,
          "snoozePresets": [
            {
              "id": "1h",
              "minutes": 60
            }
          ],
          "storageCleanup": {
            "worktreeKeepWhen": "uncommitted-changes"
          },
          "defaultEditor": "vscode"
        }
        "#
    );

    insta::assert_json_snapshot!(
        TerminalOpenInput {
            thread_id: "thr-1".to_owned(),
            cwd: "/repo".to_owned(),
            terminal_id: Some("term-1".to_owned()),
            worktree_path: None,
            label: Some("Shell".to_owned()),
            cols: Some(80),
            rows: Some(24),
        },
        @r#"
        {
          "threadId": "thr-1",
          "cwd": "/repo",
          "terminalId": "term-1",
          "label": "Shell",
          "cols": 80,
          "rows": 24
        }
        "#
    );

    insta::assert_json_snapshot!(
        TerminalWriteInput {
            thread_id: "thr-1".to_owned(),
            terminal_id: "term-1".to_owned(),
            data: "echo ok\n".to_owned(),
        },
        @r#"
        {
          "threadId": "thr-1",
          "terminalId": "term-1",
          "data": "echo ok\n"
        }
        "#
    );

    insta::assert_json_snapshot!(
        TerminalResizeInput {
            thread_id: "thr-1".to_owned(),
            terminal_id: "term-1".to_owned(),
            cols: 120,
            rows: 40,
        },
        @r#"
        {
          "threadId": "thr-1",
          "terminalId": "term-1",
          "cols": 120,
          "rows": 40
        }
        "#
    );

    insta::assert_json_snapshot!(
        TerminalCloseInput {
            thread_id: "thr-1".to_owned(),
            terminal_id: "term-1".to_owned(),
            delete_history: Some(false),
        },
        @r#"
        {
          "threadId": "thr-1",
          "terminalId": "term-1",
          "deleteHistory": false
        }
        "#
    );

    insta::assert_json_snapshot!(
        TerminalClearInput {
            thread_id: "thr-1".to_owned(),
            terminal_id: "term-1".to_owned(),
        },
        @r#"
        {
          "threadId": "thr-1",
          "terminalId": "term-1"
        }
        "#
    );

    insta::assert_json_snapshot!(
        ReviewDiffPreviewResult {
            cwd: "/repo".to_owned(),
            source: DiffSourceDto {
                kind: "workingTree".to_owned(),
                base_ref: Some("main".to_owned()),
                head_ref: None,
                commit_sha: None,
            },
            files: vec![],
            truncated: false,
            summary: None,
        },
        @r#"
        {
          "cwd": "/repo",
          "source": {
            "kind": "workingTree",
            "baseRef": "main"
          },
          "files": [],
          "truncated": false
        }
        "#
    );

    insta::assert_json_snapshot!(
        ThreadLaunchInput {
            command_id: Some("cmd-1".to_owned()),
            project_id: Some("default".to_owned()),
            title: "New thread".to_owned(),
            cwd: "/repo".to_owned(),
            model_selection: Some(sample_model_selection()),
            runtime_mode: Some("full-access".to_owned()),
            interaction_mode: Some("default".to_owned()),
            branch: None,
        },
        @r#"
        {
          "commandId": "cmd-1",
          "projectId": "default",
          "title": "New thread",
          "cwd": "/repo",
          "modelSelection": {
            "model": "opencode/big-pickle",
            "providerInstanceId": "opencode",
            "effort": "medium"
          },
          "runtimeMode": "full-access",
          "interactionMode": "default"
        }
        "#
    );

    insta::assert_json_snapshot!(
        ThreadDispatchResult {
            thread_id: "thr-1".to_owned(),
            sequence: 42,
            command_id: Some("cmd-1".to_owned()),
            accepted: Some(true),
        },
        @r#"
        {
          "threadId": "thr-1",
          "sequence": 42,
          "commandId": "cmd-1",
          "accepted": true
        }
        "#
    );

    insta::assert_json_snapshot!(
        WorkflowListResult {
            workflows: vec![],
            total: 0,
            next_cursor: None,
        },
        @r#"
        {
          "workflows": [],
          "total": 0
        }
        "#
    );
}
