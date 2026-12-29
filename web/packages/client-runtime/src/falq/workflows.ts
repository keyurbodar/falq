/**
 * Workflows RPC handlers over `/api/v1/workflows*`.
 */
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type WorkflowCounts,
  type WorkflowDefinitionChangeResult,
  type WorkflowDefinitionFiles,
  type WorkflowDefinitionProblem,
  type WorkflowQuestion,
  WorkflowRequestError,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowRunsAbout,
  type WorkflowRunsSnapshot,
  type WorkflowRunStatus,
  type WorkflowStep,
  type WorkflowSummary,
} from "@falq/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const VALID_RUN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "waiting",
  "paused",
  "completed",
  "stopped",
  "skipped",
  "cancelled",
]);

function mapRunStatus(raw: unknown): WorkflowRunStatus {
  const s = asString(raw, "running");
  return VALID_RUN_STATUSES.has(s) ? (s as WorkflowRunStatus) : "running";
}

function mapRun(raw: unknown, nowIso: string): WorkflowRun {
  const rec = asRecord(raw);
  return {
    runId: asString(rec.runId ?? rec.run_id ?? rec.id, "run"),
    workflow: asString(rec.workflow ?? rec.name, "workflow"),
    version: asNumber(rec.version, 1),
    title: asString(rec.title ?? rec.workflow, "Workflow run"),
    status: mapRunStatus(rec.status),
    detail: typeof rec.detail === "string" ? rec.detail : null,
    result: rec.result !== undefined ? (rec.result as WorkflowRun["result"]) : null,
    pauses: asNumber(rec.pauses, 0),
    retired: rec.retired === true,
    resumesAt:
      typeof (rec.resumesAt ?? rec.resumes_at) === "string"
        ? String(rec.resumesAt ?? rec.resumes_at)
        : null,
    parentRunId:
      typeof (rec.parentRunId ?? rec.parent_run_id) === "string"
        ? String(rec.parentRunId ?? rec.parent_run_id)
        : null,
    parentStep:
      typeof (rec.parentStep ?? rec.parent_step) === "string"
        ? String(rec.parentStep ?? rec.parent_step)
        : null,
    startedAt: asString(rec.startedAt ?? rec.started_at, nowIso),
    updatedAt: asString(rec.updatedAt ?? rec.updated_at, nowIso),
    endedAt:
      typeof (rec.endedAt ?? rec.ended_at) === "string"
        ? String(rec.endedAt ?? rec.ended_at)
        : null,
  };
}

function mapStep(raw: unknown, nowIso: string): WorkflowStep {
  const rec = asRecord(raw);
  const kindRaw = asString(rec.kind, "step");
  const kind: WorkflowStep["kind"] =
    kindRaw === "wait" ||
    kindRaw === "agent" ||
    kindRaw === "ask" ||
    kindRaw === "sleep" ||
    kindRaw === "queue"
      ? kindRaw
      : "step";
  const statusRaw = asString(rec.status, "completed");
  const status: WorkflowStep["status"] =
    statusRaw === "running" || statusRaw === "failed" ? statusRaw : "completed";
  return {
    name: asString(rec.name, "step"),
    kind,
    status,
    attempts: asNumber(rec.attempts, 1),
    detail: typeof rec.detail === "string" ? rec.detail : null,
    threadId:
      typeof (rec.threadId ?? rec.thread_id) === "string"
        ? String(rec.threadId ?? rec.thread_id)
        : null,
    environmentId:
      typeof (rec.environmentId ?? rec.environment_id) === "string"
        ? String(rec.environmentId ?? rec.environment_id)
        : null,
    result: rec.result !== undefined ? (rec.result as WorkflowStep["result"]) : null,
    said: typeof rec.said === "string" ? rec.said : null,
    startedAt: asString(rec.startedAt ?? rec.started_at, nowIso),
    endedAt:
      typeof (rec.endedAt ?? rec.ended_at) === "string"
        ? String(rec.endedAt ?? rec.ended_at)
        : null,
  };
}

function mapQuestion(raw: unknown, nowIso: string): WorkflowQuestion {
  const rec = asRecord(raw);
  const threadRec = rec.thread && typeof rec.thread === "object" ? asRecord(rec.thread) : null;
  return {
    runId: asString(rec.runId ?? rec.run_id, "run"),
    name: asString(rec.name, "question"),
    request: (rec.request ?? {}) as WorkflowQuestion["request"],
    ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
    askedAt: asString(rec.askedAt ?? rec.asked_at, nowIso),
    thread:
      threadRec !== null && typeof threadRec.threadId === "string"
        ? {
            threadId: threadRec.threadId,
            environmentId:
              typeof threadRec.environmentId === "string" ? threadRec.environmentId : null,
          }
        : null,
  };
}

function mapSummary(raw: unknown): WorkflowSummary {
  const rec = asRecord(raw);
  return {
    name: asString(rec.name, "workflow"),
    version: asNumber(rec.version, 1),
    triggers: asArray(rec.triggers).map((t) => asString(t)).filter((t) => t.length > 0),
  };
}

function mapProblems(raw: unknown): ReadonlyArray<WorkflowDefinitionProblem> {
  return asArray(raw).map((item) => {
    const rec = asRecord(item);
    return {
      message: asString(rec.message, "Workflow definition error"),
      ...(typeof rec.file === "string" ? { file: rec.file } : {}),
      ...(typeof rec.line === "number" ? { line: rec.line } : {}),
    };
  });
}

const workflowErr = (cause: { readonly message?: string }) =>
  new WorkflowRequestError({ message: cause.message?.trim() || "Workflow request failed." });

export function workflowHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;
  const snapshotListeners = new Set<(snapshot: WorkflowRunsSnapshot) => void>();
  const countListeners = new Set<(counts: WorkflowCounts) => void>();

  const loadSnapshot = Effect.fnUntraced(function* () {
    const raw = yield* client.workflowsList();
    const nowIso = new Date(store.now()).toISOString();
    const snapshot: WorkflowRunsSnapshot = {
      workflows: asArray(raw.workflows).map(mapSummary),
      runs: asArray(raw.runs).map((r) => mapRun(r, nowIso)),
      questions: asArray(raw.questions).map((q) => mapQuestion(q, nowIso)),
    };
    return snapshot;
  });

  const loadCounts = Effect.fnUntraced(function* () {
    const raw = yield* client.workflowsCounts();
    const counts: WorkflowCounts = {
      needsYou: asNumber(raw.needsYou ?? raw.needs_you, 0),
      active: asNumber(raw.active, 0),
      total: asNumber(raw.total, 0),
    };
    return counts;
  });

  const broadcastRefresh = Effect.fnUntraced(function* () {
    if (snapshotListeners.size > 0) {
      const snap = yield* loadSnapshot().pipe(Effect.option);
      if (snap._tag === "Some") {
        for (const emit of snapshotListeners) emit(snap.value);
      }
    }
    if (countListeners.size > 0) {
      const counts = yield* loadCounts().pipe(Effect.option);
      if (counts._tag === "Some") {
        for (const emit of countListeners) emit(counts.value);
      }
    }
  });

  return {
    [WS_METHODS.workflowsSubscribe]: () =>
      Stream.unwrap(
        loadSnapshot().pipe(
          Effect.map((initial) =>
            listening<WorkflowRunsSnapshot>((emit) => {
              emit(initial);
              snapshotListeners.add(emit);
              return () => void snapshotListeners.delete(emit);
            }),
          ),
          Effect.orElseSucceed(() =>
            Stream.succeed<WorkflowRunsSnapshot>({ workflows: [], runs: [], questions: [] }),
          ),
        ),
      ),

    [WS_METHODS.workflowsCounts]: () =>
      Stream.unwrap(
        loadCounts().pipe(
          Effect.map((initial) =>
            listening<WorkflowCounts>((emit) => {
              emit(initial);
              countListeners.add(emit);
              return () => void countListeners.delete(emit);
            }),
          ),
          Effect.orElseSucceed(() =>
            Stream.succeed<WorkflowCounts>({ needsYou: 0, active: 0, total: 0 }),
          ),
        ),
      ),

    [WS_METHODS.workflowsGet]: ({ runId }) =>
      client.workflowGet(runId).pipe(
        Effect.map((raw): WorkflowRunDetail => {
          const nowIso = new Date(store.now()).toISOString();
          return {
            run: mapRun(raw.run ?? raw, nowIso),
            steps: asArray(raw.steps).map((s) => mapStep(s, nowIso)),
            references: [],
            ...(Array.isArray(raw.questions)
              ? { questions: raw.questions.map((q) => mapQuestion(q, nowIso)) }
              : {}),
            ...(Array.isArray(raw.children)
              ? { children: raw.children.map((c) => mapRun(c, nowIso)) }
              : {}),
          };
        }),
        Effect.mapError(workflowErr),
      ),

    [WS_METHODS.workflowsAbout]: (input) =>
      client
        .workflowsAbout({
          subject: input.subject,
          ...(input.issue ? { issue: input.issue } : {}),
          ...(input.pullRequest ? { pullRequest: input.pullRequest } : {}),
        })
        .pipe(
          Effect.map((raw): WorkflowRunsAbout => {
            const nowIso = new Date(store.now()).toISOString();
            return {
              runs: asArray(raw.runs).map((r) => mapRun(r, nowIso)),
              questions: asArray(raw.questions).map((q) => mapQuestion(q, nowIso)),
            };
          }),
          Effect.mapError(workflowErr),
        ),

    [WS_METHODS.workflowsAnswer]: Effect.fnUntraced(function* (input) {
      yield* client
        .workflowAnswer(input.runId, {
          name: input.name,
          choice: input.choice,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        })
        .pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),

    [WS_METHODS.workflowsResume]: Effect.fnUntraced(function* ({ runId }) {
      yield* client.workflowResume(runId).pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),

    [WS_METHODS.workflowsCancel]: Effect.fnUntraced(function* (input) {
      yield* client
        .workflowCancel(input.runId, input.reason === undefined ? {} : { reason: input.reason })
        .pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),

    [WS_METHODS.workflowsGetDefinition]: () =>
      client.workflowDefinitions().pipe(
        Effect.map((raw): WorkflowDefinitionFiles => ({
          directory: asString(raw.directory, ".falq/workflows"),
          single: raw.single === true,
          files: asArray(raw.files).map((f) => {
            const rec = asRecord(f);
            return {
              name: asString(rec.name, "workflow.ts"),
              source: asString(rec.source),
              workflows: asArray(rec.workflows).map((w) => asString(w)).filter((w) => w.length > 0),
              problems: mapProblems(rec.problems),
            };
          }),
          problems: mapProblems(raw.problems),
          revision: asNumber(raw.revision, 1),
          problem: typeof raw.problem === "string" ? raw.problem : null,
        })),
      ),

    [WS_METHODS.workflowsSaveDefinition]: Effect.fnUntraced(function* (input) {
      const raw = yield* client.workflowSaveDefinition(input);
      yield* broadcastRefresh();
      const result: WorkflowDefinitionChangeResult = {
        changed: raw.changed !== false,
        problems: mapProblems(raw.problems),
      };
      return result;
    }),

    [WS_METHODS.workflowsDeleteDefinition]: Effect.fnUntraced(function* ({ name }) {
      const raw = yield* client.workflowDeleteDefinition(name);
      yield* broadcastRefresh();
      const result: WorkflowDefinitionChangeResult = {
        changed: raw.changed !== false,
        problems: mapProblems(raw.problems),
      };
      return result;
    }),
  };
}
