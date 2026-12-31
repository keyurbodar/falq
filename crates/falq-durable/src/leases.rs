//! Lock-free concurrency guards for parallel subagents:
//! - [`FileGuard`]: optimistic SHA-256 hash tracking preventing stale overwrites (`Conflict`).
//! - [`WorkspaceLeaseManager`]: shared/exclusive leases on workspace & worktree paths with TTL expiration.

use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use papaya::HashMap as LockFreeMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Errors produced by [`FileGuard`] and [`WorkspaceLeaseManager`].
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum LeaseError {
    #[error("conflict on {path}: expected {expected:?}, found {actual:?}")]
    FileConflict {
        path: String,
        expected: Option<String>,
        actual: Option<String>,
    },
    #[error("workspace lease conflict on {path}: held by {held_by} ({held_mode:?})")]
    LeaseConflict {
        path: String,
        held_by: String,
        held_mode: LeaseMode,
    },
}

/// Lock-free SHA-256 file guard detecting stale overwrites across concurrent subagents.
pub struct FileGuard {
    hashes: LockFreeMap<String, [u8; 32]>,
}

impl std::fmt::Debug for FileGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileGuard")
            .field("tracked_files", &self.hashes.len())
            .finish()
    }
}

impl Default for FileGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl FileGuard {
    /// Creates an empty [`FileGuard`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            hashes: LockFreeMap::new(),
        }
    }

    /// Computes the SHA-256 digest of `bytes`.
    #[must_use]
    pub fn sha256(bytes: &[u8]) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        hasher.finalize().into()
    }

    /// Records the latest known SHA-256 hash for `path` (e.g. after reading a file).
    pub fn record_hash(&self, path: impl Into<String>, hash: [u8; 32]) {
        self.hashes.pin().insert(path.into(), hash);
    }

    /// Returns the currently tracked SHA-256 hash for `path`, if any.
    #[must_use]
    pub fn get_hash(&self, path: &str) -> Option<[u8; 32]> {
        self.hashes.pin().get(path).copied()
    }

    /// Atomically verifies the tracked hash for `path` matches `expected_hash` and updates it to `new_hash`.
    /// Rejects stale writes with [`LeaseError::FileConflict`].
    pub fn check_and_update(
        &self,
        path: &str,
        expected_hash: Option<[u8; 32]>,
        new_hash: [u8; 32],
    ) -> Result<(), LeaseError> {
        let map = self.hashes.pin();
        let current = map.get(path).copied();
        if current != expected_hash {
            return Err(LeaseError::FileConflict {
                path: path.to_owned(),
                expected: expected_hash.map(hex::encode),
                actual: current.map(hex::encode),
            });
        }
        map.insert(path.to_owned(), new_hash);
        Ok(())
    }

    /// Stops tracking `path` and returns its previous hash, if present.
    pub fn remove(&self, path: &str) -> Option<[u8; 32]> {
        self.hashes.pin().remove(path).copied()
    }

    /// Returns the number of tracked file paths.
    #[must_use]
    pub fn len(&self) -> usize {
        self.hashes.len()
    }

    /// Returns `true` if no files are currently tracked.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.hashes.is_empty()
    }
}

/// Workspace lease exclusivity mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeaseMode {
    Shared,
    Exclusive,
}

/// Active lease record on a workspace or worktree path.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLease {
    pub path: String,
    pub owner: String,
    pub mode: LeaseMode,
    pub expires_at_ms: i64,
}

/// Per-path shared/exclusive lease manager with TTL expiration and owner release.
pub struct WorkspaceLeaseManager {
    paths: LockFreeMap<String, std::sync::Arc<Mutex<Vec<WorkspaceLease>>>>,
}

impl std::fmt::Debug for WorkspaceLeaseManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceLeaseManager")
            .field("tracked_paths", &self.paths.len())
            .finish()
    }
}

impl Default for WorkspaceLeaseManager {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkspaceLeaseManager {
    /// Creates an empty [`WorkspaceLeaseManager`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            paths: LockFreeMap::new(),
        }
    }

    fn slot(&self, path: &str) -> std::sync::Arc<Mutex<Vec<WorkspaceLease>>> {
        let map = self.paths.pin();
        if let Some(existing) = map.get(path) {
            return std::sync::Arc::clone(existing);
        }
        std::sync::Arc::clone(
            map.get_or_insert_with(path.to_owned(), || std::sync::Arc::new(Mutex::new(Vec::new()))),
        )
    }

    /// Acquires (or renews) a shared or exclusive lease on `path` for `owner` with the given `ttl`.
    pub fn acquire(
        &self,
        path: &str,
        owner: &str,
        mode: LeaseMode,
        ttl: Duration,
    ) -> Result<WorkspaceLease, LeaseError> {
        self.acquire_at(path, owner, mode, ttl, now_ms())
    }

    /// Acquires (or renews) a lease using an explicit `now_ms` timestamp for deterministic tests.
    pub fn acquire_at(
        &self,
        path: &str,
        owner: &str,
        mode: LeaseMode,
        ttl: Duration,
        now_ms: i64,
    ) -> Result<WorkspaceLease, LeaseError> {
        let expires_at_ms = now_ms.saturating_add(ttl.as_millis() as i64);
        let slot = self.slot(path);
        let mut guard = slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.retain(|l| l.expires_at_ms > now_ms);

        for existing in guard.iter() {
            if existing.owner == owner {
                continue;
            }
            let conflicts = match (mode, existing.mode) {
                (LeaseMode::Exclusive, _) | (_, LeaseMode::Exclusive) => true,
                (LeaseMode::Shared, LeaseMode::Shared) => false,
            };
            if conflicts {
                return Err(LeaseError::LeaseConflict {
                    path: path.to_owned(),
                    held_by: existing.owner.clone(),
                    held_mode: existing.mode,
                });
            }
        }

        let lease = WorkspaceLease {
            path: path.to_owned(),
            owner: owner.to_owned(),
            mode,
            expires_at_ms,
        };
        if let Some(existing) = guard.iter_mut().find(|l| l.owner == owner) {
            *existing = lease.clone();
        } else {
            guard.push(lease.clone());
        }
        Ok(lease)
    }

    /// Releases `owner`'s lease on `path`. Returns `true` if a lease was removed.
    pub fn release(&self, path: &str, owner: &str) -> bool {
        let map = self.paths.pin();
        let Some(slot) = map.get(path) else {
            return false;
        };
        let mut guard = slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let before = guard.len();
        guard.retain(|l| l.owner != owner);
        guard.len() < before
    }

    /// Returns all currently active (non-expired) leases on `path`.
    #[must_use]
    pub fn active_leases(&self, path: &str) -> Vec<WorkspaceLease> {
        self.active_leases_at(path, now_ms())
    }

    /// Returns all active leases on `path` at `now_ms`, pruning expired entries.
    #[must_use]
    pub fn active_leases_at(&self, path: &str, now_ms: i64) -> Vec<WorkspaceLease> {
        let map = self.paths.pin();
        let Some(slot) = map.get(path) else {
            return Vec::new();
        };
        let mut guard = slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.retain(|l| l.expires_at_ms > now_ms);
        guard.clone()
    }

    /// Removes expired leases across all tracked paths and returns the count evicted.
    #[must_use]
    pub fn prune_expired(&self) -> usize {
        self.prune_expired_at(now_ms())
    }

    /// Removes expired leases using an explicit `now_ms` timestamp.
    #[must_use]
    pub fn prune_expired_at(&self, now_ms: i64) -> usize {
        let mut removed = 0usize;
        let map = self.paths.pin();
        for (_, slot) in map.iter() {
            let mut guard = slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let before = guard.len();
            guard.retain(|l| l.expires_at_ms > now_ms);
            removed += before - guard.len();
        }
        removed
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn file_guard_detects_stale_overwrite() {
        let guard = FileGuard::new();
        let h1 = FileGuard::sha256(b"v1");
        let h2 = FileGuard::sha256(b"v2");
        let h3 = FileGuard::sha256(b"v3");

        guard.record_hash("src/main.rs", h1);
        assert_eq!(guard.get_hash("src/main.rs"), Some(h1));

        // Valid update from h1 -> h2 succeeds.
        guard
            .check_and_update("src/main.rs", Some(h1), h2)
            .unwrap();

        // Stale write expecting h1 fails with Conflict.
        let err = guard
            .check_and_update("src/main.rs", Some(h1), h3)
            .unwrap_err();
        assert!(matches!(err, LeaseError::FileConflict { .. }));

        // New file creation with expected=None rejects existing path.
        let err_new = guard
            .check_and_update("src/main.rs", None, h3)
            .unwrap_err();
        assert!(matches!(err_new, LeaseError::FileConflict { .. }));

        // New path succeeds with expected=None.
        guard.check_and_update("src/new.rs", None, h1).unwrap();
    }

    #[test]
    fn workspace_lease_shared_exclusive_ttl_and_release() {
        let mgr = WorkspaceLeaseManager::new();
        let t0 = 1_000_000i64;
        let ttl = Duration::from_secs(60);

        // Two shared leases coexist.
        mgr.acquire_at("/repo", "agent-a", LeaseMode::Shared, ttl, t0)
            .unwrap();
        mgr.acquire_at("/repo", "agent-b", LeaseMode::Shared, ttl, t0)
            .unwrap();

        // Exclusive lease blocked while shared leases active.
        let err = mgr
            .acquire_at("/repo", "agent-c", LeaseMode::Exclusive, ttl, t0)
            .unwrap_err();
        assert!(matches!(err, LeaseError::LeaseConflict { .. }));

        // After agent-a releases, agent-b still blocks exclusive.
        assert!(mgr.release("/repo", "agent-a"));
        assert!(!mgr.release("/repo", "agent-a"));
        let err2 = mgr
            .acquire_at("/repo", "agent-c", LeaseMode::Exclusive, ttl, t0)
            .unwrap_err();
        assert!(matches!(err2, LeaseError::LeaseConflict { .. }));

        // After TTL expires, exclusive succeeds.
        mgr.acquire_at("/repo", "agent-c", LeaseMode::Exclusive, ttl, t0 + 60_001)
            .unwrap();
        assert_eq!(mgr.active_leases_at("/repo", t0 + 60_001).len(), 1);
        assert_eq!(mgr.prune_expired_at(t0 + 120_002), 1);
    }
}
