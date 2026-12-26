import { describe, expect, it, vi } from "@effect/vitest";

import { batch, computed } from "../reactive/index.ts";
import { projectRow, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import { turnRow } from "./falqTestSession.ts";
import { falqDescriptor } from "./mapping.ts";
import { FalqStore } from "./store.ts";
import {
  decodeFalqEvent,
  FALQ_APP_CHANNEL,
  parseFalqBootstrap,
  parseFalqTurn,
  parseFalqTurnItem,
} from "./wire.ts";

const TURN = "turn:t1:m1";
const event = (name: string, data: object) => decodeFalqEvent(name, data)!;

const prLink = (thread_id: string, number: number) => ({
  thread_id,
  repository: "me/repo",
  number,
  url: `https://github.com/me/repo/pull/${number}`,
  linked_at: "2026-01-01T00:00:00.000Z",
});

function newStore(fields: object = {}) {
  const store = new FalqStore(
    falqDescriptor("https://falq.test/", { status: "ok", engine: "blood", version: "2" }),
    () => 9_000,
  );
  let offset = 0;
  const bootstrap = (more: object = {}) =>
    store.applyBootstrap(
      parseFalqBootstrap({
        epoch: "e",
        sequence: offset,
        projects: [projectRow("p1")],
        threads: [threadRow("t1"), threadRow("t2")],
        ...more,
      }),
    );
  bootstrap(fields);
  return {
    store,
    bootstrap,
    /** An event of the app's own channel. */
    tell: (name: string, data: object) =>
      store.applyEvent(event(name, data), { epoch: "e", offset: ++offset }),
  };
}

/** Opens `id` with one finished turn, and `TURN` running when it is among `pending`. */
function open(store: FalqStore, id = "t1", pending = [turnRow(TURN)]) {
  const model = store.openModel(id)!;
  store.updateModel(id, (current) =>
    current.load({
      items: [turnItem(`turn:${id}:m0`, "user", "hi"), turnEnd(`turn:${id}:m0`, "hello")].map(
        (item, index) => parseFalqTurnItem({ seq: index + 1, ...item }),
      ),
      pending: pending.map((turn) => parseFalqTurn(turn)),
      cards: [],
      queue: { items: [], held: false },
      todos: [],
      held: [],
      since: [],
    }),
  );
  return model;
}

/** What `store` says of a thread by its getters and by its signals, which are to agree. */
const readBoth = (store: FalqStore, id: string) => [
  [store.thread(id), store.activity(id), store.threadPullRequests(id)],
  [store.threadSignal(id).get(), store.activitySignal(id).get(), store.prSignal(id).get()],
];

describe("text_delta", () => {
  it("reaches the streaming tail and nothing that did not change", () => {
    const { store } = newStore();
    const model = open(store);
    const tails: Array<string | undefined> = [];
    model.streamingTailSignal.subscribe((tail) => tails.push(tail?.text));
    const quiet = vi.fn();
    for (const id of ["t1", "t2"]) {
      store.threadSignal(id).subscribe(quiet);
      store.activitySignal(id).subscribe(quiet);
      store.prSignal(id).subscribe(quiet);
    }
    store.threadsSignal.subscribe(quiet);
    store.projectsSignal.subscribe(quiet);
    for (const text of ["Hel", "lo"]) {
      store.updateModel("t1", (current) => current.apply(event("text_delta", { text })));
    }
    expect(tails).toEqual(["Hel", "Hello"]);
    expect(model.streamingTailSignal.get()).toEqual({
      turnId: TURN,
      id: `${TURN}:0`,
      kind: "text",
      text: "Hello",
    });
    expect(quiet).not.toHaveBeenCalled();
  });

  it("names the tail as the projection names its message", () => {
    const { store } = newStore();
    const model = open(store);
    model.apply(event("text_delta", { text: "Hi" }));
    const message = model.projection().messages.at(-1)!;
    expect(message).toMatchObject({ text: "Hi", id: model.streamingTailSignal.get()!.id });
  });

  it("reaches a subscriber once per batch", () => {
    const { store } = newStore();
    const model = open(store);
    const turns = vi.fn();
    model.turnsSignal.subscribe(turns);
    batch(() => {
      for (const text of ["a", "b", "c"]) model.apply(event("text_delta", { text }));
    });
    expect(turns).toHaveBeenCalledTimes(1);
    expect(model.streamingTailSignal.get()?.text).toBe("abc");
  });
});

describe("turn_settled", () => {
  it("ends the tail, the turn and the activity in one change", () => {
    const { store, tell } = newStore({ pending_turns: [turnRow(TURN)] });
    const model = open(store);
    model.apply(event("text_delta", { text: "Hi" }));
    const seen: Array<string> = [];
    computed(() =>
      [
        store.activitySignal("t1").get()?.status,
        model.turnsSignal.get().at(-1)?.status,
        store.threadSignal("t1").get()?.has_proposed_plan,
        model.streamingTailSignal.get()?.text ?? "none",
      ].join(),
    ).subscribe((state) => seen.push(state));
    tell("turn_settled", {
      thread_id: "t1",
      turn_id: TURN,
      phase: "done",
      text: "Hi",
      completed_at: 8_000,
      has_proposed_plan: true,
    });
    expect(seen).toEqual(["completed,completed,true,none"]);
    expect(store.activitySignal("t1").get()).toEqual(store.activity("t1"));
  });

  it("is told of a thread that is not open, and of that one only", () => {
    const { store, tell } = newStore({ pending_turns: [turnRow(TURN)] });
    const statuses: Array<string | undefined> = [];
    const other = vi.fn();
    store.activitySignal("t1").subscribe((activity) => statuses.push(activity?.status));
    store.activitySignal("t2").subscribe(other);
    tell("turn_settled", { thread_id: "t1", turn_id: TURN, phase: "failed", error: "no" });
    expect(statuses).toEqual(["failed"]);
    expect(other).not.toHaveBeenCalled();
  });
});

describe("bootstrap", () => {
  it("arrives as one change, with the events held for it", () => {
    const { store, bootstrap, tell } = newStore();
    const seen: Array<string> = [];
    computed(() =>
      [
        store.projectsSignal.get().length,
        store.threadsSignal.get().length,
        store.threadSignal("t1").get()?.title,
        store.threadSignal("t2").get()?.title,
        store.activitySignal("t1").get()?.status,
        store.prSignal("t1").get().length,
        store.gitStatusSignal("/repo/").get().branch,
      ].join(),
    ).subscribe((state) => seen.push(state));
    store.holdEvents();
    tell("thread_updated", { thread: threadRow("t1", { title: "Later" }) });
    expect(seen).toEqual([]);
    bootstrap({
      sequence: 0,
      projects: [projectRow("p1"), projectRow("p2", { cwd: "/other" })],
      threads: [threadRow("t1", { title: "New" }), threadRow("t3")],
      pending_turns: [turnRow(TURN)],
      thread_pull_requests: [prLink("t1", 1)],
      thread_branches: { "/repo": "main" },
    });
    expect(seen).toEqual(["2,2,Later,,running,1,main"]);
  });

  it("hydrates from a hot snapshot as one change", () => {
    const { store } = newStore();
    const snapshot = store.exportHotSnapshot();
    const cold = new FalqStore(store.descriptor, () => 9_000);
    const counts: Array<number> = [];
    cold.threadsSignal.subscribe((threads) => counts.push(threads.length));
    cold.hydrateFromHotSnapshot(snapshot);
    expect(counts).toEqual([2]);
    expect([cold.epoch, cold.cursors.has(FALQ_APP_CHANNEL)]).toEqual(["", false]);
  });
});

describe("the store's signals", () => {
  it("agree with its getters through a thread's life", () => {
    const { store, tell } = newStore();
    // Subscribed throughout, as a signal nobody follows is simply read anew.
    for (const each of [store.threadSignal, store.activitySignal, store.prSignal]) {
      each("t1").subscribe(() => {});
    }
    const steps: ReadonlyArray<() => void> = [
      () => tell("turn_started", { thread_id: "t1", turn_id: TURN, prompt: "go" }),
      () => void open(store),
      () => tell("approval_pending", { thread_id: "t1", turn_id: TURN, call_id: "c1" }),
      () => store.clearPendingRequest("t1", "c1"),
      () => store.updateModel("t1", (model) => model.apply(event("text_delta", { text: "x" }))),
      () => store.markUnread("t1"),
      () => store.visit("t1", 9_500),
      () => tell("thread_updated", { thread: threadRow("t1"), pull_requests: [prLink("t1", 7)] }),
      () => store.dropModel("t1"),
      () => tell("thread_removed", { thread_id: "t1" }),
      () => tell("thread_updated", { thread: threadRow("t1", { title: "Back" }) }),
    ];
    for (const step of steps) {
      step();
      const [read, signalled] = readBoth(store, "t1");
      expect(signalled).toEqual(read);
      expect(store.threadsSignal.get()).toEqual(store.threads());
    }
    expect(store.threadSignal("t1").get()?.title).toBe("Back");
  });

  it("does not take reopening a thread for a change", () => {
    const { store } = newStore();
    open(store);
    const listener = vi.fn();
    store.activitySignal("t1").subscribe(listener);
    store.openModel("t2");
    store.openModel("t1");
    expect(listener).not.toHaveBeenCalled();
  });

  it("tell of a folder's branch and pull request together", () => {
    const { store, tell } = newStore();
    const seen: Array<string> = [];
    store
      .gitStatusSignal("/repo")
      .subscribe(({ branch, pullRequest }) => seen.push(`${branch}#${pullRequest?.number}`));
    const other = vi.fn();
    store.gitStatusSignal("/other").subscribe(other);
    const pr = { number: 4, url: "https://github.com/me/repo/pull/4" };
    tell("vcs_status_changed", { cwd: "/repo/", branch: "topic", pr });
    tell("vcs_status_changed", { cwd: "/repo", branch: "topic", pr });
    expect(seen).toEqual(["topic#4"]);
    expect(other).not.toHaveBeenCalled();
  });
});

it("streams into one of 200 open threads without waking the others", () => {
  const ids = Array.from({ length: 200 }, (_, index) => `t${index + 1}`);
  const { store } = newStore({ threads: ids.map((id) => threadRow(id)) });
  const runs = new Map(ids.map((id) => [id, 0]));
  for (const id of ids) {
    const wake = () => void runs.set(id, runs.get(id)! + 1);
    store.threadSignal(id).subscribe(wake);
    store.activitySignal(id).subscribe(wake);
  }
  let tails = 0;
  open(store).streamingTailSignal.subscribe(() => void tails++);
  for (const id of ids) runs.set(id, 0);
  const delta = event("text_delta", { text: "x" });
  const startedAt = performance.now();
  for (let token = 0; token < 50_000; token++) {
    store.updateModel("t1", (model) => model.apply(delta));
  }
  console.info(`FalqStore, 50000 tokens: ${(performance.now() - startedAt).toFixed(1)} ms`);
  expect(tails).toBe(50_000);
  expect([...runs.values()].every((count) => count === 0)).toBe(true);
});
