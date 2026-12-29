/** Falq's routines as the app's scheduled tasks. A routine speaks to one thread, run after run. */
import { ScheduledTaskId, ThreadId } from "@falq/contracts/baseSchemas";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type ScheduledTask,
  ScheduledTaskError,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertInput,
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
import type { FalqRoutine } from "./wire.ts";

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

export function falqScheduledTask(
  store: FalqStore,
  row: FalqRoutine,
  /** When this client saw it run, which its row does not tell. */
  lastRunAtMs?: number,
): ScheduledTask | null {
  const schedule =
    row.one_shot === true && row.run_at_ms !== undefined && Number.isFinite(row.run_at_ms)
      ? ({ type: "once", runAt: iso(row.run_at_ms) } as const)
      : row.interval_ms !== undefined && row.interval_ms > 0
        ? ({ type: "interval", everyMs: row.interval_ms } as const)
        : readRoutineSchedule(row.schedule, row.timezone_offset_min);
  if (schedule === null) return null;
  const title = row.name.trim() || row.id;
  const thread = store.thread(row.thread_id);
  const project =
    thread === undefined
      ? (store.projects()[0] ?? falqFolderProject("", row.updated_at))
      : store.projectOf(thread);
  const next = nextRoutineRun(schedule, row.timezone_offset_min, store.now());
  const gateScript = (row.guard_command ?? row.watch_cmd).trim();
  return {
    id: ScheduledTaskId.make(row.id),
    title,
    prompt: row.prompt.trim() || title,
    enabled: row.enabled,
    schedule,
    projectId: projectIdOf(project),
    threadId: thread === undefined ? null : ThreadId.make(thread.id),
    threadMode: row.session_mode === "fresh" ? "fresh_session" : "continue",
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
    nextRunAt: row.enabled && next !== null ? iso(next) : null,
    lastRunAt: lastRunAtMs === undefined ? null : iso(lastRunAtMs),
    lastRunStatus:
      row.consecutive_failures > 0
        ? "failed"
        : lastRunAtMs !== undefined || row.last_hash !== ""
          ? "succeeded"
          : "never",
    lastRunError: null,
    // Falq does not count them.
    runCount: 0,
    ...(gateScript === "" ? {} : { gateScript }),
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
          : (known?.guard_command ?? known?.watch_cmd ?? "");
    const sessionMode =
      input.threadMode === "fresh_session"
        ? "fresh"
        : input.threadMode !== undefined
          ? "continue"
          : known?.session_mode;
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
      ...(guardCommand !== "" ? { guard_command: guardCommand } : {}),
      ...(sessionMode !== undefined ? { session_mode: sessionMode } : {}),
      ...(input.schedule.type === "interval" ? { interval_ms: input.schedule.everyMs } : {}),
      ...(input.schedule.type === "once"
        ? { one_shot: true, run_at_ms: Date.parse(input.schedule.runAt) }
        : {}),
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
      yield* save({ ...(yield* require(id)), enabled });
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
