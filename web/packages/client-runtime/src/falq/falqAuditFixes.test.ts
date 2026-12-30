import { describe, expect, it } from "@effect/vitest";
import { NodeId, ProjectId, ThreadId, TurnItemId } from "@falq/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@falq/contracts/orchestrationV2";
import { WS_METHODS } from "@falq/contracts/rpc";
import { SourceControlProviderKind } from "@falq/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { makeFalqClient } from "./client.ts";
import { projectRow, threadRow } from "./falqTestServer.ts";
import { githubIssueHandlers } from "./githubIssues.ts";
import { falqDescriptor } from "./mapping.ts";
import { makeFalqMethods } from "./methods.ts";
import {
  decodePullRequestArtifacts,
  decodePullRequestFilterOptions,
  decodePullRequestListStats,
  decodePullRequestReviewGuideResult,
  decodePullRequestStack,
  pullRequestHandlers,
} from "./pullRequests.ts";
import { serverAndPeerHandlers } from "./serverAndPeers.ts";
import { FalqStore } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import { decodeFalqEvent, parseFalqBootstrap } from "./wire.ts";
import { mapWorkflowDefinitionFiles } from "./workflows.ts";

function makeTestStore() {
  const store = new FalqStore(
    falqDescriptor("http://127.0.0.1:8787", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
    }),
    () => 1_700_000_000_000,
  );
  store.httpBaseUrl = "http://127.0.0.1:8787";
  store.applyBootstrap(
    parseFalqBootstrap({
      epoch: "e1",
      sequence: 1,
      server_time_ms: 1_700_000_000_000,
      projects: [projectRow("proj-1", { name: "Falq", cwd: "/repo/falq" })],
      threads: [
        threadRow("thr-parent", { project_id: "proj-1", cwd: "/repo/falq", title: "Parent" }),
        threadRow("thr-child", {
          project_id: "proj-1",
          cwd: "/repo/falq",
          parent_thread_id: "thr-parent",
          title: "Child worker",
          brief: "Inspect PR decoders",
        }),
      ],
    }),
    [],
    [],
  );
  return store;
}

describe("Web & Client-Runtime Forensic Audit fixes", () => {
  it("unlocks all 23 built capability flags on falqDescriptor", () => {
    const desc = falqDescriptor("http://127.0.0.1:8787", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
    });
    const requiredFlags = [
      "issues",
      "issueLinkedThreads",
      "hostPressure",
      "triage",
      "projectOrganization",
      "environmentThemes",
      "modelCatalogRefresh",
      "telemetryTiers",
      "serverBrowser",
      "projectSettingsOverrides",
      "htmlPreviewTheme",
      "peerLinkPairingCodes",
      "storageCleanup",
      "storageCleanupRun",
      "otlpEndpointCheck",
      "secretSourceCheck",
      "usageLimitSources",
      "agentFeedback",
      "wrappedHistory",
      "scheduledTaskThreadModes",
      "scheduledTaskSendMode",
      "scheduledTaskGateScripts",
      "environmentName",
    ] as const;
    for (const flag of requiredFlags) {
      expect(desc.capabilities[flag], flag).toBe(true);
    }
  });

  it("decodes Blood and T3 shapes for PR reviewGuide, artifacts, stack, listStats, and filterOptions", () => {
    const nowIso = "2026-12-29T00:00:00.000Z";

    // 1. reviewGuide (Blood shape)
    const bloodGuide = decodePullRequestReviewGuideResult(
      {
        ok: true,
        number: 42,
        head_sha: "abc1234",
        cached: false,
        summary: "Refactor auth — 2 file(s) (+120/-10) across code, tests",
        risk_areas: ["Touches auth files.", "High churn in src/auth.ts."],
        files: [{ path: "src/auth.ts", additions: 100, deletions: 10, group: "code" }],
      },
      nowIso,
    );
    expect(bloodGuide.currentHeadSha).toBe("abc1234");
    expect(bloodGuide.guide?.headSha).toBe("abc1234");
    expect(bloodGuide.guide?.stops[0]?.attention).toEqual({
      kind: "risk",
      note: "Touches auth files.",
    });
    expect(bloodGuide.guide?.stops[0]?.files[0]?.path).toBe("src/auth.ts");

    // 2. artifacts (Blood { checks, failed_logs })
    const bloodArtifacts = decodePullRequestArtifacts(
      {
        ok: true,
        number: 42,
        checks: [
          {
            name: "CI / test",
            state: "failure",
            bucket: "fail",
            link: "https://github.com/acme/app/actions/runs/999",
            workflow: "CI",
            description: "2 tests failed",
            completed_at: nowIso,
          },
        ],
        failed_logs: [{ run_id: "999", log: "FAIL src/foo.test.ts" }],
      },
      "abc1234",
    );
    expect(bloodArtifacts.items).toHaveLength(2);
    expect(bloodArtifacts.items[0]?.name).toContain("999");
    expect(bloodArtifacts.items[0]?.markdown).toContain("FAIL src/foo.test.ts");
    expect(bloodArtifacts.items[1]?.name).toBe("CI / test");
    expect(bloodArtifacts.items[1]?.author).toBe("CI");

    // 3. stack (Blood array stack)
    const bloodStack = decodePullRequestStack(
      {
        ok: true,
        number: 42,
        stack: [
          {
            number: 41,
            title: "Base PR",
            headRefName: "feat/base",
            baseRefName: "main",
            state: "open",
            url: "https://github.com/acme/app/pull/41",
          },
          {
            number: 42,
            title: "Top PR",
            headRefName: "feat/top",
            baseRefName: "feat/base",
            state: "open",
            url: "https://github.com/acme/app/pull/42",
            is_current: true,
          },
        ],
      },
      { repository: "acme/app", number: 42 },
    );
    expect(bloodStack?.base).toBe("main");
    expect(bloodStack?.layers.map((l) => [l.number, l.headBranch])).toEqual([
      [41, "feat/base"],
      [42, "feat/top"],
    ]);

    // 4. listStats
    const stats = decodePullRequestListStats(
      {
        stats: [
          { repository: "acme/app", number: 42, additions: 50, deletions: 12 },
          { repository: "acme/app", total: 3, open: 2 },
        ],
      },
      [{ projectId: ProjectId.make("proj-1"), repository: "acme/app", number: 42 }],
    );
    expect(stats.stats).toEqual([
      {
        projectId: ProjectId.make("proj-1"),
        repository: "acme/app",
        number: 42,
        additions: 50,
        deletions: 12,
      },
    ]);

    // 5. filterOptions (string arrays)
    const filterOpts = decodePullRequestFilterOptions({
      labels: ["bug", { name: "enhancement", color: "a2eeef" }],
      authors: ["octocat", { login: "alice", name: "Alice", avatarUrl: null }],
      references: ["acme/app#42"],
      truncated: false,
    });
    expect(filterOpts.labels).toEqual([
      { name: "bug", color: null },
      { name: "enhancement", color: "a2eeef" },
    ]);
    expect(filterOpts.authors).toEqual([
      { login: "octocat", name: null, avatarUrl: null },
      { login: "alice", name: "Alice", avatarUrl: null },
    ]);
    expect(filterOpts.references).toEqual([
      {
        reference: "#42",
        kind: "change-request",
        number: 42,
        title: "acme/app#42",
        state: "open",
      },
    ]);
  });

  it.effect("wires pullRequestsList to POST /api/v1/pull-requests/list and decodes entries", () =>
    Effect.gen(function* () {
      const seen: Array<{ method: string; path: string; body: unknown }> = [];
      const client = makeFalqClient({
        httpBaseUrl: "http://127.0.0.1:8787",
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          seen.push({ method: init?.method ?? "GET", path: url.pathname, body });
          return new Response(
            JSON.stringify({
              viewers: { "github.com": "octocat" },
              entries: [
                {
                  repository: "acme/app",
                  number: 7,
                  title: "Add feature",
                  headRefName: "feat/x",
                  baseRefName: "main",
                  state: "open",
                  author: "octocat",
                  labels: ["bug"],
                },
              ],
              truncated: false,
              nextCursors: {},
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof globalThis.fetch,
      });
      const store = makeTestStore();
      const handlers = pullRequestHandlers({ client, store });
      const result = yield* handlers[WS_METHODS.pullRequestsList]!({
        state: "open",
        projectId: ProjectId.make("proj-1"),
      });
      expect(seen[0]?.method).toBe("POST");
      expect(seen[0]?.path).toBe("/api/v1/pull-requests/list");
      expect(result.viewers).toEqual({ "github.com": "octocat" });
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]?.number).toBe(7);
      expect(result.entries[0]?.headBranch).toBe("feat/x");
      expect(result.entries[0]?.labels).toEqual([{ name: "bug", color: null }]);
    }),
  );

  it.effect("fixes GitHub repo lookup, publish, star, and diagnosticsHangReport path", () =>
    Effect.gen(function* () {
      const seen: Array<{ method: string; url: string; body: unknown }> = [];
      const client = makeFalqClient({
        httpBaseUrl: "http://127.0.0.1:8787",
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          seen.push({ method: init?.method ?? "GET", url: `${url.pathname}${url.search}`, body });
          if (url.pathname === "/api/v1/github/repos/lookup") {
            return new Response(
              JSON.stringify({
                ok: true,
                repos: [
                  {
                    full_name: "acme/falq",
                    url: "https://github.com/acme/falq",
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.pathname === "/api/v1/github/repos/publish") {
            return new Response(
              JSON.stringify({ ok: true, url: "https://github.com/acme/new-repo" }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.pathname === "/api/v1/github/repos/star") {
            return new Response(JSON.stringify({ ok: true, starred: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.pathname === "/api/v1/diagnostics/hangs/record") {
            return new Response(JSON.stringify({ ok: true, id: "hang-1" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("{}", { status: 404 });
        }) as typeof globalThis.fetch,
      });
      const store = makeTestStore();
      const handlers = githubIssueHandlers({ client, store });
      const provider = SourceControlProviderKind.make("github");

      const lookup = yield* handlers[WS_METHODS.sourceControlLookupRepository]!({
        provider,
        repository: "acme/falq",
      });
      expect(lookup.nameWithOwner).toBe("acme/falq");
      expect(seen[0]?.url).toContain("query=acme%2Ffalq");

      yield* handlers[WS_METHODS.sourceControlPublishRepository]!({
        cwd: "/repo/falq",
        provider,
        repository: "acme/new-repo",
        visibility: "private",
      });
      expect(seen[1]?.body).toMatchObject({ owner: "acme", name: "new-repo" });

      const starred = yield* handlers[WS_METHODS.sourceControlStar]!({
        provider,
        host: "github.com",
        repository: "acme/falq",
      });
      expect(starred).toBe(true);
      expect(seen[2]?.body).toMatchObject({ starred: true, owner: "acme", repo: "falq" });

      const hang = yield* client.diagnosticsHangReport({ duration_ms: 1200 });
      expect(hang.ok).toBe(true);
      expect(seen[3]?.url).toBe("/api/v1/diagnostics/hangs/record");
    }),
  );

  it.effect("implements the 5 missing ORCHESTRATION_V2_WS_METHODS cleanly", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const client = makeFalqClient({
        httpBaseUrl: "http://127.0.0.1:8787",
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
          if (url.pathname === "/api/v1/workflows/wf-1/cancel") {
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.pathname === "/api/v1/workflows/definitions") {
            return new Response(
              JSON.stringify({
                files: [{ name: "deploy.ts", source: "export default () => {};" }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.pathname === "/api/v1/threads/thr-parent/family") {
            return new Response(
              JSON.stringify({
                threads: [
                  {
                    thread: threadRow("thr-child", {
                      project_id: "proj-1",
                      cwd: "/repo/falq",
                      title: "Child worker",
                      brief: "Inspect PR decoders",
                    }),
                    lineage: {
                      thread_id: "thr-child",
                      parent_thread_id: "thr-parent",
                      root_thread_id: "thr-parent",
                      is_side_chat: false,
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("{}", { status: 200 });
        }) as typeof globalThis.fetch,
      });
      const store = makeTestStore();
      const terminals = new FalqTerminals({
        wsBaseUrl: "ws://127.0.0.1:8787/ws",
        now: () => store.now(),
      });
      const methods = makeFalqMethods({
        client,
        store,
        terminals,
        delivered: new Set<string>(),
        openThread: () => Effect.succeed(true),
        assetUrl: () => Effect.succeed(""),
        run: () => {},
        onEvent: () => {},
        saveSettings: () => {},
        saveProjectFields: () => {},
      });

      // 1. stopWorkflow
      yield* methods[ORCHESTRATION_V2_WS_METHODS.stopWorkflow]!({
        threadId: ThreadId.make("thr-parent"),
        subagentId: NodeId.make("wf-1"),
      });
      expect(calls).toContain("POST /api/v1/workflows/wf-1/cancel");

      // 2. getWorkflowScript
      const script = yield* methods[ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]!({
        threadId: ThreadId.make("thr-parent"),
        scriptPath: ".falq/workflows/deploy.ts",
      });
      expect(script.contents).toBe("export default () => {};");

      // 3. getNativeChildWork
      const childWork = yield* methods[ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]!({
        threadId: ThreadId.make("thr-parent"),
      });
      expect(childWork.children).toHaveLength(1);
      expect(childWork.children[0]?.conversationId).toBe("thr-child");

      // 4. subscribeCommandOutput
      const cmdFrames = yield* methods[ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]!({
        threadId: ThreadId.make("thr-parent"),
        itemId: TurnItemId.make("item-1"),
      }).pipe(Stream.take(1), Stream.runCollect);
      expect(cmdFrames[0]?.kind).toBe("replace");

      // 5. subscribePromptSuggestion
      const suggestions = yield* methods[ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]!({
        threadId: ThreadId.make("thr-parent"),
      }).pipe(Stream.take(1), Stream.runCollect);
      expect(suggestions[0]).toBeNull();
    }),
  );

  it.effect("normalizes empty workflow problem to null, returns honest unsupported FalqRequestError for serverUpdate, and decodes guest_message_added & ext_push_notice", () =>
    Effect.gen(function* () {
      const def = mapWorkflowDefinitionFiles({ directory: ".falq/workflows", problem: "" });
      expect(def.problem).toBeNull();
      const defWhitespace = mapWorkflowDefinitionFiles({ directory: ".falq/workflows", problem: "   " });
      expect(defWhitespace.problem).toBeNull();
      const defReal = mapWorkflowDefinitionFiles({ directory: ".falq/workflows", problem: "syntax error" });
      expect(defReal.problem).toBe("syntax error");

      const store = makeTestStore();
      const client = makeFalqClient({ httpBaseUrl: "http://127.0.0.1:8787" });
      const handlers = serverAndPeerHandlers({ client, store });
      const exit1 = yield* Effect.exit(
        handlers[WS_METHODS.serverUpdateServer]!({ targetVersion: "9.9.9" }),
      );
      expect(Exit.isFailure(exit1)).toBe(true);
      const exit2 = yield* Effect.exit(
        Stream.runCollect(
          handlers[WS_METHODS.serverUpdateServerWithProgress]!({ targetVersion: "9.9.9" }),
        ),
      );
      expect(Exit.isFailure(exit2)).toBe(true);

      const guestEvent = decodeFalqEvent("guest_message_added", {
        id: "gm-1",
        share_id: "sh-1",
        thread_id: "thr-parent",
        author_name: "Guest",
        body: "Looks great!",
      });
      expect(guestEvent?.event).toBe("guest_message_added");
      if (guestEvent?.event === "guest_message_added") {
        expect(guestEvent.data.thread_id).toBe("thr-parent");
        expect(guestEvent.data.body).toBe("Looks great!");
      }

      const pushEvent = decodeFalqEvent("ext_push_notice", {
        ext_id: "my-ext",
        thread_id: "thr-parent",
        kind: "ext_notice",
        title: "Build ready",
        message: "Preview deployed",
      });
      expect(pushEvent?.event).toBe("ext_push_notice");
      if (pushEvent?.event === "ext_push_notice") {
        expect(pushEvent.data.title).toBe("Build ready");
        expect(pushEvent.data.ext_id).toBe("my-ext");
      }
    }),
  );
});
