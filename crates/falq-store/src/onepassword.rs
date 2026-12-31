//! 1Password CLI (`op://vault/item/field`) secret resolver with bounded timeout
//! and optional caching into `falq_store::Store::vault`.

use std::time::Duration;

use tokio::process::Command;

use crate::{Store, StoreError};

/// Default bounded timeout for `op read <uri>`.
pub const DEFAULT_OP_TIMEOUT: Duration = Duration::from_secs(10);

/// Parsed 1Password secret reference (`op://vault/item/field` or `op://vault/item/section/field`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpSecretRef {
    pub vault: String,
    pub item: String,
    pub section: Option<String>,
    pub field: String,
}

impl OpSecretRef {
    /// Formats the canonical `op://` URI.
    #[must_use]
    pub fn to_uri(&self) -> String {
        match &self.section {
            Some(sec) => format!("op://{}/{}/{}/{}", self.vault, self.item, sec, self.field),
            None => format!("op://{}/{}/{}", self.vault, self.item, self.field),
        }
    }
}

/// Parses and validates a 1Password URI (`op://vault/item/field` or `op://vault/item/section/field`).
pub fn parse_op_uri(uri: &str) -> Result<OpSecretRef, StoreError> {
    let trimmed = uri.trim();
    let Some(rest) = trimmed.strip_prefix("op://") else {
        return Err(StoreError::Invalid(format!(
            "invalid 1Password URI (must start with op://): {trimmed}"
        )));
    };
    if rest.chars().any(char::is_control) {
        return Err(StoreError::Invalid(
            "invalid 1Password URI: control characters not allowed".to_owned(),
        ));
    }

    let parts: Vec<&str> = rest.split('/').collect();
    if parts.iter().any(|seg| seg.trim().is_empty()) {
        return Err(StoreError::Invalid(format!(
            "invalid 1Password URI (empty segment): {trimmed}"
        )));
    }

    match parts.as_slice() {
        [vault, item, field] => Ok(OpSecretRef {
            vault: (*vault).to_owned(),
            item: (*item).to_owned(),
            section: None,
            field: (*field).to_owned(),
        }),
        [vault, item, section, field] => Ok(OpSecretRef {
            vault: (*vault).to_owned(),
            item: (*item).to_owned(),
            section: Some((*section).to_owned()),
            field: (*field).to_owned(),
        }),
        _ => Err(StoreError::Invalid(format!(
            "invalid 1Password URI (expected op://vault/item/field or op://vault/item/section/field): {trimmed}"
        ))),
    }
}

/// Resolves an `op://` secret via `op read <uri>` using [`DEFAULT_OP_TIMEOUT`].
pub async fn resolve_op_secret(uri: &str) -> Result<String, StoreError> {
    resolve_op_secret_with_timeout(uri, DEFAULT_OP_TIMEOUT).await
}

/// Resolves an `op://` secret via `op read <uri>` with a bounded timeout.
pub async fn resolve_op_secret_with_timeout(
    uri: &str,
    timeout: Duration,
) -> Result<String, StoreError> {
    let parsed = parse_op_uri(uri)?;
    let canonical = parsed.to_uri();

    let output = tokio::time::timeout(
        timeout,
        Command::new("op")
            .arg("read")
            .arg(&canonical)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| {
        StoreError::Invalid(format!(
            "1Password CLI timed out after {}ms for {canonical}",
            timeout.as_millis()
        ))
    })?
    .map_err(|e| StoreError::Invalid(format!("failed to invoke `op read`: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(StoreError::Invalid(format!(
            "`op read {canonical}` failed (status {}): {}",
            output.status,
            stderr.trim()
        )));
    }

    let secret = String::from_utf8(output.stdout)
        .map_err(|e| StoreError::Crypto(format!("`op read` output is not valid UTF-8: {e}")))?;
    Ok(secret.trim_end_matches(['\r', '\n']).to_owned())
}

/// Resolves an `op://` secret, returning a cached entry from `store.vault` if present,
/// or fetching via `op read` and storing it in `store.vault`.
pub async fn resolve_op_secret_cached(
    store: &Store,
    cache_key: &str,
    uri: &str,
) -> Result<String, StoreError> {
    match store.get_secret(cache_key).await {
        Ok(cached) => return Ok(cached),
        Err(StoreError::NotFound(_)) => {}
        Err(e) => return Err(e),
    }

    let secret = resolve_op_secret(uri).await?;
    store.set_secret(cache_key, &secret).await?;
    Ok(secret)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn parse_valid_and_invalid_op_uris() {
        let r1 = parse_op_uri("op://Private/Anthropic/api_key").unwrap();
        assert_eq!(r1.vault, "Private");
        assert_eq!(r1.item, "Anthropic");
        assert_eq!(r1.section, None);
        assert_eq!(r1.field, "api_key");
        assert_eq!(r1.to_uri(), "op://Private/Anthropic/api_key");

        let r2 = parse_op_uri("op://Work/GitHub/tokens/pat").unwrap();
        assert_eq!(r2.section.as_deref(), Some("tokens"));
        assert_eq!(r2.to_uri(), "op://Work/GitHub/tokens/pat");

        assert!(parse_op_uri("https://example.com/secret").is_err());
        assert!(parse_op_uri("op://only/two").is_err());
        assert!(parse_op_uri("op://vault//field").is_err());
        assert!(parse_op_uri("op://a/b/c/d/e").is_err());
        assert!(parse_op_uri("op://vault/item/bad\nfield").is_err());
    }

    #[tokio::test]
    async fn resolve_op_secret_cached_hits_vault_without_cli() {
        let store = Store::open(crate::StoreOptions::default()).unwrap();
        store
            .set_secret("op.cached.test", "sk-from-vault-cache-999")
            .await
            .unwrap();

        let val = resolve_op_secret_cached(&store, "op.cached.test", "op://Private/Test/key")
            .await
            .unwrap();
        assert_eq!(val, "sk-from-vault-cache-999");
    }
}
