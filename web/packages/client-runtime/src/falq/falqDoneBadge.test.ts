import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { falqAppThread, falqDescriptor } from "./mapping.ts";
import { FalqStore } from "./store.ts";
import type { FalqProject, FalqThread } from "./wire.ts";

const makeProject = (): FalqProject => ({
  id: "p1",
  name: "Repo",
  cwd: "/repo",
  machine_id: "local",
  setup_script: "",
  created_at: 1_000,
  updated_at: 1_000,
  default_model: "",
  default_harness: "",
});

const makeThread = (overrides: Partial<FalqThread> = {}): FalqThread => ({
  id: "t1",
  title: "Active thread",
  cwd: "/repo",
  model: "",
  harness: "adk",
  machine_id: "local",
  interaction_mode: "default",
  runtime_mode: "full-access",
  status: "idle",
  brief: "",
  provider_session_ids_json: "{}",
  created_at: 1_000,
  updated_at: 5_000,
  pinned: false,
  archived: false,
  settled: false,
  snoozed_until_ms: 0,
  unread: false,
  tags_json: "[]",
  ...overrides,
});

describe("Done badge & visit watermark race regression", () => {
  it("keeps Done cleared when a lagging thread_updated (unread: true) arrives after store.visit", () => {
    let now = 5_000;
    const store = new FalqStore(
      falqDescriptor("https://falq.test", { status: "ok", engine: "blood", version: "1" }),
      () => now,
    );
    store.setProject(makeProject());
    store.setThread(makeThread({ updated_at: 2_000, unread: false }));

    // Turn settles at t=5000 while user is viewing the thread.
    store.applyEvent(
      {
        event: "turn_settled",
        data: {
          thread_id: "t1",
          turn_id: "turn:t1:1",
          phase: "done",
          text: "",
          error: "",
          completed_at: 5_000,
          has_proposed_plan: false,
        },
      },
      { epoch: "e1", offset: 1 },
    );

    // Client marks the active open thread visited at t=5010.
    now = 5_010;
    store.visit("t1", 5_010);
    expect(store.thread("t1")?.unread).toBe(false);

    // A lagging thread_updated from Blood arrives with unread: true and updated_at <= 5010.
    store.setThread(makeThread({ updated_at: 5_000, unread: true, last_visited_at_ms: 0 }));

    // Done must stay cleared and last_visited_at_ms must not regress.
    const after = store.thread("t1");
    expect(after?.unread).toBe(false);
    expect(after?.last_visited_at_ms).toBeGreaterThanOrEqual(5_010);
    const shell = store.threadShell(after!);
    expect(shell).toBeDefined();
    expect(DateTime.toEpochMillis(shell!.lastVisitedAt!)).toBeGreaterThanOrEqual(5_010);
  });

  it("still honors explicit user markUnread", () => {
    const store = new FalqStore(
      falqDescriptor("https://falq.test", { status: "ok", engine: "blood", version: "1" }),
      () => 5_000,
    );
    store.setProject(makeProject());
    store.setThread(makeThread({ updated_at: 5_000, unread: false }));
    store.visit("t1", 5_010);
    store.markUnread("t1");
    expect(store.thread("t1")?.unread).toBe(true);
  });

  it("never overrides lastVisitedAt to completed - 1 when visitedAtMs >= completed", () => {
    const appThread = falqAppThread(
      makeThread({ updated_at: 5_000, unread: true }),
      makeProject(),
      5_010,
      5_000,
    );
    expect(DateTime.toEpochMillis(appThread.lastVisitedAt!)).toBe(5_010);
  });
});
