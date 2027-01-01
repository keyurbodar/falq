//! Browser preview session manager (`preview.*`), isolated `preview_sessions` SQLite table,
//! CDP session state tracking, localhost dev-server port discovery (`subscribeDiscoveredLocalServers`),
//! and `subscribePreviewEvents` / `subscribeHtmlPreviewTheme` realtime channels.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use falq_realtime::{Hub, Subscription};
use falq_store::{Store, StoreError};
use falq_types::{DomainError, ThreadId};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::html_render::HtmlPreviewTheme;

/// Default viewport dimensions for preview browser tabs.
pub const DEFAULT_VIEWPORT_WIDTH: u32 = 1280;
pub const DEFAULT_VIEWPORT_HEIGHT: u32 = 800;

/// Schema initialization for isolated `preview_sessions` table in `falq.db`.
pub const PREVIEW_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS preview_sessions (
    thread_id       TEXT NOT NULL,
    tab_id          TEXT NOT NULL,
    url             TEXT NOT NULL,
    title           TEXT NOT NULL DEFAULT '',
    profile_id      TEXT NOT NULL DEFAULT 'default',
    viewport_width  INTEGER NOT NULL DEFAULT 1280,
    viewport_height INTEGER NOT NULL DEFAULT 800,
    zoom_percent    INTEGER NOT NULL DEFAULT 100,
    headless        INTEGER NOT NULL DEFAULT 0,
    status          TEXT NOT NULL DEFAULT 'idle',
    cdp_target_id   TEXT NOT NULL DEFAULT '',
    updated_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (thread_id, tab_id)
);
CREATE INDEX IF NOT EXISTS idx_preview_sessions_thread ON preview_sessions(thread_id, updated_at_ms DESC);
";

/// Runs idempotent schema setup for `preview_sessions`.
pub async fn init_preview_schema(store: &Store) -> Result<(), StoreError> {
    store
        .write(|conn| {
            conn.execute_batch(PREVIEW_SCHEMA_SQL)?;
            Ok(())
        })
        .await
}

/// Lifecycle state of a preview browser session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum PreviewStatus {
    #[default]
    Idle,
    Loading,
    Ready,
    Error,
    Closed,
}

/// Persisted snapshot of a preview browser tab (`preview.open`, `preview.list`, etc.).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSessionSnapshot {
    pub thread_id: ThreadId,
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub profile_id: String,
    pub viewport_width: u32,
    pub viewport_height: u32,
    pub zoom_percent: u32,
    pub headless: bool,
    pub status: PreviewStatus,
    pub cdp_target_id: String,
    pub updated_at_ms: u64,
}

/// Profile descriptor reported by `preview.reportProfiles`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewProfileInfo {
    pub profile_id: String,
    pub label: String,
    pub isolated: bool,
}

/// Discovered localhost dev-server descriptor (`subscribeDiscoveredLocalServers`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLocalServer {
    pub port: u16,
    pub url: String,
    pub protocol: String,
    pub pid: Option<u32>,
    pub label: Option<String>,
    pub discovered_at_ms: u64,
}

/// Realtime event broadcast on `subscribePreviewEvents`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PreviewEvent {
    Opened {
        revision: u64,
        session: PreviewSessionSnapshot,
    },
    Updated {
        revision: u64,
        session: PreviewSessionSnapshot,
    },
    Closed {
        revision: u64,
        thread_id: ThreadId,
        tab_id: String,
    },
    ProfileCleared {
        revision: u64,
        profile_id: String,
    },
    ProfilesReported {
        revision: u64,
        profiles: Vec<PreviewProfileInfo>,
    },
    LocalServerStopped {
        revision: u64,
        port: u16,
    },
}

/// Request for `preview.open`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewOpenInput {
    pub thread_id: ThreadId,
    pub tab_id: Option<String>,
    pub url: String,
    pub profile_id: Option<String>,
    pub viewport_width: Option<u32>,
    pub viewport_height: Option<u32>,
    #[serde(default)]
    pub headless: bool,
}

/// Request for `preview.resize`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResizeInput {
    pub thread_id: ThreadId,
    pub tab_id: String,
    pub viewport_width: u32,
    pub viewport_height: u32,
}

/// Request for `preview.adjust`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewAdjustInput {
    pub thread_id: ThreadId,
    pub tab_id: String,
    pub zoom_percent: Option<u32>,
    pub url: Option<String>,
}

/// Request for `preview.close`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCloseInput {
    pub thread_id: ThreadId,
    pub tab_id: String,
}

/// Request for `preview.reportStatus`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewReportStatusInput {
    pub thread_id: ThreadId,
    pub tab_id: String,
    pub status: PreviewStatus,
    pub title: Option<String>,
    pub url: Option<String>,
}

/// Result of `preview.list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewListResult {
    pub sessions: Vec<PreviewSessionSnapshot>,
    pub revision: u64,
}

/// Validates a non-loopback outbound preview URL strictly via [`falq_guard::ssrf::validate_outbound_url`].
pub fn validate_outbound_preview_url(raw: &str, allow_http: bool) -> Result<String, DomainError> {
    let trimmed = raw.trim();
    let parsed = falq_guard::ssrf::validate_outbound_url(trimmed, allow_http).map_err(|e| {
        DomainError::InvalidRequest {
            reason: "ssrf_blocked_preview_url",
            message: format!("Preview URL blocked by SSRF guard: {e}"),
            detail: Some(trimmed.to_owned()),
        }
    })?;
    Ok(parsed.into())
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    let candidate = lower.trim_start_matches('[').trim_end_matches(']');
    candidate
        .parse::<IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// Normalizes and validates a preview URL.
///
/// Allows `about:blank` and explicit loopback dev-server hosts (`localhost`, `127.0.0.1`,
/// `[::1]`) over `http`/`https`. All other URLs are validated with
/// [`falq_guard::ssrf::validate_outbound_url`] to block metadata, private LAN, CGNAT,
/// link-local, embedded credentials, and non-HTTP schemes.
pub fn normalize_preview_url(raw: &str) -> Result<String, DomainError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "invalid_preview_url",
            message: "Preview URL must not be empty".to_owned(),
            detail: None,
        });
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return Ok("about:blank".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| DomainError::InvalidRequest {
        reason: "invalid_preview_url",
        message: format!("Invalid preview URL: {e}"),
        detail: Some(trimmed.to_owned()),
    })?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.host_str().is_some_and(is_loopback_host)
            {
                Ok(parsed.into())
            } else {
                validate_outbound_preview_url(trimmed, true)
            }
        }
        other => Err(DomainError::InvalidRequest {
            reason: "unsupported_preview_scheme",
            message: format!("Unsupported preview URL scheme '{other}'; only http/https allowed"),
            detail: Some(other.to_owned()),
        }),
    }
}

struct PreviewState {
    revision: u64,
    sessions: HashMap<(String, String), PreviewSessionSnapshot>,
    profiles: Vec<PreviewProfileInfo>,
    theme: HtmlPreviewTheme,
    discovered: Vec<DiscoveredLocalServer>,
}

/// Manages browser preview sessions, CDP target tracking, SQLite persistence,
/// theme updates, and localhost dev-server discovery.
pub struct PreviewManager {
    store: Arc<Store>,
    hub: Arc<Hub>,
    state: Mutex<PreviewState>,
}

impl std::fmt::Debug for PreviewManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.state.lock().map(|s| s.sessions.len()).unwrap_or(0);
        f.debug_struct("PreviewManager")
            .field("active_sessions", &count)
            .finish()
    }
}

impl PreviewManager {
    /// Creates a new [`PreviewManager`].
    #[must_use]
    pub fn new(store: Arc<Store>, hub: Arc<Hub>) -> Self {
        Self {
            store,
            hub,
            state: Mutex::new(PreviewState {
                revision: 0,
                sessions: HashMap::new(),
                profiles: vec![PreviewProfileInfo {
                    profile_id: "default".to_owned(),
                    label: "Default".to_owned(),
                    isolated: false,
                }],
                theme: HtmlPreviewTheme::Dark,
                discovered: Vec::new(),
            }),
        }
    }

    pub const fn events_channel() -> &'static str {
        "previewEvents"
    }

    pub const fn theme_channel() -> &'static str {
        "htmlPreviewTheme:"
    }

    pub const fn local_servers_channel() -> &'static str {
        "discoveredLocalServers"
    }

    /// `preview.open`: opens or updates a preview browser tab and persists it to `preview_sessions`.
    pub async fn open(&self, input: PreviewOpenInput) -> Result<PreviewSessionSnapshot, DomainError> {
        let url = normalize_preview_url(&input.url)?;
        let tab_id = input
            .tab_id
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("tab_{}", Uuid::new_v4().simple()));
        let snapshot = PreviewSessionSnapshot {
            thread_id: input.thread_id.clone(),
            tab_id: tab_id.clone(),
            url,
            title: String::new(),
            profile_id: input
                .profile_id
                .filter(|p| !p.trim().is_empty())
                .unwrap_or_else(|| "default".to_owned()),
            viewport_width: input.viewport_width.unwrap_or(DEFAULT_VIEWPORT_WIDTH).clamp(240, 7680),
            viewport_height: input.viewport_height.unwrap_or(DEFAULT_VIEWPORT_HEIGHT).clamp(240, 4320),
            zoom_percent: 100,
            headless: input.headless,
            status: PreviewStatus::Loading,
            cdp_target_id: format!("cdp_{}", Uuid::new_v4().simple()),
            updated_at_ms: now_ms(),
        };

        self.persist_session(&snapshot).await?;
        let rev = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            st.revision += 1;
            st.sessions
                .insert((input.thread_id.to_string(), tab_id), snapshot.clone());
            st.revision
        };
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "opened",
            &PreviewEvent::Opened {
                revision: rev,
                session: snapshot.clone(),
            },
        );
        Ok(snapshot)
    }

    /// `preview.resize`: updates viewport dimensions for an existing preview tab.
    pub async fn resize(&self, input: PreviewResizeInput) -> Result<PreviewSessionSnapshot, DomainError> {
        let (snapshot, rev) = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            let key = (input.thread_id.to_string(), input.tab_id.clone());
            let entry = st.sessions.get_mut(&key).ok_or_else(|| DomainError::NotFound {
                resource: "preview_session",
                id: input.tab_id.clone(),
                code: "preview_session_not_found",
            })?;
            entry.viewport_width = input.viewport_width.clamp(240, 7680);
            entry.viewport_height = input.viewport_height.clamp(240, 4320);
            entry.updated_at_ms = now_ms();
            let snap = entry.clone();
            st.revision += 1;
            (snap, st.revision)
        };
        self.persist_session(&snapshot).await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "updated",
            &PreviewEvent::Updated {
                revision: rev,
                session: snapshot.clone(),
            },
        );
        Ok(snapshot)
    }

    /// `preview.adjust`: updates zoom level and/or navigates URL.
    pub async fn adjust(&self, input: PreviewAdjustInput) -> Result<PreviewSessionSnapshot, DomainError> {
        let next_url = input
            .url
            .as_deref()
            .map(normalize_preview_url)
            .transpose()?;
        let (snapshot, rev) = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            let key = (input.thread_id.to_string(), input.tab_id.clone());
            let entry = st.sessions.get_mut(&key).ok_or_else(|| DomainError::NotFound {
                resource: "preview_session",
                id: input.tab_id.clone(),
                code: "preview_session_not_found",
            })?;
            if let Some(zoom) = input.zoom_percent {
                entry.zoom_percent = zoom.clamp(25, 400);
            }
            if let Some(url) = next_url {
                entry.url = url;
                entry.status = PreviewStatus::Loading;
            }
            entry.updated_at_ms = now_ms();
            let snap = entry.clone();
            st.revision += 1;
            (snap, st.revision)
        };
        self.persist_session(&snapshot).await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "updated",
            &PreviewEvent::Updated {
                revision: rev,
                session: snapshot.clone(),
            },
        );
        Ok(snapshot)
    }

    /// `preview.reportStatus`: updates load status, title, and resolved URL.
    pub async fn report_status(
        &self,
        input: PreviewReportStatusInput,
    ) -> Result<PreviewSessionSnapshot, DomainError> {
        let next_url = input
            .url
            .as_deref()
            .map(normalize_preview_url)
            .transpose()?;
        let (snapshot, rev) = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            let key = (input.thread_id.to_string(), input.tab_id.clone());
            let entry = st.sessions.get_mut(&key).ok_or_else(|| DomainError::NotFound {
                resource: "preview_session",
                id: input.tab_id.clone(),
                code: "preview_session_not_found",
            })?;
            entry.status = input.status;
            if let Some(title) = input.title {
                entry.title = title;
            }
            if let Some(url) = next_url {
                entry.url = url;
            }
            entry.updated_at_ms = now_ms();
            let snap = entry.clone();
            st.revision += 1;
            (snap, st.revision)
        };
        self.persist_session(&snapshot).await?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "updated",
            &PreviewEvent::Updated {
                revision: rev,
                session: snapshot.clone(),
            },
        );
        Ok(snapshot)
    }

    /// `preview.close`: closes and deletes a preview session from memory and `preview_sessions`.
    pub async fn close(&self, input: PreviewCloseInput) -> Result<(), DomainError> {
        let rev = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            let key = (input.thread_id.to_string(), input.tab_id.clone());
            st.sessions.remove(&key);
            st.revision += 1;
            st.revision
        };
        let tid = input.thread_id.to_string();
        let tab = input.tab_id.clone();
        self.store
            .write(move |conn| {
                conn.execute(
                    "DELETE FROM preview_sessions WHERE thread_id = ?1 AND tab_id = ?2",
                    params![tid, tab],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("delete preview_session: {e}")))?;

        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "closed",
            &PreviewEvent::Closed {
                revision: rev,
                thread_id: input.thread_id,
                tab_id: input.tab_id,
            },
        );
        Ok(())
    }

    /// `preview.list`: lists persisted preview sessions for a thread (or all threads if `None`).
    pub async fn list(&self, thread_id: Option<&ThreadId>) -> Result<PreviewListResult, DomainError> {
        let filter = thread_id.map(ToString::to_string);
        let sessions = self
            .store
            .read(move |conn| query_preview_sessions(conn, filter.as_deref()))
            .await
            .map_err(|e| DomainError::Internal(format!("list preview_sessions: {e}")))?;
        let revision = self.state.lock().map(|s| s.revision).unwrap_or(0);
        Ok(PreviewListResult { sessions, revision })
    }

    /// `preview.clearProfile`: removes sessions tied to `profile_id` and broadcasts `ProfileCleared`.
    pub async fn clear_profile(&self, profile_id: &str) -> Result<usize, DomainError> {
        let pid = profile_id.trim().to_owned();
        if pid.is_empty() {
            return Err(DomainError::InvalidRequest {
                reason: "empty_profile_id",
                message: "profileId must not be empty".to_owned(),
                detail: None,
            });
        }
        let (removed, rev) = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            let before = st.sessions.len();
            st.sessions.retain(|_, s| s.profile_id != pid);
            st.revision += 1;
            (before - st.sessions.len(), st.revision)
        };
        let pid_db = pid.clone();
        self.store
            .write(move |conn| {
                conn.execute("DELETE FROM preview_sessions WHERE profile_id = ?1", [pid_db])?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("clear profile failed: {e}")))?;
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "profileCleared",
            &PreviewEvent::ProfileCleared {
                revision: rev,
                profile_id: pid,
            },
        );
        Ok(removed)
    }

    /// `preview.reportProfiles`: replaces the active browser profile catalog and emits an event.
    pub fn report_profiles(&self, profiles: Vec<PreviewProfileInfo>) -> Result<(), DomainError> {
        let rev = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            st.profiles = profiles.clone();
            st.revision += 1;
            st.revision
        };
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "profilesReported",
            &PreviewEvent::ProfilesReported {
                revision: rev,
                profiles,
            },
        );
        Ok(())
    }

    /// `preview.stopLocalServer`: drops a discovered localhost server entry and broadcasts notification.
    pub fn stop_local_server(&self, port: u16) -> Result<(), DomainError> {
        let rev = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("preview state poisoned".to_owned()))?;
            st.discovered.retain(|s| s.port != port);
            st.revision += 1;
            st.revision
        };
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::PreviewEvents,
            "localServerStopped",
            &PreviewEvent::LocalServerStopped {
                revision: rev,
                port,
            },
        );
        Ok(())
    }

    /// Probes the given localhost TCP ports and publishes any changed discovery list onto
    /// `subscribeDiscoveredLocalServers`.
    pub fn scan_local_servers(&self, candidate_ports: &[u16]) -> Vec<DiscoveredLocalServer> {
        let mut unique = HashSet::new();
        let mut found = Vec::new();
        let ts = now_ms();
        for &port in candidate_ports {
            if port == 0 || !unique.insert(port) {
                continue;
            }
            let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
            if TcpStream::connect_timeout(&addr, Duration::from_millis(60)).is_ok() {
                found.push(DiscoveredLocalServer {
                    port,
                    url: format!("http://127.0.0.1:{port}"),
                    protocol: "http".to_owned(),
                    pid: None,
                    label: None,
                    discovered_at_ms: ts,
                });
            }
        }
        if let Ok(mut st) = self.state.lock() {
            st.discovered = found.clone();
        }
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::DiscoveredLocalServers,
            "servers",
            &found,
        );
        found
    }

    /// Updates the synchronized `HtmlPreviewTheme` and broadcasts onto `subscribeHtmlPreviewTheme`.
    pub fn set_html_preview_theme(&self, theme: HtmlPreviewTheme) {
        self.set_html_preview_theme_for_thread("", theme);
    }

    /// Updates the synchronized `HtmlPreviewTheme` for a specific thread and broadcasts onto
    /// `StreamTopic::HtmlPreviewTheme`.
    pub fn set_html_preview_theme_for_thread(&self, thread_id: &str, theme: HtmlPreviewTheme) {
        if let Ok(mut st) = self.state.lock() {
            st.theme = theme;
        }
        let _ = self.hub.publish_topic(
            &falq_types::StreamTopic::HtmlPreviewTheme {
                thread_id: thread_id.to_owned(),
            },
            "theme",
            &theme,
        );
    }

    /// `subscribePreviewEvents`
    #[must_use]
    pub fn subscribe_events(
        &self,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::PreviewEvents,
            cursor_epoch,
            cursor_offset,
        )
    }

    /// `subscribeHtmlPreviewTheme`
    #[must_use]
    pub fn subscribe_html_theme(
        &self,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        self.subscribe_html_theme_for_thread("", cursor_epoch, cursor_offset)
    }

    /// `subscribeHtmlPreviewTheme` scoped to a specific thread.
    #[must_use]
    pub fn subscribe_html_theme_for_thread(
        &self,
        thread_id: &str,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::HtmlPreviewTheme {
                thread_id: thread_id.to_owned(),
            },
            cursor_epoch,
            cursor_offset,
        )
    }

    /// `subscribeDiscoveredLocalServers`
    #[must_use]
    pub fn subscribe_discovered_local_servers(
        &self,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::DiscoveredLocalServers,
            cursor_epoch,
            cursor_offset,
        )
    }

    async fn persist_session(&self, snap: &PreviewSessionSnapshot) -> Result<(), DomainError> {
        let s = snap.clone();
        self.store
            .write(move |conn| {
                let status = status_as_str(s.status);
                conn.execute(
                    "INSERT INTO preview_sessions
                     (thread_id, tab_id, url, title, profile_id, viewport_width, viewport_height, zoom_percent, headless, status, cdp_target_id, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(thread_id, tab_id) DO UPDATE SET
                       url = excluded.url,
                       title = excluded.title,
                       profile_id = excluded.profile_id,
                       viewport_width = excluded.viewport_width,
                       viewport_height = excluded.viewport_height,
                       zoom_percent = excluded.zoom_percent,
                       headless = excluded.headless,
                       status = excluded.status,
                       cdp_target_id = excluded.cdp_target_id,
                       updated_at_ms = excluded.updated_at_ms",
                    params![
                        s.thread_id.as_str(),
                        s.tab_id,
                        s.url,
                        s.title,
                        s.profile_id,
                        s.viewport_width as i64,
                        s.viewport_height as i64,
                        s.zoom_percent as i64,
                        i32::from(s.headless),
                        status,
                        s.cdp_target_id,
                        s.updated_at_ms as i64,
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("persist preview_session: {e}")))
    }
}

fn query_preview_sessions(
    conn: &Connection,
    thread_id: Option<&str>,
) -> Result<Vec<PreviewSessionSnapshot>, StoreError> {
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<PreviewSessionSnapshot> {
        let tid: String = r.get(0)?;
        let status_str: String = r.get(9)?;
        Ok(PreviewSessionSnapshot {
            thread_id: ThreadId::from(tid),
            tab_id: r.get(1)?,
            url: r.get(2)?,
            title: r.get(3)?,
            profile_id: r.get(4)?,
            viewport_width: r.get::<_, i64>(5)?.max(0) as u32,
            viewport_height: r.get::<_, i64>(6)?.max(0) as u32,
            zoom_percent: r.get::<_, i64>(7)?.max(0) as u32,
            headless: r.get::<_, i32>(8)? != 0,
            status: status_from_str(&status_str),
            cdp_target_id: r.get(10)?,
            updated_at_ms: r.get::<_, i64>(11)?.max(0) as u64,
        })
    };

    if let Some(tid) = thread_id {
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, tab_id, url, title, profile_id, viewport_width, viewport_height, zoom_percent, headless, status, cdp_target_id, updated_at_ms
             FROM preview_sessions WHERE thread_id = ?1 ORDER BY updated_at_ms DESC",
        )?;
        let rows = stmt
            .query_map([tid], map_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, tab_id, url, title, profile_id, viewport_width, viewport_height, zoom_percent, headless, status, cdp_target_id, updated_at_ms
             FROM preview_sessions ORDER BY updated_at_ms DESC",
        )?;
        let rows = stmt
            .query_map([], map_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

fn status_as_str(status: PreviewStatus) -> &'static str {
    match status {
        PreviewStatus::Idle => "idle",
        PreviewStatus::Loading => "loading",
        PreviewStatus::Ready => "ready",
        PreviewStatus::Error => "error",
        PreviewStatus::Closed => "closed",
    }
}

fn status_from_str(s: &str) -> PreviewStatus {
    match s {
        "loading" => PreviewStatus::Loading,
        "ready" => PreviewStatus::Ready,
        "error" => PreviewStatus::Error,
        "closed" => PreviewStatus::Closed,
        _ => PreviewStatus::Idle,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Sends a single live Chrome DevTools Protocol (CDP) JSON-RPC command over a `yawc` WebSocket
/// endpoint (e.g. `ws://127.0.0.1:9222/devtools/page/<id>`) and awaits its matching response.
pub async fn cdp_send_command(
    ws_url: &str,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, DomainError> {
    use futures_util::{SinkExt, StreamExt};
    use yawc::{Frame, OpCode, WebSocket};

    let parsed: url::Url = ws_url.parse().map_err(|e| DomainError::InvalidRequest {
        reason: "invalid_cdp_url",
        message: format!("invalid CDP WebSocket URL: {e}"),
        detail: None,
    })?;
    let mut ws = WebSocket::connect(parsed)
        .await
        .map_err(|e| DomainError::UpstreamUnavailable {
            code: "cdp_connect_failed",
            reason: "cdp_connect_failed",
            message: format!("CDP connect failed: {e}"),
        })?;
    let req = serde_json::json!({
        "id": 1,
        "method": method,
        "params": params,
    });
    let payload = serde_json::to_string(&req)
        .map_err(|e| DomainError::Internal(format!("encode CDP request: {e}")))?;
    ws.send(Frame::text(payload))
        .await
        .map_err(|e| DomainError::UpstreamUnavailable {
            code: "cdp_send_failed",
            reason: "cdp_send_failed",
            message: format!("CDP send failed: {e}"),
        })?;

    while let Some(frame) = ws.next().await {
        if frame.opcode() == OpCode::Text
            && let Ok(val) = serde_json::from_slice::<serde_json::Value>(frame.payload())
            && val.get("id").and_then(serde_json::Value::as_u64) == Some(1)
        {
            if let Some(err) = val.get("error") {
                return Err(DomainError::UpstreamUnavailable {
                    code: "cdp_command_error",
                    reason: "cdp_command_error",
                    message: err.to_string(),
                });
            }
            return Ok(val.get("result").cloned().unwrap_or(serde_json::Value::Null));
        }
    }
    Err(DomainError::UpstreamUnavailable {
        code: "cdp_closed",
        reason: "cdp_closed",
        message: "CDP socket closed before response".to_owned(),
    })
}
