/**
 * Workflows RPC handlers over `/api/v1/workflows*` with live `/ws` `workflow_runs_changed` deltas.
 */
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  applyWorkflowRunsUpdate,
  type WorkflowCounts,
  type WorkflowDefinitionChangeResult,
  type WorkflowDefinitionFiles,
  type WorkflowDefinitionProblem,
  type WorkflowQuestion,
  WorkflowRequestError,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowRunProgress,
  type WorkflowRunReference,
  type WorkflowRunsAbout,
  type WorkflowRunsSnapshot,
  type WorkflowRunStatus,
  type WorkflowRunSubject,
  type WorkflowRunsUnlisted,
  type WorkflowRunsUpdate,
  type WorkflowStep,
  type WorkflowSummary,
} from "@falq/contracts/workflow";

type WorkflowRunsChange = Extract<WorkflowRunsUpdate, { readonly _tag: "changed" }>;
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import type { FalqWorkflowRunsChangedEvent } from "./wire.ts";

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

function mapSubject(raw: unknown): WorkflowRunSubject | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = asRecord(raw);
  const kind = asString(rec.kind);
  const key = asString(rec.key);
  if (kind === "" && key === "") return undefined;
  return {
    kind,
    key,
    address: (rec.address ?? null) as WorkflowRunSubject["address"],
    title: asString(rec.title),
    url: typeof rec.url === "string" ? rec.url : null,
  };
}

function mapProgress(raw: unknown, nowIso: string): WorkflowRunProgress | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = asRecord(raw);
  const stepRec =
    rec.step !== null &&
    rec.step !== undefined &&
    typeof rec.step === "object" &&
    !Array.isArray(rec.step)
      ? asRecord(rec.step)
      : null;
  return {
    done: asNumber(rec.done, 0),
    failed: asNumber(rec.failed, 0),
    step:
      stepRec !== null
        ? {
            name: asString(stepRec.name, "step"),
            kind: asString(stepRec.kind, "step"),
            status: asString(stepRec.status, "running"),
            startedAt: asString(stepRec.startedAt ?? stepRec.started_at, nowIso),
          }
        : null,
  };
}

function mapUnlisted(raw: unknown): WorkflowRunsUnlisted | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = asRecord(raw);
  return {
    runs: asNumber(rec.runs, 0),
    questions: asNumber(rec.questions, 0),
  };
}

export function mapWorkflowRun(raw: unknown, nowIso: string): WorkflowRun {
  const rec = asRecord(raw);
  const tags = asArray(rec.tags)
    .filter((tag): tag is string => typeof tag === "string" && tag.length > 0);
  const subject = mapSubject(rec.subject);
  const progress = mapProgress(rec.progress, nowIso);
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
    ...(tags.length > 0 ? { tags } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(progress !== undefined ? { progress } : {}),
    startedAt: asString(rec.startedAt ?? rec.started_at, nowIso),
    updatedAt: asString(rec.updatedAt ?? rec.updated_at, nowIso),
    endedAt:
      typeof (rec.endedAt ?? rec.ended_at) === "string"
        ? String(rec.endedAt ?? rec.ended_at)
        : null,
  };
}

export function mapWorkflowStep(raw: unknown, nowIso: string): WorkflowStep {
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
    ...(typeof rec.ahead === "number" && Number.isFinite(rec.ahead) ? { ahead: rec.ahead } : {}),
    startedAt: asString(rec.startedAt ?? rec.started_at, nowIso),
    endedAt:
      typeof (rec.endedAt ?? rec.ended_at) === "string"
        ? String(rec.endedAt ?? rec.ended_at)
        : null,
  };
}

export function mapWorkflowQuestion(raw: unknown, nowIso: string): WorkflowQuestion {
  const rec = asRecord(raw);
  const threadRec =
    rec.thread !== null &&
    rec.thread !== undefined &&
    typeof rec.thread === "object" &&
    !Array.isArray(rec.thread)
      ? asRecord(rec.thread)
      : null;
  const threadId =
    threadRec !== null
      ? typeof threadRec.threadId === "string"
        ? threadRec.threadId
        : typeof threadRec.thread_id === "string"
          ? threadRec.thread_id
          : null
      : null;
  const environmentId =
    threadRec !== null
      ? typeof threadRec.environmentId === "string"
        ? threadRec.environmentId
        : typeof threadRec.environment_id === "string"
          ? threadRec.environment_id
          : null
      : null;
  return {
    runId: asString(rec.runId ?? rec.run_id, "run"),
    name: asString(rec.name, "question"),
    request: (rec.request ?? {}) as WorkflowQuestion["request"],
    ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
    askedAt: asString(rec.askedAt ?? rec.asked_at, nowIso),
    thread: threadId !== null ? { threadId, environmentId } : null,
  };
}

export function mapWorkflowSummary(raw: unknown): WorkflowSummary {
  const rec = asRecord(raw);
  const asks = asArray(rec.asks)
    .map((item) => {
      const a = asRecord(item);
      const kind = asString(a.kind);
      const label = asString(a.label);
      return kind !== "" ? { kind, label: label || kind } : null;
    })
    .filter((item): item is { readonly kind: string; readonly label: string } => item !== null);
  return {
    name: asString(rec.name, "workflow"),
    version: asNumber(rec.version, 1),
    triggers: asArray(rec.triggers)
      .map((t) => asString(t))
      .filter((t) => t.length > 0),
    ...(asks.length > 0 ? { asks } : {}),
  };
}

export function mapWorkflowReference(raw: unknown): WorkflowRunReference {
  const rec = asRecord(raw);
  return {
    kind: asString(rec.kind, "url"),
    key: asString(rec.key),
    address: (rec.address ?? null) as WorkflowRunReference["address"],
    title: asString(rec.title),
    url: typeof rec.url === "string" ? rec.url : null,
    state: typeof rec.state === "string" ? rec.state : null,
    steps: asArray(rec.steps)
      .map((s) => asString(s))
      .filter((s) => s.length > 0),
    origin: rec.origin === "trigger" ? "trigger" : "step",
  };
}

export function mapWorkflowProblems(raw: unknown): ReadonlyArray<WorkflowDefinitionProblem> {
  return asArray(raw).map((item) => {
    const rec = asRecord(item);
    return {
      message: asString(rec.message, "Workflow definition error"),
      ...(typeof rec.file === "string" ? { file: rec.file } : {}),
      ...(typeof rec.line === "number" && Number.isFinite(rec.line) ? { line: rec.line } : {}),
    };
  });
}

export function mapWorkflowDefinitionFiles(raw: Record<string, unknown>): WorkflowDefinitionFiles {
  return {
    directory: asString(raw.directory, ".falq/workflows"),
    single: raw.single === true,
    files: asArray(raw.files).map((f) => {
      const rec = asRecord(f);
      return {
        name: asString(rec.name, "workflow.ts"),
        source: asString(rec.source ?? rec.content),
        workflows: asArray(rec.workflows)
          .map((w) => asString(w))
          .filter((w) => w.length > 0),
        problems: mapWorkflowProblems(rec.problems),
      };
    }),
    problems: mapWorkflowProblems(raw.problems),
    revision: asNumber(raw.revision, 1),
    problem: typeof raw.problem === "string" && raw.problem.trim() !== "" ? raw.problem : null,
  };
}

export function mapWorkflowCounts(raw: Record<string, unknown>): WorkflowCounts {
  return {
    needsYou: asNumber(raw.needsYou ?? raw.needs_you, 0),
    active: asNumber(raw.active, 0),
    total: asNumber(raw.total, 0),
  };
}

export function mapWorkflowRunsChange(
  delta: FalqWorkflowRunsChangedEvent,
  nowIso: string,
): WorkflowRunsChange {
  return {
    _tag: "changed",
    runs: delta.runs.map((r) => mapWorkflowRun(r, nowIso)),
    removed: [...delta.removed],
    questions: delta.questions.map((q) => mapWorkflowQuestion(q, nowIso)),
    closed: delta.closed.map((c) => ({ runId: c.runId, name: c.name })),
    ...(delta.unlisted !== undefined ? { unlisted: delta.unlisted } : {}),
  };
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
    const defRec =
      raw.definition !== null &&
      raw.definition !== undefined &&
      typeof raw.definition === "object" &&
      !Array.isArray(raw.definition)
        ? asRecord(raw.definition)
        : null;
    const unlisted = mapUnlisted(raw.unlisted);
    const snapshot: WorkflowRunsSnapshot = {
      workflows: asArray(raw.workflows).map(mapWorkflowSummary),
      runs: asArray(raw.runs).map((r) => mapWorkflowRun(r, nowIso)),
      questions: asArray(raw.questions).map((q) => mapWorkflowQuestion(q, nowIso)),
      ...(defRec !== null
        ? {
            definition: {
              revision: asNumber(defRec.revision, 1),
              problem:
                typeof defRec.problem === "string" && defRec.problem.trim() !== ""
                  ? defRec.problem
                  : null,
            },
          }
        : {}),
      ...(unlisted !== undefined ? { unlisted } : {}),
    };
    return snapshot;
  });

  const loadCounts = Effect.fnUntraced(function* () {
    const raw = yield* client.workflowsCounts();
    return mapWorkflowCounts(raw);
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
    [WS_METHODS.workflowsSubscribe]: (input) =>
      Stream.unwrap(
        loadSnapshot().pipe(
          Effect.map((initial) =>
            listening<WorkflowRunsUpdate>((emit) => {
              let current: WorkflowRunsSnapshot = initial;
              emit(initial);
              const onSnapshot = (snap: WorkflowRunsSnapshot) => {
                current = snap;
                emit(snap);
              };
              snapshotListeners.add(onSnapshot);
              const stopWs = store.listenWorkflowRunsChanged((delta) => {
                const nowIso = new Date(store.now()).toISOString();
                const change = mapWorkflowRunsChange(delta, nowIso);
                current = applyWorkflowRunsUpdate(current, change);
                if (input.changes === true) {
                  emit(change);
                } else {
                  emit(current);
                }
              });
              return () => {
                snapshotListeners.delete(onSnapshot);
                stopWs();
              };
            }),
          ),
          Effect.orElseSucceed(() =>
            Stream.succeed<WorkflowRunsUpdate>({ workflows: [], runs: [], questions: [] }),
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
              const stopWs = store.listenWorkflowRunsChanged((delta) => {
                if (delta.counts !== null) {
                  emit(delta.counts);
                }
              });
              return () => {
                countListeners.delete(emit);
                stopWs();
              };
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
            run: mapWorkflowRun(raw.run ?? raw, nowIso),
            steps: asArray(raw.steps).map((s) => mapWorkflowStep(s, nowIso)),
            references: asArray(raw.references).map(mapWorkflowReference),
            ...(Array.isArray(raw.questions)
              ? { questions: raw.questions.map((q) => mapWorkflowQuestion(q, nowIso)) }
              : {}),
            ...(Array.isArray(raw.children)
              ? { children: raw.children.map((c) => mapWorkflowRun(c, nowIso)) }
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
              runs: asArray(raw.runs).map((r) => mapWorkflowRun(r, nowIso)),
              questions: asArray(raw.questions).map((q) => mapWorkflowQuestion(q, nowIso)),
            };
          }),
          Effect.mapError(workflowErr),
        ),

    [WS_METHODS.workflowsAnswer]: Effect.fnUntraced(function* (input) {
      yield* client
        .workflowAnswer(input.runId, {
          name: input.name,
          choice: input.choice,
          answer: input.choice,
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
      const unsafeFlag =
        "unsafe" in input && typeof (input as { readonly unsafe?: unknown }).unsafe === "boolean"
          ? (input as { readonly unsafe: boolean }).unsafe
          : undefined;
      yield* client
        .workflowCancel(input.runId, {
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(unsafeFlag !== undefined ? { unsafe: unsafeFlag } : {}),
        })
        .pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),

    [WS_METHODS.workflowsGetDefinition]: () =>
      client.workflowDefinitions().pipe(Effect.map(mapWorkflowDefinitionFiles)),

    [WS_METHODS.workflowsSaveDefinition]: Effect.fnUntraced(function* (input) {
      const raw = yield* client.workflowSaveDefinition(input);
      yield* broadcastRefresh();
      const result: WorkflowDefinitionChangeResult = {
        changed: raw.changed !== false,
        problems: mapWorkflowProblems(raw.problems),
      };
      return result;
    }),

    [WS_METHODS.workflowsDeleteDefinition]: Effect.fnUntraced(function* ({ name }) {
      const raw = yield* client.workflowDeleteDefinition(name);
      yield* broadcastRefresh();
      const result: WorkflowDefinitionChangeResult = {
        changed: raw.changed !== false,
        problems: mapWorkflowProblems(raw.problems),
      };
      return result;
    }),
  };
}
