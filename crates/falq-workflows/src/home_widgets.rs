//! Declarative 6-Element Home Widgets (`homeWidgets.*` — 3 RPCs + subscribe).
//!
//! Parity with T3 Code `apps/server/src/homeWidgets.ts`:
//! - Strict fixed vocabulary of 6 declarative UI primitives (`metric`, `list`, `status`,
//!   `progress`, `markdown`, `action`) — zero arbitrary code execution.
//! - Layout grid validation (`row`, `col`, `width`, `height`, max 50 widgets, max 12 elements).
//! - Monotonic `updated_at_ms` versioning so every mutation advances the widget version.
//! - Live updates published to `falq_realtime::Hub` on channel `"homeWidgets"`.

use std::collections::HashSet;
use std::sync::Arc;

use falq_realtime::{Hub, Subscription};
use falq_store::Store;
use falq_types::WidgetId;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::{WorkflowError, now_ms};

/// Realtime Hub channel for live Home Widget list updates.
pub const HOME_WIDGETS_CHANNEL: &str = "homeWidgets";
/// Hard cap matching T3 `homeWidgets.ts` (`MAX_HOME_WIDGETS = 50`).
pub const MAX_HOME_WIDGETS: usize = 50;
/// Maximum declarative elements per widget (`HomeWidgetContent.elements` cap).
pub const MAX_WIDGET_ELEMENTS: usize = 12;
/// Maximum items inside a `list` widget element.
pub const MAX_LIST_ITEMS: usize = 8;
/// Default grid column count for widget layout validation.
pub const GRID_COLUMNS: u8 = 12;
/// Maximum grid row span for a single element.
pub const MAX_GRID_HEIGHT: u8 = 12;

/// Semantic tone shared across declarative widget primitives.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WidgetTone {
    #[default]
    Primary,
    Secondary,
    Accent,
    Success,
    Warning,
    Danger,
}

/// Grid placement metadata for a declarative widget element.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WidgetLayoutCell {
    pub row: u8,
    pub col: u8,
    pub width: u8,
    pub height: u8,
}

/// Single item inside a `list` widget element.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WidgetListItem {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
}

/// Action triggered by an `action` widget element.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WidgetActionKind {
    Url { url: String },
    Prompt { text: String },
    RunTask { scheduled_task_id: String },
}

/// The 6 canonical declarative Home Widget UI primitives.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HomeWidgetElement {
    /// Large numeric/short KPI display.
    Metric {
        id: String,
        label: String,
        value: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delta: Option<String>,
        #[serde(default)]
        tone: WidgetTone,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<WidgetLayoutCell>,
    },
    /// Checklist or bulleted list (optionally toggleable).
    List {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        items: Vec<WidgetListItem>,
        #[serde(default)]
        toggleable: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<WidgetLayoutCell>,
    },
    /// Compact health / state indicator badge.
    Status {
        id: String,
        label: String,
        state: String,
        #[serde(default)]
        tone: WidgetTone,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<WidgetLayoutCell>,
    },
    /// Normalized `[0.0, 1.0]` progress bar / gauge.
    Progress {
        id: String,
        label: String,
        value: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value_text: Option<String>,
        #[serde(default)]
        tone: WidgetTone,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<WidgetLayoutCell>,
    },
    /// Safe sanitized markdown text block.
    Markdown {
        id: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<WidgetLayoutCell>,
    },
    /// Interactive button triggering a URL, thread prompt, or scheduled task.
    Action {
        id: String,
        label: String,
        action: WidgetActionKind,
        #[serde(default)]
        tone: WidgetTone,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<WidgetLayoutCell>,
    },
}

impl HomeWidgetElement {
    #[must_use]
    pub fn element_id(&self) -> &str {
        match self {
            Self::Metric { id, .. }
            | Self::List { id, .. }
            | Self::Status { id, .. }
            | Self::Progress { id, .. }
            | Self::Markdown { id, .. }
            | Self::Action { id, .. } => id.as_str(),
        }
    }

    #[must_use]
    pub const fn layout(&self) -> Option<WidgetLayoutCell> {
        match self {
            Self::Metric { layout, .. }
            | Self::List { layout, .. }
            | Self::Status { layout, .. }
            | Self::Progress { layout, .. }
            | Self::Markdown { layout, .. }
            | Self::Action { layout, .. } => *layout,
        }
    }
}

/// Persisted Home Widget DTO (`homeWidgets.list` / `homeWidgets.save`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HomeWidget {
    pub id: WidgetId,
    pub title: String,
    pub elements: Vec<HomeWidgetElement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Input payload for `homeWidgets.save` (upsert).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveHomeWidgetInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<WidgetId>,
    pub title: String,
    pub elements: Vec<HomeWidgetElement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

/// Result of `homeWidgets.list`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HomeWidgetListResult {
    pub widgets: Vec<HomeWidget>,
}

/// Result of `homeWidgets.delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HomeWidgetDeleteResult {
    pub id: WidgetId,
}

/// Validates widget title, elements, bounds, URL schemes, and non-overlapping grid cells.
pub fn validate_widget(title: &str, elements: &[HomeWidgetElement]) -> Result<(), WorkflowError> {
    let trimmed = title.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 60 {
        return Err(WorkflowError::Validation(
            "widget title must be 1..=60 characters".to_owned(),
        ));
    }
    if elements.is_empty() || elements.len() > MAX_WIDGET_ELEMENTS {
        return Err(WorkflowError::Validation(format!(
            "widget must contain 1..={MAX_WIDGET_ELEMENTS} elements"
        )));
    }

    let mut ids = HashSet::with_capacity(elements.len());
    let mut placed: Vec<WidgetLayoutCell> = Vec::new();

    for (idx, elem) in elements.iter().enumerate() {
        let eid = elem.element_id().trim();
        if eid.is_empty() {
            return Err(WorkflowError::Validation(format!(
                "elements[{idx}].id must not be empty"
            )));
        }
        if !ids.insert(eid) {
            return Err(WorkflowError::Validation(format!(
                "duplicate widget element id {eid:?}"
            )));
        }

        if let Some(cell) = elem.layout() {
            if cell.width == 0 || cell.height == 0 {
                return Err(WorkflowError::Validation(format!(
                    "elements[{idx}].layout width and height must be >= 1"
                )));
            }
            if cell.col.saturating_add(cell.width) > GRID_COLUMNS {
                return Err(WorkflowError::Validation(format!(
                    "elements[{idx}].layout exceeds {GRID_COLUMNS}-column grid width"
                )));
            }
            if cell.row.saturating_add(cell.height) > MAX_GRID_HEIGHT {
                return Err(WorkflowError::Validation(format!(
                    "elements[{idx}].layout exceeds {MAX_GRID_HEIGHT}-row grid height"
                )));
            }
            for other in &placed {
                if cells_overlap(cell, *other) {
                    return Err(WorkflowError::Validation(format!(
                        "elements[{idx}].layout overlaps another element in the grid"
                    )));
                }
            }
            placed.push(cell);
        }

        match elem {
            HomeWidgetElement::Metric { label, value, .. } => {
                check_text("metric.label", label, 200)?;
                check_text("metric.value", value, 200)?;
            }
            HomeWidgetElement::List { items, .. } => {
                if items.len() > MAX_LIST_ITEMS {
                    return Err(WorkflowError::Validation(format!(
                        "list element supports at most {MAX_LIST_ITEMS} items"
                    )));
                }
                for item in items {
                    check_text("list.item.text", &item.text, 200)?;
                }
            }
            HomeWidgetElement::Status { label, state, .. } => {
                check_text("status.label", label, 200)?;
                check_text("status.state", state, 60)?;
            }
            HomeWidgetElement::Progress { label, value, .. } => {
                check_text("progress.label", label, 200)?;
                if !value.is_finite() || !(0.0..=1.0).contains(value) {
                    return Err(WorkflowError::Validation(
                        "progress.value must be a finite number between 0.0 and 1.0".to_owned(),
                    ));
                }
            }
            HomeWidgetElement::Markdown { content, .. } => {
                check_text("markdown.content", content, 4000)?;
            }
            HomeWidgetElement::Action { label, action, .. } => {
                check_text("action.label", label, 40)?;
                match action {
                    WidgetActionKind::Url { url } => {
                        if !url.starts_with("https://") || url.len() > 2000 {
                            return Err(WorkflowError::Validation(
                                "action url must start with https:// and be <= 2000 chars"
                                    .to_owned(),
                            ));
                        }
                    }
                    WidgetActionKind::Prompt { text } => check_text("action.prompt.text", text, 200)?,
                    WidgetActionKind::RunTask { scheduled_task_id } => {
                        check_text("action.runTask.scheduledTaskId", scheduled_task_id, 128)?;
                    }
                }
            }
        }
    }

    Ok(())
}

fn has_prompt_action(elements: &[HomeWidgetElement]) -> bool {
    elements.iter().any(|e| match e {
        HomeWidgetElement::Action {
            action: WidgetActionKind::Prompt { .. },
            ..
        } => true,
        HomeWidgetElement::Metric { .. }
        | HomeWidgetElement::List { .. }
        | HomeWidgetElement::Status { .. }
        | HomeWidgetElement::Progress { .. }
        | HomeWidgetElement::Markdown { .. }
        | HomeWidgetElement::Action {
            action: WidgetActionKind::Url { .. } | WidgetActionKind::RunTask { .. },
            ..
        } => false,
    })
}

const fn cells_overlap(a: WidgetLayoutCell, b: WidgetLayoutCell) -> bool {
    let a_right = a.col.saturating_add(a.width);
    let b_right = b.col.saturating_add(b.width);
    let a_bottom = a.row.saturating_add(a.height);
    let b_bottom = b.row.saturating_add(b.height);
    a.col < b_right && a_right > b.col && a.row < b_bottom && a_bottom > b.row
}

fn check_text(field: &str, value: &str, max_chars: usize) -> Result<(), WorkflowError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max_chars {
        return Err(WorkflowError::Validation(format!(
            "{field} must be 1..={max_chars} characters"
        )));
    }
    Ok(())
}

/// Home Widgets service matching T3 `HomeWidgetService`.
#[derive(Clone, Debug)]
pub struct HomeWidgetService {
    store: Arc<Store>,
    hub: Arc<Hub>,
}

impl HomeWidgetService {
    /// Creates a new [`HomeWidgetService`].
    #[must_use]
    pub fn new(store: Arc<Store>, hub: Arc<Hub>) -> Self {
        Self { store, hub }
    }

    /// `homeWidgets.list`
    pub async fn list(&self) -> Result<HomeWidgetListResult, WorkflowError> {
        let widgets = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT widget_id, title, elements_json, thread_id, created_at_ms, updated_at_ms
                     FROM home_widgets ORDER BY updated_at_ms DESC",
                )?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, Option<String>>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, i64>(5)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                let mut out = Vec::with_capacity(rows.len());
                for (id, title, elem_json, thread_id, created_at_ms, updated_at_ms) in rows {
                    let elements: Vec<HomeWidgetElement> = serde_json::from_str(&elem_json)
                        .map_err(|e| falq_store::StoreError::Invalid(format!("widget json: {e}")))?;
                    out.push(HomeWidget {
                        id: WidgetId::from(id),
                        title,
                        elements,
                        thread_id,
                        created_at_ms,
                        updated_at_ms,
                    });
                }
                Ok(out)
            })
            .await?;
        Ok(HomeWidgetListResult { widgets })
    }

    /// `homeWidgets.save` (upsert — creates when `id` is `None`, updates otherwise).
    pub async fn save(&self, input: SaveHomeWidgetInput) -> Result<HomeWidget, WorkflowError> {
        validate_widget(&input.title, &input.elements)?;
        let elements_json = serde_json::to_string(&input.elements)?;
        let needs_thread = has_prompt_action(&input.elements);
        let now = now_ms();
        let title = input.title.trim().to_owned();
        let thread_id = input.thread_id.clone();
        let provided_id = input.id.clone();

        let saved = self
            .store
            .write(move |conn| {
                if let Some(ref wid) = provided_id {
                    let id_str = wid.as_str().to_owned();
                    let existing: Option<(Option<String>, i64, i64)> = conn
                        .query_row(
                            "SELECT thread_id, created_at_ms, updated_at_ms FROM home_widgets WHERE widget_id = ?1",
                            [&id_str],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()?;
                    let Some((prev_thread, created_at, prev_updated)) = existing else {
                        return Err(falq_store::StoreError::NotFound(format!("widget {id_str}")));
                    };
                    let effective_thread = thread_id.or(prev_thread);
                    if needs_thread && effective_thread.is_none() {
                        return Err(falq_store::StoreError::Invalid(
                            "prompt action requires a thread_id".to_owned(),
                        ));
                    }
                    let next_updated = if now > prev_updated {
                        now
                    } else {
                        prev_updated.saturating_add(1)
                    };
                    conn.execute(
                        "UPDATE home_widgets SET title = ?1, elements_json = ?2, thread_id = ?3, updated_at_ms = ?4
                         WHERE widget_id = ?5",
                        params![title, elements_json, effective_thread, next_updated, id_str],
                    )?;
                    Ok((wid.clone(), title, effective_thread, created_at, next_updated))
                } else {
                    if needs_thread && thread_id.is_none() {
                        return Err(falq_store::StoreError::Invalid(
                            "prompt action requires a thread_id".to_owned(),
                        ));
                    }
                    let count: i64 =
                        conn.query_row("SELECT COUNT(*) FROM home_widgets", [], |r| r.get(0))?;
                    if count as usize >= MAX_HOME_WIDGETS {
                        return Err(falq_store::StoreError::Invalid(format!(
                            "maximum of {MAX_HOME_WIDGETS} home widgets reached"
                        )));
                    }
                    let new_id = WidgetId::generate();
                    conn.execute(
                        "INSERT INTO home_widgets (widget_id, title, elements_json, thread_id, created_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![new_id.as_str(), title, elements_json, thread_id, now, now],
                    )?;
                    Ok((new_id, title, thread_id, now, now))
                }
            })
            .await?;

        let widget = HomeWidget {
            id: saved.0,
            title: saved.1,
            elements: input.elements,
            thread_id: saved.2,
            created_at_ms: saved.3,
            updated_at_ms: saved.4,
        };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::HomeWidgets, "upserted", &widget);
        Ok(widget)
    }

    /// `homeWidgets.delete`
    pub async fn delete(&self, id: &WidgetId) -> Result<HomeWidgetDeleteResult, WorkflowError> {
        let id_str = id.as_str().to_owned();
        let removed = self
            .store
            .write(move |conn| {
                let n = conn.execute("DELETE FROM home_widgets WHERE widget_id = ?1", [&id_str])?;
                Ok(n > 0)
            })
            .await?;
        if !removed {
            return Err(WorkflowError::NotFound(format!("widget {id}")));
        }
        let res = HomeWidgetDeleteResult { id: id.clone() };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::HomeWidgets, "deleted", &res);
        Ok(res)
    }

    /// `homeWidgets.subscribe`
    #[must_use]
    pub fn subscribe(&self, cursor_epoch: Option<&str>, cursor_offset: Option<u64>) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::HomeWidgets,
            cursor_epoch,
            cursor_offset,
        )
    }
}
