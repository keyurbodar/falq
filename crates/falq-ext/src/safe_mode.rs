//! Crash quarantine (`CrashGuard`) and UI `SafeModeState`.
//!
//! Safe mode activates only if a plugin actually crashes a required UI slot
//! (`["composer", "thread-list", "navigation"]`) or trips `CrashGuard`
//! (`3` crashes within `10_000ms` per `(ext_id, bundle_hash)`).

use std::collections::BTreeSet;

use papaya::HashMap as ConcurrentMap;

use crate::error::ExtError;

/// UI slots protected by safe-mode recovery.
pub const REQUIRED_UI_SLOTS: [&str; 3] = ["composer", "thread-list", "navigation"];
/// Rolling window (milliseconds) for crash quarantine counting.
pub const CRASH_WINDOW_MS: u64 = 10_000;
/// Number of crashes within `CRASH_WINDOW_MS` that trigger quarantine.
pub const CRASH_THRESHOLD: u32 = 3;

/// Quarantine key scoped to a specific plugin ID and bundle hash.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CrashKey {
    pub ext_id: String,
    pub bundle_hash: String,
}

/// Lock-free crash tracker backed by `papaya::HashMap`.
#[derive(Debug, Default)]
pub struct CrashGuard {
    entries: ConcurrentMap<CrashKey, Vec<u64>>,
}

impl CrashGuard {
    /// Creates an empty `CrashGuard`.
    #[must_use]
    pub fn new() -> Self {
        Self {
            entries: ConcurrentMap::new(),
        }
    }

    /// Records a crash at `now_ms`. Returns `Err(ExtError::Quarantined)` once
    /// the plugin hits `CRASH_THRESHOLD` crashes within `CRASH_WINDOW_MS`.
    pub fn record_crash(
        &self,
        ext_id: &str,
        bundle_hash: &str,
        now_ms: u64,
    ) -> Result<(), ExtError> {
        let key = CrashKey {
            ext_id: ext_id.to_owned(),
            bundle_hash: bundle_hash.to_owned(),
        };
        let cutoff = now_ms.saturating_sub(CRASH_WINDOW_MS);
        let guard = self.entries.pin();
        let mut recent = guard
            .get(&key)
            .map(|timestamps| {
                timestamps
                    .iter()
                    .copied()
                    .filter(|t| *t >= cutoff)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        recent.push(now_ms);
        let count = recent.len() as u32;
        guard.insert(key, recent);

        if count >= CRASH_THRESHOLD {
            return Err(ExtError::Quarantined {
                ext_id: ext_id.to_owned(),
                bundle_hash: bundle_hash.to_owned(),
                crashes: count,
            });
        }
        Ok(())
    }

    /// Returns `true` if `(ext_id, bundle_hash)` is currently quarantined at `now_ms`.
    #[must_use]
    pub fn is_quarantined(&self, ext_id: &str, bundle_hash: &str, now_ms: u64) -> bool {
        let key = CrashKey {
            ext_id: ext_id.to_owned(),
            bundle_hash: bundle_hash.to_owned(),
        };
        let cutoff = now_ms.saturating_sub(CRASH_WINDOW_MS);
        let guard = self.entries.pin();
        guard
            .get(&key)
            .map(|timestamps| timestamps.iter().filter(|t| **t >= cutoff).count() as u32 >= CRASH_THRESHOLD)
            .unwrap_or(false)
    }

    /// Clears crash history for `(ext_id, bundle_hash)`.
    pub fn reset(&self, ext_id: &str, bundle_hash: &str) {
        let key = CrashKey {
            ext_id: ext_id.to_owned(),
            bundle_hash: bundle_hash.to_owned(),
        };
        self.entries.pin().remove(&key);
    }
}

/// Tracks whether the UI microkernel has entered safe mode due to a required-slot crash.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SafeModeState {
    active: bool,
    reason: Option<String>,
    failed_slots: BTreeSet<String>,
}

impl SafeModeState {
    /// Creates an inactive `SafeModeState`.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `true` if `slot` is one of `REQUIRED_UI_SLOTS`.
    #[must_use]
    pub fn is_required_slot(slot: &str) -> bool {
        REQUIRED_UI_SLOTS.contains(&slot)
    }

    /// Records a UI slot crash. Enters safe mode only for required UI slots.
    /// Returns `true` if safe mode is active after this call.
    pub fn record_slot_crash(&mut self, slot: &str, ext_id: &str, error: &str) -> bool {
        if Self::is_required_slot(slot) {
            self.active = true;
            self.failed_slots.insert(slot.to_owned());
            self.reason = Some(format!("plugin '{ext_id}' crashed required slot '{slot}': {error}"));
        }
        self.active
    }

    /// Returns whether safe mode is currently active.
    #[must_use]
    pub const fn is_active(&self) -> bool {
        self.active
    }

    /// Returns the reason safe mode was entered, if active.
    #[must_use]
    pub fn reason(&self) -> Option<&str> {
        self.reason.as_deref()
    }

    /// Returns the set of required UI slots that crashed.
    #[must_use]
    pub fn failed_slots(&self) -> &BTreeSet<String> {
        &self.failed_slots
    }

    /// Clears safe mode after recovery.
    pub fn exit(&mut self) {
        self.active = false;
        self.reason = None;
        self.failed_slots.clear();
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn crash_guard_quarantines_after_three_crashes_in_window() {
        let guard = CrashGuard::new();
        assert!(guard.record_crash("p1", "h1", 1_000).is_ok());
        assert!(guard.record_crash("p1", "h1", 2_000).is_ok());
        assert!(!guard.is_quarantined("p1", "h1", 2_500));

        let err = guard.record_crash("p1", "h1", 5_000).unwrap_err();
        assert!(matches!(err, ExtError::Quarantined { crashes: 3, .. }));
        assert!(guard.is_quarantined("p1", "h1", 9_000));
        // Outside 10s window, older crashes age out.
        assert!(!guard.is_quarantined("p1", "h1", 16_000));
    }

    #[test]
    fn safe_mode_only_triggers_for_required_slots() {
        let mut sm = SafeModeState::new();
        assert!(!sm.record_slot_crash("custom-tab", "p1", "boom"));
        assert!(!sm.is_active());

        assert!(sm.record_slot_crash("composer", "p1", "boom"));
        assert!(sm.is_active());
        assert!(sm.failed_slots().contains("composer"));
        sm.exit();
        assert!(!sm.is_active());
    }
}
