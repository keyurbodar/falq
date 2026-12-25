import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "~/components/pullRequest/compat/source-control-clients";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { msg, select, useMessages } from "gt-react";
import { useState } from "react";
import { flushSync } from "react-dom";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { trackPendingDraftCheckout } from "~/lib/draftWorkspaceDefaults";
import { usePreparePullRequestThreadAction } from "~/state/sourceControlActions";

import { changeRequestTermKind } from "../git/changeRequestTerm";
import { offHeadPullRequestCheckoutToast } from "../git/pullRequestCheckoutToast";
import { appendHandoff, checkoutFailureDescription } from "../git/pullRequestContext.logic";
import { toastManager } from "../ui/toast";

type PreparedCheckout = Awaited<
  ReturnType<ReturnType<typeof usePreparePullRequestThreadAction>["run"]>
>;
type DraftCheckoutResult = PreparedCheckout | { readonly _tag: "Cancelled" };

/**
 * Moves the draft opened for a checkout onto it once it is ready, keeping whatever the user
 * typed meanwhile. A send from that draft waits for this so it starts in the checkout.
 */
function prepareDraftCheckout(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  checkout: Promise<PreparedCheckout>,
  signal?: AbortSignal,
): Promise<DraftCheckoutResult> {
  const { promise: result, resolve, reject } = Promise.withResolvers<DraftCheckoutResult>();
  const onAbort = () => resolve({ _tag: "Cancelled" });
  signal?.addEventListener("abort", onAbort, { once: true });
  checkout
    .then(
      (prepared) => {
        signal?.removeEventListener("abort", onAbort);
        if (!isCurrent() || signal?.aborted) return resolve({ _tag: "Cancelled" });
        if (prepared._tag === "Failure") return resolve(prepared);
        const { branch, worktreePath, pullRequest } = prepared.value;
        // A waiting send resumes right after this and must render the checkout first.
        flushSync(() =>
          useComposerDraftStore.getState().setDraftThreadContext(draftId, {
            branch,
            worktreePath,
            envMode: worktreePath === null ? "local" : "worktree",
            workspaceExplicit: true,
            // The draft carries the pull request until its first send makes it a thread, which links it.
            checkoutPullRequest: { url: pullRequest.url, branch },
          }),
        );
        resolve(prepared);
      },
      (error) => {
        signal?.removeEventListener("abort", onAbort);
        if (!isCurrent() || signal?.aborted) return resolve({ _tag: "Cancelled" });
        reject(error);
      },
    )
    .catch(reject);
  const isCurrent = trackPendingDraftCheckout(
    draftId,
    projectRef,
    result.then((prepared) => prepared._tag === "Success"),
  );
  return result;
}

export function usePullRequestLinkCheckout({
  environmentId,
  detail,
}: {
  environmentId: EnvironmentId;
  detail: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly url: string;
  };
}) {
  const m = useMessages();
  const newThread = useNewThreadHandler();
  const prepareThread = usePreparePullRequestThreadAction({
    environmentId,
    cwd: detail.workspaceRoot,
  });
  const [checkingOut, setCheckingOut] = useState(false);
  // Prompt links hand over a URL alone, so the URL is what names the host.
  const terminology = (
    sourceControlClients.findByChangeRequestUrl(detail.url) ?? sourceControlClients.get(undefined)
  ).changeRequest;

  const startCheckout = async (prompt: string | null) => {
    if (checkingOut) return;
    setCheckingOut(true);
    // Dismissing the loading toast cancels the handoff before it touches a draft.
    const cancel = new AbortController();
    // Explicit timeouts survive toast updates and would pin the result after loading.
    const toastId = toastManager.add({
      type: "loading",
      title: m(
        msg`Preparing the ${select(
          { term: changeRequestTermKind(terminology) },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )} checkout...`,
      ),
      onClose: () => {
        cancel.abort();
      },
    });
    const projectRef = scopeProjectRef(environmentId, detail.projectId);
    // Checkout setup requires the thread to exist first.
    const opened = await newThread(projectRef).then(
      (session) => session,
      () => null,
    );
    if (cancel.signal.aborted) {
      setCheckingOut(false);
      return;
    }
    if (opened === null) {
      setCheckingOut(false);
      toastManager.update(toastId, {
        type: "error",
        title: m(msg("Could not open a thread for the checkout")),
        description: m(msg("Try again from the project, or open a thread first.")),
      });
      return "failed";
    }
    const checkout = prepareThread.run({
      reference: detail.url,
      mode: "worktree",
      threadId: opened.threadId,
    });
    const prepared = await prepareDraftCheckout(
      opened.draftId,
      projectRef,
      checkout,
      cancel.signal,
    );
    if (cancel.signal.aborted || prepared._tag === "Cancelled") {
      if (!cancel.signal.aborted) toastManager.close(toastId);
      // Dismissal frees the draft, but the server checkout runs on and a retry would race it.
      void checkout.then(
        () => setCheckingOut(false),
        () => setCheckingOut(false),
      );
      return;
    }
    setCheckingOut(false);
    if (prepared._tag === "Failure") {
      toastManager.update(toastId, {
        type: "error",
        title: m(
          msg`Could not prepare the ${select(
            { term: changeRequestTermKind(terminology) },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )} checkout`,
        ),
        description: checkoutFailureDescription(
          isAtomCommandInterrupted(prepared) ? undefined : squashAtomCommandFailure(prepared),
          m,
        ),
      });
      return "failed";
    }
    if (prompt === null) {
      toastManager.update(
        toastId,
        prepared.value.isOnPullRequestHead
          ? {
              type: "success",
              title: m(msg("Checked out")),
              description: m(
                msg`The ${select(
                  { term: changeRequestTermKind(terminology) },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )} is in its own worktree, with a thread open on it.`,
              ),
            }
          : offHeadPullRequestCheckoutToast(terminology, m),
      );
      return;
    }
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(opened.draftId);
    const next = appendHandoff({ prompt: draft?.prompt ?? "", reviewComments: [] }, { prompt });
    store.setPrompt(opened.draftId, next.prompt);
    toastManager.update(
      toastId,
      prepared.value.isOnPullRequestHead
        ? {
            type: "success",
            title: m(msg("Checkout ready")),
            description: m(msg("The task is in the composer. Read it over, then send.")),
          }
        : offHeadPullRequestCheckoutToast(terminology, m),
    );
  };

  return { checkingOut, startCheckout };
}
