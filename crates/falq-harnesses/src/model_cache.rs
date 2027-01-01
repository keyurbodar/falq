//! SHA-256 single-flight model catalog cache.
//!
//! Coalesces concurrent model refreshes so only one CLI probe executes at a time,
//! computes a deterministic SHA-256 digest of the normalized catalog, and preserves
//! last-known-good provider models on transient probe errors instead of wiping the picker.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::HarnessError;
use crate::types::ModelDescriptor;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Immutable snapshot of the cached model catalog with its deterministic SHA-256 digest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogSnapshot {
    pub sha256: String,
    pub models_by_provider: BTreeMap<String, Vec<ModelDescriptor>>,
    pub refreshed_at_ms: i64,
    pub degraded_providers: Vec<String>,
}

/// Computes a stable SHA-256 hex digest over a provider-keyed model catalog.
///
/// Providers are sorted via `BTreeMap` and each provider's models are sorted by
/// `(id, name, context_window)` so the digest is invariant to probe completion order.
#[must_use]
pub fn compute_catalog_sha256(models_by_provider: &BTreeMap<String, Vec<ModelDescriptor>>) -> String {
    let mut hasher = Sha256::new();
    for (provider_id, models) in models_by_provider {
        hasher.update(provider_id.as_bytes());
        hasher.update([0u8]);

        let mut sorted: Vec<&ModelDescriptor> = models.iter().collect();
        sorted.sort_by(|a, b| {
            a.id.cmp(&b.id)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.context_window.cmp(&b.context_window))
        });

        for m in sorted {
            hasher.update(m.id.as_bytes());
            hasher.update([0x1fu8]);
            hasher.update(m.name.as_bytes());
            hasher.update([0x1fu8]);
            hasher.update(m.context_window.to_le_bytes());
            hasher.update([
                u8::from(m.supports_thinking),
                u8::from(m.supports_effort),
                u8::from(m.supports_fast_mode),
                u8::from(m.is_default),
            ]);
            for lvl in &m.effort_levels {
                hasher.update(lvl.as_bytes());
                hasher.update([0x1eu8]);
            }
            if let Some(def) = &m.default_effort {
                hasher.update(def.as_bytes());
            }
            hasher.update([0x1du8]);
        }
        hasher.update([0x1cu8]);
    }
    hex::encode(hasher.finalize())
}

type InFlightRx = watch::Receiver<Option<ModelCatalogSnapshot>>;

/// Single-flight model catalog cache preserving last-known-good models on transient errors.
#[derive(Debug)]
pub struct ModelContext {
    cache: RwLock<ModelCatalogSnapshot>,
    in_flight: Mutex<Option<InFlightRx>>,
}

impl Default for ModelContext {
    fn default() -> Self {
        Self::new()
    }
}

impl ModelContext {
    /// Creates an empty [`ModelContext`].
    #[must_use]
    pub fn new() -> Self {
        let models_by_provider = BTreeMap::new();
        let sha256 = compute_catalog_sha256(&models_by_provider);
        Self {
            cache: RwLock::new(ModelCatalogSnapshot {
                sha256,
                models_by_provider,
                refreshed_at_ms: 0,
                degraded_providers: Vec::new(),
            }),
            in_flight: Mutex::new(None),
        }
    }

    /// Returns the current cached [`ModelCatalogSnapshot`].
    #[must_use]
    pub fn current(&self) -> ModelCatalogSnapshot {
        self.cache
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Seeds or replaces a provider's cached model list and recomputes the SHA-256 digest.
    pub fn seed(
        &self,
        provider_id: impl Into<String>,
        models: Vec<ModelDescriptor>,
    ) -> ModelCatalogSnapshot {
        let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
        cache
            .models_by_provider
            .insert(provider_id.into(), models);
        cache.sha256 = compute_catalog_sha256(&cache.models_by_provider);
        cache.refreshed_at_ms = now_ms();
        cache.clone()
    }

    /// Merges probe results into the cache.
    ///
    /// On a transient error (or empty list when last-known-good models already exist),
    /// the previously cached models for that provider are preserved and the provider
    /// is recorded in `degraded_providers`.
    pub fn apply_probe_results(
        &self,
        results: BTreeMap<String, Result<Vec<ModelDescriptor>, HarnessError>>,
    ) -> ModelCatalogSnapshot {
        let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
        let mut degraded = Vec::new();

        for (provider_id, result) in results {
            match result {
                Ok(models) if !models.is_empty() => {
                    cache.models_by_provider.insert(provider_id, models);
                }
                Ok(_) | Err(_) => {
                    if cache
                        .models_by_provider
                        .get(&provider_id)
                        .is_some_and(|existing| !existing.is_empty())
                    {
                        degraded.push(provider_id);
                    }
                }
            }
        }

        degraded.sort();
        cache.degraded_providers = degraded;
        cache.sha256 = compute_catalog_sha256(&cache.models_by_provider);
        cache.refreshed_at_ms = now_ms();
        cache.clone()
    }

    /// Executes `probe` under single-flight coalescing.
    ///
    /// If another refresh is already running, callers await and return the shared snapshot
    /// produced by the in-flight leader rather than issuing duplicate CLI probes.
    pub async fn refresh_single_flight<F, Fut>(&self, probe: F) -> ModelCatalogSnapshot
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = BTreeMap<String, Result<Vec<ModelDescriptor>, HarnessError>>>,
    {
        let (leader_tx, existing_rx) = {
            let mut guard = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rx) = guard.as_ref() {
                (None, Some(rx.clone()))
            } else {
                let (tx, rx) = watch::channel(None);
                *guard = Some(rx);
                (Some(tx), None)
            }
        };

        if let Some(mut rx) = existing_rx {
            loop {
                if let Some(snapshot) = rx.borrow().clone() {
                    return snapshot;
                }
                if rx.changed().await.is_err() {
                    return self.current();
                }
            }
        }

        struct ClearInFlight<'a> {
            slot: &'a Mutex<Option<InFlightRx>>,
        }
        impl Drop for ClearInFlight<'_> {
            fn drop(&mut self) {
                let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
                *guard = None;
            }
        }
        let _clear = ClearInFlight {
            slot: &self.in_flight,
        };

        let results = probe().await;
        let snapshot = self.apply_probe_results(results);
        if let Some(tx) = leader_tx {
            let _ = tx.send(Some(snapshot.clone()));
        }
        snapshot
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use crate::types::ProviderDriverKind;

    use super::*;

    fn sample_model(driver: ProviderDriverKind, id: &str, name: &str) -> ModelDescriptor {
        ModelDescriptor {
            id: id.to_owned(),
            name: name.to_owned(),
            driver,
            context_window: 200_000,
            supports_thinking: true,
            supports_effort: true,
            supports_fast_mode: false,
            is_default: true,
            effort_levels: vec!["low".to_owned(), "high".to_owned()],
            default_effort: Some("high".to_owned()),
        }
    }

    #[test]
    fn transient_error_preserves_last_known_good_and_stable_sha256() {
        let ctx = ModelContext::new();
        let initial = ctx.seed(
            "claudeAgent",
            vec![
                sample_model(ProviderDriverKind::ClaudeAgent, "claude-sonnet-4-6", "Sonnet 4.6"),
                sample_model(ProviderDriverKind::ClaudeAgent, "claude-opus-4-6", "Opus 4.6"),
            ],
        );
        assert_eq!(initial.sha256.len(), 64);

        // Digest is order-invariant across models within a provider.
        let mut reversed_map = BTreeMap::new();
        reversed_map.insert(
            "claudeAgent".to_owned(),
            vec![
                sample_model(ProviderDriverKind::ClaudeAgent, "claude-opus-4-6", "Opus 4.6"),
                sample_model(ProviderDriverKind::ClaudeAgent, "claude-sonnet-4-6", "Sonnet 4.6"),
            ],
        );
        assert_eq!(compute_catalog_sha256(&reversed_map), initial.sha256);

        // Transient CLI probe failure MUST preserve the cached catalog.
        let mut failing = BTreeMap::new();
        failing.insert(
            "claudeAgent".to_owned(),
            Err(HarnessError::Unavailable {
                driver: "claudeAgent".to_owned(),
                message: "probe timed out".to_owned(),
            }),
        );
        let after = ctx.apply_probe_results(failing);
        assert_eq!(after.sha256, initial.sha256);
        assert_eq!(
            after.models_by_provider.get("claudeAgent").unwrap().len(),
            2
        );
        assert_eq!(after.degraded_providers, vec!["claudeAgent".to_owned()]);
    }

    #[tokio::test]
    async fn single_flight_coalesces_concurrent_refreshes() {
        let ctx = Arc::new(ModelContext::new());
        let calls = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..6 {
            let ctx_c = Arc::clone(&ctx);
            let calls_c = Arc::clone(&calls);
            handles.push(tokio::spawn(async move {
                ctx_c
                    .refresh_single_flight(|| async move {
                        calls_c.fetch_add(1, Ordering::AcqRel);
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        let mut map = BTreeMap::new();
                        map.insert(
                            "codex".to_owned(),
                            Ok(vec![sample_model(
                                ProviderDriverKind::Codex,
                                "gpt-5",
                                "GPT-5",
                            )]),
                        );
                        map
                    })
                    .await
            }));
        }

        let mut digests = Vec::new();
        for h in handles {
            digests.push(h.await.unwrap().sha256);
        }
        assert_eq!(calls.load(Ordering::Acquire), 1);
        let first = &digests[0];
        assert!(digests.iter().all(|d| d == first));
    }
}
