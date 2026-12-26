import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";

import {
  type ThreadWorkspace,
  useThreadFilesMutationId,
  useThreadWorkspaceRevision,
  useWorkspaceMutationId,
} from "../../hooks/useWorkspaceRevision";
import { FilePreviewDialogHost } from "../files/FilePreviewDialog";
import { WorkspaceMutationIdContext } from "./ChatMarkdownMedia";
import type { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";
import type { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const LazyRightPanelSurfaceContent = lazy(() =>
  import("./RightPanelSurfaceContent").then((mod) => ({ default: mod.RightPanelSurfaceContent })),
);
const LazyThreadDetailsPanel = lazy(() =>
  import("./ThreadDetailsPanel").then((mod) => ({ default: mod.ThreadDetailsPanel })),
);

// Each finished tool changes the workspace mutation id. These read it themselves, so the change
// renders the reader and not the chat view around it.

export function ThreadWorkspaceMutationIdProvider(props: {
  readonly workspace: ThreadWorkspace;
  readonly children: ReactNode;
}) {
  return (
    <WorkspaceMutationIdContext value={useWorkspaceMutationId(props.workspace.detailRef)}>
      {props.children}
    </WorkspaceMutationIdContext>
  );
}

export function ThreadRightPanelSurfaceContent(
  props: Omit<
    ComponentProps<typeof RightPanelSurfaceContent>,
    "workspaceMutationId" | "workspaceRevision"
  > & { readonly workspace: ThreadWorkspace; readonly filesHead: string | null },
) {
  const { workspace, filesHead, ...rest } = props;
  const workspaceMutationId = useThreadFilesMutationId(workspace.detailRef, filesHead);
  const workspaceRevision = useThreadWorkspaceRevision(workspace);
  return (
    <Suspense fallback={null}>
      <LazyRightPanelSurfaceContent
        {...rest}
        workspaceMutationId={workspaceMutationId}
        workspaceRevision={workspaceRevision}
      />
    </Suspense>
  );
}

export function ThreadDetailsPanelHost(
  props: Omit<ComponentProps<typeof ThreadDetailsPanel>, "workspaceMutationId"> & {
    readonly workspace: ThreadWorkspace;
  },
) {
  const { workspace, ...rest } = props;
  const workspaceMutationId = useThreadWorkspaceRevision(workspace);
  return (
    <Suspense fallback={null}>
      <LazyThreadDetailsPanel {...rest} workspaceMutationId={workspaceMutationId} />
    </Suspense>
  );
}

export function ThreadFilePreviewDialogHost(
  props: Omit<ComponentProps<typeof FilePreviewDialogHost>, "workspaceMutationId"> & {
    readonly workspace: ThreadWorkspace;
    readonly filesHead: string | null;
  },
) {
  const { workspace, filesHead, ...rest } = props;
  return (
    <FilePreviewDialogHost
      {...rest}
      workspaceMutationId={useThreadFilesMutationId(workspace.detailRef, filesHead)}
    />
  );
}
