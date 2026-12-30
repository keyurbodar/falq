import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeFalqClient } from "./client.ts";
import { FalqTestServer, projectRow } from "./falqTestServer.ts";
import { falqHttpUrl, falqSocketProtocols, falqSocketUrl } from "./url.ts";

function setup(options: { token?: string; httpBaseUrl?: string } = {}) {
  const server = new FalqTestServer();
  return { server, client: makeFalqClient({ ...options, fetch: server.fetch }) };
}

describe("Falq URLs", () => {
  it("are relative to the page unless a base is configured", () => {
    expect(falqHttpUrl(undefined, "/api/v1/bootstrap")).toBe("/api/v1/bootstrap");
    expect(falqHttpUrl("https://falq.example:8443/", "/api/v1/bootstrap")).toBe(
      "https://falq.example:8443/api/v1/bootstrap",
    );
  });

  it("escape queries and leave out what is not set", () => {
    expect(falqHttpUrl(undefined, "/x", { q: "a b&c", limit: undefined, depth: 0 })).toBe(
      "/x?q=a+b%26c&depth=0",
    );
  });

  it("use ws for http and wss for https on the same host and port", () => {
    expect(falqSocketUrl("http://127.0.0.1:8787/", "/ws")).toBe("ws://127.0.0.1:8787/ws");
    expect(falqSocketUrl("https://falq.example/some/page", "/ws")).toBe("wss://falq.example/ws");
    expect(falqSocketUrl("wss://falq.example/", "/ws/terminals/a")).toBe(
      "wss://falq.example/ws/terminals/a",
    );
  });

  it("carry the key in a socket's subprotocols, never in its URL", () => {
    expect(falqSocketProtocols(null)).toEqual(["falq.v1"]);
    expect(falqSocketProtocols("k3y")).toEqual(["falq.v1", "falq.bearer.k3y"]);
  });
});

describe("FalqClient", () => {
  it.effect("asks the page's own origin, with no key, CORS or credentials settings", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      const bootstrap = yield* client.bootstrap;
      expect(bootstrap.threads.map((thread) => thread.id)).toEqual(["t1"]);

      const [request] = server.requests;
      expect(request?.url).toBe("/api/v1/bootstrap");
      expect([...request!.headers.keys()]).toEqual([]);
      expect(request?.init).not.toHaveProperty("mode");
      expect(request?.init).not.toHaveProperty("credentials");
    }),
  );

  it.effect("sends the key only when one is configured", () =>
    Effect.gen(function* () {
      const { server, client } = setup({ token: "k3y" });
      server.key = "k3y";
      yield* client.pendingTurns;
      expect(server.requests[0]?.headers.get("authorization")).toBe("Bearer k3y");

      const refused = yield* Effect.flip(makeFalqClient({ fetch: server.fetch }).pendingTurns);
      expect(refused).toMatchObject({
        status: 401,
        code: "unauthorized",
        message: "Missing token",
      });
    }),
  );

  it.effect("tells a server it cannot reach from a reply it cannot read", () =>
    Effect.gen(function* () {
      const down = makeFalqClient({ fetch: () => Promise.reject(new TypeError("no route")) });
      expect(yield* Effect.flip(down.health)).toMatchObject({ status: 0, code: "unreachable" });

      const { server, client } = setup();
      server.on("GET /api/v1/bootstrap", () => new Response("<html>proxy</html>"));
      expect(yield* Effect.flip(client.bootstrap)).toMatchObject({
        status: 200,
        code: "invalid_response",
      });
      server.on("GET /api/v1/bootstrap", () => new Response("Bad gateway", { status: 502 }));
      expect(yield* Effect.flip(client.bootstrap)).toMatchObject({ status: 502, code: "http_502" });
    }),
  );

  it.effect("fails on a 200 that says it was rejected", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      server.on("POST /api/v1/projects", () => ({ ok: false, error: "id is taken" }));
      const row = { ...projectRow("p1"), default_harness: "" };
      expect(yield* Effect.flip(client.createProject(row))).toMatchObject({
        status: 200,
        code: "rejected",
        message: "id is taken",
      });
    }),
  );

  it.effect("starts, steers, answers and stops turns", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      const ok = () => ({ ok: true, turn_id: "turn:t/1:op", steered: true, phase: "running" });
      for (const action of ["send", "steer", "abort", "confirm", "answer", "secret"]) {
        server.on(`POST /api/v1/threads/t%2F1/${action}`, ok);
      }
      yield* client.send("t/1", { prompt: "go", op_id: "op", attachment_ids: ["b1"] });
      yield* client.steer("t/1", { prompt: "left", op_id: "op2" });
      yield* client.confirm("t/1", {
        call_id: "call",
        approved: false,
        decision: "decline",
        feedback: "use rg",
      });
      yield* client.answer("t/1", { call_id: "call", answer: "blue" });
      yield* client.secret("t/1", "call", "KEY", "v");
      yield* client.abort("t/1", { hold_queue: true });
      expect(server.requests.map(({ path, body }) => [path.split("/").at(-1), body])).toEqual([
        ["send", { prompt: "go", op_id: "op", attachment_ids: ["b1"], sync: false }],
        ["steer", { prompt: "left", op_id: "op2" }],
        ["confirm", { call_id: "call", approved: false, decision: "decline", feedback: "use rg" }],
        ["answer", { call_id: "call", answer: "blue" }],
        ["secret", { call_id: "call", key: "KEY", value: "v" }],
        ["abort", { hold_queue: true }],
      ]);
    }),
  );

  it.effect("lists, searches, greps, reads and writes a project's files", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      server.on("GET /api/v1/workspace/entries", () => ({
        entries: [{ name: "src", path: "src", kind: "dir" }],
      }));
      server.on("GET /api/v1/workspace/search", () => ({ results: [{ path: "a.ts" }] }));
      server.on("GET /api/v1/workspace/grep", () => ({
        matches: [{ path: "a.ts", line: 3, column: 5, snippet: "let x" }],
      }));
      server.on("GET /api/v1/workspace/file", () => ({ ok: true, path: "a.ts", content: "hé" }));
      server.on("PUT /api/v1/workspace/file", () => ({ ok: true }));

      const listed = yield* client.workspaceEntries("p1", { path: "", depth: 0 });
      expect(listed.entries).toEqual([{ name: "src", path: "src", kind: "dir" }]);
      const found = yield* client.workspaceSearch("p1", { q: "a", limit: 5, cwd: "/wt" });
      expect(found.results[0]?.path).toBe("a.ts");
      const matches = yield* client.workspaceGrep("p1", { q: "x+", limit: 9 });
      expect(matches.matches[0]).toMatchObject({ line: 3, column: 5 });
      expect((yield* client.readFile("p1", { path: "a.ts", cwd: "/wt" })).content).toBe("hé");
      yield* client.writeFile("p1", { path: "a.ts", content: "new", cwd: "/wt" });

      expect(server.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/v1/workspace/entries?project_id=p1&path=&depth=0",
        "GET /api/v1/workspace/search?project_id=p1&q=a&limit=5&cwd=%2Fwt",
        "GET /api/v1/workspace/grep?project_id=p1&q=x%2B&limit=9",
        "GET /api/v1/workspace/file?project_id=p1&path=a.ts&cwd=%2Fwt",
        "PUT /api/v1/workspace/file",
      ]);
      expect(server.requests.at(-1)?.body).toEqual({
        project_id: "p1",
        path: "a.ts",
        content: "new",
        cwd: "/wt",
      });
    }),
  );

  it.effect("fetches a server-side markdown outline for a workspace file", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      server.on("GET /api/v1/projects/p1/workspace/markdown-outline", () => ({
        path: "docs/README.md",
        title: "Overview",
        total_bytes: 2048,
        total_lines: 80,
        headings_truncated: false,
        headings: [
          {
            level: 1,
            slug: "overview",
            text: "Overview",
            start_line: 1,
            end_line: 40,
            byte_start: 0,
            byte_end: 1024,
          },
        ],
      }));

      const outline = yield* client.workspaceMarkdownOutline("p1", "docs/README.md");
      expect(outline).toEqual({
        path: "docs/README.md",
        title: "Overview",
        total_bytes: 2048,
        total_lines: 80,
        headings_truncated: false,
        headings: [
          {
            level: 1,
            slug: "overview",
            text: "Overview",
            start_line: 1,
            end_line: 40,
            byte_start: 0,
            byte_end: 1024,
          },
        ],
      });
      expect(server.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/v1/projects/p1/workspace/markdown-outline?path=docs%2FREADME.md",
      ]);
    }),
  );

  it.effect("sends git actions with the folder field each one reads", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      for (const action of [
        "status",
        "branches",
        "diff",
        "stage",
        "unstage",
        "commit",
        "checkout",
        "pull",
        "push",
        "worktree/create",
        "worktree/remove",
        "init",
        "branch/create",
        "upstream",
        "file-at-ref",
      ]) {
        server.on(`POST /api/v1/git/${action}`, () => ({ ok: true }));
      }
      yield* client.gitStatus("/repo");
      yield* client.gitBranches("/repo");
      yield* client.gitDiff("/repo", { base_ref: "main" });
      yield* client.gitStage("/repo", ["a"]);
      yield* client.gitUnstage("/repo", "all");
      yield* client.gitCommit("/repo", "msg");
      yield* client.gitCheckout("/repo", "b", true);
      yield* client.gitPull("/repo");
      yield* client.gitPush("/repo", { set_upstream: true });
      yield* client.gitCreateWorktree({
        repo_dir: "/repo",
        path: "/repo.worktrees/b",
        branch: "b",
        base_ref: "main",
        reset_existing: true,
      });
      yield* client.gitRemoveWorktree("/repo", "/repo.worktrees/b", true);
      yield* client.gitInit("/new");
      yield* client.gitCreateBranch("/repo", { branch: "c", switch_to: true });
      yield* client.gitUpstream("/repo");
      yield* client.gitFileAtRef("/repo", "HEAD", "a");
      expect(server.requests.map(({ body }) => body)).toEqual([
        { dir: "/repo" },
        { dir: "/repo" },
        { dir: "/repo", base_ref: "main" },
        { cwd: "/repo", paths: ["a"] },
        { cwd: "/repo", all: true },
        { dir: "/repo", message: "msg", paths: [] },
        { cwd: "/repo", branch: "b", create: true },
        { cwd: "/repo" },
        { cwd: "/repo", set_upstream: true },
        {
          repo_dir: "/repo",
          path: "/repo.worktrees/b",
          branch: "b",
          base_ref: "main",
          reset_existing: true,
        },
        { repo_dir: "/repo", path: "/repo.worktrees/b", branch: "", force: true },
        { dir: "/new" },
        { dir: "/repo", branch: "c", switch_to: true },
        { dir: "/repo" },
        { dir: "/repo", git_ref: "HEAD", path: "a" },
      ]);
    }),
  );

  it.effect("asks about a thread, its asides, agents and routines", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      const topic = { id: "b1", thread_id: "t1", title: "Aside" };
      const turn = { id: "x", question: "why?", answer: "so", status: "done" };
      server.on("GET /api/v1/threads/t1/btw", () => ({ topics: [{ topic, turns: [turn] }] }));
      server.on("POST /api/v1/threads/t1/btw", () => ({ ok: true, topic_id: "b1", turn_id: "x" }));
      server.on("DELETE /api/v1/threads/t1/btw/b1", () => ({ ok: true }));
      server.on("GET /api/v1/threads/t1/usage", () => ({
        thread_id: "t1",
        total: { input_tokens: 5, cost_usd: "0.01" },
        direct: {},
        children: {},
        child_count: 2,
      }));
      server.on("GET /api/v1/threads/t1/context", () => ({
        ok: true,
        breakdown: { model: "m", context_window: 100, total_tokens: 40, usage_pct: 40.5 },
      }));
      server.on("GET /api/v1/harnesses", () => ({ harnesses: [{ id: "adk", installed: true }] }));
      server.on("POST /api/v1/harnesses/adk/probe", () => ({ ok: true, version: "1" }));
      server.on("GET /api/v1/acp-registry", () => ({ agents: [{ id: "gemini" }] }));
      const routine = { id: "r1", name: "Daily", schedule: "0 9 * * *", prompt: "go" };
      server.on("GET /api/v1/routines", () => ({ routines: [routine] }));
      for (const route of [
        "POST /api/v1/routines",
        "DELETE /api/v1/routines/r1",
        "POST /api/v1/routines/r1/run",
      ]) {
        server.on(route, () => ({ ok: true }));
      }

      expect((yield* client.askBtw("t1", { question: "why?" })).topic_id).toBe("b1");
      expect((yield* client.btwTopics("t1")).topics[0]).toMatchObject({ topic, turns: [turn] });
      yield* client.deleteBtw("t1", "b1");
      expect(yield* client.threadUsage("t1")).toMatchObject({
        total: { input_tokens: 5, cost_usd: "0.01" },
        direct: { input_tokens: 0 },
        child_count: 2,
      });
      expect((yield* client.threadContext("t1")).breakdown).toMatchObject({ total_tokens: 40 });
      expect((yield* client.harnesses).harnesses[0]?.id).toBe("adk");
      expect((yield* client.probeHarness("adk")).version).toBe("1");
      expect((yield* client.acpRegistry).agents[0]).toMatchObject({ id: "gemini" });
      const [saved] = (yield* client.routines).routines;
      yield* client.saveRoutine(saved!);
      yield* client.runRoutine("r1");
      yield* client.deleteRoutine("r1");
      expect(server.requested("POST /api/v1/routines")[0]?.body).toMatchObject(routine);
    }),
  );

  it.effect("reads btw rejection errors from result.error as well as top-level error", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      server.on("POST /api/v1/threads/t1/btw", () => ({
        ok: false,
        topic_id: "b1",
        turn_id: "x",
        result: {
          answer: "",
          inject_text: "",
          status: "error",
          error: "side chat model unavailable",
        },
      }));
      expect(yield* Effect.flip(client.askBtw("t1", { question: "why?" }))).toMatchObject({
        status: 200,
        code: "rejected",
        message: "side chat model unavailable",
      });

      server.on("POST /api/v1/threads/t1/btw", () => ({
        ok: false,
        topic_id: "b1",
        turn_id: "x",
        error: "top-level btw failure",
      }));
      expect(yield* Effect.flip(client.askBtw("t1", { question: "why?" }))).toMatchObject({
        status: 200,
        code: "rejected",
        message: "top-level btw failure",
      });
    }),
  );

  it.effect("sends async_run: true on askBtw and decodes pending replies and windowed file reads", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      server.on("POST /api/v1/threads/t1/btw", () => ({
        ok: true,
        topic_id: "b-async",
        turn_id: "t-async",
        pending: true,
      }));
      const btw = yield* client.askBtw("t1", { question: "quick check" });
      expect(btw).toMatchObject({
        ok: true,
        topic_id: "b-async",
        turn_id: "t-async",
        pending: true,
      });
      expect(server.requested("POST /api/v1/threads/t1/btw")[0]?.body).toMatchObject({
        question: "quick check",
        async_run: true,
      });

      server.on("GET /api/v1/workspace/file", () => ({
        ok: true,
        path: "big.log",
        content: "line 10\nline 11\n",
        size_bytes: 100_000,
        truncated: true,
        total_lines: 5000,
        start_line: 10,
        end_line: 11,
      }));
      const file = yield* client.readFile("p1", {
        path: "big.log",
        start_line: 10,
        line_count: 2,
      });
      expect(file).toMatchObject({
        ok: true,
        total_lines: 5000,
        start_line: 10,
        end_line: 11,
      });
      const fileReq = server.requested("GET /api/v1/workspace/file")[0]!;
      const params = new URL(fileReq.url, "http://falq.test").searchParams;
      expect(params.get("start_line")).toBe("10");
      expect(params.get("line_count")).toBe("2");
    }),
  );

  it.effect("says so when this version of Falq lacks an endpoint", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      const asked = [
        client.compactThread("t1", ""),
        client.forceStop("t1"),
        client.probeHarness("adk"),
        client.acpRegistry,
        client.installAcpAgent("x"),
        client.deleteRoutine("r1"),
        client.runRoutine("r1"),
      ];
      for (const request of asked) {
        expect(yield* Effect.flip(Effect.asVoid<unknown, Error, never>(request))).toMatchObject({
          _tag: "FalqRequestError",
          code: "unsupported",
        });
      }
      // Its own 404 is about the thread, not the endpoint.
      server.on("POST /api/v1/threads/t1/compact", () =>
        Response.json({ code: "unknown_thread", message: "no thread 't1'" }, { status: 404 }),
      );
      expect(yield* Effect.flip(client.compactThread("t1", ""))).toMatchObject({
        code: "unknown_thread",
      });
    }),
  );

  it.effect("uploads a file's bytes as they are", () =>
    Effect.gen(function* () {
      const { server, client } = setup({ token: "k3y" });
      server.on("POST /api/v1/blobs/raw", () => ({
        ok: true,
        id: "b1",
        url: "/api/v1/blobs/b1/raw",
      }));
      const file = new Blob([new Uint8Array([0, 255, 10])]);
      const stored = yield* client.uploadBlob(file, { name: "né w.bin", mimeType: "image/png" });
      expect(stored.id).toBe("b1");

      const [request] = server.requests;
      expect(request?.body).toBe(file);
      expect(Object.fromEntries(request!.headers)).toEqual({
        authorization: "Bearer k3y",
        "content-type": "image/png",
        "x-filename": "n%C3%A9%20w.bin",
      });
    }),
  );

  it.effect("tells a missing file from a server that fails", () =>
    Effect.gen(function* () {
      const { server, client } = setup();
      expect(yield* client.reachable("/api/v1/blobs/none/raw")).toBe(false);
      server.on("GET /api/v1/blobs/b/raw", () => new Response("x", { status: 206 }));
      expect(yield* client.reachable("/api/v1/blobs/b/raw")).toBe(true);
      server.on("GET /api/v1/blobs/b/raw", () => new Response("", { status: 500 }));
      expect(yield* Effect.flip(client.reachable("/api/v1/blobs/b/raw"))).toMatchObject({
        status: 500,
      });
    }),
  );
});
