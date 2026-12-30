/**
 * Pi Roam-grade Place Registry & `Things` catalog: lets plugins register typed workspace entities
 * (issues, PRs, deployments, notes, custom cards) into named UI places (`rail`, `header`,
 * `inspector`, `palette`, `transcript`) with reactive subscription and clean plugin-scoped disposal.
 */
import type { ComponentType } from "react";

export type PlaceId =
  | "rail"
  | "rail.foot"
  | "header"
  | "titleBar"
  | "inspector"
  | "palette"
  | "transcript"
  | "statusBar"
  | (string & {});

export interface ThingDescriptor<TData = unknown> {
  readonly id: string;
  readonly kind: string;
  readonly place: PlaceId;
  readonly pluginId?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: string;
  readonly badge?: string;
  readonly priority?: number;
  readonly data?: TData;
  readonly render?: ComponentType<{ readonly thing: ThingDescriptor<TData> }>;
  readonly onOpen?: () => void;
}

type ThingsListener = () => void;

const THINGS_STORE_KEY = Symbol.for("falq.sdk.placeRegistry");

interface PlaceRegistryState {
  readonly items: Map<string, ThingDescriptor>;
  readonly listeners: Set<ThingsListener>;
  snapshot: readonly ThingDescriptor[];
}

function getRegistryState(): PlaceRegistryState {
  const g = globalThis as unknown as Record<symbol, PlaceRegistryState | undefined>;
  let state = g[THINGS_STORE_KEY];
  if (!state) {
    state = {
      items: new Map<string, ThingDescriptor>(),
      listeners: new Set<ThingsListener>(),
      snapshot: Object.freeze([]),
    };
    g[THINGS_STORE_KEY] = state;
  }
  return state;
}

function rebuildSnapshot(state: PlaceRegistryState): void {
  const list = Array.from(state.items.values()).sort((a, b) => {
    const pa = a.priority ?? 0;
    const pb = b.priority ?? 0;
    if (pa !== pb) return pb - pa;
    return a.id.localeCompare(b.id);
  });
  state.snapshot = Object.freeze(list);
  for (const listener of state.listeners) {
    try {
      listener();
    } catch {
      // Never let one subscriber break others.
    }
  }
}

export function registerThing<TData = unknown>(thing: ThingDescriptor<TData>): () => void {
  const state = getRegistryState();
  state.items.set(thing.id, thing as ThingDescriptor);
  rebuildSnapshot(state);
  return () => {
    if (state.items.delete(thing.id)) {
      rebuildSnapshot(state);
    }
  };
}

export function unregisterThing(id: string): boolean {
  const state = getRegistryState();
  if (!state.items.delete(id)) return false;
  rebuildSnapshot(state);
  return true;
}

export function unregisterPluginThings(pluginId: string): number {
  const state = getRegistryState();
  let removed = 0;
  for (const [id, item] of state.items.entries()) {
    if (item.pluginId === pluginId) {
      state.items.delete(id);
      removed += 1;
    }
  }
  if (removed > 0) rebuildSnapshot(state);
  return removed;
}

export function getThing(id: string): ThingDescriptor | undefined {
  return getRegistryState().items.get(id);
}

export function getThings(place?: PlaceId): readonly ThingDescriptor[] {
  const all = getRegistryState().snapshot;
  if (place === undefined) return all;
  return all.filter((item) => item.place === place);
}

export function subscribeThings(listener: ThingsListener): () => void {
  const state = getRegistryState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function clearThings(): void {
  const state = getRegistryState();
  if (state.items.size === 0) return;
  state.items.clear();
  rebuildSnapshot(state);
}

export interface PlaceRegistryApi {
  readonly register: typeof registerThing;
  readonly unregister: typeof unregisterThing;
  readonly unregisterPlugin: typeof unregisterPluginThings;
  readonly get: typeof getThing;
  readonly list: typeof getThings;
  readonly subscribe: typeof subscribeThings;
  readonly clear: typeof clearThings;
}

/** Canonical Pi Roam-compatible PlaceRegistry & Things namespace. */
export const Things: PlaceRegistryApi = Object.freeze({
  register: registerThing,
  unregister: unregisterThing,
  unregisterPlugin: unregisterPluginThings,
  get: getThing,
  list: getThings,
  subscribe: subscribeThings,
  clear: clearThings,
});

export const PlaceRegistry: PlaceRegistryApi = Things;
