import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon } from "lucide-react";
import { T } from "gt-react";
import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import {
  threadContextDropTargetProps,
  useThreadContextDragGhost,
  useThreadContextDrop,
} from "../../components/chat/threadContextDrag";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "~/lib/utils";
import { createTilingId, useTilingWindowManagerStore } from "./store";
import {
  createTilePane,
  findPaneByThread,
  replacePaneThread,
  resolveDropEdge,
  splitPane,
  threadRefEquals,
  type TileDropEdge,
} from "./tree";

const DROP_EDGE_THRESHOLD = 0.24;

const EDGE_CLASS: Record<TileDropEdge, string> = {
  left: "inset-y-0 left-0 w-[24%] border-r-2",
  right: "inset-y-0 right-0 w-[24%] border-l-2",
  top: "inset-x-0 top-0 h-[24%] border-b-2",
  bottom: "inset-x-0 bottom-0 h-[24%] border-t-2",
};

function EdgeLabel({ edge }: { readonly edge: TileDropEdge }) {
  const icon =
    edge === "left" ? (
      <ArrowLeftIcon className="size-3.5" />
    ) : edge === "right" ? (
      <ArrowRightIcon className="size-3.5" />
    ) : edge === "top" ? (
      <ArrowUpIcon className="size-3.5" />
    ) : (
      <ArrowDownIcon className="size-3.5" />
    );
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-background/90 px-2 py-1 text-xs font-medium text-primary shadow-sm">
      {icon}
      {edge === "left" ? (
        <T>Tile left</T>
      ) : edge === "right" ? (
        <T>Tile right</T>
      ) : edge === "top" ? (
        <T>Tile top</T>
      ) : (
        <T>Tile bottom</T>
      )}
    </span>
  );
}

function DropVisuals({ edge }: { readonly edge: TileDropEdge | null }) {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 z-30 overflow-hidden">
      <div className="absolute inset-0 rounded-[inherit] border-2 border-dashed border-primary/20" />
      {(["left", "right", "top", "bottom"] as const).map((candidate) => (
        <div
          key={candidate}
          className={cn(
            "absolute bg-primary/5",
            candidate === "left" &&
              "inset-y-0 left-0 w-[12%] bg-linear-to-r from-primary/10 to-transparent",
            candidate === "right" &&
              "inset-y-0 right-0 w-[12%] bg-linear-to-l from-primary/10 to-transparent",
            candidate === "top" &&
              "inset-x-0 top-0 h-[12%] bg-linear-to-b from-primary/10 to-transparent",
            candidate === "bottom" &&
              "inset-x-0 bottom-0 h-[12%] bg-linear-to-t from-primary/10 to-transparent",
          )}
        />
      ))}
      {edge === null ? (
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="rounded-md border border-primary/30 bg-background/90 px-2 py-1 text-xs font-medium text-primary shadow-sm">
            <T>Open here</T>
          </span>
        </div>
      ) : (
        <div
          className={cn(
            "absolute flex items-center justify-center border-primary/70 bg-primary/15",
            EDGE_CLASS[edge],
          )}
        >
          <EdgeLabel edge={edge} />
        </div>
      )}
    </div>
  );
}

export interface TilingDropTargetProps {
  readonly paneId: string;
  readonly environmentId: EnvironmentId;
  /** Only set for the route thread while the workspace is still a single view. */
  readonly primaryThread?: ScopedThreadRef | undefined;
  readonly active?: boolean;
  /** Makes this pane the active routed pane when the user interacts with it. */
  readonly onActivate?: (() => void) | undefined;
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * A pane-sized drop target for sidebar thread drags. Dropping near an edge splits the pane and
 * tiles the dragged thread there; dropping in the remaining pane area opens the thread in that
 * pane. Center drops over existing targets (like the composer) never reach this wrapper because
 * those inner targets are the closest drop targets in the hit-test chain.
 */
export function TilingDropTarget(props: TilingDropTargetProps) {
  const {
    paneId,
    environmentId,
    primaryThread,
    active = false,
    onActivate,
    className,
    children,
  } = props;
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pointerRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const ghost = useThreadContextDragGhost();
  const ghostRef = useRef(ghost);
  ghostRef.current = ghost;
  const isDragActive = ghost !== null;
  const [hoverEdge, setHoverEdge] = useState<TileDropEdge | null>(null);
  const [dragOver, setDragOver] = useState(false);

  useThreadContextDrop(rootRef, environmentId, paneId, (refs, isActive) => {
    if (!isActive()) return;
    const thread = refs[0];
    const root = rootRef.current;
    const point =
      pointerRef.current ??
      (ghostRef.current === null ? null : { x: ghostRef.current.x, y: ghostRef.current.y });
    if (thread === undefined || root === null || point === null) return;
    const edge = resolveDropEdge(root.getBoundingClientRect(), point, DROP_EDGE_THRESHOLD);

    const store = useTilingWindowManagerStore.getState();
    const currentLayout = store.layout;
    if (currentLayout === null) {
      // The workspace is one view: an edge drop starts a two-pane layout, while a center drop
      // just opens the thread as a usual sidebar click does.
      if (edge !== null) {
        if (primaryThread === undefined || threadRefEquals(primaryThread, thread)) return;
        const first = createTilePane(createTilingId("pane"), primaryThread);
        const added = createTilePane(createTilingId("pane"), thread);
        const tree = splitPane(first, first.id, edge, added, createTilingId("split"));
        store.setLayout(tree, added.id);
      }
    } else {
      const existing = findPaneByThread(currentLayout, thread);
      if (existing !== null) {
        store.setLayout(currentLayout, existing.id);
      } else if (edge === null) {
        // A center drop replaces this pane's thread; the composer keeps its own drop target.
        const tree = replacePaneThread(currentLayout, paneId, thread);
        if (tree === currentLayout) return;
        store.setLayout(tree, paneId);
      } else {
        const added = createTilePane(createTilingId("pane"), thread);
        const tree = splitPane(currentLayout, paneId, edge, added, createTilingId("split"));
        if (tree === currentLayout) return;
        store.setLayout(tree, added.id);
      }
    }
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the pointer and highlights the pane edge underneath a sidebar thread drag
  useEffect(() => {
    if (!isDragActive) {
      pointerRef.current = null;
      setHoverEdge(null);
      setDragOver(false);
      return;
    }
    const initial = ghostRef.current;
    if (initial !== null) pointerRef.current = { x: initial.x, y: initial.y };
    const onPointerMove = (event: PointerEvent) => {
      const point = { x: event.clientX, y: event.clientY };
      pointerRef.current = point;
      const root = rootRef.current;
      if (root === null) {
        setDragOver(false);
        setHoverEdge(null);
        return;
      }
      const target = document
        .elementFromPoint(point.x, point.y)
        ?.closest<HTMLElement>("[data-thread-context-drop]");
      setDragOver(target === root);
      if (target !== root) {
        setHoverEdge(null);
        return;
      }
      const edge = resolveDropEdge(root.getBoundingClientRect(), point, DROP_EDGE_THRESHOLD);
      setHoverEdge((current) => (current === edge ? current : edge));
    };
    window.addEventListener("pointermove", onPointerMove, true);
    return () => window.removeEventListener("pointermove", onPointerMove, true);
  }, [isDragActive]);

  const activateOnPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (active || onActivate === undefined || event.button !== 0) return;
    if (
      event.target instanceof Element &&
      event.target.closest("[data-tiling-no-activate]") !== null
    ) {
      return;
    }
    onActivate();
  };

  return (
    <div
      ref={rootRef}
      {...threadContextDropTargetProps()}
      data-tiling-pane-id={paneId}
      data-tiling-pane-drop={paneId}
      data-tiling-pane-active={active ? "true" : "false"}
      onPointerDownCapture={activateOnPointerDown}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background",
        active ? "ring-1 ring-inset ring-primary/40" : undefined,
        className,
      )}
    >
      {children}
      {isDragActive && dragOver ? <DropVisuals edge={hoverEdge} /> : null}
    </div>
  );
}
