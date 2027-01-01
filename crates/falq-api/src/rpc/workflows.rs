//! Workflows, scheduled tasks, home widgets, preview, devices, assets, MCP,
//! peer links, guest shares, secrets, handoffs, and cloud RPC handlers.

use std::str::FromStr;

use falq_harnesses::CallerModeCeiling;
use falq_ops::background::detect_environment_theme;
use falq_ops::guest::GuestShareRecord;
use falq_runtime_io::{
    ChatAttachmentInput, CreateAssetUrlInput, DeviceInfo, DevicePlatform, DeviceRuntimeState,
    HtmlPreviewTheme, PersistChatAttachmentsInput, PreviewAdjustInput, PreviewCloseInput,
    PreviewOpenInput, PreviewReportStatusInput, PreviewResizeInput, PreviewSessionSnapshot,
    PreviewStatus,
};
use falq_types::{DomainError, RpcMethod, ScheduledTaskId, ThreadId, WidgetId};
use falq_workflows::{
    CreateScheduledTaskInput, DefinitionFormat, HomeWidget, HomeWidgetElement,
    PendingAwakeableDto, ScheduledTask, SignatureEncoding, TaskSchedule, UpdateScheduledTaskInput,
    WebhookDeliveryRecord, WebhookSignatureConfig, WidgetActionKind, WidgetTone, WorkflowDetailDto,
    WorkflowRunDto, WorkflowStepDto,
};
use serde_json::{Map, Value, json};

use crate::AppState;

fn thread_id_opt(params: &Value) -> Option<ThreadId> {
    params
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ThreadId::from)
}

fn parse_preview_theme(raw: &str) -> HtmlPreviewTheme {
    if raw.eq_ignore_ascii_case("light") {
        HtmlPreviewTheme::Light
    } else {
        HtmlPreviewTheme::Dark
    }
}

fn ms_i64_to_iso(ms: i64) -> String {
    if ms <= 0 {
        return falq_wire::now_iso_utc();
    }
    jiff::Timestamp::from_millisecond(ms)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| falq_wire::now_iso_utc())
}

fn ms_i64_opt_to_iso(ms: i64) -> Value {
    if ms <= 0 {
        Value::Null
    } else {
        jiff::Timestamp::from_millisecond(ms)
            .map(|ts| Value::String(ts.to_string()))
            .unwrap_or(Value::Null)
    }
}

fn truncate_utf16(value: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in value.chars() {
        let next = ch.len_utf16();
        if units + next > max_units {
            break;
        }
        out.push(ch);
        units += next;
    }
    out
}

fn parse_version_number(raw: &str) -> u64 {
    raw.split('.')
        .next()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(1)
}

fn parse_json_or_null(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(trimmed).unwrap_or(Value::Null)
    }
}

fn workflow_status_str(status: &str) -> &'static str {
    match status {
        "running" => "running",
        "waiting" => "waiting",
        "paused" => "paused",
        "completed" => "completed",
        "stopped" | "failed" | "compensated" => "stopped",
        "skipped" => "skipped",
        "cancelled" | "canceled" => "cancelled",
        _ => "running",
    }
}

fn workflow_step_kind_str(kind: &str) -> &'static str {
    match kind {
        "step" => "step",
        "wait" | "awakeable" => "wait",
        "agent" => "agent",
        "ask" => "ask",
        "sleep" => "sleep",
        "queue" | "pool" => "queue",
        _ => "step",
    }
}

fn workflow_step_status_str(status: &str) -> &'static str {
    match status {
        "running" | "waiting" | "pending" => "running",
        "completed" | "succeeded" => "completed",
        "failed" | "stopped" | "cancelled" | "canceled" => "failed",
        _ => "running",
    }
}

fn workflow_run_to_t3_json(run: &WorkflowRunDto) -> Value {
    let detail = if run.detail.is_empty() {
        Value::Null
    } else {
        Value::String(run.detail.clone())
    };
    let parent_run_id = if run.parent_run_id.is_empty() {
        Value::Null
    } else {
        Value::String(run.parent_run_id.clone())
    };
    json!({
        "runId": run.run_id,
        "workflow": run.workflow_name,
        "version": parse_version_number(&run.workflow_version),
        "title": run.title,
        "status": workflow_status_str(&run.status),
        "detail": detail,
        "result": parse_json_or_null(&run.result_json),
        "pauses": 0,
        "retired": false,
        "resumesAt": ms_i64_opt_to_iso(run.resumes_at_ms),
        "parentRunId": parent_run_id,
        "parentStep": Value::Null,
        "startedAt": ms_i64_to_iso(run.created_at_ms),
        "updatedAt": ms_i64_to_iso(run.updated_at_ms),
        "endedAt": ms_i64_opt_to_iso(run.ended_at_ms),
    })
}

fn workflow_step_to_t3_json(step: &WorkflowStepDto) -> Value {
    let detail = if step.error_text.is_empty() {
        Value::Null
    } else {
        Value::String(step.error_text.clone())
    };
    json!({
        "name": step.step_name,
        "kind": workflow_step_kind_str(&step.kind),
        "status": workflow_step_status_str(&step.status),
        "attempts": step.attempts.max(0),
        "detail": detail,
        "threadId": Value::Null,
        "environmentId": Value::Null,
        "result": parse_json_or_null(&step.output_json),
        "said": Value::Null,
        "startedAt": ms_i64_to_iso(step.started_at_ms),
        "endedAt": ms_i64_opt_to_iso(step.ended_at_ms),
    })
}

fn awakeable_to_t3_question_json(a: &PendingAwakeableDto) -> Value {
    let request = serde_json::from_str::<Value>(&a.request_json).unwrap_or_else(|_| json!({}));
    let mut obj = json!({
        "runId": a.run_id,
        "name": a.name,
        "request": request,
        "askedAt": ms_i64_to_iso(a.created_at_ms),
        "thread": Value::Null,
    });
    if !a.kind.trim().is_empty()
        && let Value::Object(ref mut map) = obj
    {
        map.insert("kind".to_owned(), Value::String(a.kind.clone()));
    }
    obj
}

fn workflow_detail_to_t3_json(detail: &WorkflowDetailDto) -> Value {
    let steps: Vec<Value> = detail.steps.iter().map(workflow_step_to_t3_json).collect();
    let questions: Vec<Value> = detail
        .pending_awakeables
        .iter()
        .map(awakeable_to_t3_question_json)
        .collect();
    json!({
        "run": workflow_run_to_t3_json(&detail.run),
        "steps": steps,
        "references": [],
        "questions": questions,
        "children": [],
    })
}

fn run_matches_about(run: &WorkflowRunDto, params: &Value) -> bool {
    let subject = params
        .get("subject")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let issue_url = params
        .get("issue")
        .and_then(|v| v.get("url").or_else(|| v.get("key")).or_else(|| v.get("id")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let pr_url = params
        .get("pullRequest")
        .and_then(|v| v.get("url").or_else(|| v.get("key")).or_else(|| v.get("number")))
        .and_then(|v| v.as_str().map(str::to_owned).or_else(|| v.as_i64().map(|n| n.to_string())));

    if subject.is_none() && issue_url.is_none() && pr_url.is_none() {
        return true;
    }
    let needles = [
        subject,
        issue_url,
        pr_url.as_deref().filter(|s| !s.is_empty()),
    ];
    needles.into_iter().flatten().any(|needle| {
        run.object_key == needle
            || run.title.contains(needle)
            || run.detail.contains(needle)
            || run.payload_json.contains(needle)
    })
}

fn signature_encoding_str(encoding: SignatureEncoding) -> &'static str {
    match encoding {
        SignatureEncoding::Hex => "hex",
        SignatureEncoding::Base64 => "base64",
    }
}

fn signature_to_t3_json(sig: &WebhookSignatureConfig) -> Value {
    json!({
        "header": if sig.header.trim().is_empty() { "x-hub-signature-256" } else { sig.header.as_str() },
        "encoding": signature_encoding_str(sig.encoding),
        "prefix": sig.prefix,
    })
}

fn schedule_to_t3_json(schedule: &TaskSchedule) -> Value {
    match schedule {
        TaskSchedule::Interval { every_ms } => json!({
            "type": "interval",
            "everyMs": (*every_ms).max(1),
        }),
        TaskSchedule::FixedTime {
            time_of_day,
            weekdays,
            ..
        } => {
            let valid_days: Vec<u8> = weekdays.iter().copied().filter(|&d| d <= 6).collect();
            let mut obj = json!({
                "type": "fixed_time",
                "timeOfDay": time_of_day,
            });
            if !valid_days.is_empty()
                && let Value::Object(ref mut map) = obj
            {
                map.insert("weekdays".to_owned(), json!(valid_days));
            }
            obj
        }
        TaskSchedule::Once { run_at } => {
            let iso = jiff::Timestamp::from_str(run_at)
                .map(|ts| ts.to_string())
                .unwrap_or_else(|_| falq_wire::now_iso_utc());
            json!({
                "type": "once",
                "runAt": iso,
            })
        }
        TaskSchedule::Webhook { signature, .. } => json!({
            "type": "webhook",
            "signature": signature.as_ref().map(signature_to_t3_json).unwrap_or(Value::Null),
        }),
        TaskSchedule::Cron { .. } => json!({
            "type": "fixed_time",
            "timeOfDay": "00:00",
        }),
    }
}

fn parse_task_schedule_from_params(raw: &Value) -> Result<TaskSchedule, DomainError> {
    if let Ok(parsed) = serde_json::from_value::<TaskSchedule>(raw.clone()) {
        return Ok(parsed);
    }
    let kind = raw.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "interval" => {
            let every_ms = raw
                .get("everyMs")
                .or_else(|| raw.get("every_ms"))
                .and_then(Value::as_u64)
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "invalid_scheduled_task",
                    message: "interval schedule requires everyMs".to_owned(),
                    detail: None,
                })?;
            Ok(TaskSchedule::Interval { every_ms })
        }
        "fixed_time" => {
            let time_of_day = raw
                .get("timeOfDay")
                .or_else(|| raw.get("time_of_day"))
                .and_then(Value::as_str)
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "invalid_scheduled_task",
                    message: "fixed_time schedule requires timeOfDay".to_owned(),
                    detail: None,
                })?
                .to_owned();
            let weekdays = raw
                .get("weekdays")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
                        .collect()
                })
                .unwrap_or_default();
            let timezone = raw
                .get("timezone")
                .and_then(Value::as_str)
                .unwrap_or("UTC")
                .to_owned();
            Ok(TaskSchedule::FixedTime {
                time_of_day,
                weekdays,
                timezone,
            })
        }
        "once" => {
            let run_at = raw
                .get("runAt")
                .or_else(|| raw.get("run_at"))
                .and_then(Value::as_str)
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "invalid_scheduled_task",
                    message: "once schedule requires runAt".to_owned(),
                    detail: None,
                })?
                .to_owned();
            Ok(TaskSchedule::Once { run_at })
        }
        "webhook" => {
            let signature = raw.get("signature").and_then(|sig| {
                if sig.is_null() {
                    return None;
                }
                let header = sig.get("header")?.as_str()?.to_owned();
                let prefix = sig
                    .get("prefix")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let encoding = match sig.get("encoding").and_then(Value::as_str) {
                    Some("base64") => SignatureEncoding::Base64,
                    _ => SignatureEncoding::Hex,
                };
                Some(WebhookSignatureConfig {
                    header,
                    prefix,
                    encoding,
                })
            });
            Ok(TaskSchedule::Webhook {
                signature,
                cel_filter: None,
                replay_key: raw
                    .get("dedupe")
                    .and_then(|d| d.get("replayKey"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                coalesce_key: raw
                    .get("dedupe")
                    .and_then(|d| d.get("coalesceKey"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                coalesce_window_seconds: raw
                    .get("dedupe")
                    .and_then(|d| d.get("coalesceWindowSeconds"))
                    .and_then(Value::as_u64),
            })
        }
        _ => Err(DomainError::InvalidRequest {
            reason: "invalid_scheduled_task",
            message: format!("unsupported schedule type: {kind}"),
            detail: None,
        }),
    }
}

fn scheduled_task_to_t3_json(task: &ScheduledTask) -> Value {
    let title = if task.name.trim().is_empty() {
        "Untitled task".to_owned()
    } else {
        task.name.trim().to_owned()
    };
    let prompt = if task.prompt.trim().is_empty() {
        title.clone()
    } else {
        task.prompt.trim().to_owned()
    };
    let last_run_status = if task.last_run_at_ms.is_some() {
        "succeeded"
    } else {
        "never"
    };
    let run_count = i64::from(task.last_run_at_ms.is_some());
    json!({
        "id": task.id.as_str(),
        "title": title,
        "prompt": prompt,
        "enabled": task.enabled,
        "schedule": schedule_to_t3_json(&task.schedule),
        "projectId": "default",
        "threadId": Value::Null,
        "sendMode": "queue",
        "workspaceStrategy": { "type": "root" },
        "modelSelection": {
            "instanceId": "claudeAgent",
            "model": "default",
        },
        "runtimeMode": "full-access",
        "interactionMode": "default",
        "createdBy": "user",
        "creationSource": "server",
        "createdAt": ms_i64_to_iso(task.created_at_ms),
        "updatedAt": ms_i64_to_iso(task.updated_at_ms),
        "nextRunAt": task.next_run_at_ms.map(ms_i64_opt_to_iso).unwrap_or(Value::Null),
        "lastRunAt": task.last_run_at_ms.map(ms_i64_opt_to_iso).unwrap_or(Value::Null),
        "lastRunStatus": last_run_status,
        "lastRunError": Value::Null,
        "runCount": run_count,
    })
}

fn webhook_delivery_outcome_str(record: &WebhookDeliveryRecord) -> &'static str {
    match record.decision.as_str() {
        "duplicate" => "duplicate",
        "coalesced" => "coalesced",
        "rejected_signature" => "rejected_signature",
        "disabled" => "disabled",
        "rate_limited" => "rate_limited",
        "expired" => "expired",
        "filtered" => "filtered",
        _ => match record.status.as_str() {
            "failed" | "dispatch_failed" => "dispatch_failed",
            "rejected" | "rejected_signature" => "rejected_signature",
            "duplicate" => "duplicate",
            "coalesced" => "coalesced",
            "disabled" => "disabled",
            "rate_limited" => "rate_limited",
            "expired" => "expired",
            "filtered" => "filtered",
            _ => "accepted",
        },
    }
}

fn webhook_delivery_to_t3_json(record: &WebhookDeliveryRecord, include_detail: bool) -> Value {
    let headers_map: Map<String, Value> =
        serde_json::from_str::<std::collections::HashMap<String, String>>(&record.headers_json)
            .unwrap_or_default()
            .into_iter()
            .map(|(k, v)| (k, Value::String(v)))
            .collect();
    let content_type = headers_map
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .and_then(|(_, v)| v.as_str().map(str::to_owned));
    let mut obj = json!({
        "id": record.delivery_id,
        "taskId": record.task_id,
        "receivedAt": ms_i64_to_iso(record.received_at_ms),
        "method": "POST",
        "contentType": content_type,
        "bodyBytes": record.body_text.len(),
        "outcome": webhook_delivery_outcome_str(record),
        "signatureVerified": record.decision != "rejected_signature",
        "missingFields": [],
        "error": record.error_text,
    });
    if include_detail && let Value::Object(ref mut map) = obj {
        map.insert("query".to_owned(), Value::String(String::new()));
        map.insert("headers".to_owned(), Value::Object(headers_map));
        map.insert("body".to_owned(), Value::String(record.body_text.clone()));
        map.insert("bodyTruncated".to_owned(), Value::Bool(false));
        map.insert("renderedPrompt".to_owned(), Value::Null);
    }
    obj
}

fn widget_tone_str(tone: WidgetTone) -> &'static str {
    match tone {
        WidgetTone::Primary => "primary",
        WidgetTone::Secondary => "secondary",
        WidgetTone::Accent => "accent",
        WidgetTone::Success => "success",
        WidgetTone::Warning => "warning",
        WidgetTone::Danger => "danger",
    }
}

fn widget_element_to_t3_json(elem: &HomeWidgetElement) -> Value {
    match elem {
        HomeWidgetElement::Metric {
            label, value, tone, ..
        } => {
            let text = truncate_utf16(&format!("{label}: {value}"), 200);
            json!({
                "type": "text",
                "text": if text.trim().is_empty() { "Metric".to_owned() } else { text },
                "style": "metric",
                "tone": widget_tone_str(*tone),
            })
        }
        HomeWidgetElement::List {
            items, toggleable, ..
        } => {
            let mapped: Vec<Value> = items
                .iter()
                .take(8)
                .map(|item| {
                    let text = truncate_utf16(item.text.trim(), 200);
                    let mut out = json!({
                        "text": if text.is_empty() { "Item".to_owned() } else { text },
                    });
                    if let Value::Object(ref mut map) = out {
                        if let Some(detail) = item.detail.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                            map.insert("detail".to_owned(), Value::String(truncate_utf16(detail, 200)));
                        }
                        if let Some(done) = item.done {
                            map.insert("done".to_owned(), Value::Bool(done));
                        }
                    }
                    out
                })
                .collect();
            json!({
                "type": "list",
                "items": mapped,
                "toggleable": *toggleable,
            })
        }
        HomeWidgetElement::Status {
            label, state, tone, ..
        } => {
            let text = truncate_utf16(&format!("{label}: {state}"), 200);
            json!({
                "type": "text",
                "text": if text.trim().is_empty() { "Status".to_owned() } else { text },
                "style": "caption",
                "tone": widget_tone_str(*tone),
            })
        }
        HomeWidgetElement::Progress {
            label,
            value,
            value_text,
            tone,
            ..
        } => {
            let safe_label = truncate_utf16(label.trim(), 200);
            let mut out = json!({
                "type": "gauge",
                "label": if safe_label.is_empty() { "Progress".to_owned() } else { safe_label },
                "value": if value.is_finite() { value.clamp(0.0, 1.0) } else { 0.0 },
                "tone": widget_tone_str(*tone),
            });
            if let Some(vt) = value_text.as_deref().map(str::trim).filter(|s| !s.is_empty())
                && let Value::Object(ref mut map) = out
            {
                map.insert("valueText".to_owned(), Value::String(truncate_utf16(vt, 200)));
            }
            out
        }
        HomeWidgetElement::Markdown { content, .. } => {
            let text = truncate_utf16(content.trim(), 200);
            json!({
                "type": "text",
                "text": if text.is_empty() { " ".to_owned() } else { text },
                "style": "body",
            })
        }
        HomeWidgetElement::Action {
            label, action, tone, ..
        } => {
            let safe_label = truncate_utf16(label.trim(), 40);
            let mapped_action = match action {
                WidgetActionKind::Url { url } if url.starts_with("https://") => {
                    json!({ "type": "url", "url": truncate_utf16(url, 2000) })
                }
                WidgetActionKind::Url { url } => {
                    json!({ "type": "prompt", "text": truncate_utf16(url, 200) })
                }
                WidgetActionKind::Prompt { text } => {
                    let t = truncate_utf16(text.trim(), 200);
                    json!({ "type": "prompt", "text": if t.is_empty() { "Run".to_owned() } else { t } })
                }
                WidgetActionKind::RunTask { scheduled_task_id } => {
                    json!({ "type": "runTask", "scheduledTaskId": scheduled_task_id })
                }
            };
            json!({
                "type": "button",
                "label": if safe_label.is_empty() { "Action".to_owned() } else { safe_label },
                "action": mapped_action,
                "tone": widget_tone_str(*tone),
            })
        }
    }
}

fn home_widget_to_t3_json(widget: &HomeWidget) -> Value {
    let title = if widget.title.trim().is_empty() {
        "Widget".to_owned()
    } else {
        widget.title.trim().to_owned()
    };
    let elements: Vec<Value> = widget.elements.iter().map(widget_element_to_t3_json).collect();
    let mut out = json!({
        "id": widget.id.as_str(),
        "title": title,
        "elements": elements,
        "createdAt": ms_i64_to_iso(widget.created_at_ms),
        "updatedAt": ms_i64_to_iso(widget.updated_at_ms),
    });
    if let Some(tid) = widget.thread_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
        && let Value::Object(ref mut map) = out
    {
        map.insert("threadId".to_owned(), Value::String(tid.to_owned()));
    }
    out
}

fn guest_share_list_item_to_t3_json(record: &GuestShareRecord) -> Value {
    json!({
        "threadId": record.thread_id.as_str(),
        "shareId": record.id.as_str(),
        "title": record.label.clone().unwrap_or_default(),
        "guestName": Value::Null,
        "expiresAt": ms_i64_to_iso(record.expires_at_ms),
    })
}

fn preview_session_to_t3_json(s: &PreviewSessionSnapshot) -> Value {
    let url = s.url.trim();
    let title = truncate_utf16(&s.title, 512);
    let nav_status = match s.status {
        PreviewStatus::Idle | PreviewStatus::Closed => json!({ "_tag": "Idle" }),
        PreviewStatus::Loading => {
            if url.is_empty() {
                json!({ "_tag": "Idle" })
            } else {
                json!({
                    "_tag": "Loading",
                    "url": truncate_utf16(url, 2_048),
                    "title": title,
                })
            }
        }
        PreviewStatus::Ready => {
            if url.is_empty() {
                json!({ "_tag": "Idle" })
            } else {
                json!({
                    "_tag": "Success",
                    "url": truncate_utf16(url, 2_048),
                    "title": title,
                })
            }
        }
        PreviewStatus::Error => {
            if url.is_empty() {
                json!({ "_tag": "Idle" })
            } else {
                json!({
                    "_tag": "LoadFailed",
                    "url": truncate_utf16(url, 2_048),
                    "title": title,
                    "code": -1,
                    "description": "Preview failed to load.",
                })
            }
        }
    };
    let thread_id = if s.thread_id.as_str().trim().is_empty() {
        "default"
    } else {
        s.thread_id.as_str().trim()
    };
    let tab_id = if s.tab_id.trim().is_empty() {
        "tab-1".to_owned()
    } else {
        truncate_utf16(s.tab_id.trim(), 128)
    };
    let updated_ms = i64::try_from(s.updated_at_ms).unwrap_or(0);
    let mut obj = json!({
        "threadId": thread_id,
        "tabId": tab_id,
        "navStatus": nav_status,
        "canGoBack": false,
        "canGoForward": false,
        "headless": s.headless,
        "updatedAt": ms_i64_to_iso(updated_ms),
    });
    let profile = s.profile_id.trim();
    if !profile.is_empty()
        && profile.len() <= 64
        && !profile.chars().any(char::is_control)
        && let Value::Object(ref mut map) = obj
    {
        map.insert("profileId".to_owned(), Value::String(profile.to_owned()));
    }
    obj
}

fn device_platform_str(platform: DevicePlatform) -> &'static str {
    match platform {
        DevicePlatform::Ios => "ios",
        DevicePlatform::Android => "android",
    }
}

fn device_info_to_t3_json(d: &DeviceInfo) -> Value {
    let host_id = if d.host_id.trim().is_empty() {
        "local"
    } else {
        d.host_id.trim()
    };
    let device_id = d.device_id.trim();
    let name = if d.name.trim().is_empty() {
        device_id
    } else {
        d.name.trim()
    };
    let booted = match d.state {
        DeviceRuntimeState::Booted | DeviceRuntimeState::Open => true,
        DeviceRuntimeState::Shutdown
        | DeviceRuntimeState::Booting
        | DeviceRuntimeState::Error => false,
    };
    json!({
        "hostId": truncate_utf16(host_id, 128),
        "id": truncate_utf16(device_id, 256),
        "platform": device_platform_str(d.platform),
        "name": name,
        "version": d.os_version,
        "booted": booted,
        "physical": false,
    })
}

/// Domain-scoped workflow/schedule/widget/preview/device/asset/mcp/peer/cloud RPC variants.
pub(crate) enum WorkflowsRpc {
    CloudUnsupported,
    WorkflowsSubscribe,
    WorkflowsCounts,
    WorkflowsGet,
    WorkflowsAbout,
    WorkflowsCancel,
    WorkflowsResume,
    WorkflowsGetDefinition,
    WorkflowsSaveDefinition,
    WorkflowsDeleteDefinition,
    ScheduledTasksSubscribe,
    ScheduledTasksUpsert,
    ScheduledTasksSetEnabled,
    ScheduledTasksDelete,
    ScheduledTasksRunNow,
    ScheduledTasksRotateWebhookToken,
    ScheduledTasksListWebhookDeliveries,
    ScheduledTasksGetWebhookDelivery,
    HomeWidgetsSubscribe,
    HomeWidgetsDelete,
    PreviewOpen,
    PreviewResize,
    PreviewAdjust,
    PreviewClose,
    PreviewList,
    PreviewClearProfile,
    PreviewReportStatus,
    PreviewStopLocalServer,
    SubscribePreviewEvents,
    SubscribeHtmlPreviewTheme,
    SubscribeDiscoveredLocalServers,
    SubscribeDeviceState,
    DeviceList,
    DeviceEasAccount,
    DeviceSimlockIdentity,
    DeviceTestHost,
    DeviceOpen,
    DeviceClose,
    DeviceShutdown,
    DeviceDetail,
    AssetsCreateUrl,
    AssetsPersistChatAttachments,
    AttachmentsCreateUploadUrl,
    AttachmentsDelete,
    HarnessPassthrough(RpcMethod),
    OpsPassthrough(RpcMethod),
    ThreadHandoffOptions,
    ThreadHandoffStart,
    ThreadHandoffCancel,
    ThreadHandoffAdopt,
    SecretsAnswerRequest,
    SecretsStorePasted,
    AgentFeedbackAnswerRequest,
}

/// Dispatches workflows, scheduled tasks, home widgets, previews, devices, assets,
/// attachments, MCP apps/gateway, peer links, thread handoffs, secrets, agent feedback,
/// guest shares, and hard-skipped cloud RPCs.
pub(crate) async fn dispatch(
    state: &AppState,
    method: WorkflowsRpc,
    params: Value,
) -> Result<Value, DomainError> {
    match method {
        WorkflowsRpc::CloudUnsupported => Err(DomainError::Forbidden {
            code: "unsupported_cloud_rpc",
            reason: "cloud_disabled",
            message: "Proprietary relay cloud RPCs are disabled on local falq hosts.".to_owned(),
        }),
        WorkflowsRpc::WorkflowsSubscribe => {
            let raw_runs = state
                .workflows
                .workflows
                .list(None, None, 100)
                .await
                .unwrap_or_default();
            let runs: Vec<Value> = raw_runs.iter().map(workflow_run_to_t3_json).collect();
            let mut questions = Vec::new();
            for run in &raw_runs {
                if matches!(run.status.as_str(), "waiting" | "paused")
                    && let Ok(Some(detail)) = state.workflows.workflows.get(&run.run_id).await
                {
                    for q in &detail.pending_awakeables {
                        questions.push(awakeable_to_t3_question_json(q));
                    }
                }
            }
            let workflows: Vec<Value> = state
                .workflows
                .workflows
                .list_definitions()
                .await
                .unwrap_or_default()
                .iter()
                .map(|def| {
                    json!({
                        "name": def.name,
                        "version": parse_version_number(&def.version),
                        "triggers": [],
                    })
                })
                .collect();
            Ok(json!({
                "workflows": workflows,
                "runs": runs,
                "questions": questions,
            }))
        }
        WorkflowsRpc::WorkflowsCounts => {
            let kind = params.get("kind").and_then(Value::as_str);
            let counts = state
                .workflows
                .workflows
                .counts(kind)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let needs_you = counts.paused.max(0);
            let active = (counts.running.max(0))
                .saturating_add(counts.waiting.max(0))
                .saturating_add(counts.paused.max(0));
            let total = active
                .saturating_add(counts.completed.max(0))
                .saturating_add(counts.failed_or_stopped.max(0))
                .saturating_add(counts.cancelled.max(0));
            Ok(json!({
                "needsYou": needs_you,
                "active": active,
                "total": total,
            }))
        }
        WorkflowsRpc::WorkflowsGet => {
            let run_id = params.get("runId").and_then(Value::as_str).unwrap_or("");
            let detail = state
                .workflows
                .workflows
                .get(run_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            match detail {
                Some(d) => Ok(workflow_detail_to_t3_json(&d)),
                None => Err(DomainError::NotFound {
                    resource: "workflow_run",
                    id: run_id.to_owned(),
                    code: "workflow_run_not_found",
                }),
            }
        }
        WorkflowsRpc::WorkflowsAbout => {
            let all_runs = state
                .workflows
                .workflows
                .list(None, None, 500)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let matched: Vec<&WorkflowRunDto> = all_runs
                .iter()
                .filter(|run| run_matches_about(run, &params))
                .collect();
            let mut questions = Vec::new();
            for run in &matched {
                if matches!(run.status.as_str(), "waiting" | "paused")
                    && let Ok(Some(detail)) = state.workflows.workflows.get(&run.run_id).await
                {
                    for q in &detail.pending_awakeables {
                        questions.push(awakeable_to_t3_question_json(q));
                    }
                }
            }
            let runs: Vec<Value> = matched
                .into_iter()
                .map(workflow_run_to_t3_json)
                .collect();
            Ok(json!({
                "runs": runs,
                "questions": questions,
            }))
        }
        WorkflowsRpc::WorkflowsCancel => {
            let run_id = params.get("runId").and_then(Value::as_str).unwrap_or("");
            let reason = params
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("cancelled");
            let _cancelled = state
                .workflows
                .workflows
                .cancel(run_id, reason)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
        WorkflowsRpc::WorkflowsResume => {
            let run_id = params.get("runId").and_then(Value::as_str).unwrap_or("");
            state
                .workflows
                .workflows
                .resume(run_id, None)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
        WorkflowsRpc::WorkflowsGetDefinition => {
            let summaries = state
                .workflows
                .workflows
                .list_definitions()
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let mut files = Vec::new();
            let mut revision: i64 = 0;
            for summary in summaries {
                if let Ok(Some(def)) = state.workflows.workflows.get_definition(&summary.name).await
                {
                    revision = revision.max(def.updated_at_ms);
                    files.push(json!({
                        "name": def.name,
                        "source": def.source,
                        "workflows": [format!("{}@{}", def.definition.name, def.definition.version)],
                        "problems": [],
                    }));
                }
            }
            Ok(json!({
                "directory": ".falq/workflows",
                "single": false,
                "files": files,
                "problems": [],
                "revision": revision.max(0),
                "problem": Value::Null,
            }))
        }
        WorkflowsRpc::WorkflowsSaveDefinition => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let source = params
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let fmt = match params.get("format").and_then(Value::as_str) {
                Some("json") => DefinitionFormat::Json,
                Some("toml") => DefinitionFormat::Toml,
                _ if source.trim_start().starts_with('{') || name.ends_with(".json") => {
                    DefinitionFormat::Json
                }
                _ => DefinitionFormat::Toml,
            };
            match state.workflows.workflows.save_definition(&source, fmt).await {
                Ok(_) => Ok(json!({
                    "changed": true,
                    "problems": [],
                })),
                Err(e) => {
                    let mut problem = json!({ "message": e.to_string() });
                    if !name.is_empty()
                        && let Value::Object(ref mut map) = problem
                    {
                        map.insert("file".to_owned(), Value::String(name));
                    }
                    Ok(json!({
                        "changed": false,
                        "problems": [problem],
                    }))
                }
            }
        }
        WorkflowsRpc::WorkflowsDeleteDefinition => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let deleted = state
                .workflows
                .workflows
                .delete_definition(name)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "changed": deleted, "problems": [] }))
        }
        WorkflowsRpc::ScheduledTasksSubscribe => {
            let tasks: Vec<Value> = state
                .workflows
                .scheduled_tasks
                .list()
                .await
                .unwrap_or_default()
                .iter()
                .map(scheduled_task_to_t3_json)
                .collect();
            Ok(json!({
                "tasks": tasks,
                "timeZone": "UTC",
            }))
        }
        WorkflowsRpc::ScheduledTasksUpsert => {
            let id_opt = params
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ScheduledTaskId::from);
            let schedule = params
                .get("schedule")
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "invalid_scheduled_task",
                    message: "missing schedule".to_owned(),
                    detail: None,
                })?;
            let parsed_schedule = parse_task_schedule_from_params(schedule)?;
            let name = params
                .get("title")
                .or_else(|| params.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("Scheduled task")
                .to_owned();
            let prompt = params
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let task = if let Some(id) = id_opt {
                state
                    .workflows
                    .scheduled_tasks
                    .update(UpdateScheduledTaskInput {
                        id,
                        name: Some(name),
                        prompt: Some(prompt),
                        workflow_name: None,
                        schedule: Some(parsed_schedule),
                        misfire_policy: None,
                        enabled: Some(enabled),
                    })
                    .await
                    .map_err(|e| DomainError::Internal(e.to_string()))?
            } else {
                state
                    .workflows
                    .scheduled_tasks
                    .create(CreateScheduledTaskInput {
                        name,
                        prompt,
                        workflow_name: params
                            .get("workflowName")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        schedule: parsed_schedule,
                        misfire_policy: falq_workflows::MisfirePolicy::default(),
                        enabled,
                    })
                    .await
                    .map_err(|e| DomainError::Internal(e.to_string()))?
            };
            Ok(json!({ "task": scheduled_task_to_t3_json(&task) }))
        }
        WorkflowsRpc::ScheduledTasksSetEnabled => {
            let id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let task = state
                .workflows
                .scheduled_tasks
                .set_enabled(&ScheduledTaskId::from(id), enabled)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "task": scheduled_task_to_t3_json(&task) }))
        }
        WorkflowsRpc::ScheduledTasksDelete => {
            let id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let _deleted = state
                .workflows
                .scheduled_tasks
                .delete(&ScheduledTaskId::from(id))
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "id": id }))
        }
        WorkflowsRpc::ScheduledTasksRunNow => {
            let id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let task_id = ScheduledTaskId::from(id);
            let _res = state
                .workflows
                .scheduled_tasks
                .run_now(&task_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let task = state
                .workflows
                .scheduled_tasks
                .get(&task_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?
                .ok_or_else(|| DomainError::NotFound {
                    resource: "scheduled_task",
                    id: id.to_owned(),
                    code: "scheduled_task_not_found",
                })?;
            Ok(json!({ "task": scheduled_task_to_t3_json(&task) }))
        }
        WorkflowsRpc::ScheduledTasksRotateWebhookToken => {
            let id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let task_id = ScheduledTaskId::from(id);
            let _token = state
                .workflows
                .scheduled_tasks
                .rotate_webhook_token(&task_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let task = state
                .workflows
                .scheduled_tasks
                .get(&task_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?
                .ok_or_else(|| DomainError::NotFound {
                    resource: "scheduled_task",
                    id: id.to_owned(),
                    code: "scheduled_task_not_found",
                })?;
            Ok(json!({ "task": scheduled_task_to_t3_json(&task) }))
        }
        WorkflowsRpc::ScheduledTasksListWebhookDeliveries => {
            let id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let deliveries: Vec<Value> = state
                .workflows
                .webhooks
                .list_deliveries(id, 50)
                .await
                .unwrap_or_default()
                .iter()
                .map(|d| webhook_delivery_to_t3_json(d, false))
                .collect();
            Ok(json!({ "deliveries": deliveries }))
        }
        WorkflowsRpc::ScheduledTasksGetWebhookDelivery => {
            let did = params
                .get("deliveryId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let delivery = state
                .workflows
                .webhooks
                .get_delivery(did)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            match delivery {
                Some(d) => Ok(json!({ "delivery": webhook_delivery_to_t3_json(&d, true) })),
                None => Err(DomainError::NotFound {
                    resource: "webhook_delivery",
                    id: did.to_owned(),
                    code: "webhook_delivery_not_found",
                }),
            }
        }
        WorkflowsRpc::HomeWidgetsSubscribe => {
            let list = state
                .workflows
                .home_widgets
                .list()
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let widgets: Vec<Value> = list.widgets.iter().map(home_widget_to_t3_json).collect();
            Ok(json!({ "widgets": widgets }))
        }
        WorkflowsRpc::HomeWidgetsDelete => {
            let id = params
                .get("widgetId")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let res = state
                .workflows
                .home_widgets
                .delete(&WidgetId::from(id))
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            serde_json::to_value(res).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::PreviewOpen => {
            let tid = thread_id_opt(&params).unwrap_or_else(|| ThreadId::from("default"));
            let url = params
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("http://localhost:3000")
                .to_owned();
            let snap = state
                .runtime_io
                .previews
                .open(PreviewOpenInput {
                    thread_id: tid,
                    tab_id: params
                        .get("tabId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    url,
                    profile_id: params
                        .get("profileId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    viewport_width: params
                        .get("viewportWidth")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok()),
                    viewport_height: params
                        .get("viewportHeight")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok()),
                    headless: true,
                })
                .await?;
            Ok(preview_session_to_t3_json(&snap))
        }
        WorkflowsRpc::PreviewResize => {
            let tid = thread_id_opt(&params).unwrap_or_else(|| ThreadId::from("default"));
            let tab_id = params
                .get("tabId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let snap = state
                .runtime_io
                .previews
                .resize(PreviewResizeInput {
                    thread_id: tid,
                    tab_id,
                    viewport_width: params
                        .get("viewportWidth")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok())
                        .unwrap_or(1280),
                    viewport_height: params
                        .get("viewportHeight")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok())
                        .unwrap_or(800),
                })
                .await?;
            Ok(preview_session_to_t3_json(&snap))
        }
        WorkflowsRpc::PreviewAdjust => {
            let tid = thread_id_opt(&params).unwrap_or_else(|| ThreadId::from("default"));
            let tab_id = params
                .get("tabId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let snap = state
                .runtime_io
                .previews
                .adjust(PreviewAdjustInput {
                    thread_id: tid,
                    tab_id,
                    zoom_percent: params
                        .get("zoomPercent")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok()),
                    url: params.get("url").and_then(Value::as_str).map(str::to_owned),
                })
                .await?;
            serde_json::to_value(snap).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::PreviewClose => {
            let tid = thread_id_opt(&params).unwrap_or_else(|| ThreadId::from("default"));
            let tab_id = params
                .get("tabId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            state
                .runtime_io
                .previews
                .close(PreviewCloseInput {
                    thread_id: tid,
                    tab_id,
                })
                .await?;
            Ok(Value::Null)
        }
        WorkflowsRpc::PreviewList => {
            let tid = thread_id_opt(&params);
            let res = state.runtime_io.previews.list(tid.as_ref()).await?;
            let sessions: Vec<Value> = res
                .sessions
                .iter()
                .map(preview_session_to_t3_json)
                .collect();
            Ok(json!({
                "sessions": sessions,
                "serverEpoch": state.hub.epoch(),
                "revision": res.revision,
            }))
        }
        WorkflowsRpc::PreviewClearProfile => {
            let profile = params
                .get("profileId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let _ = state.runtime_io.previews.clear_profile(profile).await?;
            Ok(Value::Null)
        }
        WorkflowsRpc::PreviewReportStatus => {
            let tid = thread_id_opt(&params).unwrap_or_else(|| ThreadId::from("default"));
            let tab_id = params
                .get("tabId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let snap = state
                .runtime_io
                .previews
                .report_status(PreviewReportStatusInput {
                    thread_id: tid,
                    tab_id,
                    status: PreviewStatus::Ready,
                    title: params
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    url: params.get("url").and_then(Value::as_str).map(str::to_owned),
                })
                .await?;
            serde_json::to_value(snap).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::PreviewStopLocalServer => {
            let port = params
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok())
                .filter(|p| *p > 0)
                .ok_or_else(|| DomainError::InvalidRequest {
                    reason: "invalid_port",
                    message: "port must be between 1 and 65535".to_owned(),
                    detail: None,
                })?;
            state.runtime_io.previews.stop_local_server(port)?;
            Ok(Value::Null)
        }
        WorkflowsRpc::SubscribePreviewEvents => {
            let res = state.runtime_io.previews.list(None).await?;
            let events: Vec<Value> = res
                .sessions
                .iter()
                .map(|s| {
                    json!({
                        "type": "opened",
                        "session": preview_session_to_t3_json(s),
                    })
                })
                .collect();
            if events.is_empty() {
                Ok(json!({
                    "type": "closed",
                    "threadId": "default",
                    "tabId": "none",
                    "serverEpoch": state.hub.epoch(),
                    "revision": res.revision.max(1),
                    "createdAt": falq_wire::now_iso_utc(),
                }))
            } else {
                Ok(Value::Array(events))
            }
        }
        WorkflowsRpc::SubscribeHtmlPreviewTheme => {
            let thread_id = params.get("threadId").and_then(Value::as_str).unwrap_or("");
            let settings_theme = state.ops.settings.snapshot().settings.default_theme;
            let explicit_theme = params.get("theme").and_then(|v| {
                v.as_str()
                    .or_else(|| v.get("appearance").and_then(Value::as_str))
            });
            let theme = if let Some(explicit) = explicit_theme {
                parse_preview_theme(explicit)
            } else if !settings_theme.trim().is_empty() {
                parse_preview_theme(&settings_theme)
            } else {
                parse_preview_theme(detect_environment_theme())
            };
            let _sub = state
                .runtime_io
                .previews
                .subscribe_html_theme_for_thread(thread_id, None, None);
            if explicit_theme.is_some() {
                state
                    .runtime_io
                    .previews
                    .set_html_preview_theme_for_thread(thread_id, theme);
            }
            Ok(json!(true))
        }
        WorkflowsRpc::SubscribeDiscoveredLocalServers => {
            let raw_servers = state
                .runtime_io
                .previews
                .scan_local_servers(&[3000, 4242, 5173, 8000, 8080]);
            let servers: Vec<Value> = raw_servers
                .into_iter()
                .map(|s| {
                    json!({
                        "host": "127.0.0.1",
                        "port": s.port,
                        "url": s.url,
                        "processName": Value::Null,
                        "pid": Value::Null,
                        "terminal": Value::Null,
                    })
                })
                .collect();
            Ok(json!({
                "servers": servers,
                "scannedAt": falq_wire::now_iso_utc(),
            }))
        }
        WorkflowsRpc::SubscribeDeviceState | WorkflowsRpc::DeviceList => {
            let raw_devices = state.runtime_io.devices.list()?;
            let devices: Vec<Value> = raw_devices
                .iter()
                .filter(|d| !d.device_id.trim().is_empty())
                .map(device_info_to_t3_json)
                .collect();
            let host_status = if devices.is_empty() { "idle" } else { "ready" };
            let mut host_statuses = Map::new();
            host_statuses.insert("local".to_owned(), json!({ "status": host_status }));
            for d in &raw_devices {
                let hid = d.host_id.trim();
                if !hid.is_empty() && hid.len() <= 128 && !host_statuses.contains_key(hid) {
                    host_statuses.insert(hid.to_owned(), json!({ "status": host_status }));
                }
            }
            let local_host = json!({
                "id": "local",
                "kind": "local",
                "label": "This machine",
                "platforms": [
                    { "platform": "ios", "available": cfg!(target_os = "macos") },
                    { "platform": "android", "available": false },
                ],
                "hubInstalled": false,
                "agentDeviceInstalled": false,
            });
            Ok(json!({
                "hostStatus": host_status,
                "hostStatuses": host_statuses,
                "hosts": [local_host],
                "devices": devices,
                "sessions": [],
                "onboardingCompleted": false,
                "agentAccessEnabled": false,
                "hubBasePath": "",
                "revision": 0,
            }))
        }
        WorkflowsRpc::DeviceEasAccount => {
            let _acct = state.runtime_io.devices.eas_account();
            Ok(json!({
                "signedInAs": "",
                "credentialSource": "settings",
                "apps": [],
            }))
        }
        WorkflowsRpc::DeviceSimlockIdentity => {
            let _id = state.runtime_io.devices.simlock_identity();
            Ok(json!({
                "gatewayUrl": "https://simlock.local",
                "signedInAs": "",
                "tokenSource": "settings",
            }))
        }
        WorkflowsRpc::DeviceTestHost => {
            let host_id = params
                .get("hostId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("local");
            let _res = state.runtime_io.devices.test_host(host_id)?;
            Ok(json!({
                "id": host_id,
                "label": if host_id == "local" { "This machine" } else { host_id },
                "platforms": [
                    { "platform": "ios", "available": cfg!(target_os = "macos") },
                    { "platform": "android", "available": false },
                ],
                "hubInstalled": false,
                "agentDeviceInstalled": false,
                "kind": "local",
            }))
        }
        WorkflowsRpc::DeviceOpen => {
            let id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let res = state.runtime_io.devices.open(id)?;
            serde_json::to_value(res).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::DeviceClose => {
            let id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let res = state.runtime_io.devices.close(id)?;
            serde_json::to_value(res).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::DeviceShutdown => {
            let id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let res = state.runtime_io.devices.shutdown(id)?;
            serde_json::to_value(res).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::DeviceDetail => {
            let id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let res = state.runtime_io.devices.detail(id)?;
            serde_json::to_value(res).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::AssetsCreateUrl => {
            let blob_id = params
                .pointer("/resource/attachmentId")
                .or_else(|| params.get("blobId"))
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            let raw_name = params
                .pointer("/resource/fileName")
                .and_then(Value::as_str)
                .unwrap_or("render.html")
                .trim();
            let safe_name: String = raw_name
                .chars()
                .filter(|c| !matches!(c, '/' | '\\' | '?' | '#' | ' '))
                .collect();
            let file_name = if safe_name.is_empty() || safe_name == "." || safe_name == ".." {
                "render.html".to_owned()
            } else {
                safe_name
            };
            let ttl_ms = params
                .get("ttlSeconds")
                .and_then(Value::as_u64)
                .unwrap_or(600)
                .saturating_mul(1000) as i64;
            let expires_at = jiff::Timestamp::now().as_millisecond() + ttl_ms;
            let safe_id = if blob_id.is_empty() {
                "missing".to_owned()
            } else {
                blob_id
            };
            Ok(json!({
                "relativeUrl": format!("/api/assets/{safe_id}/{file_name}"),
                "expiresAt": expires_at,
            }))
        }
        WorkflowsRpc::AssetsPersistChatAttachments => {
            let tid = thread_id_opt(&params).unwrap_or_else(|| ThreadId::from("default"));
            let raw_items = params
                .get("attachments")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut b64_inputs = Vec::new();
            let mut persisted = Vec::new();
            for item in raw_items {
                let filename = item
                    .get("filename")
                    .or_else(|| item.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("attachment.bin")
                    .to_owned();
                let mime_type = item
                    .get("mimeType")
                    .or_else(|| item.get("contentType"))
                    .and_then(Value::as_str)
                    .unwrap_or("application/octet-stream")
                    .to_owned();
                if let Some(data_b64) = item
                    .get("dataBase64")
                    .or_else(|| item.get("data_base64"))
                    .and_then(Value::as_str)
                {
                    b64_inputs.push(ChatAttachmentInput {
                        filename,
                        mime_type,
                        data_base64: data_b64.to_owned(),
                    });
                } else if let Some(text) = item
                    .get("content")
                    .or_else(|| item.get("text"))
                    .and_then(Value::as_str)
                {
                    let meta = state
                        .store
                        .put_blob(
                            mime_type.clone(),
                            filename.clone(),
                            tid.to_string(),
                            text.as_bytes(),
                        )
                        .await
                        .map_err(|e| {
                            DomainError::Internal(format!("persist attachment blob: {e}"))
                        })?;
                    let signed = state.runtime_io.assets.create_url(CreateAssetUrlInput {
                        blob_id: meta.id.clone(),
                        thread_id: Some(tid.clone()),
                        ttl_seconds: None,
                    })?;
                    persisted.push(json!({
                        "blobId": meta.id,
                        "filename": meta.filename,
                        "mimeType": meta.mime_type,
                        "sizeBytes": meta.size_bytes.max(0) as u64,
                        "url": signed.url,
                    }));
                } else if let Some(blob_id) = item
                    .get("blobId")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    let (summary, _data, _etag) =
                        state.runtime_io.assets.get_asset(blob_id).await?;
                    let signed = state.runtime_io.assets.create_url(CreateAssetUrlInput {
                        blob_id: summary.blob_id.clone(),
                        thread_id: Some(tid.clone()),
                        ttl_seconds: None,
                    })?;
                    persisted.push(json!({
                        "blobId": summary.blob_id,
                        "filename": summary.filename,
                        "mimeType": summary.mime_type,
                        "sizeBytes": summary.size_bytes,
                        "url": signed.url,
                    }));
                }
            }
            if !b64_inputs.is_empty() {
                let res = state
                    .runtime_io
                    .assets
                    .persist_chat_attachments(PersistChatAttachmentsInput {
                        thread_id: tid,
                        attachments: b64_inputs,
                    })
                    .await?;
                for att in res.attachments {
                    persisted.push(
                        serde_json::to_value(att)
                            .map_err(|e| DomainError::Internal(e.to_string()))?,
                    );
                }
            }
            Ok(json!({ "attachments": persisted }))
        }
        WorkflowsRpc::AttachmentsCreateUploadUrl => {
            let tid = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let filename = params
                .get("name")
                .or_else(|| params.get("filename"))
                .and_then(Value::as_str)
                .unwrap_or("upload.bin");
            let mime = params
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream");
            let size_bytes = params
                .get("sizeBytes")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let claim = state
                .orchestration
                .attachments_create_upload_url(tid, filename, mime, size_bytes)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            let att_id = claim.claim_id.clone();
            Ok(json!({
                "attachmentId": att_id,
                "relativeUrl": format!("/api/attachments/upload/{att_id}"),
                "expiresAt": jiff::Timestamp::now().as_millisecond() + 3_600_000,
            }))
        }
        WorkflowsRpc::AttachmentsDelete => {
            let claim_id = params
                .get("claimId")
                .or_else(|| params.get("attachmentId"))
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = state
                .orchestration
                .attachments_delete(claim_id)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
        WorkflowsRpc::HarnessPassthrough(raw) => {
            if raw == RpcMethod::McpGatewayServers {
                return Ok(json!({ "enabled": true, "servers": [] }));
            }
            if raw == RpcMethod::McpGatewayServerIcons {
                return Ok(json!({ "icons": {} }));
            }
            if raw == RpcMethod::McpAppsUpdateModelContext {
                return Ok(Value::Null);
            }
            state
                .harnesses
                .dispatch_rpc(raw, params, CallerModeCeiling::default())
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?
                .ok_or_else(|| DomainError::NotFound {
                    resource: "rpc_method",
                    id: raw.as_ref().to_owned(),
                    code: "unknown_rpc_method",
                })
        }
        WorkflowsRpc::OpsPassthrough(raw) => {
            if raw == RpcMethod::PeerLinksList || raw == RpcMethod::PeerLinksNames {
                return Ok(json!({ "links": [] }));
            }
            if raw == RpcMethod::PeerLinksSubscribeThread {
                return Ok(json!({ "kind": "synchronized", "throughSequence": 0 }));
            }
            if raw == RpcMethod::PeerLinksThreadHistoryPage {
                return Ok(json!({
                    "snapshotSequence": 0,
                    "items": [],
                    "nextCursor": Value::Null,
                    "hasMoreHistory": false,
                    "subagents": [],
                    "messages": [],
                }));
            }
            if raw == RpcMethod::PeerLinksThreadItem {
                return Ok(json!({ "item": Value::Null }));
            }
            if raw == RpcMethod::PeerLinksPairClient || raw == RpcMethod::PeerLinksPairLink {
                return Ok(json!({
                    "type": "unsupported",
                    "environmentId": state.store.environment_id(),
                    "label": "falq",
                    "urls": [],
                    "reason": "refused",
                }));
            }
            if raw == RpcMethod::GuestShareList {
                let tid = thread_id_opt(&params);
                let records = state.ops.guest.list(tid).await?;
                let shares: Vec<Value> = records
                    .iter()
                    .map(guest_share_list_item_to_t3_json)
                    .collect();
                Ok(json!({ "shares": shares }))
            } else if raw == RpcMethod::GuestShareCreate {
                let input: falq_ops::guest::GuestShareCreateInput = serde_json::from_value(params)
                    .map_err(|e| DomainError::InvalidRequest {
                        reason: "invalid_guest_share",
                        message: e.to_string(),
                        detail: None,
                    })?;
                let res = state.ops.guest.create(input).await?;
                let host = std::env::var("HOSTNAME")
                    .ok()
                    .map(|h| h.trim().to_owned())
                    .filter(|h| !h.is_empty())
                    .unwrap_or_else(|| "localhost".to_owned());
                Ok(json!({
                    "url": format!(
                        "https://{host}/api/guest?share={}&token={}",
                        res.share.id.as_str(),
                        res.invite_token
                    ),
                    "share": {
                        "id": res.share.id.as_str(),
                        "host": host,
                        "createdAt": ms_i64_to_iso(res.share.created_at_ms),
                        "expiresAt": ms_i64_to_iso(res.share.expires_at_ms),
                        "guestName": Value::Null,
                        "messages": [],
                    },
                }))
            } else {
                state.ops.dispatch(raw, params).await
            }
        }
        WorkflowsRpc::ThreadHandoffOptions => {
            let tid = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let options = state
                .orchestration
                .handoff_options(tid)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "options": options }))
        }
        WorkflowsRpc::ThreadHandoffStart => {
            let tid = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let provider = params
                .get("targetProvider")
                .and_then(Value::as_str)
                .unwrap_or("claudeAgent");
            let ws = params
                .get("targetWorkspace")
                .and_then(Value::as_str)
                .unwrap_or(".");
            let summary = params
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("");
            let rec = state
                .orchestration
                .handoff_start(tid, provider, ws, summary)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({
                "state": "pending",
                "handoffId": rec.handoff_id,
                "environmentId": state.store.environment_id(),
                "label": provider,
            }))
        }
        WorkflowsRpc::ThreadHandoffCancel => {
            let hid = params
                .get("handoffId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let cancelled = state
                .orchestration
                .handoff_cancel(hid)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "cancelled": cancelled, "handoffId": hid }))
        }
        WorkflowsRpc::ThreadHandoffAdopt => {
            let hid = params
                .get("handoffId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let target_tid = params
                .get("targetThreadId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let rec = state
                .orchestration
                .handoff_adopt(hid, target_tid)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            serde_json::to_value(rec).map_err(|e| DomainError::Internal(e.to_string()))
        }
        WorkflowsRpc::SecretsAnswerRequest => {
            let tid = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let req_id = params
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let key = params.get("key").and_then(Value::as_str).unwrap_or("");
            let val = params.get("value").and_then(Value::as_str).unwrap_or("");
            state
                .orchestration
                .secrets_answer_request(tid, req_id, key, val)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
        WorkflowsRpc::SecretsStorePasted => {
            let key = params
                .get("key")
                .or_else(|| params.get("name"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("pasted-secret");
            let val = params.get("value").and_then(Value::as_str).unwrap_or("");
            state
                .orchestration
                .secrets_store_pasted(key, val)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(json!({ "file": format!(".falq/secrets/{key}") }))
        }
        WorkflowsRpc::AgentFeedbackAnswerRequest => {
            let tid = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let req_id = params
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let decision = params
                .get("decision")
                .and_then(Value::as_str)
                .unwrap_or("approve");
            let comment = params
                .get("comment")
                .and_then(Value::as_str)
                .unwrap_or("");
            let _rec = state
                .orchestration
                .agent_feedback_answer_request(tid, req_id, decision, comment)
                .await
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            Ok(Value::Null)
        }
    }
}
