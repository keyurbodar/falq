import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString, NonNegativeInt } from "./baseSchemas.ts";

export const HostPressureLevel = /* @__PURE__ */ Schema.Literals(["none", "elevated", "severe"]);
export type HostPressureLevel = typeof HostPressureLevel.Type;

export const HostPressureAgent = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Null for a process several threads share, such as a Codex app-server. */
    threadId: Schema.NullOr(ThreadId),
    /** What launched it, such as `claude` or `codex`. */
    agent: TrimmedNonEmptyString,
    memoryBytes: NonNegativeInt,
    /** CPU cores in use, coarsely rounded; null until two samples exist. */
    cpuCores: Schema.NullOr(Schema.Number),
  }))();
export type HostPressureAgent = typeof HostPressureAgent.Type;

export const HOST_PRESSURE_KINDS = ["memory", "disk", "cpu", "io"] as const;
export const HostPressureKind = /* @__PURE__ */ Schema.Literals(HOST_PRESSURE_KINDS);
export type HostPressureKind = typeof HostPressureKind.Type;

/**
 * When each severe kind became severe, in server epoch milliseconds. A new time means a new
 * episode, so a client's "hide until it clears" ends when the problem does.
 */
export const HostPressureSevereSince = /* @__PURE__ */ (() =>
  Schema.Struct({
    memory: Schema.optionalKey(NonNegativeInt),
    disk: Schema.optionalKey(NonNegativeInt),
    cpu: Schema.optionalKey(NonNegativeInt),
    io: Schema.optionalKey(NonNegativeInt),
  }))();
export type HostPressureSevereSince = typeof HostPressureSevereSince.Type;

/** Whether work on the machine is stalling, by cause. Busy is not stalling. */
export const HostPressure = /* @__PURE__ */ (() =>
  Schema.Struct({
    memory: HostPressureLevel,
    /** Runnable work waiting for a CPU. */
    cpu: HostPressureLevel,
    /** Work waiting on storage reads and writes. */
    io: HostPressureLevel,
    /** Free space where T3 keeps its data and worktrees. */
    disk: HostPressureLevel,
    /** Free bytes on the fullest of those volumes, coarsely rounded; null when unreadable. */
    diskFreeBytes: Schema.NullOr(NonNegativeInt),
    /** The largest agents by the resource under pressure; empty while memory and CPU are calm. */
    heaviestAgents: Schema.Array(HostPressureAgent),
    /** Null when macOS reports pressure but T3 is below the alert threshold or cannot be measured. */
    macOSMemory: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          since: NonNegativeInt,
          agentBytes: Schema.NullOr(NonNegativeInt),
        }),
      ),
    ),
    /** Older servers omit it. */
    severeSince: Schema.optionalKey(HostPressureSevereSince),
  }))();
export type HostPressure = typeof HostPressure.Type;

const HOST_PRESSURE_RANK = { none: 0, elevated: 1, severe: 2 } as const;

export function worstHostPressureLevel(pressure: HostPressure): HostPressureLevel {
  return [pressure.memory, pressure.cpu, pressure.io, pressure.disk].reduce((worst, level) =>
    HOST_PRESSURE_RANK[level] > HOST_PRESSURE_RANK[worst] ? level : worst,
  );
}

/** Most actionable first: memory and disk failures end turns, overload only slows them. */
export function severeHostPressureKinds(pressure: HostPressure): ReadonlyArray<HostPressureKind> {
  return HOST_PRESSURE_KINDS.filter((kind) => pressure[kind] === "severe");
}

/** macOS only measures agent memory. Linux ranks by the higher pressure, memory on a tie. */
export function hostPressureRanking(
  pressure: Pick<HostPressure, "cpu" | "memory" | "macOSMemory">,
): "memory" | "cpu" {
  if (pressure.macOSMemory) return "memory";
  return HOST_PRESSURE_RANK[pressure.cpu] > HOST_PRESSURE_RANK[pressure.memory] ? "cpu" : "memory";
}

/** macOS warns before critical pressure can suspend the whole app. */
export function hostPressureWarningKinds(pressure: HostPressure): ReadonlyArray<HostPressureKind> {
  const severe = severeHostPressureKinds(pressure);
  if (pressure.macOSMemory === null) return severe.filter((kind) => kind !== "memory");
  return pressure.macOSMemory && pressure.memory === "elevated" ? ["memory", ...severe] : severe;
}

/** The thread's agent when it is among the heaviest during a warning. */
export function hostPressureCulprit(
  pressure: HostPressure | undefined,
  threadId: ThreadId,
): HostPressureAgent | null {
  if (
    pressure === undefined ||
    (!pressure.macOSMemory && pressure.memory !== "severe" && pressure.cpu !== "severe")
  ) {
    return null;
  }
  return pressure.heaviestAgents.find((agent) => agent.threadId === threadId) ?? null;
}
