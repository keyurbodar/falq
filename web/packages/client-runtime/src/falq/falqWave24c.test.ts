import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import type { PreparedConnection } from "../connection/model.ts";
import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  THREAD_HISTORY_ERROR_RETRY_COOLDOWN_MS,
  transitionThreadHistoryAutoLoad,
} from "../state/threadHistoryAutoLoad.ts";
import { mergeOlderHistoryIntoProjection } from "../state/threadHistoryMerge.ts";
import {
  cacheFalqInlineSyntax,
  getCachedFalqInlineSyntax,
  makeFalqClient,
} from "./client.ts";
import { FalqTestServer, projectRow, threadRow, turnItem } from "./falqTestServer.ts";
import { connect, driverLayer, T1 } from "./falqTestSession.ts";
import { readFalqDiffContents, readFalqDiffSources } from "./git.ts";
import { falqDescriptor } from "./mapping.ts";
import { pullRequestHandlers } from "./pullRequests.ts";
import { readFalqThreadHistoryPage } from "./snapshot.ts";
import { FalqStore } from "./store.ts";
import { encodeFalqDeferredWorkCursor } from "./thread.ts";
import { decodeFalqEvent } from "./wire.ts";

function makePrepared(httpBaseUrl = "https://falq.test"): PreparedConnection {
  const descriptor = falqDescriptor(httpBaseUrl, {
    status: "ok",
    engine: "blood",
    version: "1.0.0",
  });
  return {
    environmentId: descriptor.environmentId,
    transport: "falq",
    httpBaseUrl,
    wsBaseUrl: "wss://falq.test",
    descriptor,
    httpAuthorization: null,
  } as unknown as PreparedConnection;
}

describe("Wave 24C — history pagination, git fast-paths, PR view/checks, always-on FTS5", () => {
  it.live("Item #1: readFalqThreadHistoryPage loads /history page with deferred_turns, unfolds /turns/{id}/work verbatim, and falls back to 1-page /snapshot on 404", () => {
    const server = new FalqTestServer();
    const historyQueries: Array<string> = [];
    const workCalls: Array<string> = [];
    server.on("GET /api/v1/threads/t1/history", ({ url }) => {
      historyQueries.push(new URL(url).search);
      return {
        items: [
          turnItem("turn:t1:older", "user", "Older prompt", { seq: 10, id: "item-u10", created_at: 100_000 }),
          turnItem("turn:t1:older", "assistant", "Older answer", { seq: 15, id: "item-a15", created_at: 105_000 }),
        ],
        has_more: true,
        oldest_seq: 10,
        deferred_turns: [
          {
            turn_id: "turn:t1:older",
            first_seq: 11,
            last_seq: 14,
            tool_count: 3,
            thinking_count: 1,
            started_at: 100_500,
            ended_at: 104_500,
          },
        ],
        attachments: [],
        recent_turn_files: [],
      };
    });
    server.on("GET /api/v1/threads/t1/turns/turn%3At1%3Aolder/work", ({ url }) => {
      workCalls.push(new URL(url).pathname);
      return {
        turn_id: "turn:t1:older",
        items: [
          turnItem("turn:t1:older", "thinking", "Deep thought", { seq: 11, id: "item-th11", created_at: 100_500 }),
          turnItem("turn:t1:older", "tool_call", JSON.stringify({ command: "echo verbatim" }), {
            seq: 12,
            id: "item-tc12",
            call_id: "call-1",
            name: "bash",
            created_at: 101_000,
          }),
          turnItem("turn:t1:older", "tool_result", "verbatim output 100%", {
            seq: 13,
            id: "item-tr13",
            call_id: "call-1",
            name: "bash",
            created_at: 102_000,
          }),
        ],
        attachments: [],
      };
    });

    const prepared = makePrepared();
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });

    return Effect.gen(function* () {
      // 1. Upward scroll page via /history
      const page = yield* readFalqThreadHistoryPage(
        prepared,
        { threadId: "t1", cursor: "20" },
        client,
      );
      expect(historyQueries).toEqual(["?before_seq=20&turns=20&defer_older_work=1"]);
      expect(page.hasMoreHistory).toBe(true);
      expect(page.nextCursor).toBe("10");
      const anchor = page.items.find((row) => row.item.deferredWork !== undefined);
      expect(anchor).toBeDefined();
      expect(anchor?.item.deferredWork?.itemCount).toBe(4);
      expect(anchor?.item.deferredWork?.deferredTurn).toBe(true);
      expect(anchor?.item.deferredWork?.cursor).toBe(
        encodeFalqDeferredWorkCursor(1, 10, "turn:t1:older"),
      );

      // 2. Unfold deferred work via view="work"
      const workPage = yield* readFalqThreadHistoryPage(
        prepared,
        {
          threadId: "t1",
          cursor: anchor!.item.deferredWork!.cursor,
          view: "work",
        },
        client,
      );
      expect(workCalls).toEqual(["/api/v1/threads/t1/turns/turn%3At1%3Aolder/work"]);
      expect(workPage.deferredTurn).toBe(true);
      expect(workPage.hasMoreHistory).toBe(false);
      expect(
        workPage.items.some((row) => row.item.type === "reasoning" && row.item.text === "Deep thought"),
      ).toBe(true);
      expect(workPage.items.some((row) => row.item.type === "command_execution")).toBe(true);

      // 3. Legacy 404 fallback on /history -> single /snapshot?tail=80&before_seq=
      const legacyServer = new FalqTestServer();
      const snapQueries: Array<string> = [];
      legacyServer.on("GET /api/v1/threads/t1/history", () =>
        new Response(JSON.stringify({ code: "not_found", message: "missing" }), { status: 404 }),
      );
      legacyServer.on("GET /api/v1/threads/t1/snapshot", ({ url }) => {
        snapQueries.push(new URL(url).search);
        return {
          items: [
            turnItem("turn:t1:old2", "user", "Old 2", { seq: 5, id: "item-u5" }),
            turnItem("turn:t1:old2", "assistant", "Ans 2", { seq: 6, id: "item-a6" }),
          ],
          has_more: true,
          oldest_seq: 5,
          epoch: "e1",
          offset: 0,
          pending_turns: [],
          pending_requests: [],
          queue: { items: [], held: false },
          todos: [],
          context_tokens: 0,
          attachments: [],
          recent_turn_files: [],
          rev: 1,
        };
      });
      const legacyClient = makeFalqClient({
        httpBaseUrl: "https://falq.test",
        fetch: legacyServer.fetch,
      });
      const legacyPage = yield* readFalqThreadHistoryPage(
        prepared,
        { threadId: "t1", cursor: "10" },
        legacyClient,
      );
      expect(snapQueries).toEqual(["?tail=80&before_seq=10"]);
      expect(legacyPage.hasMoreHistory).toBe(true);
      expect(legacyPage.nextCursor).toBe("5");
      expect(legacyPage.items.length).toBeGreaterThan(0);
    });
  });

  it.live("unfolding deferred work places all items strictly between user (seq 10) and assistant (seq 51), drops empty placeholder, zero ID collision, exact chronological order", () => {
    const server = new FalqTestServer();
    const turnId = "turn:t1:work-fold";
    server.on("GET /api/v1/threads/t1/turns/turn%3At1%3Awork-fold/work", () => ({
      turn_id: turnId,
      items: [
        turnItem(turnId, "thinking", "First thought", {
          seq: 11,
          id: "w-11",
          created_at: 100_100,
        }),
        turnItem(turnId, "tool_call", JSON.stringify({ command: "echo step-1" }), {
          seq: 12,
          id: "w-12",
          call_id: "call-1",
          name: "bash",
          created_at: 100_200,
        }),
        turnItem(turnId, "tool_result", "step-1 ok", {
          seq: 13,
          id: "w-13",
          call_id: "call-1",
          name: "bash",
          created_at: 100_300,
        }),
        turnItem(turnId, "thinking", "Second thought", {
          seq: 30,
          id: "w-30",
          created_at: 101_000,
        }),
        turnItem(turnId, "tool_call", JSON.stringify({ command: "echo step-2" }), {
          seq: 49,
          id: "w-49",
          call_id: "call-2",
          name: "bash",
          created_at: 102_000,
        }),
        turnItem(turnId, "tool_result", "step-2 ok", {
          seq: 50,
          id: "w-50",
          call_id: "call-2",
          name: "bash",
          created_at: 102_500,
        }),
      ],
      attachments: [],
    }));

    const prepared = makePrepared();
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    const store = new FalqStore(prepared.descriptor!);
    store.setThread(threadRow("t1"));
    store.openModel("t1");
    store.updateModel("t1", (model) => {
      model.load({
        items: [
          {
            ...turnItem(turnId, "user", "Run two steps", {
              id: "u-10",
              created_at: 100_000,
            }),
            seq: 10,
          },
          {
            ...turnItem(turnId, "assistant", "All done!", {
              id: "a-51",
              created_at: 103_000,
              meta_json: JSON.stringify({ phase: "done" }),
            }),
            seq: 51,
          },
        ],
        from: undefined,
        cards: [],
        pending: [],
        queue: { items: [], held: false },
        todos: [],
        held: [],
        since: [],
      });
      model.setDeferredTurns([
        {
          turn_id: turnId,
          first_seq: 11,
          last_seq: 50,
          tool_count: 2,
          thinking_count: 2,
          started_at: 100_100,
          ended_at: 102_500,
        },
      ]);
    });

    return Effect.gen(function* () {
      const initial = store.model("t1")!.projection();
      expect(initial.visibleTurnItems.map((row) => row.item.type)).toEqual([
        "user_message",
        "reasoning",
        "assistant_message",
      ]);
      const anchor = initial.visibleTurnItems[1]!;
      const assistant = initial.visibleTurnItems[2]!;
      expect(anchor.item.deferredWork).toBeDefined();
      expect(anchor.item.deferredWork!.lastOrdinal).toBeLessThan(assistant.item.ordinal);
      expect(assistant.sourceItemId).toBe(`${turnId}:seq:51`);

      const workPage = yield* readFalqThreadHistoryPage(
        prepared,
        {
          threadId: "t1",
          cursor: anchor.item.deferredWork!.cursor,
          view: "work",
        },
        client,
      );
      const merged = mergeOlderHistoryIntoProjection(initial, workPage.items, {
        anchorId: anchor.sourceItemId,
        nextCursor: workPage.nextCursor,
        deferredTurn: workPage.deferredTurn,
      });

      // All 4 unfolded work items sit strictly between user_message and assistant_message,
      // the empty deferred-work placeholder is gone, zero ID collision, exact seq order.
      expect(merged.visibleTurnItems.map((row) => row.item.type)).toEqual([
        "user_message",
        "reasoning",
        "command_execution",
        "reasoning",
        "command_execution",
        "assistant_message",
      ]);
      expect(
        merged.visibleTurnItems.some((row) => row.sourceItemId === `${turnId}:deferred-work`),
      ).toBe(false);
      expect(merged.turnItems.some((item) => item.id === `${turnId}:deferred-work`)).toBe(false);
      expect(merged.visibleTurnItems.map((row) => row.sourceItemId)).toEqual([
        `${turnId}:user:work-fold`,
        `${turnId}:seq:11`,
        `${turnId}:seq:12`,
        `${turnId}:seq:30`,
        `${turnId}:seq:49`,
        `${turnId}:seq:51`,
      ]);
      const ordinals = merged.visibleTurnItems.map((row) => row.item.ordinal);
      for (let i = 1; i < ordinals.length; i += 1) {
        expect(ordinals[i]!).toBeGreaterThan(ordinals[i - 1]!);
      }
      expect(merged.visibleTurnItems[1]!.item).toMatchObject({
        type: "reasoning",
        text: "First thought",
      });
      expect(merged.visibleTurnItems[2]!.item).toMatchObject({
        type: "command_execution",
        input: "echo step-1",
        output: "step-1 ok",
      });
      expect(merged.visibleTurnItems[3]!.item).toMatchObject({
        type: "reasoning",
        text: "Second thought",
      });
      expect(merged.visibleTurnItems[4]!.item).toMatchObject({
        type: "command_execution",
        input: "echo step-2",
        output: "step-2 ok",
      });
      expect(merged.visibleTurnItems[5]!.item).toMatchObject({
        type: "assistant_message",
        text: "All done!",
      });
    });
  });

  it("Item #1: threadHistoryAutoLoad retries out of paused-error on upward scroll after cooldown", () => {
    const vp = (timestampMs: number, scrollOffset = 50) => ({
      scrollOffset,
      viewportSize: 600,
      contentSize: 2_000,
      timestampMs,
      suppressed: false,
    });
    const erroredBoundary = {
      hasMoreHistory: true,
      loading: false,
      error: "Temporary failure",
      leadingItemId: "row-1",
      gaps: [],
    };
    const paused = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "sync",
      viewport: vp(1_000),
      boundary: erroredBoundary,
    });
    expect(paused.state.phase).toBe("paused-error");

    // Before cooldown: still paused
    const tooEarly = transitionThreadHistoryAutoLoad(paused.state, {
      type: "intent-up",
      viewport: vp(1_000 + THREAD_HISTORY_ERROR_RETRY_COOLDOWN_MS - 100),
      boundary: erroredBoundary,
    });
    expect(tooEarly.state.phase).toBe("paused-error");
    expect(tooEarly.effect).toBeNull();

    // After cooldown: upward intent automatically retries!
    const retried = transitionThreadHistoryAutoLoad(paused.state, {
      type: "intent-up",
      viewport: vp(1_000 + THREAD_HISTORY_ERROR_RETRY_COOLDOWN_MS),
      boundary: erroredBoundary,
    });
    expect(retried.state.phase).toBe("requesting");
    expect(retried.effect).toEqual({ type: "load", target: { kind: "top" } });
  });

  it.live("Item #3: git.ts uses Blood patch_hash + files directly, uses /git/diff-file-contents with 404 fallback, and caches ?syntax=1", () => {
    const server = new FalqTestServer();
    let diffCalls = 0;
    let diffFileContentsCalls = 0;
    server.on("POST /api/v1/git/diff", () => {
      diffCalls += 1;
      return {
        ok: true,
        patch: "diff --git a/src/a.ts b/src/a.ts\n",
        truncated: false,
        patch_hash: "blood-server-hash-123",
        files: [
          {
            path: "src/a.ts",
            previous_path: "",
            change_type: "modified",
            additions: 12,
            deletions: 4,
            binary: false,
          },
        ],
        error: "",
      };
    });
    server.on("POST /api/v1/git/diff-file-contents", () => {
      diffFileContentsCalls += 1;
      return {
        ok: true,
        old_contents: "const x = 1;\n",
        new_contents: "const x = 2;\n",
        error: "",
      };
    });
    server.on("GET /api/v1/projects/p1/workspace/file", ({ url }) => {
      expect(new URL(url).searchParams.get("syntax")).toBe("1");
      return {
        ok: true,
        path: "src/a.ts",
        content: "const x = 2;\n",
        size_bytes: 13,
        is_binary: false,
        mime_type: "text/typescript",
        truncated: false,
        revision: "r1",
        total_lines: 1,
        start_line: 1,
        end_line: 1,
        syntax: {
          ok: true,
          lang: "typescript",
          supported: true,
          kinds: ["keyword"],
          lines: [[[0, 5, 0]]],
          error: "",
        },
        error: "",
      };
    });

    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    return Effect.gen(function* () {
      const sources = yield* readFalqDiffSources(client, {
        cwd: "/repo",
        sourceKind: "working-tree",
      });
      expect(sources).toHaveLength(1);
      expect(sources[0]!.diffHash).toBe("blood-server-hash-123");
      expect(sources[0]!.files).toEqual([
        {
          path: "src/a.ts",
          previousPath: null,
          changeType: "change",
          additions: 12,
          deletions: 4,
        },
      ]);

      const beforeDiffCalls = diffCalls;
      const contents = yield* readFalqDiffContents(
        client,
        {
          cwd: "/repo",
          sourceKind: "branch-range",
          changeType: "change",
          oldPath: "src/a.ts",
          newPath: "src/a.ts",
          baseRef: "main",
          headRef: "HEAD",
        },
        () => Effect.succeed(""),
      );
      expect(diffFileContentsCalls).toBe(1);
      expect(diffCalls).toBe(beforeDiffCalls);
      expect(contents).toEqual({
        oldContents: "const x = 1;\n",
        newContents: "const x = 2;\n",
      });

      const fileReply = yield* client.workspaceFile("p1", { path: "src/a.ts", syntax: true });
      expect(fileReply.syntax?.lang).toBe("typescript");
      cacheFalqInlineSyntax("p1", "src/a.ts", fileReply.content, fileReply.syntax);
      expect(getCachedFalqInlineSyntax("p1", "src/a.ts", fileReply.content)?.lang).toBe("typescript");
    });
  });

  it.live("Item #7: pullRequestView coalesces PR reads into 1 RTT and pr_checks_updated hydrates checks live", () => {
    const server = new FalqTestServer();
    let viewCalls = 0;
    server.on("POST /api/v1/pull-requests/view", () => {
      viewCalls += 1;
      return {
        ok: true,
        error: "",
        reason: "",
        summary: { number: 42, title: "Fast PR" },
        detail: { number: 42, body: "Details" },
        checks: { overall: "pending", items: [] },
      };
    });
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    const store = new FalqStore(
      falqDescriptor("https://falq.test", { status: "ok", engine: "blood", version: "1" }),
    );
    store.setProject({ ...projectRow("p1", { cwd: "/repo" }), default_harness: "" });
    const handlers = pullRequestHandlers({ client, store });
    const ref = {
      projectId: ProjectId.make("p1"),
      host: "github.com",
      repository: "org/repo",
      number: 42,
    };

    return Effect.gen(function* () {
      const callHandler = (method: keyof typeof handlers, input: unknown) =>
        (handlers[method] as (i: unknown) => Effect.Effect<unknown, unknown>)(input);
      const [summary, detail, checks] = yield* Effect.all(
        [
          callHandler(WS_METHODS.pullRequestsSummary, ref),
          callHandler(WS_METHODS.pullRequestsDetail, ref),
          callHandler(WS_METHODS.pullRequestsChecks, ref),
        ],
        { concurrency: 3 },
      );
      expect(viewCalls).toBe(1);
      expect((summary as { title: string }).title).toBe("Fast PR");
      expect((detail as { body: string }).body).toBe("Details");
      expect((checks as { overall: string }).overall).toBe("pending");

      // Server pushes pr_checks_updated over WS
      const event = decodeFalqEvent("pr_checks_updated", {
        host: "github.com",
        repository: "org/repo",
        number: 42,
        status: "completed",
        conclusion: "success",
        checks: { overall: "success", items: [{ name: "ci", status: "passed" }] },
      });
      expect(event?.event).toBe("pr_checks_updated");
      const refreshStream = (
        handlers[WS_METHODS.pullRequestsSubscribeRefreshes] as (
          i: unknown,
        ) => Stream.Stream<unknown>
      )({ scoped: false });
      const firstRefresh = yield* Stream.runHead(refreshStream).pipe(Effect.forkChild);
      yield* Effect.sleep("10 millis");
      store.applyEvent(event!, { epoch: "e1", offset: 1 });
      const refreshedChecks = yield* callHandler(WS_METHODS.pullRequestsChecks, ref);
      expect((refreshedChecks as { overall: string }).overall).toBe("success");
      const signal = yield* Effect.timeout(Fiber.join(firstRefresh), "500 millis").pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      expect(signal).not.toBeNull();
    });
  });

  it.live("Item #8: thread.search always calls Blood FTS5 even when !hasMoreHistory and consumes item_id + occurrence_count", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1")];
    server.timeline.set("t1", [
      turnItem("turn:t1:1", "user", "Find needle", { id: "u1" }),
      turnItem("turn:t1:1", "assistant", "needle here", { id: "a1" }),
    ]);
    let ftsCalls = 0;
    server.on("POST /api/v1/threads/t1/search", () => {
      ftsCalls += 1;
      return {
        matches: [
          {
            event_id: "ev-a1",
            item_id: "turn:t1:1:p0",
            role: "assistant",
            snippet: "needle here",
            created_at: 2_000,
            occurrence_count: 3,
            offsets: [0, 12, 24],
          },
        ],
      };
    });

    return Effect.gen(function* () {
      const { session } = yield* connect;
      const result = yield* session.client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
        threadId: ThreadId.make(T1),
        query: "needle",
      });
      expect(ftsCalls).toBe(1);
      expect(result.totalMatches).toBe(3);
      expect(result.match).toEqual({
        entryId: "turn:t1:1:p0",
        runId: null,
        occurrence: 0,
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});
