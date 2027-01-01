import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "~/lib/utils";
import { TilingDropTarget } from "./TilingDropTarget";
import { TiledThreadPane } from "./TiledThreadPane";
import { useTilingWindowManagerStore } from "./store";
import {
  clampTileRatio,
  findPane,
  listPanes,
  removePaneFromTree,
  threadRefEquals,
  type TileNode,
  type TilePane,
  type TileSplit,
} from "./tree";

export interface TilingWorkspaceProps {
  readonly tree: TileNode;
  readonly activePaneId: string;
}

interface PaneTileProps {
  readonly pane: TilePane;
  readonly active: boolean;
  readonly onActivate: () => void;
  readonly onClose: () => void;
  readonly onOpenAlone: () => void;
}

function PaneTile(props: PaneTileProps) {
  const { pane, active, onActivate, onClose, onOpenAlone } = props;
  return (
    <TilingDropTarget
      paneId={pane.id}
      environmentId={pane.thread.environmentId}
      active={active}
      onActivate={onActivate}
      className="min-h-0"
    >
      <TiledThreadPane
        environmentId={pane.thread.environmentId}
        threadId={pane.thread.threadId}
        onClose={onClose}
        onOpenAlone={onOpenAlone}
      />
    </TilingDropTarget>
  );
}

interface SplitResizerProps {
  readonly direction: TileSplit["direction"];
  readonly ratio: number;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly onPreview: (ratio: number | null) => void;
  readonly onCommit: (ratio: number) => void;
}

function SplitResizer(props: SplitResizerProps) {
  const { direction, ratio, containerRef, onPreview, onCommit } = props;
  const gt = useGT();
  const isRow = direction === "row";
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const container = containerRef.current;
    if (container === null) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    const rect = container.getBoundingClientRect();
    const size = isRow ? rect.width : rect.height;
    if (size <= 0) return;
    const startPosition = isRow ? event.clientX : event.clientY;
    const startRatio = ratio;
    handle.setPointerCapture(event.pointerId);
    const ratioAt = (pointerEvent: PointerEvent) => {
      const position = isRow ? pointerEvent.clientX : pointerEvent.clientY;
      return clampTileRatio(startRatio + (position - startPosition) / size);
    };
    const onMove = (pointerEvent: PointerEvent) => {
      if (pointerEvent.pointerId !== event.pointerId) return;
      onPreview(ratioAt(pointerEvent));
    };
    const cleanup = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
      if (handle.hasPointerCapture(event.pointerId)) {
        handle.releasePointerCapture(event.pointerId);
      }
    };
    const onEnd = (pointerEvent: PointerEvent) => {
      if (pointerEvent.pointerId !== event.pointerId) return;
      onPreview(null);
      cleanup();
      if (pointerEvent.type === "pointerup") {
        onCommit(ratioAt(pointerEvent));
      }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.03;
    const decreaseKey = isRow ? "ArrowLeft" : "ArrowUp";
    const increaseKey = isRow ? "ArrowRight" : "ArrowDown";
    if (event.key === decreaseKey) {
      event.preventDefault();
      onCommit(clampTileRatio(ratio - step));
    } else if (event.key === increaseKey) {
      event.preventDefault();
      onCommit(clampTileRatio(ratio + step));
    }
  };
  return (
    <div
      role="separator"
      aria-orientation={isRow ? "vertical" : "horizontal"}
      aria-label={gt`Resize tiled panes`}
      aria-valuemin={15}
      aria-valuemax={85}
      aria-valuenow={Math.round(ratio * 100)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onCommit(0.5)}
      className={cn(
        "relative shrink-0 touch-none bg-border/70 outline-none transition-colors hover:bg-primary/60 focus-visible:bg-primary focus-visible:ring-2 focus-visible:ring-ring",
        isRow ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize",
      )}
    />
  );
}

interface NodeViewProps {
  readonly node: TileNode;
  readonly activePaneId: string;
  readonly onActivatePane: (pane: TilePane) => void;
  readonly onClosePane: (pane: TilePane) => void;
  readonly onOpenAlone: (pane: TilePane) => void;
}

function NodeView(props: NodeViewProps) {
  const { node, activePaneId, onActivatePane, onClosePane, onOpenAlone } = props;
  if (node.kind === "pane") {
    return (
      <PaneTile
        pane={node}
        active={node.id === activePaneId}
        onActivate={() => onActivatePane(node)}
        onClose={() => onClosePane(node)}
        onOpenAlone={() => onOpenAlone(node)}
      />
    );
  }
  return (
    <SplitView
      node={node}
      activePaneId={activePaneId}
      onActivatePane={onActivatePane}
      onClosePane={onClosePane}
      onOpenAlone={onOpenAlone}
    />
  );
}

function SplitView(props: NodeViewProps & { readonly node: TileSplit }) {
  const { node, activePaneId, onActivatePane, onClosePane, onOpenAlone } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [previewRatio, setPreviewRatio] = useState<number | null>(null);
  const ratio = previewRatio ?? node.ratio;
  const isRow = node.direction === "row";
  return (
    <div
      ref={containerRef}
      data-tiling-split={node.id}
      data-tiling-split-direction={node.direction}
      className={cn("flex min-h-0 min-w-0 flex-1", isRow ? "flex-row" : "flex-col")}
    >
      <div
        className="flex min-h-0 min-w-0 overflow-hidden"
        style={{ flexGrow: ratio, flexBasis: 0 }}
      >
        <NodeView
          node={node.first}
          activePaneId={activePaneId}
          onActivatePane={onActivatePane}
          onClosePane={onClosePane}
          onOpenAlone={onOpenAlone}
        />
      </div>
      <SplitResizer
        direction={node.direction}
        ratio={ratio}
        containerRef={containerRef}
        onPreview={setPreviewRatio}
        onCommit={(nextRatio) =>
          useTilingWindowManagerStore.getState().resizeSplit(node.id, nextRatio)
        }
      />
      <div
        className="flex min-h-0 min-w-0 overflow-hidden"
        style={{ flexGrow: 1 - ratio, flexBasis: 0 }}
      >
        <NodeView
          node={node.second}
          activePaneId={activePaneId}
          onActivatePane={onActivatePane}
          onClosePane={onClosePane}
          onOpenAlone={onOpenAlone}
        />
      </div>
    </div>
  );
}

export function TilingWorkspace(props: TilingWorkspaceProps) {
  const { tree, activePaneId } = props;
  const navigate = useNavigate();

  const activatePane = (pane: TilePane) => {
    if (pane.id === activePaneId) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(pane.thread) });
  };
  const openAlone = (pane: TilePane) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(pane.thread),
    });
    useTilingWindowManagerStore.getState().resetLayout();
  };
  const closePane = (pane: TilePane) => {
    const removal = removePaneFromTree(tree, pane.id);
    if (removal.removed === null) return;
    const store = useTilingWindowManagerStore.getState();
    const remainingTree = removal.tree;
    const remaining = remainingTree === null ? [] : listPanes(remainingTree);
    const remainingPane =
      remaining.find((candidate) => !threadRefEquals(candidate.thread, pane.thread)) ??
      remaining[0] ??
      null;
    const closingActive = pane.id === activePaneId;
    if (remainingTree === null || remaining.length <= 1) {
      store.setLayout(null, null);
    } else {
      const nextActive =
        findPane(remainingTree, activePaneId) ?? remainingPane ?? remaining[0] ?? null;
      store.setLayout(remainingTree, nextActive?.id ?? null);
    }
    if (closingActive && remainingPane !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(remainingPane.thread),
      });
    }
  };

  return (
    <div data-tiling-workspace="" className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      <NodeView
        node={tree}
        activePaneId={activePaneId}
        onActivatePane={activatePane}
        onClosePane={closePane}
        onOpenAlone={openAlone}
      />
    </div>
  );
}
