/**
 * Comprehensive parity wiring tests proving all Blood backend endpoints in
 * `client.ts`, `diagnostics.ts`, `githubIssues.ts`, `pullRequests.ts`, `workflows.ts`,
 * and `methods.ts` map cleanly against mock HTTP responses.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  HomeWidgetId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@falq/contracts/baseSchemas";
import { IssueTrackerKind } from "@falq/contracts/issue";
import { WS_METHODS } from "@falq/contracts/rpc";
import { SecretProviderId } from "@falq/contracts/secretReference";
import { SourceControlProviderKind } from "@falq/contracts/sourceControl";
import { UsageDay } from "@falq/contracts/usage";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makeFalqClient } from "./client.ts";
import { projectRow, threadRow } from "./falqTestServer.ts";
import { falqDescriptor } from "./mapping.ts";
import { makeFalqMethods } from "./methods.ts";
import { FalqStore } from "./store.ts";
import { FalqTerminals } from "./terminals.ts";
import { parseFalqBootstrap } from "./wire.ts";

interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly body: unknown;
}

type MockResponder = (
  req: RecordedRequest,
) => { readonly status?: number; readonly body: unknown; readonly text?: string } | undefined;

function makeMockHarness(responder: MockResponder) {
  const requests: Array<RecordedRequest> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    const recorded: RecordedRequest = {
      method,
      pathname: url.pathname,
      search: url.search,
      body: parsedBody,
    };
    requests.push(recorded);
    const match = responder(recorded);
    if (match === undefined) {
      return new Response(JSON.stringify({ code: "not_found", message: `Unmocked ${method} ${url.pathname}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    if (match.text !== undefined) {
      return new Response(match.text, {
        status: match.status ?? 200,
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response(JSON.stringify(match.body), {
      status: match.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };

  const client = makeFalqClient({
    httpBaseUrl: "http://falq.test",
    token: "test-token",
    fetch: mockFetch,
  });
  const descriptor = falqDescriptor("http://falq.test", {
    engine: "blood",
    status: "ok",
    version: "1.0.0",
    environment_id: "env-test",
  });
  const store = new FalqStore(descriptor, () => 1_735_000_000_000);
  store.applyBootstrap(
    parseFalqBootstrap({
      epoch: "ep-1",
      server_time_ms: 1_735_000_000_000,
      sequence: 1,
      os: "linux",
      projects: [projectRow("proj-1", { name: "falq", path: "/repo/falq" })],
      threads: [threadRow("thr-1", { project_id: "proj-1", title: "Test thread" })],
      pending_turns: [],
      pending_requests: [],
      subagents: [],
      machines: [],
      models: [],
      harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      commands: [],
    }),
  );

  const terminals = {} as unknown as FalqTerminals;

  const methods = makeFalqMethods({
    client,
    store,
    terminals,
    delivered: new Set<string>(),
    openThread: () => Effect.succeed(true),
    assetUrl: (path) => Effect.succeed(`http://falq.test${path}`),
    run: () => {},
    onEvent: () => {},
    saveSettings: () => {},
    saveProjectFields: () => {},
  });

  return { client, store, methods, requests };
}

describe("Falq backend parity wiring", () => {
  it.live("wires Usage & Billing (GET /api/v1/usage)", () =>
    Effect.gen(function* () {
      const { methods, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/usage") {
          return {
            body: {
              input_tokens: 12000,
              output_tokens: 3400,
              cache_read_tokens: 5000,
              cost_usd: "0.42",
              known_models: 8,
            },
          };
        }
        return undefined;
      });

      const summary = yield* methods[WS_METHODS.serverGetUsageSummary]({
        sinceDay: UsageDay.make("2026-12-01"),
        untilDay: UsageDay.make("2026-12-29"),
        timeZone: "UTC",
      });
      expect(summary.buckets).toHaveLength(1);
      expect(summary.buckets[0]?.totals.uncachedInputTokens).toBe(12000);
      expect(summary.buckets[0]?.totals.outputTokens).toBe(3400);
      expect(summary.buckets[0]?.totals.cachedInputTokens).toBe(5000);
      expect(summary.buckets[0]?.costUsd).toBe(0.42);

      const pricing = yield* methods[WS_METHODS.serverRefreshUsageRates]({});
      expect(pricing.status).toBe("fresh");
      expect(pricing.knownModels).toBe(8);
      expect(requests.filter((r) => r.pathname === "/api/v1/usage")).toHaveLength(2);
    }),
  );

  it.live("wires Resource Telemetry, Host Resources, Traces, Logs & Process Diagnostics", () =>
    Effect.gen(function* () {
      const { methods } = makeMockHarness((req) => {
        if (req.pathname === "/api/v1/system/pressure") {
          return {
            body: {
              available: true,
              cpu: { some_avg10: 18.5 },
              io: { some_avg10: 2.0 },
              memory: { some_avg10: 4.0 },
              mem_total_kib: 16_000_000,
              mem_available_kib: 10_000_000,
              level: "ok",
            },
          };
        }
        if (req.pathname === "/api/v1/traces") {
          return {
            body: {
              spans: [
                {
                  name: "turn.execute",
                  duration_ms: 620,
                  ok: true,
                  trace_id: "tr-1",
                  span_id: "sp-1",
                  ended_at_ms: 1_735_000_000_000,
                },
              ],
            },
          };
        }
        if (req.pathname === "/api/v1/logs") {
          return {
            body: {
              logs: [
                { level: "warn", target: "falq.ws", message: "slow client", timestamp_ms: 1_735_000_000_000 },
              ],
            },
          };
        }
        if (req.pathname === "/api/v1/extensions/errors") {
          return {
            body: {
              errors: [
                { ext_id: "theme-pack", message: "syntax error", timestamp_ms: 1_735_000_000_000 },
              ],
            },
          };
        }
        if (req.pathname === "/metrics") {
          return {
            body: null,
            text: "# HELP process_resident_memory_bytes RSS\nprocess_resident_memory_bytes 104857600\n",
          };
        }
        return undefined;
      });

      const firstTelemetry = yield* methods[WS_METHODS.subscribeResourceTelemetry]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(firstTelemetry).toHaveLength(1);
      expect(firstTelemetry[0]?.groups.backend.currentCpuPercent).toBe(18.5);
      expect(firstTelemetry[0]?.power.thermalState).toBe("nominal");

      const hostResources = yield* methods[WS_METHODS.serverGetHostResources]({});
      expect(hostResources.totalMemoryBytes).toBe(16_000_000 * 1024);
      expect(hostResources.availableMemoryBytes).toBe(10_000_000 * 1024);

      const traceDiag = yield* methods[WS_METHODS.serverGetTraceDiagnostics]({});
      expect(traceDiag.recordCount).toBe(3);
      expect(traceDiag.slowSpanCount).toBe(1);
      expect(traceDiag.failureCount).toBe(1);
      expect(traceDiag.latestWarningAndErrorLogs).toHaveLength(2);

      const procDiag = yield* methods[WS_METHODS.serverGetProcessDiagnostics]({});
      expect(procDiag.totalRssBytes).toBe(104_857_600);
      expect(procDiag.processes[0]?.command).toBe("falq");
    }),
  );

  it.live("wires Secrets Check, Keybindings & Theme", () =>
    Effect.gen(function* () {
      const { client, methods, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/secrets/check") {
          return { body: { ok: true, resolved: true } };
        }
        if (req.method === "PATCH" && req.pathname === "/api/v1/settings") {
          return { body: { ok: true, settings_json: "{}" } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/theme") {
          return { body: { ok: true, theme: "tokyo-night", appearance: "dark" } };
        }
        return undefined;
      });

      const secretCheck = yield* methods[WS_METHODS.serverCheckSecretSource]({
        source: {
          provider: SecretProviderId.make("1password"),
          reference: "op://Dev/GitHub/token",
        },
      });
      expect(secretCheck).toEqual({ _tag: "Resolved" });

      const kbUpsert = yield* methods[WS_METHODS.serverUpsertKeybinding]({
        command: "sidebar.toggle",
        key: "mod+b",
      });
      expect(kbUpsert.issues).toEqual([]);
      expect(kbUpsert.keybindings.some((k) => k.command === "sidebar.toggle" && k.shortcut.modKey)).toBe(
        true,
      );

      const themeReply = yield* client.setTheme("tokyo-night", "dark");
      expect(themeReply.ok).toBe(true);
      expect(requests.some((r) => r.method === "POST" && r.pathname === "/api/v1/theme")).toBe(true);
      expect(requests.some((r) => r.method === "PATCH" && r.pathname === "/api/v1/settings")).toBe(true);
    }),
  );

  it.live("wires Attachments (POST /api/v1/blobs), Guest Shares & MCP Resources", () =>
    Effect.gen(function* () {
      const { client, methods, requests } = makeMockHarness((req) => {
        if (req.method === "POST" && req.pathname === "/api/v1/blobs") {
          return {
            body: { ok: true, meta: { id: "blob-99", size_bytes: 4 } },
          };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/guest-shares") {
          return { body: { shares: [{ share_id: "sh-1", thread_id: "thr-1" }] } };
        }
        if (req.method === "DELETE" && req.pathname === "/api/v1/guest-shares/sh-1") {
          return { body: { ok: true } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/mcp/resources") {
          return {
            body: {
              resources: [
                { server: "design-mcp", uri: "ui://dashboard/main", mime_type: "text/html" },
              ],
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/mcp/resources/read") {
          return {
            body: { ok: true, content: "<h1>Hello MCP App</h1>" },
          };
        }
        return undefined;
      });

      const persisted = yield* methods[WS_METHODS.assetsPersistChatAttachments]({
        threadId: ThreadId.make("thr-1"),
        messageId: MessageId.make("msg-1"),
        attachments: [
          {
            type: "image",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 4,
            dataUrl: "data:image/png;base64,AAAA",
          },
        ],
      });
      expect(persisted.attachments).toHaveLength(1);
      expect(persisted.attachments[0]?.id).toBe("blob-99");

      const shares = yield* client.listGuestShares();
      expect(Array.isArray(shares.shares)).toBe(true);
      const revoked = yield* client.revokeGuestShare("sh-1");
      expect(revoked.ok).toBe(true);

      const mcpRead = yield* methods[WS_METHODS.mcpAppsReadResource]({
        threadId: ThreadId.make("thr-1"),
        itemId: TurnItemId.make("item-1"),
        uri: "ui://dashboard/main",
      });
      expect(mcpRead.contents).toHaveLength(1);
      expect((mcpRead.contents[0] as { text?: string }).text).toBe("<h1>Hello MCP App</h1>");
      expect(requests.some((r) => r.pathname === "/api/v1/mcp/resources/read")).toBe(true);
    }),
  );

  it.live("wires Pure Full GitHub Issues, PR Review Guide/Artifacts/Stack & Repo Ops", () =>
    Effect.gen(function* () {
      const { methods, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/github/issues") {
          return {
            body: {
              entries: [
                {
                  number: 42,
                  title: "Fix SSE reconnect",
                  state: "open",
                  scope: "acme/falq",
                  url: "https://github.com/acme/falq/issues/42",
                },
              ],
              viewers: { "github.com": "alice" },
              nextCursors: {},
            },
          };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/github/issues/42") {
          return {
            body: {
              number: 42,
              title: "Fix SSE reconnect",
              body: "Detailed repro",
              state: "open",
              comments: [{ id: "c1", body: "On it!", author: { login: "bob" } }],
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/github/issues") {
          return { body: { number: 43, url: "https://github.com/acme/falq/issues/43" } };
        }
        if (
          req.pathname === "/api/v1/github/issues/42/comments" ||
          req.pathname === "/api/v1/github/issues/42/reactions" ||
          req.pathname === "/api/v1/github/issues/42/state" ||
          (req.method === "PATCH" && req.pathname === "/api/v1/github/issues/42")
        ) {
          return { body: { ok: true, comments: [], nextCursor: null } };
        }
        if (req.pathname === "/api/v1/github/issues/templates") {
          return {
            body: {
              templates: [{ key: "bug", name: "Bug report", about: "File a bug", title: "", body: "", labels: ["bug"], assignees: [] }],
              blankIssuesEnabled: true,
            },
          };
        }
        if (req.pathname === "/api/v1/github/issues/summaries") {
          return { body: { summaries: [{ number: 42, title: "Fix SSE reconnect", state: "open" }] } };
        }
        if (req.pathname === "/api/v1/github/issues/42/linked-threads") {
          return {
            body: {
              threads: [{ id: "thr-1", projectId: "proj-1", title: "Test thread", archivedAt: null, settled: false }],
            },
          };
        }
        if (req.pathname === "/api/v1/github/prs/7/guide") {
          return { body: { guide: null, run: null, currentHeadSha: "abc1234" } };
        }
        if (req.pathname === "/api/v1/github/prs/7/artifacts") {
          return {
            body: {
              items: [{ number: 1, name: "ci-log", author: "bot", commitSha: "abc1234", markdown: "All green" }],
              hasNextPage: false,
            },
          };
        }
        if (req.pathname === "/api/v1/github/prs/7/stack") {
          return {
            body: {
              id: "stk-1",
              number: 7,
              url: "https://github.com/acme/falq/pull/7",
              base: "main",
              layers: [{ number: 7, headBranch: "feat/x", state: "open" }],
            },
          };
        }
        if (req.pathname === "/api/v1/github/repos/lookup") {
          return {
            body: {
              nameWithOwner: "acme/falq",
              url: "https://github.com/acme/falq",
              sshUrl: "git@github.com:acme/falq.git",
            },
          };
        }
        if (req.pathname === "/api/v1/github/repos/publish") {
          return {
            body: {
              repository: {
                nameWithOwner: "acme/new-repo",
                url: "https://github.com/acme/new-repo",
                sshUrl: "git@github.com:acme/new-repo.git",
              },
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/new-repo",
              branch: "main",
              status: "pushed",
            },
          };
        }
        if (req.pathname === "/api/v1/github/repos/star") {
          return { body: { starred: true } };
        }
        return undefined;
      });

      const pid = ProjectId.make("proj-1");
      const ghTracker = IssueTrackerKind.make("github");
      const ghProvider = SourceControlProviderKind.make("github");

      const list = yield* methods[WS_METHODS.issuesList]({ state: "open", projectId: pid });
      expect(list.entries).toHaveLength(1);
      expect(list.entries[0]?.displayKey).toBe("#42");

      const detail = yield* methods[WS_METHODS.issuesDetail]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        key: "42",
      });
      expect(detail.body).toBe("Detailed repro");
      expect(detail.comments).toHaveLength(1);

      const created = yield* methods[WS_METHODS.issuesCreate]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        title: "New issue",
        body: "",
        labels: [],
        assignees: [],
      });
      expect(created.displayKey).toBe("#43");

      yield* methods[WS_METHODS.issuesComment]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        key: "42",
        body: "LGTM",
      });
      yield* methods[WS_METHODS.issuesUpdate]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        key: "42",
        title: "Updated title",
      });
      yield* methods[WS_METHODS.issuesSetState]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        key: "42",
        state: "closed",
      });
      yield* methods[WS_METHODS.issuesReact]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        key: "42",
        content: "thumbs-up",
        reacted: true,
      });

      const templates = yield* methods[WS_METHODS.issuesTemplates]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
      });
      expect(templates.templates[0]?.name).toBe("Bug report");

      const summaries = yield* methods[WS_METHODS.issuesSummaries]({
        projectId: pid,
        tracker: ghTracker,
        scope: "acme/falq",
        keys: ["42"],
      });
      expect(summaries).toHaveLength(1);

      const linked = yield* methods[WS_METHODS.issuesLinkedThreads]({
        tracker: ghTracker,
        host: "github.com",
        scope: "acme/falq",
        key: "42",
      });
      expect(linked.threads[0]?.id).toBe("thr-1");

      const guide = yield* methods[WS_METHODS.pullRequestsReviewGuide]({
        projectId: pid,
        repository: "acme/falq",
        number: 7,
      });
      expect(guide.currentHeadSha).toBe("abc1234");

      const genGuide = yield* methods[WS_METHODS.pullRequestsGenerateReviewGuide]({
        projectId: pid,
        repository: "acme/falq",
        number: 7,
      });
      expect(genGuide.currentHeadSha).toBe("abc1234");

      const artifacts = yield* methods[WS_METHODS.pullRequestsArtifacts]({
        projectId: pid,
        repository: "acme/falq",
        number: 7,
        page: 1,
      });
      expect(artifacts.items[0]?.name).toBe("ci-log");

      const stack = yield* methods[WS_METHODS.pullRequestsStack]({
        projectId: pid,
        repository: "acme/falq",
        number: 7,
      });
      expect(stack?.layers).toHaveLength(1);

      const repo = yield* methods[WS_METHODS.sourceControlLookupRepository]({
        provider: ghProvider,
        repository: "acme/falq",
      });
      expect(repo.nameWithOwner).toBe("acme/falq");

      const published = yield* methods[WS_METHODS.sourceControlPublishRepository]({
        cwd: "/repo/falq",
        provider: ghProvider,
        repository: "acme/new-repo",
        visibility: "private",
      });
      expect(published.status).toBe("pushed");

      const starred = yield* methods[WS_METHODS.sourceControlStarred]({
        provider: ghProvider,
        host: "github.com",
        repository: "acme/falq",
      });
      expect(starred).toBe(true);

      const starRes = yield* methods[WS_METHODS.sourceControlStar]({
        provider: ghProvider,
        host: "github.com",
        repository: "acme/falq",
      });
      expect(starRes).toBe(true);

      expect(requests.some((r) => r.pathname === "/api/v1/github/prs/7/stack")).toBe(true);
    }),
  );

  it.live("wires Workflows CRUD, Streams & Definitions (/api/v1/workflows*)", () =>
    Effect.gen(function* () {
      const { client, methods } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/workflows") {
          return {
            body: {
              workflows: [{ name: "deploy", version: 1, triggers: ["manual"] }],
              runs: [{ runId: "run-1", workflow: "deploy", version: 1, title: "Deploy #1", status: "running" }],
              questions: [],
            },
          };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/workflows/counts") {
          return { body: { needsYou: 1, active: 2, total: 10 } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/workflows/run-1") {
          return {
            body: {
              run: { runId: "run-1", workflow: "deploy", version: 1, title: "Deploy #1", status: "waiting" },
              steps: [{ name: "approve", kind: "ask", status: "running", attempts: 1 }],
            },
          };
        }
        if (
          req.pathname === "/api/v1/workflows/run-1/answer" ||
          req.pathname === "/api/v1/workflows/run-1/resume" ||
          req.pathname === "/api/v1/workflows/run-1/cancel" ||
          req.pathname === "/api/v1/workflows/deploy/start" ||
          (req.method === "POST" && req.pathname === "/api/v1/workflows") ||
          (req.method === "DELETE" && req.pathname === "/api/v1/workflows/run-1")
        ) {
          return { body: { ok: true } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/workflows/definitions") {
          return {
            body: {
              directory: ".falq/workflows",
              single: false,
              files: [{ name: "deploy.ts", source: "export default {}", workflows: ["deploy@1"], problems: [] }],
              problems: [],
              revision: 2,
              problem: null,
            },
          };
        }
        if (
          req.pathname === "/api/v1/workflows/definitions" ||
          req.pathname === "/api/v1/workflows/definitions/deploy.ts"
        ) {
          return { body: { changed: true, problems: [] } };
        }
        return undefined;
      });

      const snap = yield* methods[WS_METHODS.workflowsSubscribe]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(snap).toHaveLength(1);
      const firstSnap = snap[0];
      expect(firstSnap && !("_tag" in firstSnap) ? firstSnap.runs[0]?.runId : undefined).toBe("run-1");

      const counts = yield* methods[WS_METHODS.workflowsCounts]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(counts[0]).toEqual({ needsYou: 1, active: 2, total: 10 });

      const detail = yield* methods[WS_METHODS.workflowsGet]({ runId: "run-1" });
      expect(detail.steps[0]?.name).toBe("approve");

      yield* methods[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "yes" });
      yield* methods[WS_METHODS.workflowsResume]({ runId: "run-1" });
      yield* methods[WS_METHODS.workflowsCancel]({ runId: "run-1", reason: "user" });

      const defs = yield* methods[WS_METHODS.workflowsGetDefinition]({});
      expect(defs.files[0]?.name).toBe("deploy.ts");

      const saved = yield* methods[WS_METHODS.workflowsSaveDefinition]({
        name: "deploy.ts",
        source: "export default { v: 2 }",
      });
      expect(saved.changed).toBe(true);

      const deleted = yield* methods[WS_METHODS.workflowsDeleteDefinition]({ name: "deploy.ts" });
      expect(deleted.changed).toBe(true);

      expect((yield* client.workflowCreate({ name: "deploy" })).ok).toBe(true);
      expect((yield* client.workflowStart("deploy")).ok).toBe(true);
      expect((yield* client.workflowDelete("run-1")).ok).toBe(true);
    }),
  );

  it.live("wires Home Widgets, Triage & Storage Cleanup", () =>
    Effect.gen(function* () {
      const { methods } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/home-widgets") {
          return {
            body: {
              widgets: [
                {
                  id: "w-1",
                  title: "Build Status",
                  elements: [{ type: "text", text: "Passing" }],
                },
              ],
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/home-widgets") {
          return { body: { applied: 1, updatedAt: "2026-12-29T00:00:00.000Z" } };
        }
        if (req.method === "DELETE" && req.pathname === "/api/v1/home-widgets/w-1") {
          return { body: { ok: true } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/triage") {
          return { body: { prompt: "Triage 3 open items" } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/storage/cleanup") {
          return {
            body: {
              trigger: "automatic",
              entries: [],
              counts: { removed: 0, kept: 2, failed: 0 },
              omittedCount: 0,
              bytesFreed: 0,
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/storage/cleanup") {
          return {
            body: {
              trigger: "manual",
              entries: [{ kind: "logs", outcome: "removed", reason: "old", path: "/tmp/a.log", bytes: 4096 }],
              counts: { removed: 1, kept: 0, failed: 0 },
              omittedCount: 0,
              bytesFreed: 4096,
            },
          };
        }
        return undefined;
      });

      const widgets = yield* methods[WS_METHODS.homeWidgetsSubscribe]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(widgets[0]?.widgets[0]?.title).toBe("Build Status");

      const editRes = yield* methods[WS_METHODS.homeWidgetsApplyEdits]({
        id: HomeWidgetId.make("w-1"),
        items: [],
        counters: [{ element: 0, label: "count", value: 3 }],
      });
      expect(editRes.applied).toBe(1);

      const delRes = yield* methods[WS_METHODS.homeWidgetsDelete]({
        id: HomeWidgetId.make("w-1"),
      });
      expect(delRes.id).toBe("w-1");

      const triage = yield* methods[WS_METHODS.serverPrepareTriage]({
        client: {
          label: "web",
          surface: "web",
          deviceType: "desktop",
          os: "linux",
          browser: "chrome",
        },
      });
      expect(triage.prompt).toBe("Triage 3 open items");

      const cleanupStream = yield* methods[WS_METHODS.serverGetStorageCleanupReport]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(cleanupStream[0]?.counts.kept).toBe(2);

      const cleanupRun = yield* methods[WS_METHODS.serverRunStorageCleanup]({});
      expect(cleanupRun.bytesFreed).toBe(4096);
      expect(cleanupRun.counts.removed).toBe(1);
    }),
  );
});
