import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
  Text: () => null,
  TextInput: () => null,
  View: () => null,
  registerView: () => () => null,
  viewPropsSetters: {},
  setDefaultTextFonts: () => undefined,
}));
vi.mock("nitro-ui-renderer/hybrids", () => ({
  ImageLoader: class {
    constructor(_fn: unknown, _opts?: unknown) {}
  },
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
vi.mock("../platform/globals.ts", () => ({
  platformFetch: globalThis.fetch,
}));
vi.mock("../i18n/messages.ts", () => ({
  applyLanguage: async () => undefined,
}));
vi.mock("../platform/native.ts", () => ({
  openUrl: vi.fn(),
  t3Platform: () => ({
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
vi.mock("app-t3uikit", () => ({
  T3UIKit: {},
}));
vi.mock("../ui/uikit.ts", () => ({
  rasterizeSvg: async () => new ArrayBuffer(0),
}));

import {
  type DeclarativePanelDocument,
  validateDeclarativePanel,
} from "@falq/client-runtime/plugins";

import { appAtomRegistry } from "../state/registry.ts";
import {
  applyDeclarativeFormField,
  collectInitialFormValues,
  dispatchDeclarativePanelAction,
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
  THEME_STUDIO_PRESETS,
  applyAndSyncDerivedTheme,
  applyDerivedThemeOverlayLocally,
  buildMobileThemeSkinFromDerived,
  fetchPluginCatalogs,
  parsePluginCatalogsResponse,
} from "./MobileCatalogAndTheme.tsx";
import {
  type DiffReviewAnnotation,
  applyReviewAnnotationsEvent,
  applyReviewAttributionEvent,
  formatBatchedAnnotationsPrompt,
  reviewAnnotationsAtom,
  reviewAttributionAtom,
  sendReviewAnnotationsBatch,
  summarizeAttribution,
} from "./MobileDiffReview.tsx";
import {
  MobileExtensionHost,
  activeMobileThemeOverlayAtom,
  mobileExtensionHost,
} from "./mobileExtensions.ts";
import { resolveMobileSlotDeclarativePanels } from "./MobileSlot.tsx";
import {
  MobileSessionSearchHelper,
  applyWorktreeCheckpointEvent,
  worktreeCheckpointsAtom,
} from "./MobileWorkspaceExtras.tsx";

// Native mocks are hoisted above.

describe("1. DeclarativePanelView schema validation, $token resolution & form/action helpers", () => {
  const sampleTheme = {
    screen: "#09090b",
    groupedCard: "#18181b",
    card: "#141417",
    cardAlt: "#27272a",
    foreground: "#f4f4f5",
    muted: "#a1a1aa",
    border: "#3f3f46",
    primary: "#3b82f6",
    primaryForeground: "#ffffff",
    online: "#22c55e",
    warningForeground: "#f59e0b",
    danger: "#ef4444",
    appearance: "dark" as const,
  };

  it("maps active Android theme + overrides into DeclarativeThemePalette and resolves $tokens", () => {
    const palette = themeToDeclarativePalette(sampleTheme, {
      surface: "#12131a",
      accent: "#7aa2f7",
    });
    expect(palette.screen).toBe("#09090b");
    expect(palette.surface).toBe("#12131a");
    expect(palette.accent).toBe("#7aa2f7");

    const resolved = resolveDeclarativeNodeStyle(
      {
        bg: "$surface",
        fg: "$accent",
        border: "$danger",
        radius: 16,
        padding: 12,
      },
      palette,
    );
    expect(resolved.bg).toBe("#12131a");
    expect(resolved.fg).toBe("#7aa2f7");
    expect(resolved.border).toBe("#ef4444");
    expect(resolved.radius).toBe(16);
    expect(resolved.padding).toBe(12);
  });

  it("validates valid declarative panels and rejects malformed documents cleanly", () => {
    const validDoc: DeclarativePanelDocument = {
      id: "deploy-panel",
      title: "Deploy Status",
      body: {
        type: "stack",
        children: [
          { type: "stat", label: "Latency", value: "42ms", delta: "-8ms", trend: "down" },
          {
            type: "form",
            submitAction: "deploy",
            fields: [
              { type: "input", name: "tag", label: "Release Tag", value: "v1.2.0" },
              {
                type: "select",
                name: "env",
                label: "Environment",
                options: [
                  { label: "Staging", value: "staging" },
                  { label: "Prod", value: "prod" },
                ],
              },
              { type: "toggle", name: "canary", label: "Canary rollout", checked: true },
            ],
          },
        ],
      },
    };
    const report = validateDeclarativePanel(validDoc);
    expect(report.ok).toBe(true);
    expect(isDeclarativePanelDocument(validDoc)).toBe(true);

    const malformedReport = validateDeclarativePanel({
      body: { type: "nonexistent_widget" },
    });
    expect(malformedReport.ok).toBe(false);
    expect(malformedReport.diagnostics.some((d) => d.code === "unknown_component")).toBe(true);

    const initialForm = collectInitialFormValues(validDoc);
    expect(initialForm).toEqual({
      tag: "v1.2.0",
      env: "staging",
      canary: true,
    });

    const updatedForm = applyDeclarativeFormField(initialForm, "canary", false);
    expect(updatedForm.canary).toBe(false);
    expect(initialForm.canary).toBe(true);
  });

  it("dispatches panel actions to POST /api/v1/extensions/{id}/panel/action and returns updated panel", async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const updatedPanel: DeclarativePanelDocument = {
      id: "deploy-panel",
      body: { type: "text", text: "Deployed v1.2.1" },
    };
    const res = await dispatchDeclarativePanelAction({
      connection: {
        httpBaseUrl: "http://127.0.0.1:4096/",
        bearerToken: "fk_panel_tok",
        fetchFn: async (input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          calls.push({
            url,
            body: JSON.parse(String(init?.body ?? "{}")),
            auth: headers.get("authorization"),
          });
          return new Response(JSON.stringify({ panel: updatedPanel, message: "OK" }), {
            status: 200,
          });
        },
      },
      extId: "deploy-panel",
      action: "deploy",
      payload: { target: "prod" },
      formValues: { tag: "v1.2.1", canary: true },
    });

    expect(res.ok).toBe(true);
    expect(res.panel).toEqual(updatedPanel);
    expect(res.message).toBe("OK");
    expect(calls[0]?.url).toBe("http://127.0.0.1:4096/api/v1/extensions/deploy-panel/panel/action");
    expect(calls[0]?.auth).toBe("Bearer fk_panel_tok");
  });

  it("resolves declarative slot panels and respects quarantine in MobileSlot", () => {
    const host = new MobileExtensionHost();
    const reg = host.registry.stage({
      id: "ci-card",
      versionHash: "v1",
      topoOrder: 0,
      caps: new Set(["ui_slots"]),
      trustScope: "user",
    });
    host.registry.activate(reg);
    const doc: DeclarativePanelDocument = {
      id: "ci-card",
      body: { type: "badge", label: "CI Green", tone: "success" },
    };
    host.topics.publish("slot_declarative:home.header", doc);
    expect(resolveMobileSlotDeclarativePanels(host, "home.header")).toHaveLength(1);

    host.registry.quarantine("ci-card", "crashed twice");
    expect(resolveMobileSlotDeclarativePanels(host, "home.header")).toHaveLength(0);
    host.dispose();
  });
});

describe("2. MobileDiffReview batch formatting, annotation state & AI attribution", () => {
  beforeEach(() => {
    appAtomRegistry.set(reviewAnnotationsAtom, []);
    appAtomRegistry.set(reviewAttributionAtom, []);
  });

  const sampleAnnotations: readonly DiffReviewAnnotation[] = [
    {
      id: "ann-1",
      threadId: "t-1",
      filePath: "src/app.ts",
      startLine: 12,
      endLine: 15,
      body: "Guard against null response here",
      resolved: false,
      author: "Alice",
      createdAt: "2026-01-01T00:00:00Z",
      replies: [{ id: "r-1", author: "Bob", body: "Agreed, add unit test too", createdAt: "" }],
    },
    {
      id: "ann-2",
      threadId: "t-1",
      filePath: "src/app.ts",
      startLine: 40,
      endLine: 40,
      body: "Already fixed",
      resolved: true,
      author: "Alice",
      createdAt: "2026-01-01T00:00:01Z",
      replies: [],
    },
    {
      id: "ann-3",
      threadId: "t-1",
      filePath: "src/utils.ts",
      startLine: 8,
      endLine: 8,
      body: "Avoid O(n^2) loop",
      resolved: false,
      author: "Alice",
      createdAt: "2026-01-01T00:00:02Z",
      replies: [],
    },
  ];

  it("formats only unresolved annotations into a structured batch prompt grouped by file", () => {
    const prompt = formatBatchedAnnotationsPrompt(sampleAnnotations);
    expect(prompt).toContain("2 diff review comments");
    expect(prompt).toContain("### src/app.ts");
    expect(prompt).toContain("[L12-L15] Guard against null response here");
    expect(prompt).toContain("Reply (Bob): Agreed, add unit test too");
    expect(prompt).toContain("### src/utils.ts");
    expect(prompt).toContain("[L8] Avoid O(n^2) loop");
    expect(prompt).not.toContain("Already fixed");
  });

  it("sends unresolved batch to POST /api/v1/review/annotations/send-batch", async () => {
    let postedBody: Record<string, unknown> | null = null;
    const res = await sendReviewAnnotationsBatch(
      {
        httpBaseUrl: "http://127.0.0.1:4096",
        bearerToken: "fk_rev",
        fetchFn: async (_input, init) => {
          postedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
      { threadId: "t-1", annotations: sampleAnnotations },
    );

    expect(res.ok).toBe(true);
    expect(res.sentCount).toBe(2);
    expect(postedBody).not.toBeNull();
    expect(postedBody!.thread_id).toBe("t-1");
    expect(postedBody!.annotation_ids).toEqual(["ann-1", "ann-3"]);
  });

  it("summarizes AI vs Human line attribution accurately", () => {
    const attribution = applyReviewAttributionEvent({
      attribution: [
        { file_path: "src/app.ts", start_line: 1, end_line: 30, source: "ai" },
        { file_path: "src/app.ts", start_line: 31, end_line: 40, source: "human" },
      ],
    });
    expect(attribution).toHaveLength(2);
    const summary = summarizeAttribution(attribution, "src/app.ts");
    expect(summary).toEqual({
      aiLines: 30,
      humanLines: 10,
      totalLines: 40,
      aiPercent: 75,
    });
  });
});

describe("3. MobileThemeStudio WCAG 4.5:1 derivation, overlay application & Plugin Catalogs", () => {
  beforeEach(() => {
    mobileExtensionHost.setActiveThemeOverlay(null);
  });

  it("derives WCAG 4.5:1 AA palettes for all presets and applies activeMobileThemeOverlayAtom immediately", () => {
    for (const preset of THEME_STUDIO_PRESETS) {
      const { derived, skin } = applyDerivedThemeOverlayLocally({
        surface: preset.surface,
        accent: preset.accent,
        ...(preset.surfaceAlt ? { surfaceAlt: preset.surfaceAlt } : {}),
        mode: preset.mode,
        name: preset.name,
      });
      expect(derived.contrast.aaPassed).toBe(true);
      expect(derived.contrast.textOnSurface).toBeGreaterThanOrEqual(4.5);
      expect(derived.contrast.accentOnSurface).toBeGreaterThanOrEqual(4.5);
      expect(appAtomRegistry.get(activeMobileThemeOverlayAtom)?.id).toBe(skin.id);
      expect(buildMobileThemeSkinFromDerived(derived, { surface: preset.surface, accent: preset.accent, mode: preset.mode }).tokens?.["--color-primary"]).toBe(
        derived.palette.accent,
      );
    }
  });

  it("posts { save: true, apply: true } to POST /api/v1/theme/derive and updates overlay immediately", async () => {
    let payload: Record<string, unknown> | null = null;
    const res = await applyAndSyncDerivedTheme(
      {
        httpBaseUrl: "http://127.0.0.1:4096",
        bearerToken: "fk_theme",
        fetchFn: async (_input, init) => {
          payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
      {
        surface: "#1a1b26",
        accent: "#7aa2f7",
        mode: "dark",
        radius: 14,
        density: "comfortable",
      },
    );

    expect(res.ok).toBe(true);
    expect(res.syncedToServer).toBe(true);
    expect(res.derived.contrast.aaPassed).toBe(true);
    expect(payload).not.toBeNull();
    expect(payload!.save).toBe(true);
    expect(payload!.apply).toBe(true);
    expect(appAtomRegistry.get(activeMobileThemeOverlayAtom)?.id).toBe(res.skin.id);
  });

  it("parses and fetches Git plugin catalogs cleanly", async () => {
    const parsed = parsePluginCatalogsResponse({
      catalogs: [
        {
          id: "official",
          name: "Official Catalog",
          url: "https://github.com/falq/catalog.git",
          ref: "main",
          entries: [
            { id: "linear-mode", name: "Linear Mode", kind: "mode", version: "1.0.0", installed: false },
          ],
        },
      ],
    });
    expect(parsed.catalogs).toHaveLength(1);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]?.kind).toBe("mode");

    const fetched = await fetchPluginCatalogs({
      httpBaseUrl: "http://127.0.0.1:4096",
      fetchFn: async () => new Response(JSON.stringify({ catalogs: [], entries: [] }), { status: 200 }),
    });
    expect(fetched.catalogs).toEqual([]);
  });
});

describe("4. hostBoundary 3-state invariants (unverifiable NEVER folded to exited)", () => {
  it("never folds unverifiable or refused contact into exited", () => {
    expect(resolveProcessLiveness("unverifiable", false)).toBe("unverifiable");
    expect(resolveProcessLiveness("refused", false)).toBe("unverifiable");
    expect(resolveProcessLiveness("retired", false)).toBe("unverifiable");
    expect(resolveProcessLiveness("live", true)).toBe("live");
    expect(resolveProcessLiveness("live", false)).toBe("exited");
    expect(resolveProcessLiveness("live", null)).toBe("unverifiable");
  });

  it("preserves lastVerifiedVerdict=live and marks stale when connection drops", () => {
    const liveState = createHostBoundaryState("host-macbook", {
      contactState: "live",
      reportedLive: true,
      nowMs: 1_000,
    });
    expect(liveState.verdict).toBe("live");
    expect(liveState.stale).toBe(false);

    const dropped = reconcileHostBoundaryState(liveState, {
      contactState: "unverifiable",
      reportedLive: false,
      nowMs: 2_000,
      reason: "socket closed",
    });
    expect(dropped.verdict).toBe("unverifiable");
    expect(dropped.verdict).not.toBe("exited");
    expect(dropped.lastVerifiedVerdict).toBe("live");
    expect(dropped.lastVerifiedAtMs).toBe(1_000);
    expect(dropped.stale).toBe(true);

    const badge = formatHostBoundaryBadge(dropped);
    expect(badge.isStale).toBe(true);
    expect(badge.label).toContain("last seen live");

    const confirmedExited = reconcileHostBoundaryState(dropped, {
      contactState: "live",
      reportedLive: false,
      nowMs: 3_000,
    });
    expect(confirmedExited.verdict).toBe("exited");
    expect(confirmedExited.stale).toBe(false);
  });
});

describe("5. Live /ws event routing & Cross-Host Session Search", () => {
  beforeEach(() => {
    appAtomRegistry.set(reviewAnnotationsAtom, []);
    appAtomRegistry.set(reviewAttributionAtom, []);
    appAtomRegistry.set(worktreeCheckpointsAtom, []);
  });

  it("routes review_annotations_updated, review_attribution_updated, and worktree_checkpoint_updated to reactive atoms", async () => {
    const { dispatchLiveFalqWsEvent } = await import("../connection/runtime.ts");

    dispatchLiveFalqWsEvent(
      JSON.stringify({
        event: "review_annotations_updated",
        data: {
          annotations: [
            {
              id: "ws-ann-1",
              thread_id: "thread-9",
              file_path: "src/main.ts",
              start_line: 10,
              end_line: 12,
              body: "Check error branch",
              resolved: false,
            },
          ],
        },
      }),
      "http://127.0.0.1:4096",
      "tok",
    );
    expect(appAtomRegistry.get(reviewAnnotationsAtom)).toHaveLength(1);
    expect(appAtomRegistry.get(reviewAnnotationsAtom)[0]?.id).toBe("ws-ann-1");

    dispatchLiveFalqWsEvent(
      JSON.stringify({
        event: "review_attribution_updated",
        data: {
          attribution: [
            { file_path: "src/main.ts", start_line: 1, end_line: 20, source: "ai" },
          ],
        },
      }),
      "http://127.0.0.1:4096",
      "tok",
    );
    expect(appAtomRegistry.get(reviewAttributionAtom)).toHaveLength(1);
    expect(appAtomRegistry.get(reviewAttributionAtom)[0]?.source).toBe("ai");

    dispatchLiveFalqWsEvent(
      JSON.stringify({
        event: "worktree_checkpoint_updated",
        data: {
          checkpoint: {
            id: "cp-1",
            workspace_path: "/repo/wt-1",
            status: "in-review",
            summary: "Ready for final checks",
          },
        },
      }),
      "http://127.0.0.1:4096",
      "tok",
    );
    expect(appAtomRegistry.get(worktreeCheckpointsAtom)).toHaveLength(1);
    expect(appAtomRegistry.get(worktreeCheckpointsAtom)[0]?.status).toBe("in-review");

    // Direct helper check as well
    applyReviewAnnotationsEvent([]);
    applyWorktreeCheckpointEvent([]);
    expect(appAtomRegistry.get(reviewAnnotationsAtom)).toEqual([]);
    expect(appAtomRegistry.get(worktreeCheckpointsAtom)).toEqual([]);
  });

  it("queries GET /api/v1/search/sessions and builds Command Palette items", async () => {
    const hits = await MobileSessionSearchHelper.search(
      {
        httpBaseUrl: "http://127.0.0.1:4096",
        bearerToken: "fk_search",
        fetchFn: async (input) => {
          expect(String(input)).toContain("/api/v1/search/sessions?q=auth&limit=15");
          return new Response(
            JSON.stringify({
              sessions: [
                {
                  thread_id: "t-remote-1",
                  title: "Fix OAuth callback",
                  snippet: "Updated bearer refresh",
                  host_id: "env-linux",
                  host_label: "Linux Workstation",
                },
              ],
            }),
            { status: 200 },
          );
        },
      },
      "auth",
    );
    expect(hits).toHaveLength(1);
    const opened: string[] = [];
    const items = MobileSessionSearchHelper.toPaletteItems(hits, (h) => opened.push(h.threadId));
    expect(items).toHaveLength(1);
    expect(items[0]?.key).toBe("session:env-linux:t-remote-1");
    items[0]?.run();
    expect(opened).toEqual(["t-remote-1"]);
  });
});
