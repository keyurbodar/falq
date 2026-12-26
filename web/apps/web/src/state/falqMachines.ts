import { falqStoreOf, makeFalqClient } from "@t3tools/client-runtime/falq";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import { useSyncExternalStore } from "react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { readPrimaryBearerToken } from "../environments/primary/accessKey";
import { readPrimaryEnvironmentTarget } from "../environments/primary/target";

export interface FalqMachineEntry {
  readonly id: string;
  readonly name: string;
  readonly endpoint: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly updated_at: number;
}

const FALQ_MACHINE_ENV_PREFIX = "falq-machine:";
const PINNED_MACHINES_STORAGE_KEY = "falq:pinned-machines";
const FALQ_DEFAULT_MODEL = "default";

/** Maps a T3 ModelSelection to Falq's stored `harness` and `model` fields ("" for default). */
export function falqModelFields(selection: ModelSelection): {
  readonly harness: string;
  readonly model: string;
} {
  return {
    harness: String(selection.instanceId),
    model: selection.model === FALQ_DEFAULT_MODEL ? "" : selection.model,
  };
}

/** Maps T3 interactionMode + runtimeMode to Falq's wire `interaction_mode` and `runtime_mode`. */
export function toFalqModes(
  interactionMode: ProviderInteractionMode,
  runtimeMode: RuntimeMode,
): {
  readonly interaction_mode: "plan" | "approval-required" | "default";
  readonly runtime_mode: RuntimeMode;
} {
  const interaction_mode =
    interactionMode === "plan"
      ? "plan"
      : runtimeMode === "approval-required"
        ? "approval-required"
        : "default";
  return { interaction_mode, runtime_mode: runtimeMode };
}

/** Builds the `POST /api/v1/threads` payload when creating a thread on a remote Falq machine. */
export function buildFalqRemoteMachineThreadPayload(input: {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly modelSelection: ModelSelection;
  readonly machineId: string;
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeMode: RuntimeMode;
  readonly nowMs: number;
}) {
  const { harness, model } = falqModelFields(input.modelSelection);
  const { interaction_mode, runtime_mode } = toFalqModes(input.interactionMode, input.runtimeMode);
  return {
    id: input.id,
    title: input.title,
    cwd: input.cwd,
    model,
    harness,
    machine_id: input.machineId,
    interaction_mode,
    runtime_mode,
    status: "idle",
    brief: "",
    provider_session_ids_json: "{}",
    created_at: input.nowMs,
    updated_at: input.nowMs,
    pinned: false,
    archived: false,
    settled: false,
    snoozed_until_ms: 0,
    unread: false,
    tags_json: "[]",
  };
}

export function falqMachineEnvironmentId(machineId: string): EnvironmentId {
  return EnvironmentId.make(`${FALQ_MACHINE_ENV_PREFIX}${machineId}`);
}

export function isFalqMachineEnvironmentId(environmentId: string): boolean {
  return environmentId.startsWith(FALQ_MACHINE_ENV_PREFIX);
}

export function falqMachineIdFromEnvironmentId(environmentId: string): string | null {
  if (!isFalqMachineEnvironmentId(environmentId)) return null;
  const machineId = environmentId.slice(FALQ_MACHINE_ENV_PREFIX.length).trim();
  return machineId.length > 0 ? machineId : null;
}

export function isFalqMachineOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "connected" || normalized === "ready";
}

/**
 * Projects Falq's `machines[]` into `EnvironmentOption` entries for the existing "Run on" selector.
 * Excludes the local machine (`id === "local"`) and disabled nodes.
 */
export function projectFalqMachineEnvironments(input: {
  readonly machines: ReadonlyArray<FalqMachineEntry>;
  readonly pinnedIds: ReadonlySet<EnvironmentId>;
  readonly projectId: ProjectId | null;
}): readonly EnvironmentOption[] {
  const options: EnvironmentOption[] = [];
  for (const machine of input.machines) {
    if (machine.id === "local" || machine.enabled === false) continue;
    const environmentId = falqMachineEnvironmentId(machine.id);
    options.push({
      environmentId,
      projectId: input.projectId,
      label: machine.name.trim() || machine.id,
      isPrimary: false,
      pinned: input.pinnedIds.has(environmentId),
      machine: "server",
      status: isFalqMachineOnline(machine.status) ? "online" : "offline",
    });
  }
  return options;
}

// ---- reactive store ----

let machinesSnapshot: ReadonlyArray<FalqMachineEntry> = [];
const machineListeners = new Set<() => void>();

function emitMachines(): void {
  for (const listener of machineListeners) listener();
}

export function getFalqMachines(): ReadonlyArray<FalqMachineEntry> {
  return machinesSnapshot;
}

export function setFalqMachines(machines: ReadonlyArray<FalqMachineEntry>): void {
  machinesSnapshot = [...machines];
  emitMachines();
}

export function applyFalqMachineStatusChange(machineId: string, status: string): void {
  let changed = false;
  const next = machinesSnapshot.map((machine) => {
    if (machine.id !== machineId) return machine;
    if (machine.status === status) return machine;
    changed = true;
    return { ...machine, status };
  });
  if (changed) {
    machinesSnapshot = next;
    emitMachines();
  }
}

export function subscribeFalqMachines(listener: () => void): () => void {
  bindPrimaryFalqStoreMachines();
  machineListeners.add(listener);
  return () => void machineListeners.delete(listener);
}

export function useFalqMachines(): ReadonlyArray<FalqMachineEntry> {
  return useSyncExternalStore(subscribeFalqMachines, getFalqMachines, getFalqMachines);
}

// ---- pin state ----

function loadPinnedMachines(): ReadonlySet<EnvironmentId> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return new Set();
    const raw = window.localStorage.getItem(PINNED_MACHINES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed
        .filter(
          (value): value is string =>
            typeof value === "string" && isFalqMachineEnvironmentId(value),
        )
        .map((value) => EnvironmentId.make(value)),
    );
  } catch {
    return new Set();
  }
}

function savePinnedMachines(pinned: ReadonlySet<EnvironmentId>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(PINNED_MACHINES_STORAGE_KEY, JSON.stringify([...pinned]));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

let pinnedMachinesSnapshot: ReadonlySet<EnvironmentId> = loadPinnedMachines();
const pinListeners = new Set<() => void>();

export function getFalqMachinePins(): ReadonlySet<EnvironmentId> {
  return pinnedMachinesSnapshot;
}

export function setFalqMachinePinned(environmentId: EnvironmentId, pinned: boolean): void {
  if (!isFalqMachineEnvironmentId(environmentId)) return;
  const has = pinnedMachinesSnapshot.has(environmentId);
  if (has === pinned) return;
  const next = new Set(pinnedMachinesSnapshot);
  if (pinned) next.add(environmentId);
  else next.delete(environmentId);
  pinnedMachinesSnapshot = next;
  savePinnedMachines(next);
  for (const listener of pinListeners) listener();
}

export function useFalqMachinePins(): ReadonlySet<EnvironmentId> {
  return useSyncExternalStore(
    (listener) => {
      pinListeners.add(listener);
      return () => void pinListeners.delete(listener);
    },
    getFalqMachinePins,
    getFalqMachinePins,
  );
}

// ---- per-draft selected machine_id ----

const selectedMachineByDraft = new Map<string, string>();
const selectionListeners = new Set<() => void>();

function emitSelection(): void {
  for (const listener of selectionListeners) listener();
}

export function getSelectedFalqMachineId(draftId: string | null | undefined): string | null {
  if (!draftId) return null;
  return selectedMachineByDraft.get(draftId) ?? null;
}

export function setSelectedFalqMachineId(draftId: string, machineId: string | null): void {
  const current = selectedMachineByDraft.get(draftId) ?? null;
  if (current === machineId) return;
  if (machineId === null || machineId === "local") {
    selectedMachineByDraft.delete(draftId);
  } else {
    selectedMachineByDraft.set(draftId, machineId);
  }
  emitSelection();
}

export function clearSelectedFalqMachineId(draftId: string): void {
  if (selectedMachineByDraft.delete(draftId)) emitSelection();
}

export function useSelectedFalqMachineEnvironmentId(
  draftId: string | null | undefined,
): EnvironmentId | null {
  const machineId = useSyncExternalStore(
    (listener) => {
      selectionListeners.add(listener);
      return () => void selectionListeners.delete(listener);
    },
    () => getSelectedFalqMachineId(draftId),
    () => null,
  );
  return machineId === null ? null : falqMachineEnvironmentId(machineId);
}

// ---- live bootstrap sync and WebSocket observation ----

let syncInFlight: Promise<void> | null = null;

export async function syncFalqMachinesFromPrimary(options?: {
  readonly httpBaseUrl?: string;
  readonly token?: string | null;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<void> {
  // The store's own bootstrap and events already keep the list current.
  if (bindPrimaryFalqStoreMachines()) return;
  if (syncInFlight !== null) return syncInFlight;
  const run = (async () => {
    try {
      const httpBaseUrl =
        options?.httpBaseUrl ?? readPrimaryEnvironmentTarget()?.target.httpBaseUrl;
      if (!httpBaseUrl) return;
      const token = options?.token !== undefined ? options.token : await readPrimaryBearerToken();
      const client = makeFalqClient({
        httpBaseUrl,
        token,
        ...(options?.fetch === undefined ? {} : { fetch: options.fetch }),
      });
      const bootstrap = await Effect.runPromise(client.bootstrap);
      setFalqMachines(bootstrap.machines);
    } catch {
      // Best-effort refresh; reconnects and live events will retry.
    }
  })().finally(() => {
    syncInFlight = null;
  });
  syncInFlight = run;
  return run;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function extractMachineStatusEvent(
  value: unknown,
  depth = 0,
): { readonly machineId: string; readonly status: string } | null {
  if (!isRecord(value) || depth > 4) return null;
  if (value.event === "machine_status_changed" && isRecord(value.data)) {
    const machineId = value.data.machine_id;
    const status = value.data.status;
    if (typeof machineId === "string" && typeof status === "string") {
      return { machineId, status };
    }
  }
  for (const key of ["data", "payload", "params", "message"]) {
    const found = extractMachineStatusEvent(value[key], depth + 1);
    if (found) return found;
  }
  return null;
}

let primaryFalqEnvironmentId: EnvironmentId | null = null;
let boundStore: ReturnType<typeof falqStoreOf> | null = null;
let boundStoreUnsubscribe: (() => void) | null = null;

/** Records the primary Falq environment id and binds to its store when available. */
export function setPrimaryFalqEnvironmentId(environmentId: EnvironmentId): void {
  primaryFalqEnvironmentId = environmentId;
  bindFalqStoreMachines(environmentId);
}

export function readPrimaryFalqEnvironmentId(): EnvironmentId | null {
  return primaryFalqEnvironmentId;
}

/** The extension listing the primary store's bootstrap brought along; undefined when it had none. */
export function readPrimaryBootstrapExtensions(): unknown {
  bindPrimaryFalqStoreMachines();
  const read: unknown = boundStore && Reflect.get(boundStore, "bootstrapExtensions");
  return typeof read === "function" ? (read.call(boundStore) as unknown) : undefined;
}

/** Subscribes `falqMachines` directly to the Falq store's machine list without duplicating `/api/v1/bootstrap`. */
export function bindFalqStoreMachines(environmentId: EnvironmentId | null | undefined): boolean {
  if (!environmentId) return false;
  const store = falqStoreOf(environmentId);
  if (!store) return false;
  if (boundStore === store) return true;
  boundStoreUnsubscribe?.();
  boundStore = store;
  boundStoreUnsubscribe = store.listenMachines((machines) => {
    setFalqMachines(machines);
  });
  return true;
}

function bindPrimaryFalqStoreMachines(): boolean {
  return bindFalqStoreMachines(primaryFalqEnvironmentId);
}

export function createFalqRemoteThread(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly payload: ReturnType<typeof buildFalqRemoteMachineThreadPayload>;
}): Promise<unknown> {
  return Effect.runPromise(
    makeFalqClient({
      httpBaseUrl: input.httpBaseUrl,
      token: input.token,
    }).createThread(input.payload),
  );
}

/** Observes `machine_status_changed` frames and binds to the Falq store on socket open. */
export function observeFalqMachineEvents(socket: WebSocket): void {
  bindPrimaryFalqStoreMachines();
  socket.addEventListener("open", () => {
    bindPrimaryFalqStoreMachines();
  });
  socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
    if (typeof data !== "string" || !data.includes('"machine_status_changed"')) return;
    try {
      const parsed: unknown = JSON.parse(data);
      const event = extractMachineStatusEvent(parsed);
      if (event) {
        applyFalqMachineStatusChange(event.machineId, event.status);
      }
    } catch {
      // Ignore malformed frames.
    }
  });
}
