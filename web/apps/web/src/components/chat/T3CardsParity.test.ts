import { describe, expect, it, vi } from "vite-plus/test";
import { falqDescriptor, falqSessionState } from "@falq/client-runtime/falq";
import { falqProviders, falqSlashCommands } from "../../../../../packages/client-runtime/src/falq/mapping.ts";

vi.mock("@pierre/diffs/worker/worker.js?worker", () => ({
  default: class MockDiffsWorker {},
}));

import type { ComposerSlashCommand } from "../../composer-logic";

const EXPECTED_BUILTIN_SLASH_COMMANDS = [
  "model",
  "secret",
  "side",
  "btw",
  "clear",
  "fork",
  "wrapped",
] as const satisfies ReadonlyArray<ComposerSlashCommand>;

// Compile-time guard: fails tsc if ComposerSlashCommand adds or removes any member.
type ExactSlashCommandParity = Exclude<
  ComposerSlashCommand,
  (typeof EXPECTED_BUILTIN_SLASH_COMMANDS)[number]
> extends never
  ? Exclude<(typeof EXPECTED_BUILTIN_SLASH_COMMANDS)[number], ComposerSlashCommand> extends never
    ? true
    : never
  : never;
const _exactSlashCommandParity: ExactSlashCommandParity = true;

describe("T3 Chat Cards Parity: all 13 card & banner modules export cleanly", () => {
  it("exports ProposedPlanCard (1)", async () => {
    const mod = await import("./ProposedPlanCard");
    expect(mod.ProposedPlanCard).toBeDefined();
  });

  it("exports SecretRequestCard and fillPendingSecretRequest (2)", async () => {
    const mod = await import("./SecretRequestCard");
    expect(typeof mod.SecretRequestCard).toBe("function");
    expect(typeof mod.fillPendingSecretRequest).toBe("function");
  });

  it("exports FeedbackRequestCard (3)", async () => {
    const mod = await import("./FeedbackRequestCard");
    expect(typeof mod.FeedbackRequestCard).toBe("function");
  });

  it("exports HandoffRequestCard and ThreadHandoffBanner helpers (4)", async () => {
    const [cardMod, bannerMod] = await Promise.all([
      import("./HandoffRequestCard"),
      import("./ThreadHandoffBanner"),
    ]);
    expect(typeof cardMod.HandoffRequestCard).toBe("function");
    expect(typeof bannerMod.ThreadHandoffFollower).toBe("function");
    expect(typeof bannerMod.useThreadHandoffBannerItem).toBe("function");
    expect(typeof bannerMod.threadHandoffSendBlockReason).toBe("function");
  });

  it("exports LinkRequestCard (5)", async () => {
    const mod = await import("./LinkRequestCard");
    expect(typeof mod.LinkRequestCard).toBe("function");
  });

  it("exports McpSignInCard (6)", async () => {
    const mod = await import("./McpSignInCard");
    expect(typeof mod.McpSignInCard).toBe("function");
  });

  it("exports WorktreeSetupCard (7)", async () => {
    const mod = await import("./WorktreeSetupCard");
    expect(typeof mod.WorktreeSetupCard).toBe("function");
  });

  it("exports UsageLimitRecoveryBanner hook (8)", async () => {
    const mod = await import("./UsageLimitRecoveryBanner");
    expect(typeof mod.useUsageLimitRecoveryBannerItem).toBe("function");
  });

  it("exports UserMessageReviewCommentCard (9)", async () => {
    const mod = await import("./UserMessageReviewCommentCard");
    expect(typeof mod.default).toBe("function");
  });

  it("exports ThreadDetailsPrRow for PR parity (10)", async () => {
    const mod = await import("./ThreadDetailsPrRow");
    expect(typeof mod.ThreadDetailsPrRow).toBe("function");
  });

  it("exports ThreadLineageWorkflowRow for workflow parity (11)", async () => {
    const mod = await import("./ThreadLineageWorkflowRow");
    expect(typeof mod.ThreadLineageWorkflowRow).toBe("function");
    expect(typeof mod.phaseElapsed).toBe("function");
  });

  it("exports ThreadErrorBanner, ProviderStatusBanner, ThreadActivityBanners, and OsStatusBanners (12)", async () => {
    const [errMod, provMod, actMod, osMod] = await Promise.all([
      import("./ThreadErrorBanner"),
      import("./ProviderStatusBanner"),
      import("./ThreadActivityBanners"),
      import("./OsStatusBanners"),
    ]);
    expect(errMod.ThreadErrorBanner).toBeDefined();
    expect(typeof errMod.shouldShowThreadErrorBanner).toBe("function");
    expect(provMod.ProviderStatusBanner).toBeDefined();
    expect(typeof provMod.shouldShowProviderStatusBanner).toBe("function");
    expect(typeof actMod.extensionStatusBannerItem).toBe("function");
    expect(typeof actMod.childInputNowItem).toBe("function");
    expect(typeof actMod.goalNowItem).toBe("function");
    expect(typeof actMod.runStopNowItem).toBe("function");
    expect(typeof actMod.backgroundWorkNowItems).toBe("function");
    expect(typeof actMod.branchMismatchBannerItem).toBe("function");
    expect(typeof osMod.LowDiskSpaceBanner).toBe("function");
    expect(typeof osMod.MissingDirectoryBanner).toBe("function");
    expect(typeof osMod.buildLowDiskBannerItem).toBe("function");
    expect(typeof osMod.buildMissingDirectoryBannerItem).toBe("function");
    expect(typeof osMod.requestStorageCleanup).toBe("function");
    expect(typeof osMod.requestRecoverDirectory).toBe("function");
  });
});

describe("T3 Composer Slash Command Parity (13)", () => {
  it("keeps T3's exact 6 built-in ComposerSlashCommand members with zero invented bloat", () => {
    expect(_exactSlashCommandParity).toBe(true);
    expect([...EXPECTED_BUILTIN_SLASH_COMMANDS]).toEqual([
      "model",
      "secret",
      "side",
      "btw",
      "clear",
      "fork",
      "wrapped",
    ]);
  });

  it("surfaces built-in compact + universal goal and per-harness dynamic slashCommands", () => {
    const adkCommands = falqSlashCommands("adk", [], {});
    expect(adkCommands.map((c) => c.name)).toContain("compact");
    expect(adkCommands.map((c) => c.name)).toContain("goal");

    const claudeCommands = falqSlashCommands(
      "claude",
      [{ id: "review", description: "Review diff", owner: "claude" }],
      {
        claude: [
          { name: "/usage", description: "Show usage limits", input_hint: "" },
          { name: "compact", description: "Compact context", input_hint: "focus" },
        ],
      },
    );
    expect(claudeCommands.map((c) => c.name)).toEqual(["usage", "compact", "review", "goal"]);
    expect(claudeCommands.find((c) => c.name === "compact")?.input?.hint).toBe("focus");
  });

  it("propagates slashCommandsPending onto provider workspace snapshots", () => {
    const providers = falqProviders({
      harnesses: [
        {
          id: "claude",
          driver: "acp",
          binary: "claude",
          installed: true,
          path: "/usr/local/bin/claude",
          slash_commands_pending: true,
        } as never,
      ],
      models: [
        {
          id: "claude/sonnet",
          provider: "claude",
          display_name: "Sonnet",
          owned_by: "claude",
          context_length: 200_000,
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      commands: [],
      checkedAtMs: 1_700_000_000_000,
      cwd: "/workspace/repo",
    });

    expect(providers).toHaveLength(1);
    expect(providers[0]?.workspaceSnapshots?.[0]?.slashCommandsPending).toBe(true);
    expect(providers[0]?.workspaceSnapshots?.[0]?.cwd).toBe("/workspace/repo");
  });
});

describe("Falq Descriptor Capabilities & OS Banner API Parity", () => {
  it("unlocks all supported T3 card & workspace capabilities on falqDescriptor", () => {
    const descriptor = falqDescriptor("http://127.0.0.1:8787/", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
      hostname: "falq-dev",
      os: "linux",
    });

    expect(descriptor.capabilities).toMatchObject({
      repositoryIdentity: true,
      connectionProbe: true,
      attachmentUploads: true,
      pullRequests: true,
      pullRequestChecks: true,
      threadPullRequests: true,
      threadPullRequestLinking: true,
      threadPullRequestWatch: true,
      linkedThreadRefreshes: true,
      reviewFileGroups: true,
      shellThreadFamilies: true,
      localServerStop: true,
      threadProjectFromScratch: true,
      threadSettlement: true,
      threadSnooze: true,
      threadPinning: true,
      threadStop: true,
      threadVisitedTracking: true,
      threadTitleRegeneration: true,
      threadWorkspaceMoves: true,
      threadForceStop: true,
      sideChats: true,
      worktreeLaunchWithoutBaseRef: true,
      threadPinReorder: true,
      threadActiveReorder: true,
      threadAutoSettleOptOut: true,
      threadGroups: true,
      vcsBranchStatus: true,
      projectCloneTracking: true,
      ignoredFileListing: true,
      ignoredFileSearch: true,
      databaseStorage: true,
      oneTimeSchedules: true,
      peerLinks: true,
    });
    expect(descriptor.capabilities.fileAttachments?.maxUploadBytes).toBeGreaterThan(0);

    const session = falqSessionState(true);
    expect(session.authenticated).toBe(true);
    expect(session.auth.sessionMethods).toContain("bearer-access-token");
  });

  it("sends Bearer auth and parses reclaimed_bytes on OsStatusBanners.requestStorageCleanup", async () => {
    const { requestStorageCleanup } = await import("./OsStatusBanners");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, reclaimed_bytes: 8192, pruned_items: 3 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await requestStorageCleanup({
      baseUrl: "http://127.0.0.1:8787/",
      bearerToken: "falq-secret-token",
      fetchFn: fetchMock,
    });

    expect(result).toEqual({ ok: true, reclaimedBytes: 8192 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8787/api/v1/storage/cleanup");
    expect((init?.headers as Record<string, string>)?.Authorization).toBe(
      "Bearer falq-secret-token",
    );
  });

  it("maps Falq storage cleanup reclaimed_bytes and pruned_items in diagnosticsHandlers", async () => {
    const Effect = await import("effect/Effect");
    const { WS_METHODS } = await import("@falq/contracts/rpc");
    const { diagnosticsHandlers } = await import(
      "../../../../../packages/client-runtime/src/falq/diagnostics.ts"
    );
    const handlers = diagnosticsHandlers({
      client: {
        storageCleanupRun: () =>
          Effect.succeed({
            ok: true,
            reclaimed_bytes: 32768,
            wal_bytes: 4096,
            pruned_items: 5,
          }),
        storageCleanupReport: () =>
          Effect.succeed({
            ok: true,
            dry_run: true,
            reclaimed_bytes: 0,
            reclaimable_bytes: 8192,
            wal_bytes: 4096,
            pruned_items: 0,
            stale_items: 9,
          }),
      } as never,
      store: { now: () => 1_700_000_000_000 } as never,
    });

    const report = await Effect.runPromise(
      handlers[WS_METHODS.serverRunStorageCleanup]!({} as never) as never,
    );
    expect(report).toMatchObject({
      bytesFreed: 32768,
      counts: { removed: 5, kept: 0, failed: 0 },
    });
  });
});
