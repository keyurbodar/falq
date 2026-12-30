//! Webhooks Engine (`hmac` + `sha2` + `subtle` + `cel`).
//!
//! Features:
//! - Constant-time HMAC-SHA256 verification (GitHub `X-Hub-Signature-256`,
//!   generic/Falq `X-Falq-Signature`, Stripe `t=...,v1=...`, raw hex or base64).
//! - Delivery deduplication & coalescing matching T3 `067_WebhookDedupe.ts`.
//! - `cel` filter expression evaluation against the webhook request context.
//! - Relay delivery audit log (`list_webhook_deliveries` / `get_webhook_delivery`).

use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine as _;
use falq_store::{Store, StoreError};
use hmac::{Hmac, Mac};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use ts_rs::TS;
use utoipa::ToSchema;

use crate::definition::json_to_cel;
use crate::{WorkflowError, now_ms};

type HmacSha256 = Hmac<Sha256>;

/// Default replay-key retention window matching T3 `webhookDedupe.ts` (7 days).
pub const DEFAULT_REPLAY_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
/// Default coalescing window matching T3 `webhookDedupe.ts` (120 seconds).
pub const DEFAULT_COALESCE_WINDOW_SECS: u64 = 120;

/// Supported webhook signature encodings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SignatureEncoding {
    #[default]
    Hex,
    Base64,
}

/// Webhook HMAC-SHA256 verification scheme.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSignatureConfig {
    /// Header name (matched case-insensitively), e.g. `X-Hub-Signature-256` or `X-Falq-Signature`.
    pub header: String,
    /// Optional prefix stripped before decoding, e.g. `"sha256="`.
    #[serde(default)]
    pub prefix: String,
    /// Digest encoding (`hex` | `base64`).
    #[serde(default)]
    pub encoding: SignatureEncoding,
}

impl WebhookSignatureConfig {
    /// Preset for GitHub webhooks (`X-Hub-Signature-256: sha256=<hex>`).
    #[must_use]
    pub fn github() -> Self {
        Self {
            header: "x-hub-signature-256".to_owned(),
            prefix: "sha256=".to_owned(),
            encoding: SignatureEncoding::Hex,
        }
    }

    /// Preset for generic / Falq webhooks (`X-Falq-Signature: sha256=<hex>`).
    #[must_use]
    pub fn falq() -> Self {
        Self {
            header: "x-falq-signature".to_owned(),
            prefix: "sha256=".to_owned(),
            encoding: SignatureEncoding::Hex,
        }
    }
}

/// Incoming webhook HTTP request metadata used for verification, dedupe, and CEL filtering.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body_text: String,
}

/// Outcome of webhook deduplication check (`067_WebhookDedupe.ts` parity).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DedupeDecision {
    /// Dispatch immediately.
    Run,
    /// Replay key already seen within TTL — drop duplicate safely.
    Duplicate,
    /// Added to a pending coalescing window.
    Pending,
    /// Merged into an existing pending coalescing window.
    Coalesced,
}

/// Persisted webhook delivery audit record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebhookDeliveryRecord {
    pub delivery_id: String,
    pub task_id: String,
    pub status: String,
    pub decision: String,
    pub replay_key: String,
    pub headers_json: String,
    pub body_text: String,
    pub received_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_text: Option<String>,
}

/// Constant-time comparison of two strings via SHA-256 digests so lengths do not leak.
#[must_use]
pub fn constant_time_equals(a: &str, b: &str) -> bool {
    let left = Sha256::digest(a.as_bytes());
    let right = Sha256::digest(b.as_bytes());
    bool::from(left.as_slice().ct_eq(right.as_slice()))
}

/// Computes an HMAC-SHA256 digest over `body` using `secret`.
pub fn compute_hmac_sha256(secret: &str, body: &[u8]) -> Result<[u8; 32], WorkflowError> {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|e| WorkflowError::Validation(format!("invalid HMAC secret: {e}")))?;
    mac.update(body);
    let result = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&result);
    Ok(out)
}

/// Verifies a webhook HMAC-SHA256 signature in constant time (`subtle::ConstantTimeEq`).
#[must_use]
pub fn verify_webhook_signature(
    config: &WebhookSignatureConfig,
    secret: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
) -> bool {
    let Some(raw_header) = lookup_header_ci(headers, &config.header) else {
        return false;
    };
    let trimmed = raw_header.trim();
    let candidate = if config.prefix.is_empty() {
        trimmed
    } else {
        let Some(rest) = strip_prefix_ci(trimmed, &config.prefix) else {
            return false;
        };
        rest
    };

    let provided_bytes = match config.encoding {
        SignatureEncoding::Hex => match hex::decode(candidate.to_ascii_lowercase()) {
            Ok(b) => b,
            Err(_) => return false,
        },
        SignatureEncoding::Base64 => match base64::engine::general_purpose::STANDARD.decode(candidate)
        {
            Ok(b) => b,
            Err(_) => return false,
        },
    };

    let Ok(expected) = compute_hmac_sha256(secret, body) else {
        return false;
    };
    bool::from(provided_bytes.as_slice().ct_eq(expected.as_slice()))
}

/// Verifies a Stripe-style `t=<unix_secs>,v1=<hex_hmac>` signature header over `<t>.<body>`.
#[must_use]
pub fn verify_stripe_signature(
    header_value: &str,
    secret: &str,
    body: &[u8],
    now_unix_secs: i64,
    tolerance_secs: i64,
) -> bool {
    let mut timestamp: Option<&str> = None;
    let mut sigs: Vec<&str> = Vec::new();
    for part in header_value.split(',') {
        let trimmed = part.trim();
        if let Some(t) = trimmed.strip_prefix("t=") {
            timestamp = Some(t);
        } else if let Some(v1) = trimmed.strip_prefix("v1=") {
            sigs.push(v1);
        }
    }
    let Some(ts_str) = timestamp else {
        return false;
    };
    let Ok(ts) = ts_str.parse::<i64>() else {
        return false;
    };
    if tolerance_secs > 0 && (now_unix_secs - ts).abs() > tolerance_secs {
        return false;
    }

    let mut signed_payload = Vec::with_capacity(ts_str.len() + 1 + body.len());
    signed_payload.extend_from_slice(ts_str.as_bytes());
    signed_payload.push(b'.');
    signed_payload.extend_from_slice(body);
    let Ok(expected) = compute_hmac_sha256(secret, &signed_payload) else {
        return false;
    };

    sigs.iter().any(|sig| {
        hex::decode(sig.to_ascii_lowercase())
            .map(|b| bool::from(b.as_slice().ct_eq(expected.as_slice())))
            .unwrap_or(false)
    })
}

/// Evaluates a CEL filter expression against a [`WebhookRequest`].
///
/// Exposed variables:
/// - `method` (string)
/// - `path` (string)
/// - `query` (string)
/// - `headers` (map<string, string> — lowercased keys)
/// - `body` (parsed JSON value if valid JSON, otherwise raw string)
pub fn evaluate_cel_filter(expr: &str, request: &WebhookRequest) -> Result<bool, WorkflowError> {
    let program = cel::Program::compile(expr)
        .map_err(|e| WorkflowError::Validation(format!("invalid CEL filter: {e}")))?;
    let mut ctx = cel::Context::default();
    let _ = ctx.add_variable("method", cel::Value::String(Arc::new(request.method.clone())));
    let _ = ctx.add_variable("path", cel::Value::String(Arc::new(request.path.clone())));
    let _ = ctx.add_variable("query", cel::Value::String(Arc::new(request.query.clone())));

    let lower_headers: HashMap<cel::objects::Key, cel::Value> = request
        .headers
        .iter()
        .map(|(k, v)| {
            (
                cel::objects::Key::String(Arc::new(k.to_ascii_lowercase())),
                cel::Value::String(Arc::new(v.clone())),
            )
        })
        .collect();
    let _ = ctx.add_variable("headers", cel::Value::Map(lower_headers.into()));

    let body_val = match serde_json::from_str::<serde_json::Value>(&request.body_text) {
        Ok(json) => json_to_cel(&json),
        Err(_) => cel::Value::String(Arc::new(request.body_text.clone())),
    };
    let _ = ctx.add_variable("body", body_val);

    match program.execute(&ctx) {
        Ok(cel::Value::Bool(b)) => Ok(b),
        Ok(other) => Err(WorkflowError::Validation(format!(
            "CEL filter must return bool, got {other:?}"
        ))),
        Err(e) => Err(WorkflowError::Validation(format!("CEL filter eval error: {e}"))),
    }
}

fn lookup_header_ci<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn strip_prefix_ci<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    if value.len() < prefix.len() {
        return None;
    }
    let head = value.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        value.get(prefix.len()..)
    } else {
        None
    }
}

/// Persisted webhook deduplication & delivery audit store (`067_WebhookDedupe.ts` parity).
#[derive(Clone, Debug)]
pub struct WebhookEngine {
    store: Arc<Store>,
}

impl WebhookEngine {
    /// Creates a new [`WebhookEngine`] backed by `store`.
    #[must_use]
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    /// Computes a deterministic SHA-256 hex digest for a replay or coalesce key string.
    #[must_use]
    pub fn digest_key(raw: &str) -> String {
        if raw.trim().is_empty() {
            String::new()
        } else {
            hex::encode(Sha256::digest(raw.as_bytes()))
        }
    }

    /// Atomically checks replay deduplication and optional coalescing window, and records the delivery log.
    pub async fn accept_delivery(
        &self,
        task_id: &str,
        delivery_id: &str,
        replay_key_raw: Option<&str>,
        coalesce_key_raw: Option<&str>,
        coalesce_window_secs: u64,
        request: &WebhookRequest,
    ) -> Result<DedupeDecision, WorkflowError> {
        let now = now_ms();
        let replay_key = replay_key_raw.map(Self::digest_key).unwrap_or_default();
        let coalesce_key = coalesce_key_raw.map(Self::digest_key).unwrap_or_default();
        let task_owned = task_id.to_owned();
        let del_id = delivery_id.to_owned();
        let headers_json = serde_json::to_string(&request.headers)?;
        let req_json = serde_json::to_string(request)?;
        let body_text = request.body_text.clone();
        let window_ms = (coalesce_window_secs.max(1) as i64).saturating_mul(1_000);

        let decision = self
            .store
            .write(move |conn| {
                // Prune expired replay keys.
                let _ = conn.execute(
                    "DELETE FROM scheduled_task_webhook_replay_keys WHERE expires_at_ms <= ?1",
                    [now],
                );

                // 1. Replay check.
                if !replay_key.is_empty() {
                    let exists: Option<i64> = conn
                        .query_row(
                            "SELECT 1 FROM scheduled_task_webhook_replay_keys
                             WHERE task_id = ?1 AND replay_key = ?2 AND expires_at_ms > ?3 LIMIT 1",
                            params![task_owned, replay_key, now],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if exists.is_some() {
                        insert_delivery_log(
                            conn,
                            &del_id,
                            &task_owned,
                            "skipped",
                            "duplicate",
                            &replay_key,
                            &headers_json,
                            &body_text,
                            now,
                            None,
                        )?;
                        return Ok(DedupeDecision::Duplicate);
                    }
                }

                // 2. Coalescing check.
                let decision = if !coalesce_key.is_empty() {
                    let pending_id: Option<String> = conn
                        .query_row(
                            "SELECT delivery_id FROM scheduled_task_webhook_pending
                             WHERE task_id = ?1 AND coalesce_key = ?2 AND state = 'pending' AND due_at_ms > ?3
                             LIMIT 1",
                            params![task_owned, coalesce_key, now],
                            |r| r.get(0),
                        )
                        .optional()?;

                    if let Some(owner_id) = pending_id {
                        conn.execute(
                            "UPDATE scheduled_task_webhook_pending
                             SET request_json = ?1,
                                 delivery_ids_json = json_insert(delivery_ids_json, '$[#]', ?2)
                             WHERE delivery_id = ?3",
                            params![req_json, del_id, owner_id],
                        )?;
                        if !replay_key.is_empty() {
                            conn.execute(
                                "INSERT OR IGNORE INTO scheduled_task_webhook_replay_keys
                                 (task_id, replay_key, delivery_id, expires_at_ms)
                                 VALUES (?1, ?2, ?3, ?4)",
                                params![
                                    task_owned,
                                    replay_key,
                                    owner_id,
                                    now.saturating_add(DEFAULT_REPLAY_TTL_MS)
                                ],
                            )?;
                        }
                        DedupeDecision::Coalesced
                    } else {
                        conn.execute(
                            "UPDATE scheduled_task_webhook_pending SET state = 'dispatching'
                             WHERE task_id = ?1 AND coalesce_key = ?2 AND state = 'pending' AND due_at_ms <= ?3",
                            params![task_owned, coalesce_key, now],
                        )?;
                        conn.execute(
                            "INSERT INTO scheduled_task_webhook_pending
                             (delivery_id, task_id, coalesce_key, due_at_ms, state, request_json, delivery_ids_json)
                             VALUES (?1, ?2, ?3, ?4, 'pending', ?5, json_array(?6))",
                            params![
                                del_id,
                                task_owned,
                                coalesce_key,
                                now.saturating_add(window_ms),
                                req_json,
                                del_id
                            ],
                        )?;
                        if !replay_key.is_empty() {
                            conn.execute(
                                "INSERT OR IGNORE INTO scheduled_task_webhook_replay_keys
                                 (task_id, replay_key, delivery_id, expires_at_ms)
                                 VALUES (?1, ?2, ?3, ?4)",
                                params![
                                    task_owned,
                                    replay_key,
                                    del_id,
                                    now.saturating_add(DEFAULT_REPLAY_TTL_MS)
                                ],
                            )?;
                        }
                        DedupeDecision::Pending
                    }
                } else {
                    if !replay_key.is_empty() {
                        conn.execute(
                            "INSERT OR IGNORE INTO scheduled_task_webhook_replay_keys
                             (task_id, replay_key, delivery_id, expires_at_ms)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![
                                task_owned,
                                replay_key,
                                del_id,
                                now.saturating_add(DEFAULT_REPLAY_TTL_MS)
                            ],
                        )?;
                    }
                    DedupeDecision::Run
                };

                let decision_str = match decision {
                    DedupeDecision::Run => "run",
                    DedupeDecision::Duplicate => "duplicate",
                    DedupeDecision::Pending => "pending",
                    DedupeDecision::Coalesced => "coalesced",
                };
                insert_delivery_log(
                    conn,
                    &del_id,
                    &task_owned,
                    "accepted",
                    decision_str,
                    &replay_key,
                    &headers_json,
                    &body_text,
                    now,
                    None,
                )?;
                Ok(decision)
            })
            .await?;

        Ok(decision)
    }

    /// Releases replay keys belonging to a failed/rolled-back delivery.
    pub async fn release_replay(&self, delivery_id: &str) -> Result<(), WorkflowError> {
        let id = delivery_id.to_owned();
        self.store
            .write(move |conn| {
                conn.execute(
                    "DELETE FROM scheduled_task_webhook_replay_keys WHERE delivery_id = ?1",
                    [&id],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    /// Lists recorded webhook deliveries for a task (newest first).
    pub async fn list_deliveries(
        &self,
        task_id: &str,
        limit: usize,
    ) -> Result<Vec<WebhookDeliveryRecord>, WorkflowError> {
        let t_id = task_id.to_owned();
        let lim = limit.clamp(1, 500) as i64;
        let rows = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT delivery_id, task_id, status, decision, replay_key, headers_json, body_text, received_at_ms, error_text
                     FROM webhook_delivery_log
                     WHERE task_id = ?1
                     ORDER BY received_at_ms DESC
                     LIMIT ?2",
                )?;
                let out = stmt
                    .query_map(params![t_id, lim], map_delivery_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }

    /// Fetches a single webhook delivery log entry by `delivery_id`.
    pub async fn get_delivery(
        &self,
        delivery_id: &str,
    ) -> Result<Option<WebhookDeliveryRecord>, WorkflowError> {
        let id = delivery_id.to_owned();
        let row = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT delivery_id, task_id, status, decision, replay_key, headers_json, body_text, received_at_ms, error_text
                     FROM webhook_delivery_log
                     WHERE delivery_id = ?1 LIMIT 1",
                )?;
                Ok(stmt.query_row([&id], map_delivery_row).optional()?)
            })
            .await?;
        Ok(row)
    }
}

#[allow(clippy::too_many_arguments)]
fn insert_delivery_log(
    conn: &rusqlite::Connection,
    delivery_id: &str,
    task_id: &str,
    status: &str,
    decision: &str,
    replay_key: &str,
    headers_json: &str,
    body_text: &str,
    received_at_ms: i64,
    error_text: Option<&str>,
) -> Result<(), StoreError> {
    conn.execute(
        "INSERT OR REPLACE INTO webhook_delivery_log
         (delivery_id, task_id, status, decision, replay_key, headers_json, body_text, received_at_ms, error_text)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            delivery_id,
            task_id,
            status,
            decision,
            replay_key,
            headers_json,
            body_text,
            received_at_ms,
            error_text
        ],
    )?;
    Ok(())
}

fn map_delivery_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WebhookDeliveryRecord> {
    Ok(WebhookDeliveryRecord {
        delivery_id: r.get(0)?,
        task_id: r.get(1)?,
        status: r.get(2)?,
        decision: r.get(3)?,
        replay_key: r.get(4)?,
        headers_json: r.get(5)?,
        body_text: r.get(6)?,
        received_at_ms: r.get(7)?,
        error_text: r.get(8)?,
    })
}

/// Evaluates a jq-style dot/index path expression (e.g. `.pull_request.head.sha` or `.commits[0].id`)
/// against a webhook JSON payload.
#[must_use]
pub fn extract_jq_path<'a>(payload: &'a serde_json::Value, expr: &str) -> Option<&'a serde_json::Value> {
    let trimmed = expr.trim();
    if trimmed == "." || trimmed.is_empty() {
        return Some(payload);
    }
    let mut cur = payload;
    for raw_seg in trimmed.trim_start_matches('.').split('.') {
        if raw_seg.is_empty() {
            continue;
        }
        if let Some((field, rest)) = raw_seg.split_once('[') {
            if !field.is_empty() {
                cur = cur.get(field)?;
            }
            let idx_str = rest.strip_suffix(']')?;
            let idx: usize = idx_str.parse().ok()?;
            cur = cur.get(idx)?;
        } else {
            cur = cur.get(raw_seg)?;
        }
    }
    Some(cur)
}
