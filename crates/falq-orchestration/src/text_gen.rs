//! T3 Code `textGeneration` utility layer powered by `genai` (20+ providers)
//! with zero-LLM fallback (`generate_auto_title`) when no Vault API key is configured.
//!
//! NOTE: This is strictly for lightweight one-shot utilities (thread titles, commit messages,
//! PR descriptions, review summaries) — NEVER a built-in coding agent harness.

use std::sync::Arc;

use falq_store::Store;
use genai::Client;
use genai::chat::{ChatMessage, ChatRequest};
use genai::resolver::{AuthData, AuthResolver};

use crate::projections::generate_auto_title;

/// Lightweight multi-provider one-shot text generator backed by `Store::vault`.
#[derive(Clone)]
pub struct TextGenerator {
    store: Arc<Store>,
    default_model: String,
}

impl std::fmt::Debug for TextGenerator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TextGenerator")
            .field("default_model", &self.default_model)
            .finish()
    }
}

impl TextGenerator {
    /// Creates a new [`TextGenerator`] using `default_model` (e.g. `"gpt-4o-mini"` or `"gemini-2.5-flash"`).
    #[must_use]
    pub fn new(store: Arc<Store>, default_model: impl Into<String>) -> Self {
        Self {
            store,
            default_model: default_model.into(),
        }
    }

    /// Generates a concise thread title via `genai` if a Vault API key is available,
    /// otherwise falls back cleanly to zero-LLM [`generate_auto_title`].
    pub async fn generate_thread_title(&self, prompt_text: &str) -> String {
        let fallback = generate_auto_title(prompt_text, 64);
        let Ok(Some(api_key)) = self.resolve_vault_key().await else {
            return fallback;
        };
        let auth = AuthResolver::from_resolver_fn(move |_model_iden| {
            Ok(Some(AuthData::from_single(api_key.clone())))
        });
        let Ok(client) = Client::builder().with_auth_resolver(auth).build() else {
            return fallback;
        };
        let req = ChatRequest::new(vec![
            ChatMessage::system(
                "Return a concise 3-to-7 word thread title with no quotes or trailing punctuation.",
            ),
            ChatMessage::user(prompt_text.chars().take(1200).collect::<String>()),
        ]);
        match client.exec_chat(&self.default_model, req, None).await {
            Ok(resp) => resp
                .first_text()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or(fallback, str::to_owned),
            Err(_) => fallback,
        }
    }

    async fn resolve_vault_key(&self) -> Result<Option<String>, falq_store::StoreError> {
        for key_name in [
            "textgen.api_key",
            "openai.api_key",
            "anthropic.api_key",
            "gemini.api_key",
            "openrouter.api_key",
        ] {
            if let Ok(secret) = self.store.get_secret(key_name).await
                && !secret.trim().is_empty()
            {
                return Ok(Some(secret));
            }
        }
        Ok(None)
    }
}
