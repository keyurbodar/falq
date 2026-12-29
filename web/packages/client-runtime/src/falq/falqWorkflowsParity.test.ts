/**
 * Workflow Phase 2C parity tests:
 * - Rich Effect-v4 / T3 WorkflowRun, WorkflowStep, WorkflowQuestion, WorkflowCounts,
 *   WorkflowDefinitionFiles (with line-numbered problems), and unsafe cancel.
 * - Live `/ws` `workflow_runs_changed` incremental delta streaming (`WorkflowRunsChange` +
 *   `applyWorkflowRunsUpdate`) with zero HTTP polling.
 * - Upgraded `routines.ts` & `client.ts` round-trip for `interval`, `fixed_time`+`weekdays`,
 *   `once`, `guardCommand`, `sessionMode`, circuit-breaker state, and webhook filters /
 *   `replayKey` / `coalesceKey` / `maxDeliveryAgeMinutes` / custom HMAC `signature`.
 */
import { ProjectId, ScheduledTaskId, ThreadId } from "@falq/contracts/baseSchemas";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  applyWorkflowRunsUpdate,
  type WorkflowCounts,
  type WorkflowRunsSnapshot,
  type WorkflowRunsUpdate,
} from "@falq/contracts/workflow";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { makeFalqClient } from "./client.ts";
import { falqDescriptor, falqModelSelection } from "./mapping.ts";
import { falqScheduledTask, routineHandlers } from "./routines.ts";
import { FalqStore } from "./store.ts";
import { decodeFalqEvent, type FalqRoutine, parseFalqRoutine, parseFalqWebhooks } from "./wire.ts";
import {
  mapWorkflowDefinitionFiles,
  mapWorkflowQuestion,
  mapWorkflowRun,
  mapWorkflowStep,
  workflowHandlers,
} from "./workflows.ts";

interface CapturedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body: unknown;
}

function makeMockContext(
  responder: (req: CapturedRequest) => { readonly status?: number; readonly body: unknown } | undefined,
  nowMs = 1_760_000_000_000,
) {
  const requests: Array<CapturedRequest> = [];
  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString(), "http://falq.test");
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const captured: CapturedRequest = { method, pathname: url.pathname, body };
    requests.push(captured);
    const reply = responder(captured);
    if (reply === undefined) {
      return new Response(JSON.stringify({ ok: false, error: `unmocked ${method} ${url.pathname}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };

  const client = makeFalqClient({ httpBaseUrl: "http://falq.test", fetch: fetchMock });
  const descriptor = falqDescriptor("http://falq.test", {
    status: "ok",
    engine: "falq",
    version: "1.0.0",
    environment_id: "env-test",
    hostname: "falq-host",
    os: "linux",
  });
  const store = new FalqStore(descriptor, () => nowMs);
  store.setProject({
    id: "proj-1",
    name: "Falq",
    cwd: "/repo/falq",
    machine_id: "local",
    setup_script: "",
    created_at: nowMs,
    updated_at: nowMs,
    default_model: "claude-opus-4-6",
    default_harness: "claude",
  });
  store.setThread({
    id: "thr-1",
    title: "Routine thread",
    cwd: "/repo/falq",
    model: "claude-opus-4-6",
    harness: "claude",
    machine_id: "local",
    interaction_mode: "default",
    runtime_mode: "full-access",
    status: "idle",
    brief: "",
    provider_session_ids_json: "{}",
    created_at: nowMs,
    updated_at: nowMs,
    pinned: false,
    archived: false,
    settled: false,
    snoozed_until_ms: 0,
    unread: false,
    tags_json: "[]",
  });
  return { client, store, requests };
}

describe("Workflow Phase 2C: Effect-v4 / T3 Workflow & Routine Parity", () => {
  it("maps rich WorkflowRun, WorkflowStep, WorkflowQuestion, and WorkflowDefinitionFiles fields", () => {
    const nowIso = "2026-04-01T12:00:00.000Z";
    const run = mapWorkflowRun(
      {
        runId: "run-child-1",
        workflow: "release-pipeline",
        version: 3,
        title: "Release v2.4.0",
        status: "paused",
        detail: "Waiting for deploy slot",
        result: { stage: "canary" },
        pauses: 2,
        retired: true,
        resumesAt: "2026-04-01T12:15:00.000Z",
        parentRunId: "run-parent-0",
        parentStep: "sub-release",
        tags: ["prod", "canary"],
        subject: {
          kind: "pullRequest",
          key: "falq/falq#42",
          address: { host: "github.com", owner: "falq", repo: "falq", number: 42 },
          title: "Ship Phase 2C",
          url: "https://github.com/falq/falq/pull/42",
        },
        progress: {
          done: 3,
          failed: 1,
          step: {
            name: "deploy-queue",
            kind: "queue",
            status: "running",
            startedAt: "2026-04-01T11:58:00.000Z",
          },
        },
        startedAt: "2026-04-01T11:50:00.000Z",
        updatedAt: nowIso,
        endedAt: null,
      },
      nowIso,
    );

    expect(run.runId).toBe("run-child-1");
    expect(run.pauses).toBe(2);
    expect(run.retired).toBe(true);
    expect(run.resumesAt).toBe("2026-04-01T12:15:00.000Z");
    expect(run.parentRunId).toBe("run-parent-0");
    expect(run.parentStep).toBe("sub-release");
    expect(run.tags).toEqual(["prod", "canary"]);
    expect(run.subject?.kind).toBe("pullRequest");
    expect(run.subject?.title).toBe("Ship Phase 2C");
    expect(run.progress).toEqual({
      done: 3,
      failed: 1,
      step: {
        name: "deploy-queue",
        kind: "queue",
        status: "running",
        startedAt: "2026-04-01T11:58:00.000Z",
      },
    });

    const queueStep = mapWorkflowStep(
      {
        name: "deploy-queue",
        kind: "queue",
        status: "running",
        attempts: 1,
        ahead: 4,
        detail: "pool:prod-deploy",
        startedAt: nowIso,
        endedAt: null,
      },
      nowIso,
    );
    expect(queueStep.kind).toBe("queue");
    expect(queueStep.ahead).toBe(4);

    const agentStep = mapWorkflowStep(
      {
        name: "review-diff",
        kind: "agent",
        status: "completed",
        attempts: 2,
        threadId: "thr-review-9",
        environmentId: "env-remote-1",
        said: "All checks green and diff looks clean.",
        result: { approved: true },
        startedAt: "2026-04-01T11:51:00.000Z",
        endedAt: "2026-04-01T11:55:00.000Z",
      },
      nowIso,
    );
    expect(agentStep.kind).toBe("agent");
    expect(agentStep.threadId).toBe("thr-review-9");
    expect(agentStep.environmentId).toBe("env-remote-1");
    expect(agentStep.said).toBe("All checks green and diff looks clean.");
    expect(agentStep.attempts).toBe(2);

    const sleepStep = mapWorkflowStep(
      {
        name: "cooldown",
        kind: "sleep",
        status: "running",
        attempts: 1,
        detail: "2026-04-01T12:15:00.000Z",
        startedAt: nowIso,
        endedAt: null,
      },
      nowIso,
    );
    expect(sleepStep.kind).toBe("sleep");
    expect(sleepStep.detail).toBe("2026-04-01T12:15:00.000Z");

    const question = mapWorkflowQuestion(
      {
        runId: "run-child-1",
        name: "approve-prod",
        kind: "approval",
        request: { title: "Promote canary?", choices: ["approve", "rollback"] },
        askedAt: nowIso,
        thread: { threadId: "thr-review-9", environmentId: null },
      },
      nowIso,
    );
    expect(question.kind).toBe("approval");
    expect(question.thread).toEqual({ threadId: "thr-review-9", environmentId: null });

    const defs = mapWorkflowDefinitionFiles({
      directory: ".falq/workflows",
      single: false,
      revision: 7,
      problem: "Syntax error in release.ts",
      problems: [{ message: "Duplicate workflow name 'release'", file: "release.ts", line: 12 }],
      files: [
        {
          name: "release.ts",
          source: "export default defineWorkflow(...)",
          workflows: ["release@3"],
          problems: [{ message: "Unexpected token", file: "release.ts", line: 42 }],
        },
      ],
    });
    expect(defs.revision).toBe(7);
    expect(defs.problem).toBe("Syntax error in release.ts");
    expect(defs.problems).toEqual([
      { message: "Duplicate workflow name 'release'", file: "release.ts", line: 12 },
    ]);
    expect(defs.files[0]?.problems).toEqual([
      { message: "Unexpected token", file: "release.ts", line: 42 },
    ]);
  });

  it.live("streams live /ws workflow_runs_changed incremental deltas with zero polling", () =>
    Effect.gen(function* () {
      let listCalls = 0;
      let countCalls = 0;
      const { client, store, requests } = makeMockContext((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/workflows") {
          listCalls += 1;
          return {
            body: {
              ok: true,
              workflows: [
                {
                  name: "deploy",
                  version: 2,
                  triggers: ["every 1h", "webhook push"],
                  asks: [{ kind: "approval", label: "Approval" }],
                },
              ],
              runs: [
                {
                  runId: "run-old",
                  workflow: "deploy",
                  version: 2,
                  title: "Old run",
                  status: "completed",
                  startedAt: "2026-04-01T10:00:00.000Z",
                  updatedAt: "2026-04-01T10:05:00.000Z",
                  endedAt: "2026-04-01T10:05:00.000Z",
                },
                {
                  runId: "run-1",
                  workflow: "deploy",
                  version: 2,
                  title: "Deploy #1",
                  status: "running",
                  startedAt: "2026-04-01T11:00:00.000Z",
                  updatedAt: "2026-04-01T11:01:00.000Z",
                  endedAt: null,
                },
              ],
              questions: [],
              counts: { needsYou: 0, active: 1, total: 2 },
              definition: { revision: 4, problem: null },
            },
          };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/workflows/counts") {
          countCalls += 1;
          return { body: { ok: true, needsYou: 0, active: 1, total: 2 } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/workflows/run-1/cancel") {
          return { body: { ok: true, run: { runId: "run-1", status: "cancelled" } } };
        }
        if (req.method === "PUT" && req.pathname === "/api/v1/workflows/definitions/deploy.ts") {
          return {
            body: {
              ok: true,
              changed: true,
              problems: [{ message: "Warning on line 5", file: "deploy.ts", line: 5 }],
            },
          };
        }
        return undefined;
      });

      const handlers = workflowHandlers({ client, store });
      const subscribe = handlers[WS_METHODS.workflowsSubscribe]!;
      const countsSub = handlers[WS_METHODS.workflowsCounts]!;

      // Collect initial snapshot + 1 live incremental delta on `changes: true`
      const updatesFiber = yield* subscribe({ changes: true }).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      const countsFiber = yield* countsSub({}).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );

      // Give initial subscriptions a tick to attach before pushing live WS delta
      yield* Effect.sleep("25 millis");

      const wsEvent = decodeFalqEvent("workflow_runs_changed", {
        runs: [
          {
            runId: "run-1",
            workflow: "deploy",
            version: 2,
            title: "Deploy #1",
            status: "waiting",
            detail: "Awaiting approval",
            pauses: 1,
            resumesAt: "2026-04-01T12:30:00.000Z",
            tags: ["prod"],
            progress: {
              done: 1,
              failed: 0,
              step: {
                name: "approve",
                kind: "ask",
                status: "running",
                startedAt: "2026-04-01T11:02:00.000Z",
              },
            },
            startedAt: "2026-04-01T11:00:00.000Z",
            updatedAt: "2026-04-01T11:02:00.000Z",
            endedAt: null,
          },
        ],
        removed: ["run-old"],
        questions: [
          {
            runId: "run-1",
            name: "approve",
            request: { title: "Approve deploy?" },
            kind: "approval",
            askedAt: "2026-04-01T11:02:00.000Z",
            thread: { threadId: "thr-1", environmentId: null },
          },
        ],
        closed: [],
        counts: { needsYou: 1, active: 1, total: 2 },
      });
      expect(wsEvent).not.toBeNull();
      store.applyEvent(wsEvent!, { epoch: "ep-1", offset: 10 });

      const updates: ReadonlyArray<WorkflowRunsUpdate> = yield* Fiber.join(updatesFiber);
      const countFrames: ReadonlyArray<WorkflowCounts> = yield* Fiber.join(countsFiber);

      // Zero extra HTTP polling occurred!
      expect(listCalls).toBe(1);
      expect(countCalls).toBe(1);

      expect(updates).toHaveLength(2);
      const initial = updates[0] as WorkflowRunsSnapshot;
      const delta = updates[1]!;
      expect("_tag" in initial).toBe(false);
      expect(initial.definition).toEqual({ revision: 4, problem: null });
      expect(initial.workflows[0]?.asks).toEqual([{ kind: "approval", label: "Approval" }]);

      expect("_tag" in delta && delta._tag === "changed").toBe(true);
      const merged = applyWorkflowRunsUpdate(initial, delta);
      expect(merged.runs.map((r) => r.runId)).toEqual(["run-1"]);
      expect(merged.runs[0]?.status).toBe("waiting");
      expect(merged.runs[0]?.pauses).toBe(1);
      expect(merged.runs[0]?.tags).toEqual(["prod"]);
      expect(merged.runs[0]?.progress?.step?.name).toBe("approve");
      expect(merged.questions).toHaveLength(1);
      expect(merged.questions[0]?.name).toBe("approve");

      expect(countFrames).toEqual([
        { needsYou: 0, active: 1, total: 2 },
        { needsYou: 1, active: 1, total: 2 },
      ]);

      // Verify unsafe cancel & PUT /api/v1/workflows/definitions/{name}
      yield* client.workflowCancel("run-1", { reason: "force stop", unsafe: true });
      const cancelReq = requests.find(
        (r) => r.method === "POST" && r.pathname === "/api/v1/workflows/run-1/cancel",
      );
      expect(cancelReq?.body).toEqual({ reason: "force stop", unsafe: true });

      const saveDef = yield* handlers[WS_METHODS.workflowsSaveDefinition]!({
        name: "deploy.ts",
        source: "export default {}",
      });
      expect(saveDef.changed).toBe(true);
      expect(saveDef.problems).toEqual([
        { message: "Warning on line 5", file: "deploy.ts", line: 5 },
      ]);
      const putReq = requests.find(
        (r) => r.method === "PUT" && r.pathname === "/api/v1/workflows/definitions/deploy.ts",
      );
      expect(putReq).toBeDefined();
    }),
  );

  it.live(
    "round-trips routines for interval, fixed_time+weekdays, once, guardCommand, sessionMode, circuit-breaker, and webhook filters+dedupe+signature",
    () =>
      Effect.gen(function* () {
        const stored = new Map<string, Record<string, unknown>>();
        const { client, store, requests } = makeMockContext((req) => {
          if (req.method === "GET" && req.pathname === "/api/v1/routines") {
            return { body: { routines: [...stored.values()] } };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/routines") {
            const row = req.body as Record<string, unknown>;
            stored.set(String(row.id), row);
            return { body: { ok: true } };
          }
          if (req.method === "PATCH" && req.pathname === "/api/v1/threads/thr-1") {
            return { body: { ok: true } };
          }
          if (req.method === "GET" && req.pathname === "/api/v1/webhooks") {
            return {
              body: {
                webhooks: [
                  {
                    id: "wh-1",
                    name: "GitHub PR Hook",
                    prompt: "Review {{body.pull_request.title}}",
                    thread_id: "thr-1",
                    enabled: true,
                    updated_at: 1_760_000_000_000,
                    path: "/api/v1/webhooks/wh-1",
                    has_secret: true,
                    filters: [
                      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
                      { path: "body.action", op: "in", values: ["opened", "synchronize"] },
                    ],
                    dedupe: {
                      replayKey: "{{headers.x-github-delivery}}",
                      coalesceKey: "{{body.pull_request.id}}",
                      coalesceWindowSeconds: 180,
                    },
                    maxDeliveryAgeMinutes: 60,
                    signature: {
                      header: "x-hub-signature-256",
                      encoding: "hex",
                      prefix: "sha256=",
                    },
                  },
                ],
              },
            };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/webhooks") {
            return { body: { ok: true } };
          }
          return undefined;
        });

        const handlers = routineHandlers({
          client,
          store,
          requestTurn: () => Effect.void,
          ensureThread: () => Effect.void,
          ensureTerminal: () => Effect.void,
        } as unknown as Parameters<typeof routineHandlers>[0]);
        const upsert = handlers[WS_METHODS.scheduledTasksUpsert]!;
        const setEnabled = handlers[WS_METHODS.scheduledTasksSetEnabled]!;

        const baseInput = {
          projectId: ProjectId.make("proj-1"),
          threadId: ThreadId.make("thr-1"),
          workspaceStrategy: { type: "root" as const },
          modelSelection: falqModelSelection("claude", "claude-opus-4-6"),
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          enabled: true,
        };

        // 1. Interval + guardCommand + fresh sessionMode
        const intervalRes = yield* upsert({
          ...baseInput,
          id: ScheduledTaskId.make("rt-interval"),
          title: "Hourly Health Check",
          prompt: "Check service health",
          schedule: { type: "interval", everyMs: 3_600_000 },
          gateScript: "test -f /tmp/ready",
          threadMode: "fresh_session",
        });
        expect(intervalRes.task.schedule).toEqual({ type: "interval", everyMs: 3_600_000 });
        expect(intervalRes.task.gateScript).toBe("test -f /tmp/ready");
        expect(intervalRes.task.threadMode).toBe("fresh_session");
        expect(stored.get("rt-interval")?.guardCommand).toBe("test -f /tmp/ready");
        expect(stored.get("rt-interval")?.sessionMode).toBe("fresh");

        // 2. Fixed time + weekdays
        const fixedRes = yield* upsert({
          ...baseInput,
          id: ScheduledTaskId.make("rt-fixed"),
          title: "Weekday Standup",
          prompt: "Summarize yesterday",
          schedule: { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 2, 3, 4, 5] },
          threadMode: "continue",
        });
        expect(fixedRes.task.schedule).toEqual({
          type: "fixed_time",
          timeOfDay: "09:30",
          weekdays: [1, 2, 3, 4, 5],
        });
        expect(fixedRes.task.threadMode).toBe("continue");
        expect(stored.get("rt-fixed")?.sessionMode).toBe("reuse");

        // 3. Once schedule
        const onceAt = "2026-05-01T15:00:00.000Z";
        const onceRes = yield* upsert({
          ...baseInput,
          id: ScheduledTaskId.make("rt-once"),
          title: "One-off Migration",
          prompt: "Run migration",
          schedule: { type: "once", runAt: onceAt },
        });
        expect(onceRes.task.schedule).toEqual({ type: "once", runAt: onceAt });

        // 4. Webhook with filters + dedupe (replayKey + coalesceKey) + maxDeliveryAgeMinutes + HMAC signature
        const webhookRes = yield* upsert({
          ...baseInput,
          id: ScheduledTaskId.make("rt-webhook"),
          title: "GitHub Webhook",
          prompt: "Inspect {{body.action}}",
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "whsec_test_123",
            },
            maxDeliveryAgeMinutes: 45,
            dedupe: {
              replayKey: "{{headers.x-github-delivery}}",
              coalesceKey: "{{body.pull_request.id}}",
              coalesceWindowSeconds: 120,
            },
            filters: [
              { path: "headers.x-github-event", op: "equals", value: "pull_request" },
              { path: "body.action", op: "in", value: ["opened", "reopened"] },
              { path: "body.pull_request.draft", op: "exists" },
            ],
          },
        });
        expect(webhookRes.task.schedule).toEqual({
          type: "webhook",
          signature: {
            header: "x-hub-signature-256",
            encoding: "hex",
            prefix: "sha256=",
          },
          maxDeliveryAgeMinutes: 45,
          dedupe: {
            replayKey: "{{headers.x-github-delivery}}",
            coalesceKey: "{{body.pull_request.id}}",
            coalesceWindowSeconds: 120,
          },
          filters: [
            { path: "headers.x-github-event", op: "equals", value: "pull_request" },
            { path: "body.action", op: "in", value: ["opened", "reopened"] },
            { path: "body.pull_request.draft", op: "exists" },
          ],
        });
        expect(webhookRes.task.webhook).toEqual({
          path: "/api/v1/webhooks/rt-webhook",
          url: null,
          hasSecret: true,
        });

        // 5. Circuit-breaker state decoding & recovery on re-enable
        const trippedRow: FalqRoutine = parseFalqRoutine({
          id: "rt-breaker",
          name: "Tripped Routine",
          schedule: "every:15m",
          machine_id: "local",
          prompt: "Check alerts",
          last_hash: "",
          enabled: true,
          consecutiveFailures: 5,
          maxFailures: 5,
          breakerOpen: true,
          missedPolicy: "run_once",
          notifyPolicy: "on_change",
          nextRunAt: "2026-04-01T13:00:00.000Z",
          updated_at: 1_760_000_000_000,
          watch_cmd: "",
          thread_id: "thr-1",
          timezone_offset_min: 0,
          last_output: "503 upstream timeout",
        });
        expect(trippedRow.breaker_open).toBe(true);
        expect(trippedRow.max_failures).toBe(5);
        expect(trippedRow.missed_policy).toBe("run_once");
        expect(trippedRow.notify_policy).toBe("on_change");
        const trippedTask = falqScheduledTask(store, trippedRow);
        expect(trippedTask?.lastRunStatus).toBe("failed");
        expect(trippedTask?.lastRunError).toBe("503 upstream timeout");
        expect(trippedTask?.nextRunAt).toBeNull();

        stored.set("rt-breaker", trippedRow as unknown as Record<string, unknown>);
        const recovered = yield* setEnabled({
          id: ScheduledTaskId.make("rt-breaker"),
          enabled: true,
        });
        expect(recovered.task.lastRunStatus).toBe("never");
        expect(recovered.task.nextRunAt).not.toBeNull();

        // 6. Client `/api/v1/webhooks` decoding
        const hooks = yield* client.webhooks;
        expect(hooks.webhooks).toHaveLength(1);
        expect(hooks.webhooks[0]?.dedupe?.replayKey).toBe("{{headers.x-github-delivery}}");
        expect(hooks.webhooks[0]?.dedupe?.coalesceKey).toBe("{{body.pull_request.id}}");
        expect(hooks.webhooks[0]?.filters?.[1]?.values).toEqual(["opened", "synchronize"]);
        expect(hooks.webhooks[0]?.signature?.encoding).toBe("hex");
        expect(parseFalqWebhooks({ webhooks: hooks.webhooks }).webhooks).toHaveLength(1);
        expect(requests.some((r) => r.pathname === "/api/v1/webhooks")).toBe(true);
      }),
  );
});
