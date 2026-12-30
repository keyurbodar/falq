import {
  type ProjectSummary,
  type SidebarProps,
  Slots,
  type ThreadSummary,
  Tokens,
} from "@falq/sdk";
import { scopeProjectRef } from "@falq/client-runtime/environment";
import type { EnvironmentThreadShell } from "@falq/client-runtime/state/models";
import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { type ReactNode, use, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { useSidebar, useSidebarVisibility } from "~/components/ui/sidebar";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { observeResize } from "~/lib/observeResize";
import { readNewThreadProjectRef } from "~/lib/newThreadProject";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentConnection } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "~/threadRoutes";

import { setSidebarController } from "./coreCommands";
import {
  connectionSummary,
  projectSummary,
  publicTargetId,
  resolvePublicThreadId,
  threadSummary,
} from "./hostModels";
import { HostOutlet, useHasExtensions, useTokenExtended } from "./hostOutlets";
import { SlotOutlet, StableOutlet, TokenOutlet, useSlotEntries } from "./outlets";
import { useActiveThreadId } from "./paneScope";
import { PortalOutlet } from "./portals";
import { PluginRuntimeContext } from "./runtimeContext";

// Outlets around the app's frame: sidebar, title bar and status bar. What an extension's props need
// of the app is only followed once one draws there.

/** Opens a thread by the id extensions know it by. */
export function useOpenPublicThread(): (threadId: string) => void {
  const router = useRouter();
  return (threadId) => {
    const target = resolvePublicThreadId(threadId);
    if (target?.kind === "server") {
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target.threadRef),
      });
    } else if (target) {
      void router.navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(target.draftId),
      });
    }
  };
}

/** The sidebar's content. Its width, resizing and mobile sheet stay Falq's. */
export function SidebarOutlet({ children }: { readonly children: ReactNode }) {
  const topics = use(PluginRuntimeContext)?.topics;
  const { isMobile, setOpen, setOpenMobile } = useSidebar();
  const open = useSidebarVisibility();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exposes sidebar collapse control to `core:sidebar.setCollapsed`
  useEffect(
    () => setSidebarController((collapsed) => (isMobile ? setOpenMobile : setOpen)(!collapsed)),
    [isMobile, setOpen, setOpenMobile],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes live sidebar/mobile layout state to the topic store
  useEffect(() => {
    topics?.publish("layout", { sidebarCollapsed: !open, isMobile });
  }, [topics, open, isMobile]);
  return (
    <StableOutlet
      token={Tokens.Sidebar}
      render={() => children}
      layers={(draw) => <SidebarModel draw={draw} />}
    />
  );
}

/** Follows what the extension's props are made of, only while one draws the sidebar. */
function SidebarModel({ draw }: { readonly draw: (props: SidebarProps) => ReactNode }) {
  const threads = useVisibleThreadShells().map(threadSummary);
  const projects = useProjects();
  const activeThreadId = publicTargetId(useThreadRouteTarget());
  const { isMobile, setOpen, setOpenMobile } = useSidebar();
  const open = useSidebarVisibility();
  const openThread = useOpenPublicThread();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  return draw({
    threads,
    projects: projects.map(projectSummary),
    activeThreadId,
    collapsed: !open,
    setCollapsed: (collapsed) => (isMobile ? setOpenMobile : setOpen)(!collapsed),
    openThread,
    newThread: (projectId) => {
      const named = projects.filter((project) => project.id === projectId);
      const project =
        named.find(({ environmentId }) => environmentId === primaryEnvironmentId) ?? named[0];
      const projectRef = project
        ? scopeProjectRef(project.environmentId, project.id)
        : projectId === undefined
          ? defaultProjectRef
          : null;
      if (projectRef) void handleNewThread(readNewThreadProjectRef(projectRef));
    },
  });
}

type SidebarSlot =
  | typeof Slots.SidebarHeader
  | typeof Slots.SidebarSections
  | typeof Slots.SidebarFooter;

export function SidebarSlotOutlet({ slot }: { readonly slot: SidebarSlot }) {
  return useSlotEntries(slot).length === 0 ? null : <FilledSidebarSlot slot={slot} />;
}

function FilledSidebarSlot({ slot }: { readonly slot: SidebarSlot }) {
  const activeThreadId = publicTargetId(useThreadRouteTarget());
  const openThread = useOpenPublicThread();
  return <SlotOutlet slot={slot} props={{ activeThreadId, openThread }} />;
}

export function SidebarRowOutlet({
  thread,
  active,
  grouped,
  open,
  children,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly active: boolean;
  readonly grouped: boolean;
  readonly open: () => void;
  /** Its title is all an extension can change of Falq's own row. */
  readonly children: (thread: EnvironmentThreadShell) => ReactNode;
}) {
  return (
    <HostOutlet
      token={Tokens.SidebarRow}
      model={() => ({ thread: threadSummary(thread), active, depth: grouped ? 1 : 0, open })}
    >
      {(passed) =>
        children(
          passed === null || passed.thread.title === thread.title
            ? thread
            : { ...thread, title: passed.thread.title },
        )
      }
    </HostOutlet>
  );
}

/** Where `<TitleBarItem>` goes. It is not in the page until an extension runs. */
export function TitleBarItems({ side }: { readonly side: "left" | "right" }) {
  return useHasExtensions() ? <PortalOutlet name={`titleBar.${side}`} /> : null;
}

/** Pi Roam semantic token outlet for `Tokens.HeaderAction` (`shell.headerAction`). */
export function HeaderActionOutlet({
  thread,
  id,
  label,
  onPress,
  children,
}: {
  readonly thread: EnvironmentThreadShell | null;
  readonly id?: string;
  readonly label?: string;
  readonly onPress?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <HostOutlet
      token={Tokens.HeaderAction}
      model={() => ({
        thread: thread ? threadSummary(thread) : null,
        ...(id === undefined ? {} : { id }),
        ...(label === undefined ? {} : { label }),
        ...(onPress === undefined ? {} : { onPress }),
      })}
    >
      {() => children}
    </HostOutlet>
  );
}

/** Pi Roam chrome outlet for `Tokens.RailView` (`shell.railView`). Zero-cost when no plugin extends it. */
export function RailViewOutlet({ children }: { readonly children: ReactNode }) {
  return useTokenExtended(Tokens.RailView) ? (
    <FilledRailViewOutlet>{children}</FilledRailViewOutlet>
  ) : (
    children
  );
}

function FilledRailViewOutlet({ children }: { readonly children: ReactNode }) {
  const threads = useVisibleThreadShells().map(threadSummary);
  const projects = useProjects().map(projectSummary);
  const activeThreadId = publicTargetId(useThreadRouteTarget());
  const open = useSidebarVisibility();
  const openThread = useOpenPublicThread();
  return (
    <HostOutlet
      token={Tokens.RailView}
      model={() => ({ threads, projects, activeThreadId, collapsed: !open, openThread })}
    >
      {() => children}
    </HostOutlet>
  );
}

/** Pi Roam chrome outlet for `Tokens.RailFoot` (`shell.railFoot`). Zero-cost when no plugin extends it. */
export function RailFootOutlet({
  accountLabel = null,
  version = null,
  children,
}: {
  readonly accountLabel?: string | null;
  readonly version?: string | null;
  readonly children: ReactNode;
}) {
  return useTokenExtended(Tokens.RailFoot) ? (
    <FilledRailFootOutlet accountLabel={accountLabel} version={version}>
      {children}
    </FilledRailFootOutlet>
  ) : (
    children
  );
}

function FilledRailFootOutlet({
  accountLabel,
  version,
  children,
}: {
  readonly accountLabel: string | null;
  readonly version: string | null;
  readonly children: ReactNode;
}) {
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const phase = useEnvironmentConnection(primaryEnvironmentId).connection?.phase ?? null;
  return (
    <HostOutlet
      token={Tokens.RailFoot}
      model={() => ({
        connectionState: (() => {
          const state = connectionSummary(phase);
          return state === "online" ? "connected" : state === "offline" ? "disconnected" : state;
        })(),
        accountLabel,
        version,
      })}
    >
      {() => children}
    </HostOutlet>
  );
}

/** Pi Roam chrome outlet for `Tokens.TitleBarView` (`shell.titleBarView`). */
export function TitleBarViewOutlet({
  title,
  thread,
  project,
  connectionState,
  children,
}: {
  readonly title: string;
  readonly thread: ThreadSummary | null;
  readonly project: ProjectSummary | null;
  readonly connectionState?: "connected" | "connecting" | "disconnected";
  readonly children: ReactNode;
}) {
  return (
    <HostOutlet
      token={Tokens.TitleBarView}
      model={() => ({
        title,
        thread,
        project,
        ...(connectionState === undefined ? {} : { connectionState }),
      })}
    >
      {() => children}
    </HostOutlet>
  );
}

/** Pi Roam chrome outlet for `Tokens.PaneTab` (`shell.paneTab`). */
export function PaneTabOutlet({
  id,
  label,
  active,
  dirty,
  onSelect,
  onClose,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly dirty?: boolean;
  readonly onSelect: () => void;
  readonly onClose?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <HostOutlet
      token={Tokens.PaneTab}
      model={() => ({
        id,
        label,
        active,
        ...(dirty === undefined ? {} : { dirty }),
        onSelect,
        ...(onClose === undefined ? {} : { onClose }),
      })}
    >
      {() => children}
    </HostOutlet>
  );
}

/** Pi Roam chrome outlet for `Tokens.SessionStripView` (`shell.sessionStripView`). Renders nothing when unused. */
export function SessionStripViewOutlet() {
  return useTokenExtended(Tokens.SessionStripView) ? <FilledSessionStripViewOutlet /> : null;
}

function FilledSessionStripViewOutlet() {
  const threads = useVisibleThreadShells().map(threadSummary);
  const activeThreadId = publicTargetId(useThreadRouteTarget());
  const openThread = useOpenPublicThread();
  return (
    <HostOutlet
      token={Tokens.SessionStripView}
      model={() => ({ threads, activeThreadId, openThread })}
    >
      {() => null}
    </HostOutlet>
  );
}

const neverChanges = () => () => {};

/** Falq's title, which stays mounted until an extension puts one of its own there. */
export function TitleBarTitleOutlet({ children }: { readonly children: ReactNode }) {
  const portals = use(PluginRuntimeContext)?.portals;
  const replaced = useSyncExternalStore(
    portals?.subscribe ?? neverChanges,
    () => (portals?.getTopTitle() ?? null) !== null,
  );
  const hasExtensions = useHasExtensions();
  return (
    <>
      {replaced ? null : children}
      {hasExtensions ? <PortalOutlet name="titleBar.title" /> : null}
    </>
  );
}

/**
 * The bar along the bottom of the window. Falq has nothing of its own to put there, so it takes no
 * room until an extension fills it, and the app above it then ends where it starts.
 */
export function StatusBarOutlet() {
  return useHasExtensions() ? <StatusBar /> : null;
}

const STATUS_BAR_SIDES = [
  { name: "statusBar.left", slot: Slots.StatusBarLeft, className: "justify-start" },
  { name: "statusBar.center", slot: Slots.StatusBarCenter, className: "justify-center" },
  { name: "statusBar.right", slot: Slots.StatusBarRight, className: "justify-end" },
] as const;

function StatusBar() {
  const barRef = useRef<HTMLDivElement>(null);
  const threadId = useActiveThreadId();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const phase = useEnvironmentConnection(primaryEnvironmentId).connection?.phase ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app's full-height areas, sized in CSS, how much room the bar takes
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const root = bar.ownerDocument.documentElement;
    const clear = () => {
      root.removeAttribute("data-status-bar");
      root.style.removeProperty("--status-bar-height");
    };
    const measure = () => {
      if (bar.offsetHeight === 0) {
        clear();
        return;
      }
      root.setAttribute("data-status-bar", "");
      root.style.setProperty("--status-bar-height", `${bar.offsetHeight}px`);
    };
    measure();
    const stopObserving = observeResize(bar, measure);
    return () => {
      stopObserving();
      clear();
    };
  }, []);
  return (
    <div
      ref={barRef}
      data-app-status-bar=""
      className="fixed inset-x-0 bottom-0 z-20 bg-background text-xs text-muted-foreground"
    >
      <TokenOutlet
        token={Tokens.StatusBar}
        props={{ threadId, connection: connectionSummary(phase) }}
        builtIn={DefaultStatusBar}
      />
    </div>
  );
}

function DefaultStatusBar({ threadId }: { readonly threadId: string | null }) {
  return (
    <div className="hidden min-h-6 items-center gap-3 border-t px-3 has-[[data-status-bar-side]>:not([data-falq-outlet]),[data-falq-outlet]>*]:flex">
      {STATUS_BAR_SIDES.map(({ name, slot, className }) => (
        <div
          key={name}
          data-status-bar-side={name}
          className={`flex min-w-0 flex-1 items-center gap-3 ${className}`}
        >
          <SlotOutlet slot={slot} props={{ threadId }} />
          <PortalOutlet name={name} />
        </div>
      ))}
    </div>
  );
}
