import { thrownErrorMessage } from "@falq/client-runtime/errors";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@falq/shared/proposedPlanText";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useState, useId, type ComponentProps } from "react";
import { AssistantCitationSource } from "./AssistantCitationSource";
import { findRevealRef } from "./markdownFindContext";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@falq/client-runtime/state/runtime";
import { AuthFilesystemWriteScope } from "@falq/contracts/auth";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import type { ScopedThreadRef } from "@falq/contracts/environment";
import {
  buildCollapsedProposedPlanPreviewMarkdown,
  buildProposedPlanMarkdownFilename,
  downloadPlanAsTextFile,
  normalizePlanMarkdownForExport,
} from "../../proposedPlan";
import ChatMarkdown from "../ChatMarkdown";
import { CheckIcon, EllipsisIcon, PencilIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Badge } from "../ui/badge";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { projectEnvironment } from "~/state/projects";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useAtomCommand } from "~/state/use-atom-command";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

export interface ProposedPlanCardProps {
  planMarkdown: string;
  environmentId: EnvironmentId;
  threadRef?: ScopedThreadRef | undefined;
  cwd: string | undefined;
  workspaceRoot: string | undefined;
  findActive?: boolean;
  citationSource?: Omit<ComponentProps<typeof AssistantCitationSource>, "children">;
  onApprove?: (planMarkdown: string) => void | Promise<void>;
  onReject?: (feedback: string, planMarkdown: string) => void | Promise<void>;
  onEdit?: (revisedMarkdown: string) => void | Promise<void>;
}

export const ProposedPlanCard = memo(function ProposedPlanCard({
  planMarkdown,
  environmentId,
  threadRef,
  cwd,
  workspaceRoot,
  findActive = false,
  citationSource,
  onApprove,
  onReject,
  onEdit,
}: ProposedPlanCardProps) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [draftPlanMarkdown, setDraftPlanMarkdown] = useState(planMarkdown);
  const [lastSourcePlan, setLastSourcePlan] = useState(planMarkdown);
  if (planMarkdown !== lastSourcePlan) {
    setLastSourcePlan(planMarkdown);
    setDraftPlanMarkdown(planMarkdown);
  }
  const [planActionState, setPlanActionState] = useState<
    "idle" | "approved" | "rejected" | "revised"
  >("idle");
  const [isRejecting, setIsRejecting] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState("");
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(planMarkdown);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);
  const expandKey =
    citationSource?.request?.citation.messageId === citationSource?.messageId
      ? (citationSource?.request?.key ?? null)
      : null;
  // A row remounted after its jump landed must not reopen a plan the user collapsed.
  const [lastExpandKey, setLastExpandKey] = useState<string | null>(() =>
    citationSource?.request?.activationRef.current.scrolled ? expandKey : null,
  );
  if (expandKey !== lastExpandKey) {
    setLastExpandKey(expandKey);
    if (expandKey !== null) setExpanded(true);
  }
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const [isSaveDialogOpen, setIsSaveDialogOpen] = useState(false);
  const [lastSavePath, setLastSavePath] = useState("");
  const [isSavingToWorkspace, setIsSavingToWorkspace] = useState(false);
  const writeProjectFile = useAtomCommand(projectEnvironment.writeFile, {
    reportFailure: false,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "plan",
      unavailableMessage: msg("Clipboard API is unavailable while copying plan."),
      failureMessage: msg("Failed to copy plan to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy plan`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, messages) ?? error.message)
              : gt`An error occurred while copying.`,
        }),
      );
    },
  });
  const title = proposedPlanTitle(draftPlanMarkdown) ?? gt`Proposed plan`;
  const canCollapse =
    draftPlanMarkdown.length > 900 || draftPlanMarkdown.split(/\r\n?|\n/, 21).length > 20;
  const displayedPlanMarkdown = stripDisplayedPlanMarkdown(draftPlanMarkdown);
  const collapsedPreview = canCollapse
    ? buildCollapsedProposedPlanPreviewMarkdown(draftPlanMarkdown, { maxLines: 10 }, messages)
    : null;
  const isCollapsed = canCollapse && !expanded;
  // Mount clipped plans during find to count hidden matches without revealing them.
  const showPreview = isCollapsed && !findActive;
  const revealRef = findRevealRef(() => setExpanded(true));
  const downloadFilename = buildProposedPlanMarkdownFilename(draftPlanMarkdown);
  const saveContents = normalizePlanMarkdownForExport(draftPlanMarkdown);

  const handleApprovePlan = () => {
    setIsRejecting(false);
    setIsEditing(false);
    setIsSubmittingAction(true);
    void Promise.resolve(onApprove?.(draftPlanMarkdown)).finally(() => {
      setIsSubmittingAction(false);
      setPlanActionState("approved");
    });
  };

  const handleSubmitReject = () => {
    const trimmed = rejectFeedback.trim();
    if (!trimmed) return;
    setIsSubmittingAction(true);
    void Promise.resolve(onReject?.(trimmed, draftPlanMarkdown)).finally(() => {
      setIsSubmittingAction(false);
      setIsRejecting(false);
      setRejectFeedback("");
      setPlanActionState("rejected");
    });
  };

  const handleStartEdit = () => {
    setIsRejecting(false);
    setEditDraft(draftPlanMarkdown);
    setIsEditing((open) => !open);
  };

  const handleSaveEdit = () => {
    const next = editDraft.trim();
    if (!next) return;
    setIsSubmittingAction(true);
    void Promise.resolve(onEdit?.(editDraft)).finally(() => {
      setIsSubmittingAction(false);
      setDraftPlanMarkdown(editDraft);
      setIsEditing(false);
      setPlanActionState("revised");
    });
  };

  const handleDownload = () => {
    downloadPlanAsTextFile(downloadFilename, saveContents);
  };

  const handleCopyPlan = () => {
    copyToClipboard(saveContents);
  };

  const openSaveDialog = () => {
    if (!canWriteFiles) return;
    if (!workspaceRoot) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Workspace path is unavailable`,
          description: gt`This thread does not have a workspace path to save into.`,
        }),
      );
      return;
    }
    setIsSaveDialogOpen(true);
  };

  const handleSaveToWorkspace = (savePath: string) => {
    const relativePath = savePath.trim();
    if (!workspaceRoot || !readEnvironmentScope(environmentId, AuthFilesystemWriteScope)) {
      return;
    }
    if (!relativePath) {
      toastManager.add({
        type: "warning",
        title: gt`Enter a workspace path`,
      });
      return;
    }

    setLastSavePath(savePath);
    setIsSavingToWorkspace(true);
    void (async () => {
      const result = await writeProjectFile({
        environmentId,
        input: {
          cwd: workspaceRoot,
          relativePath,
          contents: saveContents,
        },
      });
      setIsSavingToWorkspace(false);
      if (result._tag === "Success") {
        setIsSaveDialogOpen(false);
        toastManager.add({
          type: "success",
          title: gt`Plan saved to workspace`,
          description: result.value.relativePath,
        });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save plan`,
            description:
              error instanceof Error ? error.message : gt`An error occurred while saving.`,
          }),
        );
      }
    })();
  };

  return (
    <div className="rounded-2xl border border-border/80 bg-card/70 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="secondary">{gt({ context: "badge, noun" })`Plan`}</Badge>
          {planActionState === "approved" ? (
            <Badge variant="success" data-plan-status="approved">
              {gt`Approved`}
            </Badge>
          ) : planActionState === "rejected" ? (
            <Badge variant="warning" data-plan-status="rejected">
              {gt`Rejected`}
            </Badge>
          ) : planActionState === "revised" ? (
            <Badge variant="outline" data-plan-status="revised">
              {gt`Revised`}
            </Badge>
          ) : null}
          {}
          <h3
            data-thread-find-text="true"
            className="truncate text-sm font-medium text-foreground"
            dir={textDirection(title)}
          >
            {title}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="default"
            disabled={isSubmittingAction}
            onClick={handleApprovePlan}
          >
            <CheckIcon aria-hidden="true" className="size-3.5" />
            {gt`Approve`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={isSubmittingAction}
            onClick={() => {
              setIsEditing(false);
              setIsRejecting((open) => !open);
            }}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
            {gt`Reject`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={isSubmittingAction}
            onClick={handleStartEdit}
          >
            <PencilIcon aria-hidden="true" className="size-3.5" />
            {gt`Edit`}
          </Button>
          <Menu>
            <MenuTrigger
              render={<Button aria-label={gt`Plan actions`} size="icon-xs" variant="outline" />}
            >
              <EllipsisIcon aria-hidden="true" className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={handleCopyPlan}>
                {isCopied ? gt`Copied!` : gt`Copy to clipboard`}
              </MenuItem>
              <MenuItem onClick={handleDownload}>
                <T>Download as markdown</T>
              </MenuItem>
              <MenuItem
                onClick={openSaveDialog}
                disabled={!canWriteFiles || !workspaceRoot || isSavingToWorkspace}
              >
                <T>Save to workspace</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
      {isRejecting ? (
        <form
          data-plan-reject-form=""
          className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-background/60 p-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isSubmittingAction) handleSubmitReject();
          }}
        >
          <Input
            type="text"
            aria-label={gt`Rejection feedback`}
            placeholder={gt`Explain what should change in this plan...`}
            value={rejectFeedback}
            onChange={(event) => setRejectFeedback(event.target.value)}
            disabled={isSubmittingAction}
            className="h-7 min-w-52 flex-1 text-xs"
          />
          <Button
            type="submit"
            size="xs"
            variant="destructive"
            disabled={isSubmittingAction || !rejectFeedback.trim()}
          >
            {gt`Send feedback`}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isSubmittingAction}
            onClick={() => {
              setIsRejecting(false);
              setRejectFeedback("");
            }}
          >
            {gt`Cancel`}
          </Button>
        </form>
      ) : null}
      <div className="mt-4">
        {isEditing ? (
          <div data-plan-edit-form="" className="flex flex-col gap-2">
            <textarea
              aria-label={gt`Edit proposed plan`}
              value={editDraft}
              onChange={(event) => setEditDraft(event.target.value)}
              disabled={isSubmittingAction}
              rows={10}
              className="w-full rounded-lg border border-border bg-background p-3 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isSubmittingAction}
                onClick={() => setIsEditing(false)}
              >
                {gt`Cancel`}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={isSubmittingAction || !editDraft.trim()}
                onClick={handleSaveEdit}
              >
                {gt`Save plan`}
              </Button>
            </div>
          </div>
        ) : (
        <div
          ref={revealRef}
          className={cn("relative", isCollapsed && "max-h-104 overflow-hidden")}
          data-thread-find-text="true"
          data-thread-find-fold={isCollapsed ? "" : undefined}
        >
          {showPreview ? (
            <ChatMarkdown
              text={collapsedPreview ?? ""}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
              isStreaming={false}
              headingLevelOffset={3}
            />
          ) : citationSource ? (
            <AssistantCitationSource {...citationSource}>
              <ChatMarkdown
                text={displayedPlanMarkdown}
                cwd={cwd}
                environmentId={environmentId}
                threadRef={threadRef}
                isStreaming={false}
                headingLevelOffset={3}
              />
            </AssistantCitationSource>
          ) : (
            <ChatMarkdown
              text={displayedPlanMarkdown}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
              isStreaming={false}
              headingLevelOffset={3}
            />
          )}
          {isCollapsed ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-linear-to-t from-card/95 via-card/80 to-transparent" />
          ) : null}
        </div>
        )}
        {canCollapse && !isEditing ? (
          <div className="mt-4 flex justify-center">
            <Button
              size="sm"
              variant="outline"
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? gt`Collapse plan` : gt`Expand plan`}
            </Button>
          </div>
        ) : null}
      </div>

      <Dialog
        open={isSaveDialogOpen}
        onOpenChange={(open) => {
          if (!isSavingToWorkspace) {
            setIsSaveDialogOpen(open);
          }
        }}
      >
        <DialogPopup className="max-w-xl">
          <SavePlanToWorkspaceForm
            initialPath={lastSavePath || downloadFilename}
            placeholder={downloadFilename}
            workspaceRoot={workspaceRoot}
            canWriteFiles={canWriteFiles}
            saving={isSavingToWorkspace}
            onCancel={() => setIsSaveDialogOpen(false)}
            onSave={handleSaveToWorkspace}
          />
        </DialogPopup>
      </Dialog>
    </div>
  );
});

function SavePlanToWorkspaceForm({
  initialPath,
  placeholder,
  workspaceRoot,
  canWriteFiles,
  saving,
  onCancel,
  onSave,
}: {
  initialPath: string;
  placeholder: string;
  workspaceRoot: string | undefined;
  canWriteFiles: boolean;
  saving: boolean;
  onCancel: () => void;
  onSave: (path: string) => void;
}) {
  const gt = useGT();
  const [savePath, setSavePath] = useState(initialPath);
  const savePathInputId = useId();
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (canWriteFiles && !saving) onSave(savePath);
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Save plan to workspace</T>
        </DialogTitle>
        <DialogDescription>
          {workspaceRoot !== undefined ? (
            <T>
              Enter a path relative to{" "}
              <code>
                <Var>{workspaceRoot}</Var>
              </code>
              .
            </T>
          ) : (
            <T>
              Enter a path relative to <code>the workspace</code>.
            </T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label htmlFor={savePathInputId} className="grid gap-1.5">
          <span className="text-xs font-medium text-foreground">
            <T>Workspace path</T>
          </span>
          <Input
            id={savePathInputId}
            dir="ltr"
            value={savePath}
            onChange={(event) => setSavePath(event.target.value)}
            placeholder={placeholder}
            spellCheck={false}
            disabled={saving}
          />
        </label>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onCancel} disabled={saving}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="sm" disabled={!canWriteFiles || saving}>
          {saving ? gt`Saving...` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}
