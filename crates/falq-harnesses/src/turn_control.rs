//! Generation-scoped turn cancellation control.
//!
//! Uses a monotonically increasing `AtomicU64` generation counter paired with
//! `tokio_util::sync::CancellationToken` and `tokio_util::task::TaskTracker` so a
//! delayed cancel originating from Turn N can never kill Turn N+1.

use std::future::Future;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::task::JoinHandle;
use tokio_util::sync::{CancellationToken, WaitForCancellationFuture};
use tokio_util::task::TaskTracker;

#[derive(Debug)]
struct ActiveTurn {
    generation: u64,
    token: CancellationToken,
    tracker: TaskTracker,
}

impl ActiveTurn {
    fn new(generation: u64) -> Self {
        Self {
            generation,
            token: CancellationToken::new(),
            tracker: TaskTracker::new(),
        }
    }
}

/// Handle scoped to a single turn generation.
#[derive(Clone, Debug)]
pub struct TurnHandle {
    generation: u64,
    token: CancellationToken,
    tracker: TaskTracker,
}

impl TurnHandle {
    /// Monotonic generation identifier for this turn.
    #[must_use]
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Returns the cancellation token scoped exclusively to this turn generation.
    #[must_use]
    pub const fn token(&self) -> &CancellationToken {
        &self.token
    }

    /// Returns `true` if this turn generation has been cancelled.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }

    /// Resolves when this turn generation is cancelled.
    pub fn cancelled(&self) -> WaitForCancellationFuture<'_> {
        self.token.cancelled()
    }

    /// Spawns a background task tracked by this turn generation's [`TaskTracker`].
    pub fn spawn<F>(&self, future: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.tracker.spawn(future)
    }

    /// Closes the tracker and waits until all tasks spawned for this generation have completed.
    pub async fn wait_drained(&self) {
        self.tracker.close();
        self.tracker.wait().await;
    }
}

/// Coordinates generation-scoped cancellation and task draining across consecutive turns.
#[derive(Debug)]
pub struct TurnControl {
    generation: AtomicU64,
    active: Mutex<ActiveTurn>,
}

impl Default for TurnControl {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnControl {
    /// Creates a new [`TurnControl`] starting at generation 0 (no active turn).
    #[must_use]
    pub fn new() -> Self {
        Self {
            generation: AtomicU64::new(0),
            active: Mutex::new(ActiveTurn::new(0)),
        }
    }

    /// Advances the generation counter, cancels and closes any prior generation,
    /// and returns a fresh [`TurnHandle`] for the new turn.
    pub fn begin_turn(&self) -> TurnHandle {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if guard.generation > 0 {
            guard.token.cancel();
            guard.tracker.close();
        }
        let next_gen = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        let next = ActiveTurn::new(next_gen);
        let handle = TurnHandle {
            generation: next.generation,
            token: next.token.clone(),
            tracker: next.tracker.clone(),
        };
        *guard = next;
        handle
    }

    /// Returns the most recently started generation number (`0` before the first turn).
    #[must_use]
    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// Returns `true` if `generation` is the currently active generation and not cancelled.
    #[must_use]
    pub fn is_generation_active(&self, generation: u64) -> bool {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation == generation && !guard.token.is_cancelled()
    }

    /// Cancels the turn only if `generation` is still the active generation.
    ///
    /// Returns `true` if the generation matched and was cancelled; returns `false`
    /// if the cancel was stale (e.g. a delayed stop from Turn N after Turn N+1 started).
    pub fn cancel_generation(&self, generation: u64) -> bool {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if generation == 0
            || self.generation.load(Ordering::Acquire) != generation
            || guard.generation != generation
        {
            return false;
        }
        guard.token.cancel();
        guard.tracker.close();
        true
    }

    /// Cancels whichever generation is currently active and returns its generation number.
    pub fn cancel_current(&self) -> u64 {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if guard.generation > 0 {
            guard.token.cancel();
            guard.tracker.close();
        }
        guard.generation
    }

    /// Cancels `generation` if it is still active and awaits completion of its tracked tasks.
    ///
    /// Returns `false` without waiting if `generation` is stale.
    pub async fn stop_and_drain(&self, generation: u64) -> bool {
        let tracker = {
            let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if generation == 0
                || self.generation.load(Ordering::Acquire) != generation
                || guard.generation != generation
            {
                return false;
            }
            guard.token.cancel();
            guard.tracker.close();
            guard.tracker.clone()
        };
        tracker.wait().await;
        true
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use super::*;

    #[test]
    fn delayed_cancel_from_gen_n_does_not_cancel_gen_n_plus_1() {
        let control = TurnControl::new();

        let turn1 = control.begin_turn();
        assert_eq!(turn1.generation(), 1);
        assert!(control.is_generation_active(1));

        let turn2 = control.begin_turn();
        assert_eq!(turn2.generation(), 2);
        // Starting turn 2 cancelled turn 1.
        assert!(turn1.is_cancelled());
        assert!(!turn2.is_cancelled());
        assert!(control.is_generation_active(2));

        // A delayed cancel arriving for turn 1 must be ignored.
        assert!(!control.cancel_generation(turn1.generation()));
        assert!(!turn2.is_cancelled());
        assert!(control.is_generation_active(2));

        // Cancelling the active generation succeeds.
        assert!(control.cancel_generation(turn2.generation()));
        assert!(turn2.is_cancelled());
        assert!(!control.is_generation_active(2));
    }

    #[tokio::test]
    async fn stop_and_drain_waits_for_tracked_task() {
        let control = TurnControl::new();
        let turn = control.begin_turn();
        let finished = Arc::new(AtomicBool::new(false));
        let finished_bg = Arc::clone(&finished);
        let token = turn.token().clone();

        turn.spawn(async move {
            token.cancelled().await;
            tokio::time::sleep(Duration::from_millis(10)).await;
            finished_bg.store(true, Ordering::Release);
        });

        assert!(control.stop_and_drain(turn.generation()).await);
        assert!(finished.load(Ordering::Acquire));
        assert!(!control.stop_and_drain(turn.generation() + 99).await);
    }
}
