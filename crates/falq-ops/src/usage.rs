//! Usage tracking across all 6 providers (`claude`, `codex`, `copilot`, `opencode`, `pi`,
//! `cursor`/`gemini`), model pricing table, daily/monthly rollups (`server.getUsageSummary`),
//! rate refresh (`server.refreshUsageRates`), and `server.getWrappedHistory`.

use std::collections::BTreeMap;
use std::sync::Arc;

use falq_store::Store;
use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::now_ms;

/// All 6 supported AI coding providers for usage accounting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum UsageProvider {
    Claude,
    Codex,
    Copilot,
    OpenCode,
    Pi,
    CursorGemini,
}

impl UsageProvider {
    /// Canonical lowercase provider identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Copilot => "copilot",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::CursorGemini => "cursor-gemini",
        }
    }

    /// Parses provider strings across canonical names and aliases (`cursor`, `gemini`).
    #[must_use]
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude" | "anthropic" => Self::Claude,
            "codex" | "openai" => Self::Codex,
            "copilot" | "github-copilot" => Self::Copilot,
            "opencode" => Self::OpenCode,
            "pi" => Self::Pi,
            "cursor" | "gemini" | "cursor-gemini" | "google" => Self::CursorGemini,
            _ => Self::Claude,
        }
    }
}

/// Token pricing per 1M tokens in USD.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPricing {
    pub model_id: String,
    pub provider: String,
    pub input_per_1m: f64,
    pub output_per_1m: f64,
    pub cache_read_per_1m: f64,
    pub cache_write_per_1m: f64,
}

impl ModelPricing {
    /// Computes USD cost for the given token counts.
    #[must_use]
    pub fn compute_cost(
        &self,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_write_tokens: u64,
    ) -> f64 {
        let m = 1_000_000.0;
        (input_tokens as f64 / m) * self.input_per_1m
            + (output_tokens as f64 / m) * self.output_per_1m
            + (cache_read_tokens as f64 / m) * self.cache_read_per_1m
            + (cache_write_tokens as f64 / m) * self.cache_write_per_1m
    }
}

/// Built-in default pricing table covering all 6 providers.
#[must_use]
pub fn default_pricing_table() -> Vec<ModelPricing> {
    vec![
        ModelPricing {
            model_id: "claude-sonnet-4".to_owned(),
            provider: "claude".to_owned(),
            input_per_1m: 3.0,
            output_per_1m: 15.0,
            cache_read_per_1m: 0.3,
            cache_write_per_1m: 3.75,
        },
        ModelPricing {
            model_id: "claude-opus-4".to_owned(),
            provider: "claude".to_owned(),
            input_per_1m: 15.0,
            output_per_1m: 75.0,
            cache_read_per_1m: 1.5,
            cache_write_per_1m: 18.75,
        },
        ModelPricing {
            model_id: "gpt-5.4-mini".to_owned(),
            provider: "codex".to_owned(),
            input_per_1m: 1.25,
            output_per_1m: 5.0,
            cache_read_per_1m: 0.125,
            cache_write_per_1m: 0.0,
        },
        ModelPricing {
            model_id: "gpt-5-codex".to_owned(),
            provider: "codex".to_owned(),
            input_per_1m: 5.0,
            output_per_1m: 20.0,
            cache_read_per_1m: 0.5,
            cache_write_per_1m: 0.0,
        },
        ModelPricing {
            model_id: "copilot-auto".to_owned(),
            provider: "copilot".to_owned(),
            input_per_1m: 2.0,
            output_per_1m: 8.0,
            cache_read_per_1m: 0.2,
            cache_write_per_1m: 0.0,
        },
        ModelPricing {
            model_id: "opencode-default".to_owned(),
            provider: "opencode".to_owned(),
            input_per_1m: 1.5,
            output_per_1m: 6.0,
            cache_read_per_1m: 0.15,
            cache_write_per_1m: 0.0,
        },
        ModelPricing {
            model_id: "pi-default".to_owned(),
            provider: "pi".to_owned(),
            input_per_1m: 1.0,
            output_per_1m: 4.0,
            cache_read_per_1m: 0.1,
            cache_write_per_1m: 0.0,
        },
        ModelPricing {
            model_id: "gemini-2.5-pro".to_owned(),
            provider: "cursor-gemini".to_owned(),
            input_per_1m: 1.25,
            output_per_1m: 10.0,
            cache_read_per_1m: 0.31,
            cache_write_per_1m: 0.0,
        },
    ]
}

/// Input event for recording token usage.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecordUsageInput {
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
    #[serde(default)]
    pub recorded_at_ms: Option<i64>,
}

/// Aggregated usage bucket for a provider, model, or day.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub key: String,
    pub event_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
    pub cost_usd: f64,
}

/// Response for `server.getUsageSummary`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResponse {
    pub since_ms: i64,
    pub until_ms: i64,
    pub total_events: u64,
    pub total_tokens: u64,
    pub total_cost_usd: f64,
    pub by_provider: Vec<UsageBucket>,
    pub by_model: Vec<UsageBucket>,
    pub daily: Vec<UsageBucket>,
}

/// Response for `server.refreshUsageRates`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RefreshUsageRatesResponse {
    pub updated_count: usize,
    pub rates: Vec<ModelPricing>,
    pub refreshed_at_ms: i64,
}

/// Wrapped yearly/period summary returned by `server.getWrappedHistory`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WrappedHistoryResponse {
    pub total_events: u64,
    pub total_tokens: u64,
    pub total_cost_usd: f64,
    pub top_provider: Option<String>,
    pub top_model: Option<String>,
    pub active_days: u64,
    pub providers: Vec<UsageBucket>,
    pub monthly: Vec<UsageBucket>,
}

/// Usage tracking & pricing service backed by SQLite (`ops_usage_events`, `ops_usage_rates`).
pub struct UsageService {
    store: Arc<Store>,
}

impl std::fmt::Debug for UsageService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UsageService").finish()
    }
}

impl UsageService {
    /// Creates a new [`UsageService`].
    #[must_use]
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    /// Refreshes the built-in pricing table inside `ops_usage_rates`.
    pub async fn refresh_rates(&self) -> Result<RefreshUsageRatesResponse, DomainError> {
        let rates = default_pricing_table();
        let ts = now_ms();
        let rates_clone = rates.clone();
        self.store
            .write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO ops_usage_rates (model_id, provider, input_per_1m, output_per_1m, cache_read_per_1m, cache_write_per_1m, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(model_id) DO UPDATE SET
                       provider = excluded.provider,
                       input_per_1m = excluded.input_per_1m,
                       output_per_1m = excluded.output_per_1m,
                       cache_read_per_1m = excluded.cache_read_per_1m,
                       cache_write_per_1m = excluded.cache_write_per_1m,
                       updated_at_ms = excluded.updated_at_ms",
                )?;
                for r in &rates_clone {
                    stmt.execute(rusqlite::params![
                        r.model_id,
                        r.provider,
                        r.input_per_1m,
                        r.output_per_1m,
                        r.cache_read_per_1m,
                        r.cache_write_per_1m,
                        ts,
                    ])?;
                }
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("refresh usage rates: {e}")))?;

        Ok(RefreshUsageRatesResponse {
            updated_count: rates.len(),
            rates,
            refreshed_at_ms: ts,
        })
    }

    /// Looks up pricing for `model` (falling back to provider default pricing).
    #[must_use]
    pub fn lookup_pricing(provider: UsageProvider, model: &str) -> ModelPricing {
        let table = default_pricing_table();
        let m_lower = model.to_ascii_lowercase();
        if let Some(exact) = table
            .iter()
            .find(|p| m_lower.contains(&p.model_id.to_ascii_lowercase()))
        {
            return exact.clone();
        }
        table
            .into_iter()
            .find(|p| p.provider == provider.as_str())
            .unwrap_or(ModelPricing {
                model_id: model.to_owned(),
                provider: provider.as_str().to_owned(),
                input_per_1m: 2.0,
                output_per_1m: 8.0,
                cache_read_per_1m: 0.2,
                cache_write_per_1m: 0.0,
            })
    }

    /// Records a token usage event into `ops_usage_events` and returns its computed USD cost.
    pub async fn record_event(&self, input: RecordUsageInput) -> Result<f64, DomainError> {
        let provider = UsageProvider::parse(&input.provider);
        let pricing = Self::lookup_pricing(provider, &input.model);
        let cost = pricing.compute_cost(
            input.input_tokens,
            input.output_tokens,
            input.cache_read_tokens,
            input.cache_write_tokens,
        );
        let id = format!("usg_{}", Uuid::new_v4().simple());
        let ts = input.recorded_at_ms.unwrap_or_else(now_ms);
        let prov_str = provider.as_str().to_owned();
        let model = input.model;
        let project_id = input.project_id;
        let thread_id = input.thread_id;
        let in_tok = input.input_tokens as i64;
        let out_tok = input.output_tokens as i64;
        let cr_tok = input.cache_read_tokens as i64;
        let cw_tok = input.cache_write_tokens as i64;
        let r_tok = input.reasoning_tokens as i64;

        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_usage_events
                     (id, provider, model, project_id, thread_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, recorded_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    rusqlite::params![
                        id, prov_str, model, project_id, thread_id,
                        in_tok, out_tok, cr_tok, cw_tok, r_tok, cost, ts,
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("record usage event: {e}")))?;

        Ok(cost)
    }

    /// Computes daily, provider, and model rollups for `[since_ms, until_ms]`.
    pub async fn get_summary(
        &self,
        since_ms: i64,
        until_ms: i64,
    ) -> Result<UsageSummaryResponse, DomainError> {
        type UsageRow = (String, String, i64, i64, i64, i64, i64, f64, i64);
        let rows: Vec<UsageRow> = self
            .store
            .read(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, recorded_at_ms
                     FROM ops_usage_events
                     WHERE recorded_at_ms >= ?1 AND recorded_at_ms <= ?2
                     ORDER BY recorded_at_ms ASC",
                )?;
                let out = stmt
                    .query_map(rusqlite::params![since_ms, until_ms], |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                            r.get(8)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(out)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("query usage summary: {e}")))?;

        let mut by_provider: BTreeMap<String, UsageBucket> = BTreeMap::new();
        let mut by_model: BTreeMap<String, UsageBucket> = BTreeMap::new();
        let mut daily: BTreeMap<String, UsageBucket> = BTreeMap::new();
        let mut total_events = 0u64;
        let mut total_tokens = 0u64;
        let mut total_cost = 0.0f64;

        for (prov, model, in_t, out_t, cr_t, cw_t, r_t, cost, ts) in rows {
            let in_u = in_t.max(0) as u64;
            let out_u = out_t.max(0) as u64;
            let cr_u = cr_t.max(0) as u64;
            let cw_u = cw_t.max(0) as u64;
            let r_u = r_t.max(0) as u64;
            let day_key = format!("day:{}", ts / 86_400_000);

            total_events += 1;
            total_tokens += in_u + out_u + cr_u + cw_u + r_u;
            total_cost += cost;

            add_bucket(&mut by_provider, &prov, in_u, out_u, cr_u, cw_u, r_u, cost);
            add_bucket(&mut by_model, &model, in_u, out_u, cr_u, cw_u, r_u, cost);
            add_bucket(&mut daily, &day_key, in_u, out_u, cr_u, cw_u, r_u, cost);
        }

        Ok(UsageSummaryResponse {
            since_ms,
            until_ms,
            total_events,
            total_tokens,
            total_cost_usd: total_cost,
            by_provider: by_provider.into_values().collect(),
            by_model: by_model.into_values().collect(),
            daily: daily.into_values().collect(),
        })
    }

    /// Computes wrapped history rollups across all stored usage events (`server.getWrappedHistory`).
    pub async fn get_wrapped_history(&self) -> Result<WrappedHistoryResponse, DomainError> {
        let now = now_ms();
        let summary = self.get_summary(0, now).await?;
        let top_provider = summary
            .by_provider
            .iter()
            .max_by(|a, b| a.cost_usd.total_cmp(&b.cost_usd))
            .map(|b| b.key.clone());
        let top_model = summary
            .by_model
            .iter()
            .max_by(|a, b| a.cost_usd.total_cmp(&b.cost_usd))
            .map(|b| b.key.clone());
        let active_days = summary.daily.len() as u64;

        let mut monthly: BTreeMap<String, UsageBucket> = BTreeMap::new();
        for d in &summary.daily {
            let day_num: i64 = d
                .key
                .strip_prefix("day:")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let month_key = format!("month:{}", day_num / 30);
            add_bucket(
                &mut monthly,
                &month_key,
                d.input_tokens,
                d.output_tokens,
                d.cache_read_tokens,
                d.cache_write_tokens,
                d.reasoning_tokens,
                d.cost_usd,
            );
        }

        Ok(WrappedHistoryResponse {
            total_events: summary.total_events,
            total_tokens: summary.total_tokens,
            total_cost_usd: summary.total_cost_usd,
            top_provider,
            top_model,
            active_days,
            providers: summary.by_provider,
            monthly: monthly.into_values().collect(),
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn add_bucket(
    map: &mut BTreeMap<String, UsageBucket>,
    key: &str,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    reasoning_tokens: u64,
    cost_usd: f64,
) {
    let entry = map.entry(key.to_owned()).or_insert_with(|| UsageBucket {
        key: key.to_owned(),
        ..Default::default()
    });
    entry.event_count += 1;
    entry.input_tokens += input_tokens;
    entry.output_tokens += output_tokens;
    entry.cache_read_tokens += cache_read_tokens;
    entry.cache_write_tokens += cache_write_tokens;
    entry.reasoning_tokens += reasoning_tokens;
    entry.cost_usd += cost_usd;
}
