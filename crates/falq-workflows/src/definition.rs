//! Declarative workflow definition parser, validator, and SQLite repository.
//!
//! Supports both `.toml` and `.json` definitions containing:
//! - Sequential steps (`command` / `action` / `subworkflow` / `sleep` / `wait` / `ask`)
//! - `pool` concurrency caps
//! - `retry` policy (`max_attempts`, `min_delay_ms`)
//! - `compensate` LIFO saga hook names
//! - `when` conditional CEL expressions
//! - `replay_policy` (`idempotent` | `at_most_once`)

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use falq_durable::ReplayPolicy;
use falq_store::{Store, StoreError};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

/// Serialization format for a declarative workflow definition.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DefinitionFormat {
    Toml,
    Json,
}

/// Kind of step inside a declarative workflow definition.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StepKind {
    /// Executes an idempotent or at-most-once step action.
    #[default]
    Action,
    /// Zero-RAM durable sleep (`falq_durable::Kernel::sleep`).
    Sleep,
    /// Universal awakeable wait for an external signal (`wait`).
    Wait,
    /// Human-in-the-loop approval/question awakeable (`ask`).
    Ask,
}

/// Retry configuration for a workflow step.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StepRetry {
    #[serde(default = "default_max_attempts")]
    pub max_attempts: u32,
    #[serde(default = "default_min_delay_ms")]
    pub min_delay_ms: u64,
}

const fn default_max_attempts() -> u32 {
    3
}

const fn default_min_delay_ms() -> u64 {
    250
}

impl Default for StepRetry {
    fn default() -> Self {
        Self {
            max_attempts: default_max_attempts(),
            min_delay_ms: default_min_delay_ms(),
        }
    }
}

/// Concurrency pool cap attached to a workflow step.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PoolSpec {
    pub name: String,
    #[serde(default = "default_pool_cap")]
    pub max_concurrency: i64,
}

const fn default_pool_cap() -> i64 {
    1
}

/// Replay semantics mirror for DTO serialization (`idempotent` | `at_most_once`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StepReplayPolicy {
    #[default]
    Idempotent,
    AtMostOnce,
}

impl From<StepReplayPolicy> for ReplayPolicy {
    fn from(value: StepReplayPolicy) -> Self {
        match value {
            StepReplayPolicy::Idempotent => Self::Idempotent,
            StepReplayPolicy::AtMostOnce => Self::AtMostOnce,
        }
    }
}

/// Single declarative step in a workflow definition.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStepDef {
    /// Unique step identifier within the workflow.
    pub name: String,
    #[serde(default)]
    pub kind: StepKind,
    /// Optional human-readable description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Optional handler / command identifier for `StepKind::Action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// Optional JSON payload template passed to the step handler or awakeable request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | undefined")]
    #[schema(value_type = Option<Object>)]
    pub input: Option<serde_json::Value>,
    /// Duration in milliseconds for `StepKind::Sleep`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sleep_ms: Option<u64>,
    /// Optional early-signal key for `StepKind::Wait` / `StepKind::Ask`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal_key: Option<String>,
    /// Optional CEL boolean guard expression (`when`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    /// Optional FIFO concurrency pool cap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool: Option<PoolSpec>,
    /// Optional exponential backoff retry policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<StepRetry>,
    /// Optional LIFO saga compensation handler name registered on the `Kernel`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compensate: Option<String>,
    /// Step replay policy (`idempotent` | `at_most_once`).
    #[serde(default)]
    pub replay_policy: StepReplayPolicy,
    /// Optional upstream step dependencies within the workflow (checked for cycles & existence).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
}

/// Declarative workflow definition parsed from `.toml` or `.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinition {
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub detached: bool,
    pub steps: Vec<WorkflowStepDef>,
}

fn default_version() -> String {
    "1.0.0".to_owned()
}

/// Summary metadata returned by `workflows.listDefinitions`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinitionSummary {
    pub name: String,
    pub version: String,
    pub format: DefinitionFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub step_count: usize,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Full persisted definition record returned by `workflows.getDefinition`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StoredWorkflowDefinition {
    pub name: String,
    pub version: String,
    pub format: DefinitionFormat,
    pub source: String,
    pub definition: WorkflowDefinition,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Validation issue emitted by `validate_definition`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionIssue {
    pub path: String,
    pub message: String,
}

/// Result of `workflows.validateDefinition`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ValidateDefinitionResult {
    pub valid: bool,
    pub issues: Vec<DefinitionIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<WorkflowDefinition>,
}

/// Parses a declarative workflow definition from `.toml` or `.json` text.
pub fn parse_definition(
    source: &str,
    format: DefinitionFormat,
) -> Result<WorkflowDefinition, Vec<DefinitionIssue>> {
    match format {
        DefinitionFormat::Toml => toml::from_str::<WorkflowDefinition>(source).map_err(|e| {
            vec![DefinitionIssue {
                path: "source".to_owned(),
                message: format!("invalid TOML workflow definition: {e}"),
            }]
        }),
        DefinitionFormat::Json => {
            serde_json::from_str::<WorkflowDefinition>(source).map_err(|e| {
                vec![DefinitionIssue {
                    path: "source".to_owned(),
                    message: format!("invalid JSON workflow definition: {e}"),
                }]
            })
        }
    }
}

/// Parses and validates a workflow definition string, returning all discovered issues.
#[must_use]
pub fn validate_definition_source(
    source: &str,
    format: DefinitionFormat,
) -> ValidateDefinitionResult {
    match parse_definition(source, format) {
        Err(issues) => ValidateDefinitionResult {
            valid: false,
            issues,
            definition: None,
        },
        Ok(def) => {
            let issues = validate_definition(&def);
            let valid = issues.is_empty();
            ValidateDefinitionResult {
                valid,
                issues,
                definition: if valid { Some(def) } else { None },
            }
        }
    }
}

/// Validates structural invariants of a [`WorkflowDefinition`].
#[must_use]
pub fn validate_definition(def: &WorkflowDefinition) -> Vec<DefinitionIssue> {
    let mut issues = Vec::new();
    let name = def.name.trim();
    if name.is_empty() {
        issues.push(DefinitionIssue {
            path: "name".to_owned(),
            message: "workflow name must not be empty".to_owned(),
        });
    } else if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        issues.push(DefinitionIssue {
            path: "name".to_owned(),
            message: "workflow name may only contain ASCII letters, digits, '-', '_', and '.'"
                .to_owned(),
        });
    }

    if def.version.trim().is_empty() {
        issues.push(DefinitionIssue {
            path: "version".to_owned(),
            message: "workflow version must not be empty".to_owned(),
        });
    }

    if def.steps.is_empty() {
        issues.push(DefinitionIssue {
            path: "steps".to_owned(),
            message: "workflow must declare at least one step".to_owned(),
        });
        return issues;
    }

    let mut seen = HashSet::with_capacity(def.steps.len());
    let mut step_deps: HashMap<&str, &[String]> = HashMap::with_capacity(def.steps.len());

    for (idx, step) in def.steps.iter().enumerate() {
        let base = format!("steps[{idx}]");
        let s_name = step.name.trim();
        if s_name.is_empty() {
            issues.push(DefinitionIssue {
                path: format!("{base}.name"),
                message: "step name must not be empty".to_owned(),
            });
        } else if !seen.insert(s_name) {
            issues.push(DefinitionIssue {
                path: format!("{base}.name"),
                message: format!("duplicate step name {s_name:?}"),
            });
        } else {
            step_deps.insert(s_name, step.depends_on.as_slice());
        }

        match step.kind {
            StepKind::Sleep => match step.sleep_ms {
                Some(ms) if ms > 0 => {}
                Some(_) | None => issues.push(DefinitionIssue {
                    path: format!("{base}.sleepMs"),
                    message: "sleep step requires sleepMs > 0".to_owned(),
                }),
            },
            StepKind::Action | StepKind::Wait | StepKind::Ask => {}
        }

        if let Some(ref pool) = step.pool {
            if pool.name.trim().is_empty() {
                issues.push(DefinitionIssue {
                    path: format!("{base}.pool.name"),
                    message: "pool name must not be empty".to_owned(),
                });
            }
            if pool.max_concurrency < 1 {
                issues.push(DefinitionIssue {
                    path: format!("{base}.pool.maxConcurrency"),
                    message: "pool maxConcurrency must be >= 1".to_owned(),
                });
            }
        }

        if let Some(ref retry) = step.retry
            && retry.max_attempts < 1
        {
            issues.push(DefinitionIssue {
                path: format!("{base}.retry.maxAttempts"),
                message: "retry maxAttempts must be >= 1".to_owned(),
            });
        }

        if let Some(ref comp) = step.compensate
            && comp.trim().is_empty()
        {
            issues.push(DefinitionIssue {
                path: format!("{base}.compensate"),
                message: "compensate handler name must not be empty".to_owned(),
            });
        }

        if let Some(ref expr) = step.when {
            if expr.trim().is_empty() {
                issues.push(DefinitionIssue {
                    path: format!("{base}.when"),
                    message: "when condition must not be empty".to_owned(),
                });
            } else if let Err(err) = cel::Program::compile(expr) {
                issues.push(DefinitionIssue {
                    path: format!("{base}.when"),
                    message: format!("invalid CEL expression: {err}"),
                });
            }
        }
    }

    // Verify all depends_on targets exist and graph is acyclic.
    for (idx, step) in def.steps.iter().enumerate() {
        for dep in &step.depends_on {
            if dep == &step.name {
                issues.push(DefinitionIssue {
                    path: format!("steps[{idx}].dependsOn"),
                    message: format!("step {dep:?} cannot depend on itself"),
                });
            } else if !seen.contains(dep.as_str()) {
                issues.push(DefinitionIssue {
                    path: format!("steps[{idx}].dependsOn"),
                    message: format!("unknown dependency step {dep:?}"),
                });
            }
        }
    }

    if has_cycle(&step_deps) {
        issues.push(DefinitionIssue {
            path: "steps".to_owned(),
            message: "workflow step dependency graph contains a cycle".to_owned(),
        });
    }

    issues
}

fn has_cycle(deps: &HashMap<&str, &[String]>) -> bool {
    let mut state: HashMap<&str, u8> = HashMap::with_capacity(deps.len()); // 0=unvisited, 1=visiting, 2=done
    for &node in deps.keys() {
        if dfs_cycle(node, deps, &mut state) {
            return true;
        }
    }
    false
}

fn dfs_cycle<'a>(
    node: &'a str,
    deps: &HashMap<&'a str, &'a [String]>,
    state: &mut HashMap<&'a str, u8>,
) -> bool {
    match state.get(node).copied().unwrap_or(0) {
        1 => return true,
        2 => return false,
        _ => {}
    }
    state.insert(node, 1);
    if let Some(&edges) = deps.get(node) {
        for next in edges {
            if deps.contains_key(next.as_str()) && dfs_cycle(next.as_str(), deps, state) {
                return true;
            }
        }
    }
    state.insert(node, 2);
    false
}

/// Evaluates a CEL `when` expression against a JSON context object.
///
/// Returns `Ok(true)` if the expression evaluates to `true` (or if `expr` is `None`).
pub fn evaluate_when(expr: Option<&str>, ctx: &serde_json::Value) -> Result<bool, String> {
    let Some(raw) = expr else {
        return Ok(true);
    };
    let program = cel::Program::compile(raw).map_err(|e| format!("CEL compile error: {e}"))?;
    let mut cel_ctx = cel::Context::default();
    let payload_val = json_to_cel(ctx);
    let _ = cel_ctx.add_variable("payload", payload_val.clone());
    let _ = cel_ctx.add_variable("input", payload_val);
    if let Some(obj) = ctx.as_object() {
        for (k, v) in obj {
            let _ = cel_ctx.add_variable(k, json_to_cel(v));
        }
    }
    match program.execute(&cel_ctx) {
        Ok(cel::Value::Bool(b)) => Ok(b),
        Ok(other) => Err(format!("when expression must return bool, got {other:?}")),
        Err(e) => Err(format!("CEL eval error: {e}")),
    }
}

/// Converts a `serde_json::Value` recursively into a `cel::Value`.
#[must_use]
pub(crate) fn json_to_cel(v: &serde_json::Value) -> cel::Value {
    match v {
        serde_json::Value::Null => cel::Value::Null,
        serde_json::Value::Bool(b) => cel::Value::Bool(*b),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                cel::Value::Int(i)
            } else if let Some(u) = n.as_u64() {
                cel::Value::UInt(u)
            } else {
                cel::Value::Float(n.as_f64().unwrap_or(0.0))
            }
        }
        serde_json::Value::String(s) => cel::Value::String(Arc::new(s.clone())),
        serde_json::Value::Array(arr) => {
            cel::Value::List(Arc::new(arr.iter().map(json_to_cel).collect()))
        }
        serde_json::Value::Object(map) => {
            let m: HashMap<cel::objects::Key, cel::Value> = map
                .iter()
                .map(|(k, val)| (cel::objects::Key::String(Arc::new(k.clone())), json_to_cel(val)))
                .collect();
            cel::Value::Map(m.into())
        }
    }
}

pub(crate) async fn save_definition_row(
    store: &Store,
    format: DefinitionFormat,
    source: &str,
    def: &WorkflowDefinition,
    now_ms: i64,
) -> Result<StoredWorkflowDefinition, StoreError> {
    let name = def.name.clone();
    let version = def.version.clone();
    let desc = def.description.clone().unwrap_or_default();
    let fmt_str = match format {
        DefinitionFormat::Toml => "toml",
        DefinitionFormat::Json => "json",
    }
    .to_owned();
    let src = source.to_owned();
    let def_json = serde_json::to_string(def)
        .map_err(|e| StoreError::Invalid(format!("encode definition: {e}")))?;
    let step_count = def.steps.len() as i64;

    let created_at = store
        .write(move |conn| {
            let existing: Option<i64> = conn
                .query_row(
                    "SELECT created_at_ms FROM workflow_definitions WHERE name = ?1 LIMIT 1",
                    [&name],
                    |r| r.get(0),
                )
                .optional()?;
            let created = existing.unwrap_or(now_ms);
            conn.execute(
                "INSERT INTO workflow_definitions (name, version, format, description, source, definition_json, step_count, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(name) DO UPDATE SET
                   version = excluded.version,
                   format = excluded.format,
                   description = excluded.description,
                   source = excluded.source,
                   definition_json = excluded.definition_json,
                   step_count = excluded.step_count,
                   updated_at_ms = excluded.updated_at_ms",
                params![name, version, fmt_str, desc, src, def_json, step_count, created, now_ms],
            )?;
            Ok(created)
        })
        .await?;

    Ok(StoredWorkflowDefinition {
        name: def.name.clone(),
        version: def.version.clone(),
        format,
        source: source.to_owned(),
        definition: def.clone(),
        created_at_ms: created_at,
        updated_at_ms: now_ms,
    })
}

pub(crate) async fn get_definition_row(
    store: &Store,
    name: &str,
) -> Result<Option<StoredWorkflowDefinition>, StoreError> {
    let n = name.to_owned();
    store
        .read(move |conn| {
            let row: Option<(String, String, String, String, String, i64, i64)> = conn
                .query_row(
                    "SELECT name, version, format, source, definition_json, created_at_ms, updated_at_ms
                     FROM workflow_definitions WHERE name = ?1 LIMIT 1",
                    [&n],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                        ))
                    },
                )
                .optional()?;
            match row {
                None => Ok(None),
                Some((name, version, fmt_str, source, def_json, created_at_ms, updated_at_ms)) => {
                    let format = if fmt_str == "json" {
                        DefinitionFormat::Json
                    } else {
                        DefinitionFormat::Toml
                    };
                    let definition: WorkflowDefinition = serde_json::from_str(&def_json)
                        .map_err(|e| StoreError::Invalid(format!("decode definition: {e}")))?;
                    Ok(Some(StoredWorkflowDefinition {
                        name,
                        version,
                        format,
                        source,
                        definition,
                        created_at_ms,
                        updated_at_ms,
                    }))
                }
            }
        })
        .await
}

pub(crate) async fn list_definition_rows(
    store: &Store,
) -> Result<Vec<WorkflowDefinitionSummary>, StoreError> {
    store
        .read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT name, version, format, description, step_count, created_at_ms, updated_at_ms
                 FROM workflow_definitions ORDER BY updated_at_ms DESC, name ASC",
            )?;
            let out = stmt
                .query_map([], |r| {
                    let fmt_str: String = r.get(2)?;
                    let desc: String = r.get(3)?;
                    Ok(WorkflowDefinitionSummary {
                        name: r.get(0)?,
                        version: r.get(1)?,
                        format: if fmt_str == "json" {
                            DefinitionFormat::Json
                        } else {
                            DefinitionFormat::Toml
                        },
                        description: if desc.is_empty() { None } else { Some(desc) },
                        step_count: r.get::<_, i64>(4)?.max(0) as usize,
                        created_at_ms: r.get(5)?,
                        updated_at_ms: r.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(out)
        })
        .await
}

pub(crate) async fn delete_definition_row(store: &Store, name: &str) -> Result<bool, StoreError> {
    let n = name.to_owned();
    store
        .write(move |conn| {
            let removed = conn.execute("DELETE FROM workflow_definitions WHERE name = ?1", [&n])?;
            Ok(removed > 0)
        })
        .await
}
