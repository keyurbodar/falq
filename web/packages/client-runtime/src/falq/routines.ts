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

import type { FalqCommandContext } from "./commands.ts";
import { launchFalqThread, updateFalqThread } from "./commands.ts";
import {
  falqFolderProject,
  falqModelFields,
  falqModelSelection,
  falqThreadModes,
  toFalqModes,
} from "./mapping.ts";
import { type Handlers, messageOf, rereading } from "./rpc.ts";
import { type FalqStore, projectIdOf } from "./store.ts";
import type { FalqRoutine, FalqWebhookFilter } from "./wire.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const UNIT_MS = { s: 1_000, m: MINUTE_MS, h: HOUR_MS } as const;

const iso = (atMs: number) => new Date(atMs).toISOString();
const twoDigits = (value: number) => String(value).padStart(2, "0");

/** A cron field of plain numbers and ranges. Null for one that says anything else. */
function cronNumbers(field: string, max: number): ReadonlyArray<number> | null {
  const numbers = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part);
    if (match === null) return null;
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (first > last || last > max) return null;
    for (let value = first; value <= last; value += 1) numbers.add(value);
  }
  return [...numbers].toSorted((left, right) => left - right);
}

/** Null for a schedule the app has no form for, such as one day of a month. */
export function readRoutineSchedule(
  schedule: string,
  timezoneOffsetMin: number,
): ScheduledTaskSchedule | null {
  const text = schedule.trim();
  if (text.startsWith("every:")) {
    const match = /^(\d+)([smh])$/.exec(text.slice("every:".length).trim());
    const everyMs = match === null ? 0 : Number(match[1]) * UNIT_MS[match[2] as "s" | "m" | "h"];
    return everyMs > 0 ? { type: "interval", everyMs } : null;
  }
  if (text.startsWith("once:")) {
    const value = text.slice("once:".length).trim();
    const zoned = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
    const atMs = /^\d+$/.test(value)
      ? Number(value)
      : zoned
        ? Date.parse(value)
        : Date.parse(`${value}Z`) - timezoneOffsetMin * MINUTE_MS;
    return Number.isFinite(atMs) && Math.abs(atMs) < 8.64e15
      ? { type: "once", runAt: iso(atMs) }
      : null;
  }
  const [minute = "", hour = "", day, month, weekday = "", ...more] = text.split(/\s+/);
  if (day !== "*" || month !== "*" || more.length > 0) return null;
  if (hour === "*" && weekday === "*") {
    const step = /^\*(?:\/(\d{1,2}))?$/.exec(minute);
    const every = step === null ? 60 : Number(step[1] ?? 1);
    // Cron starts each hour over, so only a divisor of it makes even steps.
    if (step === null ? cronNumbers(minute, 59)?.length !== 1 : every === 0 || 60 % every !== 0) {
      return null;
    }
    return { type: "interval", everyMs: every * MINUTE_MS };
  }
  const minutes = cronNumbers(minute, 59);
  const hours = cronNumbers(hour, 23);
  const days = weekday === "*" ? undefined : cronNumbers(weekday, 7);
  if (minutes?.length !== 1 || hours?.length !== 1 || days === null) return null;
  const weekdays = days && [...new Set(days.map((value) => value % 7))].toSorted((a, b) => a - b);
  return {
    type: "fixed_time",
    timeOfDay: `${twoDigits(hours[0]!)}:${twoDigits(minutes[0]!)}`,
    ...(weekdays === undefined || weekdays.length === 7 ? {} : { weekdays }),
  };
}

/** Null for a schedule Falq does not have. */
export function writeRoutineSchedule(
  schedule: ScheduledTaskUpsertInput["schedule"],
): string | null {
  switch (schedule.type) {
    case "interval": {
      const { everyMs } = schedule;
      if (everyMs % HOUR_MS === 0) return `every:${everyMs / HOUR_MS}h`;
      if (everyMs % MINUTE_MS === 0) return `every:${everyMs / MINUTE_MS}m`;
      return everyMs % 1_000 === 0 ? `every:${everyMs / 1_000}s` : null;
    }
    case "once":
      return `once:${Date.parse(schedule.runAt)}`;
    case "fixed_time": {
      const [hour, minute] = schedule.timeOfDay.split(":").map(Number);
      const days = [...new Set(schedule.weekdays)].toSorted((left, right) => left - right);
      return `${minute} ${hour} * * ${days.length === 0 || days.length === 7 ? "*" : days.join(",")}`;
    }
    default:
      return null;
  }
}

/** When a routine runs next, or null for one whose only time has passed. */
export function nextRoutineRun(
  schedule: ScheduledTaskSchedule,
  timezoneOffsetMin: number,
  nowMs: number,
): number | null {
  switch (schedule.type) {
    case "interval":
      return (Math.floor(nowMs / schedule.everyMs) + 1) * schedule.everyMs;
    case "once":
      return Date.parse(schedule.runAt);
    case "fixed_time": {
      const [hour = 0, minute = 0] = schedule.timeOfDay.split(":").map(Number);
      const offsetMs = timezoneOffsetMin * MINUTE_MS;
      const today = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS;
      for (let day = 0; day <= 7; day += 1) {
        const local = today + day * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
        const weekday = new Date(local).getUTCDay();
        if (local - offsetMs > nowMs && (schedule.weekdays?.includes(weekday) ?? true)) {
          return local - offsetMs;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function mapWireWebhookFilters(
  filters: ReadonlyArray<FalqWebhookFilter>,
): ReadonlyArray<ScheduledTaskWebhookFilter> {
  const out: Array<ScheduledTaskWebhookFilter> = [];
  for (const f of filters) {
    if (f.op === "exists") {
      out.push({ path: f.path, op: "exists" });
    } else if (f.op === "in") {
      const list = Array.isArray(f.values)
        ? f.values
        : Array.isArray(f.value)
          ? f.value
          : [];
      if (list.length > 0) {
        out.push({ path: f.path, op: "in", value: [...list] });
      }
    } else {
      out.push({
        path: f.path,
        op: f.op,
        value: typeof f.value === "string" ? f.value : "",
      });
    }
  }
  return out;
}

function toWireWebhookFilters(
  filters: ReadonlyArray<ScheduledTaskWebhookFilter>,
): ReadonlyArray<FalqWebhookFilter> {
  return filters.map((f): FalqWebhookFilter => {
    if (f.op === "exists") {
      return { path: f.path, op: "exists" };
    }
    if (f.op === "in") {
      return { path: f.path, op: "in", value: [...f.value], values: [...f.value] };
    }
    return { path: f.path, op: f.op, value: f.value };
  });
}

function isWebhookRoutine(row: FalqRoutine): boolean {
  const sched = row.schedule.trim().toLowerCase();
  return (
    row.schedule_type === "webhook" ||
    sched === "webhook" ||
    sched.startsWith("webhook:") ||
    row.filters !== undefined ||
    row.dedupe !== undefined ||
    row.signature !== undefined ||
    row.maxDeliveryAgeMinutes !== undefined ||
    row.webhook_path !== undefined
  );
}

function decodeRoutineSchedule(row: FalqRoutine): ScheduledTaskSchedule | null {
  if (isWebhookRoutine(row)) {
    return {
      type: "webhook",
      signature:
        row.signature != null
          ? {
              header: row.signature.header,
              encoding: row.signature.encoding,
              prefix: row.signature.prefix,
            }
          : null,
      ...(row.maxDeliveryAgeMinutes !== undefined
        ? { maxDeliveryAgeMinutes: row.maxDeliveryAgeMinutes }
        : {}),
      ...(row.dedupe !== undefined ? { dedupe: { ...row.dedupe } } : {}),
      ...(row.filters !== undefined ? { filters: mapWireWebhookFilters(row.filters) } : {}),
    };
  }
  const runAt = row.run_at ?? row.runAt;
  if (row.schedule_type === "once" || (row.one_shot === true && (runAt !== undefined || row.run_at_ms !== undefined))) {
    if (typeof runAt === "string" && runAt !== "") {
      return { type: "once", runAt };
    }
    if (row.run_at_ms !== undefined && Number.isFinite(row.run_at_ms)) {
      return { type: "once", runAt: iso(row.run_at_ms) };
    }
  }
  const intervalMs = row.interval_ms ?? row.everyMs;
  if (
    (row.schedule_type === "interval" || row.schedule_type === undefined) &&
    intervalMs !== undefined &&
    intervalMs > 0
  ) {
    return { type: "interval", everyMs: intervalMs };
  }
  const timeOfDay = row.time_of_day ?? row.timeOfDay;
  if (row.schedule_type === "fixed_time" && typeof timeOfDay === "string" && timeOfDay !== "") {
    const weekdays =
      row.weekdays !== undefined && row.weekdays.length > 0 && row.weekdays.length < 7
        ? [...new Set(row.weekdays)].toSorted((a, b) => a - b)
        : undefined;
    return {
      type: "fixed_time",
      timeOfDay,
      ...(weekdays !== undefined ? { weekdays } : {}),
    };
  }
  return readRoutineSchedule(row.schedule, row.timezone_offset_min);
}

export function falqScheduledTask(
  store: FalqStore,
  row: FalqRoutine,
  /** When this client saw it run, which its row does not tell. */
  lastRunAtMs?: number,
): ScheduledTask | null {
  const schedule = decodeRoutineSchedule(row);
  if (schedule === null) return null;
  const title = row.name.trim() || row.id;
  const thread = store.thread(row.thread_id);
  const project =
    thread === undefined
      ? (store.projects()[0] ?? falqFolderProject("", row.updated_at))
      : store.projectOf(thread);
  const computedNext = nextRoutineRun(schedule, row.timezone_offset_min, store.now());
  const breakerOpen = (row.breaker_open ?? row.breakerOpen) === true;
  const serverNextRunAt = row.next_run_at ?? row.nextRunAt;
  const nextRunAt =
    !row.enabled || breakerOpen
      ? null
      : typeof serverNextRunAt === "string" && serverNextRunAt !== ""
        ? serverNextRunAt
        : serverNextRunAt === null
          ? null
          : computedNext !== null
            ? iso(computedNext)
            : null;
  const gateScript = (row.guard_command ?? row.guardCommand ?? row.watch_cmd).trim();
  const sessionMode = row.session_mode ?? row.sessionMode;
  const failures = row.consecutive_failures || row.consecutiveFailures || 0;
  const lastRunError = breakerOpen
    ? row.last_output.trim() || "Circuit breaker open after consecutive failures."
    : failures > 0 && row.last_output.trim() !== ""
      ? row.last_output.trim()
      : null;
  return {
    id: ScheduledTaskId.make(row.id),
    title,
    prompt: row.prompt.trim() || title,
    enabled: row.enabled,
    schedule,
    projectId: projectIdOf(project),
    threadId: thread === undefined ? null : ThreadId.make(thread.id),
    threadMode: sessionMode === "fresh" ? "fresh_session" : "continue",
    sendMode: "queue",
    workspaceStrategy:
      thread === undefined || thread.cwd === project.cwd
        ? { type: "root" }
        : { type: "existing_worktree", worktreePath: thread.cwd },
    modelSelection:
      (thread && store.selection(thread)) ??
      falqModelSelection(thread?.harness ?? "", thread?.model ?? ""),
    ...falqThreadModes(thread ?? { interaction_mode: "default", runtime_mode: "full-access" }),
    createdBy: "user",
    creationSource: "web",
    createdAt: iso(row.updated_at),
    updatedAt: iso(row.updated_at),
    nextRunAt,
    lastRunAt: lastRunAtMs === undefined ? null : iso(lastRunAtMs),
    lastRunStatus:
      breakerOpen || failures > 0
        ? "failed"
        : lastRunAtMs !== undefined || row.last_hash !== ""
          ? "succeeded"
          : "never",
    lastRunError,
    // Falq does not count them.
    runCount: 0,
    ...(gateScript === "" ? {} : { gateScript }),
    ...(schedule.type === "webhook"
      ? {
          webhook: {
            path: row.webhook_path || `/api/v1/webhooks/${row.id}`,
            url: row.webhook_url ?? null,
            hasSecret: row.webhook_has_secret ?? row.signature != null,
          },
        }
      : {}),
  };
}

export function routineHandlers(context: FalqCommandContext): Handlers {
  const { client, store } = context;
  const lastRuns = new Map<string, number>();
  /** Asks each subscriber to read the routines again. */
  const changed = new Set<() => void>();
  const announce = Effect.sync(() => changed.forEach((notify) => notify()));

  const failed = (taskId?: ScheduledTaskId) => (cause: unknown) =>
    new ScheduledTaskError({
      message: messageOf(cause),
      ...(taskId === undefined ? {} : { taskId }),
      cause,
    });
  const read = client.routines.pipe(Effect.map(({ routines }) => routines));
  const taskOf = (row: FalqRoutine) => falqScheduledTask(store, row, lastRuns.get(row.id));
  const list = read.pipe(
    Effect.map((routines) => ({
      tasks: routines.flatMap((row) => taskOf(row) ?? []),
    })),
  );
  const require = Effect.fnUntraced(function* (id: ScheduledTaskId) {
    const row = (yield* read).find((candidate) => candidate.id === id);
    return row ?? (yield* failed(id)(new Error("Falq has no such scheduled task.")));
  });
  const answer = Effect.fnUntraced(function* (id: ScheduledTaskId) {
    const task = taskOf(yield* require(id));
    if (task === null) {
      return yield* failed(id)(new Error("This schedule can only be changed in Falq itself."));
    }
    return { task };
  });
  const save = (row: FalqRoutine) =>
    client.saveRoutine({ ...row, updated_at: store.now() }).pipe(Effect.andThen(announce));

  const upsert = Effect.fnUntraced(function* (input: ScheduledTaskUpsertInput) {
    const routines = yield* read;
    const known = routines.find(({ id }) => id === input.id);
    if (known === undefined && input.requireExisting === true) {
      return yield* failed(input.id)(new Error("This scheduled task no longer exists."));
    }
    const schedule =
      writeRoutineSchedule(input.schedule) ??
      (input.schedule.type === "interval"
        ? `every:${Math.max(1, Math.round(input.schedule.everyMs / 1_000))}s`
        : input.schedule.type === "once"
          ? `once:${Date.parse(input.schedule.runAt)}`
          : "webhook");
    const id = known?.id ?? input.id ?? crypto.randomUUID();
    // Falq tells routines apart by name and would write over the other one.
    if (routines.some((row) => row.id !== id && row.name === input.title)) {
      return yield* failed(input.id)(new Error(`Another task is already named '${input.title}'.`));
    }
    let threadId: string = input.threadId ?? "";
    if (threadId === "" && input.unbindThread !== true && known !== undefined) {
      threadId = store.thread(known.thread_id)?.id ?? "";
    }
    const thread = store.thread(threadId);
    if (thread !== undefined) {
      if (projectIdOf(store.projectOf(thread)) !== input.projectId) {
        return yield* failed(input.id)(
          new Error("A task runs in its thread's project. Clear the thread to change the project."),
        );
      }
      const { modelSelection, interactionMode, runtimeMode } = input;
      yield* updateFalqThread(context, threadId, {
        ...falqModelFields(modelSelection),
        ...toFalqModes(interactionMode, runtimeMode),
      });
      store.select(threadId, modelSelection);
    } else if (threadId !== "") {
      return yield* failed(input.id)(new Error("Falq has no such thread."));
    } else {
      // The thread carries what a routine has no fields for: the project, model and modes.
      ({ threadId } = yield* launchFalqThread(context, {
        projectId: input.projectId,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        workspaceStrategy: input.workspaceStrategy,
      }));
    }
    const guardCommand =
      input.gateScript === null
        ? ""
        : input.gateScript !== undefined
          ? input.gateScript
          : (known?.guard_command ?? known?.guardCommand ?? known?.watch_cmd ?? "");
    const sessionMode: "fresh" | "reuse" | "continue" | undefined =
      input.threadMode === "fresh_session"
        ? "fresh"
        : input.threadMode !== undefined
          ? "reuse"
          : (known?.session_mode ?? known?.sessionMode);

    const buildScheduleFields = (): Partial<FalqRoutine> => {
      if (input.schedule.type === "interval") {
        return {
          schedule_type: "interval",
          interval_ms: input.schedule.everyMs,
          everyMs: input.schedule.everyMs,
        };
      }
      if (input.schedule.type === "fixed_time") {
        return {
          schedule_type: "fixed_time",
          time_of_day: input.schedule.timeOfDay,
          timeOfDay: input.schedule.timeOfDay,
          ...(input.schedule.weekdays !== undefined
            ? { weekdays: [...input.schedule.weekdays] }
            : {}),
        };
      }
      if (input.schedule.type === "once") {
        return {
          schedule_type: "once",
          one_shot: true,
          run_at_ms: Date.parse(input.schedule.runAt),
          run_at: input.schedule.runAt,
          runAt: input.schedule.runAt,
        };
      }
      const filters =
        input.schedule.filters !== undefined
          ? toWireWebhookFilters(input.schedule.filters)
          : known?.filters;
      const dedupe =
        input.schedule.dedupe !== undefined
          ? {
              ...(input.schedule.dedupe.replayKey !== undefined
                ? { replayKey: input.schedule.dedupe.replayKey }
                : {}),
              ...(input.schedule.dedupe.coalesceKey !== undefined
                ? { coalesceKey: input.schedule.dedupe.coalesceKey }
                : {}),
              ...(input.schedule.dedupe.coalesceWindowSeconds !== undefined
                ? { coalesceWindowSeconds: input.schedule.dedupe.coalesceWindowSeconds }
                : {}),
            }
          : known?.dedupe;
      const maxDeliveryAgeMinutes =
        input.schedule.maxDeliveryAgeMinutes !== undefined
          ? input.schedule.maxDeliveryAgeMinutes
          : known?.maxDeliveryAgeMinutes;
      const signature =
        input.schedule.signature !== undefined
          ? input.schedule.signature === null
            ? null
            : {
                header: input.schedule.signature.header,
                encoding: input.schedule.signature.encoding,
                prefix: input.schedule.signature.prefix,
                ...(input.schedule.signature.secret !== undefined
                  ? { secret: input.schedule.signature.secret }
                  : {}),
                ...(input.schedule.signature.secretRef !== undefined
                  ? { secretRef: input.schedule.signature.secretRef }
                  : {}),
              }
          : known?.signature;
      return {
        schedule_type: "webhook",
        ...(filters !== undefined ? { filters } : {}),
        ...(dedupe !== undefined ? { dedupe } : {}),
        ...(maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes } : {}),
        ...(signature !== undefined ? { signature } : {}),
      };
    };
    const scheduleFields = buildScheduleFields();

    yield* save({
      last_hash: "",
      consecutive_failures: 0,
      last_output: "",
      updated_at: 0,
      ...known,
      id,
      name: input.title,
      schedule,
      machine_id: store.thread(threadId)?.machine_id || "local",
      prompt: input.prompt,
      enabled: input.enabled,
      thread_id: threadId,
      timezone_offset_min:
        known !== undefined && known.schedule === schedule
          ? known.timezone_offset_min
          : -new Date(store.now()).getTimezoneOffset(),
      watch_cmd: guardCommand,
      ...(guardCommand !== "" ? { guard_command: guardCommand, guardCommand } : {}),
      ...(sessionMode !== undefined ? { session_mode: sessionMode, sessionMode } : {}),
      ...scheduleFields,
    });
    return yield* answer(ScheduledTaskId.make(id));
  });

  return {
    [WS_METHODS.scheduledTasksSubscribe]: () =>
      rereading(list, (notify) => {
        changed.add(notify);
        const stop = store.listenEvents((event) => {
          if (event.event !== "routine_fired") return;
          lastRuns.set(event.data.routine_id, store.now());
          notify();
        });
        return () => {
          changed.delete(notify);
          stop();
        };
      }),
    [WS_METHODS.scheduledTasksUpsert]: upsert,
    [WS_METHODS.scheduledTasksSetEnabled]: Effect.fnUntraced(function* ({ id, enabled }) {
      const existing = yield* require(id);
      yield* save({
        ...existing,
        enabled,
        ...(enabled && (existing.breaker_open === true || existing.breakerOpen === true)
          ? { breaker_open: false, breakerOpen: false, consecutive_failures: 0, consecutiveFailures: 0 }
          : {}),
      });
      return yield* answer(id);
    }),
    [WS_METHODS.scheduledTasksDelete]: ({ id }) =>
      client.deleteRoutine(id).pipe(Effect.andThen(announce), Effect.as({ id })),
    [WS_METHODS.scheduledTasksRunNow]: Effect.fnUntraced(function* ({ id }) {
      yield* client.runRoutine(id);
      return yield* answer(id);
    }),
  };
}
