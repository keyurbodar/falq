//! Rate-limit detection and zero-RAM auto-recovery using `falq_durable::Kernel::sleep`.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use falq_durable::{DurableError, Kernel};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

const DEFAULT_WAIT_SECS: u64 = 60;
const MIN_WAIT_SECS: u64 = 1;
const MAX_WAIT_SECS: u64 = 24 * 60 * 60;

/// How the rate-limit reset window was inferred.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RateLimitSource {
    RetryAfterSeconds,
    BodyDuration,
    DefaultBackoff,
}

/// Detected provider rate-limit window.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindow {
    pub wait_duration: Duration,
    pub reset_at_ms: i64,
    pub source: RateLimitSource,
    pub reason: String,
}

/// Detects HTTP 429/529 or body-encoded rate limits and computes the reset window.
#[must_use]
pub fn detect_rate_limit(
    status_code: u16,
    retry_after_header: Option<&str>,
    body: &str,
) -> Option<RateLimitWindow> {
    detect_rate_limit_at(status_code, retry_after_header, body, now_ms())
}

/// Deterministic variant of [`detect_rate_limit`] taking an explicit `now_ms` timestamp.
#[must_use]
pub fn detect_rate_limit_at(
    status_code: u16,
    retry_after_header: Option<&str>,
    body: &str,
    now_ms: i64,
) -> Option<RateLimitWindow> {
    let lower = body.to_ascii_lowercase();
    let body_match = contains_rate_limit_marker(&lower);
    let status_match = status_code == 429 || status_code == 529;
    if !status_match && !body_match {
        return None;
    }

    if let Some(secs) = retry_after_header.and_then(parse_retry_after_seconds) {
        let clamped = clamp_wait(secs);
        return Some(RateLimitWindow {
            wait_duration: clamped,
            reset_at_ms: now_ms.saturating_add(clamped.as_millis() as i64),
            source: RateLimitSource::RetryAfterSeconds,
            reason: format!("HTTP {status_code} with Retry-After header ({}s)", clamped.as_secs()),
        });
    }

    if let Some(secs) = parse_body_duration_seconds(&lower) {
        let clamped = clamp_wait(secs);
        return Some(RateLimitWindow {
            wait_duration: clamped,
            reset_at_ms: now_ms.saturating_add(clamped.as_millis() as i64),
            source: RateLimitSource::BodyDuration,
            reason: format!("rate limit message specifying {}s backoff", clamped.as_secs()),
        });
    }

    let wait = Duration::from_secs(DEFAULT_WAIT_SECS);
    Some(RateLimitWindow {
        wait_duration: wait,
        reset_at_ms: now_ms.saturating_add(wait.as_millis() as i64),
        source: RateLimitSource::DefaultBackoff,
        reason: if status_match {
            format!("HTTP {status_code} rate limit (default {}s backoff)", DEFAULT_WAIT_SECS)
        } else {
            format!("rate limit detected in response body (default {}s backoff)", DEFAULT_WAIT_SECS)
        },
    })
}

/// Parks `run_id` using `falq-durable`'s zero-RAM timer until `window.reset_at_ms`.
///
/// Returns `Err(DurableError::Suspended)` when newly parked and `Ok(())` on replay once elapsed.
pub async fn park_until_reset(
    kernel: &Kernel,
    run_id: &str,
    window: &RateLimitWindow,
) -> Result<(), DurableError> {
    let timer_name = format!("rate_limit_reset_{}", window.reset_at_ms);
    kernel.sleep(run_id, &timer_name, window.wait_duration).await
}

fn contains_rate_limit_marker(lower: &str) -> bool {
    const MARKERS: &[&str] = &[
        "rate limit",
        "rate_limit",
        "ratelimit",
        "too many requests",
        "quota exceeded",
        "overloaded_error",
        "try again in",
        "resets in",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

fn parse_retry_after_seconds(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(int_secs) = trimmed.parse::<u64>() {
        return Some(int_secs);
    }
    if let Ok(float_secs) = trimmed.parse::<f64>()
        && float_secs.is_finite()
        && float_secs >= 0.0
    {
        return Some(float_secs.ceil() as u64);
    }
    None
}

fn parse_body_duration_seconds(lower: &str) -> Option<u64> {
    const PREFIXES: &[&str] = &[
        "retry after ",
        "try again in ",
        "resets in ",
        "wait ",
    ];
    for prefix in PREFIXES {
        let Some(idx) = lower.find(prefix) else {
            continue;
        };
        let rest = lower[idx + prefix.len()..].trim_start();
        if let Some(secs) = parse_leading_duration(rest) {
            return Some(secs);
        }
    }
    None
}

fn parse_leading_duration(s: &str) -> Option<u64> {
    let digits_end = s.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_end == 0 {
        return None;
    }
    let val = s[..digits_end].parse::<u64>().ok()?;
    let unit_raw = s[digits_end..].trim_start();
    let unit_end = unit_raw.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
    let unit = &unit_raw[..unit_end];
    match unit {
        "s" | "sec" | "secs" | "second" | "seconds" => Some(val),
        "m" | "min" | "mins" | "minute" | "minutes" => Some(val.saturating_mul(60)),
        "h" | "hr" | "hrs" | "hour" | "hours" => Some(val.saturating_mul(3600)),
        _ => None,
    }
}

fn clamp_wait(secs: u64) -> Duration {
    Duration::from_secs(secs.clamp(MIN_WAIT_SECS, MAX_WAIT_SECS))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use falq_store::{Store, StoreOptions};

    use super::*;

    #[test]
    fn detect_rate_limit_handles_header_body_and_non_limit() {
        assert!(detect_rate_limit_at(200, None, "ok", 1000).is_none());
        assert!(detect_rate_limit_at(500, None, "internal error", 1000).is_none());

        let h = detect_rate_limit_at(429, Some("45"), "too many requests", 1000).unwrap();
        assert_eq!(h.wait_duration, Duration::from_secs(45));
        assert_eq!(h.reset_at_ms, 46_000);
        assert_eq!(h.source, RateLimitSource::RetryAfterSeconds);

        let b = detect_rate_limit_at(200, None, "Rate limit exceeded. Try again in 2 minutes.", 5000)
            .unwrap();
        assert_eq!(b.wait_duration, Duration::from_secs(120));
        assert_eq!(b.source, RateLimitSource::BodyDuration);

        let d = detect_rate_limit_at(529, None, "overloaded", 2000).unwrap();
        assert_eq!(d.wait_duration, Duration::from_secs(DEFAULT_WAIT_SECS));
        assert_eq!(d.source, RateLimitSource::DefaultBackoff);
    }

    #[tokio::test(start_paused = true)]
    async fn park_until_reset_uses_zero_ram_timer() {
        let store = Store::open(StoreOptions::default()).unwrap();
        let kernel = Kernel::new(Arc::clone(&store));
        let (run_id, _) = kernel
            .start_run(
                falq_durable::StartRunParams::builder()
                    .kind("workflow".to_owned())
                    .object_key("wf:rl".to_owned())
                    .build(),
            )
            .await
            .unwrap();

        let window = detect_rate_limit_at(429, Some("30"), "rate limit", 1_000).unwrap();
        let err = park_until_reset(&kernel, &run_id, &window).await.unwrap_err();
        assert!(matches!(err, DurableError::Suspended));

        tokio::time::advance(Duration::from_secs(30)).await;
        park_until_reset(&kernel, &run_id, &window).await.unwrap();
    }
}
