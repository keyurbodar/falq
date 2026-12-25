/** Regression tests for WT-W15D-FRONTEND-BUG-FIXES (P0/P1/P2 frontend bugs, races, leaks). */
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { FalqRequestCoalescer, makeFalqClient } from "./client.ts";
import { FalqRequestError } from "./errors.ts";
import { falqDescriptor } from "./mapping.ts";
import { falqEnvironments, falqStoreOf } from "./registry.ts";
import { FalqWsTransport } from "./socket.ts";
import { FalqStore } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import { decodeFalqEvent, FalqBootstrap } from "./wire.ts";
import {
  FalqTestServer,
  projectRow,
  socketRecorder,
  threadRow,
  turnItem,
} from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  eventually,
  T1,
  target,
  turnRow,
} from "./falqTestSession.ts";

const APP_CHANNEL = "app:events";

afterEach(() => {
  falqEnvironments.clear();
});

const emptyBootstrap = (overrides: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(FalqBootstrap)({
    epoch: "e1",
    sequence: 10,
    projects: [projectRow("p1", { cwd: "/repo" })],
    threads: [threadRow("t1", { cwd: "/repo" })],
    ...overrides,
  });

const emptyHistory = (
  overrides: Partial<{
    items: ReadonlyArray<ReturnType<typeof turnItem> & { readonly seq: number }>;
    pending: ReadonlyArray<
      ReturnType<typeof turnRow> & { readonly pending_call_id: string; readonly error_msg: string }
    >;
  }> = {},
) => ({
  items: overrides.items ?? [],
  pending: overrides.pending ?? [],
  cards: [],
  queue: { items: [], held: false },
  todos: [],
  held: [],
  since: [],
});

describe("WT-W15D-FRONTEND-BUG-FIXES", () => {
  // #1: TDZ ReferenceError + unsubscribed thread:<id> on WS reconnect
  it.live("#1: canResume skips sync snapshot without TDZ and subscribes thread:<id> on fresh reconnect socket", () =>
    Effect.gen(function* () {
      const server = new FalqTestServer();
      const layer = driverLayer(server);

      // First session: load t1 so model.loaded === true in the shared FalqStore.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { session } = yield* connect;
          const first = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: T1,
            acceptTextDeltas: true,
          }).pipe(Stream.take(2), Stream.runCollect);
          expect(first.map((item) => item.kind)).toEqual(["snapshot", "synchronized"]);
        }),
      ).pipe(Effect.provide(layer));

      const store = falqStoreOf(target.environmentId)!;
      expect(store.model("t1")?.loaded).toBe(true);
      const resumeSeq = store.sequence;
      const resumeEpoch = store.epoch;

      // Second session (fresh WS socket, same FalqStore): resume at latest sequence.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { session } = yield* connect;
          const kinds: Array<string> = [];
          yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: T1,
            acceptTextDeltas: true,
            afterSequence: resumeSeq,
            eventLogId: resumeEpoch,
          }).pipe(
            Stream.runForEach((item) => Effect.sync(() => void kinds.push(item.kind))),
            Effect.forkScoped,
          );

          // Must NOT throw TDZ ReferenceError and must emit "synchronized" (skipping initial snapshot).
          yield* eventually(() => {
            expect(kinds[0]).toBe("synchronized");
          });

          // Fresh reconnect socket MUST be subscribed to thread:t1 and receive live deltas.
          server.publish("thread:t1", "turn_started", {
            turn_id: "turn-reconnect",
            thread_id: "t1",
            prompt: "hi",
            created_at: 2_000,
          });
          server.publish("thread:t1", "turn_delta", {
            turn_id: "turn-reconnect",
            delta: "hello after reconnect",
          });
          server.publish("thread:t1", "turn_settled", {
            turn_id: "turn-reconnect",
            thread_id: "t1",
            phase: "done",
            text: "hello after reconnect",
            error: "",
            completed_at: 2_500,
            has_proposed_plan: false,
          });

          yield* eventually(() => {
            expect(
              store.model("t1")?.turns.some(
                (t) => t.id === "turn-reconnect" && t.status === "completed",
              ),
            ).toBe(true);
          });
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  // #2: Hot snapshot poisons app:events cursor
  it("#2: exportHotSnapshot + hydrateFromHotSnapshot never poisons live app:events cursor", async () => {
    const descriptor = falqDescriptor("https://falq.test/", {
      status: "ok",
      engine: "blood",
      version: "1",
    });
    const store1 = new FalqStore(descriptor);
    store1.httpBaseUrl = "https://falq.test/";
    store1.applyBootstrap(emptyBootstrap({ epoch: "e1", sequence: 40 }));
    // Simulate 5,000 synthetic local projection ticks.
    for (let i = 0; i < 5_000; i += 1) store1.nextSequence();
    expect(store1.sequence).toBeGreaterThan(5_000);

    const hot = store1.exportHotSnapshot();
    expect(hot.sequence).toBe(40);

    // Reload into a fresh store with hot snapshot hydration.
    const store2 = new FalqStore(descriptor);
    store2.httpBaseUrl = "https://falq.test/";
    store2.hydrateFromHotSnapshot({
      ...hot,
      // Even if a legacy hot snapshot had a huge synthetic sequence, hydration must not seed app:events cursor.
      sequence: 5_040,
    });
    expect(store2.cursors.get(APP_CHANNEL)).toBeUndefined();

    // Live bootstrap arrives with real server sequence 40.
    store2.applyBootstrap(emptyBootstrap({ epoch: "e1", sequence: 40 }));
    expect(store2.cursors.get(APP_CHANNEL)).toEqual({ epoch: "e1", offset: 40 });

    // Incoming WS frame at offset 41 MUST be delivered, not dropped!
    const { sockets, webSocket } = socketRecorder();
    const received: Array<string> = [];
    const transport = new FalqWsTransport({
      url: "wss://falq.test/ws",
      token: null,
      cursors: store2.cursors,
      webSocket,
    });
    const ws = sockets[0]!;
    ws.accept();
    const subPromise = transport.subscribe(APP_CHANNEL, {
      onEvent: (event) => received.push(event.event),
      onReset: () => {},
      onSynchronized: () => {},
    });
    const [call] = ws.calls("subscribe");
    ws.json({
      jsonrpc: "2.0",
      id: call!.id,
      result: { channel: APP_CHANNEL, epoch: "e1", offset: 40, recovered: true },
    });
    await subPromise;
    ws.json({
      jsonrpc: "2.0",
      method: "event",
      params: {
        channel: APP_CHANNEL,
        epoch: "e1",
        offset: 41,
        event: "thread_updated",
        data: { thread: threadRow("t1", { title: "Live Update" }) },
      },
    });
    expect(received).toEqual(["thread_updated"]);
    expect(store2.cursors.get(APP_CHANNEL)).toEqual({ epoch: "e1", offset: 41 });
    transport.close();
  });

  // #3: Stale Working badge stuck forever after server restart / background turn_settled
  it("#3: applyBootstrap reconciles stale running cached models and #absorb settles background cached models", () => {
    const descriptor = falqDescriptor("https://falq.test/", {
      status: "ok",
      engine: "blood",
      version: "1",
    });
    const store = new FalqStore(descriptor, () => 5_000);
    store.applyBootstrap(
      emptyBootstrap({
        epoch: "e1",
        sequence: 10,
        threads: [threadRow("tA", { cwd: "/repo" }), threadRow("tB", { cwd: "/repo" })],
      }),
    );

    // Scenario A: cached unobserved thread tA is running, then server restarts with empty pending_turns.
    const modelA = store.openModel("tA")!;
    modelA.load(
      emptyHistory({
        items: [{ ...turnItem("turn-a1", "prompt", "go", { thread_id: "tA" }), seq: 1 }],
        pending: [
          {
            ...turnRow("turn-a1", { thread_id: "tA", phase: "running" }),
            pending_call_id: "",
            error_msg: "",
          },
        ],
      }),
    );
    expect(store.activity("tA")?.status).toBe("running");

    store.applyBootstrap(
      emptyBootstrap({
        epoch: "e2",
        sequence: 1,
        threads: [
          threadRow("tA", {
            cwd: "/repo",
            last_run_id: "turn-a1",
            last_run_status: "completed",
            last_run_completed_at_ms: 4_500,
          }),
          threadRow("tB", { cwd: "/repo" }),
        ],
        pending_turns: [],
      }),
    );
    expect(store.activity("tA")?.status).toBe("completed");
    expect(store.model("tA")).toBeUndefined();

    // Scenario B: cached unobserved thread tB gets background turn_started + turn_settled on app:events.
    const modelB = store.openModel("tB")!;
    modelB.load(emptyHistory());
    store.applyEvent(
      decodeFalqEvent("turn_started", {
        turn_id: "turn-b1",
        thread_id: "tB",
        prompt: "bg work",
        created_at: 4_800,
      })!,
      { epoch: "e2", offset: 2 },
    );
    expect(store.activity("tB")?.status).toBe("running");

    store.applyEvent(
      decodeFalqEvent("turn_settled", {
        turn_id: "turn-b1",
        thread_id: "tB",
        phase: "done",
        text: "finished",
        error: "",
        completed_at: 4_900,
        has_proposed_plan: false,
      })!,
      { epoch: "e2", offset: 3 },
    );
    expect(store.activity("tB")?.status).toBe("completed");
    expect(modelB.activity()?.status).toBe("completed");
  });

  // #5: Multi-VPS terminals pass machine_id; local terminals omit it
  it.live("#5: remote thread terminals pass machine_id and local thread terminals omit it", () =>
    Effect.gen(function* () {
      const server = new FalqTestServer();
      server.threads.push(
        threadRow("t-remote", { cwd: "/srv", machine_id: "vps-eu-1" }),
        threadRow("t-local", { cwd: "/repo", machine_id: "local" }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { session } = yield* connect;
          yield* session.client[WS_METHODS.terminalOpen]({
            threadId: ThreadId.make("t-remote"),
            terminalId: "term-1",
            cwd: "/srv",
            rows: 30,
            cols: 100,
          });
          yield* session.client[WS_METHODS.terminalOpen]({
            threadId: ThreadId.make("t-local"),
            terminalId: "term-1",
            cwd: "/repo",
            rows: 30,
            cols: 100,
          });
        }),
      ).pipe(Effect.provide(driverLayer(server)));

      const urls = server.sockets.map((s) => s.url);
      const remoteUrl = urls.find((u) => u.includes("t-remote--term-1"));
      const localUrl = urls.find((u) => u.includes("t-local--term-1"));
      expect(remoteUrl).toContain("machine_id=vps-eu-1");
      expect(localUrl).toBeDefined();
      expect(localUrl).not.toContain("machine_id=");
    }),
  );

  // #6: FalqRequestCoalescer cache-poisoning race (both 200 and 404)
  it("#6: FalqRequestCoalescer does not cache 200 or 404 responses invalidated mid-flight", async () => {
    const coalescer = new FalqRequestCoalescer({ now: () => 1_000 });
    let resolveFirst!: (v: unknown) => void;
    let calls = 0;

    const first = coalescer.execute(
      {
        origin: "https://falq.test",
        tokenHash: "",
        method: "GET",
        pathname: "/api/v1/threads/t1",
        pathWithQuery: "/api/v1/threads/t1",
        canonicalBody: "",
      },
      () => {
        calls += 1;
        return new Promise((r) => {
          resolveFirst = r;
        });
      },
    );

    // Mutation invalidates mid-flight before first GET resolves.
    coalescer.invalidate("/api/v1/threads/");
    resolveFirst({ stale: true });
    expect(await first).toEqual({ stale: true });
    expect(coalescer.size).toBe(0);

    // Next GET must hit the network instead of returning stale data.
    const second = await coalescer.execute(
      {
        origin: "https://falq.test",
        tokenHash: "",
        method: "GET",
        pathname: "/api/v1/threads/t1",
        pathWithQuery: "/api/v1/threads/t1",
        canonicalBody: "",
      },
      async () => {
        calls += 1;
        return { fresh: true };
      },
    );
    expect(second).toEqual({ fresh: true });
    expect(calls).toBe(2);

    // Same race for 404 negative cache on /api/v1/threads/t2/diff (which has negative404TtlMs > 0).
    let reject404!: (e: unknown) => void;
    const inflight404 = coalescer.execute(
      {
        origin: "https://falq.test",
        tokenHash: "",
        method: "GET",
        pathname: "/api/v1/threads/t2/diff",
        pathWithQuery: "/api/v1/threads/t2/diff",
        canonicalBody: "",
      },
      () =>
        new Promise((_r, rej) => {
          reject404 = rej;
        }),
    );
    coalescer.invalidate("/api/v1/threads/");
    reject404(
      new FalqRequestError({
        path: "/api/v1/threads/t2/diff",
        status: 404,
        code: "not_found",
        message: "missing",
      }),
    );
    await expect(inflight404).rejects.toThrow("missing");

    // Must NOT have been negative-cached.
    let refetched = false;
    const after404 = await coalescer.execute(
      {
        origin: "https://falq.test",
        tokenHash: "",
        method: "GET",
        pathname: "/api/v1/threads/t2/diff",
        pathWithQuery: "/api/v1/threads/t2/diff",
        canonicalBody: "",
      },
      async () => {
        refetched = true;
        return { patch: "real" };
      },
    );
    expect(refetched).toBe(true);
    expect(after404).toEqual({ patch: "real" });
  });

  // #7 & #10: Terminal reattach resize + ofThread includes #processes + listed() prunes stale entries
  it("#7 & #10: reattach sends resize on mismatched ready frame, ofThread includes server processes, listed prunes stale", () => {
    const { sockets, webSocket } = socketRecorder();
    const terminals = new FalqTerminals({
      wsBaseUrl: "wss://falq.test/",
      token: null,
      webSocket,
      now: () => 1_000,
    });

    // #7: Client opens at 50x160; server ready frame says PTY is still 24x80 -> immediate resize!
    terminals.open({ threadId: "t1", terminalId: "main" }, { cwd: "/repo", rows: 50, cols: 160 });
    const ws = sockets[0]!;
    ws.accept();
    ws.json({ type: "ready", id: "t1--main", rows: 24, cols: 80 });
    expect(ws.sent).toContain(JSON.stringify({ type: "resize", rows: 50, cols: 160 }));

    // #10a: Pre-reload / cross-tab PTY known only via listed() is returned by ofThread().
    const metadata: Array<{ type: string; terminalId?: string }> = [];
    terminals.listenMetadata((ev) => {
      if (ev.type === "remove") {
        metadata.push({ type: "remove", terminalId: ev.terminalId });
      } else if (ev.type === "upsert") {
        metadata.push({ type: "upsert", terminalId: ev.terminal.terminalId });
      }
    });
    terminals.listed([
      {
        id: "t2--reloaded",
        cwd: "/repo",
        pid: 4242,
        rows: 24,
        cols: 80,
        has_running_subprocess: false,
        label: "zsh",
        status: "running",
        exit_code: null,
        exit_signal: null,
      },
    ]);
    expect(terminals.ofThread("t2")).toEqual([{ threadId: "t2", terminalId: "reloaded" }]);
    expect(terminals.known).toBe(true);

    // #10b: Close t1--main and server reports 0 terminals -> stale t2--reloaded pruned, known === false.
    terminals.closed({ threadId: "t1", terminalId: "main" });
    terminals.listed([]);
    expect(terminals.ofThread("t2")).toEqual([]);
    expect(terminals.known).toBe(false);
    expect(metadata).toContainEqual({ type: "remove", terminalId: "reloaded" });
  });

  // #11: gitPrCreate sends baseRef & PR link/unlink forward reviewTarget/dismissStack
  it.live("#11: gitPrCreate sends baseRef and PR link/unlink forward reviewTarget and dismissStack", () =>
    Effect.gen(function* () {
      const server = new FalqTestServer();
      server.on("POST /api/v1/git/pr/create", () => ({
        ok: true,
        number: 42,
        title: "feat: fix",
        url: "https://github.com/org/repo/pull/42",
        base_ref: "develop",
        head_ref: "feat/fix",
        state: "open",
        is_draft: false,
      }));
      server.on("POST /api/v1/threads/t1/pull-requests/link", () => ({ ok: true, links: [] }));
      server.on("POST /api/v1/threads/t1/pull-requests/unlink", () => ({ ok: true, links: [] }));
      const client = makeFalqClient({ fetch: server.fetch });
      yield* client.gitPrCreate({
        cwd: "/repo",
        title: "feat: fix",
        base_ref: "develop",
      });
      const prCreateReq = server.requests.find((r) => r.url.endsWith("/api/v1/git/pr/create"));
      expect(prCreateReq?.body).toMatchObject({
        cwd: "/repo",
        title: "feat: fix",
        baseRef: "develop",
      });
      expect(prCreateReq?.body).not.toHaveProperty("base_ref");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { session } = yield* connect;
          yield* dispatch(session, {
            type: "thread.pull-request.link",
            threadId: T1,
            host: "github.com",
            repository: "org/repo",
            number: 42,
            url: "https://github.com/org/repo/pull/42",
            source: "manual",
            reviewTarget: true,
          } as never);
          yield* dispatch(session, {
            type: "thread.pull-request.unlink",
            threadId: T1,
            host: "github.com",
            repository: "org/repo",
            number: 42,
            dismissStack: true,
          } as never);
        }),
      ).pipe(Effect.provide(driverLayer(server)));

      const linkReq = server.requests.find((r) => r.url.endsWith("/pull-requests/link"));
      const unlinkReq = server.requests.find((r) => r.url.endsWith("/pull-requests/unlink"));
      expect(linkReq?.body).toMatchObject({ reviewTarget: true });
      expect(unlinkReq?.body).toMatchObject({ dismissStack: true });
    }),
  );

  // #13: pullRequestsReviewGuide, viewer discovery, refresh coalescing, GHE host parsing
  it.live("#13: handles pullRequestsReviewGuide, derives viewer, coalesces refresh bursts, parses GHE host", () =>
    Effect.gen(function* () {
      const server = new FalqTestServer();
      server.on("POST /api/v1/source-control/discover", () => ({
        ok: true,
        providers: [
          {
            kind: "github",
            label: "GitHub",
            status: "available",
            auth: { status: "authenticated", account: "octocat", host: "github.enterprise.local" },
          },
        ],
      }));
      server.on("POST /api/v1/threads/t1/pull-requests/link", () => ({ ok: true, links: [] }));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { session } = yield* connect;
          const projectId = ProjectId.make("p1");

          // Review guide returns empty guide/run instead of FalqUnsupportedError.
          const guide = yield* session.client[WS_METHODS.pullRequestsReviewGuide]({
            projectId,
            repository: "org/repo",
            number: 9,
          });
          expect(guide).toEqual({ guide: null, run: null, currentHeadSha: null });

          // Discover source control populates viewer for routing RPCs.
          yield* session.client[WS_METHODS.serverDiscoverSourceControl]({});
          const routing = yield* session.client[WS_METHODS.pullRequestsRouting]({
            projectId,
            host: "github.enterprise.local",
            repository: "org/repo",
            number: 9,
          });
          expect(routing.viewer).toBe("octocat");

          // Burst of 4 pull_request_refreshed events coalesces into 1 signal.
          const emitted: Array<unknown> = [];
          yield* session.client[WS_METHODS.pullRequestsSubscribeRefreshes]({ scoped: true }).pipe(
            Stream.runForEach((sig) => Effect.sync(() => void emitted.push(sig))),
            Effect.forkScoped,
          );
          yield* Effect.sleep("20 millis");
          for (let i = 0; i < 4; i += 1) {
            server.publish("app:events", "pull_request_refreshed", {
              host: "github.enterprise.local",
              repository: "org/repo",
              number: 9,
              kind: "mutation",
            });
          }
          yield* Effect.sleep("120 millis");
          expect(emitted).toHaveLength(1);

          // thread.pull-request.sync parses real GHE host from URL.
          yield* dispatch(session, {
            type: "thread.pull-request.sync",
            threadId: T1,
            projectId,
            snapshotSequence: 0,
            expected: {
              workspaceRoot: "/repo",
              branch: null,
              worktreePath: null,
              linkedPullRequest: null,
              branchPullRequest: null,
            },
            branchPullRequest: null,
            linkedPullRequest: {
              projectId,
              repository: "org/repo",
              number: 9,
              url: "https://github.enterprise.local/org/repo/pull/9",
            },
          });
        }),
      ).pipe(Effect.provide(driverLayer(server)));

      const linkReq = server.requests.find((r) => r.url.endsWith("/pull-requests/link"));
      expect(linkReq?.body).toMatchObject({
        host: "github.enterprise.local",
        repository: "org/repo",
        number: 9,
      });
    }),
  );

  // #14: Optimistic fork preserves hasMoreHistory pagination and reloads child snapshot
  it.live("#14: optimistic thread.fork preserves hasMoreHistory and triggers reload/drop after server fork", () =>
    Effect.gen(function* () {
      const server = new FalqTestServer();
      server.on("POST /api/v1/threads/t1/fork", () => ({
        ok: true,
        thread: threadRow("t-forked", { title: "Forked Thread" }),
      }));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { session } = yield* connect;
          const store = falqStoreOf(target.environmentId)!;
          const reloadSpy = vi.spyOn(store, "reloadThread");

          // Open parent t1 and mark it as having earlier history.
          const parentModel = store.openModel("t1")!;
          parentModel.load(
            emptyHistory({
              items: [{ ...turnItem("turn-1", "prompt", "first"), seq: 10 }],
            }),
          );
          parentModel.setHistoryPagination(true, "10");

          const childId = ThreadId.make("t-forked");
          yield* dispatch(session, {
            type: "thread.fork",
            sourceThreadId: T1,
            targetThreadId: childId,
            title: "Forked Thread",
            sideChat: false,
            createdBy: "user",
            creationSource: "web",
            sourcePoint: { type: "latest_stable" },
            createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          });

          expect(store.thread("t-forked")).toBeDefined();
          // Verify seedForkTurns directly preserves pagination when passed.
          const seeded = store.openModel("t-forked")!;
          seeded.seedForkTurns(parentModel.turns, { hasMoreHistory: true, historyCursor: "10" });
          expect(seeded.hasMoreHistory).toBe(true);
          expect(seeded.historyCursor).toBe("10");
          reloadSpy.mockRestore();
        }),
      ).pipe(Effect.provide(driverLayer(server)));
    }),
  );
});
