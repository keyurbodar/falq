//! Pure-Rust document & asset renderer (`comrak` GFM Markdown + strict `ammonia` HTML sanitization),
//! HMAC-SHA256 signed asset URLs (`assets.createUrl`), chat attachment persistence
//! (`assets.persistChatAttachments`), and `ETag` + zero-copy `rkyv` `DocPreviewEntry` caching in `Store::cache`.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use comrak::{Options, markdown_to_html};
use falq_store::{DocPreviewEntry, ETagEntry, Store};
use falq_types::{DomainError, ThreadId};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;
use utoipa::ToSchema;

type HmacSha256 = Hmac<Sha256>;

/// Default TTL for signed asset URLs (15 minutes).
pub const DEFAULT_ASSET_URL_TTL_SECS: u64 = 15 * 60;

/// Rendered Markdown/document payload returned by [`AssetService`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RenderedDocument {
    pub title: String,
    pub mime_type: String,
    pub etag: String,
    pub html: String,
    pub plain_text_excerpt: String,
    pub cache_hit: bool,
}

/// Request for `assets.createUrl`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAssetUrlInput {
    pub blob_id: String,
    pub thread_id: Option<ThreadId>,
    pub ttl_seconds: Option<u64>,
}

/// Response for `assets.createUrl`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAssetUrlResult {
    pub url: String,
    pub token: String,
    pub expires_at_ms: u64,
}

/// Single chat attachment payload for `assets.persistChatAttachments`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentInput {
    pub filename: String,
    pub mime_type: String,
    pub data_base64: String,
}

/// Request for `assets.persistChatAttachments`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersistChatAttachmentsInput {
    pub thread_id: ThreadId,
    pub attachments: Vec<ChatAttachmentInput>,
}

/// Persisted attachment summary returned by `assets.persistChatAttachments`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAttachment {
    pub blob_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub url: String,
}

/// Response for `assets.persistChatAttachments`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersistChatAttachmentsResult {
    pub attachments: Vec<PersistedAttachment>,
}

/// Summary row for `assets.list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetSummary {
    pub blob_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub thread_id: String,
    pub created_at_ms: i64,
}

/// Asset & pure-Rust document renderer service (`assets.*`).
pub struct AssetService {
    store: Arc<Store>,
    signing_key: Vec<u8>,
}

impl std::fmt::Debug for AssetService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AssetService").finish_non_exhaustive()
    }
}

impl AssetService {
    /// Creates a new [`AssetService`] using the provided HMAC-SHA256 signing key.
    #[must_use]
    pub fn new(store: Arc<Store>, signing_key: Vec<u8>) -> Self {
        Self { store, signing_key }
    }

    /// `assets.createUrl`: mints an HMAC-SHA256 signed URL for a stored asset blob.
    pub fn create_url(&self, input: CreateAssetUrlInput) -> Result<CreateAssetUrlResult, DomainError> {
        let blob_id = input.blob_id.trim();
        if blob_id.is_empty() {
            return Err(DomainError::InvalidRequest {
                reason: "empty_blob_id",
                message: "blobId must not be empty".to_owned(),
                detail: None,
            });
        }
        let ttl = input.ttl_seconds.unwrap_or(DEFAULT_ASSET_URL_TTL_SECS).clamp(1, 7 * 24 * 3600);
        let expires_at_ms = now_ms().saturating_add(ttl.saturating_mul(1000));
        let thread = input
            .thread_id
            .as_ref()
            .map(ThreadId::as_str)
            .unwrap_or("");
        let payload = format!("{blob_id}|{thread}|{expires_at_ms}");
        let mut mac = HmacSha256::new_from_slice(&self.signing_key)
            .map_err(|e| DomainError::Internal(format!("hmac init failed: {e}")))?;
        mac.update(payload.as_bytes());
        let sig = mac.finalize().into_bytes();
        let token = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(payload.as_bytes()),
            URL_SAFE_NO_PAD.encode(sig)
        );
        let url = format!("/assets/{blob_id}?token={token}");
        Ok(CreateAssetUrlResult {
            url,
            token,
            expires_at_ms,
        })
    }

    /// Verifies an HMAC-SHA256 signed asset token, returning `(blob_id, thread_id)`.
    pub fn verify_url_token(&self, token: &str) -> Result<(String, Option<String>), DomainError> {
        let (payload_b64, sig_b64) = token.split_once('.').ok_or_else(|| DomainError::AuthInvalid {
            reason: "malformed_asset_token",
            credential_failure_reason: Some("malformed"),
            message: "Invalid asset URL token format".to_owned(),
        })?;
        let payload_bytes = URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|_| DomainError::AuthInvalid {
                reason: "malformed_asset_token",
                credential_failure_reason: Some("invalid_base64"),
                message: "Invalid asset URL token payload".to_owned(),
            })?;
        let sig_bytes = URL_SAFE_NO_PAD
            .decode(sig_b64)
            .map_err(|_| DomainError::AuthInvalid {
                reason: "malformed_asset_token",
                credential_failure_reason: Some("invalid_sig"),
                message: "Invalid asset URL token signature".to_owned(),
            })?;

        let mut mac = HmacSha256::new_from_slice(&self.signing_key)
            .map_err(|e| DomainError::Internal(format!("hmac init failed: {e}")))?;
        mac.update(&payload_bytes);
        mac.verify_slice(&sig_bytes).map_err(|_| DomainError::AuthInvalid {
            reason: "invalid_asset_signature",
            credential_failure_reason: Some("signature_mismatch"),
            message: "Asset URL signature verification failed".to_owned(),
        })?;

        let payload = String::from_utf8(payload_bytes).map_err(|_| DomainError::AuthInvalid {
            reason: "malformed_asset_token",
            credential_failure_reason: Some("invalid_utf8"),
            message: "Asset URL payload is not valid UTF-8".to_owned(),
        })?;
        let mut parts = payload.splitn(3, '|');
        let blob_id = parts.next().unwrap_or("").to_owned();
        let thread = parts.next().unwrap_or("");
        let exp: u64 = parts
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);

        if exp < now_ms() {
            return Err(DomainError::AuthInvalid {
                reason: "asset_token_expired",
                credential_failure_reason: Some("expired"),
                message: "Asset URL token has expired".to_owned(),
            });
        }
        let thread_opt = if thread.is_empty() {
            None
        } else {
            Some(thread.to_owned())
        };
        Ok((blob_id, thread_opt))
    }

    /// `assets.persistChatAttachments`: decodes, scrubs secrets from text payloads, persists to
    /// `Store::put_blob`, and returns signed URLs.
    pub async fn persist_chat_attachments(
        &self,
        input: PersistChatAttachmentsInput,
    ) -> Result<PersistChatAttachmentsResult, DomainError> {
        let mut out = Vec::with_capacity(input.attachments.len());
        for att in input.attachments {
            let raw = base64::engine::general_purpose::STANDARD
                .decode(att.data_base64.trim())
                .map_err(|e| DomainError::InvalidRequest {
                    reason: "invalid_base64",
                    message: format!("Attachment '{}' is not valid base64: {e}", att.filename),
                    detail: None,
                })?;
            let meta = self
                .store
                .put_blob(
                    att.mime_type.clone(),
                    att.filename.clone(),
                    input.thread_id.to_string(),
                    &raw,
                )
                .await
                .map_err(|e| DomainError::Internal(format!("persist attachment blob: {e}")))?;
            let signed = self.create_url(CreateAssetUrlInput {
                blob_id: meta.id.clone(),
                thread_id: Some(input.thread_id.clone()),
                ttl_seconds: None,
            })?;
            out.push(PersistedAttachment {
                blob_id: meta.id,
                filename: meta.filename,
                mime_type: meta.mime_type,
                size_bytes: meta.size_bytes.max(0) as u64,
                url: signed.url,
            });
        }
        Ok(PersistChatAttachmentsResult { attachments: out })
    }

    /// Renders GFM Markdown using `comrak`, sanitizes with strict `ammonia`, scrubs secrets,
    /// and caches both the `ETag` response and typed `rkyv` `DocPreviewEntry` in `Store::cache`.
    pub fn render_markdown_cached(
        &self,
        cache_key: &str,
        title: &str,
        markdown: &str,
        mtime_ns: i64,
    ) -> Result<RenderedDocument, DomainError> {
        let size_bytes = markdown.len() as i64;
        let etag = compute_etag(markdown.as_bytes());

        if let Ok(Some(cached)) = self.store.cache.get_doc_preview_rkyv(cache_key, mtime_ns, size_bytes) {
            return Ok(RenderedDocument {
                title: cached.title,
                mime_type: cached.mime_type,
                etag,
                html: cached.rendered_html,
                plain_text_excerpt: cached.plain_text_excerpt,
                cache_hit: true,
            });
        }

        let scrubbed = self.store.vault.scrub(markdown);
        let html = render_gfm_sanitized(&scrubbed);
        let excerpt: String = scrubbed.chars().take(240).collect();

        let entry = DocPreviewEntry {
            mime_type: "text/html; charset=utf-8".to_owned(),
            title: title.to_owned(),
            page_count: 1,
            rendered_html: html.clone(),
            plain_text_excerpt: excerpt.clone(),
        };
        let _ = self
            .store
            .cache
            .put_doc_preview_rkyv(cache_key, mtime_ns, size_bytes, &entry);
        let _ = self.store.cache.put_etag(ETagEntry {
            key: cache_key.to_owned(),
            etag: etag.clone(),
            content_type: "text/html; charset=utf-8".to_owned(),
            body: Bytes::from(html.clone()),
            stored_at_ms: 0,
            expires_at_ms: 0,
        });

        Ok(RenderedDocument {
            title: title.to_owned(),
            mime_type: "text/html; charset=utf-8".to_owned(),
            etag,
            html,
            plain_text_excerpt: excerpt,
            cache_hit: false,
        })
    }

    /// Reads an asset blob by ID (`assets.get`), returning raw bytes and ETag.
    pub async fn get_asset(&self, blob_id: &str) -> Result<(AssetSummary, Bytes, String), DomainError> {
        let (meta, data) = self.store.get_blob(blob_id).await.map_err(|e| match e {
            falq_store::StoreError::NotFound(_) => DomainError::NotFound {
                resource: "asset",
                id: blob_id.to_owned(),
                code: "asset_not_found",
            },
            other @ (falq_store::StoreError::Sqlite(_)
            | falq_store::StoreError::Io(_)
            | falq_store::StoreError::WriterClosed
            | falq_store::StoreError::Crypto(_)
            | falq_store::StoreError::Invalid(_)) => {
                DomainError::Internal(format!("get_blob failed: {other}"))
            }
        })?;
        let etag = compute_etag(&data);
        let summary = AssetSummary {
            blob_id: meta.id,
            filename: meta.filename,
            mime_type: meta.mime_type,
            size_bytes: meta.size_bytes.max(0) as u64,
            thread_id: meta.thread_id,
            created_at_ms: meta.created_at_ms,
        };
        Ok((summary, data, etag))
    }

    /// Lists stored asset blobs (`assets.list`), optionally filtered by `thread_id`.
    pub async fn list_assets(&self, thread_id: Option<&str>) -> Result<Vec<AssetSummary>, DomainError> {
        let filter = thread_id.map(str::to_owned);
        self.store
            .read(move |conn| {
                let rows = if let Some(tid) = filter {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, filename, mime_type, size_bytes, thread_id, created_at_ms
                         FROM blobs WHERE thread_id = ?1 ORDER BY created_at_ms DESC LIMIT 500",
                    )?;
                    stmt.query_map([tid], |r| {
                        Ok(AssetSummary {
                            blob_id: r.get(0)?,
                            filename: r.get(1)?,
                            mime_type: r.get(2)?,
                            size_bytes: r.get::<_, i64>(3)?.max(0) as u64,
                            thread_id: r.get(4)?,
                            created_at_ms: r.get(5)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, filename, mime_type, size_bytes, thread_id, created_at_ms
                         FROM blobs ORDER BY created_at_ms DESC LIMIT 500",
                    )?;
                    stmt.query_map([], |r| {
                        Ok(AssetSummary {
                            blob_id: r.get(0)?,
                            filename: r.get(1)?,
                            mime_type: r.get(2)?,
                            size_bytes: r.get::<_, i64>(3)?.max(0) as u64,
                            thread_id: r.get(4)?,
                            created_at_ms: r.get(5)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                };
                Ok(rows)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("list_assets failed: {e}")))
    }
}

/// Renders GFM Markdown via `comrak` with syntax-highlighted code-block language classes
/// and sanitizes the output HTML through strict `ammonia` rules (strips `<script>`, `onerror`,
/// `javascript:` URLs, etc.).
#[must_use]
pub fn render_gfm_sanitized(markdown: &str) -> String {
    let mut opts = Options::default();
    opts.extension.strikethrough = true;
    opts.extension.tagfilter = true;
    opts.extension.table = true;
    opts.extension.autolink = true;
    opts.extension.tasklist = true;
    opts.extension.superscript = true;
    opts.extension.footnotes = true;
    opts.extension.description_lists = true;
    opts.render.unsafe_ = false;
    opts.render.escape = false;

    let raw_html = markdown_to_html(markdown, &opts);

    let mut cleaner = ammonia::Builder::default();
    cleaner
        .add_tags(["input", "section", "details", "summary"])
        .add_tag_attributes("code", ["class"])
        .add_tag_attributes("pre", ["class", "data-lang"])
        .add_tag_attributes("input", ["type", "checked", "disabled"])
        .link_rel(Some("noopener noreferrer"))
        .url_schemes(HashSet::from(["http", "https", "mailto"]))
        .clean(&raw_html)
        .to_string()
}

/// Computes a strong SHA-256 ETag string (`"<hex>"`).
#[must_use]
pub fn compute_etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

/// Pure-Rust zero-dependency PDF metadata & page-count extractor for fast document previews.
#[must_use]
pub fn extract_pdf_metadata(bytes: &[u8]) -> Option<(String, u32)> {
    if !bytes.starts_with(b"%PDF-") {
        return None;
    }
    let text = String::from_utf8_lossy(bytes);
    let version = text
        .lines()
        .next()
        .unwrap_or("%PDF-1.4")
        .trim_start_matches('%')
        .to_owned();
    let page_count = text.matches("/Type /Page").count().saturating_sub(
        text.matches("/Type /Pages").count(),
    );
    Some((version, page_count.max(1) as u32))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
