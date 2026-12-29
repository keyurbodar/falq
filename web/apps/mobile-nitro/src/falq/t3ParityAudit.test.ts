import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-core", () => ({
  Android: {},
  iOS: {},
  NitroModules: {},
}));
vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "android", select: (obj: Record<string, unknown>) => obj.android },
}));
vi.mock("nitro-ui-renderer", () => ({
  Appearance: {
    getColorScheme: () => "dark",
    setColorScheme: () => undefined,
    addOnColorSchemeChangedListener: () => ({ remove: () => undefined }),
  },
  Image: () => null,
  ScrollView: () => null,
  ScrollViewContent: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
  ViewController: class {},
  renderRoot: () => undefined,
  registerView: () => () => null,
  viewPropsSetters: {},
  setDefaultTextFonts: () => undefined,
}));
vi.mock("nitro-ui-renderer/hybrids", () => ({
  ImageLoader: class {
    constructor(_fn: unknown, _opts?: unknown) {}
  },
}));
vi.mock("nitro-ui-glass", () => ({
  isLiquidGlassSupported: () => false,
}));
vi.mock("nitro-ui-navigation", () => ({
  useNavigation: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    goBack: vi.fn(),
    isFocused: () => true,
  }),
  useIsFocused: () => true,
}));
vi.mock("app-t3voice", () => ({
  T3Voice: class {
    preferredLocales() {
      return ["en-US"];
    }
  },
}));
vi.mock("app-falqcore", () => ({
  getFalqCoreNative: () => null,
  diffWithBlood: () => null,
  highlightWithBlood: () => null,
  renderVtWithBlood: () => null,
}));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class {
    presentSheet() {}
  },
}));
vi.mock("app-t3markdown", () => ({
  T3MarkdownView: class {},
}));
vi.mock("app-t3highlights", () => ({
  T3Highlights: class {},
}));
vi.mock("app-t3platform", () => ({
  T3Platform: class {},
}));
vi.mock("app-t3reviewdiff", () => ({
  T3ReviewDiffView: class {},
}));
vi.mock("app-t3terminal", () => ({
  T3TerminalView: class {},
}));
vi.mock("../platform/globals.ts", () => ({
  platformFetch: globalThis.fetch,
}));
vi.mock("../i18n/messages.ts", () => ({
  m: (value: unknown) => String(value),
  useMessages: () => (value: unknown) => String(value),
  useFormattingLocale: () => "en-US",
  applyLanguage: async () => undefined,
}));
vi.mock("../platform/native.ts", () => ({
  openUrl: vi.fn(),
  copyText: vi.fn(),
  randomUUID: () => "00000000-0000-0000-0000-000000000000",
  t3Platform: () => ({
    openURL: async () => true,
    readCacheFileSync: () => undefined,
    writeCacheFile: async () => undefined,
    readSystemColorPalettes: () => undefined,
    takePrefetchedGetSync: () => undefined,
    takePrefetchedGet: async () => undefined,
  }),
}));
vi.mock("../platform/webSocket.ts", () => ({
  openSocket: vi.fn(),
  layer: {},
}));
vi.mock("../ui/uikit.ts", () => ({
  alert: vi.fn(),
  confirm: vi.fn(),
  confirmAlert: vi.fn(),
  impactHaptic: vi.fn(),
  promptSecrets: vi.fn(),
  showAlert: vi.fn(),
  rasterizeSvg: async () => new ArrayBuffer(0),
}));

import { falqDescriptor, falqSessionState } from "@falq/client-runtime/falq";
import {
  DeclarativePanelView,
  applyDeclarativeFormField,
  collectInitialFormValues,
  isDeclarativePanelDocument,
  resolveDeclarativeNodeStyle,
  themeToDeclarativePalette,
} from "./DeclarativePanelView.tsx";
import {
  createHostBoundaryState,
  formatHostBoundaryBadge,
  reconcileHostBoundaryState,
  resolveProcessLiveness,
} from "./hostBoundary.ts";
import {
  MobilePluginCatalogSection,
  MobileThemeStudioSection,
  THEME_STUDIO_PRESETS,
  applyDerivedThemeOverlayLocally,
  buildMobileThemeSkinFromDerived,
  parsePluginCatalogsResponse,
} from "./MobileCatalogAndTheme.tsx";
import {
  MobileAttributionBadge,
  MobileDiffAnnotationSheet,
  MobileImageDiffView,
  formatBatchedAnnotationsPrompt,
  parseDiffReviewAnnotation,
  summarizeAttribution,
} from "./MobileDiffReview.tsx";
import {
  MobileLowDiskBanner,
  MobileMissingDirectoryBanner,
  buildRecoverDirectoryPayload,
  evaluateDiskSpaceLevel,
  formatMobileBytesCompact,
  requestMobileRecoverDirectory,
  requestMobileStorageCleanup,
  resolveMobileTerminalAccess,
} from "./MobileOsBanners.tsx";
import {
  MobileSessionSearchHelper,
  MobileWorktreeStatusStrip,
  buildCrossHostSessionPaletteItems,
  parseCrossHostSessionHits,
  parseWorktreeCheckpoint,
  parseWorktreePort,
} from "./MobileWorkspaceExtras.tsx";

describe("Android mobile-nitro T3 Card & Banner Symmetry", () => {
  it("exports AgentRequestCards (SecretRequest, FeedbackRequest, HandoffRequest, LinkRequest)", async () => {
    const mod = await import("../features/thread/AgentRequestCards.tsx");
    expect(typeof mod.AgentRequestCard).toBe("function");
    expect(typeof mod.isAgentRequestActivityGroup).toBe("function");
    expect(typeof mod.Chip).toBe("function");
    expect(typeof mod.fillPendingSecretRequest).toBe("function");
  });

  it("exports HandoffRequestCard and ThreadHandoffCard", async () => {
    const [reqMod, bannerMod] = await Promise.all([
      import("../features/thread/HandoffRequestCard.tsx"),
      import("../features/thread/ThreadHandoffCard.tsx"),
    ]);
    expect(typeof reqMod.HandoffRequestCard).toBe("function");
    expect(typeof bannerMod.ThreadHandoffCard).toBe("function");
  });

  it("exports LinkRequestCard and all 5 LINK_ACCESS_CHOICES", async () => {
    const mod = await import("../features/thread/LinkRequestCard.tsx");
    expect(typeof mod.LinkRequestCard).toBe("function");
    expect(mod.LINK_ACCESS_CHOICES.map((c) => c.access)).toEqual([
      "read-only",
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
  });

  it("exports UsageLimitRecoveryCard", async () => {
    const mod = await import("../features/thread/UsageLimitRecoveryCard.tsx");
    expect(typeof mod.UsageLimitRecoveryCard).toBe("function");
  });

  it("exports WorktreeSetupCard and setup helpers", async () => {
    const mod = await import("../features/thread/WorktreeSetupCard.tsx");
    expect(typeof mod.WorktreeSetupCard).toBe("function");
    expect(typeof mod.WorktreeSetupFoldChip).toBe("function");
    expect(typeof mod.WorktreePreparingHeader).toBe("function");
    expect(typeof mod.useWorktreeSetup).toBe("function");
    expect(typeof mod.worktreeSetupHandedOff).toBe("function");
    expect(typeof mod.syncWorktreeSetupDetails).toBe("function");
    expect(typeof mod.openWorktreeSetupDetails).toBe("function");
  });

  it("exports McpSignInSheet, PullRequestAgentCard, and WorkflowStepCard", async () => {
    const [mcpMod, prMod, wfMod] = await Promise.all([
      import("../features/thread/McpSignInSheet.tsx"),
      import("../features/pull-requests/PullRequestAgentCard.tsx"),
      import("../features/workflows/WorkflowStepCard.tsx"),
    ]);
    expect(typeof mcpMod.useMcpSignIn).toBe("function");
    expect(typeof mcpMod.openMcpSignInSheet).toBe("function");
    expect(typeof mcpMod.isMcpSignInSheetOpen).toBe("function");
    expect(typeof prMod.PullRequestAgentCard).toBe("function");
    expect(typeof wfMod.BeatCard).toBe("function");
    expect(typeof wfMod.WorkflowChip).toBe("function");
    expect(typeof wfMod.workflowRunFeedOf).toBe("function");
  });
});

describe("Android mobile-nitro Falq Extensions, Review, Theme, Workspace & Host Boundary Parity", () => {
  it("exports DeclarativePanelView, MobileDiffReview, MobileCatalogAndTheme, MobileWorkspaceExtras, MobileOsBanners, and hostBoundary", () => {
    expect(typeof DeclarativePanelView).toBe("function");
    expect(typeof isDeclarativePanelDocument).toBe("function");
    expect(typeof themeToDeclarativePalette).toBe("function");
    expect(typeof resolveDeclarativeNodeStyle).toBe("function");
    expect(typeof collectInitialFormValues).toBe("function");
    expect(typeof applyDeclarativeFormField).toBe("function");

    expect(typeof MobileAttributionBadge).toBe("function");
    expect(typeof MobileDiffAnnotationSheet).toBe("function");
    expect(typeof MobileImageDiffView).toBe("function");
    expect(typeof parseDiffReviewAnnotation).toBe("function");
    expect(typeof summarizeAttribution).toBe("function");
    expect(typeof formatBatchedAnnotationsPrompt).toBe("function");

    expect(typeof MobilePluginCatalogSection).toBe("function");
    expect(typeof MobileThemeStudioSection).toBe("function");
    expect(THEME_STUDIO_PRESETS.length).toBeGreaterThan(0);
    expect(typeof parsePluginCatalogsResponse).toBe("function");
    expect(typeof buildMobileThemeSkinFromDerived).toBe("function");
    expect(typeof applyDerivedThemeOverlayLocally).toBe("function");

    expect(typeof MobileWorktreeStatusStrip).toBe("function");
    expect(typeof MobileSessionSearchHelper.search).toBe("function");
    expect(typeof parseWorktreeCheckpoint).toBe("function");
    expect(typeof parseWorktreePort).toBe("function");
    expect(typeof parseCrossHostSessionHits).toBe("function");
    expect(typeof buildCrossHostSessionPaletteItems).toBe("function");

    expect(typeof MobileLowDiskBanner).toBe("function");
    expect(typeof MobileMissingDirectoryBanner).toBe("function");
    expect(typeof evaluateDiskSpaceLevel).toBe("function");
    expect(typeof formatMobileBytesCompact).toBe("function");
    expect(typeof buildRecoverDirectoryPayload).toBe("function");

    const boundary = createHostBoundaryState("env-falq", {
      contactState: "live",
      reportedLive: true,
      nowMs: 1_700_000_000_000,
    });
    expect(resolveProcessLiveness(boundary.contactState, true)).toBe("live");
    const reconciled = reconcileHostBoundaryState(boundary, { contactState: "unverifiable" });
    expect(reconciled.verdict).toBe("unverifiable");
    expect(reconciled.stale).toBe(true);
    expect(reconciled.lastVerifiedVerdict).toBe("live");
    expect(formatHostBoundaryBadge(reconciled).label.length).toBeGreaterThan(0);
  });
});

describe("Falq Bearer Connection Flows (Zero Regressions)", () => {
  it("grants terminal read/operate for verified Falq bearer sessions without false access errors", () => {
    const resolved = resolveMobileTerminalAccess({
      sessionStateTag: "Initial",
      sessionAuthenticated: false,
      sessionGrantsRead: false,
      sessionGrantsOperate: false,
      connectionPhase: "connected",
      hasPreparedConnection: true,
      isFalqTransport: true,
      hasBearerAuth: true,
    });
    expect(resolved).toMatchObject({
      checked: true,
      failed: false,
      isAuthenticated: true,
      canRead: true,
      canOperate: true,
    });
  });

  it("auto-retries instead of failing terminal access during transient reconnects", () => {
    const resolved = resolveMobileTerminalAccess({
      sessionStateTag: "Waiting",
      sessionAuthenticated: false,
      sessionGrantsRead: false,
      sessionGrantsOperate: false,
      connectionPhase: "reconnecting",
      hasPreparedConnection: true,
      isFalqTransport: true,
      hasBearerAuth: true,
    });
    expect(resolved.failed).toBe(false);
    expect(resolved.shouldAutoRetry).toBe(true);
  });

  it("forwards Bearer token on storage cleanup & directory recovery and keeps falqDescriptor bearer auth intact", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, reclaimed_bytes: 16384 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, path: "/repo/recovered" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const connection = {
      httpBaseUrl: "http://127.0.0.1:8787/",
      bearerToken: "mobile-bearer-token",
      fetchFn: fetchMock,
    };

    const cleanup = await requestMobileStorageCleanup(connection);
    expect(cleanup).toEqual({ ok: true, reclaimedBytes: 16384 });

    const recovery = await requestMobileRecoverDirectory({
      action: "recreate",
      path: "/repo/recovered",
      threadId: "thr-1",
      connection,
    });
    expect(recovery).toEqual({ ok: true, action: "recreate", path: "/repo/recovered" });

    for (const call of fetchMock.mock.calls) {
      const headers = call[1]?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer mobile-bearer-token");
    }

    const descriptor = falqDescriptor("http://127.0.0.1:8787/", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
    });
    expect(descriptor.capabilities.sideChats).toBe(true);
    expect(descriptor.capabilities.attachmentUploads).toBe(true);
    expect(descriptor.capabilities.pullRequests).toBe(true);
    expect(falqSessionState(true).auth.sessionMethods).toContain("bearer-access-token");
  });
});
