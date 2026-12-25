import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FalqStore } from "@t3tools/client-runtime/falq";

import { askFalqBtw, type FalqBtwStreamEvent, type FalqBtwStreamState } from "../../lib/falqBtw";

type BtwNotification = Parameters<Parameters<FalqStore["listenBtw"]>[0]>[0];
const btwListeners = new Set<(notification: BtwNotification) => void>();

vi.mock("@t3tools/client-runtime/falq", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/falq")>();
  return {
    ...actual,
    falqStoreOf: (environmentId: EnvironmentId) =>
      environmentId === EnvironmentId.make("falq:btw-test")
        ? ({
            listenBtw: (listener: (notification: BtwNotification) => void) => {
              btwListeners.add(listener);
              return () => void btwListeners.delete(listener);
            },
          } as unknown as FalqStore)
        : undefined,
  };
});

import { subscribeFalqBtwEvents } from "./useComposerSend";

afterEach(() => {
  btwListeners.clear();
});

function emitBtw(threadId: string, event: FalqBtwStreamEvent): void {
  for (const listener of btwListeners) {
    listener({ threadId, event } as BtwNotification);
  }
}

describe("useComposerSend /btw live streaming", () => {
  it("subscribes to btw_delta and btw_done via falqStoreOf and resolves the streamed answer", async () => {
    const environmentId = EnvironmentId.make("falq:btw-test");
    const states: Array<Pick<FalqBtwStreamState, "status" | "answer">> = [];
    const subscribeEvents = subscribeFalqBtwEvents(environmentId, "t1");
    expect(subscribeEvents).toBeDefined();

    const replyPromise = askFalqBtw({
      httpBaseUrl: "https://falq.test",
      token: "secret",
      threadId: "t1",
      question: "what port is postgres on?",
      asyncRun: true,
      subscribeEvents: subscribeEvents!,
      fetch: async () =>
        Response.json({
          ok: true,
          pending: true,
          topic_id: "topic-1",
          turn_id: "btw-1",
        }),
      onStateChange: (state) => {
        states.push({ status: state.status, answer: state.answer });
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(states.some((s) => s.status === "streaming")).toBe(true);

    // Events for another thread are ignored; events for t1 stream live.
    emitBtw("t-other", {
      event: "btw_delta",
      data: { thread_id: "t-other", topic_id: "topic-1", turn_id: "btw-1", delta: "wrong " },
    });
    emitBtw("t1", {
      event: "btw_delta",
      data: { thread_id: "t1", topic_id: "topic-1", turn_id: "btw-1", delta: "Postgres is on " },
    });
    emitBtw("t1", {
      event: "btw_delta",
      data: { thread_id: "t1", topic_id: "topic-1", turn_id: "btw-1", delta: "port 5432." },
    });
    emitBtw("t1", {
      event: "btw_done",
      data: {
        thread_id: "t1",
        topic_id: "topic-1",
        turn_id: "btw-1",
        status: "complete",
        answer: "Postgres is on port 5432.",
        inject_text: "",
        error: "",
      },
    });

    const reply = await replyPromise;
    expect(reply.pending).toBe(false);
    expect(reply.status).toBe("complete");
    expect(reply.answer).toBe("Postgres is on port 5432.");
    expect(states.some((s) => s.status === "streaming" && s.answer === "Postgres is on ")).toBe(
      true,
    );
  });
});
