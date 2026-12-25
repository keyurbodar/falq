import type { Disposer, UseTopic } from "@falq/sdk";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";

// Frames stop in a hidden tab. This keeps what extensions do in the background up to date.
const HIDDEN_FLUSH_MS = 250;

interface FrameScheduler {
  readonly requestFrame: (callback: () => void) => number;
  readonly cancelFrame: (handle: number) => void;
}

const browserFrames: FrameScheduler = {
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

/** Live values by topic. However many arrive in a frame, subscribers hear once, with the last. */
export class TopicStore {
  readonly #frames: FrameScheduler;
  readonly #current = new Map<string, unknown>();
  readonly #incoming = new Map<string, unknown>();
  readonly #listeners = new Map<string, Set<() => void>>();
  #scheduled: { readonly frame: number; readonly timer: ReturnType<typeof setTimeout> } | null =
    null;

  constructor(frames: FrameScheduler = browserFrames) {
    this.#frames = frames;
  }

  get(topic: string): unknown {
    return this.#current.get(topic);
  }

  publish(topic: string, value: unknown): void {
    this.#incoming.set(topic, value);
    this.#scheduled ??= {
      frame: this.#frames.requestFrame(() => this.flush()),
      timer: setTimeout(() => this.flush(), HIDDEN_FLUSH_MS),
    };
  }

  flush(): void {
    if (this.#scheduled) {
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
}

const identity = (value: unknown) => value;

/** `sdk.use`, reading from `store`. */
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
    const read = () => store.get(topic);
    return useSyncExternalStoreWithSelector(
      subscriptionTo(topic),
      read,
      read,
      selector as (value: unknown) => unknown,
      Object.is,
    );
  }
  return useTopic as UseTopic;
}
