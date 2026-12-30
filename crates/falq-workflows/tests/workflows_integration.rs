#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use falq_durable::{Kernel, ReplayPolicy, RunStatus};
use falq_realtime::Hub;
use falq_store::{Store, StoreOptions};
use falq_workflows::{
    CreateScheduledTaskInput, DedupeDecision, DefinitionFormat, ExecutionOutcome,
    HomeWidgetElement, MisfirePolicy, RespondWorkflowInput, SaveHomeWidgetInput, SignatureEncoding,
    StartWorkflowInput, TaskSchedule, UpdateScheduledTaskInput, WebhookRequest,
    WebhookSignatureConfig, WidgetActionKind, WidgetLayoutCell, WidgetListItem, WidgetTone,
    WorkflowsRuntime, compute_hmac_sha256, constant_time_equals, evaluate_cel_filter,
    evaluate_misfire_slots, next_run_at_ms, parse_time_of_day, verify_stripe_signature,
    verify_webhook_signature,
};

async fn setup_runtime() -> (WorkflowsRuntime, Arc<Kernel>, Arc<Hub>) {
    let store = Store::open(StoreOptions::default()).unwrap();
    let kernel = Kernel::new(Arc::clone(&store));
    let hub = Hub::new();
    let rt = WorkflowsRuntime::init(store, Arc::clone(&kernel), Arc::clone(&hub))
        .await
        .unwrap();
    (rt, kernel, hub)
}

#[tokio::test]
async fn workflow_definition_toml_json_and_validation() {
    let (rt, _, _) = setup_runtime().await;

    let toml_def = r#"
name = "deploy-prod"
version = "1.2.0"
description = "Safe production deploy"

[[steps]]
name = "build"
kind = "action"
action = "cargo.build"
compensate = "rollback_artifact"
when = "payload.deploy == true"

[steps.retry]
maxAttempts = 3
minDelayMs = 10

[steps.pool]
name = "builders"
maxConcurrency = 2

[[steps]]
name = "approve"
kind = "ask"
dependsOn = ["build"]
input = { prompt = "Approve production deploy?" }

[[steps]]
name = "cooldown"
kind = "sleep"
dependsOn = ["approve"]
sleepMs = 5000
"#;

    let check = rt
        .workflows
        .validate_definition(toml_def, DefinitionFormat::Toml);
    assert!(check.valid, "issues: {:?}", check.issues);
    let stored = rt
        .workflows
        .save_definition(toml_def, DefinitionFormat::Toml)
        .await
        .unwrap();
    assert_eq!(stored.name, "deploy-prod");
    assert_eq!(stored.definition.steps.len(), 3);

    let json_def = r#"{
        "name": "nightly-audit",
        "version": "1.0.0",
        "steps": [
            { "name": "scan", "kind": "action", "action": "audit.scan" }
        ]
    }"#;
    let check_json = rt
        .workflows
        .validate_definition(json_def, DefinitionFormat::Json);
    assert!(check_json.valid);
    rt.workflows
        .save_definition(json_def, DefinitionFormat::Json)
        .await
        .unwrap();

    let defs = rt.workflows.list_definitions().await.unwrap();
    assert_eq!(defs.len(), 2);

    // Invalid: duplicate step name + cycle + bad CEL + missing sleepMs.
    let bad = r#"{
        "name": "broken",
        "version": "1.0.0",
        "steps": [
            { "name": "a", "kind": "sleep", "dependsOn": ["b"], "when": "invalid ===" },
            { "name": "b", "kind": "action", "dependsOn": ["a"] }
        ]
    }"#;
    let bad_res = rt
        .workflows
        .validate_definition(bad, DefinitionFormat::Json);
    assert!(!bad_res.valid);
    assert!(bad_res.issues.len() >= 3);

    assert!(rt.workflows.delete_definition("nightly-audit").await.unwrap());
    assert!(rt.workflows.get_definition("nightly-audit").await.unwrap().is_none());
}

#[tokio::test]
async fn workflows_all_10_rpcs_awakeable_and_lifo_saga() {
    let (rt, kernel, _) = setup_runtime().await;
    let mut sub = rt.workflows.subscribe(None, None);

    // Start run (idempotent).
    let start1 = rt
        .workflows
        .start(StartWorkflowInput {
            workflow_name: "release".into(),
            workflow_version: Some("1.0.0".into()),
            idempotency_key: Some("rel-42".into()),
            title: Some("Release 42".into()),
            payload: Some(serde_json::json!({ "env": "prod", "shouldFail": false })),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(start1.created);

    let start2 = rt
        .workflows
        .start(StartWorkflowInput {
            workflow_name: "release".into(),
            workflow_version: Some("1.0.0".into()),
            idempotency_key: Some("rel-42".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!start2.created);
    assert_eq!(start1.run_id, start2.run_id);

    // Define workflow: action -> ask -> action.
    let wf_json = r#"{
        "name": "release",
        "version": "1.0.0",
        "steps": [
            { "name": "prep", "kind": "action", "compensate": "undo" },
            { "name": "skip_me", "kind": "action", "when": "env == 'staging'" },
            { "name": "approve", "kind": "ask", "input": { "q": "Ship it?" } },
            { "name": "ship", "kind": "action", "compensate": "undo" }
        ]
    }"#;
    let def = rt
        .workflows
        .save_definition(wf_json, DefinitionFormat::Json)
        .await
        .unwrap()
        .definition;

    // First execution suspends at awakeable `approve`.
    let out1 = rt
        .workflows
        .execute_definition(
            &start1.run_id,
            &def,
            &serde_json::json!({ "env": "prod" }),
            |action, _inp| async move { Ok(serde_json::json!({ "done": action })) },
        )
        .await
        .unwrap();
    let ExecutionOutcome::Suspended { reason } = out1 else {
        assert!(
            matches!(out1, ExecutionOutcome::Suspended { .. }),
            "expected suspended awakeable, got {out1:?}"
        );
        return;
    };
    let token = reason.strip_prefix("awakeable:").unwrap().to_owned();

    // Inspect via `get`, `list`, `counts`.
    let detail = rt.workflows.get(&start1.run_id).await.unwrap().unwrap();
    assert_eq!(detail.pending_awakeables.len(), 1);
    assert_eq!(detail.pending_awakeables[0].token, token);
    assert_eq!(detail.steps.len(), 1); // `skip_me` was skipped by CEL `when`.

    let list = rt.workflows.list(Some("workflow"), None, 50).await.unwrap();
    assert_eq!(list.len(), 1);
    let counts = rt.workflows.counts(Some("workflow")).await.unwrap();
    assert_eq!(counts.waiting, 1);

    // Respond to awakeable and resume execution to completion.
    let woken_run = rt
        .workflows
        .respond(RespondWorkflowInput {
            token,
            response: Some(serde_json::json!({ "approved": true })),
            error: None,
        })
        .await
        .unwrap();
    assert_eq!(woken_run, start1.run_id);

    let out2 = rt
        .workflows
        .execute_definition(
            &start1.run_id,
            &def,
            &serde_json::json!({ "env": "prod" }),
            |action, _inp| async move { Ok(serde_json::json!({ "done": action })) },
        )
        .await
        .unwrap();
    assert_eq!(out2, ExecutionOutcome::Completed);

    // Verify realtime Hub received events.
    let ev = sub.rx.try_recv().unwrap();
    assert_eq!(ev.channel, "workflows");

    // Verify LIFO saga compensation on step failure.
    let comp_order = Arc::new(Mutex::new(Vec::<String>::new()));
    let ord_ref = Arc::clone(&comp_order);
    kernel.register_compensation(
        "undo",
        Arc::new(move |_run_id, step_name, _payload| {
            let ord = Arc::clone(&ord_ref);
            Box::pin(async move {
                ord.lock().unwrap().push(step_name);
                Ok(())
            })
        }),
    );

    let saga_run = rt
        .workflows
        .start(StartWorkflowInput {
            workflow_name: "saga-fail".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    let saga_json = r#"{
        "name": "saga-fail",
        "version": "1.0.0",
        "steps": [
            { "name": "s1", "kind": "action", "compensate": "undo" },
            { "name": "s2", "kind": "action", "compensate": "undo" },
            { "name": "s3", "kind": "action" }
        ]
    }"#;
    let saga_def = rt
        .workflows
        .save_definition(saga_json, DefinitionFormat::Json)
        .await
        .unwrap()
        .definition;
    let saga_out = rt
        .workflows
        .execute_definition(&saga_run.run_id, &saga_def, &serde_json::json!({}), |act, _| async move {
            if act == "s3" {
                Err("boom".to_owned())
            } else {
                Ok(serde_json::json!({ "ok": true }))
            }
        })
        .await
        .unwrap();
    assert!(matches!(saga_out, ExecutionOutcome::Compensated { .. }));
    assert_eq!(*comp_order.lock().unwrap(), vec!["s2", "s1"]);

    // Verify manual `resume` and `cancel`.
    let paused_run = rt
        .workflows
        .start(StartWorkflowInput {
            workflow_name: "amo".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    kernel
        .set_run_status(&paused_run.run_id, RunStatus::Paused, "paused")
        .await
        .unwrap();
    let _ = ReplayPolicy::AtMostOnce;
    rt.workflows.resume(&paused_run.run_id, None).await.unwrap();
    assert_eq!(
        rt.workflows.get(&paused_run.run_id).await.unwrap().unwrap().run.status,
        "running"
    );
    rt.workflows
        .cancel(&paused_run.run_id, "user cancelled")
        .await
        .unwrap();
    assert_eq!(
        rt.workflows.get(&paused_run.run_id).await.unwrap().unwrap().run.status,
        "cancelled"
    );
}

#[tokio::test]
async fn scheduled_tasks_all_8_rpcs_iana_cron_and_misfire() {
    let (rt, _, _) = setup_runtime().await;
    let mut sub = rt.scheduled_tasks.subscribe(None, None);

    assert_eq!(parse_time_of_day("09:30"), Some((9, 30)));
    assert_eq!(parse_time_of_day("24:00"), None);

    // Cron in America/New_York resolves cleanly.
    let cron = TaskSchedule::Cron {
        expression: "0 9 * * 1-5".into(),
        timezone: "America/New_York".into(),
    };
    let next = next_run_at_ms(&cron, 1_767_225_600_000).unwrap(); // 2026-01-01T00:00:00Z
    assert!(next.is_some());

    // Fixed time with IANA timezone.
    let fixed = TaskSchedule::FixedTime {
        time_of_day: "08:15".into(),
        weekdays: vec![1, 2, 3, 4, 5],
        timezone: "Europe/London".into(),
    };
    assert!(next_run_at_ms(&fixed, 1_767_225_600_000).unwrap().is_some());

    // Misfire policies over a 3-hour missed interval window.
    let hourly = TaskSchedule::Interval {
        every_ms: 60 * 60 * 1_000,
    };
    let due = 1_700_000_000_000i64;
    let now = due + 3 * 60 * 60 * 1_000;
    assert_eq!(evaluate_misfire_slots(&hourly, due, now, MisfirePolicy::Skip, 10).0, 0);
    assert_eq!(evaluate_misfire_slots(&hourly, due, now, MisfirePolicy::RunOnce, 10).0, 1);
    assert_eq!(evaluate_misfire_slots(&hourly, due, now, MisfirePolicy::CatchUp, 10).0, 4);

    // CRUD + setEnabled + runNow + webhook token rotation.
    let created = rt
        .scheduled_tasks
        .create(CreateScheduledTaskInput {
            name: "PR Triage".into(),
            prompt: "Triage open PRs".into(),
            workflow_name: Some("pr-triage".into()),
            schedule: TaskSchedule::Webhook {
                signature: Some(WebhookSignatureConfig::github()),
                cel_filter: Some("body.action == 'opened'".into()),
                replay_key: None,
                coalesce_key: None,
                coalesce_window_seconds: None,
            },
            misfire_policy: MisfirePolicy::RunOnce,
            enabled: true,
        })
        .await
        .unwrap();
    assert!(created.webhook_token.is_some());
    let old_tok = created.webhook_token.clone().unwrap();

    let fetched = rt.scheduled_tasks.get(&created.id).await.unwrap().unwrap();
    assert_eq!(fetched.name, "PR Triage");
    assert_eq!(rt.scheduled_tasks.list().await.unwrap().len(), 1);

    let updated = rt
        .scheduled_tasks
        .update(UpdateScheduledTaskInput {
            id: created.id.clone(),
            name: Some("PR Triage v2".into()),
            prompt: None,
            workflow_name: None,
            schedule: None,
            misfire_policy: None,
            enabled: None,
        })
        .await
        .unwrap();
    assert_eq!(updated.name, "PR Triage v2");

    let disabled = rt
        .scheduled_tasks
        .set_enabled(&created.id, false)
        .await
        .unwrap();
    assert!(!disabled.enabled);

    let ran = rt.scheduled_tasks.run_now(&created.id).await.unwrap();
    assert_eq!(ran.task_id, created.id);
    assert!(!ran.run_id.is_empty());

    let rotated = rt
        .scheduled_tasks
        .rotate_webhook_token(&created.id)
        .await
        .unwrap();
    assert_ne!(rotated, old_tok);

    assert!(sub.rx.try_recv().is_ok());
    assert!(rt.scheduled_tasks.delete(&created.id).await.unwrap());
    assert!(rt.scheduled_tasks.get(&created.id).await.unwrap().is_none());
}

#[tokio::test]
async fn webhooks_hmac_stripe_cel_dedupe_and_coalesce() {
    let (rt, _, _) = setup_runtime().await;
    let body = br#"{"action":"opened","pull_request":{"number":42,"draft":false}}"#;
    let secret = "super-webhook-secret";
    let mac = compute_hmac_sha256(secret, body).unwrap();

    // GitHub X-Hub-Signature-256 (hex).
    let mut gh_headers = HashMap::new();
    gh_headers.insert(
        "X-Hub-Signature-256".to_owned(),
        format!("sha256={}", hex::encode(mac)),
    );
    assert!(verify_webhook_signature(
        &WebhookSignatureConfig::github(),
        secret,
        &gh_headers,
        body
    ));
    assert!(!verify_webhook_signature(
        &WebhookSignatureConfig::github(),
        "wrong-secret",
        &gh_headers,
        body
    ));

    // Base64 X-Falq-Signature.
    use base64::Engine as _;
    let mut b64_headers = HashMap::new();
    b64_headers.insert(
        "X-Falq-Signature".to_owned(),
        base64::engine::general_purpose::STANDARD.encode(mac),
    );
    let b64_cfg = WebhookSignatureConfig {
        header: "x-falq-signature".to_owned(),
        prefix: String::new(),
        encoding: SignatureEncoding::Base64,
    };
    assert!(verify_webhook_signature(&b64_cfg, secret, &b64_headers, body));

    // Stripe t=...,v1=... signature verification with timestamp tolerance.
    let ts = 1_750_000_000i64;
    let mut signed = format!("{ts}.").into_bytes();
    signed.extend_from_slice(body);
    let stripe_mac = compute_hmac_sha256(secret, &signed).unwrap();
    let stripe_hdr = format!("t={ts},v1={}", hex::encode(stripe_mac));
    assert!(verify_stripe_signature(&stripe_hdr, secret, body, ts + 30, 300));
    assert!(!verify_stripe_signature(&stripe_hdr, secret, body, ts + 600, 300));
    assert!(constant_time_equals("abc", "abc"));
    assert!(!constant_time_equals("abc", "abcd"));

    // CEL filter evaluation.
    let req = WebhookRequest {
        method: "POST".into(),
        path: "/hooks/gh".into(),
        query: String::new(),
        headers: gh_headers,
        body_text: String::from_utf8(body.to_vec()).unwrap(),
    };
    assert!(evaluate_cel_filter("body.action == 'opened' && body.pull_request.number == 42", &req).unwrap());
    assert!(!evaluate_cel_filter("body.pull_request.draft == true", &req).unwrap());

    // Replay deduplication & coalescing (`067_WebhookDedupe.ts`).
    let d1 = rt
        .webhooks
        .accept_delivery("task-1", "del-1", Some("evt-100"), Some("pr-42"), 120, &req)
        .await
        .unwrap();
    assert_eq!(d1, DedupeDecision::Pending);

    let d_dup = rt
        .webhooks
        .accept_delivery("task-1", "del-2", Some("evt-100"), Some("pr-42"), 120, &req)
        .await
        .unwrap();
    assert_eq!(d_dup, DedupeDecision::Duplicate);

    let d_coal = rt
        .webhooks
        .accept_delivery("task-1", "del-3", Some("evt-101"), Some("pr-42"), 120, &req)
        .await
        .unwrap();
    assert_eq!(d_coal, DedupeDecision::Coalesced);

    let log = rt.webhooks.list_deliveries("task-1", 10).await.unwrap();
    assert_eq!(log.len(), 3);
    assert!(rt.webhooks.get_delivery("del-1").await.unwrap().is_some());
}

#[tokio::test]
async fn home_widgets_all_6_elements_layout_and_subscribe() {
    let (rt, _, _) = setup_runtime().await;
    let mut sub = rt.home_widgets.subscribe(None, None);

    let widget = rt
        .home_widgets
        .save(SaveHomeWidgetInput {
            id: None,
            title: "Build Status".into(),
            thread_id: Some("thr_123".into()),
            elements: vec![
                HomeWidgetElement::Metric {
                    id: "m1".into(),
                    label: "Queue".into(),
                    value: "4".into(),
                    delta: Some("-2".into()),
                    tone: WidgetTone::Success,
                    layout: Some(WidgetLayoutCell { row: 0, col: 0, width: 6, height: 1 }),
                },
                HomeWidgetElement::Status {
                    id: "s1".into(),
                    label: "CI".into(),
                    state: "passing".into(),
                    tone: WidgetTone::Success,
                    layout: Some(WidgetLayoutCell { row: 0, col: 6, width: 6, height: 1 }),
                },
                HomeWidgetElement::Progress {
                    id: "p1".into(),
                    label: "Coverage".into(),
                    value: 0.87,
                    value_text: Some("87%".into()),
                    tone: WidgetTone::Accent,
                    layout: Some(WidgetLayoutCell { row: 1, col: 0, width: 12, height: 1 }),
                },
                HomeWidgetElement::List {
                    id: "l1".into(),
                    title: Some("Checklist".into()),
                    items: vec![WidgetListItem {
                        text: "Deploy".into(),
                        detail: None,
                        done: Some(false),
                    }],
                    toggleable: true,
                    layout: Some(WidgetLayoutCell { row: 2, col: 0, width: 12, height: 2 }),
                },
                HomeWidgetElement::Markdown {
                    id: "md1".into(),
                    content: "All **green**.".into(),
                    layout: Some(WidgetLayoutCell { row: 4, col: 0, width: 12, height: 1 }),
                },
                HomeWidgetElement::Action {
                    id: "a1".into(),
                    label: "Re-run".into(),
                    action: WidgetActionKind::Prompt { text: "Re-run CI".into() },
                    tone: WidgetTone::Primary,
                    layout: Some(WidgetLayoutCell { row: 5, col: 0, width: 6, height: 1 }),
                },
            ],
        })
        .await
        .unwrap();

    // Update advances updated_at_ms monotonically.
    let updated = rt
        .home_widgets
        .save(SaveHomeWidgetInput {
            id: Some(widget.id.clone()),
            title: "Build Status v2".into(),
            thread_id: None,
            elements: widget.elements.clone(),
        })
        .await
        .unwrap();
    assert!(updated.updated_at_ms >= widget.updated_at_ms);
    assert_eq!(rt.home_widgets.list().await.unwrap().widgets.len(), 1);

    // Overlapping layout cells are rejected.
    let overlap = rt
        .home_widgets
        .save(SaveHomeWidgetInput {
            id: None,
            title: "Bad Grid".into(),
            thread_id: None,
            elements: vec![
                HomeWidgetElement::Metric {
                    id: "a".into(),
                    label: "A".into(),
                    value: "1".into(),
                    delta: None,
                    tone: WidgetTone::Primary,
                    layout: Some(WidgetLayoutCell { row: 0, col: 0, width: 6, height: 2 }),
                },
                HomeWidgetElement::Metric {
                    id: "b".into(),
                    label: "B".into(),
                    value: "2".into(),
                    delta: None,
                    tone: WidgetTone::Primary,
                    layout: Some(WidgetLayoutCell { row: 1, col: 4, width: 4, height: 1 }),
                },
            ],
        })
        .await;
    assert!(overlap.is_err());

    // Non-HTTPS action URL is rejected.
    let bad_url = rt
        .home_widgets
        .save(SaveHomeWidgetInput {
            id: None,
            title: "Bad URL".into(),
            thread_id: None,
            elements: vec![HomeWidgetElement::Action {
                id: "x".into(),
                label: "Open".into(),
                action: WidgetActionKind::Url { url: "javascript:alert(1)".into() },
                tone: WidgetTone::Danger,
                layout: None,
            }],
        })
        .await;
    assert!(bad_url.is_err());

    assert!(sub.rx.try_recv().is_ok());
    let deleted = rt.home_widgets.delete(&widget.id).await.unwrap();
    assert_eq!(deleted.id, widget.id);
    assert!(rt.home_widgets.list().await.unwrap().widgets.is_empty());
}
