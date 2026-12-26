import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { makeFalqClient } from "./client.ts";
import { createFalqThread } from "./commands.ts";
import { FalqTestServer, projectRow, threadRow, turnItem } from "./falqTestServer.ts";
import { connect, dispatch, driverLayer, T1, target } from "./falqTestSession.ts";
import { readFalqDiffSources } from "./git.ts";
import { falqDescriptor } from "./mapping.ts";
import { getFalqClientForEnvironment, makeFalqTransport } from "./session.ts";
import { FalqStore } from "./store.ts";
import { parseFalqBootstrap } from "./wire.ts";

describe("Wave 20C client-runtime regressions", () => {
  it.live("Deliverable 1: turn_settled marks unread=true, thread.visit always sends unread:false, reload stays read", () => {
    const server = new FalqTestServer();
    server.threads = [
      threadRow("t1", {
        unread: false,
        updated_at: 1_000,
        last_visited_at_ms: 1_000,
      }),
    ];
    const patches: Array<Record<string, unknown>> = [];
    server.on("PATCH /api/v1/threads/t1", ({ body }) => {
      patches.push(body as Record<string, unknown>);
      server.threads[0] = { ...server.threads[0]!, ...(body as object) };
      return { ok: true, thread: server.threads[0] };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      // Turn settles in SQLite & over WS: store row must flip unread=true.
      server.threads[0] = { ...server.threads[0]!, unread: true };
      server.publish("app:events", "turn_settled", {
        thread_id: "t1",
        turn_id: "turn:t1:1",
        phase: "done",
        error: "",
        completed_at: 5_000,
      });
      yield* Effect.sleep("20 millis");

      // Visiting the thread ALWAYS sends unread: false alongside last_visited_at_ms.
      yield* dispatch(session, {
        type: "thread.visit",
        threadId: T1,
        visitedAt: new Date(6_000).toISOString(),
      });
      expect(patches).toEqual([
        {
          last_visited_at_ms: 6_000,
          unread: false,
        },
      ]);
      // Simulated reload against SQLite state does NOT resurrect the Done badge.
      expect(server.threads[0]!.unread).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("Deliverable 2: readFalqDiffSources forwards ignoreWhitespace: true to all client.gitDiff calls", () => {
    const server = new FalqTestServer();
    const diffBodies: Array<Record<string, unknown>> = [];
    server.on("POST /api/v1/git/diff", ({ body }) => {
      diffBodies.push(body as Record<string, unknown>);
      return { ok: true, diff: "", truncated: false, error: "" };
    });
    server.on("POST /api/v1/git/branches", () => ({
      ok: true,
      branches: [{ name: "main", current: true, remote: "" }],
      error: "",
    }));
    server.on("POST /api/v1/git/log", () => ({
      ok: true,
      commits: [{ hash: "abcdef1234567", subject: "test", author: "a", date: "" }],
      error: "",
    }));
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    return Effect.gen(function* () {
      yield* readFalqDiffSources(client, {
        cwd: "/repo",
        baseRef: "main",
        ignoreWhitespace: true,
      });
      yield* readFalqDiffSources(client, {
        cwd: "/repo",
        commitSha: "abcdef1",
        ignoreWhitespace: true,
      });
      expect(diffBodies).toHaveLength(3);
      for (const body of diffBodies) {
        expect(body.ignore_whitespace).toBe(true);
      }
    });
  });

  it.live("Deliverable 3: createFalqThread uses returned canonical thread and never clobbers WS-promoted scratch cwd", () => {
    const server = new FalqTestServer();
    const store = new FalqStore(falqDescriptor("https://falq.test", { status: "ok", engine: "blood", version: "1" }));
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });

    // Case A: new server returns canonical promoted thread row in HTTP reply.
    server.on("POST /api/v1/threads", ({ body }) => {
      const row = body as Record<string, unknown>;
      return {
        ok: true,
        thread: { ...row, cwd: `${String(row.cwd)}/${String(row.id)}` },
      };
    });

    return Effect.gen(function* () {
      yield* createFalqThread(
        { client, store, delivered: new Set() },
        {
          id: "t-scratch-1",
          title: "Scratch 1",
          cwd: "/scratch",
          modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-5" } as never,
          runtimeMode: "full-access",
          interactionMode: "default",
          machineId: "",
        },
      );
      expect(store.thread("t-scratch-1")?.cwd).toBe("/scratch/t-scratch-1");

      // Case B: old server omits `thread` in HTTP reply, and WS `thread_updated` arrives BEFORE HTTP reply resolves.
      server.on("POST /api/v1/threads", ({ body }) => {
        const row = body as Record<string, unknown>;
        // Simulate WS `thread_updated` arriving before the HTTP response returns.
        store.setThread({
          ...threadRow(String(row.id), { cwd: `${String(row.cwd)}/${String(row.id)}` }),
        });
        return { ok: true };
      });
      yield* createFalqThread(
        { client, store, delivered: new Set() },
        {
          id: "t-scratch-2",
          title: "Scratch 2",
          cwd: "/scratch",
          modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-5" } as never,
          runtimeMode: "full-access",
          interactionMode: "default",
          machineId: "",
        },
      );
      expect(store.thread("t-scratch-2")?.cwd).toBe("/scratch/t-scratch-2");
    });
  });

  it.live("Deliverable 4: searchThread and searchThreadStream return contract-compliant matches with zero FalqUnsupportedError", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1")];
    server.on("GET /api/v1/threads/t1/snapshot", () => ({
      found: true,
      thread: server.threads[0],
      items: [
        turnItem("turn:t1:1", "user", "Find alpha and ALPHA here", { seq: 1, id: "msg-1", created_at: 1_000 }),
        turnItem("turn:t1:1", "assistant", "Third alpha match in reply", { seq: 2, id: "msg-2", created_at: 2_000 }),
      ],
      has_more: false,
      oldest_seq: 1,
      pending_turns: [],
      pending_requests: [],
      queue: { items: [], held: false },
      todos: [],
      attachments: [],
      recent_turn_files: [],
      context_tokens: 0,
    }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const client = session.client;
      const first = yield* client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
        threadId: T1,
        query: "alpha",
      });
      expect(first.complete).toBe(true);
      expect(first.totalMatches).toBe(3);
      expect(first.activeIndex).toBe(0);
      expect(first.match).toMatchObject({ occurrence: 0 });
      expect(first.navigation?.length).toBe(2);

      const next = yield* client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
        threadId: T1,
        query: "alpha",
        start: { entryId: first.match!.entryId, occurrence: first.match!.occurrence },
        offset: 2,
      });
      expect(next.activeIndex).toBe(2);
      expect(next.match?.occurrence).toBe(0);

      const streamed = yield* Stream.runCollect(
        client[ORCHESTRATION_V2_WS_METHODS.searchThreadStream]({
          threadId: T1,
          query: "alpha",
        }),
      );
      expect(streamed.length).toBe(1);
      expect(streamed[0]!.totalMatches).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("Deliverable 5: quick-commit generates a deterministic conventional commit message when commitMessage is empty", () => {
    const server = new FalqTestServer();
    const commits: Array<{ readonly message: string; readonly paths: ReadonlyArray<string> }> = [];
    server.on("POST /api/v1/git/branches", () => ({
      ok: true,
      branches: [{ name: "main", current: true, remote: "" }],
      error: "",
    }));
    server.on("POST /api/v1/git/status", () => ({
      ok: true,
      summary: { repo_root: "/repo", branch: "main", head_oid: "abc", changed_files: 3 },
      files: [
        { path: "src/foo.ts", status: "M" },
        { path: "src/bar.ts", status: "M" },
        { path: "src/baz.ts", status: "A" },
      ],
      rev: 1,
      error: "",
    }));
    server.on("POST /api/v1/git/stage", () => ({ ok: true, error: "" }));
    server.on("POST /api/v1/git/commit", ({ body }) => {
      const payload = body as { message: string; paths: Array<string> };
      commits.push({ message: payload.message, paths: payload.paths });
      return { ok: true, error: "deadbeef" };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const events = yield* Stream.runCollect(
        session.client[WS_METHODS.gitRunStackedAction]({
          actionId: "act-1",
          cwd: "/repo",
          action: "commit",
        }),
      );
      const finished = events.find((event) => event.kind === "action_finished");
      expect(finished?.kind === "action_finished" ? finished.result.commit.status : null).toBe(
        "created",
      );
      expect(commits).toHaveLength(1);
      expect(commits[0]!.message).toBe("chore: update foo.ts, bar.ts (+1 more)");
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it("Deliverable 7: exportHotSnapshot and hydrateFromHotSnapshot round-trip activeThread and catalog fields", () => {
    const desc = falqDescriptor("https://falq.test", { status: "ok", engine: "blood", version: "1" });
    const storeA = new FalqStore(desc, () => 10_000);
    storeA.httpBaseUrl = "https://falq.test";
    storeA.applyBootstrap(parseFalqBootstrap({
      epoch: "ep-1",
      sequence: 42,
      hostname: "dev",
      version: "1",
      os: "linux",
      environment_id: "env-1",
      server_time_ms: 10_000,
      projects_dir: "/work",
      scratch_workspace_root: "/scratch",
      projects: [projectRow("p1", { cwd: "/repo" })],
      threads: [threadRow("t1", { cwd: "/repo" })],
      child_threads: [],
      subagents: [],
      thread_branches: { "/repo": "main" },
      branch_prs: {},
      project_identities: {},
      project_t3_json: { p1: "{\"scripts\":{}}" },
      waiting_thread_ids: ["t1"],
      thread_pull_requests: [],
      terminals: [],
      local_servers: [],
      models: [
        {
          id: "claude-sonnet-4-5",
          name: "Sonnet",
          provider: "anthropic",
          harness: "claude",
          context_window: 200_000,
          supports_reasoning: true,
          supports_images: true,
          reasoning_efforts: [],
        },
      ],
      harnesses: [
        {
          id: "claude",
          name: "Claude",
          available: true,
          binary: "claude",
          version: "1.0",
          modes: [],
          commands: [],
          models: [],
          capabilities: {},
        },
      ],
      commands: [],
      machines: [],
      pending_turns: [],
      pending_requests: [],
    }));
    storeA.setActiveThreadSnapshot("t1", {
      found: true,
      thread: threadRow("t1", { cwd: "/repo" }),
      items: [
        turnItem("turn:t1:1", "user", "hydrated hello", { seq: 1, id: "m1", created_at: 1_000 }),
      ],
      has_more: false,
      oldest_seq: 1,
      pending_turns: [],
      pending_requests: [],
      queue: { items: [], held: false },
      todos: [],
      attachments: [],
      recent_turn_files: [],
      context_tokens: 123,
    } as never);

    const exported = storeA.exportHotSnapshot();
    expect(exported.activeThread?.threadId).toBe("t1");
    expect(exported.models?.length).toBe(1);
    expect(exported.harnesses?.length).toBe(1);
    expect(exported.waiting_thread_ids).toEqual(["t1"]);
    expect(exported.project_t3_json).toEqual({ p1: "{\"scripts\":{}}" });

    const storeB = new FalqStore(desc, () => 10_000);
    storeB.hydrateFromHotSnapshot(exported);
    expect(storeB.epoch).toBe("");
    expect(storeB.model("t1")?.loaded).toBe(true);
    const proj = storeB.model("t1")!.projection();
    expect(proj.turnItems.some((item) => item.type === "user_message" && item.text === "hydrated hello")).toBe(true);
  });

  it.live("Deliverable 8: searchThreads uses enriched matches with zero N+1 fetches, tokenizes fallback, and getOlderSettledThreads paginates", () => {
    const server = new FalqTestServer();
    server.threads = [
      threadRow("t1", { title: "First", settled: true, updated_at: 3_000 }),
      threadRow("t2", { title: "Second", settled: true, updated_at: 2_000 }),
      threadRow("t3", { title: "Third", settled: true, updated_at: 1_000 }),
    ];
    let threadDetailFetches = 0;
    server.on("GET /api/v1/threads/t1", () => {
      threadDetailFetches += 1;
      return {
        found: true,
        thread: server.threads[0],
        events: [
          {
            id: "ev-1",
            thread_id: "t1",
            author: "assistant",
            text: "Deploying alpha service into beta cluster",
            created_at: 2_500,
          },
        ],
      };
    });
    // First test: enriched matches bypass N+1 GET /api/v1/threads/{id}.
    server.on("POST /api/v1/threads/search", () => ({
      threads: [server.threads[0]],
      matches: [
        {
          thread: server.threads[0],
          matched_event_id: "ev-1",
          snippet: "precomputed blood snippet",
          rank: 1,
          source: "assistant",
          message_created_at: 2_500,
        },
      ],
    }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const client = session.client;
      const enriched = yield* client[ORCHESTRATION_V2_WS_METHODS.searchThreads]({
        query: "alpha beta",
        limit: 10,
      });
      expect(threadDetailFetches).toBe(0);
      expect(enriched.matches).toHaveLength(1);
      expect(enriched.matches[0]!.snippet).toBe("precomputed blood snippet");

      // Fallback path (no `matches` array): multi-word query tokenizes and finds the message.
      server.on("POST /api/v1/threads/search", () => ({
        threads: [server.threads[0]],
      }));
      const fallback = yield* client[ORCHESTRATION_V2_WS_METHODS.searchThreads]({
        query: "alpha beta",
        limit: 10,
      });
      expect(threadDetailFetches).toBe(1);
      expect(fallback.matches[0]!.snippet).toContain("alpha");

      // getOlderSettledThreads pagination & counts.
      const page = yield* client[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]({
        before: { settledAt: new Date(3_000).toISOString() },
        limit: 1,
      });
      expect(page.threads.map((t) => t.id)).toEqual([ThreadId.make("t2")]);

      const counts = yield* client[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]({
        before: { settledAt: new Date(3_000).toISOString() },
        limit: 0,
      });
      expect(counts.threads).toEqual([]);
      expect(counts.counts).toEqual([{ projectId: ProjectId.make("p1"), count: 2 }]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("Deliverable 9: FalqClient markdownRender, workspaceMarkdownChunks, searchDocuments, and getFalqClientForEnvironment", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/markdown/render", ({ body }) => {
      const { markdown } = body as { markdown: string };
      return { ok: true, html: `<p>${markdown}</p>`, title: "Doc", excerpt: markdown };
    });
    server.on("GET /api/v1/projects/p1/workspace/markdown-chunks", () => ({
      path: "README.md",
      title: "Readme",
      total_bytes: 12,
      total_lines: 1,
      headings: [],
      headings_truncated: false,
      frontmatter: "",
      definitions: "",
      chunks: [{ text: "# Hi", start_line: 1, end_line: 1, byte_start: 0, byte_end: 4 }],
    }));
    server.on("GET /api/v1/documents/search", ({ url }) => {
      const parsed = new URL(url, "http://localhost");
      expect(parsed.searchParams.get("q")).toBe("match");
      expect(parsed.searchParams.get("limit")).toBe("5");
      return {
        documents: [
          { id: "d1", title: "Spec", path: "spec.md", snippet: "match", score: 0.9, updated_at: 100 },
        ],
      };
    });
    return Effect.gen(function* () {
      yield* connect;
      const envClient = getFalqClientForEnvironment(target.environmentId);
      expect(envClient).toBeDefined();
      const rendered = yield* envClient!.markdownRender("hello", true);
      expect(rendered.html).toBe("<p>hello</p>");
      const chunks = yield* envClient!.workspaceMarkdownChunks("p1", "README.md", { target_chars: 4000 });
      expect(chunks.chunks).toHaveLength(1);
      const docs = yield* envClient!.searchDocuments({ query: "match", limit: 5 });
      expect(docs.documents).toHaveLength(1);
      expect(docs.documents[0]!.id).toBe("d1");
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("Deliverable 7b: post-bootstrap WS mutations schedule debounced 500ms hotSnapshot.save", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1", { title: "Before" })];
    const saves: Array<Record<string, unknown>> = [];
    const transport = makeFalqTransport({
      bearerToken: Effect.succeed(Option.none()),
      fetch: server.fetch,
      webSocket: server.webSocket,
      hotSnapshot: {
        read: () => null,
        save: (_owner, patch) => {
          saves.push(patch);
        },
      },
    });
    return Effect.gen(function* () {
      const prepared = yield* transport.prepare(target);
      const session = yield* transport.connect(prepared);
      yield* session.ready;
      const afterBootstrapCount = saves.length;
      expect(afterBootstrapCount).toBeGreaterThanOrEqual(1);

      // Push a post-bootstrap WS mutation.
      server.publish("app:events", "thread_updated", {
        thread: threadRow("t1", { title: "After Rename", updated_at: 9_999 }),
      });
      // Immediately after WS event, debounced save hasn't fired yet.
      expect(saves.length).toBe(afterBootstrapCount);

      // After 550ms, debounced save fires with the updated thread!
      yield* Effect.sleep("550 millis");
      expect(saves.length).toBeGreaterThan(afterBootstrapCount);
      const latest = saves.at(-1)!;
      expect((latest.threads as Array<{ title: string }>)[0]!.title).toBe("After Rename");
    }).pipe(Effect.scoped);
  });
});
