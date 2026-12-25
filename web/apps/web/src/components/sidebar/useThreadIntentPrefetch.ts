import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useRef } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadStateAtom } from "~/state/threads";

export const THREAD_PREFETCH_DEBOUNCE_MS = 50;
// A tap leaves the row before its click opens the thread, so the hold outlives the pointer.
const RELEASE_DELAY_MS = 1_000;

interface SharedPrefetchEntry {
  count: number;
  readonly release: () => void;
}

const activePrefetches = new Map<string, SharedPrefetchEntry>();

function mountThreadSnapshot(threadRef: ScopedThreadRef): () => void {
  return appAtomRegistry.mount(
    environmentThreadStateAtom(threadRef.environmentId, threadRef.threadId),
  );
}

export interface ThreadIntentPrefetchController {
  readonly schedule: () => void;
  readonly startNow: () => void;
  readonly cancelOrScheduleRelease: () => void;
  readonly dispose: () => void;
}

/**
 * Debounced (50 ms) prefetch controller that warms a thread's snapshot via `ThreadSnapshotLoader`
 * on hover or focus, cancels cleanly on pointer leave / blur before the debounce expires, and
 * deduplicates in-flight / cached mounts by scoped thread key.
 */
export function createThreadIntentPrefetchController(
  threadRef: ScopedThreadRef,
  options?: {
    readonly delayMs?: number;
    readonly releaseDelayMs?: number;
    readonly mount?: (ref: ScopedThreadRef) => () => void;
    readonly registry?: Map<string, SharedPrefetchEntry>;
  },
): ThreadIntentPrefetchController {
  const delayMs = options?.delayMs ?? THREAD_PREFETCH_DEBOUNCE_MS;
  const releaseDelayMs = options?.releaseDelayMs ?? RELEASE_DELAY_MS;
  const mount = options?.mount ?? mountThreadSnapshot;
  const registry = options?.registry ?? activePrefetches;
  const key = scopedThreadKey(threadRef);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;

  const releaseHold = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!held) return;
    held = false;
    const entry = registry.get(key);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) {
      registry.delete(key);
      entry.release();
    }
  };

  const acquireHold = () => {
    clearTimeout(timer);
    timer = undefined;
    if (held) return;
    held = true;
    const existing = registry.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    registry.set(key, {
      count: 1,
      release: mount(threadRef),
    });
  };

  return {
    schedule: () => {
      clearTimeout(timer);
      if (held) {
        timer = undefined;
        return;
      }
      timer = setTimeout(acquireHold, delayMs);
    },
    startNow: acquireHold,
    cancelOrScheduleRelease: () => {
      clearTimeout(timer);
      timer = undefined;
      if (held) {
        timer = setTimeout(releaseHold, releaseDelayMs);
      }
    },
    dispose: releaseHold,
  };
}

/**
 * Loads a thread's detail once the pointer rests on its row (50 ms), on keyboard focus, or at
 * pointerdown, so clicking a thread renders the timeline in its first frame instead of an empty
 * one. The opened thread holds its own subscription, so the row lets go soon after leaving.
 */
export function useThreadIntentPrefetch(threadRef: ScopedThreadRef) {
  const key = scopedThreadKey(threadRef);
  const controllerRef = useRef<{
    readonly key: string;
    readonly controller: ThreadIntentPrefetchController;
  } | null>(null);

  if (controllerRef.current === null || controllerRef.current.key !== key) {
    controllerRef.current?.controller.dispose();
    controllerRef.current = {
      key,
      controller: createThreadIntentPrefetchController(threadRef),
    };
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases a held thread subscription when the row unmounts
  useEffect(
    () => () => {
      controllerRef.current?.controller.dispose();
      controllerRef.current = null;
    },
    [],
  );

  return {
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      controllerRef.current?.controller.schedule();
    },
    onPointerLeave: () => {
      controllerRef.current?.controller.cancelOrScheduleRelease();
    },
    onPointerDown: () => {
      controllerRef.current?.controller.startNow();
    },
    onFocus: () => {
      controllerRef.current?.controller.schedule();
    },
    onBlur: () => {
      controllerRef.current?.controller.cancelOrScheduleRelease();
    },
  };
}
