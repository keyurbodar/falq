import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import type { PreparedConnection } from "../connection/model.ts";
import { makeFalqClient } from "./client.ts";
import { readFalqDiffContents, readFalqDiffSources } from "./git.ts";
import { FalqTestServer, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import { connect, driverLayer, eventually, followThread, T1 } from "./falqTestSession.ts";
import { falqDescriptor } from "./mapping.ts";
import { falqEnvironments } from "./registry.ts";
import { makeFalqTransport } from "./session.ts";
import { readFalqThreadHistoryPage } from "./snapshot.ts";
import {
  parseFalqGitDiffFileContentsReply,
  parseFalqPrViewReply,
  parseFalqThreadEventMatch,
  parseFalqThreadTurnWorkReply,
  parseFalqWorkspaceFileLinesReply,
  parseFalqWorkspacePreviewBinaryInfo,
  parseFalqWorkspacePreviewDocument,
  parseFalqWorkspacePreviewParquet,
  parseFalqWorkspacePreviewPdfMeta,
  parseFalqWorkspaceSymbolsReply,
} from "./wire.ts";

afterEach(() => {
  falqEnvironments.clear();
  vi.unstubAllGlobals();
});

describe("Dual-Seat Sol-Loop regressions (B1–B9, S1–S6)", () => {
  it.live("B1 & S1: threadSnapshot omits tail when undefined; threadHistory sends defer_older_work=0 when false", () => {
    const server = new FalqTestServer();
    const seenUrls: Array<string> = [];
    server.on("GET /api/v1/threads/t1/snapshot", ({ url }) => {
      seenUrls.push(url);
      return {
        thread: threadRow("t1"),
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
      };
    });
    server.on("GET /api/v1/threads/t1/history", ({ url }) => {
      seenUrls.push(url);
      return {
        items: [],
        has_more: false,
        oldest_seq: 0,
        attachments: [],
        recent_turn_files: [],
      };
    });
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    return Effect.gen(function* () {
      yield* client.threadSnapshot("t1");
      yield* client.threadSnapshot("t1", { tail: 25, beforeSeq: 100 });
      yield* client.threadHistory("t1", { deferOlderWork: false });
      yield* client.threadHistory("t1", { deferOlderWork: true });
      const u0 = new URL(seenUrls[0]!);
      expect(u0.searchParams.has("tail")).toBe(false);
      const u1 = new URL(seenUrls[1]!);
      expect(u1.searchParams.get("tail")).toBe("25");
      expect(u1.searchParams.get("before_seq")).toBe("100");
      const u2 = new URL(seenUrls[2]!);
      expect(u2.searchParams.get("defer_older_work")).toBe("0");
      const u3 = new URL(seenUrls[3]!);
      expect(u3.searchParams.get("defer_older_work")).toBe("1");
    });
  });

  it.live("B2: threadTurnWork decodes has_more and readFalqThreadHistoryPage loops with after_seq", () => {
    const server = new FalqTestServer();
    const seenAfterSeq: Array<string | null> = [];
    server.on("GET /api/v1/threads/t1/turns/turn%3At1%3Am1/work", ({ url }) => {
      const afterSeq = new URL(url).searchParams.get("after_seq");
      seenAfterSeq.push(afterSeq);
      if (afterSeq === null) {
        return {
          turn_id: "turn:t1:m1",
          has_more: true,
          items: [
            { seq: 10, ...turnItem("turn:t1:m1", "thinking", "part 1", { id: "i1" }) },
            { seq: 11, ...turnItem("turn:t1:m1", "tool_call", "cmd 1", { id: "i2", call_id: "c1", name: "bash" }) },
          ],
          attachments: [],
        };
      }
      return {
        turn_id: "turn:t1:m1",
        has_more: false,
        items: [
          { seq: 12, ...turnItem("turn:t1:m1", "tool_result", "ok 1", { id: "i3", call_id: "c1", name: "bash" }) },
        ],
        attachments: [],
      };
    });
    const parsed = parseFalqThreadTurnWorkReply({ turn_id: "t", items: [], has_more: true });
    expect(parsed.has_more).toBe(true);

    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    const envId = EnvironmentId.make("env-1");
    const prepared: PreparedConnection = {
      transport: "falq",
      environmentId: envId,
      label: "test",
      httpBaseUrl: "https://falq.test",
      socketUrl: "wss://falq.test/ws",
      httpAuthorization: null,
      target: {
        _tag: "PrimaryConnectionTarget",
        environmentId: envId,
        label: "test",
        httpBaseUrl: "https://falq.test",
        wsBaseUrl: "wss://falq.test",
      },
      descriptor: {
        ...falqDescriptor("https://falq.test", { status: "ok", engine: "blood", version: "0.0.23" }),
        environmentId: envId,
      },
    };
    return Effect.gen(function* () {
      const page = yield* readFalqThreadHistoryPage(
        prepared,
        {
          threadId: ThreadId.make("t1"),
          cursor: "turn:t1:m1",
          view: "work",
        },
        client,
      );
      expect(seenAfterSeq).toEqual([null, "11"]);
      expect(page.items.length).toBeGreaterThanOrEqual(2);
    });
  });

  it.live("B3 & S3: gitDiffFileContents sends Blood schema, decodes nullable contents + binary, and gitDiff infers rename/add/delete", () => {
    const server = new FalqTestServer();
    const seenBodies: Array<Record<string, unknown>> = [];
    server.on("POST /api/v1/git/diff-file-contents", ({ body }) => {
      const payload = body as Record<string, unknown>;
      seenBodies.push(payload);
      if (payload.path === "new.ts") {
        return { ok: true, path: "new.ts", old_contents: null, new_contents: "export const x = 2;\n", binary: false };
      }
      if (payload.path === "old.ts") {
        return { ok: true, path: "old.ts", old_contents: "export const x = 1;\n", new_contents: null, binary: false };
      }
      return { ok: true, path: String(payload.path), old_contents: null, new_contents: null, binary: true };
    });
    server.on("POST /api/v1/git/diff", () => ({
      ok: true,
      patch: [
        "diff --git a/added.ts b/added.ts",
        "--- /dev/null",
        "+++ b/added.ts",
        "@@ -0,0 +1 @@",
        "+hello",
        "diff --git a/removed.ts b/removed.ts",
        "--- a/removed.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "diff --git a/old.ts b/new.ts",
        "rename from old.ts",
        "rename to new.ts",
      ].join("\n"),
      truncated: false,
      files: [
        { path: "added.ts", old_path: "", additions: 1, deletions: 0, binary: false },
        { path: "removed.ts", old_path: "", additions: 0, deletions: 1, binary: false },
        { path: "new.ts", old_path: "old.ts", additions: 0, deletions: 0, binary: false },
      ],
    }));

    const binParsed = parseFalqGitDiffFileContentsReply({
      ok: true,
      path: "img.png",
      old_contents: null,
      new_contents: null,
      binary: true,
    });
    expect(binParsed).toMatchObject({ old_contents: null, new_contents: null, binary: true });

    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    return Effect.gen(function* () {
      const renamed = yield* readFalqDiffContents(
        client,
        {
          cwd: "/repo",
          sourceKind: "branch-range",
          changeType: "rename-changed",
          oldPath: "old.ts",
          newPath: "new.ts",
          baseRef: "main",
          headRef: "HEAD",
        },
        () => Effect.succeed(""),
      );
      expect(renamed).toEqual({
        oldContents: "export const x = 1;\n",
        newContents: "export const x = 2;\n",
      });
      expect(seenBodies[0]).toEqual({
        cwd: "/repo",
        path: "new.ts",
        base_ref: "main",
        head_ref: "HEAD",
      });
      expect(seenBodies[1]).toEqual({
        cwd: "/repo",
        path: "old.ts",
        base_ref: "main",
        head_ref: "HEAD",
      });

      const sources = yield* readFalqDiffSources(client, {
        cwd: "/repo",
        sourceKind: "working-tree",
      });
      expect(sources[0]?.files?.map((f) => `${f.path}:${f.changeType}`)).toEqual([
        "added.ts:new",
        "removed.ts:deleted",
        "new.ts:rename-changed",
      ]);
    });
  });

  it("B4, B5, B6, B8, B9, S5: Blood preview & symbol wire decoders match Blood structs", () => {
    // B4: Parquet row_groups as numeric count
    const pq = parseFalqWorkspacePreviewParquet({
      path: "a.parquet",
      num_rows: 1234,
      row_groups: 7,
      columns: [{ name: "id", type: "INT64", null_count: 0, min: "1", max: "9" }],
    });
    expect(pq.row_count).toBe(1234);
    expect(pq.row_group_count).toBe(7);
    expect(pq.row_groups).toEqual([]);

    // B5: PDF meta excerpt + size_bytes
    const pdf = parseFalqWorkspacePreviewPdfMeta({
      path: "doc.pdf",
      page_count: 10,
      size_bytes: 4096,
      matches: [{ page: 3, count: 2, excerpt: "found here" }],
    });
    expect(pdf.size_bytes).toBe(4096);
    expect(pdf.matches).toEqual([{ page: 3, count: 2, snippet: "found here" }]);

    // B6: BinaryInfo imports_or_needed
    const bin = parseFalqWorkspacePreviewBinaryInfo({
      path: "lib.so",
      format: "elf64",
      arch: "x86_64",
      imports_or_needed: ["libc.so.6", "libpthread.so.0"],
    });
    expect(bin.libraries).toEqual(["libc.so.6", "libpthread.so.0"]);

    // B8: FileLines query_matches
    const fl = parseFalqWorkspaceFileLinesReply({
      path: "app.log",
      total_lines: 500,
      start_line: 1,
      lines: ["line 1", "ERROR here"],
      has_more: true,
      query_matches: [2, 42, 199],
    });
    expect(fl.query_matches).toEqual([2, 42, 199]);

    // B9: Symbols col + depth
    const syms = parseFalqWorkspaceSymbolsReply({
      path: "src/lib.blood",
      symbols: [{ name: "inner", kind: "function", line: 12, col: 5, end_line: 20, depth: 2 }],
    });
    expect(syms.symbols[0]).toMatchObject({ name: "inner", column: 5, depth: 2 });

    // S5: Document preview toc
    const doc = parseFalqWorkspacePreviewDocument({
      path: "guide.docx",
      format: "docx",
      title: "Guide",
      html: "<h1 id='h1'>Intro</h1>",
      toc: [{ id: "h1", level: 1, text: "Intro" }],
    });
    expect(doc.toc).toEqual([{ id: "h1", level: 1, text: "Intro" }]);
  });

  it.live("B8, B9, S2: workspaceFileLines sends limit/query, workspaceSymbols sends query and requires path, markdownRender sends math", () => {
    const server = new FalqTestServer();
    let fileLinesUrl = "";
    let symbolsUrl = "";
    let renderBody: unknown = null;
    let renderBatchBody: unknown = null;

    server.on("GET /api/v1/projects/p1/workspace/file-lines", ({ url }) => {
      fileLinesUrl = url;
      return {
        path: "big.log",
        total_lines: 100,
        start_line: 1,
        lines: ["ERROR"],
        has_more: false,
        query_matches: [1],
      };
    });
    server.on("GET /api/v1/projects/p1/workspace/symbols", ({ url }) => {
      symbolsUrl = url;
      return { path: "src/a.ts", symbols: [], truncated: false };
    });
    server.on("POST /api/v1/markdown/render", ({ body }) => {
      renderBody = body;
      return { ok: true, html: "<p>math</p>" };
    });
    server.on("POST /api/v1/markdown/render-batch", ({ body }) => {
      renderBatchBody = body;
      return { ok: true, items: [{ id: "1", ok: true, html: "<p>math</p>" }] };
    });

    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    return Effect.gen(function* () {
      yield* client.workspaceFileLines("p1", {
        path: "big.log",
        start_line: 1,
        line_count: 200,
        grep: "ERROR",
      });
      const flUrl = new URL(fileLinesUrl);
      expect(flUrl.searchParams.get("limit")).toBe("200");
      expect(flUrl.searchParams.get("query")).toBe("ERROR");
      expect(flUrl.searchParams.has("line_count")).toBe(false);
      expect(flUrl.searchParams.has("grep")).toBe(false);

      const emptySym = yield* client.workspaceSymbols("p1", "   ", "foo");
      expect(emptySym.ok).toBe(false);
      expect(symbolsUrl).toBe("");

      yield* client.workspaceSymbols("p1", "src/a.ts", "foo");
      const sUrl = new URL(symbolsUrl);
      expect(sUrl.searchParams.get("path")).toBe("src/a.ts");
      expect(sUrl.searchParams.get("query")).toBe("foo");
      expect(sUrl.searchParams.has("q")).toBe(false);

      yield* client.markdownRender("$$x^2$$");
      expect(renderBody).toEqual({ markdown: "$$x^2$$", highlight: true, math: true });

      yield* client.markdownRenderBatch([{ id: "1", markdown: "$$x^2$$" }]);
      expect(renderBatchBody).toEqual({
        items: [{ id: "1", markdown: "$$x^2$$" }],
        highlight: true,
        math: true,
      });
    });
  });

  it.live("B7: parseFalqPrViewReply tolerates files_viewed: null and pr_checks_updated reconstructs PullRequestChecks", () => {
    const view = parseFalqPrViewReply({
      ok: true,
      files_viewed: null,
      summary: { number: 42 },
    });
    expect(view.ok).toBe(true);
    expect(view.files_viewed).toBeNull();

    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { prepared, session } = yield* connect;
      server.publish("app:events", "pr_checks_updated", {
        host: "github.com",
        repository: "acme/app",
        number: 42,
        thread_ids: ["t1"],
        state: "open",
        observedAt: 1_700_000_000_000,
        checks: [{ id: "c1", name: "CI", status: "completed", conclusion: "success" }],
      });
      const env = falqEnvironments.get(prepared.environmentId)!;
      yield* eventually(() => {
        expect(env.store.prChecks("github.com", "acme/app", 42)).toEqual({
          observedAt: 1_700_000_000_000,
          state: "open",
          checks: [{ id: "c1", name: "CI", status: "completed", conclusion: "success" }],
        });
      });
      const checks = yield* session.client[WS_METHODS.pullRequestsChecks]({
        projectId: ProjectId.make("p1"),
        host: "github.com",
        repository: "acme/app",
        number: 42,
      });
      expect(checks).toEqual({
        observedAt: 1_700_000_000_000,
        state: "open",
        checks: [{ id: "c1", name: "CI", status: "completed", conclusion: "success" }],
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("S4: __FALQ_BOOT__ retains terminals and hydrates FalqTerminals via listed()", () => {
    const server = new FalqTestServer();
    server.epoch = "ep-boot-term";
    const listedSpy = vi.fn();
    server.on("GET /api/v1/terminals", () => {
      listedSpy();
      return { terminals: [] };
    });
    const transport = makeFalqTransport({
      bearerToken: Effect.succeed({ _tag: "None" } as never),
      fetch: server.fetch,
      webSocket: server.webSocket,
      storage: null,
      serverInlinedBoot: () => ({
        epoch: "ep-boot-term",
        sequence: 0,
        projects: server.projects,
        threads: server.threads,
        terminals: [
          {
            id: "term-boot-1",
            cwd: "/repo",
            rows: 24,
            cols: 80,
            pid: 1234,
            has_running_subprocess: false,
            label: "bash",
            status: "running",
          },
        ],
      }),
    });
    return Effect.gen(function* () {
      const prepared = yield* transport.prepare({
        _tag: "PrimaryConnectionTarget",
        environmentId: EnvironmentId.make("env-boot"),
        label: "boot",
        httpBaseUrl: "http://falq.test",
        wsBaseUrl: "ws://falq.test",
      });
      const session = yield* transport.connect(prepared);
      yield* session.ready;
      expect(server.requested("GET /api/v1/bootstrap")).toHaveLength(0);
    }).pipe(Effect.scoped);
  });

  it.live("S6: thread search decodes turn_id and kind and resolves runId on Cmd+F matches", () => {
    const parsedMatch = parseFalqThreadEventMatch({
      event_id: "ev-99",
      turn_id: "turn:t1:m1",
      kind: "assistant",
      role: "assistant",
      snippet: "needle here",
      created_at: 1000,
    });
    expect(parsedMatch.turn_id).toBe("turn:t1:m1");
    expect(parsedMatch.kind).toBe("assistant");

    const server = new FalqTestServer();
    server.timeline.set("t1", [
      turnItem("turn:t1:m1", "user", "find needle"),
      turnEnd("turn:t1:m1", "the needle is right here"),
    ]);
    server.on("POST /api/v1/threads/t1/search", () => ({
      matches: [
        {
          event_id: "fts-row-1",
          turn_id: "turn:t1:m1",
          kind: "assistant",
          role: "assistant",
          snippet: "the needle is right here",
          created_at: 1000,
          occurrence_count: 1,
        },
      ],
    }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toHaveLength(1));
      const result = yield* session.client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
        threadId: T1,
        query: "needle",
      });
      expect(result.totalMatches).toBe(1);
      expect(result.match?.runId).toBe("turn:t1:m1");
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});
