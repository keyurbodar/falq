/** Falq's routines as the app's scheduled tasks. A routine speaks to one thread, run after run. */
import { ScheduledTaskId, ThreadId } from "@falq/contracts/baseSchemas";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type ScheduledTask,
  ScheduledTaskError,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskWebhookFilter,
} from "@falq/contracts/scheduledTask";
import * as Effect from "effect/Effect";

import { type FalqCommandContext, launchFalqThread, updateFalqThread } from "./commands.ts";
import { falqFolderProject, falqModelFields, falqModelSelection, falqThreadModes, toFalqModes } from "./mapping.ts";
import { type Handlers, messageOf, rereading } from "./rpc.ts";
import { type FalqStore, projectIdOf } from "./store.ts";
import type { FalqRoutine, FalqWebhookFilter } from "./wire.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const UNIT_MS = { s: 1_000, m: MINUTE_MS, h: HOUR_MS } as const;
const iso = (atMs: number) => new Date(atMs).toISOString();
const twoDigits = (v: number) => String(v).padStart(2, "0");

function cronNumbers(field: string, max: number): ReadonlyArray<number> | null {
  const numbers = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part);
    if (!m) return null;
    const first = Number(m[1]), last = Number(m[2] ?? m[1]);
    if (first > last || last > max) return null;
    for (let v = first; v <= last; v += 1) numbers.add(v);
  }
  return [...numbers].toSorted((a, b) => a - b);
}

export function readRoutineSchedule(schedule: string, timezoneOffsetMin: number): ScheduledTaskSchedule | null {
  const text = schedule.trim();
  if (text.startsWith("every:")) {
    const m = /^(\d+)([smh])$/.exec(text.slice(6).trim());
    const everyMs = m ? Number(m[1]) * UNIT_MS[m[2] as "s" | "m" | "h"] : 0;
    return everyMs > 0 ? { type: "interval", everyMs } : null;
  }
  if (text.startsWith("once:")) {
    const value = text.slice(5).trim();
    const atMs = /^\d+$/.test(value)
      ? Number(value)
      : /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
        ? Date.parse(value)
        : Date.parse(`${value}Z`) - timezoneOffsetMin * MINUTE_MS;
    return Number.isFinite(atMs) && Math.abs(atMs) < 8.64e15 ? { type: "once", runAt: iso(atMs) } : null;
  }
  const [minute = "", hour = "", day, month, weekday = "", ...more] = text.split(/\s+/);
  if (day !== "*" || month !== "*" || more.length > 0) return null;
  if (hour === "*" && weekday === "*") {
    const step = /^\*(?:\/(\d{1,2}))?$/.exec(minute);
    const every = step ? Number(step[1] ?? 1) : 60;
    if (step ? every === 0 || 60 % every !== 0 : cronNumbers(minute, 59)?.length !== 1) return null;
    return { type: "interval", everyMs: every * MINUTE_MS };
  }
  const minutes = cronNumbers(minute, 59), hours = cronNumbers(hour, 23);
  const days = weekday === "*" ? undefined : cronNumbers(weekday, 7);
  if (minutes?.length !== 1 || hours?.length !== 1 || days === null) return null;
  const weekdays = days && [...new Set(days.map((v) => v % 7))].toSorted((a, b) => a - b);
  return {
    type: "fixed_time",
    timeOfDay: `${twoDigits(hours[0]!)}:${twoDigits(minutes[0]!)}`,
    ...(weekdays === undefined || weekdays.length === 7 ? {} : { weekdays }),
  };
}

export function writeRoutineSchedule(schedule: ScheduledTaskUpsertInput["schedule"]): string | null {
  if (schedule.type === "interval") {
    const { everyMs } = schedule;
    if (everyMs % HOUR_MS === 0) return `every:${everyMs / HOUR_MS}h`;
    if (everyMs % MINUTE_MS === 0) return `every:${everyMs / MINUTE_MS}m`;
    return everyMs % 1_000 === 0 ? `every:${everyMs / 1_000}s` : null;
  }
  if (schedule.type === "once") return `once:${Date.parse(schedule.runAt)}`;
  if (schedule.type === "fixed_time") {
    const [hour, minute] = schedule.timeOfDay.split(":").map(Number);
    const days = [...new Set(schedule.weekdays)].toSorted((a, b) => a - b);
    return `${minute} ${hour} * * ${days.length === 0 || days.length === 7 ? "*" : days.join(",")}`;
  }
  return null;
}

export function nextRoutineRun(schedule: ScheduledTaskSchedule, timezoneOffsetMin: number, nowMs: number): number | null {
  if (schedule.type === "interval") return (Math.floor(nowMs / schedule.everyMs) + 1) * schedule.everyMs;
  if (schedule.type === "once") return Date.parse(schedule.runAt);
  if (schedule.type === "fixed_time") {
    const [hour = 0, minute = 0] = schedule.timeOfDay.split(":").map(Number);
    const offsetMs = timezoneOffsetMin * MINUTE_MS;
    const today = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS;
    for (let day = 0; day <= 7; day += 1) {
      const local = today + day * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
      if (local - offsetMs > nowMs && (schedule.weekdays?.includes(new Date(local).getUTCDay()) ?? true)) return local - offsetMs;
    }
  }
  return null;
}

const mapWireFilters = (filters: ReadonlyArray<FalqWebhookFilter>): ReadonlyArray<ScheduledTaskWebhookFilter> =>
  filters.flatMap((f): ReadonlyArray<ScheduledTaskWebhookFilter> => {
    if (f.op === "exists") return [{ path: f.path, op: "exists" }];
    if (f.op === "in") {
      const list = Array.isArray(f.values) ? f.values : Array.isArray(f.value) ? f.value : [];
      return list.length > 0 ? [{ path: f.path, op: "in", value: [...list] }] : [];
    }
    return [{ path: f.path, op: f.op, value: typeof f.value === "string" ? f.value : "" }];
  });

const toWireFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter>): ReadonlyArray<FalqWebhookFilter> =>
  filters.map((f): FalqWebhookFilter =>
    f.op === "exists" ? { path: f.path, op: "exists" } : f.op === "in" ? { path: f.path, op: "in", value: [...f.value], values: [...f.value] } : { path: f.path, op: f.op, value: f.value },
  );

function decodeRoutineSchedule(row: FalqRoutine): ScheduledTaskSchedule | null {
  const sched = row.schedule.trim().toLowerCase();
  if (
    row.schedule_type === "webhook" || sched === "webhook" || sched.startsWith("webhook:") ||
    row.filters !== undefined || row.dedupe !== undefined || row.signature !== undefined ||
    row.maxDeliveryAgeMinutes !== undefined || row.webhook_path !== undefined
  ) {
    return {
      type: "webhook",
      signature: row.signature != null ? { header: row.signature.header, encoding: row.signature.encoding, prefix: row.signature.prefix } : null,
      ...(row.maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes: row.maxDeliveryAgeMinutes } : {}),
      ...(row.dedupe !== undefined ? { dedupe: { ...row.dedupe } } : {}),
      ...(row.filters !== undefined ? { filters: mapWireFilters(row.filters) } : {}),
    };
  }
  const runAt = row.run_at ?? row.runAt;
  if (row.schedule_type === "once" || (row.one_shot === true && (runAt !== undefined || row.run_at_ms !== undefined))) {
    if (typeof runAt === "string" && runAt !== "") return { type: "once", runAt };
    if (row.run_at_ms !== undefined && Number.isFinite(row.run_at_ms)) return { type: "once", runAt: iso(row.run_at_ms) };
  }
  const intervalMs = row.interval_ms ?? row.everyMs;
  if ((row.schedule_type === "interval" || row.schedule_type === undefined) && intervalMs !== undefined && intervalMs > 0) {
    return { type: "interval", everyMs: intervalMs };
  }
  const timeOfDay = row.time_of_day ?? row.timeOfDay;
  if (row.schedule_type === "fixed_time" && typeof timeOfDay === "string" && timeOfDay !== "") {
    const weekdays = row.weekdays && row.weekdays.length > 0 && row.weekdays.length < 7 ? [...new Set(row.weekdays)].toSorted((a, b) => a - b) : undefined;
    return { type: "fixed_time", timeOfDay, ...(weekdays !== undefined ? { weekdays } : {}) };
  }
  return readRoutineSchedule(row.schedule, row.timezone_offset_min);
}

export function falqScheduledTask(store: FalqStore, row: FalqRoutine, lastRunAtMs?: number): ScheduledTask | null {
  const schedule = decodeRoutineSchedule(row);
  if (schedule === null) return null;
  const title = row.name.trim() || row.id;
  const thread = store.thread(row.thread_id);
  const project = thread === undefined ? (store.projects()[0] ?? falqFolderProject("", row.updated_at)) : store.projectOf(thread);
  const computedNext = nextRoutineRun(schedule, row.timezone_offset_min, store.now());
  const breakerOpen = (row.breaker_open ?? row.breakerOpen) === true;
  const serverNext = row.next_run_at ?? row.nextRunAt;
  const nextRunAt = !row.enabled || breakerOpen ? null : typeof serverNext === "string" && serverNext !== "" ? serverNext : serverNext === null ? null : computedNext !== null ? iso(computedNext) : null;
  const gateScript = (row.guard_command ?? row.guardCommand ?? row.watch_cmd).trim();
  const failures = row.consecutive_failures || row.consecutiveFailures || 0;
  return {
    id: ScheduledTaskId.make(row.id), title, prompt: row.prompt.trim() || title, enabled: row.enabled, schedule,
    projectId: projectIdOf(project),
    threadId: thread === undefined ? null : ThreadId.make(thread.id),
    threadMode: (row.session_mode ?? row.sessionMode) === "fresh" ? "fresh_session" : "continue",
    sendMode: "queue",
    workspaceStrategy: thread === undefined || thread.cwd === project.cwd ? { type: "root" } : { type: "existing_worktree", worktreePath: thread.cwd },
    modelSelection: (thread && store.selection(thread)) ?? falqModelSelection(thread?.harness ?? "", thread?.model ?? ""),
    ...falqThreadModes(thread ?? { interaction_mode: "default", runtime_mode: "full-access" }),
    createdBy: "user", creationSource: "web", createdAt: iso(row.updated_at), updatedAt: iso(row.updated_at),
    nextRunAt, lastRunAt: lastRunAtMs === undefined ? null : iso(lastRunAtMs),
    lastRunStatus: breakerOpen || failures > 0 ? "failed" : lastRunAtMs !== undefined || row.last_hash !== "" ? "succeeded" : "never",
    lastRunError: breakerOpen ? row.last_output.trim() || "Circuit breaker open after consecutive failures." : failures > 0 && row.last_output.trim() !== "" ? row.last_output.trim() : null,
    runCount: 0,
    ...(gateScript ? { gateScript } : {}),
    ...(schedule.type === "webhook" ? { webhook: { path: row.webhook_path || `/api/v1/webhooks/${row.id}`, url: row.webhook_url ?? null, hasSecret: row.webhook_has_secret ?? row.signature != null } } : {}),
  };
}

export function routineHandlers(context: FalqCommandContext): Handlers {
  const { client, store } = context;
  const lastRuns = new Map<string, number>();
  const changed = new Set<() => void>();
  const announce = Effect.sync(() => changed.forEach((n) => n()));
  const failed = (taskId?: ScheduledTaskId) => (cause: unknown) =>
    new ScheduledTaskError({ message: messageOf(cause), ...(taskId === undefined ? {} : { taskId }), cause });
  const read = client.routines.pipe(Effect.map(({ routines }) => routines));
  const taskOf = (row: FalqRoutine) => falqScheduledTask(store, row, lastRuns.get(row.id));
  const list = read.pipe(Effect.map((routines) => ({ tasks: routines.flatMap((row) => taskOf(row) ?? []) })));
  const requireRow = Effect.fnUntraced(function* (id: ScheduledTaskId) {
    return (yield* read).find((c) => c.id === id) ?? (yield* failed(id)(new Error("Falq has no such scheduled task.")));
  });
  const answer = Effect.fnUntraced(function* (id: ScheduledTaskId) {
    const task = taskOf(yield* requireRow(id));
    return task !== null ? { task } : yield* failed(id)(new Error("This schedule can only be changed in Falq itself."));
  });
  const save = (row: FalqRoutine) => client.saveRoutine({ ...row, updated_at: store.now() }).pipe(Effect.andThen(announce));

  const upsert = Effect.fnUntraced(function* (input: ScheduledTaskUpsertInput) {
    const routines = yield* read;
    const known = routines.find(({ id }) => id === input.id);
    if (known === undefined && input.requireExisting === true) return yield* failed(input.id)(new Error("This scheduled task no longer exists."));
    const schedule = writeRoutineSchedule(input.schedule) ?? (input.schedule.type === "interval" ? `every:${Math.max(1, Math.round(input.schedule.everyMs / 1_000))}s` : input.schedule.type === "once" ? `once:${Date.parse(input.schedule.runAt)}` : "webhook");
    const id = known?.id ?? input.id ?? crypto.randomUUID();
    if (routines.some((r) => r.id !== id && r.name === input.title)) return yield* failed(input.id)(new Error(`Another task is already named '${input.title}'.`));
    let threadId: string = input.threadId ?? "";
    if (!threadId && input.unbindThread !== true && known) threadId = store.thread(known.thread_id)?.id ?? "";
    const thread = store.thread(threadId);
    if (thread) {
      if (projectIdOf(store.projectOf(thread)) !== input.projectId) return yield* failed(input.id)(new Error("A task runs in its thread's project. Clear the thread to change the project."));
      yield* updateFalqThread(context, threadId, { ...falqModelFields(input.modelSelection), ...toFalqModes(input.interactionMode, input.runtimeMode) });
      store.select(threadId, input.modelSelection);
    } else if (threadId) {
      return yield* failed(input.id)(new Error("Falq has no such thread."));
    } else {
      ({ threadId } = yield* launchFalqThread(context, { projectId: input.projectId, title: input.title, modelSelection: input.modelSelection, runtimeMode: input.runtimeMode, interactionMode: input.interactionMode, workspaceStrategy: input.workspaceStrategy }));
    }
    const guardCommand = input.gateScript === null ? "" : input.gateScript ?? known?.guard_command ?? known?.guardCommand ?? known?.watch_cmd ?? "";
    const sessionMode = input.threadMode === "fresh_session" ? "fresh" : input.threadMode !== undefined ? "reuse" : (known?.session_mode ?? known?.sessionMode);
    const s = input.schedule;
    const scheduleFields: Partial<FalqRoutine> =
      s.type === "interval"
        ? { schedule_type: "interval", interval_ms: s.everyMs, everyMs: s.everyMs }
        : s.type === "fixed_time"
          ? { schedule_type: "fixed_time", time_of_day: s.timeOfDay, timeOfDay: s.timeOfDay, ...(s.weekdays !== undefined ? { weekdays: [...s.weekdays] } : {}) }
          : s.type === "once"
            ? { schedule_type: "once", one_shot: true, run_at_ms: Date.parse(s.runAt), run_at: s.runAt, runAt: s.runAt }
            : (() => {
                const filters = s.filters !== undefined ? toWireFilters(s.filters) : known?.filters;
                const dedupe = s.dedupe !== undefined ? { ...(s.dedupe.replayKey !== undefined ? { replayKey: s.dedupe.replayKey } : {}), ...(s.dedupe.coalesceKey !== undefined ? { coalesceKey: s.dedupe.coalesceKey } : {}), ...(s.dedupe.coalesceWindowSeconds !== undefined ? { coalesceWindowSeconds: s.dedupe.coalesceWindowSeconds } : {}) } : known?.dedupe;
                const maxDeliveryAgeMinutes = s.maxDeliveryAgeMinutes !== undefined ? s.maxDeliveryAgeMinutes : known?.maxDeliveryAgeMinutes;
                const signature = s.signature !== undefined ? (s.signature === null ? null : { header: s.signature.header, encoding: s.signature.encoding, prefix: s.signature.prefix, ...(s.signature.secret !== undefined ? { secret: s.signature.secret } : {}), ...(s.signature.secretRef !== undefined ? { secretRef: s.signature.secretRef } : {}) }) : known?.signature;
                return { schedule_type: "webhook", ...(filters !== undefined ? { filters } : {}), ...(dedupe !== undefined ? { dedupe } : {}), ...(maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes } : {}), ...(signature !== undefined ? { signature } : {}) };
              })();
    yield* save({
      last_hash: "", consecutive_failures: 0, last_output: "", updated_at: 0, ...known,
      id, name: input.title, schedule, machine_id: store.thread(threadId)?.machine_id || "local",
      prompt: input.prompt, enabled: input.enabled, thread_id: threadId,
      timezone_offset_min: known && known.schedule === schedule ? known.timezone_offset_min : -new Date(store.now()).getTimezoneOffset(),
      watch_cmd: guardCommand,
      ...(guardCommand ? { guard_command: guardCommand, guardCommand } : {}),
      ...(sessionMode !== undefined ? { session_mode: sessionMode, sessionMode } : {}),
      ...scheduleFields,
    });
    return yield* answer(ScheduledTaskId.make(id));
  });

  return {
    [WS_METHODS.scheduledTasksSubscribe]: () =>
      rereading(list, (notify) => {
        changed.add(notify);
        const stop = store.listenEvents((ev) => { if (ev.event === "routine_fired") { lastRuns.set(ev.data.routine_id, store.now()); notify(); } });
        return () => { changed.delete(notify); stop(); };
      }),
    [WS_METHODS.scheduledTasksUpsert]: upsert,
    [WS_METHODS.scheduledTasksSetEnabled]: Effect.fnUntraced(function* ({ id, enabled }) {
      const existing = yield* requireRow(id);
      yield* save({
        ...existing, enabled,
        ...(enabled && (existing.breaker_open === true || existing.breakerOpen === true) ? { breaker_open: false, breakerOpen: false, consecutive_failures: 0, consecutiveFailures: 0 } : {}),
      });
      return yield* answer(id);
    }),
    [WS_METHODS.scheduledTasksDelete]: ({ id }) => client.deleteRoutine(id).pipe(Effect.andThen(announce), Effect.as({ id })),
    [WS_METHODS.scheduledTasksRunNow]: Effect.fnUntraced(function* ({ id }) { yield* client.runRoutine(id); return yield* answer(id); }),
  };
}
