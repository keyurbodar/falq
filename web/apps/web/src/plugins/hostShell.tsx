import { type ShellAppProps, Tokens } from "@falq/sdk";
import { useAtomValue } from "@t3tools/client-runtime/reactive/react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { type ReactNode, use, useEffect, useSyncExternalStore } from "react";

import { type HotSnapshotOwner, saveHotSnapshotExtensions } from "~/connection/falqHotSnapshot";
import { SidebarInset } from "~/components/ui/sidebar";
import {
  getRenderedAppearance,
  getThemeSnapshot,
  subscribeRenderedAppearance,
} from "~/hooks/useTheme";
import { readPrimaryBearerToken } from "~/environments/primary/accessKey";
import {
  readPrimaryEnvironmentTarget,
  resolvePrimaryEnvironmentHttpUrl,
} from "~/environments/primary/target";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { readPrimaryBootstrapExtensions, readPrimaryFalqEnvironmentId } from "~/state/falqMachines";
import { useEnvironmentConnection } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { setExtensionsSettled, useExtensionsSettled } from "./appRuntime";
import { setCoreRouter } from "./coreCommands";
import { startExtensionSync } from "./extensionSync";
import { connectionSummary, projectSummary, threadSummary } from "./hostModels";
import { useHasExtensions } from "./hostOutlets";
import { PluginRouteOutlet, TokenOutlet } from "./outlets";
import { useActiveThreadId } from "./paneScope";
import type { PluginRuntime } from "./runtime";
import { PluginRuntimeContext } from "./runtimeContext";

function readPrimaryHotSnapshotOwner(): HotSnapshotOwner | null {
  const environmentId = readPrimaryFalqEnvironmentId();
  const httpBaseUrl = readPrimaryEnvironmentTarget()?.target.httpBaseUrl;
  return environmentId && httpBaseUrl ? { environmentId, httpBaseUrl } : null;
}

let primarySyncRuntime: PluginRuntime | null = null;
let primarySyncFirstSettled: Promise<void> | null = null;
let resolvePrimarySyncFirstSettled: (() => void) | null = null;

/**
 * Starts primary extension sync once (typically at app boot before first paint) so preloaded
 * extensions like `notes` and `tiling` are already active on Frame 1 with zero row-remount wipe.
 */
export function ensurePrimaryExtensionSync(runtime: PluginRuntime): void {
  if (primarySyncRuntime === runtime) return;
  primarySyncRuntime = runtime;
  primarySyncFirstSettled = new Promise<void>((resolve) => {
    resolvePrimarySyncFirstSettled = resolve;
  });
  startExtensionSync({
    runtime,
    url: (path) => resolvePrimaryEnvironmentHttpUrl(path),
    readToken: readPrimaryBearerToken,
    readBootstrapListing: readPrimaryBootstrapExtensions,
    onListing: (listing) => saveHotSnapshotExtensions(readPrimaryHotSnapshotOwner, listing),
    onSettled: () => {
      setExtensionsSettled(true);
      resolvePrimarySyncFirstSettled?.();
      resolvePrimarySyncFirstSettled = null;
    },
  });
}

/** Resolves as soon as initial preloaded extensions activate, or after `timeoutMs` (never blocks boot). */
export function whenInitialExtensionSyncSettled(timeoutMs = 120): Promise<void> {
  if (primarySyncFirstSettled === null) return Promise.resolve();
  return Promise.race([
    primarySyncFirstSettled,
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/** Loads the server's extensions into `runtime` for as long as it is mounted. */
export function ExtensionSync({ runtime }: { readonly runtime: PluginRuntime }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the server's extension list, which lives outside React
  useEffect(() => {
    if (primarySyncRuntime === runtime) return undefined;
    return startExtensionSync({
      runtime,
      url: (path) => resolvePrimaryEnvironmentHttpUrl(path),
      readToken: readPrimaryBearerToken,
      readBootstrapListing: readPrimaryBootstrapExtensions,
      onListing: (listing) => saveHotSnapshotExtensions(readPrimaryHotSnapshotOwner, listing),
      onSettled: () => setExtensionsSettled(true),
    });
  }, [runtime]);
  return null;
}

/** Keeps `sdk.use(...)` current. It follows nothing until an extension runs. */
export function HostTopics() {
  return useHasExtensions() ? <PublishTopics /> : null;
}

function PublishTopics() {
  const topics = use(PluginRuntimeContext)?.topics;
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const activeThreadId = useActiveThreadId();
  const path = useLocation({ select: readPathname });
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const phase = useEnvironmentConnection(primaryEnvironmentId).connection?.phase ?? null;
  const appearance = useSyncExternalStore(subscribeRenderedAppearance, getRenderedAppearance);
  const themeId = useSyncExternalStore(subscribeRenderedAppearance, () => getThemeSnapshot().theme);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the app's state to the topic store extensions read
  useEffect(() => {
    topics?.publish("threads", threads.map(threadSummary));
  }, [topics, threads, primaryEnvironmentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the app's state to the topic store extensions read
  useEffect(() => {
    topics?.publish("projects", projects.map(projectSummary));
  }, [topics, projects]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the app's state to the topic store extensions read
  useEffect(() => {
    topics?.publish("activeThreadId", activeThreadId);
    topics?.publish("connection", connectionSummary(phase));
  }, [topics, activeThreadId, phase]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the app's state to the topic store extensions read
  useEffect(() => {
    topics?.publish("theme", { id: themeId, appearance });
  }, [topics, themeId, appearance]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the app's route to the topic store extensions read
  useEffect(() => {
    topics?.publish("route", { path });
  }, [topics, path]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- seeds layout topic when no sidebar is mounted yet
  useEffect(() => {
    if (topics && topics.get("layout") === undefined) {
      topics.publish("layout", { sidebarCollapsed: false, isMobile: false });
    }
  }, [topics]);
  return null;
}

const readPathname = (location: { readonly pathname: string }) => location.pathname;

/** Paths only extensions answer. */
export const isPluginPath = (path: string): boolean => /^\/(?:p|app)\/./.test(path);

function DefaultShellApp({ children }: ShellAppProps) {
  return children;
}

/** The app below its security prompts, which stay outside: no extension can draw over those. */
export function ShellAppOutlet({ children }: { readonly children?: ReactNode }) {
  const router = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives `core:navigate` the mounted app's router
  useEffect(() => setCoreRouter(router), [router]);
  const path = useLocation({ select: readPathname });
  return (
    <TokenOutlet
      token={Tokens.ShellApp}
      props={{ path, navigate: (to) => void router.navigate({ to }), children }}
      builtIn={DefaultShellApp}
    />
  );
}

export type PluginChrome = "none" | "app" | "full";

/** Whether the current path is an extension's, and how much of Falq stays around it. */
export function usePluginChrome(): PluginChrome {
  const path = useLocation({ select: readPathname });
  const registry = use(PluginRuntimeContext)?.registry;
  const chrome = useSyncExternalStore(
    registry?.subscribe ?? (() => () => {}),
    () => (isPluginPath(path) ? registry?.matchRoute(path)?.route.chrome : undefined) ?? null,
  );
  if (!registry || !isPluginPath(path)) return "none";
  return chrome ?? "app";
}

/** An extension's page at the current path, or `notFound` once no extension can still bring it. */
export function PluginPage({
  chrome,
  notFound,
}: {
  readonly chrome: "app" | "full";
  readonly notFound: ReactNode;
}) {
  const path = useLocation({ select: readPathname });
  const settled = useExtensionsSettled();
  const page = <PluginRouteOutlet path={path} notFound={settled ? notFound : null} />;
  return chrome === "full" ? (
    <div className="h-dvh w-full min-w-0 overflow-auto bg-background" data-plugin-page="full">
      {page}
    </div>
  ) : (
    <SidebarInset
      className="h-svh min-h-0 overflow-auto overscroll-y-none md:h-dvh"
      data-plugin-page="app"
    >
      {page}
    </SidebarInset>
  );
}
