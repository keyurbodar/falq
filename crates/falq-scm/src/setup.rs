//! Project configuration (`t3.json` / `falq.yaml`), `.falq/resources.json` manifest,
//! setup script runner, 6-stage `WorktreeSetupTracker` publishing to `falq-realtime::Hub`,
//! and `ProjectCloneTracker`.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use falq_realtime::Hub;
use falq_types::StreamTopic;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::types::{
    ProjectCloneSnapshot, ProjectConfigFile, ResourceManifest, WORKTREE_SETUP_STAGE_ORDER,
    WorktreeSetupPhase, WorktreeSetupSnapshot, WorktreeSetupStage, WorktreeSetupStageId,
    WorktreeSetupStageStatus, now_ms,
};
use crate::ScmError;

/// Realtime hub channel name for worktree setup events (`subscribeWorktreeSetup`).
pub const WORKTREE_SETUP_CHANNEL: &str = "worktreeSetup";
/// Realtime hub channel name for project clone events (`subscribeProjectClones`).
pub const PROJECT_CLONES_CHANNEL: &str = "projectClones";
/// Realtime hub channel name for VCS status events (`subscribeVcsStatus`).
pub const VCS_STATUS_CHANNEL: &str = "vcs:status";
/// Realtime hub channel name for VCS branch events (`subscribeVcsBranch`).
pub const VCS_BRANCH_CHANNEL: &str = "vcs:branch";

const MAX_TAIL_LINES: usize = 4;

/// Loads `t3.json` or `falq.yaml` from a workspace root if present.
#[must_use]
pub fn load_project_config(workspace_root: &Path) -> Option<ProjectConfigFile> {
    let falq_yaml = workspace_root.join("falq.yaml");
    if let Ok(raw) = std::fs::read_to_string(&falq_yaml) {
        return Some(parse_falq_yaml(&raw));
    }
    let t3_json = workspace_root.join("t3.json");
    if let Ok(raw) = std::fs::read_to_string(&t3_json) {
        return parse_t3_json(&raw);
    }
    None
}

fn parse_t3_json(raw: &str) -> Option<ProjectConfigFile> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let mut cfg = ProjectConfigFile {
        source_file: "t3.json".to_owned(),
        ..Default::default()
    };
    cfg.setup_script = v
        .get("setupScript")
        .or_else(|| v.get("setup_script"))
        .and_then(|s| s.as_str())
        .map(ToOwned::to_owned);
    cfg.teardown_script = v
        .get("teardownScript")
        .or_else(|| v.get("teardown_script"))
        .and_then(|s| s.as_str())
        .map(ToOwned::to_owned);
    cfg.submodules = v
        .get("submodules")
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    if let Some(arr) = v
        .get("sparseCone")
        .or_else(|| v.get("sparse_cone"))
        .and_then(|a| a.as_array())
    {
        cfg.sparse_cone = arr
            .iter()
            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
            .collect();
    }
    if let Some(arr) = v
        .get("copyFiles")
        .or_else(|| v.get("copy_files"))
        .and_then(|a| a.as_array())
    {
        cfg.copy_files = arr
            .iter()
            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
            .collect();
    }
    if let Some(obj) = v.get("env").and_then(|o| o.as_object()) {
        cfg.env = obj
            .iter()
            .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_owned())))
            .collect();
    }
    Some(cfg)
}

/// Minimal dependency-free parser for `falq.yaml` project configuration keys.
fn parse_falq_yaml(raw: &str) -> ProjectConfigFile {
    let mut cfg = ProjectConfigFile {
        source_file: "falq.yaml".to_owned(),
        ..Default::default()
    };
    let mut active_list: Option<&str> = None;

    for raw_line in raw.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(item) = trimmed.strip_prefix("- ") {
            let val = item.trim().trim_matches(|c| c == '"' || c == '\'');
            match active_list {
                Some("sparse_cone") => cfg.sparse_cone.push(val.to_owned()),
                Some("copy_files") => cfg.copy_files.push(val.to_owned()),
                _ => {}
            }
            continue;
        }
        active_list = None;
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim();
            let val = v.trim().trim_matches(|c| c == '"' || c == '\'');
            match key {
                "setup_script" | "setupScript" => {
                    if !val.is_empty() {
                        cfg.setup_script = Some(val.to_owned());
                    }
                }
                "teardown_script" | "teardownScript" => {
                    if !val.is_empty() {
                        cfg.teardown_script = Some(val.to_owned());
                    }
                }
                "submodules" => cfg.submodules = val.eq_ignore_ascii_case("true"),
                "sparse_cone" | "sparseCone" => active_list = Some("sparse_cone"),
                "copy_files" | "copyFiles" => active_list = Some("copy_files"),
                _ => {}
            }
        }
    }
    cfg
}

/// Writes `.falq/resources.json` inside `worktree_path`.
pub fn write_resource_manifest(
    worktree_path: &Path,
    manifest: &ResourceManifest,
) -> Result<(), ScmError> {
    let dir = worktree_path.join(".falq");
    std::fs::create_dir_all(&dir)
        .map_err(|e| ScmError::Io(format!("create .falq dir: {e}")))?;
    let json = serde_json::to_string_pretty(manifest)
        .map_err(|e| ScmError::Invalid(format!("serialize resources.json: {e}")))?;
    std::fs::write(dir.join("resources.json"), json)
        .map_err(|e| ScmError::Io(format!("write resources.json: {e}")))?;
    Ok(())
}

/// Reads `.falq/resources.json` from `worktree_path` if present.
#[must_use]
pub fn read_resource_manifest(worktree_path: &Path) -> Option<ResourceManifest> {
    let raw = std::fs::read_to_string(worktree_path.join(".falq/resources.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Tracks 6-stage worktree setup progress and broadcasts updates to `falq-realtime::Hub`.
pub struct WorktreeSetupTracker {
    hub: Arc<Hub>,
    state: Mutex<HashMap<String, WorktreeSetupSnapshot>>,
}

impl std::fmt::Debug for WorktreeSetupTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorktreeSetupTracker").finish()
    }
}

impl WorktreeSetupTracker {
    /// Creates a new tracker wired to `hub`.
    #[must_use]
    pub fn new(hub: Arc<Hub>) -> Self {
        Self {
            hub,
            state: Mutex::new(HashMap::new()),
        }
    }

    /// Starts a new 6-stage setup lifecycle for `thread_id` and publishes the initial snapshot.
    pub fn begin(
        &self,
        thread_id: &str,
        branch: Option<String>,
        base_ref: Option<String>,
    ) -> WorktreeSetupSnapshot {
        let stages = WORKTREE_SETUP_STAGE_ORDER
            .iter()
            .copied()
            .map(WorktreeSetupStage::pending)
            .collect();
        let snap = WorktreeSetupSnapshot {
            thread_id: thread_id.to_owned(),
            sequence: 1,
            phase: WorktreeSetupPhase::Running,
            branch,
            base_ref,
            worktree_path: None,
            cancellable: true,
            error: None,
            stages,
            updated_at_ms: now_ms(),
        };
        if let Ok(mut guard) = self.state.lock() {
            guard.insert(thread_id.to_owned(), snap.clone());
        }
        self.publish(&snap);
        snap
    }

    /// Updates a single stage's status/detail and broadcasts the updated snapshot.
    pub fn update_stage(
        &self,
        thread_id: &str,
        stage_id: WorktreeSetupStageId,
        status: WorktreeSetupStageStatus,
        detail: Option<String>,
        percent: Option<u8>,
    ) -> Option<WorktreeSetupSnapshot> {
        let snap = {
            let mut guard = self.state.lock().ok()?;
            let s = guard.get_mut(thread_id)?;
            let now = now_ms();
            if let Some(st) = s.stages.iter_mut().find(|st| st.id == stage_id) {
                if status == WorktreeSetupStageStatus::Running && st.started_at_ms.is_none() {
                    st.started_at_ms = Some(now);
                }
                if matches!(
                    status,
                    WorktreeSetupStageStatus::Done
                        | WorktreeSetupStageStatus::Skipped
                        | WorktreeSetupStageStatus::Failed
                        | WorktreeSetupStageStatus::Cancelled
                ) {
                    st.ended_at_ms = Some(now);
                }
                st.status = status;
                if let Some(d) = detail {
                    st.detail = Some(d);
                }
                if let Some(p) = percent {
                    st.percent = Some(p.min(100));
                }
            }
            s.sequence += 1;
            s.updated_at_ms = now;
            s.clone()
        };
        self.publish(&snap);
        Some(snap)
    }

    /// Appends a bounded output tail line to a stage (`MAX_TAIL_LINES = 4`).
    pub fn append_tail(&self, thread_id: &str, stage_id: WorktreeSetupStageId, line: String) {
        let maybe_snap = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            let Some(s) = guard.get_mut(thread_id) else {
                return;
            };
            if let Some(st) = s.stages.iter_mut().find(|st| st.id == stage_id) {
                if st.tail_lines.len() >= MAX_TAIL_LINES {
                    st.tail_lines.remove(0);
                }
                st.tail_lines.push(line);
            }
            s.sequence += 1;
            s.updated_at_ms = now_ms();
            Some(s.clone())
        };
        if let Some(snap) = maybe_snap {
            self.publish(&snap);
        }
    }

    /// Marks the setup workflow finished (`done`, `failed`, or `cancelled`).
    pub fn finish(
        &self,
        thread_id: &str,
        phase: WorktreeSetupPhase,
        worktree_path: Option<String>,
        error: Option<String>,
    ) -> Option<WorktreeSetupSnapshot> {
        let snap = {
            let mut guard = self.state.lock().ok()?;
            let s = guard.get_mut(thread_id)?;
            s.phase = phase;
            s.cancellable = false;
            if let Some(wp) = worktree_path {
                s.worktree_path = Some(wp);
            }
            s.error = error;
            s.sequence += 1;
            s.updated_at_ms = now_ms();
            s.clone()
        };
        self.publish(&snap);
        Some(snap)
    }

    /// Cancels an active setup workflow (`worktreeSetup.cancel`).
    pub fn cancel(&self, thread_id: &str) -> bool {
        let can_cancel = self
            .state
            .lock()
            .ok()
            .and_then(|g| g.get(thread_id).map(|s| s.cancellable))
            .unwrap_or(false);
        if !can_cancel {
            return false;
        }
        self.finish(
            thread_id,
            WorktreeSetupPhase::Cancelled,
            None,
            Some("cancelled by user".to_owned()),
        );
        true
    }

    /// Returns the latest snapshot for `thread_id`.
    #[must_use]
    pub fn get(&self, thread_id: &str) -> Option<WorktreeSetupSnapshot> {
        self.state.lock().ok()?.get(thread_id).cloned()
    }

    fn publish(&self, snap: &WorktreeSetupSnapshot) {
        let _ = self.hub.publish_topic(
            &StreamTopic::WorktreeSetup {
                thread_id: snap.thread_id.clone(),
            },
            "worktree_setup_snapshot",
            snap,
        );
    }
}

/// Runs a project's setup script in `worktree_path` while streaming tail lines to [`WorktreeSetupTracker`].
pub async fn run_setup_script(
    tracker: &WorktreeSetupTracker,
    thread_id: &str,
    worktree_path: &Path,
    script: &str,
    env: &[(String, String)],
) -> Result<(), ScmError> {
    tracker.update_stage(
        thread_id,
        WorktreeSetupStageId::SetupScript,
        WorktreeSetupStageStatus::Running,
        Some(script.to_owned()),
        Some(0),
    );

    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(script)
        .current_dir(worktree_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| ScmError::SetupFailed(format!("failed to spawn setup script: {e}")))?;

    if let Some(stdout) = child.stdout.take() {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            tracker.append_tail(thread_id, WorktreeSetupStageId::SetupScript, line);
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| ScmError::SetupFailed(format!("setup script wait failed: {e}")))?;
    if !status.success() {
        let msg = format!("setup script exited with {:?}", status.code());
        tracker.update_stage(
            thread_id,
            WorktreeSetupStageId::SetupScript,
            WorktreeSetupStageStatus::Failed,
            Some(msg.clone()),
            None,
        );
        return Err(ScmError::SetupFailed(msg));
    }

    tracker.update_stage(
        thread_id,
        WorktreeSetupStageId::SetupScript,
        WorktreeSetupStageStatus::Done,
        Some("completed".to_owned()),
        Some(100),
    );
    Ok(())
}

/// Tracks project clone jobs (`projectClone.*` / `subscribeProjectClones`).
pub struct ProjectCloneTracker {
    hub: Arc<Hub>,
    jobs: Mutex<HashMap<String, ProjectCloneSnapshot>>,
}

impl std::fmt::Debug for ProjectCloneTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectCloneTracker").finish()
    }
}

impl ProjectCloneTracker {
    /// Creates a new clone tracker wired to `hub`.
    #[must_use]
    pub fn new(hub: Arc<Hub>) -> Self {
        Self {
            hub,
            jobs: Mutex::new(HashMap::new()),
        }
    }

    /// Records and broadcasts a clone job state transition.
    pub fn upsert(&self, snap: ProjectCloneSnapshot) {
        if let Ok(mut guard) = self.jobs.lock() {
            guard.insert(snap.job_id.clone(), snap.clone());
        }
        let _ = self
            .hub
            .publish_topic(&StreamTopic::ProjectClones, "project_clone_snapshot", &snap);
    }

    /// Cancels a clone job by ID.
    pub fn cancel(&self, job_id: &str) -> Option<ProjectCloneSnapshot> {
        let snap = {
            let mut guard = self.jobs.lock().ok()?;
            let job = guard.get_mut(job_id)?;
            job.status = "cancelled".to_owned();
            job.updated_at_ms = now_ms();
            job.clone()
        };
        let _ = self
            .hub
            .publish_topic(&StreamTopic::ProjectClones, "project_clone_snapshot", &snap);
        Some(snap)
    }

    /// Lists all tracked clone jobs.
    #[must_use]
    pub fn list(&self) -> Vec<ProjectCloneSnapshot> {
        self.jobs
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn six_stage_tracker_publishes_to_realtime_hub_and_loads_config() {
        let hub = Hub::new();
        let sub = hub.subscribe_topic(
            &StreamTopic::WorktreeSetup {
                thread_id: "thr-1".to_owned(),
            },
            None,
            None,
        );
        let tracker = WorktreeSetupTracker::new(Arc::clone(&hub));

        let snap = tracker.begin("thr-1", Some("agent/feat/1".into()), Some("main".into()));
        assert_eq!(snap.stages.len(), 6);
        assert_eq!(snap.stages[0].id, WorktreeSetupStageId::Prepare);
        assert_eq!(snap.stages[5].id, WorktreeSetupStageId::Agent);

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("falq.yaml"),
            "setup_script: echo hello-falq\nsubmodules: true\nsparse_cone:\n  - crates\n",
        )
        .unwrap();
        let cfg = load_project_config(dir.path()).unwrap();
        assert_eq!(cfg.source_file, "falq.yaml");
        assert!(cfg.submodules);
        assert_eq!(cfg.sparse_cone, vec!["crates"]);

        run_setup_script(
            &tracker,
            "thr-1",
            dir.path(),
            cfg.setup_script.as_deref().unwrap(),
            &[],
        )
        .await
        .unwrap();

        let done = tracker
            .finish("thr-1", WorktreeSetupPhase::Done, Some("/wt/1".into()), None)
            .unwrap();
        assert_eq!(done.phase, WorktreeSetupPhase::Done);
        assert!(!done.cancellable);

        // Verify Hub received streamed updates.
        let mut rx = sub.rx;
        let first = rx.try_recv().unwrap();
        assert_eq!(first.event, "worktree_setup_snapshot");

        // Manifest round-trip.
        let manifest = ResourceManifest {
            version: 1,
            project_id: Some("proj-1".into()),
            worktree_path: Some(dir.path().to_string_lossy().into_owned()),
            branch: Some("agent/feat/1".into()),
            base_ref: Some("main".into()),
            sparse_cone: vec!["crates".into()],
            created_at_ms: now_ms(),
        };
        write_resource_manifest(dir.path(), &manifest).unwrap();
        assert_eq!(read_resource_manifest(dir.path()).unwrap(), manifest);
    }
}
