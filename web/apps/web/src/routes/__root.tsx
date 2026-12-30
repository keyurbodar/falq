import { useBroadcastMode } from "~/hooks/useBroadcastMode";
import { reportClientError } from "~/lib/clientErrorReporting";
import type { ServerLifecycleWelcomePayload } from "@falq/contracts/server";
import { scopedProjectKey, scopeProjectRef } from "@falq/client-runtime/environment";
import {
  Outlet,
  Link,
  createRootRoute,
  type ErrorComponentProps,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { errorDisplayMessage } from "@falq/client-runtime/errors";
import { type M, msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { APP_DISPLAY_NAME, APP_VERSION } from "../branding";
import { useCommandPaletteMount, useCommandPaletteStore } from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { ThreadContextDragGhost } from "../components/chat/ThreadContextDragGhost";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CustomSnoozeDialogHost } from "../components/LazyRootDialogs";
import { AddProjectToMachineDialogHost } from "../components/AddProjectToMachineDialog";
import { ThreadHandoffDialogHost } from "../components/chat/ThreadHandoffDialog";
import { ThreadGroupDialogHost } from "../components/ThreadGroupDialog";
import { ThreadPopoutHost } from "../components/ThreadPopoutHost";
import { ThreadWorkspaceDialogHost } from "../components/chat/ThreadWorkspaceDialog";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { WorktreeLayoutApprovalDialogHost } from "../components/WorktreeLayoutApprovalDialogHost";
import { DevReplayHost } from "../components/DevReplayHost";
import { ReopenClosedViewShortcut } from "../components/ReopenClosedViewShortcut";
import { ProjectCloneToastCoordinator } from "../components/ProjectCloneToastCoordinator";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { SharedTooltipProvider } from "../components/ui/shared-tooltip";
import { AnchoredToastProvider, ToastProvider } from "../components/ui/toast";
import { useClientSettings } from "../hooks/useSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "@falq/client-runtime/state/project-grouping";
import { useUiStateStore } from "../uiStateStore";
import { browserTraceUploadAtom } from "../state/browserTraceUpload";
import { resolveInitialServerAuthGateState } from "../environments/primary";
import { onPrimaryAuthRejected } from "../environments/primary/auth";
import { useHostedPromptLinkLanding } from "../components/promptLinks/HostedPromptLinkLanding";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { useAtomValue } from "@effect/atom-react";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerConfigAtom, primaryServerWelcomeAtom } from "../state/server";
import { readProject } from "../state/entities";

import { isChunkLoadError } from "../lib/chunkReloadGuard";
import { appPluginRuntime } from "../plugins/appRuntime";
import {
  ExtensionSync,
  HostTopics,
  PluginPage,
  ShellAppOutlet,
  usePluginChrome,
} from "../plugins/hostShell";
import { SealedSecurityDialogHost } from "../plugins/sealedHosts";
import { SealedThreadPrompts } from "../plugins/sealedPrompts";

const LazyCommandPalette = lazy(() =>
  import("../components/CommandPalette").then((module) => ({ default: module.CommandPalette })),
);

let clientTracingWatcherInstalled = false;

// Only pull in the ~99 KB OpenTelemetry / OTLP exporter chunk when the server actually enables tracing.
function ensureClientTracingWhenEnabled(): void {
  if (clientTracingWatcherInstalled) return;
  clientTracingWatcherInstalled = true;
  const trigger = (policy: unknown) => {
    if (policy === null) return false;
    void import("../observability/clientTracing").then(({ configureClientTracing }) =>
      configureClientTracing(),
    );
    return true;
  };
  if (trigger(appAtomRegistry.get(browserTraceUploadAtom))) return;
  const unsubscribe = appAtomRegistry.subscribe(browserTraceUploadAtom, (policy) => {
    if (trigger(policy)) unsubscribe();
  });
}

function LazyCommandPaletteShell({ children }: { readonly children: ReactNode }) {
  useCommandPaletteMount();
  const open = useCommandPaletteStore((state) => state.open);
  const [everOpened, setEverOpened] = useState(open);
  if (open && !everOpened) {
    setEverOpened(true);
  }
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <div className="contents" inert={open}>
        {children}
      </div>
      {everOpened ? (
        <Suspense fallback={null}>
          <LazyCommandPalette>{null}</LazyCommandPalette>
        </Suspense>
      ) : null}
    </ComposerHandleContext>
  );
}

export const Route = createRootRoute({
  beforeLoad: async () => {
    if (isLocalEnvironmentDisabled() || isHostedStaticApp(new URL(window.location.href))) {
      return {
        authGateState: {
          status: "hosted-static",
        } as const,
      };
    }

    const authGateState = await resolveInitialServerAuthGateState();
    if (authGateState.status === "authenticated") {
      // Idempotent, so every navigation can ask for it.
      ensureClientTracingWhenEnabled();
    }
    return {
      authGateState,
    };
  },
  component: RootRouteView,
  errorComponent: RootRouteErrorView,
  onCatch: (error) => reportClientError("router.error", error),
  notFoundComponent: RootRouteNotFoundView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteNotFoundView() {
  return (
    <main className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <h1 className="text-lg font-medium text-foreground">
          <T>Page not found</T>
        </h1>
        <p className="text-sm text-muted-foreground">
          <T>
            This link doesn't point to a page in <Var>{APP_DISPLAY_NAME}</Var>. Go home to choose a
            project or start a thread.
          </T>
        </p>
        <Button render={<Link to="/" replace />}>
          <T>Go home</T>
        </Button>
      </div>
    </main>
  );
}

function RootRouteView() {
  useBroadcastMode(window);
  // Above every branch: app services raise toasts for the whole page, so the surface they write to
  // must not unmount when the root switches branches.
  return (
    <ToastProvider>
      <AnchoredToastProvider>
        {/* One tooltip for every trigger in the app: mounting a tooltip per trigger made opening a
            thread, panel or message pay for tooltips nobody hovers. */}
        <SharedTooltipProvider>
          <RootRouteBranch />
        </SharedTooltipProvider>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

function RootRouteBranch() {
  const { authGateState } = Route.useRouteContext();
  const router = useRouter();
  useEffect(
    () =>
      onPrimaryAuthRejected(() => {
        void router.invalidate();
      }),
    [router],
  );
  const primaryEnvironmentAuthenticated = authGateState.status === "authenticated";
  const hostedPromptLinkLanding = useHostedPromptLinkLanding(
    authGateState.status === "hosted-static",
  );

  if (hostedPromptLinkLanding !== null) {
    return hostedPromptLinkLanding;
  }

  if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
    return <Outlet />;
  }

  return (
    <>
      <ReopenClosedViewShortcut />
      {/* Each of these draws in the window the user works in when it opens: see DialogWindow. */}
      <ConfirmDialogHost />
      <WorktreeLayoutApprovalDialogHost />
      {/* While extensions run, these ask what the chat and the dialogs above otherwise would. */}
      <SealedSecurityDialogHost />
      <SealedThreadPrompts />
      <CustomSnoozeDialogHost />
      <ThreadGroupDialogHost />
      <ThreadHandoffDialogHost />
      <ThreadWorkspaceDialogHost />
      <ProjectCloneToastCoordinator />
      <AddProjectToMachineDialogHost />
      {import.meta.env.DEV && primaryEnvironmentAuthenticated ? <DevReplayHost /> : null}
      {primaryEnvironmentAuthenticated ? <EventRouter /> : null}
      {primaryEnvironmentAuthenticated ? <ExtensionSync runtime={appPluginRuntime()} /> : null}
      <HostTopics />
      <ShellAppOutlet>
        <LazyCommandPaletteShell>
          <AppPage />
          {/* Beside the layout, so a pop-out does not read the main window's sidebar state. */}
          <ThreadPopoutHost />
        </LazyCommandPaletteShell>
      </ShellAppOutlet>
    </>
  );
}

/** The current page inside the sidebar layout. An extension's `full` page takes the window. */
function AppPage() {
  const chrome = usePluginChrome();
  // The router reads /p/name as a thread's address, so extensions' paths never reach its outlet.
  if (chrome === "full") return <PluginPage chrome="full" notFound={<RootRouteNotFoundView />} />;
  return (
    <AppSidebarLayout>
      {chrome === "none" ? (
        <Outlet />
      ) : (
        <PluginPage chrome="app" notFound={<RootRouteNotFoundView />} />
      )}
    </AppSidebarLayout>
  );
}

function RootRouteErrorView({ error }: ErrorComponentProps) {
  useBroadcastMode(window);
  const router = useRouter();
  const gt = useGT();
  const message = errorMessage(error, useMessages()) ?? gt`An unexpected router error occurred.`;
  // Router pathname rather than window.location: desktop uses hash history, where the window path is always "/".
  const pathname = useLocation({ select: (location) => location.pathname });
  const report = errorReport(error, pathname);
  const restoreBundledFrontend = window.desktopBridge?.isCustomFrontend?.()
    ? window.desktopBridge.restoreBundledFrontend
    : undefined;

  return (
    <StandalonePage>
      <StandalonePageHeader title={gt`Something went wrong.`} description={message} />

      <div className="mt-5 flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() =>
            isChunkLoadError(error) ? window.location.reload() : void router.invalidate()
          }
        >
          <T>Try again</T>
        </Button>
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          <T>Reload app</T>
        </Button>
        {restoreBundledFrontend ? (
          <Button size="sm" variant="outline" onClick={() => void restoreBundledFrontend()}>
            <T>Use bundled frontend</T>
          </Button>
        ) : null}
        <CopyErrorButton report={report} />
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
        <p className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
          <T>Error report</T>
        </p>
        <pre className="max-h-64 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs whitespace-pre-wrap text-foreground/85">
          {report}
        </pre>
      </div>
    </StandalonePage>
  );
}

function CopyErrorButton({ report }: { report: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "error-report",
      unavailableMessage: msg("Clipboard API is unavailable while copying error-report."),
      failureMessage: msg("Failed to copy error-report to the clipboard."),
    },
  });
  const gt = useGT();

  return (
    <Button size="sm" variant="outline" onClick={() => copyToClipboard(report)}>
      {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      {isCopied ? gt`Copied` : gt`Copy error`}
    </Button>
  );
}

function errorMessage(error: unknown, m: M): string | null {
  const detail = errorDisplayMessage(error, m);
  if (detail !== null) return detail;

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return null;
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- error report pasted into bug reports
    return "No additional error details are available.";
  }
}

const MAX_ERROR_CAUSE_DEPTH = 5;

// Use only pathname to keep query tokens off the clipboard.
function errorReport(error: unknown, pathname: string): string {
  const lines = [
    `${APP_DISPLAY_NAME} ${APP_VERSION}`,
    `Path: ${pathname}`,
    `Time: ${new Date().toISOString()}`,
    "",
    errorDetails(error),
  ];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    lines.push("", "Caused by:", errorDetails(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join("\n");
}

function EventRouter() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const serverWelcome = useAtomValue(primaryServerWelcomeAtom);
  const readPathname = useEffectEvent(() => pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    void (async () => {
      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      const serverConfig = appAtomRegistry.get(primaryServerConfigAtom);
      const bootstrapProject = readProject(
        scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
      );
      const bootstrapProjectKey =
        (bootstrapProject
          ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
          : null) ??
        (serverConfig?.cwd
          ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
          : null) ??
        scopedProjectKey(
          scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
        );
      useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);

      if (readPathname() !== "/") {
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: payload.environment.environmentId,
          threadId: payload.bootstrapThreadId,
        },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands the bootstrap project in the UI store and navigates the router on a server welcome
  useEffect(() => {
    handleWelcome(serverWelcome);
  }, [serverWelcome]);

  return null;
}
