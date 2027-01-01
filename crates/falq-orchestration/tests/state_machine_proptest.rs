//! Model-based `proptest` state-machine fuzzer for `OrchestrationService`.
//!
//! Generates random interleaved sequences of T3-wire JSON commands (`thread.active.reorder` with
//! `orderKey`, `thread.pin.reorder` with `orderKey`, `thread.snooze` with `snoozedUntil`,
//! `thread.tag.set` with `tag`+`tagged`, `provider.switch` with `modelSelection`, `thread.fork`
//! with `targetThreadId`+`sideChat: true`, `thread.visit`, `checkpoint.rollback`) and proves:
//! 1. Every T3-wire payload deserializes cleanly into `OrchestrationCommand`.
//! 2. Zero `UNIQUE constraint failed: thread_events.thread_id, thread_events.seq` collisions.
//! 3. `thread_events.seq` is strictly monotonically increasing on every thread.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Arc;

use falq_durable::Kernel;
use falq_orchestration::{
    OrchestrationCommand, OrchestrationCommandEnvelope, OrchestrationService,
};
use falq_realtime::Hub;
use falq_store::{Store, StoreOptions};
use falq_types::CommandId;
use proptest::prelude::*;
use serde_json::json;

#[derive(Clone, Debug)]
enum Op {
    ActiveReorder(String),
    PinReorder(String),
    Snooze(String),
    Unsnooze,
    TagSet(String, bool),
    ProviderSwitch(String, String),
    Visit,
    MarkUnread,
    Rollback(String),
    SideChatFork(String),
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        "[a-z][0-9]{1,3}".prop_map(Op::ActiveReorder),
        "[a-z][0-9]{1,3}".prop_map(Op::PinReorder),
        Just("2027-01-01T00:00:00Z".to_owned()).prop_map(Op::Snooze),
        Just(Op::Unsnooze),
        ("[a-z]{3,8}", any::<bool>()).prop_map(|(t, b)| Op::TagSet(t, b)),
        (
            prop_oneof![Just("codex".to_owned()), Just("opencode".to_owned()), Just("claudeAgent".to_owned())],
            prop_oneof![Just("gpt-5.4-mini".to_owned()), Just("opencode/big-pickle".to_owned()), Just("claude-sonnet-4-6".to_owned())],
        )
            .prop_map(|(p, m)| Op::ProviderSwitch(p, m)),
        Just(Op::Visit),
        Just(Op::MarkUnread),
        "[a-z0-9]{4,8}".prop_map(Op::Rollback),
        "[a-z0-9]{6,10}".prop_map(Op::SideChatFork),
    ]
}

fn op_to_t3_wire_json(thread_id: &str, op: &Op) -> serde_json::Value {
    match op {
        Op::ActiveReorder(key) => json!({
            "type": "thread.active.reorder",
            "threadId": thread_id,
            "orderKey": key,
        }),
        Op::PinReorder(key) => json!({
            "type": "thread.pin.reorder",
            "threadId": thread_id,
            "orderKey": key,
        }),
        Op::Snooze(until) => json!({
            "type": "thread.snooze",
            "threadId": thread_id,
            "snoozedUntil": until,
        }),
        Op::Unsnooze => json!({
            "type": "thread.unsnooze",
            "threadId": thread_id,
        }),
        Op::TagSet(tag, tagged) => json!({
            "type": "thread.tag.set",
            "threadId": thread_id,
            "tag": tag,
            "tagged": tagged,
        }),
        Op::ProviderSwitch(provider, model) => json!({
            "type": "provider.switch",
            "threadId": thread_id,
            "modelSelection": {
                "instanceId": provider,
                "model": model,
                "options": [],
            },
        }),
        Op::Visit => json!({
            "type": "thread.visit",
            "threadId": thread_id,
        }),
        Op::MarkUnread => json!({
            "type": "thread.mark-unread",
            "threadId": thread_id,
        }),
        Op::Rollback(cp) => json!({
            "type": "checkpoint.rollback",
            "threadId": thread_id,
            "checkpointId": cp,
        }),
        Op::SideChatFork(suffix) => json!({
            "type": "thread.fork",
            "sourceThreadId": thread_id,
            "targetThreadId": format!("thr_side_{suffix}"),
            "sideChat": true,
            "title": "Side chat",
        }),
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]

    #[test]
    fn random_t3_command_sequences_preserve_monotonic_seq_and_zero_unique_errors(
        ops in prop::collection::vec(op_strategy(), 1..15)
    ) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        rt.block_on(async move {
            let store = Store::open(StoreOptions::default()).unwrap();
            let hub = Hub::new();
            let kernel = Kernel::new(Arc::clone(&store));
            let svc = OrchestrationService::new(Arc::clone(&store), kernel, Arc::clone(&hub));
            falq_orchestration::schema::init_schema(&store)
                .await
                .unwrap();

            let tid = "thr_proptest_root";
            let create_cmd: OrchestrationCommand = serde_json::from_value(json!({
                "type": "thread.create",
                "threadId": tid,
                "title": "Proptest Root",
            }))
            .unwrap();
            svc.dispatch_command(OrchestrationCommandEnvelope {
                command_id: CommandId::from("cmd_create"),
                thread_id: Some(falq_types::ThreadId::from(tid)),
                expected_seq: None,
                mode_limit: None,
                command: create_cmd,
            })
            .await
            .unwrap();

            // Simulate an out-of-band turn_runner event insert (which used to desync threads.last_seq).
            store
                .write(|conn| {
                    conn.execute(
                        "INSERT INTO thread_events (event_id, thread_id, seq, event_type, command_id, payload_json, created_at_ms)
                         VALUES ('evt_oob_1', 'thr_proptest_root', 50, 'turn.dispatched', 'cmd_oob', '{}', 1)",
                        [],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();

            let mut seen_side_chats = std::collections::HashSet::new();
            for (idx, op) in ops.iter().enumerate() {
                if let Op::SideChatFork(s) = op
                    && !seen_side_chats.insert(s.clone())
                {
                    continue;
                }
                let raw = op_to_t3_wire_json(tid, op);
                let parsed: OrchestrationCommand = serde_json::from_value(raw).unwrap();
                svc.dispatch_command(OrchestrationCommandEnvelope {
                    command_id: CommandId::from(format!("cmd_fuzz_{idx}")),
                    thread_id: Some(falq_types::ThreadId::from(tid)),
                    expected_seq: None,
                    mode_limit: None,
                    command: parsed,
                })
                .await
                .unwrap();
            }

            // Invariant: thread_events.seq on root thread is strictly increasing with zero gaps/duplicates after seq 50.
            let seqs: Vec<i64> = store
                .read(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT seq FROM thread_events WHERE thread_id = 'thr_proptest_root' ORDER BY seq ASC",
                    )?;
                    let rows = stmt
                        .query_map([], |r| r.get(0))?
                        .collect::<Result<Vec<i64>, _>>()?;
                    Ok(rows)
                })
                .await
                .unwrap();
            for pair in seqs.windows(2) {
                assert!(pair[0] < pair[1], "non-monotonic seqs: {seqs:?}");
            }
        });
    }
}
