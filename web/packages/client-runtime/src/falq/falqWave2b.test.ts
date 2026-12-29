/**
 * Wave 2B verification suite:
 * 1. Full ServerSettings persistence (zero 89-key refusal gate) + providerInstanceMutation
 * 2. All newly wired Wave 2 WS_METHODS (zero stubs / zero FalqUnsupportedError traps)
 * 3. All 6 newly wired OrchestrationV2Commands + guest attachments
 * 4. All 5 new ExecutionEnvironmentCapabilities flags (including freshContext: true)
 */
import {
  CommandId,
  GuestMessageId,
  GuestShareId,
  ProjectId,
  ProviderSessionId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@falq/contracts/baseSchemas";
import { McpServerName } from "@falq/contracts/agentTools";
import { IssueTrackerKind } from "@falq/contracts/issue";
import { ORCHESTRATION_V2_WS_METHODS } from "@falq/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@falq/contracts/providerInstance";
import { WS_METHODS } from "@falq/contracts/rpc";
import { ScheduledTaskWebhookDeliveryId } from "@falq/contracts/scheduledTask";
import { SecretProviderId } from "@falq/contracts/secretReference";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { RpcSession } from "../rpc/session.ts";
import { falqDescriptor } from "./mapping.ts";
import type { FalqSettingsStorage } from "./settings.ts";
import { FalqTestServer, projectRow, threadRow } from "./falqTestServer.ts";
import { connect, driverLayer } from "./falqTestSession.ts";

const P1 = ProjectId.make("p1");
const T1 = ThreadId.make("t1");

const bodies = (server: FalqTestServer, route: string) =>
  server.requested(route).map(({ body }) => body);

const withSession = <A, E>(
  server: FalqTestServer,
  use: (session: RpcSession) => Effect.Effect<A, E>,
  options?: { readonly storage?: FalqSettingsStorage | null },
) =>
  Effect.gen(function* () {
    const { session } = yield* connect;
    return yield* use(session);
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server, null, options?.storage ?? null)));

const memoryStorage = (): FalqSettingsStorage & { readonly kept: Map<string, string> } => {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, value),
  };
};

describe("Wave 2B: Full ServerSettings & providerInstanceMutation", () => {
  it.live("persists all previously refused ServerSettings keys cleanly without FalqUnsupportedError", () => {
    const server = new FalqTestServer();
    const storage = memoryStorage();
    return withSession(
      server,
      (session) =>
        Effect.gen(function* () {
          const updated = yield* session.client[WS_METHODS.serverUpdateSettings]({
            patch: {
              compactIdleThreads: true,
              disabledSkills: ["old-skill"],
              pullRequestMergeMethod: "squash",
              enableDeviceSupport: true,
              mcpServers: {
                [McpServerName.make("linear")]: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/sse",
                    headers: [],
                  },
                },
              },
            },
          });
          expect(updated.compactIdleThreads).toBe(true);
          expect(updated.disabledSkills).toEqual(["old-skill"]);
          expect(updated.pullRequestMergeMethod).toBe("squash");
          expect(updated.enableDeviceSupport).toBe(true);
          expect(updated.mcpServers).toHaveProperty("linear");
          expect(storage.kept.size).toBe(1);
        }),
      { storage },
    );
  });

  it.live("handles providerInstanceMutation create/upsert and remove via /api/v1/harnesses", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/harnesses", () => ({ ok: true }));
    server.on("DELETE /api/v1/harnesses/claude", () => ({ ok: true }));
    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* session.client[WS_METHODS.serverUpdateSettings]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("claude"),
            instance: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
            } as never,
          },
        });
        expect(bodies(server, "POST /api/v1/harnesses")).toMatchObject([
          { id: "claude", driver: "claudeAgent", enabled: true },
        ]);

        yield* session.client[WS_METHODS.serverUpdateSettings]({
          patch: {},
          providerInstanceMutation: {
            operation: "remove",
            instanceId: ProviderInstanceId.make("claude"),
          },
        });
        expect(server.requested("DELETE /api/v1/harnesses/claude")).toHaveLength(1);
      }),
    );
  });
});

describe("Wave 2B: Newly wired WS_METHODS", () => {
  it.live("wires agentFeedback.answerRequest, threadHandoff.adopt, and mcpApps.updateModelContext", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/feedback-answer", () => ({ ok: true }));
    server.on("POST /api/v1/threads/t1/handoff/adopt", () => ({ ok: true, thread_id: "t1" }));
    server.on("POST /api/v1/threads/t1/mcp-app-context", () => ({ ok: true }));
    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* session.client[WS_METHODS.agentFeedbackAnswerRequest]({
          threadId: T1,
          turnItemId: TurnItemId.make("item-1"),
          answer: "send",
          includeConversation: true,
        });
        expect(bodies(server, "POST /api/v1/threads/t1/feedback-answer")).toMatchObject([
          { request_id: "item-1", answer: "send", dismissed: false, include_conversation: true },
        ]);

        yield* session.client[WS_METHODS.threadHandoffAdopt]({ threadId: T1 });
        expect(server.requested("POST /api/v1/threads/t1/handoff/adopt")).toHaveLength(1);

        yield* session.client[WS_METHODS.mcpAppsUpdateModelContext]({
          threadId: T1,
          itemId: TurnItemId.make("app-1"),
          conversationThreadId: T1,
          structuredContent: { selectedRow: 42 },
        });
        expect(bodies(server, "POST /api/v1/threads/t1/mcp-app-context")).toMatchObject([
          {
            server: "app-1",
            context: { itemId: "app-1", structuredContent: { selectedRow: 42 } },
          },
        ]);
      }),
    );
  });

  it.live("wires workspace.taskFolder, addTaskFolderRepository, listFolders, scanFolders, layoutCommands, approveLayoutCommands", () => {
    const server = new FalqTestServer();
    server.projects = [projectRow("p1", { cwd: "/workspace" })];
    server.threads = [threadRow("t1", { cwd: "/workspace-wt" })];
    server.on("POST /api/v1/projects/multi-repo/scan", () => ({
      ok: true,
      workspaceRoot: "/workspace",
      isGitRepository: true,
      codeWorkspaceFile: null,
      folders: [
        { path: "/workspace/api", name: "api", state: "git", isGitRepository: true, source: "child" },
      ],
      taskFolder: {
        root: "/workspace-wt",
        projectId: "p1",
        projectRoot: "/workspace",
        anchor: "/workspace",
        projectPath: "/workspace-wt",
        projectIsWorktree: true,
        repositories: [
          { repositoryPath: "/workspace/api", worktreePath: "/workspace-wt/api", name: "api" },
        ],
      },
    }));
    server.on("POST /api/v1/projects/multi-repo/task-folder", () => ({
      ok: true,
      taskFolder: {
        root: "/workspace-wt",
        projectId: "p1",
        projectRoot: "/workspace",
        anchor: "/workspace",
        projectPath: "/workspace-wt",
        projectIsWorktree: true,
        repositories: [
          { repositoryPath: "/workspace/web", worktreePath: "/workspace-wt/web", name: "web" },
        ],
      },
    }));
    server.on("GET /api/v1/worktrees/config", () => ({
      ok: true,
      commands: [{ kind: "create", command: "bun install", approved: false }],
    }));
    server.on("POST /api/v1/worktrees/layout/approve", () => ({ ok: true }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const tf = yield* session.client[WS_METHODS.workspaceTaskFolder]({
          worktreePath: "/workspace-wt",
        });
        expect(tf.taskFolder?.repositories).toHaveLength(1);

        const added = yield* session.client[WS_METHODS.workspaceAddTaskFolderRepository]({
          threadId: T1,
          repositoryPath: "/workspace/web",
        });
        expect(added.repositories[0]?.name).toBe("web");

        const listed = yield* session.client[WS_METHODS.workspaceListFolders]({ projectId: P1 });
        expect(listed.folders).toMatchObject([{ name: "api", state: "git" }]);

        const scanned = yield* session.client[WS_METHODS.workspaceScanFolders]({
          workspaceRoot: "/workspace",
        });
        expect(scanned.folders).toMatchObject([{ name: "api", isGitRepository: true }]);

        const layout = yield* session.client[WS_METHODS.workspaceLayoutCommands]({ projectId: P1 });
        expect(layout.commands).toEqual([{ kind: "create", command: "bun install", approved: false }]);

        const approved = yield* session.client[WS_METHODS.workspaceApproveLayoutCommands]({
          projectId: P1,
          approvals: [{ kind: "create", command: "bun install" }],
        });
        expect(approved.commands).toEqual([{ kind: "create", command: "bun install", approved: true }]);
        expect(bodies(server, "POST /api/v1/worktrees/layout/approve")).toMatchObject([
          { cwd: "/workspace", commands: [{ kind: "create", command: "bun install" }] },
        ]);
      }),
    );
  });

  it.live("wires tools.list, tools.agentMcpServers, mcpGateway.serverIcons, pullRequests.*, scheduledTasks.* webhooks, and secrets.storePasted with op://", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/mcp/gateway", () => ({
      enabled: true,
      servers: [{ name: "github", summary: "GitHub MCP", sign_in: "no-sign-in" }],
    }));
    server.on("GET /api/v1/mcp/discovered", () => ({
      ok: true,
      servers: [
        { name: "postgres", source: "claude", transport: "stdio", command: "npx", args: ["-y", "pg-mcp"] },
      ],
    }));
    server.on("GET /api/v1/mcp/icons", () => ({
      ok: true,
      icons: { github: "data:image/png;base64,AAA" },
    }));
    server.on("POST /api/v1/pull-requests/list-stats", () => ({
      ok: true,
      stats: [{ host: "github.com", repository: "acme/app", number: 7, additions: 10, deletions: 2 }],
    }));
    server.on("POST /api/v1/pull-requests/filter-options", () => ({
      ok: true,
      labels: [{ name: "bug", color: "ff0000" }],
      authors: [],
      references: [],
      truncated: false,
    }));
    server.on("POST /api/v1/pull-requests/report-state", () => ({ ok: true }));
    server.on("GET /api/v1/webhooks/wh1/deliveries", () => ({
      ok: true,
      deliveries: [
        {
          id: "del-1",
          webhook_id: "wh1",
          event_id: "ev-1",
          status: "delivered",
          http_status: 200,
          created_at: 1_700_000_000_000,
          payload_preview: '{"ok":true}',
        },
      ],
    }));
    server.on("GET /api/v1/webhooks/deliveries/del-1", () => ({
      ok: true,
      delivery: {
        id: "del-1",
        webhook_id: "wh1",
        status: "delivered",
        created_at: 1_700_000_000_000,
        body: '{"hello":"world"}',
      },
    }));
    server.on("POST /api/v1/webhooks/wh1/rotate-token", () => ({ ok: true, secret: "new-secret" }));
    server.on("POST /api/v1/vault/set", () => ({ ok: true }));
    server.on("POST /api/v1/projects/clone", () => ({
      ok: true,
      clone_id: "c-sub",
      path: "/repo/packages/web",
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const tools = yield* session.client[WS_METHODS.toolsList]({});
        expect(tools.mcpServers).toMatchObject([{ name: "github", enabled: true }]);

        const discovered = yield* session.client[WS_METHODS.toolsAgentMcpServers]({});
        expect(discovered.servers).toMatchObject([
          { name: "postgres", transport: { type: "stdio", command: "npx", args: ["-y", "pg-mcp"] } },
        ]);

        const icons = yield* session.client[WS_METHODS.mcpServerIcons]({});
        expect(icons.icons).toEqual({ github: "data:image/png;base64,AAA" });

        const stats = yield* session.client[WS_METHODS.pullRequestsListStats]({
          refs: [{ projectId: P1, host: "github.com", repository: "acme/app", number: 7 }],
        });
        expect(stats.stats).toHaveLength(1);

        const filterOpts = yield* session.client[WS_METHODS.pullRequestsFilterOptions]({
          kind: "labels",
          projectId: P1,
        });
        expect(filterOpts.labels).toMatchObject([{ name: "bug" }]);

        yield* session.client[WS_METHODS.pullRequestsReportState]({
          reference: { projectId: P1, host: "github.com", repository: "acme/app", number: 7 },
          state: "open",
        });
        expect(server.requested("POST /api/v1/pull-requests/report-state")).toHaveLength(1);

        const whId = ScheduledTaskId.make("wh1");
        const deliveries = yield* session.client[WS_METHODS.scheduledTasksListWebhookDeliveries]({
          id: whId,
        });
        expect(deliveries.deliveries).toMatchObject([{ id: "del-1", outcome: "accepted" }]);

        const delivery = yield* session.client[WS_METHODS.scheduledTasksGetWebhookDelivery]({
          id: whId,
          deliveryId: ScheduledTaskWebhookDeliveryId.make("del-1"),
        });
        expect(delivery.delivery.body).toBe('{"hello":"world"}');

        const rotated = yield* session.client[WS_METHODS.scheduledTasksRotateWebhookToken]({
          id: whId,
        });
        expect(rotated.task.id).toBe("wh1");

        const opResult = yield* session.client[WS_METHODS.secretsStorePasted]({
          threadId: T1,
          value: "op://Engineering/API/token",
        });
        expect(opResult.file).toMatch(/^vault:pasted:/);

        const refResult = yield* session.client[WS_METHODS.secretsStorePasted]({
          threadId: T1,
          reference: {
            provider: SecretProviderId.make("1password"),
            reference: "op://Engineering/DB/password",
          },
        });
        expect(refResult.file).toMatch(/^vault:pasted:/);

        yield* session.client[WS_METHODS.projectCloneStart]({
          projectId: ProjectId.make("subproj"),
          title: "Sub",
          createdAt: "2026-01-01T00:00:00.000Z",
          destinationPath: "/repo/sub",
          remoteUrl: "https://github.com/acme/mono.git",
          subdirectory: "packages/web",
        });
        expect(bodies(server, "POST /api/v1/projects/clone")).toMatchObject([
          { subdirectory: "packages/web" },
        ]);
      }),
    );
  });
});

describe("Wave 2B: 6 OrchestrationV2Commands & guest attachments", () => {
  it.live("dispatches all 6 newly wired commands and guest attachments cleanly", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/issues/link", () => ({ ok: true, linked_issues: [42] }));
    server.on("POST /api/v1/threads/t1/issues/unlink", () => ({ ok: true, linked_issues: [] }));
    server.on("POST /api/v1/threads/t1/tool-overrides", () => ({ ok: true }));
    server.on("POST /api/v1/threads/t1/auto-settle", () => ({ ok: true }));
    server.on("PATCH /api/v1/threads/t1", ({ body }) => ({
      ok: true,
      thread: { ...server.threads[0]!, ...(body as Record<string, unknown>) },
    }));
    server.on("POST /api/v1/threads/t1/session/detach", () => ({ ok: true }));
    server.on("POST /api/v1/threads/t1/guest-share", () => ({
      ok: true,
      url: "https://falq.local/g/s1",
      share: {
        share_id: "s1",
        created_at_ms: 1_000,
        expires_at_ms: Date.now() + 60_000,
      },
    }));
    server.on("POST /api/v1/threads/t1/guest-share/messages", () => ({ ok: true }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const dispatch = session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];

        yield* dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make("c-link"),
          threadId: T1,
          tracker: IssueTrackerKind.make("github"),
          host: "github.com",
          scope: "acme/app",
          key: "#42",
          projectId: P1,
          url: "https://github.com/acme/app/issues/42",
          displayKey: "#42",
          title: "Fix crash",
          source: "manual",
        });
        expect(bodies(server, "POST /api/v1/threads/t1/issues/link")).toMatchObject([
          { repository: "acme/app", host: "github.com", number: 42, title: "Fix crash" },
        ]);

        yield* dispatch({
          type: "thread.issue.unlink",
          commandId: CommandId.make("c-unlink"),
          threadId: T1,
          tracker: IssueTrackerKind.make("github"),
          host: "github.com",
          scope: "acme/app",
          key: "#42",
        });
        expect(bodies(server, "POST /api/v1/threads/t1/issues/unlink")).toMatchObject([
          { repository: "acme/app", host: "github.com", number: 42 },
        ]);

        yield* dispatch({
          type: "thread.tool-overrides.set",
          commandId: CommandId.make("c-tools"),
          threadId: T1,
          toolOverrides: { mcpServers: { linear: true }, skills: { review: false } },
        });
        expect(bodies(server, "POST /api/v1/threads/t1/tool-overrides")).toMatchObject([
          { overrides: { mcpServers: { linear: true }, skills: { review: false } } },
        ]);

        yield* dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("c-settle"),
          threadId: T1,
          snapshotAt: DateTime.makeUnsafe(Date.now()),
        });
        expect(server.requested("POST /api/v1/threads/t1/auto-settle")).toHaveLength(1);

        yield* dispatch({
          type: "thread.title.regeneration.complete",
          commandId: CommandId.make("c-title"),
          threadId: T1,
          requestId: CommandId.make("r-title"),
          title: "Regenerated Title",
        });
        expect(bodies(server, "PATCH /api/v1/threads/t1")).toMatchObject([
          { title: "Regenerated Title" },
        ]);

        yield* dispatch({
          type: "provider-session.detach",
          commandId: CommandId.make("c-detach"),
          threadId: T1,
          providerSessionId: ProviderSessionId.make("ps-1"),
          reason: "user_reset",
        });
        expect(bodies(server, "POST /api/v1/threads/t1/session/detach")).toMatchObject([
          { provider_session_id: "ps-1", reason: "user_reset" },
        ]);

        // Guest message with attachments succeeds without FalqUnsupportedError.
        yield* session.client[WS_METHODS.guestShareCreate]({ threadId: T1 });
        yield* dispatch({
          type: "thread.guest-message.submit",
          commandId: CommandId.make("c-guest"),
          threadId: T1,
          shareId: GuestShareId.make("s1"),
          guestMessageId: GuestMessageId.make("gm-1"),
          text: "See screenshot",
          attachments: [
            {
              type: "image",
              id: "blob-123",
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ],
        } as never);
        expect(bodies(server, "POST /api/v1/threads/t1/guest-share/messages")).toMatchObject([
          { id: "gm-1", attachment_ids: ["blob-123"] },
        ]);
      }),
    );
  });
});

describe("Wave 2B: 5 Environment Capability Flags", () => {
  it("sets freshContext, accessTokenRenewal, sessionKeyPairing, questionAttachments, and tailscalePeer", () => {
    const plain = falqDescriptor("http://localhost:8080", {
      status: "ok",
      engine: "blood",
      version: "1.0.0",
    });
    expect(plain.capabilities.freshContext).toBe(true);
    expect(plain.capabilities.accessTokenRenewal).toBe(true);
    expect(plain.capabilities.sessionKeyPairing).toBe(true);
    expect(plain.capabilities.questionAttachments).toBe(true);
    expect(plain.capabilities.fileAttachments?.tailscalePeer).toBeUndefined();

    const tailscale = falqDescriptor("http://100.64.0.1:8080", {
      status: "ok",
      engine: "blood",
      version: "1.0.0",
      tailscale_peer: true,
    });
    expect(tailscale.capabilities.fileAttachments?.tailscalePeer).toBe(true);
  });
});
