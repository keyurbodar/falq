import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import { describe, expect, it, vi } from "vite-plus/test";

import { __testing as previewStateTesting } from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { panelBrowserTabId } from "./agentOpenedPreviews";

vi.mock("../../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => true,
}));

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const threadKey = scopedThreadKey(ref);

describe("followPreviewSessions", () => {
  const snapshot = (tabId: string, reveal = true): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId,
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal,
  });
  const previewState = (sessions: ReadonlyArray<PreviewSessionSnapshot>, listLoaded = true) => ({
    ...previewStateTesting.EMPTY_THREAD_PREVIEW_STATE,
    listLoaded,
    sessions: Object.fromEntries(sessions.map((entry) => [entry.tabId, entry])),
  });
  const browserTabs = () =>
    useRightPanelStore
      .getState()
      .byThreadKey[threadKey]?.surfaces.filter((surface) => surface.kind === "preview")
      .map((surface) => surface.id) ?? [];

  it("opens the person's tab from the shortcut while an agent's hidden tab is active", () => {
    const tabs = [snapshot("tab_a"), snapshot("tab_b"), snapshot("tab_agent", false)];
    const pick = (
      activeTabId: string,
      panelTabId: string | null,
      sessions = tabs,
      closing: string[] = [],
    ) =>
      panelBrowserTabId(
        { ...previewState(sessions), activeTabId, closingTabIds: new Set(closing) },
        panelTabId,
      );
    expect(pick("tab_agent", "tab_a")).toBe("tab_a");
    expect(pick("tab_agent", null)).toBe("tab_b");
    expect(pick("tab_agent", null, tabs, ["tab_b"])).toBe("tab_a");
    expect(pick("tab_agent", null, [snapshot("tab_agent", false)])).toBeNull();
    expect(pick("tab_a", "tab_b")).toBe("tab_a");
  });
});
