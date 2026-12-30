/** Workflows RPC handlers over `/api/v1/workflows*` with live `/ws` `workflow_runs_changed` deltas. */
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
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { asArray, asNumber, asRecord, asString } from "./coerce.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import type { FalqWorkflowRunsChangedEvent } from "./wire.ts";

type WorkflowRunsChange = Extract<WorkflowRunsUpdate, { readonly _tag: "changed" }>;

const VALID_RUN_STATUSES = new Set(["running", "waiting", "paused", "completed", "stopped", "skipped", "cancelled"]);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const nullStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const nonEmptyStrs = (v: unknown) => asArray(v).map((x) => asString(x)).filter((x) => x.length > 0);
const mapRunStatus = (raw: unknown): WorkflowRunStatus => {
  const s = asString(raw, "running");
  return VALID_RUN_STATUSES.has(s) ? (s as WorkflowRunStatus) : "running";
};

function mapSubject(raw: unknown): WorkflowRunSubject | undefined {
  if (!isObj(raw)) return undefined;
  const kind = asString(raw.kind);
  const key = asString(raw.key);
  if (kind === "" && key === "") return undefined;
  return { kind, key, address: (raw.address ?? null) as WorkflowRunSubject["address"], title: asString(raw.title), url: nullStr(raw.url) };
}

function mapProgress(raw: unknown, nowIso: string): WorkflowRunProgress | undefined {
  if (!isObj(raw)) return undefined;
  const stepRec = isObj(raw.step) ? raw.step : null;
  return {
    done: asNumber(raw.done, 0),
    failed: asNumber(raw.failed, 0),
    step: stepRec
      ? { name: asString(stepRec.name, "step"), kind: asString(stepRec.kind, "step"), status: asString(stepRec.status, "running"), startedAt: asString(stepRec.startedAt ?? stepRec.started_at, nowIso) }
      : null,
  };
}

const mapUnlisted = (raw: unknown): WorkflowRunsUnlisted | undefined =>
  isObj(raw) ? { runs: asNumber(raw.runs, 0), questions: asNumber(raw.questions, 0) } : undefined;

export function mapWorkflowRun(raw: unknown, nowIso: string): WorkflowRun {
  const r = asRecord(raw);
  const tags = asArray(r.tags).filter((t): t is string => typeof t === "string" && t.length > 0);
  const subject = mapSubject(r.subject);
  const progress = mapProgress(r.progress, nowIso);
  return {
    runId: asString(r.runId ?? r.run_id ?? r.id, "run"),
    workflow: asString(r.workflow ?? r.name, "workflow"),
    version: asNumber(r.version, 1),
    title: asString(r.title ?? r.workflow, "Workflow run"),
    status: mapRunStatus(r.status),
    detail: nullStr(r.detail),
    result: r.result !== undefined ? (r.result as WorkflowRun["result"]) : null,
    pauses: asNumber(r.pauses, 0),
    retired: r.retired === true,
    resumesAt: nullStr(r.resumesAt ?? r.resumes_at),
    parentRunId: nullStr(r.parentRunId ?? r.parent_run_id),
    parentStep: nullStr(r.parentStep ?? r.parent_step),
    ...(tags.length > 0 ? { tags } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(progress !== undefined ? { progress } : {}),
    startedAt: asString(r.startedAt ?? r.started_at, nowIso),
    updatedAt: asString(r.updatedAt ?? r.updated_at, nowIso),
    endedAt: nullStr(r.endedAt ?? r.ended_at),
  };
}

export function mapWorkflowStep(raw: unknown, nowIso: string): WorkflowStep {
  const r = asRecord(raw);
  const kr = asString(r.kind, "step");
  const kind: WorkflowStep["kind"] = kr === "wait" || kr === "agent" || kr === "ask" || kr === "sleep" || kr === "queue" ? kr : "step";
  const sr = asString(r.status, "completed");
  const status: WorkflowStep["status"] = sr === "running" || sr === "failed" ? sr : "completed";
  return {
    name: asString(r.name, "step"),
    kind,
    status,
    attempts: asNumber(r.attempts, 1),
    detail: nullStr(r.detail),
    threadId: nullStr(r.threadId ?? r.thread_id),
    environmentId: nullStr(r.environmentId ?? r.environment_id),
    result: r.result !== undefined ? (r.result as WorkflowStep["result"]) : null,
    said: nullStr(r.said),
    ...(typeof r.ahead === "number" && Number.isFinite(r.ahead) ? { ahead: r.ahead } : {}),
    startedAt: asString(r.startedAt ?? r.started_at, nowIso),
    endedAt: nullStr(r.endedAt ?? r.ended_at),
  };
}

export function mapWorkflowQuestion(raw: unknown, nowIso: string): WorkflowQuestion {
  const r = asRecord(raw);
  const tr = isObj(r.thread) ? r.thread : null;
  const threadId = tr ? nullStr(tr.threadId ?? tr.thread_id) : null;
  const environmentId = tr ? nullStr(tr.environmentId ?? tr.environment_id) : null;
  return {
    runId: asString(r.runId ?? r.run_id, "run"),
    name: asString(r.name, "question"),
    request: (r.request ?? {}) as WorkflowQuestion["request"],
    ...(typeof r.kind === "string" ? { kind: r.kind } : {}),
    askedAt: asString(r.askedAt ?? r.asked_at, nowIso),
    thread: threadId !== null ? { threadId, environmentId } : null,
  };
}

export function mapWorkflowSummary(raw: unknown): WorkflowSummary {
  const r = asRecord(raw);
  const asks = asArray(r.asks).flatMap((item) => {
    const a = asRecord(item);
    const kind = asString(a.kind);
    return kind !== "" ? [{ kind, label: asString(a.label) || kind }] : [];
  });
  return { name: asString(r.name, "workflow"), version: asNumber(r.version, 1), triggers: nonEmptyStrs(r.triggers), ...(asks.length > 0 ? { asks } : {}) };
}

export function mapWorkflowReference(raw: unknown): WorkflowRunReference {
  const r = asRecord(raw);
  return {
    kind: asString(r.kind, "url"),
    key: asString(r.key),
    address: (r.address ?? null) as WorkflowRunReference["address"],
    title: asString(r.title),
    url: nullStr(r.url),
    state: nullStr(r.state),
    steps: nonEmptyStrs(r.steps),
    origin: r.origin === "trigger" ? "trigger" : "step",
  };
}

export const mapWorkflowProblems = (raw: unknown): ReadonlyArray<WorkflowDefinitionProblem> =>
  asArray(raw).map((item) => {
    const r = asRecord(item);
    return {
      message: asString(r.message, "Workflow definition error"),
      ...(typeof r.file === "string" ? { file: r.file } : {}),
      ...(typeof r.line === "number" && Number.isFinite(r.line) ? { line: r.line } : {}),
    };
  });

export const mapWorkflowDefinitionFiles = (raw: Record<string, unknown>): WorkflowDefinitionFiles => ({
  directory: asString(raw.directory, ".falq/workflows"),
  single: raw.single === true,
  files: asArray(raw.files).map((f) => {
    const r = asRecord(f);
    return { name: asString(r.name, "workflow.ts"), source: asString(r.source ?? r.content), workflows: nonEmptyStrs(r.workflows), problems: mapWorkflowProblems(r.problems) };
  }),
  problems: mapWorkflowProblems(raw.problems),
  revision: asNumber(raw.revision, 1),
  problem: typeof raw.problem === "string" && raw.problem.trim() !== "" ? raw.problem : null,
});

export const mapWorkflowCounts = (raw: Record<string, unknown>): WorkflowCounts => ({
  needsYou: asNumber(raw.needsYou ?? raw.needs_you, 0),
  active: asNumber(raw.active, 0),
  total: asNumber(raw.total, 0),
});

export const mapWorkflowRunsChange = (delta: FalqWorkflowRunsChangedEvent, nowIso: string): WorkflowRunsChange => ({
  _tag: "changed",
  runs: delta.runs.map((r) => mapWorkflowRun(r, nowIso)),
  removed: [...delta.removed],
  questions: delta.questions.map((q) => mapWorkflowQuestion(q, nowIso)),
  closed: delta.closed.map((c) => ({ runId: c.runId, name: c.name })),
  ...(delta.unlisted !== undefined ? { unlisted: delta.unlisted } : {}),
});

const workflowErr = (cause: { readonly message?: string }) =>
  new WorkflowRequestError({ message: cause.message?.trim() || "Workflow request failed." });

export function workflowHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  const snapshotListeners = new Set<(snapshot: WorkflowRunsSnapshot) => void>();
  const countListeners = new Set<(counts: WorkflowCounts) => void>();
  const nowIso = () => new Date(store.now()).toISOString();

  const loadSnapshot = Effect.fnUntraced(function* () {
    const raw = yield* client.workflowsList();
    const iso = nowIso();
    const def = isObj(raw.definition) ? raw.definition : null;
    const unlisted = mapUnlisted(raw.unlisted);
    return {
      workflows: asArray(raw.workflows).map(mapWorkflowSummary),
      runs: asArray(raw.runs).map((r) => mapWorkflowRun(r, iso)),
      questions: asArray(raw.questions).map((q) => mapWorkflowQuestion(q, iso)),
      ...(def ? { definition: { revision: asNumber(def.revision, 1), problem: typeof def.problem === "string" && def.problem.trim() !== "" ? def.problem : null } } : {}),
      ...(unlisted !== undefined ? { unlisted } : {}),
    } satisfies WorkflowRunsSnapshot;
  });

  const loadCounts = () => client.workflowsCounts().pipe(Effect.map(mapWorkflowCounts));

  const broadcastRefresh = Effect.fnUntraced(function* () {
    if (snapshotListeners.size > 0) {
      const snap = yield* loadSnapshot().pipe(Effect.option);
      if (snap._tag === "Some") for (const emit of snapshotListeners) emit(snap.value);
    }
    if (countListeners.size > 0) {
      const counts = yield* loadCounts().pipe(Effect.option);
      if (counts._tag === "Some") for (const emit of countListeners) emit(counts.value);
    }
  });

  const defMutation = (eff: Effect.Effect<Record<string, unknown>, Error>) =>
    Effect.gen(function* () {
      const raw = yield* eff;
      yield* broadcastRefresh();
      return { changed: raw.changed !== false, problems: mapWorkflowProblems(raw.problems) } satisfies WorkflowDefinitionChangeResult;
    });

  return {
    [WS_METHODS.workflowsSubscribe]: (input) =>
      Stream.unwrap(
        loadSnapshot().pipe(
          Effect.map((initial) =>
            listening<WorkflowRunsUpdate>((emit) => {
              let current: WorkflowRunsSnapshot = initial;
              emit(initial);
              const onSnapshot = (snap: WorkflowRunsSnapshot) => { current = snap; emit(snap); };
              snapshotListeners.add(onSnapshot);
              const stopWs = store.listenWorkflowRunsChanged((delta) => {
                const change = mapWorkflowRunsChange(delta, nowIso());
                current = applyWorkflowRunsUpdate(current, change);
                emit(input.changes === true ? change : current);
              });
              return () => { snapshotListeners.delete(onSnapshot); stopWs(); };
            }),
          ),
          Effect.orElseSucceed(() => Stream.succeed<WorkflowRunsUpdate>({ workflows: [], runs: [], questions: [] })),
        ),
      ),
    [WS_METHODS.workflowsCounts]: () =>
      Stream.unwrap(
        loadCounts().pipe(
          Effect.map((initial) =>
            listening<WorkflowCounts>((emit) => {
              emit(initial);
              countListeners.add(emit);
              const stopWs = store.listenWorkflowRunsChanged((delta) => { if (delta.counts !== null) emit(delta.counts); });
              return () => { countListeners.delete(emit); stopWs(); };
            }),
          ),
          Effect.orElseSucceed(() => Stream.succeed<WorkflowCounts>({ needsYou: 0, active: 0, total: 0 })),
        ),
      ),
    [WS_METHODS.workflowsGet]: ({ runId }) =>
      client.workflowGet(runId).pipe(
        Effect.map((raw): WorkflowRunDetail => {
          const iso = nowIso();
          return {
            run: mapWorkflowRun(raw.run ?? raw, iso),
            steps: asArray(raw.steps).map((s) => mapWorkflowStep(s, iso)),
            references: asArray(raw.references).map(mapWorkflowReference),
            ...(Array.isArray(raw.questions) ? { questions: raw.questions.map((q) => mapWorkflowQuestion(q, iso)) } : {}),
            ...(Array.isArray(raw.children) ? { children: raw.children.map((c) => mapWorkflowRun(c, iso)) } : {}),
          };
        }),
        Effect.mapError(workflowErr),
      ),
    [WS_METHODS.workflowsAbout]: (input) =>
      client.workflowsAbout({ subject: input.subject, ...(input.issue ? { issue: input.issue } : {}), ...(input.pullRequest ? { pullRequest: input.pullRequest } : {}) }).pipe(
        Effect.map((raw): WorkflowRunsAbout => {
          const iso = nowIso();
          return { runs: asArray(raw.runs).map((r) => mapWorkflowRun(r, iso)), questions: asArray(raw.questions).map((q) => mapWorkflowQuestion(q, iso)) };
        }),
        Effect.mapError(workflowErr),
      ),
    [WS_METHODS.workflowsAnswer]: Effect.fnUntraced(function* (input) {
      yield* client.workflowAnswer(input.runId, { name: input.name, choice: input.choice, answer: input.choice, ...(input.reason !== undefined ? { reason: input.reason } : {}) }).pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),
    [WS_METHODS.workflowsResume]: Effect.fnUntraced(function* ({ runId }) {
      yield* client.workflowResume(runId).pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),
    [WS_METHODS.workflowsCancel]: Effect.fnUntraced(function* (input) {
      const unsafeFlag = "unsafe" in input && typeof (input as { readonly unsafe?: unknown }).unsafe === "boolean" ? (input as { readonly unsafe: boolean }).unsafe : undefined;
      yield* client.workflowCancel(input.runId, { ...(input.reason !== undefined ? { reason: input.reason } : {}), ...(unsafeFlag !== undefined ? { unsafe: unsafeFlag } : {}) }).pipe(Effect.mapError(workflowErr));
      yield* broadcastRefresh();
    }),
    [WS_METHODS.workflowsGetDefinition]: () => client.workflowDefinitions().pipe(Effect.map(mapWorkflowDefinitionFiles)),
    [WS_METHODS.workflowsSaveDefinition]: (input) => defMutation(client.workflowSaveDefinition(input)),
    [WS_METHODS.workflowsDeleteDefinition]: ({ name }) => defMutation(client.workflowDeleteDefinition(name)),
  };
}
