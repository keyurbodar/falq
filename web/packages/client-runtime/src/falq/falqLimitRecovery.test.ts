import { describe, expect, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@falq/contracts/baseSchemas";
import { RUN_STOPPED_BY_USER_REASON } from "@falq/contracts/orchestrationV2";
import { ProviderInstanceId } from "@falq/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { makeFalqClient } from "./client.ts";
import { dispatchFalqCommand } from "./commands.ts";
import { projectRow, threadRow } from "./falqTestServer.ts";
import { FALQ_REASONING_OPTION, falqDescriptor } from "./mapping.ts";
import { FalqStore } from "./store.ts";
import { EARLY_INTERRUPT_DETAIL, parseUsageLimitFromText } from "./thread.ts";
import {
  decodeFalqEvent,
  parseFalqBootstrap,
  parseFalqCompactionOverrideReply,
  parseFalqLimitRecoveryReply,
} from "./wire.ts";

const DESCRIPTOR = falqDescriptor("http://127.0.0.1:8787/", {
  status: "ok",
  engine: "blood",
  version: "2.0.0",
});

function makeStore(nowMs = Date.parse("2026-12-29T10:00:00.000Z")) {
  const store = new FalqStore(DESCRIPTOR, () => nowMs);
  store.applyBootstrap(
    parseFalqBootstrap({
      epoch: "e1",
      sequence: 1,
      server_time_ms: nowMs,
      projects: [projectRow("p1", { cwd: "/repo" })],
      threads: [
        threadRow("t1", {
          cwd: "/repo",
          harness: "claude",
          model: "claude-sonnet-4-5",
          updated_at: nowMs,
        }),
      ],
      harnesses: [
        { id: "adk", driver: "builtin", binary: "", installed: true, path: "" },
        { id: "claude", driver: "acp", binary: "claude", installed: true, path: "/bin/claude" },
      ],
      models: [
        {
          id: "claude-sonnet-4-5",
          provider: "claude",
          display_name: "Claude Sonnet 4.5",
          owned_by: "claude",
          context_length: 200_000,
          reasoning_efforts: ["low", "medium", "high", "xhigh"],
        },
      ],
    }),
  );
  return store;
}

describe("parseUsageLimitFromText", () => {
  const baseMs = Date.parse("2026-12-29T10:00:00.000Z");

  it("detects Claude weekly limit and relative hours + minutes", () => {
    const parsed = parseUsageLimitFromText(
      "You've hit your weekly limit. Resets in 3h 4m.",
      baseMs,
    );
    expect(parsed).toEqual({
      isUsageLimit: true,
      errorCode: "usage_limit_reached",
      resetAt: "2026-12-29T13:04:00.000Z",
    });
  });

  it("detects relative minutes and ISO-8601 and Unix 429 timestamps", () => {
    expect(parseUsageLimitFromText("Rate limit exceeded; resets in 45m", baseMs)).toEqual({
      isUsageLimit: true,
      errorCode: "usage_limit_reached",
      resetAt: "2026-12-29T10:45:00.000Z",
    });
    expect(
      parseUsageLimitFromText("Out of usage credits until 2026-12-29T18:30:00Z", baseMs),
    ).toEqual({
      isUsageLimit: true,
      errorCode: "usage_limit_reached",
      resetAt: "2026-12-29T18:30:00.000Z",
    });
    const unixSec = Math.floor(baseMs / 1000) + 3600;
    expect(
      parseUsageLimitFromText(`HTTP 429 Too Many Requests; reset_at=${unixSec}`, baseMs),
    ).toEqual({
      isUsageLimit: true,
      errorCode: "usage_limit_reached",
      resetAt: "2026-12-29T11:00:00.000Z",
    });
  });

  it("ignores normal provider errors", () => {
    expect(parseUsageLimitFromText("TypeError: cannot read properties of undefined", baseMs)).toEqual({
      isUsageLimit: false,
      errorCode: null,
      resetAt: null,
    });
  });
});

describe("wire decoders for limitRecovery and compaction override", () => {
  it("decodes thread_limit_recovery_updated and compaction_completed interrupted", () => {
    const ev = decodeFalqEvent("thread_limit_recovery_updated", {
      thread_id: "t1",
      limit_recovery: {
        thread_id: "t1",
        run_id: "turn:t1:1",
        reset_at: "2026-12-29T13:04:00Z",
        reset_at_ms: Date.parse("2026-12-29T13:04:00Z"),
        auto_resume: true,
        snooze: false,
        scheduled_routine_id: "limit-resume:t1",
        updated_at_ms: 1234,
      },
    });
    expect(ev?.event).toBe("thread_limit_recovery_updated");
    if (ev?.event === "thread_limit_recovery_updated") {
      expect(ev.data.limit_recovery?.auto_resume).toBe(true);
      expect(ev.data.limit_recovery?.scheduled_routine_id).toBe("limit-resume:t1");
    }

    const compactEv = decodeFalqEvent("compaction_completed", {
      thread_id: "t1",
      turn_id: "turn:t1:1",
      summary: "",
      before_tokens: 0,
      after_tokens: 0,
      status: "interrupted",
      overridden: true,
    });
    expect(compactEv?.event).toBe("compaction_completed");
    if (compactEv?.event === "compaction_completed") {
      expect(compactEv.data.status).toBe("interrupted");
      expect(compactEv.data.overridden).toBe(true);
    }

    const reply = parseFalqLimitRecoveryReply({
      ok: true,
      thread_id: "t1",
      limit_recovery: null,
    });
    expect(reply.ok).toBe(true);
    expect(reply.limit_recovery).toBeNull();

    const overrideReply = parseFalqCompactionOverrideReply({
      ok: true,
      thread_id: "t1",
      overridden: true,
      status: "interrupted",
    });
    expect(overrideReply.overridden).toBe(true);
    expect(overrideReply.status).toBe("interrupted");
  });
});

describe("store + thread limitRecovery projection and auto usage-limit detection", () => {
  it("populates errorCode=usage_limit_reached and resetAt on failed usage-limit runs and projects thread_limit_recovery_updated", () => {
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const store = makeStore(nowMs);
    const model = store.openModel("t1")!;
    model.load({ items: [], pending: [], cards: [], queue: { items: [], held: false }, todos: [], held: [], since: [] });

    model.send("turn:t1:1", { messageId: "m1", text: "keep going", attachments: [], atMs: nowMs });
    const settled = decodeFalqEvent("turn_settled", {
      thread_id: "t1",
      turn_id: "turn:t1:1",
      phase: "failed",
      text: "",
      error: "You've hit your weekly limit. Resets in 3h 4m.",
      completed_at: nowMs + 1000,
      has_proposed_plan: false,
    })!;
    store.applyEvent(settled, { epoch: "e1", offset: 2 });

    const shell = store.threadShell(store.thread("t1")!);
    expect(shell.status).toBe("failed");
    expect(shell.lastErrorClass).toBe("usage_limit");
    expect(shell.lastErrorCode).toBe("usage_limit_reached");
    expect(shell.usageLimitResetAt).toBe("2026-12-29T13:04:01.000Z");

    const errorItem = model
      .projection()
      .visibleTurnItems.map((entry) => entry.item)
      .find((item) => item.type === "error");
    expect(errorItem?.type).toBe("error");
    if (errorItem?.type === "error") {
      expect(errorItem.failure.class).toBe("usage_limit");
      expect(errorItem.failure.code).toBe("usage_limit_reached");
      expect(errorItem.failure.resetAt).toBe("2026-12-29T13:04:01.000Z");
      expect(errorItem.failure.retryable).toBe(true);
    }

    // Live `thread_limit_recovery_updated` projects onto both shell and open thread projection.
    const lrEvent = decodeFalqEvent("thread_limit_recovery_updated", {
      thread_id: "t1",
      limit_recovery: {
        thread_id: "t1",
        run_id: "turn:t1:1",
        reset_at: "2026-12-29T13:04:01.000Z",
        reset_at_ms: Date.parse("2026-12-29T13:04:01.000Z"),
        auto_resume: true,
        snooze: true,
        scheduled_routine_id: "limit-resume:t1",
        updated_at_ms: nowMs + 2000,
      },
    })!;
    store.applyEvent(lrEvent, { epoch: "e1", offset: 3 });

    const updatedShell = store.threadShell(store.thread("t1")!);
    expect(updatedShell.limitRecovery).toEqual({
      runId: RunId.make("turn:t1:1"),
      resetAt: "2026-12-29T13:04:01.000Z",
      autoResume: true,
      snooze: true,
    });
    expect(model.projection().thread.limitRecovery).toEqual(updatedShell.limitRecovery);
  });
});

describe("commands wiring for limitRecovery and compaction override", () => {
  it.effect("dispatches thread.metadata.update limitRecovery to POST /api/v1/threads/{id}/limit-recovery", () =>
    Effect.gen(function* () {
      const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
      const resetAt = "2026-12-29T13:04:00.000Z";
      const store = makeStore(nowMs);
      const calls: Array<{ readonly url: string; readonly method: string; readonly body: unknown }> = [];

      const client = makeFalqClient({
        httpBaseUrl: "http://127.0.0.1:8787",
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          calls.push({ url, method, body });
          if (url.endsWith("/limit-recovery") && method === "POST") {
            const cleared = body?.clear === true;
            return new Response(
              JSON.stringify({
                ok: true,
                thread_id: "t1",
                limit_recovery: cleared
                  ? null
                  : {
                      thread_id: "t1",
                      run_id: body.run_id,
                      reset_at: body.reset_at,
                      reset_at_ms: Date.parse(body.reset_at),
                      auto_resume: body.auto_resume ?? false,
                      snooze: body.snooze ?? false,
                      scheduled_routine_id: body.auto_resume ? "limit-resume:t1" : "",
                      updated_at_ms: nowMs,
                    },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof globalThis.fetch,
      });

      const context = { client, store, delivered: new Set<string>() };
      yield* dispatchFalqCommand(context, {
        type: "thread.metadata.update",
        commandId: CommandId.make("cmd-1"),
        threadId: ThreadId.make("t1"),
        limitRecovery: {
          runId: RunId.make("turn:t1:1"),
          resetAt,
          autoResume: true,
          snooze: true,
        },
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toContain("/api/v1/threads/t1/limit-recovery");
      expect(calls[0]?.body).toEqual({
        run_id: "turn:t1:1",
        reset_at: resetAt,
        auto_resume: true,
        snooze: true,
      });
      expect(store.limitRecovery("t1")).toEqual({
        runId: RunId.make("turn:t1:1"),
        resetAt,
        autoResume: true,
        snooze: true,
      });
      expect(store.thread("t1")?.snoozed_until_ms).toBe(Date.parse(resetAt));

      // Clear limitRecovery
      yield* dispatchFalqCommand(context, {
        type: "thread.metadata.update",
        commandId: CommandId.make("cmd-2"),
        threadId: ThreadId.make("t1"),
        limitRecovery: null,
      });
      expect(calls[1]?.body).toEqual({ clear: true });
      expect(store.limitRecovery("t1")).toBeNull();
    }),
  );

  it.effect("interrupts running compaction cleanly via overrideCompaction on run.interrupt", () =>
    Effect.gen(function* () {
      const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
      const store = makeStore(nowMs);
      const model = store.openModel("t1")!;
      model.load({ items: [], pending: [], cards: [], queue: { items: [], held: false }, todos: [], held: [], since: [] });
      model.send("turn:t1:1", { messageId: "m1", text: "/compact", attachments: [], atMs: nowMs });
      model.apply(
        decodeFalqEvent("compaction_started", { thread_id: "t1", turn_id: "turn:t1:1" })!,
      );
      expect(model.hasRunningCompaction()).toBe(true);

      const endpoints: Array<string> = [];
      const client = makeFalqClient({
        httpBaseUrl: "http://127.0.0.1:8787",
        fetch: (async (input: RequestInfo | URL) => {
          const url = String(input);
          endpoints.push(url);
          if (url.endsWith("/compaction/override")) {
            return new Response(
              JSON.stringify({ ok: true, thread_id: "t1", overridden: true, status: "interrupted" }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof globalThis.fetch,
      });

      yield* dispatchFalqCommand(
        { client, store, delivered: new Set<string>() },
        {
          type: "run.interrupt",
          commandId: CommandId.make("cmd-int-1"),
          threadId: ThreadId.make("t1"),
          runId: RunId.make("turn:t1:1"),
        },
      );

      expect(endpoints.some((u) => u.endsWith("/api/v1/threads/t1/compaction/override"))).toBe(true);
      expect(model.hasRunningCompaction()).toBe(false);
      const compactItem = model
        .projection()
        .visibleTurnItems.map((entry) => entry.item)
        .find((item) => item.type === "compaction");
      expect(compactItem?.type).toBe("compaction");
      if (compactItem?.type === "compaction") {
        expect(compactItem.status).toBe("interrupted");
        expect(compactItem.completedAt).not.toBeNull();
      }
    }),
  );
});

describe("inline reasoning effort transition & early interrupt detail", () => {
  it("propagates reasoningEffort per turn for Extra High -> Low transition pills", () => {
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const store = makeStore(nowMs);
    const model = store.openModel("t1")!;
    model.load({ items: [], pending: [], cards: [], queue: { items: [], held: false }, todos: [], held: [], since: [] });

    model.send(
      "turn:t1:1",
      { messageId: MessageId.make("m1"), text: "First turn", attachments: [], atMs: nowMs },
      {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-5",
        options: [{ id: FALQ_REASONING_OPTION, value: "xhigh" }],
      },
    );
    model.apply(
      decodeFalqEvent("turn_settled", {
        thread_id: "t1",
        turn_id: "turn:t1:1",
        phase: "done",
        text: "Done 1",
        error: "",
        completed_at: nowMs + 1000,
        has_proposed_plan: false,
      })!,
    );

    model.send(
      "turn:t1:2",
      { messageId: MessageId.make("m2"), text: "Second turn", attachments: [], atMs: nowMs + 2000 },
      {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-5",
        options: [{ id: FALQ_REASONING_OPTION, value: "low" }],
      },
    );

    const userItems = model
      .projection()
      .visibleTurnItems.map((entry) => entry.item)
      .filter((item) => item.type === "user_message");
    expect(userItems).toHaveLength(2);
    const second = userItems[1];
    expect(second?.type).toBe("user_message");
    if (second?.type === "user_message") {
      expect(second.modelSwitch).toBeDefined();
      expect(second.modelSwitch?.from.options).toEqual([
        { id: FALQ_REASONING_OPTION, value: "xhigh" },
      ]);
      expect(second.modelSwitch?.to.options).toEqual([
        { id: FALQ_REASONING_OPTION, value: "low" },
      ]);
    }
  });

  it("propagates early interrupt detail when cancelled before provider start, and user-stop detail after output", () => {
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const store = makeStore(nowMs);
    const model = store.openModel("t1")!;
    model.load({ items: [], pending: [], cards: [], queue: { items: [], held: false }, todos: [], held: [], since: [] });

    // Early cancel: no provider output yet
    model.send("turn:t1:early", { messageId: "m-early", text: "Abort early", attachments: [], atMs: nowMs });
    model.apply(
      decodeFalqEvent("turn_settled", {
        thread_id: "t1",
        turn_id: "turn:t1:early",
        phase: "cancelled",
        text: "",
        error: "",
        completed_at: nowMs + 50,
        has_proposed_plan: false,
      })!,
    );

    // Late cancel: after provider streamed output
    model.send("turn:t1:late", { messageId: "m-late", text: "Abort later", attachments: [], atMs: nowMs + 100 });
    model.apply(
      decodeFalqEvent("text_delta", {
        text: "Working on it...",
      })!,
    );
    model.apply(
      decodeFalqEvent("turn_settled", {
        thread_id: "t1",
        turn_id: "turn:t1:late",
        phase: "cancelled",
        text: "Working on it...",
        error: "",
        completed_at: nowMs + 200,
        has_proposed_plan: false,
      })!,
    );

    const interrupts = model
      .projection()
      .visibleTurnItems.map((entry) => entry.item)
      .filter((item) => item.type === "run_interrupt_result");
    expect(interrupts).toHaveLength(2);
    if (interrupts[0]?.type === "run_interrupt_result") {
      expect(interrupts[0].message).toBe(EARLY_INTERRUPT_DETAIL);
    }
    if (interrupts[1]?.type === "run_interrupt_result") {
      expect(interrupts[1].message).toBe(RUN_STOPPED_BY_USER_REASON);
    }
  });
});
