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
      const row = { ...projectRow("p1") };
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
      yield* client.steer("t/1", "left");
      yield* client.confirm("t/1", "call", true);
      yield* client.answer("t/1", "call", "blue");
      yield* client.secret("t/1", "call", "KEY", "v");
      yield* client.abort("t/1");
      expect(server.requests.map(({ path, body }) => [path.split("/").at(-1), body])).toEqual([
        ["send", { prompt: "go", op_id: "op", attachment_ids: ["b1"], sync: false }],
        ["steer", { prompt: "left" }],
        ["confirm", { call_id: "call", approved: true }],
        ["answer", { call_id: "call", answer: "blue" }],
        ["secret", { call_id: "call", key: "KEY", value: "v" }],
        ["abort", undefined],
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
      const found = yield* client.workspaceSearch("p1", "a", 5);
      expect(found.results[0]?.path).toBe("a.ts");
      const matches = yield* client.workspaceGrep("p1", "x+", 9);
      expect(matches.matches[0]).toMatchObject({ line: 3, column: 5 });
      expect((yield* client.readFile("p1", "a.ts")).content).toBe("hé");
      yield* client.writeFile("p1", "a.ts", "new");

      expect(server.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/v1/workspace/entries?project_id=p1&path=&depth=0",
        "GET /api/v1/workspace/search?project_id=p1&q=a&limit=5",
        "GET /api/v1/workspace/grep?project_id=p1&q=x%2B&limit=9",
        "GET /api/v1/workspace/file?project_id=p1&path=a.ts",
        "PUT /api/v1/workspace/file",
      ]);
      expect(server.requests.at(-1)?.body).toEqual({
        project_id: "p1",
        path: "a.ts",
        content: "new",
      });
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
      ]) {
        server.on(`POST /api/v1/git/${action}`, () => ({ ok: true }));
      }
      yield* client.gitStatus("/repo");
      yield* client.gitBranches("/repo");
      yield* client.gitDiff("/repo", true);
      yield* client.gitStage("/repo", ["a"]);
      yield* client.gitUnstage("/repo", "all");
      yield* client.gitCommit("/repo", "msg");
      yield* client.gitCheckout("/repo", "b", true);
      yield* client.gitPull("/repo");
      yield* client.gitPush("/repo", { set_upstream: true });
      yield* client.gitCreateWorktree("/repo", "/repo.worktrees/b", "b");
      expect(server.requests.map(({ body }) => body)).toEqual([
        { dir: "/repo" },
        { dir: "/repo" },
        { dir: "/repo", staged: true },
        { cwd: "/repo", paths: ["a"] },
        { cwd: "/repo", all: true },
        { dir: "/repo", message: "msg", paths: [] },
        { cwd: "/repo", branch: "b", create: true },
        { cwd: "/repo" },
        { cwd: "/repo", set_upstream: true },
        { repo_dir: "/repo", path: "/repo.worktrees/b", branch: "b" },
      ]);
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
