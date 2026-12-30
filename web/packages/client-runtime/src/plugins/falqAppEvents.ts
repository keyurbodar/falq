export interface FalqAppEventRecord<Name extends string = string> {
  readonly name: Name;
  readonly payload: unknown;
  readonly receivedAtMs: number;
  readonly seq: number;
}

export function createFalqAppEventStore<const Names extends readonly string[]>(eventNames: Names) {
  type Name = Names[number];
  type RecordT = FalqAppEventRecord<Name>;
  type Listener = (record: RecordT) => void;

  const eventSet: ReadonlySet<string> = new Set(eventNames);
  const latestByEvent = new Map<Name, RecordT>();
  const listenersByEvent = new Map<Name, Set<Listener>>();
  const globalListeners = new Set<Listener>();
  let eventSeq = 0;

  return {
    isHandledFalqAppEventName(name: string): name is Name {
      return eventSet.has(name);
    },
    dispatchFalqAppEvent(name: Name, payload: unknown, receivedAtMs: number = Date.now()): RecordT {
      const record: RecordT = { name, payload, receivedAtMs, seq: ++eventSeq };
      latestByEvent.set(name, record);
      const perEvent = listenersByEvent.get(name);
      if (perEvent) for (const listener of perEvent) listener(record);
      for (const listener of globalListeners) listener(record);
      return record;
    },
    getLatestFalqAppEvent(name: Name): RecordT | null {
      return latestByEvent.get(name) ?? null;
    },
    getFalqAppEventSnapshot(): Readonly<Partial<Record<Name, RecordT>>> {
      const out: Partial<Record<Name, RecordT>> = {};
      for (const [key, val] of latestByEvent.entries()) out[key] = val;
      return out;
    },
    subscribeFalqAppEvent(name: Name, listener: Listener): () => void {
      let set = listenersByEvent.get(name);
      if (!set) {
        set = new Set();
        listenersByEvent.set(name, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    subscribeAllFalqAppEvents(listener: Listener): () => void {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
    resetFalqAppEventsForTest(): void {
      latestByEvent.clear();
      listenersByEvent.clear();
      globalListeners.clear();
      eventSeq = 0;
    },
  };
}
