import type { Disposer, TopicMap, UseTopic } from "@falq/sdk";
import { useRef, useSyncExternalStore } from "react";

// Frames stop in a hidden tab. This keeps what extensions do in the background up to date.
const HIDDEN_FLUSH_MS = 250;

export interface FrameScheduler {
  readonly requestFrame: (callback: () => void) => number;
  readonly cancelFrame: (handle: number) => void;
}

const defaultBrowserFrames = (): FrameScheduler | null =>
  typeof globalThis.requestAnimationFrame === "function" &&
  typeof globalThis.cancelAnimationFrame === "function"
    ? {
        requestFrame: (callback) => globalThis.requestAnimationFrame(callback),
        cancelFrame: (handle) => globalThis.cancelAnimationFrame(handle),
      }
    : null;

/**
 * Unified live TopicStore for both Web (RAF-coalesced when a FrameScheduler is active)
 * and Mobile / Node (immediate synchronous delivery when `frames: null` or DOM-free).
 */
export class TopicStore {
  readonly #frames: FrameScheduler | null;
  readonly #current = new Map<string, unknown>();
  readonly #incoming = new Map<string, unknown>();
  readonly #listeners = new Map<string, Set<() => void>>();
  #scheduled: { readonly frame: number; readonly timer: ReturnType<typeof setTimeout> } | null =
    null;

  constructor(frames: FrameScheduler | null = defaultBrowserFrames(), initial?: Partial<TopicMap>) {
    this.#frames = frames;
    if (initial) {
      for (const [key, value] of Object.entries(initial)) {
        this.#current.set(key, value);
      }
    }
  }

  get(topic: string): unknown {
    return this.#current.get(topic);
  }

  publish(topic: string, value: unknown): void {
    if (this.#frames === null) {
      if (Object.is(this.#current.get(topic), value)) return;
      this.#current.set(topic, value);
      const listeners = this.#listeners.get(topic);
      if (!listeners) return;
      for (const listener of Array.from(listeners)) listener();
      return;
    }
    this.#incoming.set(topic, value);
    this.#scheduled ??= {
      frame: this.#frames.requestFrame(() => this.flush()),
      timer: setTimeout(() => this.flush(), HIDDEN_FLUSH_MS),
    };
  }

  flush(): void {
    if (this.#scheduled && this.#frames) {
      this.#frames.cancelFrame(this.#scheduled.frame);
      clearTimeout(this.#scheduled.timer);
      this.#scheduled = null;
    }
    const changed: string[] = [];
    for (const [topic, value] of this.#incoming) {
      if (Object.is(this.#current.get(topic), value)) continue;
      this.#current.set(topic, value);
      changed.push(topic);
    }
    this.#incoming.clear();
    for (const topic of changed) {
      for (const listener of Array.from(this.#listeners.get(topic) ?? [])) listener();
    }
  }

  subscribe(topic: string, listener: () => void): Disposer {
    let listeners = this.#listeners.get(topic);
    if (!listeners) this.#listeners.set(topic, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.#listeners.get(topic) === listeners) {
        this.#listeners.delete(topic);
      }
    };
  }

  createUseTopic(): UseTopic {
    return createUseTopic(this);
  }
}

/** Immediate (DOM-free) TopicStore preset for React Native / mobile-nitro & headless tests. */
export class MobileTopicStore extends TopicStore {
  constructor(initial?: Partial<TopicMap>) {
    super(null, initial);
  }
}

const identity = (value: unknown) => value;

/** `sdk.use`, reading from `store` with selector memoization via React `useSyncExternalStore`. */
export function createUseTopic(store: TopicStore): UseTopic {
  const subscriptions = new Map<string, (listener: () => void) => Disposer>();
  const subscriptionTo = (topic: string) => {
    let subscribe = subscriptions.get(topic);
    if (!subscribe) {
      subscribe = (listener) => store.subscribe(topic, listener);
      subscriptions.set(topic, subscribe);
    }
    return subscribe;
  };
  function useTopic(topic: string, selector: (value: never) => unknown = identity): unknown {
    const cacheRef = useRef<{
      initialized: boolean;
      snapshot: unknown;
      selected: unknown;
      selector: (value: unknown) => unknown;
    }>({
      initialized: false,
      snapshot: undefined,
      selected: undefined,
      selector: selector as (value: unknown) => unknown,
    });
    const sel = selector as (value: unknown) => unknown;
    const getSelected = () => {
      const nextSnapshot = store.get(topic);
      const cache = cacheRef.current;
      if (cache.initialized && Object.is(cache.snapshot, nextSnapshot) && cache.selector === sel) {
        return cache.selected;
      }
      const nextSelected = sel(nextSnapshot);
      if (cache.initialized && Object.is(cache.selected, nextSelected)) {
        cache.snapshot = nextSnapshot;
        cache.selector = sel;
        return cache.selected;
      }
      cache.initialized = true;
      cache.snapshot = nextSnapshot;
      cache.selected = nextSelected;
      cache.selector = sel;
      return nextSelected;
    };
    return useSyncExternalStore(subscriptionTo(topic), getSelected, getSelected);
  }
  return useTopic as UseTopic;
}
