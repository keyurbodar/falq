//! Layer 2 Runtime I/O crate: PTY terminals (`portable-pty` + zero-alloc `vte`),
//! browser preview sessions (`preview_sessions`), sandboxed `html_render`,
//! pure-Rust GFM Markdown/document rendering (`comrak` + `ammonia`), asset signing,
//! localhost dev-server discovery, and mobile device controller (`adb` / `simctl` / SSH).
//!
//! ZERO sibling Layer-2 dependencies — depends only on `falq-types`, `falq-store`,
//! and `falq-realtime`.

pub mod archive;
pub mod device;
pub mod docs;
pub mod html_render;
pub mod preview;
pub mod terminal;
pub mod terminal_predict;

use std::sync::Arc;

use falq_realtime::Hub;
use falq_store::{Store, StoreError};

pub use device::{
    DeviceAction, DeviceActionInput, DeviceActionResult, DeviceAppearance, DeviceDetail,
    DeviceHostConfig, DeviceHostKind, DeviceHostTestResult, DeviceInfo, DeviceManager,
    DeviceOrientation, DevicePlatform, DeviceRuntimeState, DeviceStateEvent, EasAccountInfo,
    SimlockIdentityInfo, build_typed_device_command,
};
pub use docs::{
    AssetService, AssetSummary, ChatAttachmentInput, CreateAssetUrlInput, CreateAssetUrlResult,
    DEFAULT_ASSET_URL_TTL_SECS, PersistChatAttachmentsInput, PersistChatAttachmentsResult,
    PersistedAttachment, RenderedDocument, compute_etag, render_gfm_sanitized,
};
pub use html_render::{
    HTML_RENDER_CSP, HtmlPreviewTheme, HtmlRenderArtifact, HtmlRenderInput,
    MAX_HTML_IMAGE_BYTES, MAX_HTML_PAGE_BYTES, MAX_HTML_TITLE_LEN, collect_preserved_blob_ids,
    find_viewport_height_unit, inject_theme_bootstrap, looks_like_html_document,
    store_html_render, validate_html_document,
};
pub use preview::{
    DEFAULT_VIEWPORT_HEIGHT, DEFAULT_VIEWPORT_WIDTH, DiscoveredLocalServer, PREVIEW_SCHEMA_SQL,
    PreviewAdjustInput, PreviewCloseInput, PreviewEvent, PreviewListResult, PreviewManager,
    PreviewOpenInput, PreviewProfileInfo, PreviewReportStatusInput, PreviewResizeInput,
    PreviewSessionSnapshot, PreviewStatus, init_preview_schema, normalize_preview_url,
    validate_outbound_preview_url,
};
pub use terminal_predict::{
    DEFAULT_DEDUP_WINDOW, DEFAULT_MAX_PENDING_PREDICTIONS, EchoPrediction, EchoPredictor,
    InputDeduplicator, ReconcileResult,
};
pub use terminal::{
    DEFAULT_COLS, DEFAULT_HISTORY_MAX_BYTES, DEFAULT_ROWS, TerminalAttachHandle,
    TerminalAttachInput, TerminalClearInput, TerminalCloseInput, TerminalManager,
    TerminalMetadataEvent, TerminalOpenInput, TerminalResizeInput, TerminalSnapshot,
    TerminalStatus, TerminalStreamEvent, TerminalVtState, TerminalWriteInput, VtSafeRingBuffer,
    find_vt_safe_boundary, parse_osc7_cwd,
};

/// Initializes all SQLite tables owned by `falq-runtime-io` (`preview_sessions`).
pub async fn init_schema(store: &Store) -> Result<(), StoreError> {
    init_preview_schema(store).await
}

/// Facade bundling all Layer 2 Runtime I/O managers sharing one [`Store`] and [`Hub`].
#[derive(Debug)]
pub struct RuntimeIo {
    pub terminals: Arc<TerminalManager>,
    pub previews: Arc<PreviewManager>,
    pub assets: Arc<AssetService>,
    pub devices: Arc<DeviceManager>,
}

impl RuntimeIo {
    /// Creates a new [`RuntimeIo`] bundle.
    #[must_use]
    pub fn new(store: Arc<Store>, hub: Arc<Hub>, asset_signing_key: Vec<u8>) -> Self {
        Self {
            terminals: Arc::new(TerminalManager::new(Arc::clone(&hub))),
            previews: Arc::new(PreviewManager::new(Arc::clone(&store), Arc::clone(&hub))),
            assets: Arc::new(AssetService::new(store, asset_signing_key)),
            devices: Arc::new(DeviceManager::new(hub)),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use base64::Engine;
    use falq_store::StoreOptions;
    use falq_types::ThreadId;

    use super::*;

    async fn test_store() -> Arc<Store> {
        let store = Store::open(StoreOptions::default()).unwrap();
        init_schema(&store).await.unwrap();
        store
    }

    #[test]
    fn vt_safe_ring_buffer_never_splits_escape_or_utf8() {
        let mut buf = VtSafeRingBuffer::new(1024);
        // Push prefix + multibyte UTF-8 + CSI color sequence
        buf.push(b"hello \xF0\x9F\x9A\x80 \x1B[38;5;196mred\x1B[0m world");
        let raw = buf.as_bytes();
        let cut = find_vt_safe_boundary(raw, 8);
        assert!(std::str::from_utf8(&raw[cut..]).is_ok());

        let csi_pos = raw.iter().position(|&b| b == 0x1B).unwrap();
        let cut_mid_csi = find_vt_safe_boundary(raw, csi_pos + 3);
        assert!(cut_mid_csi >= csi_pos + 11 || cut_mid_csi == csi_pos);
    }

    #[test]
    fn parse_osc7_cwd_handles_file_uris_and_paths() {
        assert_eq!(parse_osc7_cwd("file://localhost/tmp/falq"), Some("/tmp/falq".to_owned()));
        assert_eq!(parse_osc7_cwd("/var/log"), Some("/var/log".to_owned()));
        assert_eq!(parse_osc7_cwd("not-a-uri"), None);
    }

    #[tokio::test]
    async fn terminal_pty_open_write_resize_cas_attach_clear_close() {
        let hub = Hub::new();
        let mgr = TerminalManager::new(hub);
        let thread = ThreadId::generate();

        let snap = mgr
            .open(TerminalOpenInput {
                thread_id: thread.clone(),
                terminal_id: None,
                cwd: Some("/tmp".to_owned()),
                cols: Some(80),
                rows: Some(24),
                shell: Some("/bin/sh".to_owned()),
                label: Some("Test Shell".to_owned()),
                env: Default::default(),
            })
            .unwrap();
        assert_eq!(snap.status, TerminalStatus::Running);
        assert!(snap.pid.is_some());
        let active_pid = snap.pid.unwrap();

        // Single-viewer query reply election
        let a1 = mgr
            .attach(TerminalAttachInput {
                thread_id: thread.clone(),
                terminal_id: snap.terminal_id.clone(),
                viewer_id: "viewer-1".to_owned(),
                cursor_epoch: None,
                cursor_offset: None,
            })
            .unwrap();
        assert!(a1.elected_query_reply_owner);

        let a2 = mgr
            .attach(TerminalAttachInput {
                thread_id: thread.clone(),
                terminal_id: snap.terminal_id.clone(),
                viewer_id: "viewer-2".to_owned(),
                cursor_epoch: None,
                cursor_offset: None,
            })
            .unwrap();
        assert!(!a2.elected_query_reply_owner);

        // Stale expectedPid CAS fails with Conflict
        let err = mgr
            .write(TerminalWriteInput {
                thread_id: thread.clone(),
                terminal_id: snap.terminal_id.clone(),
                data: "echo hi\n".to_owned(),
                expected_pid: Some(active_pid.wrapping_add(999)),
            })
            .unwrap_err();
        assert_eq!(err.http_status(), 409);

        // Correct expectedPid succeeds
        mgr.write(TerminalWriteInput {
            thread_id: thread.clone(),
            terminal_id: snap.terminal_id.clone(),
            data: "echo falq_pty_ok\n".to_owned(),
            expected_pid: Some(active_pid),
        })
        .unwrap();

        // Resize with CAS
        let resized = mgr
            .resize(TerminalResizeInput {
                thread_id: thread.clone(),
                terminal_id: snap.terminal_id.clone(),
                cols: 132,
                rows: 40,
                expected_pid: Some(active_pid),
            })
            .unwrap();
        assert_eq!(resized.cols, 132);
        assert_eq!(resized.rows, 40);

        // Clear and close
        mgr.clear(TerminalClearInput {
            thread_id: thread.clone(),
            terminal_id: snap.terminal_id.clone(),
        })
        .unwrap();
        mgr.close(TerminalCloseInput {
            thread_id: thread.clone(),
            terminal_id: snap.terminal_id.clone(),
            expected_pid: Some(active_pid),
        })
        .unwrap();
        assert!(mgr.list(Some(&thread)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn preview_sessions_sqlite_lifecycle_and_local_server_scan() {
        let store = test_store().await;
        let hub = Hub::new();
        let mgr = PreviewManager::new(store, hub);
        let thread = ThreadId::generate();

        let opened = mgr
            .open(PreviewOpenInput {
                thread_id: thread.clone(),
                tab_id: None,
                url: "http://localhost:3000/app".to_owned(),
                profile_id: Some("work".to_owned()),
                viewport_width: Some(1440),
                viewport_height: Some(900),
                headless: true,
            })
            .await
            .unwrap();
        assert_eq!(opened.viewport_width, 1440);
        assert_eq!(opened.status, PreviewStatus::Loading);

        let updated = mgr
            .report_status(PreviewReportStatusInput {
                thread_id: thread.clone(),
                tab_id: opened.tab_id.clone(),
                status: PreviewStatus::Ready,
                title: Some("Falq App".to_owned()),
                url: None,
            })
            .await
            .unwrap();
        assert_eq!(updated.status, PreviewStatus::Ready);
        assert_eq!(updated.title, "Falq App");

        let listed = mgr.list(Some(&thread)).await.unwrap();
        assert_eq!(listed.sessions.len(), 1);
        assert_eq!(listed.sessions[0].title, "Falq App");

        // Reject unsupported scheme and SSRF targets
        assert!(normalize_preview_url("javascript:alert(1)").is_err());
        assert!(normalize_preview_url("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(normalize_preview_url("http://10.0.0.1/internal").is_err());
        assert!(normalize_preview_url("https://[::ffff:127.0.0.1]/").is_err());
        assert!(normalize_preview_url("https://example.com/app").is_ok());
        assert!(validate_outbound_preview_url("http://127.0.0.1:3000/", true).is_err());

        // Bind an ephemeral loopback listener and verify scanner finds it
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let found = mgr.scan_local_servers(&[port]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].port, port);
        drop(listener);

        mgr.close(PreviewCloseInput {
            thread_id: thread.clone(),
            tab_id: opened.tab_id,
        })
        .await
        .unwrap();
        assert!(mgr.list(Some(&thread)).await.unwrap().sessions.is_empty());
    }

    #[tokio::test]
    async fn html_render_validates_vh_scrubs_secrets_and_preserves_blob_ids() {
        let store = test_store().await;
        store.set_secret("API_TOKEN", "sk_live_super_secret_12345").await.unwrap();

        // Viewport-height unit rejected
        let vh_err = validate_html_document("<html><head><style>.hero { height: 100vh; }</style></head><body></body></html>");
        assert!(vh_err.is_err());

        let (artifact, _meta) = store_html_render(
            &store,
            HtmlRenderInput {
                thread_id: ThreadId::generate(),
                title: Some("Report".to_owned()),
                html: "<!doctype html><html><head></head><body>token=sk_live_super_secret_12345</body></html>".to_owned(),
                theme: HtmlPreviewTheme::Dark,
                referenced_attachment_ids: vec!["att_keep_1".to_owned()],
            },
        )
        .await
        .unwrap();

        assert!(artifact.csp_header.contains("default-src 'none'"));
        let (_, bytes) = store.get_blob(&artifact.blob_id).await.unwrap();
        let stored_html = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(!stored_html.contains("sk_live_super_secret_12345"));
        assert!(stored_html.contains("[REDACTED]"));
        let preserved = collect_preserved_blob_ids(&[artifact]);
        assert!(preserved.contains("att_keep_1"));
    }

    #[tokio::test]
    async fn docs_gfm_ammonia_sanitizes_xss_and_caches_rkyv_plus_signed_asset_urls() {
        let store = test_store().await;
        let svc = AssetService::new(store, b"test-signing-key-32-bytes-long!!".to_vec());

        let md = "# Hello\n\n<script>alert('xss')</script>\n\n[ok](javascript:alert(1))\n\n```rust\nfn main() {}\n```";
        let first = svc.render_markdown_cached("readme.md", "README", md, 100).unwrap();
        assert!(!first.cache_hit);
        assert!(!first.html.contains("<script"));
        assert!(!first.html.contains("javascript:"));
        assert!(first.html.contains("language-rust"));

        let second = svc.render_markdown_cached("readme.md", "README", md, 100).unwrap();
        assert!(second.cache_hit);
        assert_eq!(first.etag, second.etag);

        // Signed URL round-trip
        let thread = ThreadId::generate();
        let persisted = svc
            .persist_chat_attachments(PersistChatAttachmentsInput {
                thread_id: thread.clone(),
                attachments: vec![ChatAttachmentInput {
                    filename: "note.txt".to_owned(),
                    mime_type: "text/plain".to_owned(),
                    data_base64: base64::engine::general_purpose::STANDARD.encode(b"hello asset"),
                }],
            })
            .await
            .unwrap();
        assert_eq!(persisted.attachments.len(), 1);
        let blob_id = &persisted.attachments[0].blob_id;
        let signed = svc
            .create_url(CreateAssetUrlInput {
                blob_id: blob_id.clone(),
                thread_id: Some(thread),
                ttl_seconds: Some(60),
            })
            .unwrap();
        let (verified_id, _) = svc.verify_url_token(&signed.token).unwrap();
        assert_eq!(&verified_id, blob_id);
        assert_eq!(svc.list_assets(None).await.unwrap().len(), 1);
    }

    #[test]
    fn device_manager_lifecycle_and_typed_actions() {
        let hub = Hub::new();
        let mgr = DeviceManager::new(hub);
        mgr.upsert_device(DeviceInfo {
            device_id: "emu-1".to_owned(),
            host_id: "local".to_owned(),
            name: "Pixel 9".to_owned(),
            platform: DevicePlatform::Android,
            os_version: "15".to_owned(),
            state: DeviceRuntimeState::Booted,
            udid: "emulator-5554".to_owned(),
            updated_at_ms: 1,
        })
        .unwrap();

        let opened = mgr.open("emu-1").unwrap();
        assert_eq!(opened.state, DeviceRuntimeState::Open);

        let res = mgr
            .action(DeviceActionInput {
                device_id: "emu-1".to_owned(),
                action: DeviceAction::Tap { x: 100, y: 200 },
            })
            .unwrap();
        assert!(res.ok);
        assert!(res.message.contains("input tap 100 200"));

        // iOS rejects Android-only tap action
        let err = build_typed_device_command(
            DevicePlatform::Ios,
            "SIM-UDID",
            &DeviceAction::Tap { x: 10, y: 20 },
        )
        .unwrap_err();
        assert_eq!(err.http_status(), 400);
    }
}
