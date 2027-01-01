//! Layer 2A: Orchestration V2 Engine (`falq-orchestration`).
//!
//! 100% T3 Code Parity++ with zero plugins:
//! - 12 normalized SQLite tables (`init_schema(&Store)`)
//! - 60 client commands + 23 internal commands + 51 domain event tags
//! - Exhaustive match dispatch under `falq-durable` `exclusive("thread:<id>")` + `step_with_tx`
//! - Idempotent command receipts, transactional outbox, optimistic concurrency (`expected_seq`)
//! - Delegation trees, monotonic `RuntimeMode`/`InteractionMode` clamping, live `WorkState`
//! - Side-Chat (`/btw` fork + `merge_back`), checkpoints, auto-settle, FTS5 search, auto-title
//! - Live `falq-realtime::Hub` publishing on `"shell"` and `"thread:<id>"`

#![forbid(unsafe_code)]

pub mod commands;
pub mod error;
pub mod events;
pub mod goal;
pub mod projections;
pub mod schema;
pub mod service;
pub mod text_gen;
pub mod transcript;
pub mod turn_runner;
pub mod voice;

pub use commands::{
    DispatchMode, DispatchModeLimit, InternalCommand, ModeLimitAxis, OrchestrationCommand,
    OrchestrationCommandEnvelope, RuntimeModeCeiling, exceeded_dispatch_mode_limit,
    narrow_to_ceiling,
};
pub use error::OrchestrationError;
pub use events::{OrchestrationEvent, OrchestrationEventTag, WorkState};
pub use goal::{GoalPursuitRecord, GoalStatus};
pub use projections::{
    AgentFeedbackRecord, AgentSessionRecord, AttachmentClaimRecord, CheckpointRecord,
    CommandOutcome, DelegatedTaskRecord, HandoffRecord, ProjectRecord, SearchHit, SideChatRecord,
    ThreadFamily, ThreadProjection, ThreadRecord, TurnItemRecord, TurnRecord, build_fts5_query,
    compute_work_state, generate_auto_title, is_auto_settle_eligible, is_placeholder_thread_title,
    placeholder_thread_title,
};
pub use schema::{ORCHESTRATION_SCHEMA_SQL, init_schema};
pub use service::OrchestrationService;
pub use text_gen::TextGenerator;
pub use transcript::{
    OPENING_TAIL_LIMIT, TranscriptFrame, TranscriptOpeningTail, TranscriptPart,
    apply_transcript_frame, encode_transcript_frame, opening_tail, opening_tail_with_limit,
};
pub use turn_runner::{
    ApprovalDecision, DEFAULT_IDLE_TIMEOUT, DEFAULT_STARTUP_TIMEOUT, DurableTurnRequest,
    DurableTurnRunner, ExtractedChunk, PooledTurnStream, TurnCommandSpec, append_extracted_chunk,
    build_canonical_shell_snapshot, build_canonical_thread_projection, extract_text_from_line,
    publish_live_snapshots,
};
pub use voice::{clean_transcript, is_attachment_placeholder};

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use falq_durable::Kernel;
    use falq_realtime::Hub;
    use falq_store::{Store, StoreOptions};
    use falq_types::{CommandId, InteractionMode, RuntimeMode, ThreadId};
    use strum::EnumCount;
    use ts_rs::TS;

    use super::*;

    async fn setup() -> (Arc<Store>, Arc<Hub>, OrchestrationService) {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        // Verify idempotency of init_schema.
        init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let svc = OrchestrationService::new(store, kernel, Arc::clone(&hub));
        (svc_store(&svc), hub, svc)
    }

    fn svc_store(_svc: &OrchestrationService) -> Arc<Store> {
        Store::open(StoreOptions::default()).unwrap()
    }

    #[test]
    fn exact_contract_counts_and_ts_exports() {
        assert_eq!(OrchestrationCommand::COUNT, 60);
        assert_eq!(InternalCommand::COUNT, 23);
        const { assert!(OrchestrationEventTag::COUNT >= 50) };
        assert_eq!(DispatchMode::COUNT, 5);

        let cfg = ts_rs::Config::default();
        assert!(OrchestrationCommand::decl(&cfg).contains("message.dispatch"));
        assert!(InternalCommand::decl(&cfg).contains("thread.workspace.move"));
        assert!(OrchestrationEventTag::decl(&cfg).contains("work_state.updated"));
    }

    #[tokio::test]
    async fn command_idempotency_cas_conflict_and_realtime_publish() {
        let (_, hub, svc) = setup().await;
        let tid = ThreadId::from("thr_orch_1");
        let shell_sub = hub.subscribe_topic(&falq_types::StreamTopic::OrchestrationShell, None, None);
        let thread_topic = falq_types::StreamTopic::OrchestrationThread {
            thread_id: "thr_orch_1".to_owned(),
        };
        let thread_sub = hub.subscribe_topic(&thread_topic, None, None);

        let cmd_id = CommandId::from("cmd_create_1");
        let env = OrchestrationCommandEnvelope {
            command_id: cmd_id.clone(),
            thread_id: Some(tid.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::ThreadCreate {
                thread_id: Some(tid.clone()),
                project_id: None,
                parent_thread_id: None,
                role: None,
                target: None,
                title: None,
                runtime_mode: Some(RuntimeMode::Auto),
                interaction_mode: Some(InteractionMode::Plan),
                provider_id: Some("anthropic".into()),
                model_id: Some("claude-sonnet".into()),
                workspace_path: Some("/repo".into()),
                branch_name: Some("main".into()),
                worktree_path: None,
                initial_prompt: Some("please fix the sqlite wal checkpoint bug".into()),
            },
        };
        let out1 = svc.dispatch_command(env.clone()).await.unwrap();
        assert!(!out1.replayed);
        assert_eq!(out1.seq, 1);

        // Duplicate command_id replays cleanly without mutating state.
        let out2 = svc.dispatch_command(env).await.unwrap();
        assert!(out2.replayed);
        assert_eq!(out2.seq, 1);

        // Optimistic concurrency conflict when expected_seq is stale.
        let err = svc
            .dispatch_command(OrchestrationCommandEnvelope {
                command_id: CommandId::from("cmd_stale_pin"),
                thread_id: Some(tid.clone()),
                expected_seq: Some(99),
                mode_limit: None,
                command: OrchestrationCommand::ThreadPin {
                    thread_id: tid.clone(),
                },
            })
            .await;
        assert!(err.is_err());

        // Hub received live frames on both shell and thread:<id>.
        let after_shell = hub.subscribe_topic(
            &falq_types::StreamTopic::OrchestrationShell,
            Some(&shell_sub.epoch),
            Some(0),
        );
        let after_thread = hub.subscribe_topic(&thread_topic, Some(&thread_sub.epoch), Some(0));
        assert!(!after_shell.replay.is_empty());
        assert!(!after_thread.replay.is_empty());

        let proj = svc.get_thread_projection("thr_orch_1").await.unwrap();
        assert_eq!(proj.thread.title, "Fix the sqlite wal checkpoint bug");
        assert_eq!(proj.thread.interaction_mode, InteractionMode::Plan);
    }

    #[tokio::test]
    async fn delegation_clamping_live_work_state_and_side_chat() {
        let (_, _, svc) = setup().await;
        let parent = ThreadId::from("thr_parent");
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("cmd_p_create"),
            thread_id: Some(parent.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::ThreadCreate {
                thread_id: Some(parent.clone()),
                project_id: None,
                parent_thread_id: None,
                role: None,
                target: None,
                title: Some("Parent".into()),
                runtime_mode: Some(RuntimeMode::ApprovalRequired),
                interaction_mode: Some(InteractionMode::Plan),
                provider_id: None,
                model_id: None,
                workspace_path: None,
                branch_name: None,
                worktree_path: None,
                initial_prompt: None,
            },
        })
        .await
        .unwrap();

        // Delegated child requests FullAccess + Default, MUST be clamped to parent's ApprovalRequired + Plan.
        let child = ThreadId::from("thr_child");
        let del = svc
            .dispatch_command(OrchestrationCommandEnvelope {
                command_id: CommandId::from("cmd_delegate"),
                thread_id: Some(parent.clone()),
                expected_seq: None,
                mode_limit: None,
                command: OrchestrationCommand::DelegatedTaskRequest {
                    parent_thread_id: parent.clone(),
                    child_thread_id: Some(child.clone()),
                    role: "builder".into(),
                    target: "local".into(),
                    prompt: "build crate".into(),
                    wake_policy: None,
                    runtime_mode: Some(RuntimeMode::FullAccess),
                    interaction_mode: Some(InteractionMode::Default),
                },
            })
            .await
            .unwrap();
        assert_eq!(del.work_state, WorkState::WaitingForChildren);

        let child_proj = svc.get_thread_projection("thr_child").await.unwrap();
        assert_eq!(child_proj.thread.runtime_mode, RuntimeMode::ApprovalRequired);
        assert_eq!(child_proj.thread.interaction_mode, InteractionMode::Plan);

        // Mode limit refuses loosening above caller ceiling.
        let refused = svc
            .dispatch_command(OrchestrationCommandEnvelope {
                command_id: CommandId::from("cmd_refuse_rt"),
                thread_id: Some(parent.clone()),
                expected_seq: None,
                mode_limit: Some(DispatchModeLimit {
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Plan,
                }),
                command: OrchestrationCommand::ThreadRuntimeModeSet {
                    thread_id: parent.clone(),
                    runtime_mode: RuntimeMode::FullAccess,
                },
            })
            .await;
        assert!(matches!(
            refused,
            Err(OrchestrationError::RuntimeModeRefused { .. })
        ));

        // Side-chat /btw fork + merge_back.
        let sc = ThreadId::from("thr_side_1");
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("cmd_sc_fork"),
            thread_id: Some(parent.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::ThreadFork {
                source_thread_id: parent.clone(),
                child_thread_id: Some(sc.clone()),
                from_run_id: None,
                title: None,
                is_side_chat: true,
            },
        })
        .await
        .unwrap();

        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("cmd_sc_merge"),
            thread_id: Some(parent.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::ThreadMergeBack {
                parent_thread_id: parent.clone(),
                child_thread_id: sc,
                summary: "Side chat found root cause in lock order".into(),
            },
        })
        .await
        .unwrap();

        let fam = svc.get_thread_family("thr_parent").await.unwrap();
        assert_eq!(fam.children.len(), 2);
        assert_eq!(fam.side_chats.len(), 1);
        assert_eq!(fam.side_chats[0].status, "merged");
    }

    #[tokio::test]
    async fn fts5_excludes_attachments_checkpoints_auto_settle_and_companion_rpcs() {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let svc = OrchestrationService::new(Arc::clone(&store), kernel, hub);

        let tid = ThreadId::from("thr_fts");
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("c1"),
            thread_id: Some(tid.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::ThreadCreate {
                thread_id: Some(tid.clone()),
                project_id: None,
                parent_thread_id: None,
                role: None,
                target: None,
                title: Some("FTS".into()),
                runtime_mode: None,
                interaction_mode: None,
                provider_id: None,
                model_id: None,
                workspace_path: Some("/old".into()),
                branch_name: None,
                worktree_path: Some("/wt/1".into()),
                initial_prompt: None,
            },
        })
        .await
        .unwrap();

        // Dispatch a searchable message and an attachment placeholder.
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("c2"),
            thread_id: Some(tid.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::MessageDispatch {
                thread_id: tid.clone(),
                text: "investigate durability kernel crash recovery".into(),
                mode: DispatchMode::Send,
                target_run_id: None,
                attachment_ids: vec![],
            },
        })
        .await
        .unwrap();
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("c3"),
            thread_id: Some(tid.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::MessageDispatch {
                thread_id: tid.clone(),
                text: "[attachment: screenshot.png]".into(),
                mode: DispatchMode::Queue,
                target_run_id: None,
                attachment_ids: vec!["att_1".into()],
            },
        })
        .await
        .unwrap();

        let hits = svc
            .search_thread_stream(Some("thr_fts"), "durability", 10)
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        let att_hits = svc
            .search_thread_stream(Some("thr_fts"), "screenshot", 10)
            .await
            .unwrap();
        assert!(att_hits.is_empty());

        // Checkpoint capture & rollback.
        let cp = svc
            .capture_checkpoint("thr_fts", "run_1", "trn_1", "before edit", "HEAD", "{}")
            .await
            .unwrap();
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("c_rb"),
            thread_id: Some(tid.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::CheckpointRollback {
                thread_id: tid.clone(),
                checkpoint_id: cp.checkpoint_id.clone(),
            },
        })
        .await
        .unwrap();
        let proj = svc.get_thread_projection("thr_fts").await.unwrap();
        assert!(proj.checkpoints[0].rolled_back);

        // Worktree lookup + moveWorkspace.
        assert_eq!(svc.get_worktree_thread_ids("/wt/1").await.unwrap(), vec!["thr_fts"]);
        svc.move_thread_workspace("thr_fts", "/new").await.unwrap();
        assert_eq!(
            svc.get_thread_projection("thr_fts").await.unwrap().thread.workspace_path,
            "/new"
        );

        // threadHandoff.*
        let hof = svc
            .handoff_start("thr_fts", "codex", "/repo", "continue PR")
            .await
            .unwrap();
        let adopted = svc.handoff_adopt(&hof.handoff_id, "thr_2").await.unwrap();
        assert_eq!(adopted.status, "adopted");
        assert!(svc.handoff_cancel(&hof.handoff_id).await.unwrap());
        assert_eq!(svc.handoff_options("thr_fts").await.unwrap().len(), 1);

        // secrets.* backed by Store::vault.
        svc.secrets_store_pasted("openai.key", "sk-test-secret-123456")
            .await
            .unwrap();
        assert_eq!(
            store.get_secret("openai.key").await.unwrap(),
            "sk-test-secret-123456"
        );

        // agentFeedback.*, agentSessions.*, attachments.*
        let fbk = svc
            .agent_feedback_answer_request("thr_fts", "req_1", "approve", "looks good")
            .await
            .unwrap();
        assert_eq!(fbk.decision, "approve");
        let ses = svc
            .agent_sessions_import("claude", "ext-1", "/repo", "Imported session")
            .await
            .unwrap();
        assert!(ses.imported);
        assert_eq!(svc.agent_sessions_scan(Some("claude")).await.unwrap().len(), 1);
        let claim = svc
            .attachments_create_upload_url("thr_fts", "doc.pdf", "application/pdf", 1024)
            .await
            .unwrap();
        assert!(svc.attachments_delete(&claim.claim_id).await.unwrap());

        // Speech transcript cleaner + pure-math auto-title.
        assert_eq!(
            clean_transcript("um fix uh falq rust", &["Falq".into()]),
            "fix Falq rust"
        );
        assert_eq!(
            generate_auto_title("# please implement durable timers", 40),
            "Implement durable timers"
        );
    }

    #[tokio::test]
    async fn auto_settle_sweep_and_placeholder_titles() {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let hub = Hub::new();
        let svc = OrchestrationService::new(store, kernel, hub);

        let tid = ThreadId::from("thr_settle");
        svc.dispatch_command(OrchestrationCommandEnvelope {
            command_id: CommandId::from("cs1"),
            thread_id: Some(tid.clone()),
            expected_seq: None,
            mode_limit: None,
            command: OrchestrationCommand::ThreadCreate {
                thread_id: Some(tid.clone()),
                project_id: None,
                parent_thread_id: None,
                role: None,
                target: None,
                title: None,
                runtime_mode: None,
                interaction_mode: None,
                provider_id: None,
                model_id: None,
                workspace_path: None,
                branch_name: None,
                worktree_path: None,
                initial_prompt: None,
            },
        })
        .await
        .unwrap();
        let p0 = svc.get_thread_projection("thr_settle").await.unwrap();
        assert!(p0.thread.title_is_placeholder);
        assert!(is_placeholder_thread_title(&p0.thread.title));

        // Completing a run marks last_run_completed_ms > 0 so auto-settle qualifies.
        svc.dispatch_internal(
            "int_out_1",
            InternalCommand::RunOutputSubmit {
                thread_id: tid.clone(),
                turn_id: falq_types::TurnId::from("trn_none"),
                output_text: "All done".into(),
            },
        )
        .await
        .unwrap();
        let settled = svc.run_auto_settle_sweep().await.unwrap();
        assert_eq!(settled, vec!["thr_settle"]);
        let p1 = svc.get_thread_projection("thr_settle").await.unwrap();
        assert!(p1.thread.settled);
        assert!(!svc.get_older_settled_threads(i64::MAX, 10).await.unwrap().is_empty());
    }
}
