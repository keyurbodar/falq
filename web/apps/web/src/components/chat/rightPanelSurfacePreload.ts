import { preloadChunk } from "../../lib/chunkReloadGuard";
import { lazyPanel } from "../../lib/lazyPanel";
import type { RightPanelSurface } from "../../rightPanelStore";

export const loadPullRequestDetailPanel = () =>
  import("../pullRequest/PullRequestDetailPanel").then((module) => ({
    default: module.PullRequestDetailPanel,
  }));

export function preloadPullRequestDetailPanel(): void {
  preloadChunk(loadPullRequestDetailPanel);
}

export const ThreadPullRequestsPanel = lazyPanel(async () => ({
  default: (await import("../pullRequest/ThreadPullRequestsPanel")).ThreadPullRequestsPanel,
}));
export const preloadThreadPullRequestsPanel = ThreadPullRequestsPanel.preload;

export const FilePreviewPanel = lazyPanel(() => import("../files/FilePreviewPanel"));
export const preloadFilePreviewPanel = FilePreviewPanel.preload;

export const DiffPanel = lazyPanel(() => import("../DiffPanel"));
export const preloadDiffPanel = DiffPanel.preload;

export function preloadRightPanelSurface(kind: RightPanelSurface["kind"]): void {
  switch (kind) {
    case "files":
    case "file":
      preloadFilePreviewPanel();
      return;
    case "diff":
      preloadDiffPanel();
      return;
    case "pull-request":
      preloadPullRequestDetailPanel();
      return;
    case "pull-requests":
      preloadThreadPullRequestsPanel();
      return;
    default:
      return;
  }
}
