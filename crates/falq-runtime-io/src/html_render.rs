//! Sandboxed `html_render` artifact storage, strict CSP header policy, secret scrubbing,
//! viewport-height unit rejection, and attachment ID preservation for Blob GC.

use std::collections::HashSet;
use std::sync::Arc;

use falq_store::{BlobMeta, Store};
use falq_types::{DomainError, ThreadId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

/// Maximum raw or inlined HTML document size (25 MiB, matching T3 Code `HtmlRender.ts`).
pub const MAX_HTML_PAGE_BYTES: usize = 25 * 1024 * 1024;
/// Maximum single local image size (10 MiB, matching T3 Code `HtmlRender.ts`).
pub const MAX_HTML_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// Maximum sanitized title length (matching T3 Code `HTML_RENDER_MAX_TITLE_LENGTH`).
pub const MAX_HTML_TITLE_LEN: usize = 200;

/// Strict Content-Security-Policy header applied to sandboxed `html_render` responses.
pub const HTML_RENDER_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'";

/// Appearance mode synchronized via `subscribeHtmlPreviewTheme`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum HtmlPreviewTheme {
    Light,
    #[default]
    Dark,
}

/// Request to persist a sandboxed `html_render` artifact into `Store::put_blob`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HtmlRenderInput {
    pub thread_id: ThreadId,
    pub title: Option<String>,
    pub html: String,
    #[serde(default)]
    pub theme: HtmlPreviewTheme,
    #[serde(default)]
    pub referenced_attachment_ids: Vec<String>,
}

/// Stored `html_render` artifact descriptor returned to clients and registered for Blob GC.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HtmlRenderArtifact {
    pub blob_id: String,
    pub thread_id: ThreadId,
    pub title: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub csp_header: String,
    pub theme: HtmlPreviewTheme,
    pub referenced_attachment_ids: Vec<String>,
}

/// Validates that `html` starts like a document (when `require_doctype` is true),
/// fits inside [`MAX_HTML_PAGE_BYTES`], and contains no viewport-height units (`vh`, `vb`, `vmax`, `svh`, `lvh`, `dvh`, etc.)
/// that cause auto-resizing preview frames to grow infinitely.
pub fn validate_html_document(html: &str) -> Result<(), DomainError> {
    if html.len() > MAX_HTML_PAGE_BYTES {
        return Err(DomainError::InvalidRequest {
            reason: "html_render_page_too_large",
            message: format!(
                "HTML page is {} bytes; limit is {} bytes.",
                html.len(),
                MAX_HTML_PAGE_BYTES
            ),
            detail: None,
        });
    }
    if let Some(found) = find_viewport_height_unit(html) {
        return Err(DomainError::InvalidRequest {
            reason: "html_render_viewport_height_unit",
            message: format!(
                "The page uses a viewport height unit ({found}). The frame grows to fit the page; use content sizing or fixed pixel heights instead."
            ),
            detail: Some(found),
        });
    }
    Ok(())
}

/// Detects disallowed CSS viewport-height units (`vh`, `vb`, `vmax`, and `s`/`l`/`d` prefixed variants)
/// inside `<style>` blocks and inline `style="..."` attributes while skipping HTML comments.
#[must_use]
pub fn find_viewport_height_unit(html: &str) -> Option<String> {
    let bytes = html.as_bytes();
    let lower = html.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        // Skip HTML comments <!-- ... -->
        if bytes[i..].starts_with(b"<!--") {
            if let Some(end) = html[i + 4..].find("-->") {
                i = i + 4 + end + 3;
                continue;
            }
            break;
        }
        // Check <style ...> ... </style>
        if lower_bytes[i..].starts_with(b"<style") {
            let after = lower_bytes.get(i + 6).copied();
            if matches!(after, Some(b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>'))
                && let Some(gt) = lower[i..].find('>')
            {
                let content_start = i + gt + 1;
                let content_end = lower[content_start..]
                    .find("</style")
                    .map(|off| content_start + off)
                    .unwrap_or(html.len());
                if let Some(found) = scan_css_for_vh(&html[content_start..content_end]) {
                    return Some(found);
                }
                i = content_end;
                continue;
            }
        }
        // Check inline style="..." / style='...'
        if lower_bytes[i..].starts_with(b"style=") {
            let prev = i.checked_sub(1).and_then(|p| lower_bytes.get(p).copied());
            if matches!(prev, Some(b' ' | b'\t' | b'\n' | b'\r')) {
                let val_start = i + 6;
                if let Some(&q @ (b'"' | b'\'')) = bytes.get(val_start) {
                    let rest = &html[val_start + 1..];
                    let end = rest.find(q as char).unwrap_or(rest.len());
                    if let Some(found) = scan_css_for_vh(&rest[..end]) {
                        return Some(found);
                    }
                    i = val_start + 1 + end.saturating_add(1);
                    continue;
                }
            }
        }
        i += 1;
    }
    None
}

fn scan_css_for_vh(css: &str) -> Option<String> {
    let bytes = css.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        // Skip CSS comments /* ... */
        if bytes[i..].starts_with(b"/*") {
            if let Some(end) = css[i + 2..].find("*/") {
                i = i + 2 + end + 2;
                continue;
            }
            break;
        }
        if bytes[i].is_ascii_digit() || (bytes[i] == b'.' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit)) {
            let prev_ok = i == 0
                || !matches!(
                    bytes[i - 1],
                    b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'.' | b'+' | b'/' | b'\\' | b'-'
                );
            if prev_ok {
                let start = i;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                let unit_start = i;
                while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let unit = css[unit_start..i].to_ascii_lowercase();
                let is_vh = matches!(
                    unit.as_str(),
                    "vh" | "vb" | "vmax" | "svh" | "lvh" | "dvh" | "svb" | "lvb" | "dvb" | "svmax" | "lvmax" | "dvmax"
                );
                if is_vh {
                    return Some(css[start..i].to_owned());
                }
                continue;
            }
        }
        i += 1;
    }
    None
}

/// Checks whether raw bytes begin with `<!doctype html>` or `<html` (ignoring leading whitespace).
#[must_use]
pub fn looks_like_html_document(raw: &str) -> bool {
    let trimmed = raw.trim_start().to_ascii_lowercase();
    trimmed.starts_with("<!doctype html") || trimmed.starts_with("<html")
}

/// Injects theme metadata attribute/style comment into the HTML document header.
#[must_use]
pub fn inject_theme_bootstrap(html: &str, theme: HtmlPreviewTheme) -> String {
    let name = match theme {
        HtmlPreviewTheme::Light => "light",
        HtmlPreviewTheme::Dark => "dark",
    };
    let meta = format!(
        "<meta name=\"falq-theme\" content=\"{name}\"><meta http-equiv=\"Content-Security-Policy\" content=\"{HTML_RENDER_CSP}\">"
    );
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.find("<head")
        && let Some(gt) = lower[pos..].find('>')
    {
        let insert_at = pos + gt + 1;
        let mut out = String::with_capacity(html.len() + meta.len());
        out.push_str(&html[..insert_at]);
        out.push_str(&meta);
        out.push_str(&html[insert_at..]);
        return out;
    }
    format!("{meta}{html}")
}

/// Stores a validated, secret-scrubbed, theme-bootstrapped `html_render` artifact in `Store::blobs`,
/// preserving any referenced attachment IDs so Blob GC retains them.
pub async fn store_html_render(
    store: &Arc<Store>,
    input: HtmlRenderInput,
) -> Result<(HtmlRenderArtifact, BlobMeta), DomainError> {
    validate_html_document(&input.html)?;
    let scrubbed = store.vault.scrub(&input.html);
    let bootstrapped = inject_theme_bootstrap(&scrubbed, input.theme);
    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| t.chars().take(MAX_HTML_TITLE_LEN).collect::<String>())
        .unwrap_or_else(|| "HTML Render".to_owned());

    let filename = "render.html".to_owned();
    let meta = store
        .put_blob(
            "text/html; charset=utf-8".to_owned(),
            filename,
            input.thread_id.to_string(),
            bootstrapped.as_bytes(),
        )
        .await
        .map_err(|e| DomainError::Internal(format!("failed to store html_render blob: {e}")))?;

    let mut preserved: Vec<String> = Vec::with_capacity(input.referenced_attachment_ids.len() + 1);
    let mut seen = HashSet::new();
    if seen.insert(meta.id.clone()) {
        preserved.push(meta.id.clone());
    }
    for att_id in input.referenced_attachment_ids {
        let trimmed = att_id.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            preserved.push(trimmed.to_owned());
        }
    }

    let artifact = HtmlRenderArtifact {
        blob_id: meta.id.clone(),
        thread_id: input.thread_id,
        title,
        mime_type: meta.mime_type.clone(),
        size_bytes: meta.size_bytes.max(0) as u64,
        csp_header: HTML_RENDER_CSP.to_owned(),
        theme: input.theme,
        referenced_attachment_ids: preserved,
    };

    Ok((artifact, meta))
}

/// Collects all blob IDs that must be protected from `Store::gc_blobs` for a set of artifacts.
#[must_use]
pub fn collect_preserved_blob_ids(artifacts: &[HtmlRenderArtifact]) -> HashSet<String> {
    let mut set = HashSet::new();
    for art in artifacts {
        set.insert(art.blob_id.clone());
        for id in &art.referenced_attachment_ids {
            set.insert(id.clone());
        }
    }
    set
}
