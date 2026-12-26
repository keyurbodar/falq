import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import type { PreparedConnection } from "../connection/model.ts";
import * as BoundedThreadSnapshot from "../state/boundedThreadSnapshotHttp.ts";
import { ThreadSnapshotLoader } from "../state/threadSnapshotHttp.ts";
import { FalqTestServer, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  eventually,
  followShell,
  followThread,
  T1,
  turnRow,
} from "./falqTestSession.ts";
import { falqEnvironments } from "./registry.ts";

afterEach(() => {
  falqEnvironments.clear();
  vi.unstubAllGlobals();
});

interface Snapshots {
  readonly lineage?: object;
  readonly fields?: object;
}

/** Has the server answer snapshots from its timeline, the way `thread_snapshot.blood` does. */
function serveSnapshots(server: FalqTestServer, { lineage, fields = {} }: Snapshots = {}) {
  server.on("GET /api/v1/threads/t1/snapshot", ({ url }) => {
    const { searchParams } = new URL(url, "http://falq.test");
    const before = Number(searchParams.get("before_seq") ?? 0);
    const all = (server.timeline.get("t1") ?? []).map((item, index) => ({
      seq: index + 1,
      ...item,
    }));
    const upTo = before > 0 ? all.filter(({ seq }) => seq < before) : all;
    const tailParam = searchParams.get("tail");
    const items = upTo.slice(-(tailParam !== null ? Number(tailParam) : 80));
    return {
      thread: server.threads.find(({ id }) => id === "t1") ?? null,
      lineage: lineage ?? null,
      items,
      has_more: items.length < upTo.length,
      oldest_seq: items[0]?.seq ?? 0,
      pending_turns: server.pending,
      pending_requests: server.cards,
      queue: { items: server.queues.get("t1") ?? [], held: false },
      todos: [{ id: "1", content: "Write it", status: "pending" }],
      context_tokens: 1_234,
      attachments: [],
      recent_turn_files: [],
      ...fields,
    };
  });
  return server;
}

/** `count` finished turns of two items each, `turn:t1:m1` first. */
const finishedTurns = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => `m${index + from}`).flatMap((id) => [
    turnItem(`turn:t1:${id}`, "user", `ask ${id}`),
    turnEnd(`turn:t1:${id}`, `answer ${id}`),
  ]);

const snapshotRequests = (server: FalqTestServer) =>
  server
    .requested("GET /api/v1/threads/t1/snapshot")
    .map(({ path }) => {
      const q = path.indexOf("?");
      return q === -1 ? "" : path.slice(q);
    });

const expectNoReadsBesides = (server: FalqTestServer) => {
  const extra = server.requests
    .map(({ method, path }) => `${method} ${path.split("?")[0]}`)
    .filter((route) => /\/(?:timeline|queue|todos|family|context|diff|raw)$|\/blobs\//.test(route));
  expect(extra).toEqual([]);
};

describe("opening a thread", () => {
  it.live("takes one request, whatever the thread shows", () => {
    const server = serveSnapshots(new FalqTestServer(), {
      fields: {
        attachments: [
          { id: "b1", mime_type: "text/plain", filename: "notes.txt", size_bytes: 12 },
          { id: "b2", mime_type: "image/png", filename: "", size_bytes: 9 },
        ],
        recent_turn_files: [
          {
            turn_id: "turn:t1:m1",
            ok: true,
            files: [
              { path: "a.ts", old_path: "", additions: 2, deletions: 1, binary: false },
              { path: "c.ts", old_path: "b.ts", additions: 0, deletions: 0, binary: false },
            ],
          },
        ],
      },
    });
    server.timeline.set("t1", [
      turnItem("turn:t1:m1", "user", "look", { attachment_ids_json: '["b1","b2"]' }),
      turnEnd("turn:t1:m1", "done"),
    ]);
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.texts()).toEqual(["user: look", "assistant: done"]));
      const projection = thread.projection();
      expect(projection?.messages[0]?.attachments).toEqual([
        { type: "file", id: "b1", name: "notes.txt", mimeType: "text/plain", sizeBytes: 12 },
        { type: "image", id: "b2", name: "Image", mimeType: "image/png", sizeBytes: 9 },
      ]);
      expect(projection?.checkpoints[0]?.files).toEqual([
        { path: "a.ts", kind: "modified", additions: 2, deletions: 1 },
        { path: "c.ts", kind: "renamed", additions: 0, deletions: 0 },
      ]);
      expect(projection?.providerTurns[0]?.tokenUsage?.usedTokens).toBe(1_234);
      expect(projection?.plans).toMatchObject([{ steps: [{ text: "Write it" }] }]);
      expect(snapshotRequests(server)).toEqual([""]);
      expectNoReadsBesides(server);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("shows whole turns at once and puts the older ones before them", () => {
    const server = serveSnapshots(new FalqTestServer());
    // The 80th item from the end is the answer of the turn before the whole ones.
    server.timeline.set("t1", [
      ...finishedTurns(300),
      turnItem("turn:t1:last", "user", "ask last"),
      turnItem("turn:t1:last", "assistant", "thinking", { id: "last:1" }),
      turnEnd("turn:t1:last", "answer last"),
    ]);
    let answerRest = () => {};
    const rest = new Promise<void>((resolve) => (answerRest = resolve));
    const { fetch } = server;
    const slow = Object.assign(server, {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("before_seq")) await rest;
        return fetch(input, init);
      }) as typeof globalThis.fetch,
    });
    return Effect.gen(function* () {
      const { prepared, session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toHaveLength(39));
      expect(thread.texts()?.[0]).toBe("user: ask m263");
      // Older history is NOT eagerly fetched — it loads on demand via loadEarlier.
      expect(snapshotRequests(server)).toEqual([""]);
      const env = falqEnvironments.get(prepared.environmentId);
      expect(env?.store.model("t1")?.hasMoreHistory).toBe(true);
      answerRest();
      yield* env!.loadEarlier!("t1");
      yield* eventually(() => expect(thread.runs()).toHaveLength(301));
      const projection = thread.projection();
      expect(thread.texts()?.slice(0, 2)).toEqual(["user: ask m1", "assistant: answer m1"]);
      expect(projection?.runs.map(({ ordinal }) => ordinal)).toEqual(
        Array.from({ length: 301 }, (_, index) => index + 1),
      );
      expect(new Set(projection?.turnItems.map(({ id }) => id)).size).toBe(
        projection?.turnItems.length,
      );
      expect(snapshotRequests(server)).toEqual([
        "",
        "?tail=500&before_seq=524",
        "?tail=500&before_seq=24",
      ]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(slow)));
  });

  it.live("goes back to where a running turn began, which its events continue", () => {
    const server = serveSnapshots(new FalqTestServer());
    server.pending = [turnRow("turn:t1:long")];
    server.timeline.set("t1", [
      ...finishedTurns(1),
      turnItem("turn:t1:long", "user", "do it"),
      ...Array.from({ length: 100 }, (_, index) =>
        turnItem("turn:t1:long", "tool_result", "ok", {
          id: `long:${index}`,
          call_id: `c${index}`,
          name: "bash",
        }),
      ),
    ]);
    server.publish("thread:t1", "text_delta", { text: "still at it" });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toEqual(["completed", "running"]));
      expect(thread.texts()).toContain("user: do it");
      expect(thread.texts()?.at(-1)).toBe("assistant: still at it");
      server.publish("thread:t1", "text_delta", { text: " and on" });
      yield* eventually(() => expect(thread.texts()?.at(-1)).toBe("assistant: still at it and on"));
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("asks an older server for each part instead, and only once for a snapshot", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1"), threadRow("t2")];
    server.timeline.set("t1", finishedTurns(1));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() =>
        expect(thread.texts()).toEqual(["user: ask m1", "assistant: answer m1"]),
      );
      yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId: ThreadId.make("t2"),
      });
      expect(server.requested("GET /api/v1/threads/t1/timeline")).toHaveLength(1);
      expect(server.requested("GET /api/v1/threads/t2/timeline")).toHaveLength(1);
      expect(server.requested("GET /api/v1/threads/t2/snapshot")).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("keeps the older turns when it is read again after a gap in its events", () => {
    const server = serveSnapshots(new FalqTestServer());
    server.timeline.set("t1", finishedTurns(100));
    return Effect.gen(function* () {
      const { prepared, session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toHaveLength(40));
      yield* falqEnvironments.get(prepared.environmentId)!.loadEarlier!("t1");
      yield* eventually(() => expect(thread.runs()).toHaveLength(100));
      const before = snapshotRequests(server).length;
      server.timeline.set("t1", finishedTurns(102));
      server.publish("thread:t1", "epoch_reset", { epoch: server.epoch });
      server.publish("thread:t1", "synchronized", { offset: 1, recovered: false });
      yield* eventually(() => expect(thread.runs()).toHaveLength(102));
      expect(thread.texts()?.at(0)).toBe("user: ask m1");
      expect(thread.projection()?.runs.at(-1)?.ordinal).toBe(102);
      expect(snapshotRequests(server).slice(before)).toEqual([""]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("shows a rewound conversation without what came after", () => {
    const server = serveSnapshots(new FalqTestServer());
    server.timeline.set("t1", finishedTurns(3));
    server.on("POST /api/v1/threads/t1/rewind", () => {
      server.timeline.set("t1", finishedTurns(1));
      return { ok: true };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toHaveLength(3));
      yield* dispatch(session, {
        type: "checkpoint.rollback",
        threadId: T1,
        scopeId: "falq:t1" as never,
        checkpointId: "turn:t1:m1" as never,
        restoreFiles: false,
      });
      yield* eventually(() =>
        expect(thread.texts()).toEqual(["user: ask m1", "assistant: answer m1"]),
      );
      expect(server.requested("POST /api/v1/threads/t1/rewind")[0]?.body).toEqual({
        keep_through_turn_id: "turn:t1:m1",
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

describe("the bootstrap", () => {
  it.live("tells families and the scratch folder before anything else is asked", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/bootstrap", () => ({
      epoch: server.epoch,
      sequence: 0,
      projects: server.projects,
      threads: [{ ...threadRow("t1"), lineage: null }],
      child_threads: [
        {
          ...threadRow("sub"),
          lineage: {
            thread_id: "sub",
            parent_thread_id: "t1",
            root_thread_id: "t1",
            relationship: "subagent",
            is_side_chat: false,
            forked_from_turn_id: "",
          },
        },
      ],
      harnesses: [],
      models: [],
      commands: [],
      machines: [],
      scratch_workspace_root: "/home/u/.falq/scratch",
      projects_dir: "/home/u/Projects",
    }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const config = yield* session.initialConfig;
      expect(config.scratchWorkspaceRoot).toBe("/home/u/.falq/scratch");
      expect(config.newProjectsRoot).toBe("/home/u/Projects");
      const shell = yield* followShell(session);
      yield* eventually(() => expect(shell.snapshots()).toBeGreaterThan(0));
      const first = shell.items.find((item) => item.kind === "snapshot");
      const sub =
        first?.kind === "snapshot"
          ? first.snapshot.threads.find(({ id }) => id === "sub")
          : undefined;
      expect(sub?.lineage).toEqual({
        rootThreadId: "t1",
        parentThreadId: "t1",
        relationshipToParent: "subagent",
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

const loaderLayer = BoundedThreadSnapshot.layer.pipe(Layer.provide(FetchHttpClient.layer));
const load = (prepared: PreparedConnection, threadId = T1) =>
  Effect.gen(function* () {
    return yield* (yield* ThreadSnapshotLoader).load(prepared, threadId);
  }).pipe(Effect.provide(loaderLayer));

describe("reading a thread ahead of its subscription", () => {
  it.live("opens it in the session, so that showing it takes no request", () => {
    const server = serveSnapshots(new FalqTestServer());
    server.timeline.set("t1", finishedTurns(2));
    return Effect.gen(function* () {
      const { session, prepared } = yield* connect;
      const loaded = yield* load(prepared);
      expect(loaded._tag).toBe("present");
      if (loaded._tag !== "present") return;
      expect(loaded.snapshot.projection.messages.map(({ text }) => text)).toEqual([
        "ask m1",
        "answer m1",
        "ask m2",
        "answer m2",
      ]);
      expect(loaded.snapshot.eventLogId).toBe(server.epoch);
      const asked = server.requests.length;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toHaveLength(2));
      expect(server.requests).toHaveLength(asked);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("says so when Falq has no such thread", () => {
    const server = serveSnapshots(new FalqTestServer());
    return Effect.gen(function* () {
      const { prepared } = yield* connect;
      expect(yield* load(prepared, ThreadId.make("gone"))).toEqual({ _tag: "missing" });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("recovers from stale-thread 404 or null snapshot by removing it from the store", () => {
    const server = serveSnapshots(new FalqTestServer());
    server.on("GET /api/v1/threads/t1/snapshot", () => ({
      thread: null,
      items: [],
      has_more: false,
      oldest_seq: 0,
      pending_turns: [],
      pending_requests: [],
      queue: { items: [], held: false },
      todos: [],
      context_tokens: 0,
      attachments: [],
      recent_turn_files: [],
    }));
    return Effect.gen(function* () {
      const { prepared } = yield* connect;
      expect(yield* load(prepared, T1)).toEqual({ _tag: "missing" });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("reads the thread on its own without a session", () => {
    const server = serveSnapshots(new FalqTestServer());
    server.key = "secret";
    server.timeline.set("t1", finishedTurns(1));
    vi.stubGlobal("fetch", server.fetch);
    return Effect.gen(function* () {
      const prepared = yield* connect.pipe(
        Effect.map((connected) => connected.prepared),
        Effect.scoped,
        Effect.provide(driverLayer(server, "secret")),
      );
      falqEnvironments.clear();
      const loaded = yield* load(prepared);
      expect(loaded._tag).toBe("present");
      if (loaded._tag !== "present") return;
      expect(loaded.snapshot.projection.thread.projectId).toBe("p1");
      expect(loaded.snapshot.projection.messages).toHaveLength(2);
      server.key = "other";
      expect(yield* load(prepared)).toEqual({ _tag: "unavailable" });
    });
  });
});
